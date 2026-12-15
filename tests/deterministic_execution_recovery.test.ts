import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  resetGeminiQuotaGuard,
  recordGeminiQuotaError
} from '../gemini_quota_guard.js';
import { ensureSixTierOpenMemoryStore } from '../open_memory_store.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import {
  createBoundedTask,
  deleteBoundedTask,
  loadBoundedTasks
} from '../bounded_tasks.js';
import { extractAndTrackFollowUpsFromTurn } from '../assistant_followup_engine.js';
import { executeAutonomousBackgroundPulse } from '../autonomous_executive.js';
import {
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  dispatchCompanionChatTool
} from '../larua_control_bridge.js';

describe('Deterministic Execution During Provider Outages & Tier 4 Tool Bridges', () => {
  let tmpBaseDir = '';
  const createdTaskIdsToClean: string[] = [];

  beforeEach(() => {
    resetGeminiQuotaGuard();
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-det-exec-'));
    ensureSixTierOpenMemoryStore(tmpBaseDir);
  });

  afterEach(() => {
    resetGeminiQuotaGuard();

    while (createdTaskIdsToClean.length > 0) {
      const id = createdTaskIdsToClean.pop()!;
      try {
        deleteBoundedTask(id);
      } catch {}
    }
    try {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Tier 4 executes "list directory ." and "check health" with real JSON & ActionReceipt during HTTP 429', async () => {
    recordGeminiQuotaError(Object.assign(new Error('HTTP 429 RESOURCE_EXHAUSTED'), { status: 429 }));

    const observedEvents: any[] = [];
    const dirResp = await synthesizeSovereignIntelligenceResponse('list directory .', {
      onToolExecuted: (ev) => observedEvents.push(ev),
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });

    assert.match(dirResp, /Executed deterministically \(Tier 4 Bridge\):.*larua_list_directory/);
    assert.match(dirResp, /ActionReceipt:/);
    assert.match(dirResp, /package\.json/);
    assert.equal(observedEvents.length, 1);
    assert.equal(observedEvents[0].toolName, 'larua_list_directory');
    assert.equal(observedEvents[0].result.success, true);
    assert.ok(observedEvents[0].receipt.id);

    const healthResp = await synthesizeSovereignIntelligenceResponse('check health', {
      onToolExecuted: (ev) => observedEvents.push(ev),
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });

    assert.match(healthResp, /Executed deterministically \(Tier 4 Bridge\):.*larua_get_health/);
    assert.match(healthResp, /ActionReceipt:/);
    assert.match(healthResp, /"status":\s*"operational"/);
    assert.equal(observedEvents.length, 2);
    assert.equal(observedEvents[1].toolName, 'larua_get_health');
    assert.equal(observedEvents[1].result.success, true);
  });

  it('2. Tier 4 inspects workspace files and blocks disallowed shell commands cleanly with failed receipt', async () => {
    const fileResp = await synthesizeSovereignIntelligenceResponse('inspect package.json', {
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.match(fileResp, /Executed deterministically \(Tier 4 Bridge\):.*larua_inspect_file/);
    assert.match(fileResp, /ActionReceipt:/);
    assert.match(fileResp, /"path":\s*"package\.json"/);

    const badCmdResp = await synthesizeSovereignIntelligenceResponse('run command: rm -rf /', {
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.match(badCmdResp, /Deterministic execution halted \(Tier 4 Bridge\):.*larua_run_command/);
    assert.match(badCmdResp, /DISALLOWED_COMMAND/);
  });

  it('3. Tier 4 creates & auto-runs initial step of bounded task via "investigate ..." leaving steps for pulse', async () => {
    const observed: any[] = [];
    const resp = await synthesizeSovereignIntelligenceResponse(
      'investigate package.json',
      {
        onToolExecuted: (ev) => observed.push(ev),
        diagnosticContext: { customBaseDir: tmpBaseDir }
      }
    );

    assert.match(resp, /Executed deterministically \(Tier 4 Bridge\):.*larua_create_bounded_task/);
    assert.match(resp, /ActionReceipt:/);
    const taskId = observed[0]?.result?.data?.id;
    assert.ok(taskId, 'Should create and return bounded task ID');
    createdTaskIdsToClean.push(taskId);

    const stored = loadBoundedTasks(tmpBaseDir).find((t) => t.id === taskId);
    assert.ok(stored, 'Bounded task must be persisted in bounded_tasks.json');
    assert.equal(stored!.stepsExecuted, 1, 'Initial safe step should execute immediately');
    assert.ok(
      stored!.steps.some((s) => s.toolName === 'larua_inspect_file' && s.requiresApproval === false),
      'Target workspace file step should be auto-planned with requiresApproval: false'
    );
    assert.equal(stored!.status, 'pending', 'Remaining safe steps stay pending for 20s executive pulse');

    const runResp = await synthesizeSovereignIntelligenceResponse(`run bounded task ${taskId}`, {
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.match(runResp, /Executed deterministically \(Tier 4 Bridge\):.*larua_run_bounded_task/);
    const reloaded = loadBoundedTasks(tmpBaseDir).find((t) => t.id === taskId);
    assert.equal(reloaded?.status, 'completed');
  });

  it('4. Widened followUpRegex & AUTO_APPROVED_TOOLS queue non-destructive tasks without stalling on requiresApproval', () => {
    const tracked = extractAndTrackFollowUpsFromTurn(
      'Please inspect server.ts and verify startup config',
      { customBaseDir: tmpBaseDir, autoPlanBoundedTask: true }
    );
    assert.equal(tracked.trackedCommitments.length, 1);
    assert.ok(tracked.linkedTask?.id, 'Direct inspect/verify prompt should auto-plan a linked BoundedTask');
    createdTaskIdsToClean.push(tracked.linkedTask!.id);
    assert.ok(tracked.linkedTask!.steps.every((s) => s.requiresApproval === false));

    const customTask = createBoundedTask({
      objective: 'Mixed auto and gated test',
      maxSteps: 3,
      steps: [
        { title: 'Safe health read', toolName: 'larua_get_health' },
        { title: 'Destructive delete remains gated', toolName: 'larua_delete_file', toolArgs: { path: 'x.txt' } }
      ]
    });
    createdTaskIdsToClean.push(customTask.id);
    assert.equal(customTask.steps[0].requiresApproval, false);
    assert.equal(customTask.steps[1].requiresApproval, true);
  });

  it('5. Autonomous pulse Stage 5 runs scanAndAnticipateTasks and advances pending safe bounded task without an LLM', async () => {
    const pendingTask = createBoundedTask({
      objective: 'Audit workspace diagnostics readiness',
      maxSteps: 2,
      customBaseDir: tmpBaseDir,
      steps: [
        { title: 'Check health', toolName: 'larua_get_health' },
        { title: 'Check diagnostics', toolName: 'larua_get_diagnostics' }
      ]
    });

    const cycle = await executeAutonomousBackgroundPulse('autonomous_background_pulse', null, {
      customBaseDir: tmpBaseDir
    });
    assert.ok(cycle.proactiveTasksCount >= 1, 'Pulse should execute pending bounded/proactive work without Gemini');
    const updatedTask = loadBoundedTasks(tmpBaseDir).find((t) => t.id === pendingTask.id);
    assert.ok(updatedTask && updatedTask.stepsExecuted >= 1, 'Executive pulse should advance bounded task step');
  });
});
