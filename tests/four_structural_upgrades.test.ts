import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProactiveScheduledTriggers } from '../autonomous_executive.js';
import { executeCoordinatedGoal } from '../assistant_coordinator.js';
import { createReminder } from '../reminders_engine.js';
import { recordUnifiedMemory } from '../larua_memory_engine.js';
import { runSandboxedSelfCorrection } from '../sandbox_runner.js';
import { cancelSwarmRun, getSwarmRun, listSwarmRuns, startSwarmRun } from '../worker_swarm.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Four Structural Upgrades for LARUA', () => {
  it('1. Proactive scheduled triggers stay silent when nominal and surface notices only when attention is needed', () => {
    const rootDir = makeTempDir('up1-proactive-');
    const stateDir = path.join(rootDir, '.sovereign_state');
    const morningUtcMs = Date.parse('2026-12-21T16:00:00Z'); // 08:00 PST (-480)

    // Quiet run: no due reminders, no conflicts, no incidents -> zero surfaced notices
    const quiet = runProactiveScheduledTriggers({
      nowMs: morningUtcMs,
      utcOffsetMinutes: -480,
      customBaseDir: stateDir,
      customRoot: rootDir
    });
    assert.equal(quiet.surfacedNoticesCount, 0);
    assert.equal(quiet.publishedNotices.length, 0);

    // Repeat within same window must be skipped by idempotency
    const skipped = runProactiveScheduledTriggers({
      nowMs: morningUtcMs + 60_000,
      utcOffsetMinutes: -480,
      customBaseDir: stateDir,
      customRoot: rootDir
    });
    assert.ok(skipped.outcomes.every((o) => o.skippedWindow));

    // Add an upcoming reminder within 30 minutes and force check -> MUST surface attention notice
    createReminder({
      title: 'Call dentist before noon',
      dueAt: new Date(morningUtcMs + 30 * 60_000).toISOString(),
      customBaseDir: stateDir
    });
    const active = runProactiveScheduledTriggers({
      nowMs: morningUtcMs,
      utcOffsetMinutes: -480,
      customBaseDir: stateDir,
      customRoot: rootDir,
      forceAll: true
    });
    assert.ok(active.surfacedNoticesCount >= 1);
    assert.ok(active.publishedNotices.some((n) => n.summary.includes('Call dentist before noon')));
  });

  it('2. Multi-tool synthesis pipeline cross-references memory + workspace notes into a ready-to-use deliverable', async () => {
    const rootDir = makeTempDir('up2-synth-');
    const stateDir = path.join(rootDir, '.sovereign_state');

    fs.writeFileSync(
      path.join(rootDir, 'launch_plan.md'),
      '# Solar Launch Plan\nTarget milestone: finish inverter inspection and publish beta checklist.\n',
      'utf8'
    );
    // Secret file must never leak into deliverable refs
    fs.writeFileSync(path.join(rootDir, '.env'), 'GEMINI_API_KEY=AIzaFakeSecretShouldNeverAppear1234567890\n', 'utf8');

    recordUnifiedMemory({
      key: 'solar_budget',
      type: 'VERIFIED_FACT',
      content: 'Solar inverter inspection budget approved at $1,200.',
      provenance: { source: 'owner_test', sourceType: 'user' },
      tags: ['solar'],
      customBaseDir: stateDir
    });

    const result = await executeCoordinatedGoal(
      {
        workflow: 'synthesize_deliverable',
        goal: 'Synthesize a solar inverter launch memo cross-referencing project notes'
      },
      {
        customBaseDir: stateDir,
        customRoot: rootDir,
        source: 'test_suite'
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.workflow, 'synthesize_deliverable');
    assert.ok(result.deliverable);
    assert.ok(result.deliverable!.workspaceRefs.some((r) => r.path === 'launch_plan.md'));
    assert.ok(!result.deliverable!.workspaceRefs.some((r) => r.path.includes('.env')));
    assert.ok(result.deliverable!.memoryRefs.some((m) => m.key === 'solar_budget'));
    assert.ok(result.deliverable!.readyToUseDraft.includes('Recommended Next Actions'));
    assert.ok(!result.deliverable!.readyToUseDraft.includes('AIzaFakeSecretShouldNeverAppear1234567890'));
  });

  it('3. Isolated code sandbox diagnoses failures, self-corrects across iterations, and promotes ONLY after passing', async () => {
    const rootDir = makeTempDir('up3-sandbox-');
    const stateDir = path.join(rootDir, '.sovereign_state');
    const mainFile = path.join(rootDir, 'calc.mjs');
    const originalBroken = 'export const add = (a, b) => a - b;\n';
    fs.writeFileSync(mainFile, originalBroken, 'utf8');

    // A. Failing sandbox NEVER mutates main deployment file
    const failRun = await runSandboxedSelfCorrection({
      targetFiles: ['calc.mjs'],
      initialFiles: [
        {
          path: 'test.mjs',
          content: "import assert from 'node:assert/strict'; import { add } from './calc.mjs'; assert.equal(add(2, 3), 5);\n"
        }
      ],
      verifyCommand: { command: 'node', args: ['test.mjs'] },
      maxIterations: 1,
      promoteOnSuccess: true,
      customRoot: rootDir,
      customBaseDir: stateDir
    });
    assert.equal(failRun.passed, false);
    assert.equal(failRun.promoted, false);
    assert.equal(failRun.finalFailureClass, 'test_failure');
    assert.equal(fs.readFileSync(mainFile, 'utf8'), originalBroken);

    // B. Closed-loop patch inside sandbox fixes failure and promotes verified result
    const passRun = await runSandboxedSelfCorrection({
      targetFiles: ['calc.mjs'],
      initialFiles: [
        {
          path: 'test.mjs',
          content: "import assert from 'node:assert/strict'; import { add } from './calc.mjs'; assert.equal(add(2, 3), 5);\n"
        }
      ],
      verifyCommand: { command: 'node', args: ['test.mjs'] },
      maxIterations: 3,
      promoteOnSuccess: true,
      customRoot: rootDir,
      customBaseDir: stateDir,
      patchGenerator: ({ currentFiles }) => ({
        summary: 'Replace subtraction with addition in calc.mjs',
        filePatches: [
          {
            path: 'calc.mjs',
            content: currentFiles['calc.mjs'].replace('a - b', 'a + b'),
            summary: 'Fix add operator'
          }
        ]
      })
    });
    assert.equal(passRun.passed, true);
    assert.equal(passRun.promoted, true);
    assert.equal(passRun.iterationsExecuted, 2);
    assert.equal(fs.readFileSync(mainFile, 'utf8'), 'export const add = (a, b) => a + b;\n');

    // C. Immutable Nightwatch target cannot be promoted
    const blocked = await runSandboxedSelfCorrection({
      targetFiles: ['nightwatch/hardening.ts'],
      verifyCommand: { command: 'node', args: ['-e', 'process.exit(0)'] },
      promoteOnSuccess: true,
      explicitApproval: true,
      customRoot: rootDir,
      customBaseDir: stateDir
    });
    assert.equal(blocked.passed, false);
    assert.equal(blocked.promoted, false);
    assert.equal(blocked.finalFailureClass, 'disallowed_command');
  });

  it('4. Worker swarm executes specialized background workers concurrently and aggregates a single report', async () => {
    const rootDir = makeTempDir('up4-swarm-');
    const stateDir = path.join(rootDir, '.sovereign_state');

    fs.writeFileSync(
      path.join(rootDir, 'sample.ts'),
      '// TODO: optimize loop\nexport function ok() { try { return 1; } catch {} }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(rootDir, 'architecture.md'),
      '# Architecture Notes\nMulti-worker synthesis design overview.\n',
      'utf8'
    );
    recordUnifiedMemory({
      key: 'swarm_note',
      type: 'VERIFIED_FACT',
      content: 'Parallel worker synthesis improves research throughput.',
      provenance: { source: 'owner_test', sourceType: 'user' },
      tags: ['swarm'],
      customBaseDir: stateDir
    });

    const run = await startSwarmRun({
      objective: 'Audit code, docs, memory, and workspace health in parallel',
      maxConcurrency: 3,
      waitForCompletion: true,
      customRoot: rootDir,
      customBaseDir: stateDir,
      workers: [
        { role: 'code_auditor', title: 'Audit sample.ts', targetPaths: ['sample.ts'] },
        { role: 'document_synthesizer', title: 'Synthesize architecture docs', query: 'architecture' },
        { role: 'research_hound', title: 'Recall swarm memory notes', query: 'synthesis' },
        { role: 'workspace_checker', title: 'Verify workspace health' }
      ]
    });

    assert.equal(run.status, 'completed');
    assert.equal(run.workers.length, 4);
    assert.ok(run.workers.every((w) => w.status === 'completed'));
    assert.ok(run.synthesis && run.synthesis.includes('4/4 worker(s) completed'));

    const codeWorker = run.workers.find((w) => w.role === 'code_auditor')!;
    assert.ok(codeWorker.findings.some((f) => f.includes('TODO')));
    assert.ok(codeWorker.findings.some((f) => f.includes('empty catch')));

    const docWorker = run.workers.find((w) => w.role === 'document_synthesizer')!;
    assert.ok(docWorker.sources.includes('architecture.md'));

    const researchWorker = run.workers.find((w) => w.role === 'research_hound')!;
    assert.ok(researchWorker.findings.some((f) => f.includes('Parallel worker synthesis')));

    assert.equal(listSwarmRuns({ customRoot: rootDir, customBaseDir: stateDir }).length, 1);
    assert.equal(getSwarmRun(run.id, { customRoot: rootDir, customBaseDir: stateDir })?.id, run.id);
    assert.equal(cancelSwarmRun(run.id, { customRoot: rootDir, customBaseDir: stateDir }), false);
  });
});
