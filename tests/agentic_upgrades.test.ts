import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { recordOperationalOutcome } from '../reflection_engine.js';
import {
  buildBehavioralRulePromptBlock,
  compactContextTurns,
  createAgentConfigVersion,
  deleteAgentSkill,
  diffAgentConfigVersions,
  discoverTools,
  evaluateDelegationScorecard,
  getAgenticObservabilitySnapshot,
  getCompactionStats,
  getToolExecutionStrategyHints,
  identifyRepeatedFailureClusters,
  listAgentConfigVersions,
  listAgentSkills,
  listBehavioralRules,
  matchSkillsForPrompt,
  prepareAutonomousTurnContext,
  recordAndLearnFromTurn,
  rollbackAgentConfigToVersion,
  runBehavioralFeedbackCycle,
  setBehavioralRuleStatus,
  toggleAgentSkill,
  upsertAgentSkill
} from '../server/agentic/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-agentic-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Larua Agentic Upgrades Suite', () => {
  it('closes the behavioral feedback loop: repeated failures -> rule -> post-activation promotion', () => {
    const dir = makeTempDir();

    // Seed 2 repeated failures on the same tool
    for (let i = 0; i < 2; i++) {
      recordOperationalOutcome(
        {
          domain: 'files',
          category: 'archive_read',
          success: false,
          verificationPassed: false,
          summary: `ZIP extraction failed attempt ${i + 1}`,
          toolName: 'larua_read_zip_test',
          failureReason: 'Missing CRC validation guard'
        },
        dir
      );
    }

    const clusters = identifyRepeatedFailureClusters({ minFailures: 2, customBaseDir: dir });
    assert.ok(clusters.length >= 1, 'Expected at least one repeated failure cluster');
    assert.equal(clusters[0].toolName, 'larua_read_zip_test');

    const cycle1 = runBehavioralFeedbackCycle({
      minFailures: 2,
      minPostSamples: 2,
      autoActivateSafeRules: true,
      customBaseDir: dir
    });
    assert.equal(cycle1.rulesCreated.length, 1);
    const createdRule = cycle1.rulesCreated[0];
    assert.equal(createdRule.status, 'active');

    // Verify hints and prompt block are exposed immediately
    const hints = getToolExecutionStrategyHints('larua_read_zip_test', dir);
    assert.equal(hints.length, 1);
    assert.ok(buildBehavioralRulePromptBlock(5, dir).includes('larua_read_zip_test'));

    // Seed 2 post-activation successes to verify improvement measurement
    for (let i = 0; i < 2; i++) {
      recordOperationalOutcome(
        {
          domain: 'files',
          category: 'archive_read',
          success: true,
          verificationPassed: true,
          summary: `ZIP extraction verified ${i + 1}`,
          toolName: 'larua_read_zip_test'
        },
        dir
      );
    }

    const cycle2 = runBehavioralFeedbackCycle({
      minFailures: 2,
      minPostSamples: 2,
      autoActivateSafeRules: true,
      customBaseDir: dir
    });
    assert.ok(cycle2.rulesPromoted.includes(createdRule.id));
    const updated = listBehavioralRules({ customBaseDir: dir }).find((r) => r.id === createdRule.id);
    assert.equal(updated?.status, 'validated_helpful');
    assert.ok((updated?.lastEvaluation?.deltaSuccessRate || 0) > 0);

    // Verify explicit rollback works
    const rb = setBehavioralRuleStatus(createdRule.id, 'rollback', dir);
    assert.equal(rb.success, true);
    assert.equal(rb.rule?.status, 'rolled_back');
  });

  it('discovers real registered Larua tools with policy tier, reliability, and strategy hints', () => {
    const dir = makeTempDir();
    const res = discoverTools({ query: 'reminder', limit: 15, customBaseDir: dir });
    assert.ok(res.totalCatalogTools > 15, 'Expected full catalog indexing across declaration arrays');
    assert.ok(res.matches.length >= 1, 'Expected reminder tools in discovery matches');
    assert.ok(res.categories.length >= 2);
    for (const tool of res.matches) {
      assert.ok(tool.tier >= 1 && tool.tier <= 5);
      assert.ok(Array.isArray(tool.parameterNames));
    }
  });

  it('compacts long-running turns while preserving decisions, constraints, errors, and file paths', () => {
    const dir = makeTempDir();
    const snapshot = compactContextTurns({
      sessionId: 'sess_compact_1',
      keepRecent: 2,
      turns: [
        { role: 'user', content: 'Constraint: never touch owner_auth.ts during refactor.' },
        { role: 'assistant', content: 'Decision: keep all 269 Express API routes untouched.' },
        { role: 'tool', content: 'Inspected server/core/stateStore.ts and found 0 errors.', toolNames: ['inspect_file'] },
        { role: 'tool', content: 'Failed reading archive: Error CRC mismatch in entry foo.txt', toolNames: ['zip_extract'] },
        { role: 'assistant', content: 'TODO: follow up on regression test suite.' },
        { role: 'user', content: 'Recent turn A' },
        { role: 'assistant', content: 'Recent turn B' }
      ],
      customBaseDir: dir
    });

    assert.equal(snapshot.preservedTail.length, 2);
    assert.equal(snapshot.compactedTurnCount, 5);
    assert.ok(snapshot.summaryText.includes('owner_auth.ts') || snapshot.referencedPaths.some((f) => f.includes('owner_auth.ts')));
    assert.ok(snapshot.toolActions.some((t) => t.includes('inspect_file')));
    assert.ok(snapshot.errorSignatures.some((e) => e.includes('CRC mismatch')));

    const stats = getCompactionStats(dir);
    assert.equal(stats.sessionsCompacted, 1);
    assert.equal(stats.totalSnapshots, 1);
  });

  it('manages reusable skills and SHA-256-versioned agent configs with diff and rollback', () => {
    const dir = makeTempDir();

    // Starter skills are pre-seeded
    const initialSkills = listAgentSkills(dir);
    assert.ok(initialSkills.length >= 4);

    const v1 = createAgentConfigVersion({ label: 'Initial Baseline', author: 'owner' }, dir);
    assert.equal(v1.version, 1);
    assert.equal(v1.sha256.length, 64);

    const customSkill = upsertAgentSkill(
      {
        name: 'SQL Schema Reviewer',
        description: 'Reviews schema changes for safety',
        triggers: ['schema', 'migration'],
        instructions: 'Check backward compatibility before migrations.'
      },
      dir
    );
    const matched = matchSkillsForPrompt('Please review this database migration schema', dir);
    assert.ok(matched.some((s) => s.id === customSkill.id));

    const v2 = createAgentConfigVersion({ label: 'Added SQL skill', author: 'owner' }, dir);
    assert.equal(v2.version, 2);

    const diffRes = diffAgentConfigVersions(v1.id, v2.id, dir);
    assert.equal(diffRes.success, true);
    assert.ok(diffRes.diff?.skills.added.includes(customSkill.id));

    const rb = rollbackAgentConfigToVersion(v1.id, 'owner', dir);
    assert.equal(rb.success, true);
    assert.equal(rb.version?.version, 3);
    assert.ok(!listAgentSkills(dir).find((s) => s.id === customSkill.id)?.enabled);

    // Toggle and delete custom skill
    toggleAgentSkill(customSkill.id, true, dir);
    const del = deleteAgentSkill(customSkill.id, dir);
    assert.equal(del.deleted, true);

    assert.equal(listAgentConfigVersions(dir).length, 3);
  });

  it('scores delegation runs deterministically and returns honest capability matrix', () => {
    const dir = makeTempDir();
    const scorecard = evaluateDelegationScorecard({
      id: 'swm_test',
      objective: 'Test audit',
      status: 'completed',
      maxConcurrency: 2,
      createdAt: new Date().toISOString(),
      workers: [
        {
          workerId: 'w1',
          role: 'workspace_checker',
          title: 'Health check',
          status: 'completed',
          durationMs: 420,
          summary: 'OK',
          findings: ['Baselines intact'],
          sources: ['nightwatch.integrity']
        },
        {
          workerId: 'w2',
          role: 'code_auditor',
          title: 'Spot audit',
          status: 'completed',
          durationMs: 650,
          summary: 'OK',
          findings: ['Clean'],
          sources: ['server/core/stateStore.ts']
        }
      ]
    });
    assert.equal(scorecard.overallScore, 100);
    assert.equal(scorecard.grade, 'A');

    const snapshot = getAgenticObservabilitySnapshot(dir);
    assert.ok(snapshot.tools.indexedCount > 15);
    assert.ok(snapshot.capabilities.some((c) => c.tier === 'native'));
    assert.ok(
      snapshot.capabilities.some((c) => c.tier === 'external_infra' && c.name.includes('GPT-6.1 Sol')),
      'Capability matrix should honestly mark unreleased proprietary models as external provider required'
    );
  });

  it('auto-orchestrates skills, tool discovery, context compaction, and background learning from plain messages', () => {
    const dir = makeTempDir();
    const longHistory = Array.from({ length: 16 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'model',
      content: i === 2
        ? 'Decision: keep all backups encrypted and never touch owner_auth.ts.'
        : `Conversation message ${i + 1} discussing reminders and weekly notes.`
    }));

    const prepared = prepareAutonomousTurnContext({
      prompt: 'Please review this zip archive and set a reminder for tomorrow',
      history: longHistory,
      sessionId: 'sess_auto_1',
      customBaseDir: dir
    });

    assert.equal(prepared.compactionApplied, true, 'Expected automatic compaction on 16-message history');
    assert.ok(prepared.effectiveHistory.length < longHistory.length, 'Expected compacted history to be shorter');
    assert.ok(prepared.effectiveHistory[0].content?.includes('EARLIER CONVERSATION SUMMARY'));
    assert.ok(prepared.discoveredToolNames.length >= 1, 'Expected automatic tool discovery');
    assert.ok(prepared.promptBlock.includes('SEAMLESS AUTONOMY'));

    // Two repeated failures on a tool during normal turns should auto-create an active behavioral rule
    const failedReceipt = (n: number) => ({
      id: `rcp_fail_${n}`,
      timestamp: new Date().toISOString(),
      actionType: 'tool_exec' as const,
      actor: 'larua',
      capabilityUsed: 'larua_auto_tool_test',
      riskLevel: 'low' as const,
      reversible: true,
      executor: 'test_harness',
      inputHash: `hash_${n}`,
      summary: 'Archive parse failed',
      outcome: 'failed' as const,
      reasonIfBlocked: 'Bad archive header',
      provenance: 'test'
    });

    recordAndLearnFromTurn({
      domain: 'general',
      receipts: [failedReceipt(1)],
      streamedSuccessfully: true,
      customBaseDir: dir
    });
    const learned = recordAndLearnFromTurn({
      domain: 'general',
      receipts: [failedReceipt(2)],
      streamedSuccessfully: true,
      customBaseDir: dir
    });
    assert.equal(learned.feedbackCycleRan, true);
    assert.equal(learned.rulesCreated, 1);

    // Confirm the newly learned rule shows up automatically in the very next turn's prompt
    const nextTurn = prepareAutonomousTurnContext({
      prompt: 'Try that archive again',
      customBaseDir: dir
    });
    assert.ok(nextTurn.promptBlock.includes('larua_auto_tool_test'));
  });
});
