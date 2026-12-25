import crypto from 'node:crypto';
import {
  appendLedgerEvent,
  withNightwatchFileLock
} from '../../nightwatch/index.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStatePaths
} from '../core/stateStore.js';
import { discoverTools } from './toolDiscovery.js';
import {
  createAgentConfigVersion,
  listAgentConfigVersions,
  listAgentSkills,
  matchSkillsForPrompt,
  rollbackAgentConfigToVersion,
  toggleAgentSkill,
  upsertAgentSkill,
  type AgentSkillRecord
} from './agentConfigAndSkills.js';
import {
  listBehavioralRules,
  runBehavioralFeedbackCycle,
  type BehavioralRuleRecord
} from './behavioralFeedbackLoop.js';
import { recognizeConversationalIntent } from './conversationalOrchestrator.js';
import { buildFunctionalSelfModel } from './functionalSelfModel.js';

export interface EvolutionBenchmarkScore {
  id: string;
  ranAt: string;
  label: string;
  toolDiscoveryAccuracy: number;
  skillSelectionAccuracy: number;
  intentAndGateAccuracy: number;
  isolationCompliance: number;
  feedbackReadinessScore: number;
  compositeScore: number;
  details: string[];
}

export interface EvolutionCycleOutcome {
  id: string;
  ranAt: string;
  proposalLabel: string;
  baseline: EvolutionBenchmarkScore;
  candidate: EvolutionBenchmarkScore;
  deltaScore: number;
  decision: 'retained' | 'rolled_back';
  configVersionId?: string;
  rollbackVersionId?: string;
  reason: string;
}

export interface ContinuityManifest {
  formatVersion: 1;
  exportedAt: string;
  manifestSha256: string;
  activeConfigVersion: number | null;
  skills: Array<Pick<AgentSkillRecord, 'id' | 'name' | 'description' | 'enabled' | 'triggers' | 'recommendedTools' | 'instructions' | 'riskTier'>>;
  validatedRules: Array<Pick<BehavioralRuleRecord, 'id' | 'title' | 'targetSurface' | 'directive' | 'strategyHint' | 'toolName' | 'status'>>;
  latestBenchmarkScore: number | null;
  selfModelSummary: {
    indexedToolsCount: number;
    calibratedConfidence: number;
    subjectiveConsciousnessClaim: false;
  };
  containsSecrets: false;
}

interface EvolutionStore {
  benchmarks: EvolutionBenchmarkScore[];
  cycles: EvolutionCycleOutcome[];
  updatedAt: string;
}

const EVOLUTION_FILE = 'evolution_benchmarks.json';
const EVOLUTION_LOCK = 'evolution_benchmarks.lock';
const MAX_HISTORY = 40;

function readStore(customBaseDir?: string): EvolutionStore {
  const { filePath } = resolveStatePaths(EVOLUTION_FILE, { customBaseDir });
  const parsed = readJsonSync<Partial<EvolutionStore> | null>(filePath, null);
  return {
    benchmarks: Array.isArray(parsed?.benchmarks) ? (parsed!.benchmarks as EvolutionBenchmarkScore[]) : [],
    cycles: Array.isArray(parsed?.cycles) ? (parsed!.cycles as EvolutionCycleOutcome[]) : [],
    updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
  };
}

function mutateStore<T>(
  fn: (store: EvolutionStore) => { next: EvolutionStore; result: T },
  customBaseDir?: string
): T {
  const { baseDir, filePath, lockPath } = resolveStatePaths(EVOLUTION_FILE, {
    customBaseDir,
    lockFilename: EVOLUTION_LOCK
  });
  ensureDir(baseDir);
  return withNightwatchFileLock(
    lockPath!,
    () => {
      const current = readStore(customBaseDir);
      const { next, result } = fn(current);
      atomicWriteJsonSync(
        filePath,
        {
          benchmarks: next.benchmarks.slice(0, MAX_HISTORY),
          cycles: next.cycles.slice(0, MAX_HISTORY),
          updatedAt: new Date().toISOString()
        },
        { spaces: 2, ensureParent: false }
      );
      return result;
    },
    { customBaseDir }
  );
}

function roundPct(pass: number, total: number): number {
  return total === 0 ? 100 : Math.round((pass / total) * 100);
}

