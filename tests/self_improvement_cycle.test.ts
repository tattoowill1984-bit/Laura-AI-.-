import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { recordActionReceipt } from '../action_receipts.js';
import { evaluateAndRecordTurnReflection } from '../reflection_engine.js';
import {
  evaluateImprovementNeed,
  loadOperationalPolicy,
  loadSelfImprovementState,
  observeOperationalEvidence,
  rollbackImprovementCycle,
  runSelfImprovementCycle,
  validateModificationBoundary
} from '../self_improvement_engine.js';
import {
  dispatchCompanionChatTool,
  SELF_IMPROVEMENT_TOOL_DECLARATIONS
} from '../larua_control_bridge.js';
import { classifyChatTurnIntent } from '../chat_intent_router.js';

function createTempWorkspace(prefix: string): { root: string; stateDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(root, '.sovereign_state');
  fs.mkdirSync(stateDir, { recursive: true });
  return {
    root,
    stateDir,
    cleanup: () => {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    }
  };
}

describe('5-Stage Closed-Loop Self-Improvement Engine', () => {
  it('1. Stage 1 clusters recurring operational failures across receipts and reflections', () => {
    const ws = createTempWorkspace('larua-si-obs-');
    try {
      recordActionReceipt({
        actionType: 'tool_exec',
        capabilityUsed: 'parser_helper.ts',
        summary: 'Failed parsing payload at 2026-12-16T01:00:00Z id rcpt_abc123',
        outcome: 'failed',
        reasonIfBlocked: 'TypeError: Cannot read properties of undefined in parser_helper.ts',
        provenance: 'runtime',
        customBaseDir: ws.stateDir
      });
      evaluateAndRecordTurnReflection({
        prompt: 'parse payload',
        requestedEngine: 'gemini-4-hydrogen',
        actualEngine: 'gemini-4-hydrogen',
        streamedSuccessfully: true,
        latencyMs: 320,
        toolsUsed: ['parser_helper.ts'],
        receipts: [
          {
            id: 'rcpt_999',
            timestamp: new Date().toISOString(),
            actionType: 'tool_exec',
            actor: 'larua',
            capabilityUsed: 'parser_helper.ts',
            riskLevel: 'low',
            reversible: true,
            executor: 'test',
            inputHash: 'abcd',
            summary: 'Failed parsing payload',
            outcome: 'failed',
            reasonIfBlocked: 'TypeError: Cannot read properties of undefined in parser_helper.ts',
            provenance: 'runtime'
          }
        ],
        blockedOrUnavailable: [],
        customStorageDir: ws.stateDir
      });

      const observations = observeOperationalEvidence({ customBaseDir: ws.stateDir, customRoot: ws.root });
      assert.ok(observations.length >= 1);
      const top = observations[0];
      assert.ok(top.occurrenceCount >= 2, `Expected >=2 grouped occurrences, got ${top.occurrenceCount}`);
      assert.ok(top.affectedModules.includes('parser_helper.ts'));
    } finally {
      ws.cleanup();
    }
  });

  it('2. Stage 2 Epistemic Restraint: decides NO CHANGE for isolated errors, transient recovered spikes, intentional guardrails, and external config gaps', async () => {
    const ws1 = createTempWorkspace('larua-si-single-');
    try {
      recordActionReceipt({
        actionType: 'tool_exec',
        capabilityUsed: 'weather_lookup',
        summary: 'One-off timeout',
        outcome: 'failed',
        reasonIfBlocked: 'Unexpected single timeout parsing weather payload',
        provenance: 'runtime',
        customBaseDir: ws1.stateDir
      });
      const singleCycle = await runSelfImprovementCycle({ customRoot: ws1.root, customBaseDir: ws1.stateDir });
      assert.equal(singleCycle.status, 'no_change_decided');
      assert.equal(singleCycle.evaluation?.decision, 'no_change');
      assert.equal(singleCycle.evaluation?.noChangeReason, 'transient_or_below_threshold');
      assert.equal(singleCycle.modification, undefined);
    } finally {
      ws1.cleanup();
    }

    const ws2 = createTempWorkspace('larua-si-transient-');
    try {
      const t0 = new Date(Date.now() - 10_000).toISOString();
      recordActionReceipt({
        actionType: 'web_search',
        capabilityUsed: 'larua_web_search',
        summary: 'Upstream 503',
        outcome: 'failed',
        reasonIfBlocked: '503 Service UNAVAILABLE due to high demand',
        provenance: 'runtime',
        customBaseDir: ws2.stateDir
      });
      recordActionReceipt({
        actionType: 'web_search',
        capabilityUsed: 'larua_web_search',
        summary: 'Recovered search',
        outcome: 'executed',
        provenance: 'runtime',
        customBaseDir: ws2.stateDir
      });
      assert.ok(t0);
      const transientCycle = await runSelfImprovementCycle({ customRoot: ws2.root, customBaseDir: ws2.stateDir });
      assert.equal(transientCycle.status, 'no_change_decided');
      assert.equal(transientCycle.evaluation?.noChangeReason, 'transient_or_below_threshold');
    } finally {
      ws2.cleanup();
    }

    const ws3 = createTempWorkspace('larua-si-guardrail-');
    try {
      for (let i = 0; i < 3; i++) {
        recordActionReceipt({
          actionType: 'email_send',
          capabilityUsed: 'larua_email_manage',
          summary: 'Blocked secret leakage',
          outcome: 'blocked',
          reasonIfBlocked: 'POLICY_DENIED: Immutable guardrail blocked larua_email_manage: detected sensitive credential pattern',
          provenance: 'policy',
          customBaseDir: ws3.stateDir
        });
      }
      const guardrailCycle = await runSelfImprovementCycle({ customRoot: ws3.root, customBaseDir: ws3.stateDir });
      assert.equal(guardrailCycle.status, 'no_change_decided');
      assert.equal(guardrailCycle.evaluation?.decision, 'no_change');
      assert.equal(guardrailCycle.evaluation?.noChangeReason, 'intentional_guardrail');
    } finally {
      ws3.cleanup();
    }

    const ws4 = createTempWorkspace('larua-si-config-');
    try {
      for (let i = 0; i < 3; i++) {
        recordActionReceipt({
          actionType: 'email_read',
          capabilityUsed: 'larua_email_manage',
          summary: 'Gmail auth missing',
          outcome: 'failed',
          reasonIfBlocked: 'GMAIL_AUTH_REQUIRED: User must Sign in with Google first',
          provenance: 'comms',
          customBaseDir: ws4.stateDir
        });
      }
      const configCycle = await runSelfImprovementCycle({ customRoot: ws4.root, customBaseDir: ws4.stateDir });
      assert.equal(configCycle.status, 'no_change_decided');
      assert.equal(configCycle.evaluation?.decision, 'no_change');
      assert.equal(configCycle.evaluation?.noChangeReason, 'external_configuration_gap');
    } finally {
      ws4.cleanup();
    }
  });

  it('3. Controlled boundary blocks Nightwatch, owner_auth, permission_policy_evaluator, and .env modifications', async () => {
    const ws = createTempWorkspace('larua-si-boundary-');
    try {
      for (const forbidden of [
        'nightwatch/hardening.ts',
        'owner_auth.ts',
        'permission_policy_evaluator.ts',
        '.env',
        '../outside.ts'
      ]) {
        const res = validateModificationBoundary([forbidden], ws.root, true);
        assert.equal(res.allowed, false, `Expected ${forbidden} to be blocked`);
      }

      // Critical files require explicitApproval: true
      assert.equal(validateModificationBoundary(['server.ts'], ws.root, false).allowed, false);
      assert.equal(validateModificationBoundary(['server.ts'], ws.root, true).allowed, true);

      // End-to-end cycle attempting to patch nightwatch fails at Stage 3 boundary
      for (let i = 0; i < 2; i++) {
        recordActionReceipt({
          actionType: 'tool_exec',
          capabilityUsed: 'nightwatch_check',
          summary: 'Recurring synthetic failure',
          outcome: 'failed',
          reasonIfBlocked: 'Syntax issue in helper',
          provenance: 'test',
          customBaseDir: ws.stateDir
        });
      }
      const blockedCycle = await runSelfImprovementCycle({
        customRoot: ws.root,
        customBaseDir: ws.stateDir,
        proposedEdits: [{ path: 'nightwatch/hardening.ts', content: '// tampered', summary: 'Should be blocked' }],
        explicitApproval: true
      });
      assert.equal(blockedCycle.status, 'blocked_by_boundary');
    } finally {
      ws.cleanup();
    }
  });

  it('4. Full closed-loop cycle detects recurring defect, applies versioned fix, runs real node --test verification, and retains improvement', async () => {
    const ws = createTempWorkspace('larua-si-fix-');
    try {
      const modulePath = path.join(ws.root, 'math_helper.mjs');
      const testPath = path.join(ws.root, 'math_helper.test.mjs');

      fs.writeFileSync(modulePath, 'export function addNumbers(a, b) {\n  return a - b;\n}\n', 'utf8');
      fs.writeFileSync(
        testPath,
        "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { addNumbers } from './math_helper.mjs';\ntest('adds two numbers', () => {\n  assert.equal(addNumbers(2, 3), 5);\n});\n",
        'utf8'
      );

      for (let i = 0; i < 2; i++) {
        recordActionReceipt({
          actionType: 'tool_exec',
          capabilityUsed: 'math_helper.mjs',
          summary: 'Wrong sum returned by addNumbers',
          outcome: 'failed',
          reasonIfBlocked: 'Expected 5 but returned -1 in math_helper.mjs',
          provenance: 'runtime',
          customBaseDir: ws.stateDir
        });
      }

      const cycle = await runSelfImprovementCycle({
        customRoot: ws.root,
        customBaseDir: ws.stateDir,
        proposedTitle: 'Fix subtraction typo in addNumbers',
        proposedRootCause: 'math_helper.mjs used subtraction (a - b) instead of addition (a + b).',
        proposedEdits: [
          {
            path: 'math_helper.mjs',
            content: 'export function addNumbers(a, b) {\n  return a + b;\n}\n',
            summary: 'Replace a - b with a + b'
          }
        ],
        verificationCommand: {
          command: 'node',
          args: ['--test', 'math_helper.test.mjs']
        }
      });

      assert.equal(cycle.status, 'retained');
      assert.equal(cycle.evaluation?.decision, 'propose_change');
      assert.ok(cycle.modification?.fileBackups.length === 1);
      assert.equal(cycle.verification?.passed, true);
      assert.equal(cycle.verification?.regressionDetected, false);
      assert.equal(cycle.verification?.exitCode, 0);
      assert.ok(cycle.verification?.baselineErrorCount! > 0);
      assert.equal(cycle.verification?.postChangeErrorCount, 0);
      assert.match(fs.readFileSync(modulePath, 'utf8'), /return a \+ b/);

      // Running another cycle on same resolved signature now decides no_change (already_mitigated)
      const secondCycle = await runSelfImprovementCycle({
        customRoot: ws.root,
        customBaseDir: ws.stateDir
      });
      assert.equal(secondCycle.status, 'no_change_decided');
      assert.equal(secondCycle.evaluation?.noChangeReason, 'already_mitigated');
    } finally {
      ws.cleanup();
    }
  });

  it('5. Stage 5 detects regression during independent test run and automatically restores original file byte-for-byte', async () => {
    const ws = createTempWorkspace('larua-si-rollback-');
    try {
      const modulePath = path.join(ws.root, 'calc_helper.mjs');
      const testPath = path.join(ws.root, 'calc_helper.test.mjs');
      const originalContent = 'export function doubleVal(x) {\n  return x * 2;\n}\n';
      const originalSha = crypto.createHash('sha256').update(originalContent).digest('hex');

      fs.writeFileSync(modulePath, originalContent, 'utf8');
      fs.writeFileSync(
        testPath,
        "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { doubleVal } from './calc_helper.mjs';\ntest('doubles input', () => {\n  assert.equal(doubleVal(4), 8);\n});\n",
        'utf8'
      );

      for (let i = 0; i < 2; i++) {
        recordActionReceipt({
          actionType: 'tool_exec',
          capabilityUsed: 'calc_helper.mjs',
          summary: 'Latency check triggered on calc_helper.mjs',
          outcome: 'failed',
          reasonIfBlocked: 'Slow execution in calc_helper.mjs',
          provenance: 'runtime',
          customBaseDir: ws.stateDir
        });
      }

      const cycle = await runSelfImprovementCycle({
        customRoot: ws.root,
        customBaseDir: ws.stateDir,
        proposedTitle: 'Bad optimization attempt in calc_helper.mjs',
        proposedEdits: [
          {
            path: 'calc_helper.mjs',
            content: 'export function doubleVal(x) {\n  return x * 3;\n}\n',
            summary: 'Broken multiplier'
          }
        ],
        verificationCommand: {
          command: 'node',
          args: ['--test', 'calc_helper.test.mjs']
        }
      });

      assert.equal(cycle.status, 'reverted_on_regression');
      assert.equal(cycle.verification?.passed, false);
      assert.equal(cycle.verification?.regressionDetected, true);
      assert.equal(cycle.rollbackResult?.performed, true);
      assert.equal(cycle.rollbackResult?.success, true);

      const diskAfter = fs.readFileSync(modulePath, 'utf8');
      const diskSha = crypto.createHash('sha256').update(diskAfter).digest('hex');
      assert.equal(diskSha, originalSha);
      assert.equal(diskAfter, originalContent);
    } finally {
      ws.cleanup();
    }
  });

  it('6. Operational policy tuning is versioned and supports explicit manual rollback', async () => {
    const ws = createTempWorkspace('larua-si-policy-');
    try {
      for (let i = 0; i < 2; i++) {
        recordActionReceipt({
          actionType: 'tool_exec',
          capabilityUsed: 'bounded_executor',
          summary: 'Bounded step timeout exceeded',
          outcome: 'failed',
          reasonIfBlocked: 'Task step timed out after 30000ms limit',
          provenance: 'runtime',
          customBaseDir: ws.stateDir
        });
      }

      const cycle = await runSelfImprovementCycle({
        customRoot: ws.root,
        customBaseDir: ws.stateDir,
        policyPatch: { boundedStepTimeoutMs: 45000 }
      });

      assert.equal(cycle.status, 'retained');
      assert.equal(loadOperationalPolicy(ws.stateDir, ws.root).boundedStepTimeoutMs, 45000);
      assert.equal(loadOperationalPolicy(ws.stateDir, ws.root).version, 2);

      const reverted = rollbackImprovementCycle(cycle.id, { customRoot: ws.root, customBaseDir: ws.stateDir });
      assert.equal(reverted.success, true);
      assert.equal(reverted.cycle?.status, 'manually_reverted');
      assert.equal(loadOperationalPolicy(ws.stateDir, ws.root).boundedStepTimeoutMs, 30000);
      assert.equal(loadSelfImprovementState(ws.stateDir, ws.root).totalRevertedChanges, 1);
    } finally {
      ws.cleanup();
    }
  });

  it('7. Chat intent routing and bridge tool dispatch expose larua_self_improve appropriately', async () => {
    assert.ok(SELF_IMPROVEMENT_TOOL_DECLARATIONS.some((d) => d.name === 'larua_self_improve'));

    const greeting = classifyChatTurnIntent('GM');
    assert.equal(greeting.category, 'CONVERSATION');
    assert.equal(greeting.matchedToolNames.length, 0);

    const observeIntent = classifyChatTurnIntent('Evaluate recurring errors for self-improvement');
    assert.ok(observeIntent.matchedToolNames.includes('larua_self_improve'));

    const runIntent = classifyChatTurnIntent('Run a self-improvement cycle');
    assert.equal(runIntent.category, 'ACTION');
    assert.ok(runIntent.matchedToolNames.includes('larua_self_improve'));

    const ws = createTempWorkspace('larua-si-bridge-');
    try {
      for (let i = 0; i < 2; i++) {
        recordActionReceipt({
          actionType: 'sms_send',
          capabilityUsed: 'larua_sms_manage',
          summary: 'SMS transport unconfigured',
          outcome: 'failed',
          reasonIfBlocked: 'ANDROID_COMPANION_NOT_PAIRED: Pair phone first',
          provenance: 'comms',
          customBaseDir: ws.stateDir
        });
      }
      const res = await dispatchCompanionChatTool(
        'larua_self_improve',
        { action: 'evaluate' },
        { customRoot: ws.root, customBaseDir: ws.stateDir, authorizedByUser: true }
      );
      assert.equal(res.success, true);
      assert.equal(res.data?.evaluations?.[0]?.evaluation?.decision, 'no_change');
      assert.equal(res.data?.evaluations?.[0]?.evaluation?.noChangeReason, 'external_configuration_gap');
    } finally {
      ws.cleanup();
    }
  });
});
