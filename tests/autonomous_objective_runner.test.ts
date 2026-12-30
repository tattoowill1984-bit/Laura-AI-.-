import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runAutonomousObjectiveCycle,
  getAutonomousObjectiveStatus
} from '../server/agentic/autonomousObjectiveRunner.js';
import { runUnifiedCognitiveLoopCycle } from '../server/agentic/unifiedCognitiveLoop.js';
import { createBoundedTask, loadBoundedTasks } from '../bounded_tasks.js';
import { recordOperationalOutcome } from '../reflection_engine.js';

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-auto-obj-'));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runTests() {
  // 1. Fresh empty runtime reports honest 0 scores — NO fake 0.85/0.80/0.88 baselines
  await withTempDir(async (dir) => {
    const emptyLoop = runUnifiedCognitiveLoopCycle({
      trigger: 'empty_honesty_check',
      customBaseDir: dir
    });
    assert.equal(emptyLoop.intelligence.sampleCounts.outcomeSamples, 0);
    assert.equal(emptyLoop.intelligence.sampleCounts.reflectionSamples, 0);
    assert.equal(emptyLoop.intelligence.sampleCounts.completedTasks, 0);
    assert.equal(emptyLoop.intelligence.execution, 0);
    assert.equal(emptyLoop.intelligence.autonomousAgency, 0);
    assert.equal(emptyLoop.intelligence.cognitiveCore, 0);
    assert.equal(emptyLoop.intelligence.agencyIndex, 0);
  });

  // 2. Initiates, executes (real 4-step bounded task), and verifies operational integrity audit with zero chat prompt
  await withTempDir(async (dir) => {
    const t0 = Date.now();
    const res = await runAutonomousObjectiveCycle({
      customBaseDir: dir,
      nowMs: t0,
      maxObjectivesPerCycle: 1
    });

    assert.equal(res.executed.length, 1);
    const obj = res.executed[0];
    assert.equal(obj.kind, 'operational_integrity_audit');
    assert.equal(obj.status, 'completed');
    assert.equal(obj.stepsExecuted, 4);
    assert.ok(obj.evidenceCount >= 4);
    assert.equal(obj.verificationPassed, true);
    assert.ok(obj.boundedTaskId);

    const tasks = loadBoundedTasks(dir);
    const task = tasks.find((t) => t.id === obj.boundedTaskId);
    assert.ok(task);
    assert.equal(task.status, 'completed');

    // Cooldown prevents repeating immediately on next heartbeat
    const res2 = await runAutonomousObjectiveCycle({
      customBaseDir: dir,
      nowMs: t0 + 10_000,
      maxObjectivesPerCycle: 1
    });
    assert.equal(res2.executed.length, 0);

    // Earned loop metrics are now strictly non-zero and reflect real samples
    const afterLoop = runUnifiedCognitiveLoopCycle({
      trigger: 'post_real_execution',
      customBaseDir: dir
    });
    assert.ok(afterLoop.intelligence.sampleCounts.outcomeSamples >= 1);
    assert.ok(afterLoop.intelligence.sampleCounts.reflectionSamples >= 1);
    assert.ok(afterLoop.intelligence.sampleCounts.completedTasks >= 1);
    assert.ok(afterLoop.intelligence.execution > 0);
    assert.ok(afterLoop.intelligence.autonomousAgency > 0);
    assert.ok(afterLoop.intelligence.cognitiveCore > 0);
    assert.ok(afterLoop.intelligence.agencyIndex > 0);
  });

  // 3. Picks up and completes a waiting pending bounded task with zero human trigger
  await withTempDir(async (dir) => {
    const pending = createBoundedTask({
      objective: 'Check diagnostics independently',
      maxSteps: 2,
      authorizedByOwner: true,
      skipQueueWake: true,
      customBaseDir: dir,
      steps: [
        { title: 'Diagnostics', toolName: 'larua_get_diagnostics', toolArgs: {} },
        { title: 'Synthesize', toolName: 'larua_synthesize_task', toolArgs: {} }
      ]
    });
    assert.equal(pending.status, 'pending');

    const res = await runAutonomousObjectiveCycle({
      customBaseDir: dir,
      maxObjectivesPerCycle: 1
    });
    assert.equal(res.executed.length, 1);
    assert.equal(res.executed[0].kind, 'advance_pending_task');
    assert.equal(res.executed[0].boundedTaskId, pending.id);
    assert.equal(res.executed[0].verificationPassed, true);

    const updated = loadBoundedTasks(dir).find((t) => t.id === pending.id);
    assert.equal(updated?.status, 'completed');
  });

  // 4. Detects a real failed operational outcome and triggers autonomous diagnostic recovery
  await withTempDir(async (dir) => {
    recordOperationalOutcome(
      {
        domain: 'research',
        category: 'fetch_error',
        toolName: 'larua_web_search',
        success: false,
        verificationPassed: false,
        summary: 'Search timed out twice',
        failureReason: 'ETIMEDOUT',
        recoveryStatus: 'awaiting_repair'
      },
      dir
    );
    recordOperationalOutcome(
      {
        domain: 'research',
        category: 'fetch_error',
        toolName: 'larua_web_search',
        success: false,
        verificationPassed: false,
        summary: 'Search timed out again',
        failureReason: 'ETIMEDOUT',
        recoveryStatus: 'awaiting_repair'
      },
      dir
    );

    const res = await runAutonomousObjectiveCycle({
      customBaseDir: dir,
      maxObjectivesPerCycle: 1
    });
    assert.equal(res.executed.length, 1);
    assert.equal(res.executed[0].kind, 'recover_tool_failure');
    assert.equal(res.executed[0].verificationPassed, true);

    const saved = getAutonomousObjectiveStatus(dir);
    assert.equal(saved.totalInitiated, 1);
    assert.equal(saved.totalVerified, 1);
  });

  console.log('ALL AUTONOMOUS OBJECTIVE RUNNER TESTS PASSED (4/4)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
