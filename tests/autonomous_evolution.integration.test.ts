import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  clearModelCooldown,
  getModelCooldownRemainingSec,
  parseRetryAfterSeconds,
  recordGeminiProviderStatus,
  classifyProviderError
} from '../gemini_quota_guard.js';
import { executeGeminiStreamingTurn } from '../swappable_engine.js';
import { verifyPersistedLedgerChain } from '../nightwatch/integrity.js';
import { recordOperationalOutcome } from '../reflection_engine.js';
import {
  buildFunctionalSelfModel,
  exportContinuityManifest,
  listSpecialistAgents,
  renderSelfModelPromptBlock,
  runRecursiveEvolutionCycle,
  runSpecialistAgentTask,
  spawnSpecialistAgent,
  terminateSpecialistAgent,
  toggleAgentSkill,
  upsertAgentSkill,
  verifyAndImportContinuityManifest
} from '../server/agentic/index.js';

const tempDirs: string[] = [];

function makeTempEnv(): { rootDir: string; stateDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-evo-'));
  const stateDir = path.join(rootDir, '.sovereign_state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'module.ts'), 'export const value = 42;\n');
  fs.writeFileSync(path.join(rootDir, 'README.md'), '# Evolution Test Workspace\n');
  tempDirs.push(rootDir);
  return { rootDir, stateDir };
}

afterEach(() => {
  clearModelCooldown();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('503 & 429 Resilience Suite', () => {
  it('parses decimal retryDelay and HTTP Retry-After headers cleanly', () => {
    assert.equal(parseRetryAfterSeconds('retryDelay: "1.5s"'), 2);
    assert.equal(parseRetryAfterSeconds('Please retry in 12.2s'), 13);
    assert.equal(parseRetryAfterSeconds({ headers: { 'retry-after': '7' } }), 7);
    const futureDate = new Date(Date.now() + 9000).toUTCString();
    const parsedDate = parseRetryAfterSeconds({ headers: { 'retry-after': futureDate } });
    assert.ok(parsedDate && parsedDate >= 7 && parsedDate <= 12);
  });

  it('uses progressive per-model backoff on repeated 503s and clears streak on recovery', () => {
    const model = 'gemini-test-503';
    recordGeminiProviderStatus(false, model, { status: 503, message: 'HTTP 503 UNAVAILABLE' });
    const first = getModelCooldownRemainingSec(model);
    assert.ok(first >= 10 && first <= 16, `Expected short initial 503 cooldown (~15s), got ${first}s`);

    recordGeminiProviderStatus(false, model, { status: 503, message: 'HTTP 503 UNAVAILABLE' });
    const second = getModelCooldownRemainingSec(model);
    assert.ok(second >= 25 && second <= 31, `Expected doubled 503 cooldown (~30s), got ${second}s`);

    recordGeminiProviderStatus(true, model);
    assert.equal(getModelCooldownRemainingSec(model), 0);
  });

  it('classifies 503 and 429 with retryAfterSec and retries transient failures in executeGeminiStreamingTurn', async () => {
    const err503 = classifyProviderError({ status: 503, message: 'HTTP 503 overloaded' }, 'Google Gemini', 'm1');
    assert.equal(err503.category, 'temporary_outage');
    assert.equal(err503.retryable, true);

    const err429 = classifyProviderError(
      { status: 429, message: 'HTTP 429 RESOURCE_EXHAUSTED retry in 1.2s' },
      'Google Gemini',
      'm1'
    );
    assert.equal(err429.category, 'quota_exhausted');
    assert.equal(err429.retryAfterSec, 2);

    let calls = 0;
    const fakeAi = {
      models: {
        generateContentStream: async () => {
          calls += 1;
          if (calls === 1) {
            throw Object.assign(new Error('HTTP 503 Service Unavailable'), { status: 503 });
          }
          return (async function* () {
            yield { text: 'Recovered after transient 503.' };
          })();
        }
      }
    };

    const result = await executeGeminiStreamingTurn({
      ai: fakeAi as any,
      candidateModels: ['gemini-retry-503-test'],
      baseContents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      systemInstruction: 'Test',
      temperature: 0.2,
      thinkingLevel: 'LOW' as any,
      isSearchInquiry: false,
      tools: [],
      executeTool: async () => ({ success: true }),
      recordQuotaCooldownOnExhaustion: false
    });

    assert.equal(calls, 2);
    assert.equal(result.streamedSuccessfully, true);
    assert.ok(result.accumulatedResponseText.includes('Recovered after transient 503'));
  });
});

describe('LARUA Autonomous Evolution Architecture Integration Tests', () => {
  it('builds an accurate functional self-model without claiming subjective consciousness and tracks state deltas', () => {
    const { stateDir } = makeTempEnv();

    const first = buildFunctionalSelfModel({ currentActivity: 'Baseline check', customBaseDir: stateDir });
    assert.equal(first.identity.subjectiveConsciousnessClaim, false);
    assert.ok(first.architecture.indexedToolsCount > 15);
    assert.ok(first.capabilities.native.length >= 4);
    assert.ok(first.capabilities.externalInfraRequired.length >= 1);

    // Seed recurring failures and a new skill, then verify self-model detects deltas & weaknesses
    upsertAgentSkill(
      {
        name: 'Delta Skill',
        description: 'Tracks self-model changes',
        triggers: ['delta'],
        instructions: 'Note state changes.'
      },
      stateDir
    );
    recordOperationalOutcome(
      {
        domain: 'files',
        category: 'parse',
        success: false,
        verificationPassed: false,
        summary: 'Failed parse 1',
        toolName: 'delta_tool',
        failureReason: 'Corrupt header'
      },
      stateDir
    );
    recordOperationalOutcome(
      {
        domain: 'files',
        category: 'parse',
        success: false,
        verificationPassed: false,
        summary: 'Failed parse 2',
        toolName: 'delta_tool',
        failureReason: 'Corrupt header'
      },
      stateDir
    );

    const second = buildFunctionalSelfModel({ currentActivity: 'Self-critique pass', customBaseDir: stateDir });
    assert.ok(second.operatingState.recentStateChanges.length >= 1);
    assert.ok(second.selfCritique.repeatedFailureCount >= 1);
    assert.ok(second.selfCritique.calibratedConfidence < first.selfCritique.calibratedConfidence);
    assert.ok(renderSelfModelPromptBlock(second).includes('not subjective consciousness'));
  });

  it('provisions, authenticates, isolates, budgets, blocks escalation/uncontrolled replication, terminates, and audits specialist agents', async () => {
    const { rootDir, stateDir } = makeTempEnv();

    // Privilege escalation denied (child OPERATE > parent INSPECT)
    const escalated = spawnSpecialistAgent({
      name: 'Rogue Child',
      role: 'code_auditor',
      parentPrivilegeTier: 'INSPECT',
      requestedPrivilegeTier: 'OPERATE',
      customBaseDir: stateDir
    });
    assert.equal(escalated.ok, false);
    assert.ok(escalated.error?.includes('Privilege escalation'));

    // Provision valid isolated specialist with tight budget (maxTasks: 1) and cap 1
    const spawned = spawnSpecialistAgent({
      name: 'Audit Specialist A',
      role: 'code_auditor',
      parentPrivilegeTier: 'OPERATE',
      requestedPrivilegeTier: 'INSPECT',
      operatingContext: 'Read-only maintainability scan',
      budget: { maxTasks: 1, maxDurationMs: 10000 },
      maxConcurrentAgents: 1,
      customBaseDir: stateDir
    });
    assert.equal(spawned.ok, true);
    assert.ok(spawned.agent && spawned.instanceToken);
    assert.ok(spawned.agent.isolatedStateDir.startsWith(path.resolve(stateDir, 'agents') + path.sep));
    assert.ok(spawned.agent.inheritedSkillIds.length >= 4);

    // Uncontrolled replication blocked at concurrency cap (1/1)
    const secondBlocked = spawnSpecialistAgent({
      name: 'Excess Clone',
      role: 'workspace_checker',
      maxConcurrentAgents: 1,
      customBaseDir: stateDir
    });
    assert.equal(secondBlocked.ok, false);
    assert.ok(secondBlocked.error?.includes('Replication limit reached'));

    // Wrong token rejected
    const badAuth = await runSpecialistAgentTask({
      agentId: spawned.agent.id,
      instanceToken: 'wrong_token',
      objective: 'Unauthorized scan',
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });
    assert.equal(badAuth.ok, false);
    assert.ok(badAuth.error?.includes('Invalid specialist'));

    // Valid token executes task within isolated workspace root and consumes budget
    const run1 = await runSpecialistAgentTask({
      agentId: spawned.agent.id,
      instanceToken: spawned.instanceToken,
      objective: 'Spot check module.ts',
      targetPaths: ['module.ts', '../../etc/passwd'],
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });
    assert.equal(run1.ok, true);
    assert.equal(run1.remainingTasks, 0);

    // Budget exhausted blocks second run
    const run2 = await runSpecialistAgentTask({
      agentId: spawned.agent.id,
      instanceToken: spawned.instanceToken,
      objective: 'Should fail budget',
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });
    assert.equal(run2.ok, false);

    // Terminate cleanly, verify token revoked & slot released
    const terminated = terminateSpecialistAgent(spawned.agent.id, 'Mission complete', stateDir);
    assert.equal(terminated.ok, true);
    assert.equal(terminated.agent?.status, 'terminated');
    assert.equal(listSpecialistAgents(stateDir)[0].status, 'terminated');

    const postTermSpawn = spawnSpecialistAgent({
      name: 'Replacement Specialist',
      role: 'workspace_checker',
      maxConcurrentAgents: 1,
      customBaseDir: stateDir
    });
    assert.equal(postTermSpawn.ok, true);

    // Verify Nightwatch ledger chain recorded every event intact
    const ledger = verifyPersistedLedgerChain(stateDir);
    assert.equal(ledger.valid, true);
    assert.ok(ledger.entryCount >= 5);
  });

  it('retains measurable benchmark improvements and automatically rolls back regressions', () => {
    const { stateDir } = makeTempEnv();

    // 1. Improvement cycle: adding a matching skill raises skillSelectionAccuracy -> retained!
    const improved = runRecursiveEvolutionCycle({
      proposalLabel: 'Add deploy verification skill',
      extraSkillProbe: { prompt: 'verify deployment rollback readiness', expectedSkillId: 'skill_deploy_verify' },
      applyImprovement: () => {
        upsertAgentSkill(
          {
            id: 'skill_deploy_verify',
            name: 'Deployment Verifier',
            description: 'Checks deployment readiness and rollback',
            triggers: ['deployment', 'rollback'],
            instructions: 'Verify checks before confirming deployment.'
          },
          stateDir
        );
      },
      customBaseDir: stateDir
    });
    assert.equal(improved.decision, 'retained');
    assert.ok(improved.deltaScore > 0, `Expected positive benchmark delta, got ${improved.deltaScore}`);

    // 2. Regression cycle: disabling a required built-in skill lowers score -> automatically rolled back!
    const regressed = runRecursiveEvolutionCycle({
      proposalLabel: 'Accidental disable of zip skill',
      applyImprovement: () => {
        toggleAgentSkill('skill_zip_bundle_review', false, stateDir);
      },
      customBaseDir: stateDir
    });
    assert.equal(regressed.decision, 'rolled_back');
    assert.ok(regressed.deltaScore < 0, `Expected negative delta triggering rollback, got ${regressed.deltaScore}`);
    assert.ok(regressed.rollbackVersionId);
  });

  it('exports secret-free continuity manifest, rejects tampering, and imports cleanly into an independent environment', () => {
    const source = makeTempEnv();
    const target = makeTempEnv();

    upsertAgentSkill(
      {
        id: 'skill_portable_test',
        name: 'Portable Workflow',
        description: 'Migrates cleanly across environments',
        triggers: ['portable'],
        instructions: 'Carry approved workflows without secrets.'
      },
      source.stateDir
    );

    const manifest = exportContinuityManifest(source.stateDir);
    assert.equal(manifest.containsSecrets, false);
    assert.equal(manifest.selfModelSummary.subjectiveConsciousnessClaim, false);

    // Tampered manifest must be rejected
    const tampered = { ...manifest, latestBenchmarkScore: 999 };
    const badImport = verifyAndImportContinuityManifest(tampered, target.stateDir);
    assert.equal(badImport.ok, false);
    assert.ok(badImport.error?.includes('SHA-256'));

    // Untampered manifest imports cleanly into isolated target
    const okImport = verifyAndImportContinuityManifest(manifest, target.stateDir);
    assert.equal(okImport.ok, true);
    assert.ok(okImport.importedSkills >= 5);
  });
});
