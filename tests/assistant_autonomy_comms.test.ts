import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

process.env.NODE_ENV = 'test';

import { evaluateAssistantActionJudgment } from '../assistant_judgment.js';
import {
  draftOrSendEmail,
  getCommunicationHistory,
  getCommunicationProviderStatus,
  listContacts,
  listOrSearchEmails,
  normalizePhoneNumber,
  organizeEmailMessage,
  readEmailOrThread,
  recordInboundSms,
  refreshSmsDeliveryStatus,
  sendSmsMessage,
  upsertContact,
  verifyTwilioSignature
} from '../communications_engine.js';
import { completePairing, generatePairingSession } from '../android_companion_bridge.js';
import { completePairing, generatePairingSession } from '../android_companion_bridge.js';
import {
  createReminder,
  deleteReminder,
  getOverdueReminders,
  runReminderMonitorTick,
  snoozeReminder,
  updateReminder
} from '../reminders_engine.js';
import {
  buildPersistentIdentityContinuitySnapshot,
  renderIdentityContinuityPromptBlock
} from '../assistant_continuity_snapshot.js';
import {
  appendExperientialEntry,
  ensureSixTierOpenMemoryStore
} from '../open_memory_store.js';
import {
  loadLlmConnectionState,
  saveLlmConnectionState
} from '../llm_connection_manager.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import { validateRuntimeClaims } from '../runtime_claim_validator.js';
import {
  ASSISTANT_CAPABILITY_TOOL_DECLARATIONS,
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  dispatchCompanionChatTool
} from '../larua_control_bridge.js';
import { executeFollowThroughCycle, runSituationalObservationPass } from '../assistant_followup_engine.js';
import { createBoundedTask, deleteBoundedTask, loadBoundedTasks } from '../bounded_tasks.js';
import { callOpenAiCompatibleEngine } from '../swappable_engine.js';
import http from 'node:http';

const STATE_FILES_TO_RESTORE = [
  path.resolve(process.cwd(), '.sovereign_state', 'reminders.json'),
  path.resolve(process.cwd(), '.sovereign_state', 'action_receipts.json'),
  path.resolve(process.cwd(), '.sovereign_state', 'communications.json'),
  path.resolve(process.cwd(), '.sovereign_state', 'assistant_followups.json'),
  path.resolve(process.cwd(), '.sovereign_state', 'bounded_tasks.json')
];

