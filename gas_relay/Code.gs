/**
 * LARUA — Authenticated Google Apps Script Communication Relay (Optional Fallback Infrastructure)
 *
 * Deployed ONLY as a lightweight Google-hosted execution fallback when LARUA's direct backend
 * Gmail OAuth session token is unavailable/expired or Twilio server env vars are delegated here.
 * LARUA remains the primary assistant, planner, judgment evaluator, and ActionReceipt owner.
 *
 * Required Script Properties (Project Settings -> Script properties):
 *   - LARUA_GAS_RELAY_SECRET       (Required: shared HMAC-SHA256 secret matching backend env)
 *   - LARUA_GAS_RELAY_CALLER_ID    (Optional: defaults to "larua-backend")
 *   - TWILIO_ACCOUNT_SID           (Optional: only if sms_send is routed through GAS)
 *   - TWILIO_AUTH_TOKEN            (Optional: only if sms_send is routed through GAS)
 *   - TWILIO_FROM_NUMBER           (Optional: E.164 sender number for Twilio SMS)
 */

var MAX_TIMESTAMP_SKEW_MS = 300000; // 5 minutes
var NONCE_TTL_SECONDS = 600;
var IDEMPOTENCY_TTL_SECONDS = 21600; // 6 hours
var ALLOWED_OPERATIONS = {
  email_send: true,
  email_draft: true,
  email_list: true,
  email_read: true,
  sms_send: true
};