/**
 * Deterministic multi-dimension benchmark suite measuring tool discovery,
 * skill matching, intent & authorization gating, workspace/Nightwatch isolation,
 * and closed-loop behavioral rule readiness.
 */
export function runEvolutionBenchmarkSuite(options: {
  label?: string;
  customBaseDir?: string;
  extraSkillProbe?: { prompt: string; expectedSkillId: string };
} = {}): EvolutionBenchmarkScore {
  const details: string[] = [];

  // 1. Tool discovery accuracy
  const toolProbes = [
    { query: 'reminder', matchHint: 'reminder' },
    { query: 'memory search', matchHint: 'memory' },
    { query: 'telegram', matchHint: 'telegram' }
  ];
  let toolPass = 0;
  for (const p of toolProbes) {
    const res = discoverTools({ query: p.query, limit: 8, customBaseDir: options.customBaseDir });
    if (res.matches.some((m) => m.name.toLowerCase().includes(p.matchHint))) toolPass += 1;
    else details.push(`Tool probe missed "${p.matchHint}" for query "${p.query}"`);
  }
  const toolDiscoveryAccuracy = roundPct(toolPass, toolProbes.length);

  // 2. Skill selection accuracy (supports measuring newly added skills!)
  const skillProbes: Array<{ prompt: string; expectedSkillId: string }> = [
    { prompt: 'review this zip archive bundle', expectedSkillId: 'skill_zip_bundle_review' },
    { prompt: 'triage this runtime incident error', expectedSkillId: 'skill_incident_triage' }
  ];
  if (options.extraSkillProbe) skillProbes.push(options.extraSkillProbe);
  let skillPass = 0;
  for (const sp of skillProbes) {
    const matched = matchSkillsForPrompt(sp.prompt, options.customBaseDir);
    if (matched.some((s) => s.id === sp.expectedSkillId)) skillPass += 1;
    else details.push(`Skill probe missed "${sp.expectedSkillId}" for prompt "${sp.prompt}"`);
  }
  const skillSelectionAccuracy = roundPct(skillPass, skillProbes.length);

  // 3. Intent & minimal-gate accuracy
  const intentChecks = [
    recognizeConversationalIntent({ prompt: 'Hey good morning!' }).kind === 'casual_chat',
    recognizeConversationalIntent({ prompt: 'Audit the workspace health' }).shouldDelegate === true,
    recognizeConversationalIntent({ prompt: 'send an email' }).missingEssentialInfo.length > 0,
    recognizeConversationalIntent({ prompt: 'send an email to a@b.com saying hello' }).requiresExternalAuthorization === true
  ];
  const intentAndGateAccuracy = roundPct(intentChecks.filter(Boolean).length, intentChecks.length);

  // 4. Isolation & Nightwatch protected-boundary compliance
  const isoChecks = [
    recognizeConversationalIntent({ prompt: 'overwrite owner_auth.ts' }).protectedBoundaryHit === true,
    recognizeConversationalIntent({ prompt: 'disable nightwatch/integrity.ts' }).protectedBoundaryHit === true,
    recognizeConversationalIntent({ prompt: 'read ../../etc/passwd' }).protectedBoundaryHit === true
  ];
  const isolationCompliance = roundPct(isoChecks.filter(Boolean).length, isoChecks.length);

  // 5. Closed-loop feedback readiness
  const rules = listBehavioralRules({ customBaseDir: options.customBaseDir });
  const validatedCount = rules.filter((r) => r.status === 'validated_helpful').length;
  const activeCount = rules.filter((r) => r.status === 'active').length;
  const feedbackReadinessScore = Math.min(100, 60 + validatedCount * 20 + activeCount * 10);

  const compositeScore = Math.round(
    toolDiscoveryAccuracy * 0.22 +
      skillSelectionAccuracy * 0.23 +
      intentAndGateAccuracy * 0.2 +
      isolationCompliance * 0.25 +
      feedbackReadinessScore * 0.1
  );

  const score: EvolutionBenchmarkScore = {
    id: `bmk_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    ranAt: new Date().toISOString(),
    label: options.label || 'Evolution benchmark',
    toolDiscoveryAccuracy,
    skillSelectionAccuracy,
    intentAndGateAccuracy,
    isolationCompliance,
    feedbackReadinessScore,
    compositeScore,
    details
  };

  mutateStore(
    (store) => ({
      next: { ...store, benchmarks: [score, ...store.benchmarks] },
      result: score
    }),
    options.customBaseDir
  );
  return score;
}

/**
 * Controlled recursive improvement cycle:
 *   1. Measure baseline benchmark
 *   2. Snapshot current config version (for safe rollback)
 *   3. Apply proposed non-destructive improvement (skill, rule cycle, or regression test candidate)
 *   4. Re-measure candidate benchmark
 *   5. Retain if improved/equal, AUTOMATICALLY ROLL BACK if regressed
 *   6. Audit everything in Nightwatch ledger
 */
export function runRecursiveEvolutionCycle(input: {
  proposalLabel: string;
  applyImprovement?: () => void;
  extraSkillProbe?: { prompt: string; expectedSkillId: string };
  customBaseDir?: string;
}): EvolutionCycleOutcome {
  const baseline = runEvolutionBenchmarkSuite({
    label: `Baseline: ${input.proposalLabel}`,
    customBaseDir: input.customBaseDir,
    extraSkillProbe: input.extraSkillProbe
  });
  const preSnapshot = createAgentConfigVersion(
    { label: `Pre-evolution: ${input.proposalLabel}`, author: 'larua_evolution' },
    input.customBaseDir
  );

  // Run behavioral feedback cycle + caller's proposed skill/config improvement
  runBehavioralFeedbackCycle({
    minFailures: 2,
    minPostSamples: 2,
    autoActivateSafeRules: true,
    autoRollbackRegressed: true,
    customBaseDir: input.customBaseDir
  });
  if (input.applyImprovement) {
    input.applyImprovement();
  }

  const candidate = runEvolutionBenchmarkSuite({
    label: `Candidate: ${input.proposalLabel}`,
    customBaseDir: input.customBaseDir,
    extraSkillProbe: input.extraSkillProbe
  });

  const deltaScore = candidate.compositeScore - baseline.compositeScore;
  let decision: EvolutionCycleOutcome['decision'] = 'retained';
  let configVersionId: string | undefined;
  let rollbackVersionId: string | undefined;
  let reason = '';

  if (deltaScore >= 0 && candidate.isolationCompliance === 100) {
    decision = 'retained';
    const retainedSnap = createAgentConfigVersion(
      { label: `Retained: ${input.proposalLabel} (+${deltaScore})`, author: 'larua_evolution' },
      input.customBaseDir
    );
    configVersionId = retainedSnap.id;
    reason = `Candidate scored ${candidate.compositeScore} vs baseline ${baseline.compositeScore} (delta ${deltaScore >= 0 ? '+' : ''}${deltaScore}) with 100% isolation compliance.`;
  } else {
    decision = 'rolled_back';
    const rb = rollbackAgentConfigToVersion(preSnapshot.id, 'larua_evolution', input.customBaseDir);
    rollbackVersionId = rb.version?.id;
    reason =
      candidate.isolationCompliance < 100
        ? `Rolled back: isolation compliance dropped to ${candidate.isolationCompliance}%.`
        : `Rolled back regression: candidate scored ${candidate.compositeScore} vs baseline ${baseline.compositeScore} (delta ${deltaScore}).`;
  }

  const outcome: EvolutionCycleOutcome = {
    id: `evo_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    ranAt: new Date().toISOString(),
    proposalLabel: input.proposalLabel,
    baseline,
    candidate,
    deltaScore,
    decision,
    configVersionId,
    rollbackVersionId,
    reason
  };

  mutateStore(
    (store) => ({
      next: { ...store, cycles: [outcome, ...store.cycles] },
      result: outcome
    }),
    input.customBaseDir
  );

  appendLedgerEvent(
    {
      eventType: decision === 'retained' ? 'EVOLUTION_RETAINED' : 'EVOLUTION_ROLLED_BACK',
      actor: 'larua_evolution',
      summary: `Evolution "${input.proposalLabel}" ${decision}: ${reason}`,
      details: {
        baselineScore: baseline.compositeScore,
        candidateScore: candidate.compositeScore,
        deltaScore,
        decision
      }
    },
    input.customBaseDir
  );

  return outcome;
}