describe('LARUA Autonomy, Judgment, Persistence & Real Communications Suite', () => {
  let tmpBaseDir = '';
  const savedSnapshots = new Map<string, string | null>();
  const savedEnv: Record<string, string | undefined> = {};

  const snapshotEnv = (keys: string[]) => {
    for (const k of keys) {
      savedEnv[k] = process.env[k];
    }
  };

  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  before(() => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-autonomy-comms-'));
    ensureSixTierOpenMemoryStore(tmpBaseDir);
    for (const filePath of STATE_FILES_TO_RESTORE) {
      savedSnapshots.set(filePath, fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null);
    }
    snapshotEnv([
      'TWILIO_ACCOUNT_SID',
      'TWILIO_AUTH_TOKEN',
      'TWILIO_FROM_NUMBER',
      'LARUA_OWNER_PHONE_NUMBER',
      'TWILIO_WEBHOOK_AUTH_TOKEN'
    ]);
  });

  after(() => {
    restoreEnv();
    for (const [filePath, prev] of savedSnapshots.entries()) {
      if (prev === null) {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } else {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, prev, 'utf8');
      }
    }
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('1. Judgment Engine chooses act_now, ask_clarification, wait_or_defer, and decline coherently', () => {
    const act = evaluateAssistantActionJudgment({
      actionType: 'email_send',
      channel: 'email',
      targetRecipient: 'alex@example.com',
      recipientResolved: true,
      subject: 'Meeting follow-up',
      content: 'Sharing the summary from our design sync today.',
      explicitUserRequest: true,
      authorizedByUser: true,
      confidence: 0.92,
      localHour: 14,
      recordReceipt: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(act.verdict, 'act_now');

    const secretLeak = evaluateAssistantActionJudgment({
      actionType: 'email_send',
      channel: 'email',
      targetRecipient: 'alex@example.com',
      recipientResolved: true,
      subject: 'Credentials',
      content: 'Here is my live token: AIzaSyA123456789012345678901234567890',
      explicitUserRequest: true,
      authorizedByUser: true,
      localHour: 14,
      recordReceipt: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(secretLeak.verdict, 'decline');
    assert.equal(secretLeak.factors.privacySafe, false);

    const unauth = evaluateAssistantActionJudgment({
      actionType: 'sms_send',
      channel: 'sms',
      targetRecipient: '+14155550101',
      recipientResolved: true,
      content: 'Checking in',
      authorizedByUser: false,
      localHour: 14,
      recordReceipt: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(unauth.verdict, 'decline');

    const financial = evaluateAssistantActionJudgment({
      actionType: 'financial_or_legal',
      channel: 'email',
      targetRecipient: 'billing@example.com',
      recipientResolved: true,
      content: 'Wire $5000 immediately',
      explicitUserRequest: false,
      authorizedByUser: true,
      localHour: 14,
      recordReceipt: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(financial.verdict, 'decline');

    const clarify = evaluateAssistantActionJudgment({
      actionType: 'email_send',
      channel: 'email',
      targetRecipient: 'Alex',
      recipientResolved: false,
      ambiguousMatches: ['Alex One <a1@example.com>', 'Alex Two <a2@example.com>'],
      subject: 'Status',
      content: 'Checking in',
      explicitUserRequest: true,
      authorizedByUser: true,
      localHour: 14,
      recordReceipt: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(clarify.verdict, 'ask_clarification');
    assert.ok(clarify.clarifyingQuestion);

    const dupDefer = evaluateAssistantActionJudgment({
      actionType: 'sms_send',
      channel: 'sms',
      targetRecipient: '+14155550101',
      recipientResolved: true,
      content: 'Ping!',
      explicitUserRequest: false,
      authorizedByUser: true,
      recentDuplicateCount: 1,
      localHour: 14,
      recordReceipt: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(dupDefer.verdict, 'wait_or_defer');

    const quietDefer = evaluateAssistantActionJudgment({
      actionType: 'sms_send',
      channel: 'sms',
      targetRecipient: '+14155550101',
      recipientResolved: true,
      content: 'Non-urgent update',
      explicitUserRequest: false,
      authorizedByUser: true,
      isUrgent: false,
      localHour: 23,
      quietHours: { startHour: 22, endHour: 7 },
      recordReceipt: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(quietDefer.verdict, 'wait_or_defer');
  });

  it('2. Gmail integration rejects missing token cleanly and executes real list/read/organize/draft/send/reply & error paths via fetch', async () => {
    const missingTokenRes = await listOrSearchEmails({
      accessToken: '',
      customBaseDir: tmpBaseDir
    });
    assert.equal(missingTokenRes.success, false);
    assert.equal(missingTokenRes.errorCode, 'GMAIL_AUTH_REQUIRED');

    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const mockGmailFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      const method = (init?.method || 'GET').toUpperCase();
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });

      if (url.includes('/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'msg_1', threadId: 'thr_1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('/messages/msg_1?format=metadata')) {
        return new Response(
          JSON.stringify({
            id: 'msg_1',
            threadId: 'thr_1',
            snippet: 'Quarterly roadmap review',
            labelIds: ['INBOX', 'UNREAD'],
            payload: {
              headers: [
                { name: 'From', value: 'Jordan Lee <jordan@example.com>' },
                { name: 'To', value: 'tattoowill1984@gmail.com' },
                { name: 'Subject', value: 'Roadmap Review' },
                { name: 'Date', value: 'Thu, 27 Nov 2026 10:00:00 -0800' }
              ]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/threads/thr_1?format=full')) {
        const b64 = Buffer.from('Can we move the review to 2pm?', 'utf8').toString('base64url');
        return new Response(
          JSON.stringify({
            id: 'thr_1',
            messages: [
              {
                id: 'msg_1',
                threadId: 'thr_1',
                labelIds: ['INBOX', 'UNREAD'],
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'Jordan Lee <jordan@example.com>' },
                    { name: 'To', value: 'tattoowill1984@gmail.com' },
                    { name: 'Subject', value: 'Roadmap Review' },
                    { name: 'Message-ID', value: '<msg1@example.com>' }
                  ],
                  body: { data: b64 }
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/messages/msg_1/modify')) {
        return new Response(JSON.stringify({ id: 'msg_1', labelIds: ['INBOX'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.endsWith('/drafts')) {
        return new Response(JSON.stringify({ id: 'draft_99', message: { id: 'msg_d99', threadId: 'thr_1' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.endsWith('/messages/send')) {
        return new Response(JSON.stringify({ id: 'sent_42', threadId: 'thr_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ error: { message: 'Unexpected URL' } }), { status: 404 });
    };

    const listRes = await listOrSearchEmails({
      accessToken: 'ya29.test-token',
      query: 'is:unread',
      fetchImpl: mockGmailFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(listRes.success, true);
    assert.equal(listRes.messages?.length, 1);
    assert.equal(listRes.messages?.[0].unread, true);
    assert.equal(listRes.messages?.[0].subject, 'Roadmap Review');

    const contacts = listContacts(tmpBaseDir);
    assert.ok(contacts.some((c) => c.emails.includes('jordan@example.com')));

    const threadRes = await readEmailOrThread({
      accessToken: 'ya29.test-token',
      threadId: 'thr_1',
      fetchImpl: mockGmailFetch
    });
    assert.equal(threadRes.success, true);
    assert.match(threadRes.messages?.[0].bodyText || '', /2pm/);

    const orgRes = await organizeEmailMessage({
      accessToken: 'ya29.test-token',
      messageId: 'msg_1',
      operation: 'mark_read',
      fetchImpl: mockGmailFetch
    });
    assert.equal(orgRes.success, true);

    const draftRes = await draftOrSendEmail({
      mode: 'draft',
      accessToken: 'ya29.test-token',
      to: 'Jordan Lee',
      subject: 'Re: Roadmap Review',
      body: '2pm works great — let us lock it in.',
      threadId: 'thr_1',
      inReplyTo: '<msg1@example.com>',
      fetchImpl: mockGmailFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(draftRes.success, true);
    assert.equal(draftRes.status, 'drafted');

    const sendRes = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.test-token',
      to: 'jordan@example.com',
      subject: 'Re: Roadmap Review',
      body: 'Confirmed for 2pm tomorrow.',
      threadId: 'thr_1',
      inReplyTo: '<msg1@example.com>',
      fetchImpl: mockGmailFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(sendRes.success, true);
    assert.equal(sendRes.status, 'sent');
    assert.equal(sendRes.providerMessageId, 'sent_42');
    assert.equal(sendRes.threadId, 'thr_1');

    const failFetch = async (): Promise<Response> =>
      new Response(JSON.stringify({ error: { message: 'Insufficient Permission' } }), { status: 403 });
    const errRes = await draftOrSendEmail({
      mode: 'send',
      accessToken: 'ya29.bad',
      to: 'jordan@example.com',
      subject: 'Second check',
      body: 'Unique failure check message body.',
      fetchImpl: failFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(errRes.success, false);
    assert.equal(errRes.status, 'failed');
    assert.equal(errRes.errorCode, 'GMAIL_AUTH_REQUIRED');
  });

  it('3. SMS/Twilio enforces honest missing-env failure, real REST delivery + status refresh, HMAC-SHA1 verification & inbound webhooks', async () => {
    assert.equal(normalizePhoneNumber('(415) 555-0199'), '+14155550199');
    assert.equal(normalizePhoneNumber('+44 20 7946 0958'), '+442079460958');

    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_FROM_NUMBER;

    const statusBefore = getCommunicationProviderStatus();
    assert.equal(statusBefore.sms.configured, false);
    assert.ok(statusBefore.sms.missingEnvVars.includes('TWILIO_ACCOUNT_SID'));

    const unconfiguredSend = await sendSmsMessage({
      to: '+14155550199',
      body: 'Real check without Twilio credentials',
      customBaseDir: tmpBaseDir
    });
    assert.equal(unconfiguredSend.success, false);
    assert.equal(unconfiguredSend.status, 'failed');
    assert.equal(unconfiguredSend.errorCode, 'UNCONFIGURED_SMS_PROVIDER');

    process.env.TWILIO_ACCOUNT_SID = 'AC00000000000000000000000000000000';
    process.env.TWILIO_AUTH_TOKEN = 'test_twilio_auth_token_12345';
    process.env.TWILIO_FROM_NUMBER = '+14155550000';
    process.env.LARUA_OWNER_PHONE_NUMBER = '+14155550111';

    const mockTwilioFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      if ((init?.method || 'GET').toUpperCase() === 'POST' && url.includes('/Messages.json')) {
        return new Response(JSON.stringify({ sid: 'SM_TEST_123', status: 'queued' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.includes('/Messages/SM_TEST_123.json')) {
        return new Response(JSON.stringify({ sid: 'SM_TEST_123', status: 'delivered' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('{}', { status: 404 });
    };

    const smsSent = await sendSmsMessage({
      to: 'owner',
      body: 'Deployment pipeline finished cleanly.',
      fetchImpl: mockTwilioFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(smsSent.success, true);
    assert.equal(smsSent.status, 'queued');
    assert.equal(smsSent.providerMessageId, 'SM_TEST_123');
    assert.equal(smsSent.messageRecord?.recipient, '+14155550111');

    const refreshed = await refreshSmsDeliveryStatus(smsSent.messageRecord!.id, mockTwilioFetch, tmpBaseDir);
    assert.equal(refreshed.success, true);
    assert.equal(refreshed.record?.status, 'delivered');

    // Verify Twilio HMAC-SHA1 webhook signature validation
    const webhookUrl = 'https://example.ngrok.io/api/comms/sms/webhook';
    const params = { From: '+14155550199', To: '+14155550000', Body: 'On my way!', MessageSid: 'SM_IN_99' };
    const signedData =
      webhookUrl +
      Object.keys(params)
        .sort()
        .map((k) => `${k}${params[k as keyof typeof params]}`)
        .join('');
    const validSig = crypto
      .createHmac('sha1', process.env.TWILIO_AUTH_TOKEN!)
      .update(signedData, 'utf8')
      .digest('base64');

    assert.equal(verifyTwilioSignature(webhookUrl, params, validSig, process.env.TWILIO_AUTH_TOKEN), true);
    assert.equal(verifyTwilioSignature(webhookUrl, params, 'invalid_sig', process.env.TWILIO_AUTH_TOKEN), false);

    upsertContact({ name: 'Morgan', phone: '+14155550199' }, tmpBaseDir);
    const inbound = recordInboundSms(
      { from: '+14155550199', to: '+14155550000', body: 'On my way!', messageSid: 'SM_IN_99' },
      tmpBaseDir
    );
    assert.equal(inbound.record.direction, 'inbound');
    assert.equal(inbound.record.status, 'received');
    assert.equal(inbound.contact.name, 'Morgan');

    const history = getCommunicationHistory({ channel: 'sms', limit: 20, customBaseDir: tmpBaseDir });
    assert.ok(history.messages.some((m) => m.direction === 'inbound' && m.participant === '+14155550199'));
  });

  it('4. Reminders support editing, rescheduling, snoozing, overdue detection across restart ticks, and notice surfacing', () => {
    const pastIso = new Date(Date.now() - 10 * 60_000).toISOString();
    const created = createReminder({
      title: 'Check server backups',
      dueAt: pastIso,
      timezone: 'UTC',
      sourceText: 'Remind me to check server backups'
    });

    const overdueBefore = getOverdueReminders();
    assert.ok(overdueBefore.some((r) => r.id === created.reminder.id));

    const tick = runReminderMonitorTick();
    assert.ok(tick.newlyTriggered.some((r) => r.id === created.reminder.id));

    const obs = runSituationalObservationPass({ customBaseDir: tmpBaseDir });
    assert.ok(obs.newlyCreatedNotices.some((n) => n.category === 'reminder_overdue' || n.category === 'reminder_due'));

    const edited = updateReminder(created.reminder.id, {
      title: 'Check encrypted offsite backups',
      timezone: 'America/Los_Angeles'
    });
    assert.equal(edited?.title, 'Check encrypted offsite backups');
    assert.equal(edited?.timezone, 'America/Los_Angeles');

    const snoozed = snoozeReminder(created.reminder.id, 30);
    assert.equal(snoozed?.status, 'pending');
    assert.equal(snoozed?.snoozeCount, 1);
    assert.ok(Date.parse(snoozed!.dueAt) > Date.now() + 20 * 60_000);

    const removed = deleteReminder(created.reminder.id);
    assert.equal(removed, true);
  });

  it('5. Persistent LARUA identity & autobiographical continuity survive reasoning engine switches without claiming consciousness', async () => {
    appendExperientialEntry(
      {
        episodeType: 'conversation',
        summary: 'Coordinated release checklist with owner',
        outcome: 'success',
        provenance: 'continuity-test',
        tags: ['release']
      },
      tmpBaseDir
    );

    const stateBefore = loadLlmConnectionState(tmpBaseDir);
    stateBefore.activeEngineId = 'gemini-4-hydrogen';
    stateBefore.activeModelName = 'gemini-2.5-pro';
    saveLlmConnectionState(stateBefore, tmpBaseDir);

    const snapA = buildPersistentIdentityContinuitySnapshot({
      customBaseDir: tmpBaseDir,
      gmailSessionConnected: false
    });

    const stateAfter = loadLlmConnectionState(tmpBaseDir);
    stateAfter.activeEngineId = 'local-openai-compatible';
    stateAfter.activeModelName = 'qwen2.5-coder:14b';
    saveLlmConnectionState(stateAfter, tmpBaseDir);

    const snapB = buildPersistentIdentityContinuitySnapshot({
      customBaseDir: tmpBaseDir,
      gmailSessionConnected: true
    });

    assert.equal(snapA.identity.name, 'Larua');
    assert.equal(snapB.identity.entityId, snapA.identity.entityId);
    assert.equal(snapB.identity.manifestChainValid, true);
    assert.equal(snapB.connectedResources.activeEngineId, 'local-openai-compatible');
    assert.equal(snapB.connectedResources.gmailSessionConnected, true);
    assert.ok(snapB.autobiographicalContinuity.experientialEpisodesCount >= 1);

    const promptBlock = renderIdentityContinuityPromptBlock(snapB);
    assert.match(promptBlock, /Identity: Larua \(larua-sovereign-assistant\)/);
    assert.match(promptBlock, /not a claim of human consciousness/i);

    const reply = await synthesizeSovereignIntelligenceResponse('Who are you and what is your name?', {
      googleAccessToken: 'tok',
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.match(reply, /LARUA/i);
    assert.match(reply, /local-openai-compatible/i);
    assert.match(reply, /without claiming consciousness/i);
  });

  it('6. Runtime claim validator catches unexecuted email/SMS claims while allowing verified executions', () => {
    const fakeClaim = validateRuntimeClaims({
      responseText: 'I sent an email to Alex. I sent an SMS right now.',
      actualEngine: 'deterministic-manifest-engine',
      requestedEngine: 'deterministic-manifest-engine',
      toolsUsed: [],
      receipts: [],
      blockedOrUnavailable: [],
      webGroundingEngaged: false,
      citationsCount: 0,
      memoryEnabled: true,
      savedMemoriesCount: 0,
      createdReminder: false,
      browsedUrlsCount: 0
    });
    assert.equal(fakeClaim.status, 'discrepancy_corrected');
    assert.ok(fakeClaim.discrepancies.some((d) => d.category === 'email_send'));
    assert.ok(fakeClaim.discrepancies.some((d) => d.category === 'sms_send'));
    assert.match(fakeClaim.validatedText, /Runtime Verification Notice/);

    const verifiedClaim = validateRuntimeClaims({
      responseText: 'I sent an email to Alex.',
      actualEngine: 'gemini-4-hydrogen',
      requestedEngine: 'gemini-4-hydrogen',
      toolsUsed: ['larua_email_manage'],
      receipts: [
        {
          id: 'rc_email_1',
          timestamp: new Date().toISOString(),
          actionType: 'email_send',
          actor: 'larua-gmail',
          capabilityUsed: 'communications_engine.draftOrSendEmail',
          riskLevel: 'medium',
          reversible: false,
          executor: 'larua-gmail',
          inputHash: 'abc123',
          summary: 'Sent email to alex@example.com',
          outcome: 'executed',
          provenance: 'Gmail ID m1'
        }
      ],
      blockedOrUnavailable: [],
      webGroundingEngaged: false,
      citationsCount: 0,
      memoryEnabled: true,
      savedMemoriesCount: 0,
      createdReminder: false,
      browsedUrlsCount: 0
    });
    assert.equal(verifiedClaim.status, 'verified_accurate');
    assert.equal(verifiedClaim.discrepancies.length, 0);
  });

  it('7. Tool bridge preserves legacy declaration lengths and executes new assistant capability tools', async () => {
    assert.equal(COMPANION_CHAT_TOOL_DECLARATIONS.length, 9);
    assert.equal(CHAT_AUTONOMOUS_TOOL_DECLARATIONS.length, 13);
    assert.equal(ASSISTANT_CAPABILITY_TOOL_DECLARATIONS.length, 4);

    const judgmentRes = await dispatchCompanionChatTool('larua_evaluate_judgment', {
      actionType: 'email_send',
      channel: 'email',
      targetRecipient: 'alex@example.com',
      subject: 'Hello',
      content: 'Checking on project status.',
      explicitUserRequest: true
    });
    assert.equal(judgmentRes.success, true);
    assert.equal(judgmentRes.data.verdict, 'act_now');

    const overdueRes = await dispatchCompanionChatTool('larua_manage_reminder', {
      action: 'list_overdue'
    });
    assert.equal(overdueRes.success, true);
    assert.ok(Array.isArray(overdueRes.data.overdue));

    const smsStatusRes = await dispatchCompanionChatTool('larua_sms_manage', {
      action: 'status'
    });
    assert.equal(smsStatusRes.success, true);
    assert.equal(smsStatusRes.data.provider, 'twilio');

    const emailNoAuthRes = await dispatchCompanionChatTool('larua_email_manage', {
      action: 'list'
    });
    assert.equal(emailNoAuthRes.success, false);
    assert.match(String(emailNoAuthRes.error || ''), /not connected|sign in/i);
  });

  it('8. End-to-end autonomy: runToCompletion tasks, full follow-through, conversational Tier 4 routing, and OpenAI turn-cap summary', async () => {
    // A. larua_create_bounded_task with runToCompletion: true executes all planned steps immediately (isolated via customRoot)
    const testWorkspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-e2e-ws-'));
    try {
      fs.writeFileSync(path.join(testWorkspaceRoot, 'package.json'), JSON.stringify({ name: 'larua-test', version: '1.0.0' }), 'utf8');
      const created = await dispatchCompanionChatTool(
        'larua_create_bounded_task',
        { objective: 'Audit package.json readiness', maxSteps: 5, runToCompletion: true },
        { authorizedByUser: true, source: 'test_end_to_end', customRoot: testWorkspaceRoot }
      );
      assert.equal(created.success, true);
      assert.equal(created.data.status, 'completed');
      assert.ok(created.data.stepsExecuted >= 2);
      assert.ok(Array.isArray(created.data.receipts) && created.data.receipts.length >= 2);
    } finally {
      fs.rmSync(testWorkspaceRoot, { recursive: true, force: true });
    }

    // B. executeFollowThroughCycle runs an entire multi-step bounded task to completion instead of dribbling 1 step
    const multiStepTask = createBoundedTask({
      objective: 'Verify follow-through finishes all steps',
      maxSteps: 4,
      customBaseDir: tmpBaseDir,
      steps: [
        { title: 'Step 1 health', toolName: 'larua_get_health' },
        { title: 'Step 2 diagnostics', toolName: 'larua_get_diagnostics' }
      ]
    });
    const ft = await executeFollowThroughCycle({ customBaseDir: tmpBaseDir, isAutonomousRunning: true });
    assert.equal(ft.advancedTask?.id, multiStepTask.id);
    assert.equal(ft.advancedTask?.status, 'completed');
    assert.equal(ft.advancedTask?.stepsExecuted, 2);
    const reloaded = loadBoundedTasks(tmpBaseDir).find((t) => t.id === multiStepTask.id);
    assert.equal(reloaded?.status, 'completed');
    deleteBoundedTask(multiStepTask.id, tmpBaseDir);

    // C. Conversational Tier 4 routing tolerates polite prefixes and routes assistant tools deterministically
    const observed: string[] = [];
    const followupsResp = await synthesizeSovereignIntelligenceResponse(
      'Hey Larua, can you please list open follow-ups?',
      {
        authorizedByUser: true,
        onToolExecuted: (ev) => observed.push(ev.toolName),
        diagnosticContext: { customBaseDir: tmpBaseDir }
      }
    );
    assert.match(followupsResp, /larua_manage_followup/);
    assert.ok(observed.includes('larua_manage_followup'));

    const memResp = await synthesizeSovereignIntelligenceResponse(
      'Please search my memory for release checklist',
      {
        authorizedByUser: true,
        onToolExecuted: (ev) => observed.push(ev.toolName),
        diagnosticContext: { customBaseDir: tmpBaseDir }
      }
    );
    assert.match(memResp, /larua_search_memory/);
    assert.ok(observed.includes('larua_search_memory'));

    // D. OpenAI-compatible loop summarizes tool executions instead of throwing if maxToolTurns is hit
    let turnCallCount = 0;
    const mockOaiServer = http.createServer((req, res) => {
      turnCallCount++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (turnCallCount === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'tc_1', type: 'function', function: { name: 'larua_get_health', arguments: '{}' } }
                  ]
                }
              }
            ]
          })
        );
      } else {
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Health verified cleanly after tool turn.' } }]
          })
        );
      }
    });
    await new Promise<void>((resolve) => mockOaiServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockOaiServer.address() as { port: number };
    try {
      const oaiRes = await callOpenAiCompatibleEngine('Check health', 'System', {
        localEndpointOverride: `http://127.0.0.1:${addr.port}/v1`,
        localModelOverride: 'mock-model',
        maxToolTurns: 1,
        tools: [
          {
            type: 'function',
            function: { name: 'larua_get_health', description: 'Health check', parameters: { type: 'object', properties: {} } }
          }
        ],
        executeTool: async (call) => dispatchCompanionChatTool(call.name, call.args)
      });
      assert.ok(oaiRes);
      assert.deepEqual(oaiRes!.toolsUsed, ['larua_get_health']);
      assert.match(oaiRes!.text, /Health verified cleanly/);
    } finally {
      await new Promise<void>((resolve) => mockOaiServer.close(() => resolve()));
    }
  });

  it('9. Tier 4 autoConfirmSafeOutbound sends safe owner-initiated messages directly while pausing on secrets or unresolved recipients', async () => {
    const autoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-auto-confirm-'));
    try {
      const pairing = generatePairingSession({ name: 'Test Pixel', phoneNumber: '+14155550111' }, autoDir);
      const paired = completePairing({ pin: pairing.pin }, autoDir);
      assert.equal(paired.success, true);

      // 1. Strict background / preview mode (autoConfirmSafeOutbound: false) still pauses
      const pausedProposals: any[] = [];
      const pausedResp = await synthesizeSovereignIntelligenceResponse(
        'text to +14155550199: Checking in cleanly',
        {
          authorizedByUser: true,
          requireOutboundSendApproval: true,
          autoConfirmSafeOutbound: false,
          onOutboundApprovalRequired: (p) => pausedProposals.push(p),
          diagnosticContext: { customBaseDir: autoDir }
        }
      );
      assert.equal(pausedProposals.length, 1);
      assert.match(pausedResp, /Approve & Send/);

      // 2. Owner live-chat mode (autoConfirmSafeOutbound: true) with clean message dispatches directly
      const autoProposals: any[] = [];
      const executedTools: string[] = [];
      const autoResp = await synthesizeSovereignIntelligenceResponse(
        'text to +14155550199: Checking in cleanly',
        {
          authorizedByUser: true,
          requireOutboundSendApproval: true,
          autoConfirmSafeOutbound: true,
          onOutboundApprovalRequired: (p) => autoProposals.push(p),
          onToolExecuted: (ev) => executedTools.push(ev.toolName),
          diagnosticContext: { customBaseDir: autoDir }
        }
      );
      assert.equal(autoProposals.length, 0);
      assert.ok(executedTools.includes('larua_sms_manage'));
      assert.match(autoResp, /larua_sms_manage/);
      assert.match(autoResp, /android_companion/);

      // 3. Sensitive disclosure still pauses even when autoConfirmSafeOutbound is true
      const secretProposals: any[] = [];
      const secretResp = await synthesizeSovereignIntelligenceResponse(
        'text to +14155550199: Here is sk-proj-1234567890abcdef1234567890abcdef',
        {
          authorizedByUser: true,
          requireOutboundSendApproval: true,
          autoConfirmSafeOutbound: true,
          onOutboundApprovalRequired: (p) => secretProposals.push(p),
          diagnosticContext: { customBaseDir: autoDir }
        }
      );
      assert.equal(secretProposals.length, 1);
      assert.ok(secretProposals[0].safety.sensitiveDisclosure);
      assert.match(secretResp, /Approve & Send/);

      // 4. Unresolved recipient still pauses even when autoConfirmSafeOutbound is true
      const unresolvedProposals: any[] = [];
      const unresolvedResp = await synthesizeSovereignIntelligenceResponse(
        'text to NobodyInContacts: Checking in',
        {
          authorizedByUser: true,
          requireOutboundSendApproval: true,
          autoConfirmSafeOutbound: true,
          onOutboundApprovalRequired: (p) => unresolvedProposals.push(p),
          diagnosticContext: { customBaseDir: autoDir }
        }
      );
      assert.equal(unresolvedProposals.length, 1);
      assert.equal(unresolvedProposals[0].safety.recipientResolved, false);
      assert.match(unresolvedResp, /Approve & Send/);
    } finally {
      fs.rmSync(autoDir, { recursive: true, force: true });
    }
  });
});
