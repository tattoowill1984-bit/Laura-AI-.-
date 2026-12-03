import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';

import {
  dispatchReminderPushNotifications,
  encryptWebPushPayload,
  generateVapidKeyPair,
  getOrCreateVapidKeys,
  listPushSubscriptions,
  removePushSubscription,
  savePushSubscription,
  sendPushNotificationToAll,
  signVapidJwt,
  validatePushSubscriptionInput
} from '../push_notifications_engine.js';
import {
  createReminder,
  registerReminderTriggeredListener,
  runReminderMonitorTick
} from '../reminders_engine.js';
import {
  dispatchReminderTelegramNotifications,
  getTelegramBotStatus,
  getTelegramWebhookSecret,
  isTelegramChatIdAllowed,
  pollTelegramUpdates,
  processTelegramWebhookUpdate,
  registerTelegramWebhook,
  sendTelegramBotMessage,
  startTelegramPollingLoop,
  stopTelegramPollingLoop,
  verifyTelegramWebhookRequestSecret
} from '../telegram_bridge.js';
import {
  getCommunicationHistory,
  getCommunicationProviderStatus,
  recordInboundSms,
  sendSmsMessage,
  upsertContact
} from '../communications_engine.js';
import { classifyToolTier, evaluateToolExecutionPolicy } from '../permission_policy_evaluator.js';
import { dispatchCompanionChatTool } from '../larua_control_bridge.js';
import { mapToolToNightwatchCapability } from '../nightwatch/integration.js';

function createFakeSubscriptionKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url')
  };
}