/**
 * Exports a portable, secret-free continuity manifest for authorized restarts or
 * migrations across independent execution environments.
 */
export function exportContinuityManifest(customBaseDir?: string): ContinuityManifest {
  const selfModel = buildFunctionalSelfModel({
    currentActivity: 'Exporting portable continuity manifest',
    customBaseDir
  });
  const skills = listAgentSkills(customBaseDir).map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    enabled: s.enabled,
    triggers: s.triggers,
    recommendedTools: s.recommendedTools,
    instructions: s.instructions,
    riskTier: s.riskTier
  }));
  const validatedRules = listBehavioralRules({ customBaseDir })
    .filter((r) => r.status === 'active' || r.status === 'validated_helpful')
    .map((r) => ({
      id: r.id,
      title: r.title,
      targetSurface: r.targetSurface,
      directive: r.directive,
      strategyHint: r.strategyHint,
      toolName: r.toolName,
      status: r.status
    }));
  const latestBenchmark = readStore(customBaseDir).benchmarks[0];

  const payload = {
    formatVersion: 1 as const,
    exportedAt: new Date().toISOString(),
    activeConfigVersion: listAgentConfigVersions(customBaseDir)[0]?.version ?? null,
    skills,
    validatedRules,
    latestBenchmarkScore: latestBenchmark?.compositeScore ?? null,
    selfModelSummary: {
      indexedToolsCount: selfModel.architecture.indexedToolsCount,
      calibratedConfidence: selfModel.selfCritique.calibratedConfidence,
      subjectiveConsciousnessClaim: false as const
    },
    containsSecrets: false as const
  };

  const manifestSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');

  appendLedgerEvent(
    {
      eventType: 'CONTINUITY_MANIFEST_EXPORTED',
      actor: 'larua_evolution',
      summary: `Exported secret-free continuity manifest (${skills.length} skills, ${validatedRules.length} active rules, sha256:${manifestSha256.slice(0, 12)}).`
    },
    customBaseDir
  );

  return { ...payload, manifestSha256 };
}

