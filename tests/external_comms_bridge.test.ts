import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';

import {
  buildSignedGasRelayEnvelope,
  draftOrSendEmail,
  getCommunicationHistory,
  getCommunicationProviderStatus,
  refreshSmsDeliveryStatus,
  sendSmsMessage,
  type FetchLike
} from '../communications_engine.js';
import { loadAllActionReceipts } from '../action_receipts.js';
import {
  controlBoundedTask,
  createBoundedTask,
  runBoundedTaskUntilBoundary
} from '../bounded_tasks.js';
import { ensureSixTierOpenMemoryStore } from '../open_memory_store.js';

function verifySignedGasEnvelope(
  envelope: any,
  secret: string,
  expectedCallerId: string,
  seenNonces: Set<string>,
  nowMs = Date.now()
): { ok: boolean; errorCode?: string; error?: string } {
  if (!envelope || typeof envelope !== 'object' || envelope.version !== '1') {
    return { ok: false, errorCode: 'INVALID_ENVELOPE', error: 'Invalid envelope version' };
  }
  if (envelope.callerId !== expectedCallerId) {
    return { ok: false, errorCode: 'UNAUTHORIZED_CALLER', error: 'Caller mismatch' };
  }
  const ts = Number(envelope.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > 5 * 60 * 1000) {
    return { ok: false, errorCode: 'TIMESTAMP_EXPIRED', error: 'Timestamp outside replay window' };
  }
  const nonceKey = `${envelope.callerId}:${envelope.nonce}`;
  if (!envelope.nonce || seenNonces.has(nonceKey)) {
    return { ok: false, errorCode: 'REPLAY_DETECTED', error: 'Nonce already consumed' };
  }
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const val = (v as Record<string, unknown>)[k];
        if (val !== undefined) out[k] = sortKeys(val);
      }
      return out;
    }
    return v;
  };
  const computedHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(sortKeys(envelope.payload || {})), 'utf8')
    .digest('hex');
  if (computedHash !== envelope.payloadHash) {
    return { ok: false, errorCode: 'PAYLOAD_HASH_MISMATCH', error: 'Payload hash mismatch' };
  }
  const signingInput = [
    'v1',
    envelope.callerId,
    envelope.operation,
    String(envelope.timestamp),
    envelope.nonce,
    envelope.idempotencyKey || '',
    envelope.payloadHash
  ].join('|');
  const expectedSig = crypto.createHmac('sha256', secret).update(signingInput, 'utf8').digest('hex');
  if (
    typeof envelope.signature !== 'string' ||
    envelope.signature.length !== expectedSig.length ||
    !crypto.timingSafeEqual(Buffer.from(envelope.signature, 'utf8'), Buffer.from(expectedSig, 'utf8'))
  ) {
    return { ok: false, errorCode: 'INVALID_SIGNATURE', error: 'HMAC verification failed' };
  }
  seenNonces.add(nonceKey);
  return { ok: true };
}

