import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  classifyToolTier,
  evaluateToolExecutionPolicy,
  loadStandingPermissionPolicy,
  updateStandingPermissionPolicy
} from '../permission_policy_evaluator';
import {
  claimNextRuntimeWorkItem,
  countActiveRuntimeWorkLeases,
  enqueueRuntimeWork,
  finishRuntimeWorkItem,
  listRuntimeWorkQueue,
  recoverStaleRuntimeWorkLeases,
  renewRuntimeWorkLease
} from '../assistant_runtime_bus';
import {
  answerUnresolvedTaskQuestion,
  countActiveBoundedTaskLeases,
  createBoundedTask,
  executeNextBoundedTaskStep,
  loadBoundedTasks,
  recoverStaleBoundedTaskLeases,
  runBoundedTaskUntilBoundary
} from '../bounded_tasks';
import {
  executeFollowThroughCycle,
  getAssistantBriefingSnapshot
} from '../assistant_followup_engine';
import {
  getConsolidatedHeartbeatStatus,
  runUnifiedHeartbeatCycle
} from '../autonomous_executive';
import {
  claimScheduledExecutionWindow,
  recordHeartbeatDelivery,
  recordScheduledExecutionOutcome
} from '../scheduled_idempotency';
import {
  loadCommunicationsStore,
  sendSmsMessage,
  syncGmailInboxBackground
} from '../communications_engine';
import { completePairing, generatePairingSession } from '../android_companion_bridge';
import { dispatchChatAutonomyTool, dispatchCompanionChatTool } from '../larua_control_bridge';