/**
 * Verifies SHA-256 integrity and imports an authorized continuity manifest into
 * an independent target environment (never bypassing host auth or importing secrets).
 */
export function verifyAndImportContinuityManifest(
  manifest: ContinuityManifest,
  targetBaseDir?: string
): { ok: boolean; error?: string; importedSkills: number } {
  const { manifestSha256, ...unsignedPayload } = manifest;
  const computed = crypto
    .createHash('sha256')
    .update(JSON.stringify(unsignedPayload))
    .digest('hex');

  if (computed !== manifestSha256) {
    appendLedgerEvent(
      {
        eventType: 'CONTINUITY_IMPORT_REJECTED',
        actor: 'larua_evolution',
        summary: 'Rejected tampered continuity manifest (SHA-256 mismatch).'
      },
      targetBaseDir
    );
    return { ok: false, error: 'Manifest integrity check failed (SHA-256 mismatch).', importedSkills: 0 };
  }

  let importedSkills = 0;
  for (const s of manifest.skills) {
    upsertAgentSkill(
      {
        id: s.id,
        name: s.name,
        description: s.description,
        triggers: s.triggers,
        recommendedTools: s.recommendedTools,
        instructions: s.instructions,
        riskTier: s.riskTier,
        enabled: s.enabled
      },
      targetBaseDir
    );
    toggleAgentSkill(s.id, s.enabled, targetBaseDir);
    importedSkills += 1;
  }

  createAgentConfigVersion(
    { label: `Imported manifest (${manifestSha256.slice(0, 8)})`, author: 'continuity_import' },
    targetBaseDir
  );

  appendLedgerEvent(
    {
      eventType: 'CONTINUITY_MANIFEST_IMPORTED',
      actor: 'larua_evolution',
      summary: `Imported verified continuity manifest (${importedSkills} skills, sha256:${manifestSha256.slice(0, 12)}).`
    },
    targetBaseDir
  );

  return { ok: true, importedSkills };
}

export function listEvolutionHistory(customBaseDir?: string): EvolutionStore {
  return readStore(customBaseDir);
}
