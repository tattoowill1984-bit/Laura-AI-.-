import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.NODE_ENV = 'test';

import {
  createBoundedTask,
  loadBoundedTasks,
  runBoundedTaskUntilBoundary
} from '../bounded_tasks.js';
import {
  buildAssistantBriefingPromptContext,
  createCommitment,
  executeFollowThroughCycle,
  extractAndTrackFollowUpsFromTurn,
  loadFollowUpStore
} from '../assistant_followup_engine.js';
import {
  ensureSixTierOpenMemoryStore,
  retrieveSixTierMemorySlice
} from '../open_memory_store.js';
import { classifyToolTier } from '../permission_policy_evaluator.js';
import { ALLOWED_CHAT_AUTONOMY_TOOLS } from '../larua_control_bridge.js';
import {
  dispatchBoundedTaskCompletionTelegramNotification,
  saveTelegramConfig
} from '../telegram_bridge.js';

describe('Autonomous Background Execution & Persistent Assistant Continuity (Pillars 1 & 2)', () => {
  let tmpBaseDir = '';

  before(() => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-pillar12-'));
    ensureSixTierOpenMemoryStore(tmpBaseDir);
  });

  after(() => {
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('1. Bounded task plans larua_synthesize_task, synthesizes prior step evidence into finalSummary + persistent memory, and avoids boilerplate', async () => {
    assert.equal(ALLOWED_CHAT_AUTONOMY_TOOLS.length, 13);
    assert.equal(classifyToolTier('larua_synthesize_task'), 'autonomous_internal');

    const task = createBoundedTask({
      objective: 'Inspect package.json runtime scripts and summarize project setup',
      maxSteps: 4,
      customBaseDir: tmpBaseDir
    });

    const lastStep = task.steps[task.steps.length - 1];
    assert.equal(lastStep.toolName, 'larua_synthesize_task');
    assert.equal(lastStep.requiresApproval, false);

    const runResult = await runBoundedTaskUntilBoundary(task.id, {
      authorizedByUser: false,
      customBaseDir: tmpBaseDir
    });

    assert.equal(runResult.task.status, 'completed');
    assert.ok(runResult.task.finalSummary && runResult.task.finalSummary.length > 25);
    assert.equal(
      runResult.task.finalSummary!.includes('Completed bounded task execution for:'),
      false,
      'Must synthesize real findings rather than boilerplate'
    );

    const memSlice = retrieveSixTierMemorySlice('package.json', { customBaseDir: tmpBaseDir });
    assert.ok(
      memSlice.semanticKnowledgeHits.some((h) => h.key === `task_outcome_${task.id}`),
      'Task synthesis deliverable should persist into semantic knowledge store'
    );
  });

  it('2. executeFollowThroughCycle advances multiple ready tasks in one pass while respecting awaiting_approval boundaries', async () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'multi-'));
    ensureSixTierOpenMemoryStore(dir);

    const safeA = createBoundedTask({
      objective: 'Audit workspace diagnostics A',
      maxSteps: 3,
      customBaseDir: dir,
      steps: [
        { title: 'Check runtime health A', toolName: 'larua_get_health' },
        { title: 'Synthesize A', toolName: 'larua_synthesize_task' }
      ]
    });
    const safeB = createBoundedTask({
      objective: 'Audit workspace files B',
      maxSteps: 3,
      customBaseDir: dir,
      steps: [
        { title: 'List root files B', toolName: 'larua_list_directory', toolArgs: { path: '.' } },
        { title: 'Synthesize B', toolName: 'larua_synthesize_task' }
      ]
    });
    const gated = createBoundedTask({
      objective: 'Critical security file modification requires boundary',
      maxSteps: 2,
      customBaseDir: dir,
      steps: [
        {
          title: 'Safe prep check before edit',
          toolName: 'larua_get_health',
          requiresApproval: false
        },
        {
          title: 'Modify critical server entry',
          toolName: 'larua_write_file',
          toolArgs: { path: 'server.ts', content: '// test boundary' },
          requiresApproval: true
        }
      ]
    });

    const cycle = await executeFollowThroughCycle({
      isAutonomousRunning: true,
      allowWebExplore: false,
      maxTasksPerCycle: 5,
      customBaseDir: dir
    });

    assert.ok((cycle.advancedTasks || []).length >= 3);
    assert.ok(cycle.advancedTasks!.some((t) => t.id === safeA.id && t.status === 'completed'));
    assert.ok(cycle.advancedTasks!.some((t) => t.id === safeB.id && t.status === 'completed'));

    const gatedReloaded = loadBoundedTasks(dir).find((t) => t.id === gated.id);
    assert.equal(gatedReloaded?.status, 'awaiting_approval');
    assert.equal(gatedReloaded?.stepsExecuted, 1);
    assert.equal(gatedReloaded?.steps[1].status, 'awaiting_approval');

    const store = loadFollowUpStore(dir);
    assert.ok(
      store.notices.some((n) => n.dedupeKey === `task_done:${safeA.id}`),
      'Completed standalone background task should create a completion notice'
    );
  });

  it('3. Broadened follow-up tracking catches background work delegations and spawns domain synthesis tasks', async () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'deleg-'));
    ensureSixTierOpenMemoryStore(dir);

    const tracked = extractAndTrackFollowUpsFromTurn(
      'Can you work on auditing package.json and prepare a summary for me?',
      { customBaseDir: dir, autoPlanBoundedTask: true }
    );
    assert.equal(tracked.trackedCommitments.length, 1);
    assert.ok(tracked.linkedTask?.id);
    assert.ok(tracked.linkedTask!.steps.some((s) => s.toolName === 'larua_synthesize_task'));

    const openC = createCommitment(
      {
        title: 'Inspect tsconfig.json compiler flags in background',
        details: 'Check tsconfig.json',
        source: 'user_turn',
        checkStrategy: 'task_progress',
        nextCheckAt: new Date(Date.now() - 5000).toISOString()
      },
      dir
    );
    assert.equal(openC.created, true);

    const ft = await executeFollowThroughCycle({
      isAutonomousRunning: true,
      allowWebExplore: false,
      customBaseDir: dir
    });
    const updatedC = ft.checkedCommitments.find((c) => c.id === openC.commitment.id);
    assert.equal(updatedC?.status, 'completed');
    assert.ok(updatedC?.linkedTaskId);
    assert.ok((updatedC?.lastEvidenceSummary || '').length > 20);
  });

  it('4. Cross-session briefing surfaces background task deliverables and Telegram completion notifier deduplicates sends', async () => {
    const briefingPrompt = buildAssistantBriefingPromptContext(tmpBaseDir);
    assert.ok(
      briefingPrompt.includes('Recently Completed Background Tasks (Deliverables):'),
      'Cross-session prompt context must carry recently completed background task deliverables'
    );

    const completedTask = loadBoundedTasks(tmpBaseDir).find((t) => t.status === 'completed');
    assert.ok(completedTask?.finalSummary);

    const tgDir = fs.mkdtempSync(path.join(tmpBaseDir, 'tg-'));
    saveTelegramConfig(
      {
        botToken: '123456:TEST_SYNTHETIC_BOT_TOKEN',
        defaultChatId: '987654321',
        allowedChatIds: ['987654321']
      },
      tgDir
    );

    let fetchCalls = 0;
    let lastPostedText = '';
    const mockFetch: typeof fetch = async (_url, init) => {
      fetchCalls++;
      const parsed = JSON.parse(String(init?.body || '{}'));
      lastPostedText = String(parsed.text || '');
      return new Response(JSON.stringify({ ok: true, result: { message_id: fetchCalls } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    const first = await dispatchBoundedTaskCompletionTelegramNotification(completedTask!, {
      fetchImpl: mockFetch,
      customBaseDir: tgDir
    });
    assert.equal(first.sent, true);
    assert.equal(fetchCalls, 1);
    assert.ok(lastPostedText.includes('Larua Background Task Finished'));

    const second = await dispatchBoundedTaskCompletionTelegramNotification(completedTask!, {
      fetchImpl: mockFetch,
      customBaseDir: tgDir
    });
    assert.equal(second.sent, false);
    assert.equal(second.skipped, true);
    assert.equal(fetchCalls, 1, 'Duplicate Telegram notifications for the same completed task must be suppressed');
  });
});
