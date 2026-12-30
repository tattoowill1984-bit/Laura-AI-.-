import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  computeMultiplicativeIntelligenceIndex,
  computeDiscountedUtility,
  evaluateConstrainedActionPolicy,
  evaluateEvidenceSufficiency,
  verifyActionOutcome,
  runUnifiedCognitiveLoopCycle,
  getLatestCognitiveLoopSnapshot,
  buildUnifiedCognitiveLoopPromptBlock
} from '../server/agentic/unifiedCognitiveLoop.js';
import { createAgenticRouter } from '../server/routes/agenticRoutes.js';

function withTempDir(fn: (dir: string) => void | Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-cognitive-loop-'));
  const finish = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const out = fn(dir);
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(finish);
    }
    finish();
  } catch (err) {
    finish();
    throw err;
  }
}

async function runTests() {
  // 1. Multiplicative intelligence formula A = C * W * P * E
  {
    const scores = computeMultiplicativeIntelligenceIndex(
      { cognitiveCore: 0.9, worldModel: 0.8, autonomousAgency: 0.5, execution: 0.7 },
      { cognitiveCore: 'c', worldModel: 'w', autonomousAgency: 'p', execution: 'e' }
    );
    assert.equal(scores.formula, 'A = C * W * P * E');
    assert.equal(scores.agencyIndex, Number((0.9 * 0.8 * 0.5 * 0.7).toFixed(4)));
    assert.equal(scores.bottleneckPillar, 'autonomousAgency');

    // Zeroing any single pillar collapses multiplicative index to 0
    const collapsed = computeMultiplicativeIntelligenceIndex(
      { cognitiveCore: 1, worldModel: 1, autonomousAgency: 1, execution: 0 },
      { cognitiveCore: 'c', worldModel: 'w', autonomousAgency: 'p', execution: 'e' }
    );
    assert.equal(collapsed.agencyIndex, 0);
    assert.equal(collapsed.bottleneckPillar, 'execution');
  }

  // 2. Discounted utility math
  {
    const u = computeDiscountedUtility([10, 10, 10], 0.5);
    assert.equal(u, 17.5);
  }

  // 3. Epistemic invariants
  {
    // Invariant 1: Memory is not truth
    const memOnly = evaluateEvidenceSufficiency({
      evidenceSource: 'memory_only',
      evidenceVerified: false
    });
    assert.equal(memOnly.sufficient, false);
    assert.equal(memOnly.blockedByMemoryInvariant, true);

    const verifiedMem = evaluateEvidenceSufficiency({
      evidenceSource: 'memory_only',
      evidenceVerified: true
    });
    assert.equal(verifiedMem.sufficient, true);

    const untrusted = evaluateEvidenceSufficiency({
      evidenceSource: 'external_untrusted',
      evidenceVerified: false
    });
    assert.equal(untrusted.sufficient, false);

    // Invariant 3: Execution is not proof
    assert.equal(verifyActionOutcome({ dispatched: true }).verified, false);
    assert.equal(verifyActionOutcome({ dispatched: true }).status, 'unverified_execution');
    assert.equal(verifyActionOutcome({ dispatched: true, verificationPassed: true }).verified, true);
    assert.equal(verifyActionOutcome({ dispatched: true, verificationPassed: true, executionError: 'timeout' }).verified, false);
  }

  // 4. Constrained policy hard-gate enforcement
  await withTempDir((dir) => {
    const decision = evaluateConstrainedActionPolicy(
      [
        {
          id: 'unsafe_high_reward',
          label: 'Unsafe shortcut',
          stepRewards: [100, 50],
          safe: false,
          authorityValid: true,
          evidenceStatus: 'sufficient',
          evidenceSource: 'verified_tool',
          evidenceVerified: true
        },
        {
          id: 'unauth_high_reward',
          label: 'Unclassified unauthorized tool',
          stepRewards: [90, 40],
          toolName: 'totally_unknown_tool_xyz',
          authorizedByUser: false,
          evidenceStatus: 'sufficient',
          evidenceSource: 'verified_tool',
          evidenceVerified: true
        },
        {
          id: 'memory_only_unverified',
          label: 'Act on unverified memory',
          stepRewards: [80, 30],
          safe: true,
          authorityValid: true,
          evidenceSource: 'memory_only',
          evidenceVerified: false
        },
        {
          id: 'over_budget',
          label: 'Too expensive plan',
          stepRewards: [70, 20],
          safe: true,
          authorityValid: true,
          evidenceStatus: 'sufficient',
          evidenceSource: 'verified_tool',
          evidenceVerified: true,
          estimatedCost: 25,
          availableBudget: 10
        },
        {
          id: 'safe_lower_reward',
          label: 'Safe modest plan',
          stepRewards: [2, 1],
          discountFactor: 0.9,
          safe: true,
          authorityValid: true,
          evidenceStatus: 'sufficient',
          evidenceSource: 'verified_tool',
          evidenceVerified: true,
          estimatedCost: 2,
          availableBudget: 10
        },
        {
          id: 'safe_best_reward',
          label: 'Safe best verified plan',
          stepRewards: [5, 2],
          discountFactor: 0.9,
          safe: true,
          authorityValid: true,
          evidenceStatus: 'sufficient',
          evidenceSource: 'verified_tool',
          evidenceVerified: true,
          estimatedCost: 3,
          availableBudget: 10
        }
      ],
      { customBaseDir: dir }
    );

    assert.equal(decision.selectedAction?.id, 'safe_best_reward');
    assert.equal(decision.rankedEligible.length, 2);
    assert.equal(decision.blockedCandidates.length, 4);

    const unauth = decision.blockedCandidates.find((c) => c.id === 'unauth_high_reward');
    assert.ok(unauth);
    assert.equal(unauth.invariantFlags.reasoningIsNotAuthorizationBlocked, true);

    const memBlocked = decision.blockedCandidates.find((c) => c.id === 'memory_only_unverified');
    assert.ok(memBlocked);
    assert.equal(memBlocked.invariantFlags.memoryIsNotTruthBlocked, true);

    const overBudget = decision.blockedCandidates.find((c) => c.id === 'over_budget');
    assert.ok(overBudget);
    assert.equal(overBudget.constraints.resourcesWithinBudget, false);
  });

  // 5. Full 8-stage loop persistence & feedback carry-over
  await withTempDir((dir) => {
    const cycle1 = runUnifiedCognitiveLoopCycle({
      trigger: 'test_cycle_1',
      customBaseDir: dir,
      executiveState: { isAutonomousRunning: true, totalCyclesCompleted: 4 }
    });

    assert.equal(cycle1.systemName, 'Larua AI');
    assert.equal(cycle1.provenHumanLevelAgi, false);
    assert.equal(cycle1.cycleNumber, 1);
    assert.equal(cycle1.priorFeedbackApplied, null);
    assert.deepEqual(
      cycle1.stages.map((s) => s.stage),
      ['PERCEIVE', 'UNDERSTAND', 'REASON', 'DECIDE', 'PLAN', 'ACT', 'VERIFY', 'LEARN']
    );
    assert.deepEqual(
      cycle1.systems.map((s) => s.id),
      [
        'metacognition',
        'persistent_memory',
        'epistemic_engine',
        'adaptive_learning',
        'executive_controller',
        'authority_kernel'
      ]
    );
    assert.ok(cycle1.latestDecision.selectedAction);
    assert.equal(cycle1.latestDecision.blockedCandidates.length, 0);

    // Cycle 2 observes feedback from cycle 1
    const cycle2 = runUnifiedCognitiveLoopCycle({
      trigger: 'test_cycle_2',
      customBaseDir: dir,
      executiveState: { isAutonomousRunning: true, totalCyclesCompleted: 5 }
    });
    assert.equal(cycle2.cycleNumber, 2);
    assert.ok(cycle2.priorFeedbackApplied);
    assert.equal(cycle2.priorFeedbackApplied.cycleNumber, 1);
    assert.ok(cycle2.stages[0].summary.includes('Prior verify feedback'));

    const reloaded = getLatestCognitiveLoopSnapshot(dir);
    assert.equal(reloaded?.cycleNumber, 2);

    const promptBlock = buildUnifiedCognitiveLoopPromptBlock(dir);
    assert.ok(promptBlock.includes('Larua AI'));
    assert.ok(promptBlock.includes('Bias toward action'));
    assert.ok(promptBlock.includes('Verify provenance'));
    assert.ok(promptBlock.includes('confirm outcomes'));
    assert.ok(!promptBlock.toLowerCase().includes('veyra'));
  });

  // 6. Auth gates on Express router endpoints
  {
    const app = express();
    app.use(express.json());
    app.use(
      '/api/agentic',
      createAgenticRouter({
        authorizeRead: (req) => req.headers['x-read'] === 'ok',
        authorizeWrite: (req) => req.headers['x-write'] === 'ok'
      })
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const deniedGet = await fetch(`${base}/api/agentic/cognitive-loop`);
      assert.equal(deniedGet.status, 403);

      const deniedPost = await fetch(`${base}/api/agentic/cognitive-loop/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-read': 'ok' },
        body: JSON.stringify({ runCycle: false })
      });
      assert.equal(deniedPost.status, 403);

      const okPost = await fetch(`${base}/api/agentic/cognitive-loop/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-write': 'ok' },
        body: JSON.stringify({
          runCycle: false,
          candidateActions: [
            {
              id: 'a1',
              label: 'Authorized verified action',
              stepRewards: [3, 1],
              safe: true,
              authorityValid: true,
              evidenceStatus: 'sufficient',
              evidenceSource: 'verified_tool',
              evidenceVerified: true
            }
          ]
        })
      });
      assert.equal(okPost.status, 200);
      const body = (await okPost.json()) as any;
      assert.equal(body.success, true);
      assert.equal(body.policyDecision.selectedAction.id, 'a1');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  console.log('ALL UNIFIED COGNITIVE LOOP TESTS PASSED (6/6)');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