describe('Web Push VAPID & Telegram Bot Transport', () => {
  let tmpRoot = '';
  let tmpBaseDir = '';
  const origEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-push-tg-'));
    tmpBaseDir = path.join(tmpRoot, '.sovereign_state');
    fs.mkdirSync(tmpBaseDir, { recursive: true });
    for (const k of [
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_DEFAULT_CHAT_ID',
      'TELEGRAM_ALLOWED_CHAT_IDS',
      'TELEGRAM_WEBHOOK_SECRET',
      'LARUA_PREFER_TELEGRAM',
      'VAPID_PUBLIC_KEY',
      'VAPID_PRIVATE_KEY',
      'VAPID_SUBJECT'
    ]) {
      origEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    stopTelegramPollingLoop();
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  it('generates persistent VAPID keys and rejects insecure or private push endpoints', () => {
    const keys1 = getOrCreateVapidKeys(tmpBaseDir);
    const keys2 = getOrCreateVapidKeys(tmpBaseDir);
    assert.equal(keys1.publicKey, keys2.publicKey);
    assert.equal(keys1.privateKey, keys2.privateKey);
    assert.equal(Buffer.from(keys1.publicKey, 'base64url').length, 65);
    assert.equal(Buffer.from(keys1.privateKey, 'base64url').length, 32);

    const subKeys = createFakeSubscriptionKeys();
    assert.equal(
      validatePushSubscriptionInput({ endpoint: 'http://fcm.googleapis.com/fcm/send/abc', keys: subKeys }).valid,
      false
    );
    assert.equal(
      validatePushSubscriptionInput({ endpoint: 'https://localhost:8443/push', keys: subKeys }).valid,
      false
    );
    assert.equal(
      validatePushSubscriptionInput({ endpoint: 'https://169.254.169.254/latest', keys: subKeys }).valid,
      false
    );

    const stored = savePushSubscription(
      {
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub-1',
        expirationTime: null,
        keys: subKeys
      },
      'TestUA/1.0',
      tmpBaseDir
    );
    assert.ok(stored.id.startsWith('psub_'));
    assert.equal(listPushSubscriptions(tmpBaseDir).length, 1);
    assert.equal(removePushSubscription('https://fcm.googleapis.com/fcm/send/test-sub-1', tmpBaseDir), true);
    assert.equal(listPushSubscriptions(tmpBaseDir).length, 0);
  });

  it('signs ES256 VAPID JWTs and encrypts RFC 8291 aes128gcm push payloads', () => {
    const vapid = generateVapidKeyPair('mailto:test@example.com');
    const jwt = signVapidJwt('https://fcm.googleapis.com', vapid);
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    assert.equal(header.alg, 'ES256');
    assert.equal(claims.aud, 'https://fcm.googleapis.com');
    assert.equal(claims.sub, 'mailto:test@example.com');

    const rawPub = Buffer.from(vapid.publicKey, 'base64url');
    const pubObj = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: rawPub.subarray(1, 33).toString('base64url'),
        y: rawPub.subarray(33, 65).toString('base64url')
      },
      format: 'jwk'
    });
    const verified = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      { key: pubObj, dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2], 'base64url')
    );
    assert.equal(verified, true);

    const subKeys = createFakeSubscriptionKeys();
    const cipher = encryptWebPushPayload(JSON.stringify({ title: 'Test', body: 'Hello push' }), subKeys);
    assert.equal(cipher.readUInt32BE(16), 4096);
    assert.equal(cipher.readUInt8(20), 65);
    assert.ok(cipher.length > 16 + 4 + 1 + 65 + 16);
  });

  it('dispatches Web Push on triggered reminders and prunes HTTP 410 expired subscriptions', async () => {
    savePushSubscription(
      {
        endpoint: 'https://fcm.googleapis.com/fcm/send/active-endpoint',
        keys: createFakeSubscriptionKeys()
      },
      'ActiveClient',
      tmpBaseDir
    );
    savePushSubscription(
      {
        endpoint: 'https://fcm.googleapis.com/fcm/send/gone-endpoint',
        keys: createFakeSubscriptionKeys()
      },
      'ExpiredClient',
      tmpBaseDir
    );

    const calls: Array<{ url: string; authHeader: string; encoding: string; bodyLen: number }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers || {});
      const bodyBytes = init?.body instanceof Uint8Array ? init.body.length : 0;
      calls.push({
        url,
        authHeader: headers.get('authorization') || '',
        encoding: headers.get('content-encoding') || '',
        bodyLen: bodyBytes
      });
      if (url.includes('gone-endpoint')) {
        return new Response('Gone', { status: 410 });
      }
      return new Response('', { status: 201 });
    };

    let hookDone: Promise<unknown> | null = null;
    const unregister = registerReminderTriggeredListener((triggered, dir) => {
      hookDone = dispatchReminderPushNotifications(triggered, {
        customBaseDir: dir,
        fetchFn: mockFetch
      });
    });

    try {
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      const created = createReminder({ title: 'Call Sarah', dueAt: pastIso, customBaseDir: tmpBaseDir });
      const tick = runReminderMonitorTick(Date.now(), tmpBaseDir);
      assert.equal(tick.newlyTriggered.length, 1);
      assert.equal(tick.newlyTriggered[0].id, created.reminder.id);
      assert.ok(hookDone);
      const summary: any = await hookDone;
      assert.equal(summary.attempted, 2, JSON.stringify(summary));
      assert.equal(summary.delivered, 1, JSON.stringify(summary));
      assert.equal(summary.removedExpired, 1, JSON.stringify(summary));
      assert.equal(calls.length, 2);
      assert.ok(calls[0].authHeader.startsWith('vapid t='));
      assert.equal(calls[0].encoding, 'aes128gcm');
      assert.ok(calls[0].bodyLen > 86);
      assert.equal(listPushSubscriptions(tmpBaseDir).length, 1);

      const secondBroadcast = await sendPushNotificationToAll(
        { title: 'Ping', body: 'Check remaining sub' },
        { customBaseDir: tmpBaseDir, fetchFn: mockFetch }
      );
      assert.equal(secondBroadcast.attempted, 1);
      assert.equal(secondBroadcast.delivered, 1);
    } finally {
      unregister();
    }
  });

  it('fails closed when no numeric chat_id allowlist is configured (bot token alone never permits access)', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:fake-test-token-for-unit-test';
    // Even if someone passes a non-numeric handle, strict numeric allowlist must remain empty and fail closed
    process.env.TELEGRAM_ALLOWED_CHAT_IDS = '@random_username,not-a-number';

    let fetchCalled = false;
    const spyFetch: typeof fetch = async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    };

    assert.equal(isTelegramChatIdAllowed('99887766'), false);
    assert.equal(startTelegramPollingLoop({ onMessage: () => {}, customBaseDir: tmpBaseDir }), false);

    const pollBlocked = await pollTelegramUpdates({
      fetchImpl: spyFetch,
      customBaseDir: tmpBaseDir,
      onMessage: () => {
        throw new Error('onMessage must never execute when allowlist is empty');
      }
    });
    assert.equal(pollBlocked.ok, false);
    assert.equal(pollBlocked.received.length, 0);
    assert.equal(fetchCalled, false);

    const sendBlocked = await sendTelegramBotMessage({
      chatId: '99887766',
      text: 'Should be blocked fail-closed',
      fetchImpl: spyFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(sendBlocked.ok, false);
    assert.equal(sendBlocked.status, 403);
    assert.equal(fetchCalled, false);

    const status = getTelegramBotStatus(tmpBaseDir);
    assert.equal(status.allowlistConfigured, false);
    assert.equal(status.allowlistEnforced, true);
    assert.equal(status.inboundReady, false);
  });

  it('enforces numeric chat-ID allowlist on inbound/outbound and gates Telegram tools under explicit_approval_external', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:fake-test-token-for-unit-test';
    process.env.TELEGRAM_DEFAULT_CHAT_ID = '99887766';
    process.env.TELEGRAM_ALLOWED_CHAT_IDS = '99887766,55443322';

    const sentRequests: Array<{ url: string; body: any }> = [];
    const sendFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      sentRequests.push({ url, body });
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 701, chat: { id: Number(body.chat_id) || body.chat_id } }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    // Un-allowlisted numeric ID and non-numeric handles are rejected at the security boundary
    const blockedOutbound = await sendTelegramBotMessage({
      chatId: '11111111',
      text: 'Should not reach stranger',
      fetchImpl: sendFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(blockedOutbound.ok, false);
    assert.equal(blockedOutbound.status, 403);
    assert.equal(sentRequests.length, 0);

    const blockedHandleOutbound = await sendTelegramBotMessage({
      chatId: '@stranger_handle',
      text: 'Should not reach @handle',
      fetchImpl: sendFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(blockedHandleOutbound.ok, false);
    assert.equal(blockedHandleOutbound.status, 403);
    assert.equal(sentRequests.length, 0);

    const directRes = await sendTelegramBotMessage({
      text: 'Reminder due: Submit taxes',
      fetchImpl: sendFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.messageId, '701');
    assert.equal(sentRequests.length, 1);
    assert.ok(sentRequests[0].url.includes('https://api.telegram.org/bot'));
    assert.equal(sentRequests[0].body.chat_id, '99887766');

    upsertContact({ name: 'Jordan', telegramChatId: '55443322' }, tmpBaseDir);
    const routed = await sendSmsMessage({
      to: 'Jordan',
      body: 'Hey Jordan via Telegram',
      preferredProvider: 'telegram',
      authorizedByUser: true,
      idempotencyKey: 'tg-idem-1',
      fetchImpl: sendFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(routed.success, true);
    assert.equal(routed.executionPath, 'telegram_bot');
    assert.equal(routed.messageRecord?.provider, 'telegram_bot');
    assert.equal(sentRequests[1].body.chat_id, '55443322');

    // Enforce EXTERNAL_COMM_TOOLS + explicit_approval_external tier across ALL Telegram send tools
    assert.equal(classifyToolTier('larua_telegram_manage', { action: 'send' }), 'explicit_approval_external');
    assert.equal(classifyToolTier('larua_telegram_send', { to: 'owner', body: 'hi' }), 'explicit_approval_external');
    assert.equal(classifyToolTier('larua_telegram_manage', { action: 'status' }), 'autonomous_internal');
    assert.equal(mapToolToNightwatchCapability('larua_telegram_manage'), 'external_comms');
    assert.equal(mapToolToNightwatchCapability('larua_telegram_send'), 'external_comms');

    const sendPolicy = evaluateToolExecutionPolicy({
      toolName: 'larua_sms_manage',
      toolArgs: { action: 'send', provider: 'telegram', to: 'tg:55443322', body: 'Hello' },
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(sendPolicy.decision, 'require_approval');
    assert.equal(sendPolicy.tier, 'explicit_approval_external');

    const tgToolPolicy = evaluateToolExecutionPolicy({
      toolName: 'larua_telegram_manage',
      toolArgs: { action: 'send', to: 'tg:55443322', body: 'Hello via larua_telegram_manage' },
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(tgToolPolicy.decision, 'require_approval');
    assert.equal(tgToolPolicy.tier, 'explicit_approval_external');

    const unconfirmedDispatch = await dispatchCompanionChatTool(
      'larua_telegram_manage',
      { action: 'send', to: 'owner', body: 'Should wait for approval' },
      { authorizedByUser: true, customBaseDir: tmpBaseDir, customRoot: tmpRoot }
    );
    assert.equal(unconfirmedDispatch.success, false);
    assert.ok(unconfirmedDispatch.error?.includes('APPROVAL_REQUIRED'));
    assert.equal(unconfirmedDispatch.data?.requiresExactParamApproval, true);
    assert.equal(unconfirmedDispatch.data?.policyTier, 'explicit_approval_external');

    const pollPolicy = evaluateToolExecutionPolicy({
      toolName: 'larua_telegram_manage',
      toolArgs: { action: 'poll' },
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(pollPolicy.decision, 'allow');

    // Poll inbound updates with strict numeric allowlist filtering + update_id dedup
    const pollFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          result: [
            {
              update_id: 101,
              message: {
                message_id: 10,
                chat: { id: 99887766 },
                from: { id: 99887766, first_name: 'Owner', username: 'owner_user' },
                text: 'Check my agenda',
                date: 1700000000
              }
            },
            {
              update_id: 102,
              message: {
                message_id: 11,
                chat: { id: 11111111 },
                from: { id: 11111111, first_name: 'Stranger' },
                text: 'Ignore me',
                date: 1700000005
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const poll1 = await pollTelegramUpdates({
      fetchImpl: pollFetch,
      customBaseDir: tmpBaseDir,
      onMessage: (msg) => {
        recordInboundSms(
          {
            from: msg.chatId,
            senderName: msg.senderName,
            body: msg.text,
            messageSid: String(msg.messageId),
            provider: 'telegram_bot',
            executionPath: 'telegram_bot'
          },
          tmpBaseDir
        );
      }
    });
    assert.equal(poll1.ok, true);
    assert.equal(poll1.received.length, 1);
    assert.equal(poll1.received[0].chatId, '99887766');
    assert.equal(poll1.ignoredUnauthorized, 1);
    assert.equal(poll1.lastUpdateId, 102);

    // Repeating same update_id should yield 0 newly processed messages
    const poll2 = await pollTelegramUpdates({ fetchImpl: pollFetch, customBaseDir: tmpBaseDir });
    assert.equal(poll2.received.length, 0);

    const history = getCommunicationHistory({ channel: 'sms', customBaseDir: tmpBaseDir });
    assert.ok(history.messages.some((m) => m.provider === 'telegram_bot' && m.direction === 'inbound' && m.participant === '99887766'));
    assert.ok(!history.messages.some((m) => m.participant === '11111111'));
    assert.ok(history.messages.some((m) => m.provider === 'telegram_bot' && m.direction === 'outbound'));

    const status = getCommunicationProviderStatus(tmpBaseDir);
    assert.equal(status.telegram?.configured, true);
    assert.equal(status.telegram?.allowlistConfigured, true);
    assert.equal(status.telegram?.allowlistEnforced, true);
    assert.equal(getTelegramBotStatus(tmpBaseDir).lastUpdateId, 102);
  });

  it('dispatches due reminders to allowlisted Telegram chat with deduplication', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:fake-test-token-for-unit-test';
    process.env.TELEGRAM_DEFAULT_CHAT_ID = '99887766';

    const sentPayloads: Array<{ chat_id: string; text: string }> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      sentPayloads.push(body);
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 888, chat: { id: 99887766 } } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    let hookDone: Promise<unknown> | null = null;
    const unregister = registerReminderTriggeredListener((triggered, dir) => {
      hookDone = dispatchReminderTelegramNotifications(triggered, {
        customBaseDir: dir,
        fetchImpl: mockFetch
      });
    });

    try {
      const pastIso = new Date(Date.now() - 30_000).toISOString();
      const { reminder } = createReminder({
        title: 'Take evening meds',
        dueAt: pastIso,
        timezone: 'America/Los_Angeles',
        customBaseDir: tmpBaseDir
      });
      const tick = runReminderMonitorTick(Date.now(), tmpBaseDir);
      assert.equal(tick.newlyTriggered.length, 1);
      assert.ok(hookDone);
      const summary: any = await hookDone;
      assert.equal(summary.attempted, 1);
      assert.equal(summary.sent, 1);
      assert.equal(sentPayloads.length, 1);
      assert.equal(sentPayloads[0].chat_id, '99887766');
      assert.ok(sentPayloads[0].text.includes('Take evening meds'));

      // Re-dispatching same triggered reminder ID must deduplicate
      const secondTry = await dispatchReminderTelegramNotifications([reminder], {
        customBaseDir: tmpBaseDir,
        fetchImpl: mockFetch
      });
      assert.equal(secondTry.sent, 0);
      assert.equal(secondTry.skipped, 1);
      assert.equal(sentPayloads.length, 1);
    } finally {
      unregister();
    }
  });

  it('verifies HTTPS webhook secret, rejects un-allowlisted chats, and registers HTTPS webhooks', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:fake-test-token-for-unit-test';
    process.env.TELEGRAM_DEFAULT_CHAT_ID = '99887766';

    const secret = getTelegramWebhookSecret();
    assert.ok(secret.length >= 16);
    assert.equal(verifyTelegramWebhookRequestSecret(secret), true);
    assert.equal(verifyTelegramWebhookRequestSecret('wrong-secret'), false);

    // Non-allowlisted chat via webhook is ignored before onMessage runs
    let deliveredCount = 0;
    const unauthorizedRes = await processTelegramWebhookUpdate(
      {
        update_id: 501,
        message: {
          message_id: 51,
          chat: { id: 11111111 },
          from: { id: 11111111, first_name: 'Stranger' },
          text: 'Remind me to do something bad',
          date: 1700000100
        }
      },
      {
        customBaseDir: tmpBaseDir,
        onMessage: () => {
          deliveredCount++;
        }
      }
    );
    assert.equal(unauthorizedRes.ok, true);
    assert.equal(unauthorizedRes.accepted, false);
    assert.equal(unauthorizedRes.ignoredUnauthorized, true);
    assert.equal(deliveredCount, 0);

    // Allowlisted owner chat via webhook passes once and deduplicates duplicate update_id
    const ownerMsgs: string[] = [];
    const ownerUpdate = {
      update_id: 502,
      message: {
        message_id: 52,
        chat: { id: 99887766 },
        from: { id: 99887766, first_name: 'Will' },
        text: 'Remind me in 5 minutes to stretch',
        date: 1700000120
      }
    };
    const okRes = await processTelegramWebhookUpdate(ownerUpdate, {
      customBaseDir: tmpBaseDir,
      onMessage: (m) => {
        ownerMsgs.push(m.text);
      }
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.accepted, true);
    assert.deepEqual(ownerMsgs, ['Remind me in 5 minutes to stretch']);

    const dupRes = await processTelegramWebhookUpdate(ownerUpdate, {
      customBaseDir: tmpBaseDir,
      onMessage: (m) => {
        ownerMsgs.push(m.text);
      }
    });
    assert.equal(dupRes.duplicate, true);
    assert.equal(ownerMsgs.length, 1);

    // Reject http:// or localhost webhook URLs
    const badWh = await registerTelegramWebhook({
      webhookUrl: 'http://localhost:3000/api/comms/telegram/webhook',
      customBaseDir: tmpBaseDir
    });
    assert.equal(badWh.ok, false);

    // Register public https:// webhook with secret_token over HTTPS
    const whCalls: Array<{ url: string; body: any }> = [];
    const whFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      whCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify({ ok: true, result: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };
    const goodWh = await registerTelegramWebhook({
      webhookUrl: 'https://larua.example.com/api/comms/telegram/webhook',
      fetchImpl: whFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(goodWh.ok, true);
    assert.equal(whCalls.length, 1);
    assert.ok(whCalls[0].url.includes('/setWebhook'));
    assert.equal(whCalls[0].body.url, 'https://larua.example.com/api/comms/telegram/webhook');
    assert.equal(whCalls[0].body.secret_token, secret);
    assert.equal(getTelegramBotStatus(tmpBaseDir).webhookConfigured, true);
  });
});