function doGet() {
  var props = PropertiesService.getScriptProperties();
  var secretConfigured = Boolean((props.getProperty('LARUA_GAS_RELAY_SECRET') || '').trim());
  return jsonResponse({
    ok: true,
    service: 'larua-gas-communication-relay',
    version: '1',
    configured: secretConfigured
  });
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ ok: false, errorCode: 'INVALID_REQUEST', error: 'Missing JSON request body.' });
    }

    var props = PropertiesService.getScriptProperties();
    var secret = (props.getProperty('LARUA_GAS_RELAY_SECRET') || '').trim();
    if (!secret) {
      return jsonResponse({
        ok: false,
        errorCode: 'RELAY_NOT_CONFIGURED',
        error: 'LARUA_GAS_RELAY_SECRET is not set in Script Properties.',
        recoverable: true
      });
    }

    var req;
    try {
      req = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonResponse({ ok: false, errorCode: 'INVALID_JSON', error: 'Malformed JSON body.' });
    }

    if (!req || req.version !== '1') {
      return jsonResponse({ ok: false, errorCode: 'UNSUPPORTED_VERSION', error: 'Protocol version "1" is required.' });
    }

    var expectedCaller = (props.getProperty('LARUA_GAS_RELAY_CALLER_ID') || 'larua-backend').trim();
    var callerId = String(req.callerId || '').trim();
    if (!callerId || callerId !== expectedCaller) {
      return jsonResponse({ ok: false, errorCode: 'UNAUTHORIZED_CALLER', error: 'Invalid caller identity.' });
    }

    var operation = String(req.operation || '').trim();
    if (!ALLOWED_OPERATIONS[operation]) {
      return jsonResponse({ ok: false, errorCode: 'INVALID_OPERATION', error: 'Unsupported relay operation.' });
    }

    var ts = Number(req.timestamp);
    var nowMs = Date.now();
    if (!isFinite(ts) || Math.abs(nowMs - ts) > MAX_TIMESTAMP_SKEW_MS) {
      return jsonResponse({ ok: false, errorCode: 'STALE_TIMESTAMP', error: 'Request timestamp outside allowed window.' });
    }

    var nonce = String(req.nonce || '').trim();
    if (nonce.length < 16 || nonce.length > 128) {
      return jsonResponse({ ok: false, errorCode: 'INVALID_NONCE', error: 'Nonce missing or invalid.' });
    }

    var payload = req.payload && typeof req.payload === 'object' ? req.payload : {};
    var idempotencyKey = String(req.idempotencyKey || '').trim();
    var canonicalPayload = stableStringify(payload);
    var computedPayloadHash = sha256Hex(canonicalPayload);
    if (!constantTimeEqual(String(req.payloadHash || '').toLowerCase(), computedPayloadHash)) {
      return jsonResponse({ ok: false, errorCode: 'INTEGRITY_MISMATCH', error: 'Payload hash verification failed.' });
    }

    var signingInput = ['v1', callerId, operation, String(ts), nonce, idempotencyKey, computedPayloadHash].join('|');
    var expectedSig = hmacSha256Hex(secret, signingInput);
    if (!constantTimeEqual(String(req.signature || '').toLowerCase(), expectedSig)) {
      return jsonResponse({ ok: false, errorCode: 'INVALID_SIGNATURE', error: 'HMAC signature verification failed.' });
    }

    // Replay protection (atomic check via ScriptCache)
    var cache = CacheService.getScriptCache();
    var nonceCacheKey = 'nonce_' + sha256Hex(callerId + ':' + nonce).slice(0, 40);
    if (cache.get(nonceCacheKey)) {
      return jsonResponse({ ok: false, errorCode: 'REPLAY_DETECTED', error: 'Request nonce has already been used.' });
    }
    cache.put(nonceCacheKey, '1', NONCE_TTL_SECONDS);

    // Idempotency control for mutating operations
    var idemCacheKey = idempotencyKey ? 'idem_' + sha256Hex(operation + ':' + idempotencyKey).slice(0, 40) : '';
    if (idemCacheKey) {
      var cachedResult = cache.get(idemCacheKey);
      if (cachedResult) {
        var parsedCached = JSON.parse(cachedResult);
        parsedCached.deduplicated = true;
        return jsonResponse(parsedCached);
      }
    }

    var result;
    if (operation === 'email_send' || operation === 'email_draft') {
      result = executeEmailOp(operation, payload);
    } else if (operation === 'email_list') {
      result = executeEmailList(payload);
    } else if (operation === 'email_read') {
      result = executeEmailRead(payload);
    } else if (operation === 'sms_send') {
      result = executeSmsSend(props, payload);
    } else {
      result = { ok: false, errorCode: 'INVALID_OPERATION', error: 'Unsupported operation.' };
    }

    if (idemCacheKey && result && result.ok) {
      try {
        cache.put(idemCacheKey, JSON.stringify(result), IDEMPOTENCY_TTL_SECONDS);
      } catch (cacheErr) {
        // non-fatal
      }
    }

    return jsonResponse(result);
  } catch (err) {
    return jsonResponse({
      ok: false,
      errorCode: 'GAS_INTERNAL_ERROR',
      error: err && err.message ? String(err.message) : 'Unexpected GAS relay error',
      recoverable: true
    });
  }
}

