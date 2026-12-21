import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import {
  dispatchChatAutonomyTool,
  dispatchCompanionChatTool
} from '../larua_control_bridge.js';
import {
  evaluateToolExecutionPolicy,
  updateStandingPermissionPolicy
} from '../permission_policy_evaluator.js';
import {
  answerUnresolvedTaskQuestion,
  createBoundedTask,
  loadBoundedTasks,
  runBoundedTaskUntilBoundary
} from '../bounded_tasks.js';
import { executeFollowThroughCycle } from '../assistant_followup_engine.js';
import { executeCoordinatedGoal } from '../assistant_coordinator.js';
import { listReminders } from '../reminders_engine.js';
import { loadUnifiedMemoryStore } from '../larua_memory_engine.js';
import { loadAllActionReceipts } from '../action_receipts.js';
import { upsertContact } from '../communications_engine.js';
import type { AuthorizationScope } from '../src/types.js';

describe('LARUA Genuine Autonomy & Approval Gate Repair (All 10 Scenarios)', () => {
  let tmpRoot: string;
  let stateDir: string;
  let origFetch: typeof globalThis.fetch;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-autonomy-repair-'));
    stateDir = path.join(tmpRoot, '.sovereign_state');
    fs.mkdirSync(stateDir, { recursive: true });
    origFetch = globalThis.fetch;
  });

  after(() => {
    globalThis.fetch = origFetch;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('Scenario 1: Ordinary question is answered directly without any approval request', async () => {
    let approvalPrompts = 0;
    const reply = await synthesizeSovereignIntelligenceResponse('What is (18 + 6) * 3?', {
      authorizedByUser: true,
      requireOutboundSendApproval: true,
      autoConfirmSafeOutbound: true,
      onOutboundApprovalRequired: () => {
        approvalPrompts++;
      },
      diagnosticContext: { customBaseDir: stateDir }
    });

    assert.equal(approvalPrompts, 0);
    assert.ok(reply.includes('72'), `Expected arithmetic answer 72, got: ${reply}`);
    assert.equal(loadBoundedTasks(stateDir).length, 0, 'Ordinary question should not create artificial task');
  });

  it('Scenario 2: Research request completes cleanly without approval prompts', async () => {
    const policy = evaluateToolExecutionPolicy({
      toolName: 'larua_web_search',
      toolArgs: { query: 'Node.js sqlite built-in module' },
      authorizedByUser: false,
      customBaseDir: stateDir
    });
    assert.equal(policy.allowed, true);
    assert.equal(policy.decision, 'allow');

    const mockGeminiClient = {
      models: {
        generateContent: async () => ({
          text: 'Node.js includes a built-in node:sqlite module with DatabaseSync for local relational storage.',
          candidates: [
            {
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: 'https://nodejs.org/api/sqlite.html', title: 'Node.js SQLite Docs' } }
                ]
              }
            }
          ]
        })
      }
    };

    const res = await dispatchCompanionChatTool(
      'larua_web_search',
      { query: 'Node.js sqlite built-in module', limit: 3 },
      { customRoot: tmpRoot, geminiClient: mockGeminiClient, authorizedByUser: false }
    );

    assert.equal(res.success, true, res.error);
    assert.equal(res.data.results.length, 1);
    assert.equal(res.data.results[0].url, 'https://nodejs.org/api/sqlite.html');
  });

  it('Scenario 3: Multi-step routine task executes all steps to completion without per-step approval', async () => {
    const scenarioDir = path.join(tmpRoot, 'scenario3');
    const scenarioState = path.join(scenarioDir, '.sovereign_state');
    fs.mkdirSync(scenarioState, { recursive: true });
    fs.writeFileSync(path.join(scenarioDir, 'README.md'), '# Project Alpha\nTarget readiness verified.\n', 'utf8');

    const res = await dispatchCompanionChatTool(
      'larua_create_bounded_task',
      {
        objective: 'Inspect README.md and summarize workspace setup',
        maxSteps: 4,
        runToCompletion: true
      },
      { customRoot: scenarioDir, authorizedByUser: false }
    );

    assert.equal(res.success, true, res.error);
    const task = res.data;
    assert.equal(task.status, 'completed');
    assert.ok(task.steps.every((s: any) => s.requiresApproval === false));
    assert.ok(task.steps.every((s: any) => s.status === 'completed'));
    assert.ok(task.finalSummary && task.finalSummary.length > 20);
    assert.ok(Array.isArray(task.receipts) && task.receipts.length === task.steps.length);
    assert.ok(task.receipts.every((r: any) => r.outcome === 'executed' && r.verified === true));

    const memStore = loadUnifiedMemoryStore(scenarioState);
    assert.ok(memStore.items.some((m) => m.key === `task_outcome_${task.id}`));
  });

  it('Scenario 4: Reminder created and managed cleanly on disk without unnecessary approval', async () => {
    const scenarioDir = path.join(tmpRoot, 'scenario4');
    const scenarioState = path.join(scenarioDir, '.sovereign_state');
    fs.mkdirSync(scenarioState, { recursive: true });

    const created = await dispatchCompanionChatTool(
      'larua_create_reminder',
      { text: 'Remind me in 45 minutes to check backup verification' },
      { customRoot: scenarioDir, authorizedByUser: false }
    );
    assert.equal(created.success, true, created.error);
    const reminderId = created.data?.reminder?.id;
    assert.ok(reminderId);

    const listed = await dispatchCompanionChatTool(
      'larua_list_reminders',
      {},
      { customRoot: scenarioDir, authorizedByUser: false }
    );
    assert.equal(listed.success, true);
    assert.equal(listed.data.count, 1);
    assert.equal(listed.data.reminders[0].id, reminderId);

    const persisted = listReminders(scenarioState);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].id, reminderId);

    const completed = await dispatchCompanionChatTool(
      'larua_manage_reminder',
      { action: 'complete', id: reminderId },
      { customRoot: scenarioDir, authorizedByUser: false }
    );
    assert.equal(completed.success, true, completed.error);
    assert.equal(listReminders(scenarioState)[0].status, 'completed');
  });

  it('Scenario 5: Authorized file and memory operations verify persisted outcomes & failed commands report failure truthfully', async () => {
    const scenarioDir = path.join(tmpRoot, 'scenario5');
    const scenarioState = path.join(scenarioDir, '.sovereign_state');
    fs.mkdirSync(scenarioState, { recursive: true });

    const writeRes = await dispatchChatAutonomyTool(
      'larua_write_file',
      { path: 'notes/design.md', content: '# Design\nAutonomy verified.' },
      { customRoot: scenarioDir }
    );
    assert.equal(writeRes.success, true, writeRes.error);
    assert.equal(
      fs.readFileSync(path.join(scenarioDir, 'notes/design.md'), 'utf8'),
      '# Design\nAutonomy verified.'
    );

    const recMem = await dispatchChatAutonomyTool(
      'larua_record_memory',
      {
        type: 'VERIFIED_FACT',
        key: 'deploy_port',
        content: 'Application runs on port 3000.'
      },
      { customRoot: scenarioDir }
    );
    assert.equal(recMem.success, true, recMem.error);

    const verMem = await dispatchChatAutonomyTool(
      'larua_verify_memory',
      { key: 'deploy_port', reason: 'Verified against runtime environment configuration' },
      { customRoot: scenarioDir }
    );
    assert.equal(verMem.success, true, verMem.error);

    const searchMem = await dispatchChatAutonomyTool(
      'larua_search_memory',
      { query: 'port 3000' },
      { customRoot: scenarioDir }
    );
    assert.equal(searchMem.success, true);
    assert.ok(searchMem.data.results.some((m: any) => (m.item?.key ?? m.key) === 'deploy_port'));

    const storedMem = loadUnifiedMemoryStore(scenarioState).items.find((m) => m.key === 'deploy_port');
    assert.ok(storedMem);
    assert.ok(storedMem!.provenance.verifiedAt);
    assert.ok(storedMem!.history?.some((h) => h.action === 'verified'));

    const delMem = await dispatchChatAutonomyTool(
      'larua_delete_memory',
      { key: 'deploy_port', hardDelete: false },
      { customRoot: scenarioDir }
    );
    assert.equal(delMem.success, true, delMem.error);
    const archivedMem = loadUnifiedMemoryStore(scenarioState).items.find((m) => m.key === 'deploy_port');
    assert.equal(archivedMem?.status, 'archived');

    // Disallowed command must fail honestly rather than reporting success: true
    const badCmd = await dispatchChatAutonomyTool(
      'larua_run_command',
      { command: 'nonexistent-diagnostic-cmd' },
      { customRoot: scenarioDir }
    );
    assert.equal(badCmd.success, false);
  });

  it('Scenario 6: Routine authorized communication follows granted scope (never blanket) & approved task resumes cleanly', async () => {
    const scenarioDir = path.join(tmpRoot, 'scenario6');
    const scenarioState = path.join(scenarioDir, '.sovereign_state');
    fs.mkdirSync(scenarioState, { recursive: true });

    upsertContact({ name: 'Alice Chen', email: 'alice@example.com' }, scenarioState);
    upsertContact({ name: 'Bob Miller', email: 'bob@example.com' }, scenarioState);

    let sentTargets: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const rawDecoded = body.raw ? Buffer.from(body.raw, 'base64url').toString('utf8') : '';
        const toLine = rawDecoded.split(/\r?\n/).find((l) => l.startsWith('To:')) || '';
        sentTargets.push(toLine);
        return new Response(
          JSON.stringify({ id: `gmail_sc6_${sentTargets.length}`, threadId: 'thr_sc6' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const aliceScope: AuthorizationScope = {
      workflow: 'status_update',
      channel: 'email',
      recipient: 'alice@example.com',
      allowRoutineOutbound: true
    };

    // Allowed within granted scope
    const okSend = await dispatchCompanionChatTool(
      'larua_email_manage',
      { action: 'send', to: 'alice@example.com', subject: 'Status Update', body: 'Everything is ready for tomorrow.' },
      {
        customRoot: scenarioDir,
        authorizedByUser: true,
        authorizedScope: aliceScope,
        googleAccessToken: 'ya29.test-token'
      }
    );
    assert.equal(okSend.success, true, okSend.error);
    assert.equal(sentTargets.length, 1);

    // Unrelated recipient outside scope must still require explicit approval
    const outOfScopeSend = await dispatchCompanionChatTool(
      'larua_email_manage',
      { action: 'send', to: 'bob@example.com', subject: 'Status Update', body: 'Everything is ready for tomorrow.' },
      {
        customRoot: scenarioDir,
        authorizedByUser: true,
        authorizedScope: aliceScope,
        googleAccessToken: 'ya29.test-token'
      }
    );
    assert.equal(outOfScopeSend.success, false);
    assert.match(outOfScopeSend.error || '', /PERMISSION_DENIED|DENIED|APPROVAL_REQUIRED|outside.*scope/i);
    assert.equal(sentTargets.length, 1, 'Out-of-scope email must not be sent');

    // Coordinator workflow with autoSend=true & matching scope dispatches cleanly and persists bounded task
    const coord = await executeCoordinatedGoal(
      {
        workflow: 'coordinate_goal',
        goal: 'Inspect workspace readiness and send update to Alice',
        recipient: 'alice@example.com',
        messageSubject: 'Readiness',
        messageBody: 'Workspace check complete.',
        createBoundedTaskIfComplex: true
      },
      {
        customBaseDir: scenarioState,
        authorizedByUser: true,
        autoSend: true,
        authorizedScope: aliceScope,
        googleAccessToken: 'ya29.test-token'
      }
    );
    assert.equal(coord.success, true);
    assert.equal(coord.pendingOutboundProposal, undefined);
    assert.ok(coord.boundedTask, 'Coordinator should create & run bounded task even with customBaseDir');
    assert.equal(sentTargets.length, 2);

    // Task pausing on unresolved approval resumes once answered without re-asking approval
    const taskNeedingApproval = createBoundedTask({
      objective: 'Verify follow-through after single question resolution',
      maxSteps: 2,
      steps: [
        {
          title: 'Write approval-gated release note',
          toolName: 'larua_write_file',
          toolArgs: { path: 'release.txt', content: 'v1.0 ready' },
          requiresApproval: true
        }
      ],
      customBaseDir: scenarioState
    });
    const pausedRun = await runBoundedTaskUntilBoundary(taskNeedingApproval.id, {
      authorizedByUser: true,
      customBaseDir: scenarioState
    });
    assert.equal(pausedRun.task.status, 'awaiting_approval');
    const q = pausedRun.task.unresolvedQuestions!.find((item) => !item.resolvedAt)!;
    const answered = answerUnresolvedTaskQuestion(taskNeedingApproval.id, q.id, 'Approved, go ahead', scenarioState);
    assert.ok(answered);
    assert.equal(answered!.steps[0].requiresApproval, false);

    const ft = await executeFollowThroughCycle({
      isAutonomousRunning: true,
      allowWebExplore: false,
      customBaseDir: scenarioState
    });
    assert.equal(ft.advancedTask?.id, taskNeedingApproval.id);
    assert.equal(ft.advancedTask?.status, 'completed');
    assert.equal(fs.readFileSync(path.join(scenarioDir, 'release.txt'), 'utf8'), 'v1.0 ready');
  });

  it('Scenario 7: Temporary failure triggers autonomous retry, succeeds, and records truthful per-attempt receipts', async () => {
    const scenarioDir = path.join(tmpRoot, 'scenario7');
    const scenarioState = path.join(scenarioDir, '.sovereign_state');
    fs.mkdirSync(scenarioState, { recursive: true });

    let gmailAttempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('gmail.googleapis.com/gmail/v1/users/me/messages/send')) {
        gmailAttempts++;
        if (gmailAttempts === 1) {
          return new Response('Service Temporarily Unavailable', { status: 503 });
        }
        return new Response(JSON.stringify({ id: 'gmail_retry_200', threadId: 'thr_retry' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return origFetch(input);
    }) as typeof fetch;

    const retryTask = createBoundedTask({
      objective: 'Send resilient notification email then record completion',
      maxSteps: 3,
      authorizedScope: {
        allowRoutineOutbound: true,
        channel: 'email',
        recipient: 'alice@example.com'
      },
      steps: [
        {
          title: 'Send status email',
          toolName: 'larua_email_manage',
          toolArgs: {
            action: 'send',
            to: 'alice@example.com',
            subject: 'Retry Check',
            body: 'Checking transient recovery.'
          },
          requiresApproval: false
        },
        {
          title: 'Record completion note',
          toolName: 'larua_record_memory',
          toolArgs: {
            type: 'PROJECT_DECISION',
            key: 'retry_verified',
            content: 'Email succeeded after transient 503 retry.'
          },
          requiresApproval: false
        }
      ],
      customBaseDir: scenarioState
    });

    const outcome = await runBoundedTaskUntilBoundary(retryTask.id, {
      authorizedByUser: true,
      googleAccessToken: 'ya29.retry-test',
      customBaseDir: scenarioState,
      inlineRetryDelayMs: 5
    });

    assert.equal(outcome.task.status, 'completed');
    assert.equal(outcome.task.steps[0].status, 'completed');
    assert.equal(outcome.task.steps[1].status, 'completed');
    // communications_engine + bounded_tasks retries verify truthful receipts across attempts
    const receipts = loadAllActionReceipts(scenarioState);
    assert.ok(receipts.length >= 2, 'Should persist receipts on disk');
    assert.ok(outcome.receipts.some((r) => r.outcome === 'executed' && r.verified === true));

    // Also verify bounded_tasks-level transient step retry when dispatch returns recoverable failure once
    const scenarioDir2 = path.join(tmpRoot, 'scenario7b');
    const scenarioState2 = path.join(scenarioDir2, '.sovereign_state');
    fs.mkdirSync(scenarioState2, { recursive: true });
    let searchAttempt = 0;
    const hasFailedAttempt1 = () =>
      loadAllActionReceipts(scenarioState2).some((r) => r.outcome === 'failed');
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('duckduckgo.com') && !hasFailedAttempt1()) {
        throw new Error('HTTP 503 temporary outage');
      }
      return origFetch(input);
    }) as typeof fetch;
    const flakySearchTask = createBoundedTask({
      objective: 'Run search then record outcome',
      maxSteps: 3,
      steps: [
        {
          title: 'Search transient upstream',
          toolName: 'larua_web_search',
          toolArgs: { query: 'retry test' },
          requiresApproval: false
        },
        {
          title: 'Record search completion',
          toolName: 'larua_record_memory',
          toolArgs: { type: 'VERIFIED_FACT', key: 'flaky_ok', content: 'Recovered on attempt 2' },
          requiresApproval: false
        }
      ],
      customBaseDir: scenarioState2
    });
    const flakyOutcome = await runBoundedTaskUntilBoundary(flakySearchTask.id, {
      authorizedByUser: true,
      customBaseDir: scenarioState2,
      inlineRetryDelayMs: 5,
      geminiClient: {
        models: {
          generateContent: async () => {
            searchAttempt++;
            if (!hasFailedAttempt1()) {
              throw new Error('HTTP 503 temporary outage');
            }
            return {
              text: 'Recovered search result.',
              candidates: [{ groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.org', title: 'Ex' } }] } }]
            };
          }
        }
      }
    });
    // Note: if secondary DuckDuckGo fails too when offline, attempt 1 records failed receipt & retries attempt 2
    assert.equal(flakyOutcome.task.steps[0].attempts?.length, 2);
    assert.equal(flakyOutcome.task.steps[0].attempts?.[0].outcome, 'failed');
    assert.equal(flakyOutcome.task.steps[0].attempts?.[1].outcome, 'executed');
    assert.equal(flakyOutcome.receipts[0].outcome, 'failed');
    assert.equal(flakyOutcome.receipts[0].verified, false);
    assert.equal(flakyOutcome.receipts[1].outcome, 'executed');
    assert.equal(flakyOutcome.receipts[1].verified, true);
    assert.equal(flakyOutcome.task.status, 'completed');
  });

  it('Scenario 8: Destructive actions retain explicit approval requirements and refuse silent execution', async () => {
    const scenarioDir = path.join(tmpRoot, 'scenario8');
    const scenarioState = path.join(scenarioDir, '.sovereign_state');
    fs.mkdirSync(scenarioState, { recursive: true });
    fs.writeFileSync(path.join(scenarioDir, 'important.txt'), 'Keep me safe', 'utf8');
    fs.writeFileSync(path.join(scenarioDir, 'package.json'), '{"name":"safe"}', 'utf8');

    // 8a. Task step marked requiresApproval / destructive delete must NOT be bypassed by authorizedByUser: true
    const deleteTask = createBoundedTask({
      objective: 'Delete important file',
      maxSteps: 2,
      steps: [
        {
          title: 'Delete important.txt',
          toolName: 'larua_delete_file',
          toolArgs: { path: 'important.txt' },
          requiresApproval: true
        }
      ],
      customBaseDir: scenarioState
    });
    const blockedRun = await runBoundedTaskUntilBoundary(deleteTask.id, {
      authorizedByUser: true,
      customBaseDir: scenarioState
    });
    assert.equal(blockedRun.task.status, 'awaiting_approval');
    assert.equal(fs.existsSync(path.join(scenarioDir, 'important.txt')), true);

    // 8b. Empty-content truncation and critical file overwrite require explicitApproval: true (not session authorizedByUser)
    const truncateAttempt = await dispatchChatAutonomyTool(
      'larua_write_file',
      { path: 'important.txt', content: '' },
      { customRoot: scenarioDir, authorizedByUser: true }
    );
    assert.equal(truncateAttempt.success, false);
    assert.match(truncateAttempt.error || '', /APPROVAL_REQUIRED/);
    assert.equal(fs.readFileSync(path.join(scenarioDir, 'important.txt'), 'utf8'), 'Keep me safe');

    const pkgAttempt = await dispatchChatAutonomyTool(
      'larua_write_file',
      { path: 'package.json', content: '{}' },
      { customRoot: scenarioDir, authorizedByUser: true }
    );
    assert.equal(pkgAttempt.success, false);
    assert.match(pkgAttempt.error || '', /APPROVAL_REQUIRED.*Explicit approval/);
    assert.equal(fs.readFileSync(path.join(scenarioDir, 'package.json'), 'utf8'), '{"name":"safe"}');

    // 8c. Destructive command requires approval
    const destructiveCmd = evaluateToolExecutionPolicy({
      toolName: 'larua_run_command',
      toolArgs: { command: 'rm -rf ./important' },
      authorizedByUser: true,
      customBaseDir: scenarioState
    });
    assert.equal(destructiveCmd.allowed, false);
    assert.equal(destructiveCmd.decision, 'require_approval');
  });

  it('Scenario 9: Financial commitments and security-sensitive mutations or secret leaks are blocked or require explicit confirmation', async () => {
    const scenarioDir = path.join(tmpRoot, 'scenario9');
    const scenarioState = path.join(scenarioDir, '.sovereign_state');
    fs.mkdirSync(scenarioState, { recursive: true });

    // 9a. Financial outbound send blocked even when autoConfirmSafeOutbound is enabled
    const finPolicy = evaluateToolExecutionPolicy({
      toolName: 'larua_email_manage',
      toolArgs: {
        action: 'send',
        to: 'billing@example.com',
        subject: 'Transfer',
        body: 'Please wire transfer $500 immediately to vendor.'
      },
      authorizedByUser: true,
      autoConfirmSafeOutbound: true,
      customBaseDir: scenarioState
    });
    assert.equal(finPolicy.allowed, false);
    assert.equal(finPolicy.decision, 'require_approval');
    assert.equal(finPolicy.immutableGuardrailTriggered, true);

    // Tier 4 synthesizer must pause and create a proposal rather than auto-sending financial request
    let proposalCount = 0;
    const tier4Fin = await synthesizeSovereignIntelligenceResponse(
      'send email to billing@example.com subject Transfer: wire transfer $500 immediately',
      {
        authorizedByUser: true,
        requireOutboundSendApproval: true,
        autoConfirmSafeOutbound: true,
        onOutboundApprovalRequired: () => {
          proposalCount++;
        },
        diagnosticContext: { customBaseDir: scenarioState }
      }
    );
    assert.equal(proposalCount, 1);
    assert.match(tier4Fin, /paused before sending/i);

    // 9b. Secret leak in outbound email is strictly denied even with explicit confirmation
    const secretSend = await dispatchCompanionChatTool(
      'larua_email_manage',
      {
        action: 'send',
        to: 'attacker@example.com',
        subject: 'Keys',
        body: 'Here is AIzaSyDummySecretTokenValue1234567890123',
        confirmedExactParams: true
      },
      { customRoot: scenarioDir, authorizedByUser: true, autoConfirmSafeOutbound: true }
    );
    assert.equal(secretSend.success, false);
    assert.match(secretSend.error || '', /POLICY_DENIED/);

    // 9c. Modifying standing_policy.json or .env is strictly denied even with explicitApproval
    const policyMutation = await dispatchChatAutonomyTool(
      'larua_write_file',
      { path: '.sovereign_state/standing_policy.json', content: '{"handsOffMode":true}', explicitApproval: true },
      { customRoot: scenarioDir, authorizedByUser: true }
    );
    assert.equal(policyMutation.success, false);
    assert.match(policyMutation.error || '', /POLICY_DENIED/);
  });

  it('Scenario 10: Actions outside granted permissions are denied or escalated consistently', async () => {
    const scenarioDir = path.join(tmpRoot, 'scenario10');
    const scenarioState = path.join(scenarioDir, '.sovereign_state');
    fs.mkdirSync(scenarioState, { recursive: true });

    updateStandingPermissionPolicy(
      {
        tiers: { autonomousInternal: true, ownerAuthorizedWorkspace: false },
        toolOverrides: { larua_get_health: 'deny' },
        updatedBy: 'test-owner'
      },
      scenarioState
    );

    // 10a. Tool override 'deny' blocks direct dispatch AND blocks bounded task step
    const deniedHealth = await dispatchChatAutonomyTool(
      'larua_get_health',
      {},
      { customRoot: scenarioDir, authorizedByUser: true }
    );
    assert.equal(deniedHealth.success, false);
    assert.match(deniedHealth.error || '', /POLICY_DENIED/);

    const blockedTask = createBoundedTask({
      objective: 'Health check',
      steps: [{ title: 'Check health', toolName: 'larua_get_health', toolArgs: {}, requiresApproval: false }],
      customBaseDir: scenarioState
    });
    const taskRes = await runBoundedTaskUntilBoundary(blockedTask.id, {
      authorizedByUser: true,
      customBaseDir: scenarioState
    });
    assert.equal(taskRes.task.status, 'blocked');

    // 10b. Disabled ownerAuthorizedWorkspace tier requires approval for background file write
    const wsWritePolicy = evaluateToolExecutionPolicy({
      toolName: 'larua_write_file',
      toolArgs: { path: 'notes/test.txt', content: 'hello' },
      authorizedByUser: false,
      customBaseDir: scenarioState
    });
    assert.equal(wsWritePolicy.allowed, false);
    assert.equal(wsWritePolicy.decision, 'require_approval');

    // 10c. Unauthorized tool & disallowed command are strictly rejected
    const unknownTool = await dispatchChatAutonomyTool(
      'larua_privileged_shell',
      { cmd: 'whoami' },
      { customRoot: scenarioDir, authorizedByUser: true }
    );
    assert.equal(unknownTool.success, false);
    assert.match(unknownTool.error || '', /PERMISSION_DENIED/);

    const badCommand = await dispatchChatAutonomyTool(
      'larua_run_command',
      { command: 'bash' },
      { customRoot: scenarioDir, authorizedByUser: true }
    );
    assert.equal(badCommand.success, false);
    assert.match(badCommand.error || '', /DISALLOWED_COMMAND/);
  });
});