describe('Durable Runtime, Lease Recovery, Idempotency & Unified Policy', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-durable-runtime-'));
  const receiptsFile = path.resolve(process.cwd(), '.sovereign_state', 'action_receipts.json');
  let receiptsBackup: string | null = null;

  before(() => {
    receiptsBackup = fs.existsSync(receiptsFile) ? fs.readFileSync(receiptsFile, 'utf8') : null;
  });

  after(() => {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {}
    try {
      if (receiptsBackup !== null) {
        fs.writeFileSync(receiptsFile, receiptsBackup, 'utf8');
      } else if (fs.existsSync(receiptsFile)) {
        fs.unlinkSync(receiptsFile);
      }
    } catch {}
  });

  it('1. Permission & policy evaluator enforces three tiers, standing toggles, and immutable outbound/secret guardrails', () => {
    const dir = path.join(tempRoot, 'policy');
    fs.mkdirSync(dir, { recursive: true });

    assert.equal(classifyToolTier('larua_get_health'), 'autonomous_internal');
    assert.equal(classifyToolTier('larua_email_manage', { action: 'list' }), 'autonomous_internal');
    assert.equal(classifyToolTier('larua_email_manage', { action: 'draft' }), 'autonomous_internal');
    assert.equal(classifyToolTier('larua_write_file', { path: 'notes.md' }), 'owner_authorized_workspace');
    assert.equal(classifyToolTier('larua_email_manage', { action: 'send' }), 'explicit_approval_external');
    assert.equal(classifyToolTier('larua_sms_manage', { action: 'send' }), 'explicit_approval_external');

    // Attempt to disable immutable external send approval in standing policy
    const updated = updateStandingPermissionPolicy(
      {
        tiers: {
          autonomousInternal: true,
          ownerAuthorizedWorkspace: false,
          explicitApprovalExternalSends: false
        }
      },
      dir
    );
    assert.equal(updated.tiers.explicitApprovalExternalSends, true);
    assert.equal(updated.tiers.ownerAuthorizedWorkspace, false);

    // Internal tool runs autonomously under standing policy
    const internalDecision = evaluateToolExecutionPolicy({
      toolName: 'larua_get_health',
      authorizedByUser: false,
      customBaseDir: dir
    });
    assert.equal(internalDecision.allowed, true);
    assert.equal(internalDecision.decision, 'allow');

    // Workspace tool requires approval when tier disabled in background
    const workspaceDecision = evaluateToolExecutionPolicy({
      toolName: 'larua_write_file',
      toolArgs: { path: 'a.txt', content: 'hi' },
      authorizedByUser: false,
      customBaseDir: dir
    });
    assert.equal(workspaceDecision.allowed, false);
    assert.equal(workspaceDecision.decision, 'require_approval');

    // Unconfirmed outbound email requires exact-parameter approval
    const emailUnconfirmed = evaluateToolExecutionPolicy({
      toolName: 'larua_email_manage',
      toolArgs: { action: 'send', to: 'bob@example.com', subject: 'Hello', body: 'Status update' },
      authorizedByUser: false,
      customBaseDir: dir
    });
    assert.equal(emailUnconfirmed.allowed, false);
    assert.equal(emailUnconfirmed.decision, 'require_approval');
    assert.equal(emailUnconfirmed.immutableGuardrailTriggered, true);

    // Outbound message containing an API secret is strictly denied even with confirmation
    const secretBlocked = evaluateToolExecutionPolicy({
      toolName: 'larua_email_manage',
      toolArgs: {
        action: 'send',
        to: 'bob@example.com',
        subject: 'Key',
        body: 'Here is AIzaSyDummySecretKey1234567890abcdefg',
        confirmedExactParams: true
      },
      authorizedByUser: true,
      explicitStepApproval: true,
      customBaseDir: dir
    });
    assert.equal(secretBlocked.allowed, false);
    assert.equal(secretBlocked.decision, 'deny');
    assert.equal(secretBlocked.immutableGuardrailTriggered, true);

    // Re-load policy from disk preserves changes
    const reloaded = loadStandingPermissionPolicy(dir);
    assert.equal(reloaded.tiers.ownerAuthorizedWorkspace, false);
    assert.equal(reloaded.tiers.explicitApprovalExternalSends, true);
  });

  it('2. Runtime queue work items use renewable disk leases and periodic stale-lease recovery', () => {
    const dir = path.join(tempRoot, 'queue-leases');
    fs.mkdirSync(dir, { recursive: true });

    const { item } = enqueueRuntimeWork(
      {
        kind: 'followup_check',
        targetId: 'commit_1',
        reason: 'Verify follow-up lease handling',
        maxAttempts: 2
      },
      dir
    );
    assert.equal(item.status, 'queued');

    const t0 = Date.now() + 100;
    const claimed = claimNextRuntimeWorkItem(t0, dir, { workerId: 'worker-A', leaseDurationMs: 10_000 });
    assert.ok(claimed);
    assert.equal(claimed.status, 'processing');
    assert.equal(claimed.leaseOwner, 'worker-A');
    assert.ok(claimed.leaseToken);
    assert.equal(countActiveRuntimeWorkLeases(t0 + 1000, dir), 1);

    // Lease renewal validates token
    assert.equal(renewRuntimeWorkLease(claimed.id, 'wrong-token', 15_000, dir), false);
    assert.equal(renewRuntimeWorkLease(claimed.id, claimed.leaseToken!, 15_000, dir), true);

    // Periodic scan recovers expired lease without startup handler
    const recovery = recoverStaleRuntimeWorkLeases(t0 + 300_000, dir);
    assert.equal(recovery.recoveredCount, 1);
    assert.equal(recovery.failedCount, 0);

    const queueAfter = listRuntimeWorkQueue(dir);
    const reQueued = queueAfter.find((q) => q.id === claimed.id)!;
    assert.equal(reQueued.status, 'queued');
    assert.equal(reQueued.leaseToken, undefined);

    // Second claim + expiry exhausts maxAttempts=2 -> failed
    const claimed2 = claimNextRuntimeWorkItem(t0 + 301_000, dir, { workerId: 'worker-B', leaseDurationMs: 10_000 });
    assert.ok(claimed2);
    assert.equal(claimed2.attempts, 2);

    const recovery2 = recoverStaleRuntimeWorkLeases(t0 + 500_000, dir);
    assert.equal(recovery2.failedCount, 1);
    const failedItem = listRuntimeWorkQueue(dir).find((q) => q.id === claimed.id)!;
    assert.equal(failedItem.status, 'failed');

    // Clean item completion clears lease
    const { item: item2 } = enqueueRuntimeWork({ kind: 'reminder_sync', reason: 'Sync' }, dir);
    const c2 = claimNextRuntimeWorkItem(t0 + 501_000, dir)!;
    const finished = finishRuntimeWorkItem(item2.id, { success: true }, dir)!;
    assert.equal(finished.status, 'completed');
    assert.equal(finished.leaseToken, undefined);
    assert.ok(c2);
  });

  it('3. Bounded tasks recover expired disk leases to ready, maintain durable ledgers, and resume after answering questions', async () => {
    const dir = path.join(tempRoot, 'task-ledger');
    fs.mkdirSync(dir, { recursive: true });

    // 3a. Simulate crashed step with an expired lease on disk -> periodic recovery moves ready -> running
    const leaseTask = createBoundedTask({
      objective: 'Health check with simulated stale lease recovery',
      maxSteps: 3,
      steps: [
        { title: 'Check local health', toolName: 'larua_get_health', toolArgs: {} }
      ],
      customBaseDir: dir
    });

    // Inject expired lease directly on disk to simulate mid-execution worker crash
    const tasksFile = path.join(dir, 'bounded_tasks.json');
    const rawTasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
    rawTasks[0].status = 'running';
    rawTasks[0].steps[0].status = 'running';
    rawTasks[0].steps[0].leaseOwner = 'crashed-worker';
    rawTasks[0].steps[0].leaseToken = 'stpl_dead';
    rawTasks[0].steps[0].leaseExpiresAt = new Date(1_700_000_000_000).toISOString();
    fs.writeFileSync(tasksFile, JSON.stringify(rawTasks, null, 2));

    assert.equal(countActiveBoundedTaskLeases(1_699_999_990_000, dir), 1);
    assert.equal(countActiveBoundedTaskLeases(1_700_000_050_000, dir), 0);

    const taskRec = recoverStaleBoundedTaskLeases(1_700_000_050_000, dir);
    assert.equal(taskRec.recoveredCount, 1);

    const recoveredTask = loadBoundedTasks(dir).find((t) => t.id === leaseTask.id)!;
    assert.equal(recoveredTask.status, 'ready');
    assert.equal(recoveredTask.steps[0].status, 'ready');
    assert.equal(recoveredTask.leaseRecoveryCount, 1);
    assert.equal(recoveredTask.failures?.[0]?.errorCode, 'LEASE_EXPIRED');

    // Follow-through advances 'ready' step cleanly
    const ft = await executeFollowThroughCycle({
      isAutonomousRunning: true,
      customBaseDir: dir
    });
    assert.equal(ft.advancedTask?.id, leaseTask.id);
    assert.equal(ft.advancedTask?.status, 'completed');
    assert.ok((ft.advancedTask?.evidence?.length || 0) >= 1);

    // 3b. Task with internal step -> outbound external send pauses cleanly at approval boundary with durable ledger
    const multiTask = createBoundedTask({
      objective: 'Run diagnostics and send report',
      maxSteps: 4,
      steps: [
        { title: 'Check diagnostics', toolName: 'larua_get_health', toolArgs: {} },
        {
          title: 'Send external report email',
          toolName: 'larua_email_manage',
          toolArgs: { action: 'send', to: 'alice@example.com', subject: 'Diagnostics', body: 'All nominal' }
        }
      ],
      customBaseDir: dir
    });

    const boundary = await runBoundedTaskUntilBoundary(multiTask.id, {
      authorizedByUser: false,
      customBaseDir: dir
    });
    assert.equal(boundary.task.status, 'awaiting_approval');
    assert.equal(boundary.task.stepsExecuted, 1);
    assert.equal(boundary.task.evidence?.length, 1);
    assert.equal(boundary.task.nextEligibleAction?.kind, 'await_approval');
    assert.ok((boundary.task.unresolvedQuestions?.length || 0) >= 1);
    assert.ok((boundary.task.permissionsSnapshot?.length || 0) >= 2);

    const openQ = boundary.task.unresolvedQuestions!.find((q) => !q.resolvedAt)!;
    const answered = answerUnresolvedTaskQuestion(multiTask.id, openQ.id, 'Confirmed target alice@example.com', dir);
    assert.ok(answered);
    assert.equal(answered.status, 'ready');
    assert.equal(answered.steps[1].status, 'ready');
    assert.ok(answered.unresolvedQuestions!.every((q) => Boolean(q.resolvedAt)));
  });

  it('4. Scheduled idempotency prevents duplicate window runs and heartbeat ledger distinguishes in-process vs verified external HTTP delivery', async () => {
    const dir = path.join(tempRoot, 'heartbeat');
    fs.mkdirSync(dir, { recursive: true });

    // Initially external delivery is strictly unverified
    const initialStatus = getConsolidatedHeartbeatStatus(dir);
    assert.equal(initialStatus.externalDeliveryVerified, false);
    assert.equal(initialStatus.totalExternalHttpCount, 0);

    // Window idempotency primitive
    const tBase = 1_700_000_000_000;
    const w1 = claimScheduledExecutionWindow({ jobKind: 'test_job', windowMs: 20_000, nowMs: tBase, customBaseDir: dir });
    assert.equal(w1.allowed, true);
    recordScheduledExecutionOutcome({
      jobKind: 'test_job',
      windowBucket: w1.windowBucket,
      status: 'completed',
      customBaseDir: dir
    });
    const w1Dup = claimScheduledExecutionWindow({ jobKind: 'test_job', windowMs: 20_000, nowMs: tBase + 5_000, customBaseDir: dir });
    assert.equal(w1Dup.allowed, false);

    // Unified heartbeat cycle: in_process tick in fresh window executes once, overlapping tick skips duplicate
    const r1 = await runUnifiedHeartbeatCycle({
      source: 'in_process',
      verified: true,
      expectedIntervalMs: 20_000,
      nowMs: tBase + 25_000,
      customBaseDir: dir
    });
    assert.equal(r1.skippedDuplicate, false);
    assert.equal(r1.status.totalInProcessCount, 1);
    assert.equal(r1.status.externalDeliveryVerified, false);

    const r1Dup = await runUnifiedHeartbeatCycle({
      source: 'in_process',
      verified: true,
      expectedIntervalMs: 20_000,
      nowMs: tBase + 27_000,
      customBaseDir: dir
    });
    assert.equal(r1Dup.skippedDuplicate, true);
    assert.equal(r1Dup.status.totalIdempotentSkips, 1);

    // External HTTP cron ping after missed windows updates externalDeliveryVerified & missedWindowsDetected
    const rExt = await runUnifiedHeartbeatCycle({
      source: 'external_http',
      verified: true,
      expectedIntervalMs: 20_000,
      nowMs: tBase + 160_000,
      customBaseDir: dir
    });
    assert.equal(rExt.skippedDuplicate, false);
    assert.equal(rExt.status.externalDeliveryVerified, true);
    assert.equal(rExt.status.totalExternalHttpCount, 1);
    assert.ok(rExt.status.missedWindowsDetected >= 1);
    assert.ok(rExt.status.lastExternalHttpAt);

    // Briefing snapshot surfaces runtime summary accurately
    const briefing = getAssistantBriefingSnapshot(dir, { nowMs: tBase + 161_000 });
    assert.equal(briefing.runtimeSummary?.externalDeliveryVerified, true);
    assert.equal(briefing.runtimeSummary?.lastExternalHttpAt, rExt.status.lastExternalHttpAt);

    // Direct delivery helper sanity
    const rec = recordHeartbeatDelivery({
      source: 'manual_ui',
      verified: true,
      durationMs: 12,
      staleLeasesRecovered: 0,
      workClaimedCount: 0,
      skippedDuplicate: false,
      windowBucket: 'manual',
      nowMs: tBase + 162_000,
      customBaseDir: dir
    });
    assert.equal(rec.source, 'manual_ui');

    // Also verify nextStep budget enforcement cannot exceed maxRetries on repeated stale leases
    const budgetTask = createBoundedTask({
      objective: 'Retry budget boundary check',
      maxSteps: 2,
      steps: [{ title: 'Health step', toolName: 'larua_get_health', toolArgs: {} }],
      customBaseDir: dir
    });
    for (let i = 0; i < 4; i++) {
      const f = path.join(dir, 'bounded_tasks.json');
      const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
      const target = arr.find((x: any) => x.id === budgetTask.id);
      if (target && target.status !== 'failed') {
        target.status = 'running';
        target.steps[0].status = 'running';
        target.steps[0].leaseExpiresAt = new Date(tBase + i * 1000).toISOString();
        fs.writeFileSync(f, JSON.stringify(arr, null, 2));
        recoverStaleBoundedTaskLeases(tBase + (i + 1) * 60_000, dir);
      }
    }
    const exhausted = loadBoundedTasks(dir).find((t) => t.id === budgetTask.id)!;
    assert.equal(exhausted.status, 'failed');
    assert.equal(exhausted.steps[0].status, 'failed');

    // Execute step helper still returns cleanly if task is already failed
    const halted = await executeNextBoundedTaskStep(budgetTask.id, { customBaseDir: dir });
    assert.ok(halted.haltedReason);
  });

  it('5. Background Gmail sync, Google Messages companion default routing, and chat standing policy overrides work end-to-end', async () => {
    const dir = path.join(tempRoot, 'comms-policy');
    const customStateDir = path.join(dir, '.sovereign_state');
    fs.mkdirSync(customStateDir, { recursive: true });

    // A. Zero-theater Gmail sync skips cleanly when no credentials exist
    const savedGasUrl = process.env.LARUA_GAS_RELAY_URL;
    const savedGasSecret = process.env.LARUA_GAS_RELAY_SECRET;
    delete process.env.LARUA_GAS_RELAY_URL;
    delete process.env.LARUA_GAS_RELAY_SECRET;
    try {
      const skipped = await syncGmailInboxBackground({ customBaseDir: customStateDir });
      assert.equal(skipped.success, true);
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.syncedCount, 0);
    } finally {
      if (savedGasUrl !== undefined) process.env.LARUA_GAS_RELAY_URL = savedGasUrl;
      if (savedGasSecret !== undefined) process.env.LARUA_GAS_RELAY_SECRET = savedGasSecret;
    }

    // B. Real Gmail REST sync ingests and deduplicates inbox emails
    const fakeFetch = async (url: string) => {
      if (url.includes('/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'gm_1', threadId: 'th_1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(
        JSON.stringify({
          id: 'gm_1',
          threadId: 'th_1',
          snippet: 'Lunch moved to noon',
          labelIds: ['INBOX', 'UNREAD'],
          payload: {
            headers: [
              { name: 'From', value: 'Alex <alex@example.com>' },
              { name: 'To', value: 'owner@example.com' },
              { name: 'Subject', value: 'Schedule Update' },
              { name: 'Date', value: new Date().toISOString() }
            ]
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const sync1 = await syncGmailInboxBackground({
      accessToken: 'ya29.test_token',
      customBaseDir: customStateDir,
      fetchImpl: fakeFetch
    });
    assert.equal(sync1.success, true);
    assert.equal(sync1.skipped, false);
    assert.equal(sync1.syncedCount, 1);
    assert.equal(sync1.unreadCount, 1);
    assert.equal(sync1.newEmails[0].id, 'gm_1');

    // Second sync deduplicates gm_1
    const sync2 = await syncGmailInboxBackground({
      accessToken: 'ya29.test_token',
      customBaseDir: customStateDir,
      fetchImpl: fakeFetch
    });
    assert.equal(sync2.success, true);
    assert.equal(sync2.syncedCount, 0);
    const commsAfterSync = loadCommunicationsStore(customStateDir);
    assert.equal(commsAfterSync.messages.filter((m) => m.providerMessageId === 'gm_1').length, 1);

    // C. Paired Android Companion (Google Messages) is preferred over Twilio by default
    const pairing = generatePairingSession({ name: 'Pixel Messages', phoneNumber: '+14155550177' }, customStateDir);
    const paired = completePairing({ pin: pairing.pin }, customStateDir);
    assert.equal(paired.success, true);

    const savedSid = process.env.TWILIO_ACCOUNT_SID;
    const savedTok = process.env.TWILIO_AUTH_TOKEN;
    const savedFrom = process.env.TWILIO_FROM_NUMBER;
    const savedPreferTwilio = process.env.LARUA_PREFER_TWILIO_SMS;
    process.env.TWILIO_ACCOUNT_SID = 'AC00000000000000000000000000000000';
    process.env.TWILIO_AUTH_TOKEN = 'test_auth_token';
    process.env.TWILIO_FROM_NUMBER = '+14155550100';
    delete process.env.LARUA_PREFER_TWILIO_SMS;
    try {
      const smsRes = await sendSmsMessage({
        to: '+14155550188',
        body: 'Via Google Messages companion',
        customBaseDir: customStateDir
      });
      assert.equal(smsRes.success, true);
      assert.equal(smsRes.executionPath, 'android_companion');
    } finally {
      if (savedSid === undefined) delete process.env.TWILIO_ACCOUNT_SID;
      else process.env.TWILIO_ACCOUNT_SID = savedSid;
      if (savedTok === undefined) delete process.env.TWILIO_AUTH_TOKEN;
      else process.env.TWILIO_AUTH_TOKEN = savedTok;
      if (savedFrom === undefined) delete process.env.TWILIO_FROM_NUMBER;
      else process.env.TWILIO_FROM_NUMBER = savedFrom;
      if (savedPreferTwilio !== undefined) process.env.LARUA_PREFER_TWILIO_SMS = savedPreferTwilio;
    }

    // D. Standing policy toolOverrides are enforced in chat dispatch tools
    updateStandingPermissionPolicy({ toolOverrides: { larua_get_health: 'deny' } }, customStateDir);
    const deniedAutonomy = await dispatchChatAutonomyTool('larua_get_health', {}, { customRoot: dir });
    assert.equal(deniedAutonomy.success, false);
    assert.match(String(deniedAutonomy.error || ''), /POLICY_DENIED/);

    const deniedCompanion = await dispatchCompanionChatTool('larua_get_health', {}, { customRoot: dir });
    assert.equal(deniedCompanion.success, false);
    assert.match(String(deniedCompanion.error || ''), /POLICY_DENIED/);
  });
});
