import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  hashReceiptInput,
  recordActionReceipt,
  getActionReceipts,
  clearActionReceipts
} from '../action_receipts';
import {
  parseNaturalLanguageReminder,
  createReminder,
  listReminders,
  updateReminderStatus,
  deleteReminder,
  runReminderMonitorTick
} from '../reminders_engine';
import {
  createBoundedTask,
  loadBoundedTasks,
  executeNextBoundedTaskStep,
  runBoundedTaskUntilBoundary,
  controlBoundedTask,
  deleteBoundedTask,
  recoverInterruptedBoundedTasks
} from '../bounded_tasks';
import {
  buildRedactedSecondOpinionPayload,
  requestScopedSecondOpinion
} from '../second_opinion';
import { createAuthenticatedSession, isAuthorizedCaller } from '../server';

describe('Operational Visibility, Durable Reminders, Bounded Tasks & Scoped Second Opinion', () => {
  const stateDir = path.resolve(process.cwd(), '.sovereign_state');
  const trackedFiles = [
    path.join(stateDir, 'action_receipts.json'),
    path.join(stateDir, 'reminders.json'),
    path.join(stateDir, 'bounded_tasks.json'),
    path.join(stateDir, 'unified_memory.json')
  ];
  const backups = new Map<string, string | null>();

  before(() => {
    for (const file of trackedFiles) {
      backups.set(file, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
    }
  });

  after(() => {
    for (const file of trackedFiles) {
      const original = backups.get(file);
      try {
        if (original !== null && original !== undefined) {
          fs.writeFileSync(file, original, 'utf8');
        } else if (fs.existsSync(file)) {
          fs.unlinkSync(file);
        }
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('1. Action Receipts persist SHA-256 input hashes and can be queried and cleared', () => {
    clearActionReceipts();
    const h1 = hashReceiptInput({ query: 'test' });
    const h2 = hashReceiptInput({ query: 'test' });
    assert.equal(h1, h2);
    assert.equal(h1.length, 16);

    const created = recordActionReceipt({
      actionType: 'tool_exec',
      actor: 'test-runner',
      capabilityUsed: 'unit_test_tool',
      riskLevel: 'low',
      reversible: true,
      rawInput: { query: 'test' },
      summary: 'Executed unit test check',
      outcome: 'executed',
      changedTarget: '.sovereign_state/test.json',
      provenance: 'Unit test'
    });

    assert.ok(created.id.startsWith('rcpt_'));
    assert.equal(created.inputHash, h1);

    const list = getActionReceipts(10);
    assert.ok(list.some((r) => r.id === created.id));
  });

  it('2. Natural-language reminder parser handles relative durations and timezone-aware clock times', () => {
    const baseMs = Date.UTC(2026, 4, 10, 12, 0, 0); // 2026-05-10 12:00 UTC

    const rel = parseNaturalLanguageReminder(
      'Remind me in 25 minutes to check deployment logs.',
      'America/Los_Angeles',
      baseMs
    );
    assert.ok(rel);
    assert.equal(rel.title, 'check deployment logs');
    assert.equal(Date.parse(rel.dueAt), baseMs + 25 * 60_000);
    assert.equal(rel.timezone, 'America/Los_Angeles');

    // utcOffsetMinutes = 480 (UTC-8): 12:00 UTC is 04:00 local on May 10 -> tomorrow at 9am local = May 11 17:00 UTC
    const tomorrow = parseNaturalLanguageReminder(
      'Remind me tomorrow at 9:30 am to review quarterly notes',
      'America/Los_Angeles',
      baseMs,
      480
    );
    assert.ok(tomorrow);
    assert.equal(tomorrow.title, 'review quarterly notes');
    assert.equal(tomorrow.dueAt, new Date(Date.UTC(2026, 4, 11, 17, 30, 0)).toISOString());

    assert.equal(parseNaturalLanguageReminder('What is the weather today?'), null);
  });

  it('3. Durable reminders persist and trigger at most once per monitor tick with ActionReceipt', () => {
    const pastIso = new Date(Date.now() - 10_000).toISOString();
    const { reminder, receipt } = createReminder({
      title: 'Check smoke test',
      dueAt: pastIso,
      timezone: 'UTC',
      sourceText: 'Remind me check smoke test'
    });

    assert.equal(reminder.status, 'pending');
    assert.ok(receipt.id.startsWith('rcpt_'));

    const firstTick = runReminderMonitorTick(Date.now());
    assert.ok(firstTick.newlyTriggered.some((r) => r.id === reminder.id));
    assert.ok(firstTick.receipts.some((r) => r.actionType === 'reminder_trigger'));

    // Second tick must NOT re-trigger an already triggered reminder
    const secondTick = runReminderMonitorTick(Date.now());
    assert.equal(secondTick.newlyTriggered.some((r) => r.id === reminder.id), false);

    const updated = updateReminderStatus(reminder.id, 'completed');
    assert.equal(updated?.status, 'completed');

    assert.equal(deleteReminder(reminder.id), true);
    assert.equal(listReminders().some((r) => r.id === reminder.id), false);
  });

  it('4. Bounded task respects approval gate, executes under step budget, supports pause/resume/stop, and recovers interrupted steps', async () => {
    const task = createBoundedTask({
      objective: 'Verify bounded task workflow',
      maxSteps: 2,
      steps: [
        {
          title: 'Step 1 requires explicit approval',
          toolName: 'larua_search_memory',
          toolArgs: { query: 'test' },
          requiresApproval: true
        },
        {
          title: 'Step 2 automatic workspace list',
          toolName: 'larua_list_directory',
          toolArgs: { path: '.' },
          requiresApproval: false
        },
        {
          title: 'Step 3 exceeds maxSteps budget of 2',
          toolName: 'larua_search_memory',
          toolArgs: { query: 'overflow' },
          requiresApproval: false
        }
      ]
    });

    // Should stop for approval on step 1
    const gated = await executeNextBoundedTaskStep(task.id);
    assert.equal(gated.task.status, 'awaiting_approval');
    assert.equal(gated.task.steps[0].status, 'awaiting_approval');

    // Approve step 1
    const approved = await executeNextBoundedTaskStep(task.id, {
      approveStepId: task.steps[0].id
    });
    assert.equal(approved.executedStep?.status, 'completed', approved.executedStep?.error || 'Step 1 should complete');
    assert.equal(approved.task.stepsExecuted, 1);
    assert.ok(approved.receipt?.id);

    // Pause & resume controls
    const paused = controlBoundedTask(task.id, 'pause');
    assert.equal(paused?.status, 'paused');
    const resumed = controlBoundedTask(task.id, 'resume');
    assert.equal(resumed?.status, 'pending');

    // Run until boundary -> completes step 2 and stops cleanly at maxSteps=2 without executing step 3
    const ran = await runBoundedTaskUntilBoundary(task.id);
    assert.equal(ran.task.status, 'completed');
    assert.equal(ran.task.stepsExecuted, 2);
    assert.equal(ran.task.steps[2].status, 'pending');
    assert.match(ran.task.stopReason || '', /budget/i);

    // Simulate interrupted step recovery
    const interruptedTask = createBoundedTask({
      objective: 'Interrupted recovery check',
      maxSteps: 2,
      steps: [
        { title: 'Simulated active step', toolName: 'larua_search_memory', requiresApproval: false }
      ]
    });
    const tasksFile = path.join(stateDir, 'bounded_tasks.json');
    const rawTasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
    const target = rawTasks.find((t: any) => t.id === interruptedTask.id);
    target.status = 'running';
    target.steps[0].status = 'running';
    target.steps[0].claimedBy = 'crashed-worker';
    fs.writeFileSync(tasksFile, JSON.stringify(rawTasks, null, 2), 'utf8');

    const recoveredCount = recoverInterruptedBoundedTasks();
    assert.ok(recoveredCount >= 1);
    const reloaded = loadBoundedTasks().find((t) => t.id === interruptedTask.id);
    assert.equal(reloaded?.status, 'paused');
    assert.equal(reloaded?.steps[0].status, 'pending');

    assert.equal(deleteBoundedTask(task.id), true);
    assert.equal(deleteBoundedTask(interruptedTask.id), true);
  });

  it('5. Second-opinion preview redacts secret tokens, fails honestly without Gemini, and returns non-authoritative assessment when available', async () => {
    const preview = buildRedactedSecondOpinionPayload(
      'Review this retry logic',
      'const OPENAI_API_KEY="sk-1234567890abcdef1234567890";\nfunction retry() { return 1; }'
    );
    assert.equal(preview.hadSecretsRedacted, true);
    assert.equal(preview.redactedContext.includes('sk-1234567890'), false);

    await assert.rejects(
      () =>
        requestScopedSecondOpinion({
          question: 'Should we keep retry backoff bounded?',
          contextExcerpt: 'maxRetries = 2; sk-secret1234567890abcdef',
          geminiClient: null
        }),
      /unavailable|no active gemini/i
    );

    const mockClient: any = {
      models: {
        generateContent: async (req: any) => {
          assert.equal(String(req.contents).includes('sk-secret1234567890'), false);
          return { text: 'Bounded retries prevent cascade failures, however ensure idempotency keys are enforced.' };
        }
      }
    };

    const { result, receipt } = await requestScopedSecondOpinion({
      question: 'Should we keep retry backoff bounded?',
      contextExcerpt: 'maxRetries = 2; sk-secret1234567890abcdef',
      geminiClient: mockClient
    });

    assert.equal(result.assessment.authoritative, false);
    assert.equal(result.hadSecretsRedacted, true);
    assert.ok(result.assessment.extractedClaims.length > 0);
    assert.ok(receipt.id.startsWith('rcpt_'));
  });

  it('6. Role authorization boundaries enforce INSPECT vs OPERATE vs ADMINISTER', () => {
    const inspectSession = createAuthenticatedSession('INSPECT');
    const operateSession = createAuthenticatedSession('OPERATE');
    const adminSession = createAuthenticatedSession('ADMINISTER');

    const fakeReq = (sessionId?: string) =>
      ({ headers: sessionId ? { 'x-larua-session': sessionId } : {} } as any);

    assert.equal(isAuthorizedCaller(fakeReq(), 'OPERATE'), false);
    assert.equal(isAuthorizedCaller(fakeReq(inspectSession.id), 'OPERATE'), false);
    assert.equal(isAuthorizedCaller(fakeReq(inspectSession.id), 'INSPECT'), true);
    assert.equal(isAuthorizedCaller(fakeReq(operateSession.id), 'OPERATE'), true);
    assert.equal(isAuthorizedCaller(fakeReq(operateSession.id), 'ADMINISTER'), false);
    assert.equal(isAuthorizedCaller(fakeReq(adminSession.id), 'ADMINISTER'), true);
  });
});