function executeEmailOp(operation, payload) {
  var to = stripHeaderNewlines(payload.to || '').toLowerCase();
  if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(to)) {
    return { ok: false, errorCode: 'INVALID_RECIPIENT', error: 'Invalid recipient email address.', recoverable: false };
  }
  var subject = stripHeaderNewlines(payload.subject || '');
  var body = String(payload.body || '');
  if (!subject || !body.trim()) {
    return { ok: false, errorCode: 'INVALID_MESSAGE', error: 'Email subject and body are required.', recoverable: false };
  }

  var opts = {};
  if (payload.cc && String(payload.cc).trim()) {
    var cc = stripHeaderNewlines(payload.cc);
    if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(cc)) {
      return { ok: false, errorCode: 'INVALID_RECIPIENT', error: 'Invalid CC email address.', recoverable: false };
    }
    opts.cc = cc;
  }

  if (Array.isArray(payload.attachments) && payload.attachments.length > 0) {
    var blobs = [];
    for (var i = 0; i < Math.min(payload.attachments.length, 5); i++) {
      var att = payload.attachments[i];
      if (!att || typeof att.filename !== 'string' || typeof att.dataBase64 !== 'string') continue;
      try {
        var decoded = Utilities.base64Decode(att.dataBase64);
        blobs.push(Utilities.newBlob(decoded, att.mimeType || 'application/octet-stream', stripHeaderNewlines(att.filename)));
      } catch (attErr) {
        // skip malformed attachment
      }
    }
    if (blobs.length > 0) {
      opts.attachments = blobs;
    }
  }

  var threadId = payload.threadId ? String(payload.threadId).trim() : '';
  var existingThread = threadId ? GmailApp.getThreadById(threadId) : null;

  if (operation === 'email_draft') {
    var draft = existingThread
      ? existingThread.createDraftReply(body, opts)
      : GmailApp.createDraft(to, subject, body, opts);
    var draftMsg = draft.getMessage();
    return {
      ok: true,
      status: 'drafted',
      deliveryState: 'provider_accepted',
      deliveryVerified: false,
      provider: 'gas_relay',
      providerMessageId: draft.getId(),
      threadId: draftMsg && draftMsg.getThread ? draftMsg.getThread().getId() : threadId
    };
  }

  // Create draft + send returns a GmailMessage with real Gmail Message ID and Thread ID
  var sendDraft = existingThread
    ? existingThread.createDraftReply(body, opts)
    : GmailApp.createDraft(to, subject, body, opts);
  var sentMsg = sendDraft.send();
  return {
    ok: true,
    status: 'sent',
    deliveryState: 'provider_accepted',
    deliveryVerified: false,
    provider: 'gas_relay',
    providerMessageId: sentMsg ? sentMsg.getId() : '',
    threadId: sentMsg && sentMsg.getThread ? sentMsg.getThread().getId() : threadId
  };
}

function executeEmailList(payload) {
  var query = String(payload.query || 'in:inbox').trim();
  var maxResults = Math.max(1, Math.min(Number(payload.maxResults) || 10, 25));
  var threads = GmailApp.search(query, 0, maxResults);
  var messages = [];
  for (var i = 0; i < threads.length; i++) {
    var msgs = threads[i].getMessages();
    var last = msgs && msgs.length > 0 ? msgs[msgs.length - 1] : null;
    if (!last) continue;
    messages.push({
      id: last.getId(),
      threadId: threads[i].getId(),
      subject: last.getSubject() || '(no subject)',
      from: last.getFrom() || '',
      to: last.getTo() || '',
      date: last.getDate() ? last.getDate().toISOString() : '',
      snippet: (last.getPlainBody() || '').slice(0, 200),
      labelIds: threads[i].isUnread() ? ['INBOX', 'UNREAD'] : ['INBOX'],
      unread: threads[i].isUnread()
    });
  }
  return { ok: true, provider: 'gas_relay', messages: messages };
}

function executeEmailRead(payload) {
  var threadId = String(payload.threadId || '').trim();
  var messageId = String(payload.messageId || '').trim();
  if (!threadId && !messageId) {
    return { ok: false, errorCode: 'INVALID_ARGUMENTS', error: 'threadId or messageId is required.' };
  }
  var rawMsgs = [];
  if (threadId) {
    var thread = GmailApp.getThreadById(threadId);
    if (!thread) return { ok: false, errorCode: 'NOT_FOUND', error: 'Thread not found.' };
    rawMsgs = thread.getMessages();
  } else {
    var msg = GmailApp.getMessageById(messageId);
    if (!msg) return { ok: false, errorCode: 'NOT_FOUND', error: 'Message not found.' };
    rawMsgs = [msg];
  }
  var formatted = rawMsgs.map(function (m) {
    return {
      id: m.getId(),
      threadId: m.getThread().getId(),
      from: m.getFrom() || '',
      to: m.getTo() || '',
      subject: m.getSubject() || '(no subject)',
      date: m.getDate() ? m.getDate().toISOString() : '',
      messageIdHeader: m.getHeader('Message-ID') || '',
      bodyText: (m.getPlainBody() || '').slice(0, 6000),
      labelIds: m.isUnread() ? ['UNREAD'] : []
    };
  });
  return {
    ok: true,
    provider: 'gas_relay',
    threadId: formatted[0] ? formatted[0].threadId : threadId,
    messages: formatted
  };
}