describe('LARUA External Communication Execution Bridge (Mocked Providers + Loopback GAS Relay)', () => {
  let tmpBaseDir = '';
  const savedEnv: Record<string, string | undefined> = {};
  const receiptFile = path.resolve(process.cwd(), '.sovereign_state', 'action_receipts.json');
  let savedReceiptsSnapshot: string | null = null;

  const snapshotEnv = (keys: string[]) => {
    for (const k of keys) savedEnv[k] = process.env[k];
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  before(() => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-ext-comms-bridge-'));
    ensureSixTierOpenMemoryStore(tmpBaseDir);
    savedReceiptsSnapshot = fs.existsSync(receiptFile) ? fs.readFileSync(receiptFile, 'utf8') : null;
    snapshotEnv([
      'TWILIO_ACCOUNT_SID',
      'TWILIO_AUTH_TOKEN',
      'TWILIO_FROM_NUMBER',
      'LARUA_OWNER_PHONE_NUMBER',
      'LARUA_GAS_RELAY_URL',
      'LARUA_GAS_RELAY_SECRET',
      'LARUA_GAS_RELAY_CALLER_ID'
    ]);
  });

  after(() => {
    restoreEnv();
    if (savedReceiptsSnapshot === null) {
      if (fs.existsSync(receiptFile)) fs.unlinkSync(receiptFile);
    } else {
      fs.mkdirSync(path.dirname(receiptFile), { recursive: true });
      fs.writeFileSync(receiptFile, savedReceiptsSnapshot, 'utf8');
    }
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('1. Authorized Gmail sending (mocked Google API) returns provider_accepted with deliveryVerified=false and records ActionReceipt', async () => {
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;

    let gmailPostCount = 0;
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
        gmailPostCount++;
        return new Response(
          JSON.stringify({ id: 'gmail_msg_001', threadId: 'gmail_thread_001', labelIds: ['SENT'] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const beforeCount = loadAllActionReceipts().length;
    const res = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.mock-valid-token',
      to: 'partner@example.com',
      subject: 'Schedule Confirmation',
      body: 'Confirming Friday 10am briefing.',
      authorizedByUser: true,
      fetchImpl: mockFetch,
      customBaseDir: tmpBaseDir
    });

    assert.equal(gmailPostCount, 1);
    assert.equal(res.success, true);
    assert.equal(res.status, 'sent');
    assert.equal(res.deliveryState, 'provider_accepted');
    assert.equal(res.deliveryVerified, false);
    assert.equal(res.executionPath, 'direct_gmail_api');
    assert.equal(res.providerMessageId, 'gmail_msg_001');
    assert.equal(res.messageRecord?.deliveryState, 'provider_accepted');
    assert.equal(res.messageRecord?.deliveryVerified, false);
    assert.ok(res.receipt?.id);
    assert.ok(
      loadAllActionReceipts().length > beforeCount ||
        loadAllActionReceipts().some((r) => r.id === res.receipt?.id)
    );
  });

  it('2. Authorized SMS sending via Android Companion distinguishes queued from delivered until ack + status refresh confirm delivered', async () => {
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;

    const { generatePairingSession, completePairing, pullPendingOutboxMessages, ackOutboxMessage } = await import(
      '../android_companion_bridge.js'
    );
    const pairing = generatePairingSession({ name: 'Bridge Phone', phoneNumber: '+14155550100' }, tmpBaseDir);
    const paired = completePairing({ pin: pairing.pin }, tmpBaseDir);
    assert.equal(paired.success, true);

    const sendRes = await sendSmsMessage({
      to: '+14155550199',
      body: 'Leaving now for the airport.',
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });

    assert.equal(sendRes.success, true);
    assert.equal(sendRes.deliveryState, 'queued');
    assert.equal(sendRes.deliveryVerified, false);
    assert.equal(sendRes.executionPath, 'android_companion');
    assert.ok(sendRes.providerMessageId);

    const outbox = pullPendingOutboxMessages(paired.deviceToken!, 10, tmpBaseDir);
    assert.equal(outbox.messages.length, 1);
    ackOutboxMessage(
      paired.deviceToken!,
      { outboxId: outbox.messages[0].id, status: 'delivered', carrierMessageId: 'carrier_001' },
      tmpBaseDir
    );

    const refreshRes = await refreshSmsDeliveryStatus(
      sendRes.messageRecord!.id,
      fetch,
      tmpBaseDir
    );

    assert.equal(refreshRes.success, true);
    assert.equal(refreshRes.record?.status, 'delivered');
    assert.equal(refreshRes.record?.deliveryState, 'delivered');
    assert.equal(refreshRes.record?.deliveryVerified, true);
  });

  it('3. Invalid email, CC, and SMS recipients fail deterministically as INVALID_RECIPIENT (recoverable=false) with ActionReceipts', async () => {
    const emailBad = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.mock',
      to: 'not-an-email@@bad',
      subject: 'Bad',
      body: 'Hello',
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(emailBad.success, false);
    assert.equal(emailBad.errorCode, 'INVALID_RECIPIENT');
    assert.equal(emailBad.recoverable, false);
    assert.equal(emailBad.deliveryState, 'failed');
    assert.ok(emailBad.receipt?.id);

    const ccBad = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.mock',
      to: 'valid@example.com',
      cc: 'bad-cc',
      subject: 'Bad CC',
      body: 'Hello',
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(ccBad.success, false);
    assert.equal(ccBad.errorCode, 'INVALID_RECIPIENT');
    assert.equal(ccBad.recoverable, false);

    const smsBad = await sendSmsMessage({
      to: '123',
      body: 'Bad number',
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(smsBad.success, false);
    assert.equal(smsBad.errorCode, 'INVALID_RECIPIENT');
    assert.equal(smsBad.recoverable, false);
    assert.equal(smsBad.deliveryState, 'failed');
    assert.ok(smsBad.receipt?.id);
  });

  it('4. Missing credentials return honest recoverable errors when neither direct auth nor GAS relay is configured', async () => {
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;
    const prevTg = process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_BOT_TOKEN;
    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-ext-missing-'));

    try {
      const noGmail = await draftOrSendEmail({
        mode: 'send',
        accessToken: '',
        to: 'ok@example.com',
        subject: 'No Token',
        body: 'Should request auth',
        authorizedByUser: true,
        customBaseDir: isolatedDir
      });
      assert.equal(noGmail.success, false);
      assert.equal(noGmail.errorCode, 'GMAIL_AUTH_REQUIRED');
      assert.equal(noGmail.recoverable, true);
      assert.equal(noGmail.deliveryState, 'failed');

      const noSmsTransport = await sendSmsMessage({
        to: '+14155550199',
        body: 'No transport',
        authorizedByUser: true,
        customBaseDir: isolatedDir
      });
      assert.equal(noSmsTransport.success, false);
      assert.equal(noSmsTransport.errorCode, 'UNCONFIGURED_SMS_PROVIDER');
      assert.equal(noSmsTransport.recoverable, true);
      assert.equal(noSmsTransport.deliveryState, 'failed');
    } finally {
      if (prevTg !== undefined) process.env.TELEGRAM_BOT_TOKEN = prevTg;
      try {
        fs.rmSync(isolatedDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('5. Expired Gmail authorization returns GMAIL_AUTH_EXPIRED alone, and falls back to authenticated GAS relay when configured', async () => {
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;

    const expiredFetch: FetchLike = async () =>
      new Response(JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' }
      });

    const expiredAlone = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.expired',
      to: 'user@example.com',
      subject: 'Expired Check',
      body: 'Body text',
      authorizedByUser: true,
      fetchImpl: expiredFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(expiredAlone.success, false);
    assert.equal(expiredAlone.errorCode, 'GMAIL_AUTH_EXPIRED');
    assert.equal(expiredAlone.recoverable, true);

    // Spin up a real loopback HTTP server simulating an authenticated Google Apps Script Web App relay
    const secret = 'test-gas-hmac-secret-001';
    const seenNonces = new Set<string>();
    const relayServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const check = verifySignedGasEnvelope(body, secret, 'larua-backend', seenNonces);
        if (!check.ok) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ success: false, errorCode: check.errorCode, error: check.error }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            operation: body.operation,
            provider: 'gas_relay',
            executionPath: 'gas_relay',
            deliveryState: 'provider_accepted',
            deliveryVerified: false,
            providerMessageId: 'gas_msg_9001',
            threadId: 'gas_thread_9001'
          })
        );
      });
    });

    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = relayServer.address() as any;
      process.env.LARUA_GAS_RELAY_URL = `http://127.0.0.1:${addr.port}/exec`;
      process.env.LARUA_GAS_RELAY_SECRET = secret;
      process.env.LARUA_GAS_RELAY_CALLER_ID = 'larua-backend';

      let directCalls = 0;
      const hybridFetch: FetchLike = async (input, init) => {
        const url = String(input);
        if (url.includes('gmail.googleapis.com')) {
          directCalls++;
          return new Response(JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          });
        }
        return fetch(input, init);
      };

      const relayRes = await draftOrSendEmail({
        mode: 'send',
        accessToken: 'ya29.expired',
        to: 'fallback@example.com',
        subject: 'Relay Fallback',
        body: 'Delivered via authenticated GAS relay after 401.',
        authorizedByUser: true,
        allowTestRelayUrl: true,
        fetchImpl: hybridFetch,
        customBaseDir: tmpBaseDir
      });

      assert.equal(directCalls, 1);
      assert.equal(relayRes.success, true);
      assert.equal(relayRes.executionPath, 'gas_relay');
      assert.equal(relayRes.deliveryState, 'provider_accepted');
      assert.equal(relayRes.deliveryVerified, false);
      assert.equal(relayRes.providerMessageId, 'gas_msg_9001');
    } finally {
      delete process.env.LARUA_GAS_RELAY_URL;
      delete process.env.LARUA_GAS_RELAY_SECRET;
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
    }
  });

  it('6. Provider HTTP 400 rejections surface non-recoverable failures cleanly', async () => {
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;
    process.env.TELEGRAM_BOT_TOKEN = '123456:MOCK_BOT_TOKEN';
    process.env.TELEGRAM_DEFAULT_CHAT_ID = '99999999';

    try {
      const rejectGmail = await draftOrSendEmail({
        mode: 'send',
        accessToken: 'ya29.valid',
        to: 'reject@example.com',
        subject: 'Reject',
        body: 'Bad RFC header',
        authorizedByUser: true,
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { code: 400, message: 'Invalid To header' } }), {
            status: 400,
            headers: { 'content-type': 'application/json' }
          }),
        customBaseDir: tmpBaseDir
      });
      assert.equal(rejectGmail.success, false);
      assert.equal(rejectGmail.recoverable, false);
      assert.equal(rejectGmail.deliveryState, 'failed');

      const rejectTelegram = await sendSmsMessage({
        to: 'tg:99999999',
        body: 'Telegram bad request',
        preferredProvider: 'telegram',
        authorizedByUser: true,
        fetchImpl: async () =>
          new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }), {
            status: 400,
            headers: { 'content-type': 'application/json' }
          }),
        customBaseDir: tmpBaseDir
      });
      assert.equal(rejectTelegram.success, false);
      assert.equal(rejectTelegram.recoverable, false);
      assert.equal(rejectTelegram.deliveryState, 'failed');
    } finally {
      delete process.env.TELEGRAM_BOT_TOKEN;
      delete process.env.TELEGRAM_DEFAULT_CHAT_ID;
    }
  });

  it('7. Network failure sets deliveryState=delivery_status_unknown, recoverable=true, and exhausts retries honestly', async () => {
    process.env.LARUA_GAS_RELAY_URL = 'https://script.google.com/macros/s/test-relay-id/exec';
    process.env.LARUA_GAS_RELAY_SECRET = 'mock_gas_secret';

    try {
      let calls = 0;
      const netFailFetch: FetchLike = async () => {
        calls++;
        throw new Error('ECONNRESET socket hang up');
      };

      const res = await sendSmsMessage({
        to: '+14155550199',
        body: 'Network drop test',
        forceGasRelay: true,
        authorizedByUser: true,
        maxRetries: 2,
        retryDelayMs: 5,
        fetchImpl: netFailFetch,
        customBaseDir: tmpBaseDir
      });

      assert.equal(calls, 3);
      assert.equal(res.success, false);
      assert.equal(res.deliveryState, 'delivery_status_unknown');
      assert.equal(res.deliveryVerified, false);
      assert.equal(res.recoverable, true);
      assert.equal(res.attempts, 3);
      assert.ok(res.receipt?.id);
    } finally {
      delete process.env.LARUA_GAS_RELAY_URL;
      delete process.env.LARUA_GAS_RELAY_SECRET;
    }
  });

  it('8. Duplicate requests with identical idempotencyKey send only once and deduplicate retries', async () => {
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;

    const { generatePairingSession, completePairing, pullPendingOutboxMessages } = await import(
      '../android_companion_bridge.js'
    );
    const pairing = generatePairingSession({ name: 'Idem Phone', phoneNumber: '+14155550101' }, tmpBaseDir);
    const paired = completePairing({ pin: pairing.pin }, tmpBaseDir);

    let emailCalls = 0;
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('gmail.googleapis.com')) {
        emailCalls++;
        return new Response(JSON.stringify({ id: 'gmail_idem_1', threadId: 'thr_idem_1' }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const e1 = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.valid',
      to: 'idem@example.com',
      subject: 'Once Only',
      body: 'Hello once',
      idempotencyKey: 'idem-email-key-1',
      authorizedByUser: true,
      fetchImpl: mockFetch,
      customBaseDir: tmpBaseDir
    });
    const e2 = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.valid',
      to: 'idem@example.com',
      subject: 'Once Only',
      body: 'Hello once',
      idempotencyKey: 'idem-email-key-1',
      authorizedByUser: true,
      fetchImpl: mockFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(emailCalls, 1);
    assert.equal(e1.success, true);
    assert.equal(e2.success, true);
    assert.equal(e2.deduplicated, true);
    assert.equal(e2.providerMessageId, 'gmail_idem_1');

    const s1 = await sendSmsMessage({
      to: '+14155550199',
      body: 'SMS once',
      idempotencyKey: 'idem-sms-key-1',
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    const s2 = await sendSmsMessage({
      to: '+14155550199',
      body: 'SMS once',
      idempotencyKey: 'idem-sms-key-1',
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    const pulled = pullPendingOutboxMessages(paired.deviceToken!, 10, tmpBaseDir);
    assert.equal(pulled.messages.filter((m) => m.body === 'SMS once').length, 1);
    assert.equal(s1.success, true);
    assert.equal(s2.success, true);
    assert.equal(s2.deduplicated, true);
    assert.equal(s2.providerMessageId, s1.providerMessageId);
  });

  it('9. Transient HTTP 503/429 retries recover automatically and record only the final outcome', async () => {
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;

    let attempts = 0;
    const flakyFetch: FetchLike = async () => {
      attempts++;
      if (attempts < 3) {
        return new Response(JSON.stringify({ error: { message: 'Backend Error' } }), { status: 503 });
      }
      return new Response(JSON.stringify({ id: 'gmail_retry_ok', threadId: 'thr_retry_ok' }), { status: 200 });
    };

    const res = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.valid',
      to: 'retry@example.com',
      subject: 'Transient Retry Test',
      body: 'Should succeed on attempt 3',
      maxRetries: 2,
      retryDelayMs: 5,
      authorizedByUser: true,
      fetchImpl: flakyFetch,
      customBaseDir: tmpBaseDir
    });

    assert.equal(attempts, 3);
    assert.equal(res.success, true);
    assert.equal(res.attempts, 3);
    assert.equal(res.providerMessageId, 'gmail_retry_ok');
    const history = getCommunicationHistory({ participant: 'retry@example.com', customBaseDir: tmpBaseDir });
    assert.equal(history.messages.length, 1);
  });

  it('10. Multi-step BoundedTask pauses cleanly on recoverable external failure and completes full workflow on resume', async () => {
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;

    const taskRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-task-continuity-'));
    const taskStateDir = path.join(taskRoot, '.sovereign_state');
    ensureSixTierOpenMemoryStore(taskStateDir);

    const origFetch = globalThis.fetch;
    try {
      const task = createBoundedTask({
        objective: 'Check memory, send briefing email, then consolidate outcome',
        maxSteps: 5,
        customBaseDir: taskStateDir,
        steps: [
          {
            title: 'Search memory context',
            toolName: 'larua_search_memory',
            toolArgs: { query: 'briefing' },
            requiresApproval: false
          },
          {
            title: 'Send briefing email',
            toolName: 'larua_email_manage',
            toolArgs: {
              action: 'send',
              to: 'alex@example.com',
              subject: 'Briefing',
              body: 'Here is your briefing.'
            },
            requiresApproval: false
          },
          {
            title: 'Record task completion in memory',
            toolName: 'larua_record_memory',
            toolArgs: {
              type: 'PROJECT_DECISION',
              key: 'briefing_sent_continuity',
              content: 'Briefing step completed after resume'
            },
            requiresApproval: false
          }
        ]
      });

      const firstRun = await runBoundedTaskUntilBoundary(task.id, {
        authorizedByUser: true,
        customBaseDir: taskStateDir
      });

      assert.equal(firstRun.task.steps[0].status, 'completed');
      assert.equal(firstRun.task.status, 'paused');
      assert.equal(firstRun.task.steps[1].status, 'pending');
      assert.equal(firstRun.task.steps[1].recoverable, true);
      assert.equal(firstRun.task.steps[1].retryCount, 1);
      assert.equal(firstRun.task.steps[1].errorCode, 'GMAIL_AUTH_REQUIRED');
      assert.equal(firstRun.task.steps[2].status, 'pending');

      const resumed = controlBoundedTask(task.id, 'resume', taskStateDir);
      assert.ok(resumed);
      assert.equal(resumed!.status, 'pending');

      let gmailSendCalls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
          gmailSendCalls++;
          return new Response(
            JSON.stringify({ id: 'gmail_task_resumed_1', threadId: 'thr_task_resumed_1' }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const resumedRun = await runBoundedTaskUntilBoundary(task.id, {
        authorizedByUser: true,
        googleAccessToken: 'ya29.restored-token',
        customBaseDir: taskStateDir
      });

      assert.equal(gmailSendCalls, 1);
      assert.equal(resumedRun.task.status, 'completed');
      assert.equal(resumedRun.task.steps[0].status, 'completed');
      assert.equal(resumedRun.task.steps[1].status, 'completed');
      assert.equal(resumedRun.task.steps[2].status, 'completed');
      assert.equal(resumedRun.task.steps[1].output?.providerMessageId, 'gmail_task_resumed_1');
      assert.equal(resumedRun.task.steps[1].output?.deliveryState, 'provider_accepted');
      assert.equal(resumedRun.task.steps[1].output?.deliveryVerified, false);

      // Re-invoking the same step's deterministic idempotencyKey must deduplicate without another provider POST
      const deduped = await draftOrSendEmail({
        mode: 'send',
        accessToken: 'ya29.restored-token',
        to: 'alex@example.com',
        subject: 'Briefing',
        body: 'Here is your briefing.',
        idempotencyKey: `bt_${task.id}_${task.steps[1].id}`,
        authorizedByUser: true,
        customBaseDir: taskStateDir
      });
      assert.equal(deduped.success, true);
      assert.equal(deduped.deduplicated, true);
      assert.equal(gmailSendCalls, 1);
    } finally {
      globalThis.fetch = origFetch;
      if (fs.existsSync(taskRoot)) {
        fs.rmSync(taskRoot, { recursive: true, force: true });
      }
    }
  });

  it('11. GAS relay envelope verification rejects tampered payloads, expired timestamps, and nonce replays; gas_relay/Code.gs passes syntax & secret-hygiene checks', () => {
    const secret = 'super-secret-gas-hmac';
    const seen = new Set<string>();
    const env = buildSignedGasRelayEnvelope(
      'email_send',
      { to: 'alice@example.com', subject: 'Hi', body: 'Body' },
      { secret, callerId: 'larua-backend', idempotencyKey: 'k1' }
    );

    assert.equal(verifySignedGasEnvelope(env, secret, 'larua-backend', seen).ok, true);
    // Replay same nonce must fail
    const replay = verifySignedGasEnvelope(env, secret, 'larua-backend', seen);
    assert.equal(replay.ok, false);
    assert.equal(replay.errorCode, 'REPLAY_DETECTED');

    // Tampered payload must fail
    const freshEnv = buildSignedGasRelayEnvelope(
      'email_send',
      { to: 'alice@example.com', subject: 'Hi', body: 'Body' },
      { secret, callerId: 'larua-backend', idempotencyKey: 'k2' }
    );
    freshEnv.payload = { ...freshEnv.payload, to: 'evil@attacker.com' };
    const tampered = verifySignedGasEnvelope(freshEnv, secret, 'larua-backend', new Set());
    assert.equal(tampered.ok, false);
    assert.equal(tampered.errorCode, 'PAYLOAD_HASH_MISMATCH');

    // Expired timestamp must fail
    const stale = buildSignedGasRelayEnvelope(
      'sms_send',
      { to: '+14155550199', body: 'Hi' },
      { secret, callerId: 'larua-backend', timestamp: Date.now() - 10 * 60 * 1000 }
    );
    const expired = verifySignedGasEnvelope(stale, secret, 'larua-backend', new Set());
    assert.equal(expired.ok, false);
    assert.equal(expired.errorCode, 'TIMESTAMP_EXPIRED');

    // Verify gas_relay/Code.gs exists, parses cleanly as JS, and contains no hardcoded secrets
    const gasCodePath = path.resolve(process.cwd(), 'gas_relay', 'Code.gs');
    const gasManifestPath = path.resolve(process.cwd(), 'gas_relay', 'appsscript.json');
    assert.ok(fs.existsSync(gasCodePath));
    assert.ok(fs.existsSync(gasManifestPath));

    const codeSource = fs.readFileSync(gasCodePath, 'utf8');
    assert.doesNotThrow(() => new Function(codeSource));
    assert.match(codeSource, /hmacSha256Hex/);
    assert.match(codeSource, /CacheService\.getScriptCache/);
    assert.match(codeSource, /PropertiesService\.getScriptProperties/);
    assert.ok(!/AIza|SK[0-9a-f]{32}|ya29\./i.test(codeSource));

    const manifest = JSON.parse(fs.readFileSync(gasManifestPath, 'utf8'));
    assert.ok(Array.isArray(manifest.oauthScopes));
    assert.ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/gmail.send'));
    assert.ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/script.external_request'));

    // Also verify status helper reports non-configured cleanly when no HTTPS GAS URL is set
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;
    const status = getCommunicationProviderStatus();
    assert.equal(status.gasRelay?.configured, false);
  });
});
