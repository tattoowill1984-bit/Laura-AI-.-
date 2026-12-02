import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.NODE_ENV = 'test';

import {
  ackOutboxMessage,
  authenticateDeviceToken,
  completePairing,
  generatePairingSession,
  getAndroidBridgeStatus,
  loadAndroidStore,
  pullPendingOutboxMessages,
  recordCompanionHeartbeat,
  recoverStaleOutboxItems,
  revokeDevice,
  saveAndroidStore,
  syncInboundSmsBatch
} from '../android_companion_bridge.js';
import {
  draftOrSendEmail,
  extractAttachmentsFromGmailPayload,
  getCommunicationHistory,
  getGmailAttachment,
  loadCommunicationsStore,
  refreshSmsDeliveryStatus,
  resolveParticipantTarget,
  sendSmsMessage,
  type FetchLike
} from '../communications_engine.js';

describe('Android Companion Bridge, Gmail Attachments & Thread Replies', () => {
  let tmpBaseDir = '';
  const savedEnv: Record<string, string | undefined> = {};
  const receiptFile = path.resolve(process.cwd(), '.sovereign_state', 'action_receipts.json');
  let savedReceiptsSnapshot: string | null = null;

  const envKeys = [
    'TWILIO_ACCOUNT_SID',
    'TWILIO_AUTH_TOKEN',
    'TWILIO_FROM_NUMBER',
    'LARUA_OWNER_PHONE_NUMBER',
    'LARUA_PREFER_ANDROID_SMS',
    'LARUA_GAS_RELAY_URL',
    'LARUA_GAS_RELAY_SECRET'
  ];

  before(() => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-android-bridge-test-'));
    if (fs.existsSync(receiptFile)) {
      savedReceiptsSnapshot = fs.readFileSync(receiptFile, 'utf8');
    }
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (savedReceiptsSnapshot !== null) {
      fs.writeFileSync(receiptFile, savedReceiptsSnapshot, 'utf8');
    } else if (fs.existsSync(receiptFile)) {
      fs.unlinkSync(receiptFile);
    }
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('rejects explicit android provider when no device is paired', async () => {
    const res = await sendSmsMessage({
      to: '+14155550101',
      body: 'Hello from empty bridge',
      preferredProvider: 'android',
      customBaseDir: tmpBaseDir
    });
    assert.equal(res.success, false);
    assert.equal(res.errorCode, 'ANDROID_COMPANION_NOT_PAIRED');
  });

  it('pairs an Android phone with single-use PIN, updates telemetry, and resolves owner fallback phone', () => {
    const pairing = generatePairingSession(
      { name: 'Pixel 9 Pro', phoneNumber: '+14155550199' },
      tmpBaseDir
    );
    assert.match(pairing.pin, /^\d{6}$/);

    // Invalid PIN rejected
    const bad = completePairing({ pin: '000000' }, tmpBaseDir);
    assert.equal(bad.success, false);

    // Valid PIN succeeds and consumes PIN
    const good = completePairing({ pin: pairing.pin, appVersion: '1.2.0' }, tmpBaseDir);
    assert.equal(good.success, true);
    assert.ok(good.deviceToken);
    assert.equal(good.device?.name, 'Pixel 9 Pro');
    assert.equal(good.device?.phoneNumber, '+14155550199');

    // Reusing the same PIN fails
    const replay = completePairing({ pin: pairing.pin }, tmpBaseDir);
    assert.equal(replay.success, false);

    // Token authenticates device
    const authed = authenticateDeviceToken(good.deviceToken!, tmpBaseDir);
    assert.equal(authed?.id, good.device!.id);

    // Heartbeat updates battery/network telemetry
    const hb = recordCompanionHeartbeat(
      good.deviceToken!,
      { batteryPercent: 84, isCharging: true, networkType: '5G' },
      tmpBaseDir
    );
    assert.equal(hb.success, true);
    assert.equal(hb.device?.batteryPercent, 84);
    assert.equal(hb.device?.isCharging, true);
    assert.equal(hb.device?.networkType, '5G');

    // Owner SMS target falls back to paired primary Android device phone number
    const ownerTarget = resolveParticipantTarget('owner', 'sms', tmpBaseDir);
    assert.equal(ownerTarget.resolved, '+14155550199');
  });

  it('queues outbound SMS to Android outbox, pulls/ACKs delivery, and syncs refreshSmsDeliveryStatus', async () => {
    const store = loadAndroidStore(tmpBaseDir);
    const device = store.devices[0];
    assert.ok(device);

    // Pair second session to get raw token cleanly for this flow
    const pairing = generatePairingSession({ name: 'Pixel Test', phoneNumber: '+14155550200' }, tmpBaseDir);
    const paired = completePairing({ pin: pairing.pin }, tmpBaseDir);
    assert.equal(paired.success, true);
    const token = paired.deviceToken!;

    const smsRes = await sendSmsMessage({
      to: '+14155550333',
      body: 'Meeting moved to 4:15 PM',
      preferredProvider: 'android',
      idempotencyKey: 'and_sms_1',
      customBaseDir: tmpBaseDir
    });
    assert.equal(smsRes.success, true);
    assert.equal(smsRes.status, 'queued');
    assert.equal(smsRes.executionPath, 'android_companion');
    assert.ok(smsRes.providerMessageId?.startsWith('out_'));
    assert.ok(smsRes.messageRecord?.id);
    assert.ok(smsRes.messageRecord?.receiptId);

    // Verify providerMessageId + receiptId persisted in communications.json
    const commsAfterSend = loadCommunicationsStore(tmpBaseDir);
    const savedMsg = commsAfterSend.messages.find((m) => m.id === smsRes.messageRecord!.id);
    assert.equal(savedMsg?.providerMessageId, smsRes.providerMessageId);
    assert.ok(savedMsg?.receiptId);

    // Companion pulls outbox
    const pulled = pullPendingOutboxMessages(token, 10, tmpBaseDir);
    assert.equal(pulled.success, true);
    assert.equal(pulled.messages?.length, 1);
    assert.equal(pulled.messages?.[0].id, smsRes.providerMessageId);
    assert.equal(pulled.messages?.[0].status, 'in_flight');
    assert.equal(pulled.messages?.[0].attempts, 1);

    // Companion ACKs delivered
    const ack = ackOutboxMessage(
      token,
      {
        outboxId: smsRes.providerMessageId!,
        status: 'delivered',
        carrierMessageId: 'carrier_msg_999'
      },
      tmpBaseDir
    );
    assert.equal(ack.success, true);

    // Verify refreshSmsDeliveryStatus sees delivered from Android outbox
    const refreshed = await refreshSmsDeliveryStatus(smsRes.messageRecord!.id, undefined, tmpBaseDir);
    assert.equal(refreshed.success, true);
    assert.equal(refreshed.record?.deliveryState, 'delivered');
    assert.equal(refreshed.record?.deliveryVerified, true);
    assert.equal(refreshed.record?.providerMessageId, 'carrier_msg_999');
  });

  it('recovers stale in_flight outbox messages after offline disconnect and fails after max attempts', async () => {
    const recoveryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luna-android-recovery-'));
    try {
      const pairing = generatePairingSession({ name: 'Offline Phone', phoneNumber: '+14155550400' }, recoveryDir);
      const paired = completePairing({ pin: pairing.pin }, recoveryDir);
      const token = paired.deviceToken!;

      const sent = await sendSmsMessage({
        to: '+14155550444',
        body: 'Offline retry message',
        preferredProvider: 'android',
        customBaseDir: recoveryDir
      });
      assert.equal(sent.success, true);

      // First pull puts item in_flight (attempts = 1)
      const pull1 = pullPendingOutboxMessages(token, 5, recoveryDir);
      assert.equal(pull1.messages?.length, 1);

      // Age outbox item beyond 2 minute stale threshold
      const store = loadAndroidStore(recoveryDir);
      store.outbox[0].updatedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      saveAndroidStore(store, recoveryDir);

      // Pulling again triggers stale recovery and re-delivers the item (attempts = 2)
      const pull2 = pullPendingOutboxMessages(token, 5, recoveryDir);
      assert.equal(pull2.success, true);
      assert.equal(pull2.recoveredCount, 1);
      assert.equal(pull2.messages?.length, 1);
      assert.equal(pull2.messages?.[0].attempts, 2);

      // Exhaust max attempts (attempts = 5) and age again -> transitions to failed in both stores
      const store2 = loadAndroidStore(recoveryDir);
      store2.outbox[0].attempts = 5;
      store2.outbox[0].updatedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const recSummary = recoverStaleOutboxItems(store2, recoveryDir);
      saveAndroidStore(store2, recoveryDir);

      assert.equal(recSummary.failedCount, 1);
      const comms = loadCommunicationsStore(recoveryDir);
      const linked = comms.messages.find((m) => m.id === sent.messageRecord!.id);
      assert.equal(linked?.status, 'failed');
      assert.equal(linked?.deliveryState, 'failed');
    } finally {
      fs.rmSync(recoveryDir, { recursive: true, force: true });
    }
  });

  it('syncs inbound SMS batch with android_bridge attribution and deduplication, and handles device revocation', () => {
    const pairing = generatePairingSession({ name: 'Sync Phone', phoneNumber: '+14155550500' }, tmpBaseDir);
    const paired = completePairing({ pin: pairing.pin }, tmpBaseDir);
    const token = paired.deviceToken!;
    const deviceId = paired.device!.id;

    const nowIso = new Date().toISOString();
    const sync1 = syncInboundSmsBatch(
      token,
      [
        { from: '+14155550666', body: 'Hey, are we still on for lunch?', messageId: 'sms_in_1', timestamp: nowIso },
        { from: '+14155550666', body: 'Hey, are we still on for lunch?', messageId: 'sms_in_1', timestamp: nowIso },
        { from: '4155550777', body: 'Package arrived at front door', messageId: 'sms_in_2', timestamp: nowIso }
      ],
      tmpBaseDir
    );
    assert.equal(sync1.success, true);
    assert.equal(sync1.syncedCount, 2);
    assert.equal(sync1.duplicateCount, 1);

    // Repeat sync of same batch deduplicates cleanly
    const sync2 = syncInboundSmsBatch(
      token,
      [{ from: '+14155550666', body: 'Hey, are we still on for lunch?', messageId: 'sms_in_1', timestamp: nowIso }],
      tmpBaseDir
    );
    assert.equal(sync2.syncedCount, 0);
    assert.equal(sync2.duplicateCount, 1);

    const history = getCommunicationHistory({ channel: 'sms', limit: 20, customBaseDir: tmpBaseDir });
    const inbound = history.messages.find((m) => m.providerMessageId === 'sms_in_1');
    assert.equal(inbound?.provider, 'android_bridge');
    assert.equal(inbound?.executionPath, 'android_companion');

    // Revoking device blocks subsequent token operations
    const rev = revokeDevice(deviceId, tmpBaseDir);
    assert.equal(rev.success, true);
    assert.equal(authenticateDeviceToken(token, tmpBaseDir), null);
    const blockedPull = pullPendingOutboxMessages(token, 5, tmpBaseDir);
    assert.equal(blockedPull.success, false);
  });

  it('preserves Twilio coexistence alongside paired Android device when preferredProvider is specified', async () => {
    process.env.TWILIO_ACCOUNT_SID = 'AC_test_coexist';
    process.env.TWILIO_AUTH_TOKEN = 'auth_secret_coexist';
    process.env.TWILIO_FROM_NUMBER = '+14155550000';

    const pairing = generatePairingSession({ name: 'Coexist Phone', phoneNumber: '+14155550888' }, tmpBaseDir);
    completePairing({ pin: pairing.pin }, tmpBaseDir);

    let twilioCalled = false;
    const mockFetch: FetchLike = async (url) => {
      if (String(url).includes('api.twilio.com')) {
        twilioCalled = true;
        return new Response(JSON.stringify({ sid: 'SM_coexist_123', status: 'queued' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('{}', { status: 404 });
    };

    // Explicit Twilio beats paired Android
    const twilioRes = await sendSmsMessage({
      to: '+14155550999',
      body: 'Via Twilio explicitly',
      preferredProvider: 'twilio',
      fetchImpl: mockFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(twilioRes.success, true);
    assert.equal(twilioCalled, true);
    assert.equal(twilioRes.executionPath, 'direct_twilio_api');

    // Explicit Android ignores Twilio
    const andRes = await sendSmsMessage({
      to: '+14155550999',
      body: 'Via Android explicitly',
      preferredProvider: 'android',
      fetchImpl: mockFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(andRes.success, true);
    assert.equal(andRes.executionPath, 'android_companion');

    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;
    assert.ok(getAndroidBridgeStatus(tmpBaseDir).pairedDevicesCount >= 1);
  });

  it('handles Gmail attachment extraction, download decoding/401 classification, multipart send, and thread Reply-To headers', async () => {
    const samplePayload = {
      mimeType: 'multipart/mixed',
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from('Hello').toString('base64url') } },
        {
          filename: 'report.pdf',
          mimeType: 'application/pdf',
          body: { attachmentId: 'att_pdf_1', size: 2048 }
        }
      ]
    };
    const extracted = extractAttachmentsFromGmailPayload(samplePayload);
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].filename, 'report.pdf');
    assert.equal(extracted[0].attachmentId, 'att_pdf_1');

    // getGmailAttachment decodes base64url -> standard base64
    const attachmentBytes = Buffer.from('hello-attachment-data', 'utf8');
    const urlSafeB64 = attachmentBytes.toString('base64url');
    const dlOk = await getGmailAttachment({
      accessToken: 'ya29.test_token',
      messageId: 'msg_1',
      attachmentId: 'att_pdf_1',
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: urlSafeB64, size: attachmentBytes.length }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
    });
    assert.equal(dlOk.success, true);
    assert.equal(Buffer.from(dlOk.dataBase64!, 'base64').toString('utf8'), 'hello-attachment-data');

    // 401 returns GMAIL_AUTH_EXPIRED
    const dlExpired = await getGmailAttachment({
      accessToken: 'ya29.expired',
      messageId: 'msg_1',
      attachmentId: 'att_pdf_1',
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), { status: 401 })
    });
    assert.equal(dlExpired.success, false);
    assert.equal(dlExpired.errorCode, 'GMAIL_AUTH_EXPIRED');

    // Thread reply auto-resolution + outbound multipart attachment encoding
    let sentRawMime = '';
    const gmailFetch: FetchLike = async (url, init) => {
      const u = String(url);
      if (u.includes('/threads/thr_abc')) {
        return new Response(
          JSON.stringify({
            id: 'thr_abc',
            messages: [
              {
                id: 'msg_orig_1',
                threadId: 'thr_abc',
                payload: {
                  headers: [
                    { name: 'From', value: 'alex@example.com' },
                    { name: 'To', value: 'me@example.com' },
                    { name: 'Subject', value: 'Project Alpha Kickoff' },
                    { name: 'Date', value: 'Mon, 1 Dec 2026 10:00:00 +0000' },
                    { name: 'Message-ID', value: '<orig-msg-1@example.com>' }
                  ],
                  mimeType: 'text/plain',
                  body: { data: Buffer.from('Let us sync Tuesday.').toString('base64url') }
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('/messages/send')) {
        const body = JSON.parse(String(init?.body || '{}'));
        sentRawMime = Buffer.from(body.raw, 'base64url').toString('utf8');
        return new Response(JSON.stringify({ id: 'gmail_sent_777', threadId: 'thr_abc' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('{}', { status: 404 });
    };

    const sendRes = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.live_token',
      to: 'alex@example.com',
      subject: 'Project Alpha Kickoff',
      body: 'Confirmed for Tuesday! Attached is the brief.',
      threadId: 'thr_abc',
      attachments: [
        {
          filename: 'brief.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('Brief contents').toString('base64')
        }
      ],
      authorizedByUser: true,
      fetchImpl: gmailFetch,
      customBaseDir: tmpBaseDir
    });

    assert.equal(sendRes.success, true);
    assert.equal(sendRes.providerMessageId, 'gmail_sent_777');
    assert.match(sentRawMime, /Subject: Re: Project Alpha Kickoff/);
    assert.match(sentRawMime, /In-Reply-To: <orig-msg-1@example.com>/);
    assert.match(sentRawMime, /References: <orig-msg-1@example.com>/);
    assert.match(sentRawMime, /Content-Type: multipart\/mixed/);
    assert.match(sentRawMime, /filename="brief\.txt"/);
    assert.equal(sendRes.messageRecord?.attachments?.[0]?.filename, 'brief.txt');
  });
});