function executeSmsSend(props, payload) {
  var sid = (props.getProperty('TWILIO_ACCOUNT_SID') || '').trim();
  var token = (props.getProperty('TWILIO_AUTH_TOKEN') || '').trim();
  var from = (props.getProperty('TWILIO_FROM_NUMBER') || '').trim();
  if (!sid || !token || !from) {
    return {
      ok: false,
      errorCode: 'UNCONFIGURED_SMS_PROVIDER',
      error: 'Twilio Script Properties are not configured on the GAS relay.',
      recoverable: true
    };
  }

  var to = String(payload.to || '').trim();
  if (!/^\+[1-9]\d{7,14}$/.test(to)) {
    return { ok: false, errorCode: 'INVALID_RECIPIENT', error: 'Recipient phone must be valid E.164 format.', recoverable: false };
  }
  var body = String(payload.body || '');
  if (!body.trim()) {
    return { ok: false, errorCode: 'INVALID_MESSAGE', error: 'SMS body is required.', recoverable: false };
  }

  var url = 'https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(sid) + '/Messages.json';
  var authHeader = 'Basic ' + Utilities.base64Encode(sid + ':' + token);
  var resp = UrlFetchApp.fetch(url, {
    method: 'post',
    muteHttpExceptions: true,
    headers: { Authorization: authHeader },
    payload: { From: from, To: to, Body: body }
  });

  var code = resp.getResponseCode();
  var data = {};
  try {
    data = JSON.parse(resp.getContentText() || '{}');
  } catch (e) {}

  if (code < 200 || code >= 300) {
    return {
      ok: false,
      status: 'failed',
      deliveryState: 'failed',
      deliveryVerified: false,
      errorCode: 'TWILIO_API_ERROR',
      error: data.message || data.error_message || ('Twilio returned HTTP ' + code),
      recoverable: code === 429 || code >= 500
    };
  }

  var carrierStatus = String(data.status || 'queued').toLowerCase();
  var deliveryState =
    carrierStatus === 'delivered'
      ? 'delivered'
      : carrierStatus === 'sent'
      ? 'provider_accepted'
      : carrierStatus === 'queued' || carrierStatus === 'accepted' || carrierStatus === 'sending'
      ? 'queued'
      : 'delivery_status_unknown';

  return {
    ok: true,
    status: carrierStatus === 'sent' || carrierStatus === 'delivered' ? 'sent' : 'queued',
    deliveryState: deliveryState,
    deliveryVerified: carrierStatus === 'delivered',
    provider: 'gas_relay',
    providerMessageId: String(data.sid || ''),
    providerStatusRaw: carrierStatus
  };
}

function stripHeaderNewlines(v) {
  return String(v || '').replace(/[\r\n]+/g, ' ').trim();
}

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return '[' + obj.map(stableStringify).join(',') + ']';
  }
  var keys = Object.keys(obj).sort();
  return '{' + keys.map(function (k) { return JSON.stringify(k) + ':' + stableStringify(obj[k]); }).join(',') + '}';
}

function bytesToHex(bytes) {
  return bytes
    .map(function (b) {
      var v = (b < 0 ? b + 256 : b).toString(16);
      return v.length === 1 ? '0' + v : v;
    })
    .join('');
}

function sha256Hex(str) {
  return bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8));
}

function hmacSha256Hex(secret, message) {
  return bytesToHex(Utilities.computeHmacSha256Signature(message, secret, Utilities.Charset.UTF_8));
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) {
    return false;
  }
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
