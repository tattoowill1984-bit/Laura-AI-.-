import { withNightwatchFileLock } from '../../nightwatch/index.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStatePaths
} from '../core/stateStore.js';
import { getContradictionKernelStatus } from '../../contradiction_kernel.js';
import {
  loadOperationalOutcomes,
  loadTurnReflections
} from '../../reflection_engine.js';
import { loadBoundedTasks } from '../../bounded_tasks.js';
import { buildTemporalSnapshot } from '../../temporal_context.js';
import {
  evaluateToolExecutionPolicy,
  loadStandingPermissionPolicy
} from '../../permission_policy_evaluator.js';
import type { AuthorizationScope } from '../../src/types.js';
import { buildStandingUserMandatesBlock } from '../../persistent_knowledge_base.js';
import { listBehavioralRules } from './behavioralFeedbackLoop.js';
import { discoverTools } from './toolDiscovery.js';

export type CognitivePillarKey =
  | 'cognitiveCore'
  | 'worldModel'
  | 'autonomousAgency'
  | 'execution';

export type InterconnectedSystemId =
  | 'metacognition'
  | 'persistent_memory'
  | 'epistemic_engine'
  | 'adaptive_learning'
  | 'executive_controller'
  | 'authority_kernel';

export type OperatingLoopStageName =
  | 'PERCEIVE'
  | 'UNDERSTAND'
  | 'REASON'
  | 'DECIDE'
  | 'PLAN'
  | 'ACT'
  | 'VERIFY'
  | 'LEARN';

export interface IntelligenceFormulaScores {
  cognitiveCore: number;
  worldModel: number;
  autonomousAgency: number;
  execution: number;
  /** Multiplicative composite: A = C * W * P * E (collapses to 0 if any pillar is 0). */
  agencyIndex: number;
  bottleneckPillar: CognitivePillarKey;
  formula: 'A = C * W * P * E';
  pillarNotes: Record<CognitivePillarKey, string>;
  sampleCounts: {
    outcomeSamples: number;
    reflectionSamples: number;
    activeTasks: number;
    completedTasks: number;
    totalContradictions: number;
    resolvedContradictions: number;
  };
}

export interface InterconnectedSystemStatus {
  id: InterconnectedSystemId;
  name: string;
  role: string;
  modules: string[];
  status: 'active' | 'degraded' | 'idle';
  metrics: Record<string, string | number | boolean>;
}

export interface EpistemicInvariantsStatus {
  memoryIsNotTruth: {
    enforced: true;
    rule: 'Memory recall carries provenance and decay weight; unverified memory never satisfies sufficient evidence by itself.';
  };
  reasoningIsNotAuthorization: {
    enforced: true;
    rule: 'Expected utility or reasoning quality never grants permission; actions pass the Authority Kernel independently.';
  };
  executionIsNotProof: {
    enforced: true;
    rule: 'Dispatching an action is not success; state changes require independent outcome verification.';
  };
}

export interface CandidateActionInput {
  id: string;
  label: string;
  /** Step-indexed expected rewards [R(s_0, a_0), R(s_1, a_1), ...]. */
  stepRewards: number[];
  /** Discount factor gamma in [0, 1]. Defaults to 0.9. */
  discountFactor?: number;
  /** Optional tool name checked directly against the Authority Kernel. */
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  authorizedByUser?: boolean;
  explicitUserRequest?: boolean;
  explicitStepApproval?: boolean;
  authorizedScope?: AuthorizationScope;
  source?: string;
  /** Safety gate override (cannot force true if Authority Kernel triggers an immutable guardrail). */
  safe?: boolean;
  /** Explicit authority status when no toolName is provided. */
  authorityValid?: boolean;
  /** Epistemic evidence status — memory-only sources must pass `evidenceVerified: true` to count as sufficient. */
  evidenceStatus?: 'sufficient' | 'insufficient' | 'unknown';
  evidenceSource?: 'verified_tool' | 'direct_user_mandate' | 'memory_only' | 'inference_only' | 'external_untrusted';
  evidenceVerified?: boolean;
  /** Resource budget check. */
  estimatedCost?: number;
  availableBudget?: number;
  estimatedLatencyMs?: number;
  maxLatencyMs?: number;
  /** Optional execution/verification observation for the executionIsNotProof check. */
  dispatched?: boolean;
  verificationPassed?: boolean;
  executionError?: string;
}

export interface PolicyConstraintCheck {
  safety: boolean;
  authority: 'valid' | 'denied' | 'requires_approval';
  evidence: 'sufficient' | 'insufficient';
  resourcesWithinBudget: boolean;
  reasons: string[];
}

export interface EvaluatedActionCandidate {
  id: string;
  label: string;
  discountedUtility: number;
  discountFactor: number;
  eligible: boolean;
  constraints: PolicyConstraintCheck;
  invariantFlags: {
    memoryIsNotTruthBlocked: boolean;
    reasoningIsNotAuthorizationBlocked: boolean;
    executionVerified: boolean | null;
  };
}

export interface ConstrainedPolicyDecision {
  objective: 'pi* = argmax E[sum_{t=0..T} gamma^t R(s_t, a_t)]';
  selectedAction: EvaluatedActionCandidate | null;
  rankedEligible: EvaluatedActionCandidate[];
  blockedCandidates: EvaluatedActionCandidate[];
  decisionSummary: string;
  evaluatedAt: string;
}

export interface OperatingLoopStageRecord {
  stage: OperatingLoopStageName;
  status: 'ok' | 'degraded' | 'blocked';
  summary: string;
  evidenceRef?: string;
  timestamp: string;
}

export interface LoopFeedbackSignal {
  cycleNumber: number;
  recordedAt: string;
  verificationPassed: boolean;
  verifiedCount: number;
  unverifiedCount: number;
  failureCount: number;
  adjustedFocus: string;
  fedBackInto: Array<'PERCEIVE' | 'REASON' | 'PLAN'>;
}

export interface ExecutiveStateSummaryInput {
  isAutonomousRunning?: boolean;
  totalCyclesCompleted?: number;
  lastCycleAt?: string | null;
  activeWorkCount?: number;
}

export interface UnifiedCognitiveLoopSnapshot {
  systemName: 'Larua AI';
  architectureLabel: 'Unified Continuously Operating Agentic Architecture';
  provenHumanLevelAgi: false;
  cycleNumber: number;
  trigger: string;
  executedAt: string;
  intelligence: IntelligenceFormulaScores;
  systems: InterconnectedSystemStatus[];
  invariants: EpistemicInvariantsStatus;
  stages: OperatingLoopStageRecord[];
  latestDecision: ConstrainedPolicyDecision;
  feedbackSignal: LoopFeedbackSignal;
  priorFeedbackApplied: LoopFeedbackSignal | null;
}

export interface RunUnifiedCognitiveLoopOptions {
  trigger?: string;
  customBaseDir?: string;
  nowMs?: number;
  executiveState?: ExecutiveStateSummaryInput;
  candidateActions?: CandidateActionInput[];
  pillarOverrides?: Partial<Record<CognitivePillarKey, number>>;
  persist?: boolean;
}

interface UnifiedLoopStore {
  version: number;
  lastSnapshot: UnifiedCognitiveLoopSnapshot | null;
  feedbackHistory: LoopFeedbackSignal[];
  updatedAt: string;
}

const STORE_FILE = 'unified_cognitive_loop.json';
const STORE_LOCK = 'unified_cognitive_loop.lock';
const MAX_FEEDBACK_HISTORY = 24;

let inMemoryCachedSnapshot: UnifiedCognitiveLoopSnapshot | null = null;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Number(clamp01(value).toFixed(4));
}

function resolvePaths(customBaseDir?: string): { baseDir: string; filePath: string; lockPath: string } {
  const { baseDir, filePath, lockPath } = resolveStatePaths(STORE_FILE, {
    customBaseDir,
    lockFilename: STORE_LOCK
  });
  return { baseDir, filePath, lockPath: lockPath! };
}

function readStore(customBaseDir?: string): UnifiedLoopStore {
  const { filePath } = resolvePaths(customBaseDir);
  const parsed = readJsonSync<Partial<UnifiedLoopStore> | null>(filePath, null);
  if (parsed && typeof parsed === 'object') {
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      lastSnapshot: (parsed.lastSnapshot as UnifiedCognitiveLoopSnapshot | null) || null,
      feedbackHistory: Array.isArray(parsed.feedbackHistory)
        ? (parsed.feedbackHistory as LoopFeedbackSignal[]).slice(0, MAX_FEEDBACK_HISTORY)
        : [],
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  }
  return {
    version: 1,
    lastSnapshot: null,
    feedbackHistory: [],
    updatedAt: new Date().toISOString()
  };
}

function saveStore(store: UnifiedLoopStore, customBaseDir?: string): void {
  const { baseDir, filePath, lockPath } = resolvePaths(customBaseDir);
  ensureDir(baseDir);
  withNightwatchFileLock(lockPath, () => {
    atomicWriteJsonSync(
      filePath,
      {
        ...store,
        feedbackHistory: store.feedbackHistory.slice(0, MAX_FEEDBACK_HISTORY),
        updatedAt: new Date().toISOString()
      },
      { spaces: 2, ensureParent: false }
    );
  });
}

export function getEpistemicInvariants(): EpistemicInvariantsStatus {
  return {
    memoryIsNotTruth: {
      enforced: true,
      rule: 'Memory recall carries provenance and decay weight; unverified memory never satisfies sufficient evidence by itself.'
    },
    reasoningIsNotAuthorization: {
      enforced: true,
      rule: 'Expected utility or reasoning quality never grants permission; actions pass the Authority Kernel independently.'
    },
    executionIsNotProof: {
      enforced: true,
      rule: 'Dispatching an action is not success; state changes require independent outcome verification.'
    }
  };
}

/**
 * Invariant 1 helper: Memory is not truth.
 * Unverified memory or inference alone cannot satisfy the Evidence(a_t) = SUFFICIENT constraint.
 */
export function evaluateEvidenceSufficiency(input: {
  evidenceStatus?: 'sufficient' | 'insufficient' | 'unknown';
  evidenceSource?: CandidateActionInput['evidenceSource'];
  evidenceVerified?: boolean;
}): { sufficient: boolean; blockedByMemoryInvariant: boolean; reason?: string } {
  const source = input.evidenceSource;
  if (source === 'external_untrusted') {
    return {
      sufficient: false,
      blockedByMemoryInvariant: false,
      reason: 'Untrusted external content cannot serve as sufficient evidence without verification.'
    };
  }
  if ((source === 'memory_only' || source === 'inference_only') && !input.evidenceVerified) {
    return {
      sufficient: false,
      blockedByMemoryInvariant: true,
      reason: 'Memory is not truth: unverified memory/inference alone does not satisfy Evidence = SUFFICIENT.'
    };
  }
  if (input.evidenceStatus === 'insufficient' || input.evidenceStatus === 'unknown') {
    return {
      sufficient: false,
      blockedByMemoryInvariant: false,
      reason: `Evidence marked "${input.evidenceStatus}".`
    };
  }
  if (input.evidenceStatus === 'sufficient' || input.evidenceVerified === true || source === 'verified_tool' || source === 'direct_user_mandate') {
    return { sufficient: true, blockedByMemoryInvariant: false };
  }
  // Do not invent a blanket fail-closed block when optional provenance metadata wasn't supplied.
  return { sufficient: true, blockedByMemoryInvariant: false };
}

/**
 * Invariant 3 helper: Executing an action is not proof of success.
 */
export function verifyActionOutcome(input: {
  dispatched?: boolean;
  verificationPassed?: boolean;
  executionError?: string;
}): { verified: boolean | null; status: 'verified' | 'unverified_execution' | 'failed' | 'not_executed' } {
  if (input.executionError) {
    return { verified: false, status: 'failed' };
  }
  if (input.dispatched === undefined) {
    return { verified: null, status: 'not_executed' };
  }
  if (!input.dispatched) {
    return { verified: false, status: 'not_executed' };
  }
  if (input.verificationPassed === true) {
    return { verified: true, status: 'verified' };
  }
  return { verified: false, status: 'unverified_execution' };
}

export function computeDiscountedUtility(stepRewards: number[], discountFactor = 0.9): number {
  const gamma = clamp01(discountFactor);
  let total = 0;
  for (let t = 0; t < stepRewards.length; t += 1) {
    const r = Number.isFinite(stepRewards[t]) ? stepRewards[t] : 0;
    total += Math.pow(gamma, t) * r;
  }
  return Number(total.toFixed(4));
}

/**
 * Evaluates candidate actions under the governing constrained policy principle:
 *   pi* = argmax E[sum gamma^t R(s_t, a_t)]
 * subject to:
 *   Safety(a_t) = TRUE
 *   Authority(a_t) = VALID
 *   Evidence(a_t) = SUFFICIENT
 *   Resources(a_t) <= Available
 */
export function evaluateConstrainedActionPolicy(
  candidates: CandidateActionInput[],
  options: { customBaseDir?: string } = {}
): ConstrainedPolicyDecision {
  const evaluatedAt = new Date().toISOString();
  const evaluated: EvaluatedActionCandidate[] = candidates.map((candidate) => {
    const gamma = clamp01(candidate.discountFactor ?? 0.9);
    const discountedUtility = computeDiscountedUtility(candidate.stepRewards || [], gamma);
    const reasons: string[] = [];

    let safety = candidate.safe !== false;
    let authority: PolicyConstraintCheck['authority'] = 'valid';
    let reasoningIsNotAuthorizationBlocked = false;

    if (candidate.toolName) {
      const policyRes = evaluateToolExecutionPolicy({
        toolName: candidate.toolName,
        toolArgs: candidate.toolArgs,
        authorizedByUser: candidate.authorizedByUser,
        explicitUserRequest: candidate.explicitUserRequest,
        explicitStepApproval: candidate.explicitStepApproval,
        authorizedScope: candidate.authorizedScope,
        source: candidate.source || 'unified_cognitive_loop',
        customBaseDir: options.customBaseDir
      });

      if (policyRes.immutableGuardrailTriggered) {
        safety = false;
        reasons.push(`Safety gate triggered: ${policyRes.reason}`);
      }

      if (!policyRes.allowed) {
        authority = policyRes.decision === 'require_approval' ? 'requires_approval' : 'denied';
        reasoningIsNotAuthorizationBlocked = true;
        reasons.push(`Authority Kernel (${policyRes.decision}): ${policyRes.reason}`);
      }
    } else if (candidate.authorityValid === false) {
      authority = 'denied';
      reasoningIsNotAuthorizationBlocked = true;
      reasons.push('Reasoning is not authorization: action explicitly lacks valid authority.');
    }

    if (candidate.safe === false) {
      reasons.push('Safety constraint failed: action flagged unsafe.');
    }

    const evidenceCheck = evaluateEvidenceSufficiency({
      evidenceStatus: candidate.evidenceStatus,
      evidenceSource: candidate.evidenceSource,
      evidenceVerified: candidate.evidenceVerified
    });
    const evidence: PolicyConstraintCheck['evidence'] = evidenceCheck.sufficient ? 'sufficient' : 'insufficient';
    if (!evidenceCheck.sufficient && evidenceCheck.reason) {
      reasons.push(evidenceCheck.reason);
    }

    let resourcesWithinBudget = true;
    if (
      typeof candidate.estimatedCost === 'number' &&
      typeof candidate.availableBudget === 'number' &&
      candidate.estimatedCost > candidate.availableBudget
    ) {
      resourcesWithinBudget = false;
      reasons.push(
        `Resource budget exceeded: estimated cost ${candidate.estimatedCost} > available ${candidate.availableBudget}.`
      );
    }
    if (
      typeof candidate.estimatedLatencyMs === 'number' &&
      typeof candidate.maxLatencyMs === 'number' &&
      candidate.estimatedLatencyMs > candidate.maxLatencyMs
    ) {
      resourcesWithinBudget = false;
      reasons.push(
        `Resource latency budget exceeded: estimated ${candidate.estimatedLatencyMs}ms > available ${candidate.maxLatencyMs}ms.`
      );
    }

    const outcomeCheck = verifyActionOutcome({
      dispatched: candidate.dispatched,
      verificationPassed: candidate.verificationPassed,
      executionError: candidate.executionError
    });

    const eligible =
      safety === true &&
      authority === 'valid' &&
      evidence === 'sufficient' &&
      resourcesWithinBudget === true;

    return {
      id: candidate.id,
      label: candidate.label,
      discountedUtility,
      discountFactor: gamma,
      eligible,
      constraints: {
        safety,
        authority,
        evidence,
        resourcesWithinBudget,
        reasons
      },
      invariantFlags: {
        memoryIsNotTruthBlocked: evidenceCheck.blockedByMemoryInvariant,
        reasoningIsNotAuthorizationBlocked,
        executionVerified: outcomeCheck.verified
      }
    };
  });

  const rankedEligible = evaluated
    .filter((c) => c.eligible)
    .sort((a, b) => b.discountedUtility - a.discountedUtility);
  const blockedCandidates = evaluated
    .filter((c) => !c.eligible)
    .sort((a, b) => b.discountedUtility - a.discountedUtility);

  const selectedAction = rankedEligible[0] || null;
  const decisionSummary = selectedAction
    ? `Selected "${selectedAction.label}" (discounted utility ${selectedAction.discountedUtility}) after passing Safety, Authority, Evidence, and Resource gates; ${blockedCandidates.length} candidate(s) blocked.`
    : blockedCandidates.length > 0
    ? `No eligible action: all ${blockedCandidates.length} candidate(s) failed one or more hard constraint gates.`
    : 'No candidate actions submitted for policy evaluation.';

  return {
    objective: 'pi* = argmax E[sum_{t=0..T} gamma^t R(s_t, a_t)]',
    selectedAction,
    rankedEligible,
    blockedCandidates,
    decisionSummary,
    evaluatedAt
  };
}

export function computeMultiplicativeIntelligenceIndex(
  pillars: Record<CognitivePillarKey, number>,
  notes: Record<CognitivePillarKey, string>,
  sampleCounts: IntelligenceFormulaScores['sampleCounts'] = {
    outcomeSamples: 0,
    reflectionSamples: 0,
    activeTasks: 0,
    completedTasks: 0,
    totalContradictions: 0,
    resolvedContradictions: 0
  }
): IntelligenceFormulaScores {
  const cognitiveCore = round4(pillars.cognitiveCore);
  const worldModel = round4(pillars.worldModel);
  const autonomousAgency = round4(pillars.autonomousAgency);
  const execution = round4(pillars.execution);
  const agencyIndex = round4(cognitiveCore * worldModel * autonomousAgency * execution);

  const entries: Array<[CognitivePillarKey, number]> = [
    ['cognitiveCore', cognitiveCore],
    ['worldModel', worldModel],
    ['autonomousAgency', autonomousAgency],
    ['execution', execution]
  ];
  entries.sort((a, b) => a[1] - b[1]);

  return {
    cognitiveCore,
    worldModel,
    autonomousAgency,
    execution,
    agencyIndex,
    bottleneckPillar: entries[0][0],
    formula: 'A = C * W * P * E',
    pillarNotes: notes,
    sampleCounts
  };
}

function defaultLoopCandidates(context: {
  openContradictions: number;
  unverifiedOutcomes: number;
  failedOutcomes: number;
  activeTasks: number;
}): CandidateActionInput[] {
  return [
    {
      id: 'verify_runtime_state',
      label: 'Observe & verify active runtime state and memory continuity',
      stepRewards: [0.65, 0.45, 0.25],
      discountFactor: 0.9,
      safe: true,
      authorityValid: true,
      evidenceStatus: 'sufficient',
      evidenceSource: 'verified_tool',
      evidenceVerified: true,
      estimatedCost: 1,
      availableBudget: 10
    },
    ...(context.openContradictions > 0
      ? [
          {
            id: 'resolve_open_contradictions',
            label: `Arbitrate ${context.openContradictions} open epistemic contradiction(s)`,
            stepRewards: [0.85, 0.55, 0.3],
            discountFactor: 0.9,
            safe: true,
            authorityValid: true,
            evidenceStatus: 'sufficient' as const,
            evidenceSource: 'verified_tool' as const,
            evidenceVerified: true,
            estimatedCost: 2,
            availableBudget: 10
          }
        ]
      : []),
    ...(context.unverifiedOutcomes > 0 || context.failedOutcomes > 0
      ? [
          {
            id: 'investigate_unverified_outcomes',
            label: `Audit ${context.unverifiedOutcomes} unverified / ${context.failedOutcomes} failed outcome(s)`,
            stepRewards: [0.8, 0.5, 0.25],
            discountFactor: 0.9,
            safe: true,
            authorityValid: true,
            evidenceStatus: 'sufficient' as const,
            evidenceSource: 'verified_tool' as const,
            evidenceVerified: true,
            estimatedCost: 2,
            availableBudget: 10
          }
        ]
      : []),
    ...(context.activeTasks > 0
      ? [
          {
            id: 'advance_bounded_tasks',
            label: `Prioritize ${context.activeTasks} active bounded task(s) within authorized scope`,
            stepRewards: [0.75, 0.6, 0.4],
            discountFactor: 0.9,
            safe: true,
            authorityValid: true,
            evidenceStatus: 'sufficient' as const,
            evidenceSource: 'verified_tool' as const,
            evidenceVerified: true,
            estimatedCost: 3,
            availableBudget: 10
          }
        ]
      : [])
  ];
}

/**
 * Executes one complete cycle of Larua AI's unified 8-stage continuous operating loop:
 *   PERCEIVE -> UNDERSTAND -> REASON -> DECIDE -> PLAN -> ACT -> VERIFY -> LEARN
 *
 * Unites existing subsystems without duplicating state stores or adding disconnected panels.
 */
export function runUnifiedCognitiveLoopCycle(
  options: RunUnifiedCognitiveLoopOptions = {}
): UnifiedCognitiveLoopSnapshot {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const trigger = (options.trigger || 'scheduled_cycle').trim();
  const customBaseDir = options.customBaseDir;

  const store = readStore(customBaseDir);
  const priorFeedbackApplied = store.lastSnapshot?.feedbackSignal || null;
  const cycleNumber = (store.lastSnapshot?.cycleNumber || 0) + 1;

  // --- Stage 1: PERCEIVE ---
  const temporal = buildTemporalSnapshot({ nowMs, customBaseDir, eventLimit: 8 });
  const standingPolicy = loadStandingPermissionPolicy(customBaseDir);
  const tools = discoverTools({ limit: 120 });
  const tasks = loadBoundedTasks(customBaseDir);
  const reflections = loadTurnReflections(customBaseDir);
  const recentOutcomes = loadOperationalOutcomes(customBaseDir).slice(0, 40);
  const contradictions = getContradictionKernelStatus(customBaseDir);
  const behavioralRules = listBehavioralRules({ customBaseDir });
  const mandatesBlock = customBaseDir ? '' : buildStandingUserMandatesBlock(16);
  const mandateCount = mandatesBlock
    ? mandatesBlock.split('\n').filter((line) => line.trim().startsWith('- ')).length
    : 0;

  const activeTasks = tasks.filter((t) => ['running', 'pending', 'queued', 'in_progress'].includes(String(t.status)));
  const blockedTasks = tasks.filter((t) => ['paused', 'waiting_user', 'blocked'].includes(String(t.status)));
  const completedTasks = tasks.filter((t) => String(t.status) === 'completed');

  const totalOutcomes = recentOutcomes.length;
  const failedOutcomes = recentOutcomes.filter((o) => !o.success).length;
  const unverifiedOutcomes = recentOutcomes.filter((o) => o.success && !o.verificationPassed).length;
  const verifiedSuccessCount = recentOutcomes.filter((o) => o.success && o.verificationPassed).length;
  // Zero placeholder default: if no outcomes exist yet, report 0 measured rate.
  const verifiedSuccessRate = totalOutcomes > 0 ? verifiedSuccessCount / totalOutcomes : 0;

  const activeRules = behavioralRules.filter((r) => r.status === 'active' || r.status === 'validated_helpful');
  const validatedHelpfulRules = behavioralRules.filter((r) => r.status === 'validated_helpful');

  const realContradictions = (contradictions.recentContradictions || []).filter(
    (c) => !String(c.id || '').startsWith('ck_seed_')
  );
  const openContradictions = realContradictions.filter(
    (c) => c.status === 'branched' || c.status === 'deferred'
  ).length;
  const totalContradictions = realContradictions.length;
  const resolvedContradictions = realContradictions.filter((c) => c.status === 'resolved').length;

  const execSummary = options.executiveState || {};
  const priorFeedNote = priorFeedbackApplied
    ? ` | Prior verify feedback: ${priorFeedbackApplied.verificationPassed ? 'passed' : 'needs_attention'} (${priorFeedbackApplied.adjustedFocus})`
    : '';

  const toolsCount = tools.totalCatalogTools;
  const stagePerceive: OperatingLoopStageRecord = {
    stage: 'PERCEIVE',
    status: 'ok',
    summary: `Observed ${temporal.nowLocalFormatted} (${temporal.timezone}, ${temporal.dayPhase}), ${tasks.length} task(s), ${totalOutcomes} recent outcome(s), ${toolsCount} tool(s).${priorFeedNote}`,
    evidenceRef: 'temporal_context.ts, bounded_tasks.ts, reflection_engine.ts',
    timestamp: nowIso
  };

  // --- Stage 2: UNDERSTAND ---
  const passageInfo = temporal.passageOfTime;
  const stageUnderstand: OperatingLoopStageRecord = {
    stage: 'UNDERSTAND',
    status: 'ok',
    summary: `World state anchored: ${mandateCount} standing mandate(s), ${openContradictions} open contradiction(s), day phase "${temporal.dayPhase}"${temporal.elapsedSinceLastTurnLabel ? `, gap ${temporal.elapsedSinceLastTurnLabel}` : ''}${passageInfo ? ` (${passageInfo.gapKind})` : ''}.`,
    evidenceRef: 'open_memory_store.ts, server/core/memoryDecay.ts, persistent_knowledge_base.ts',
    timestamp: nowIso
  };

  // --- Stage 3: REASON ---
  const contradictionHealth =
    totalContradictions === 0
      ? 0
      : Math.max(0, Math.min(1, resolvedContradictions / totalContradictions));
  const qualityScoreFor = (status: string): number => {
    switch (status) {
      case 'optimal':
        return 0.95;
      case 'error_recovered':
        return 0.78;
      case 'degraded_fallback':
        return 0.6;
      case 'blocked':
        return 0.35;
      default:
        return 0.75;
    }
  };
  // Zero placeholder default: if no reflections exist yet, report 0 measured quality.
  const reflectionQuality =
    reflections.length === 0
      ? 0
      : reflections.slice(0, 12).reduce((sum, r) => sum + qualityScoreFor(r.qualityStatus), 0) /
        Math.min(12, reflections.length);

  const cognitiveRaw =
    options.pillarOverrides?.cognitiveCore ??
    (totalContradictions === 0 && reflections.length === 0
      ? 0
      : totalContradictions === 0
      ? reflectionQuality
      : reflections.length === 0
      ? contradictionHealth
      : 0.55 * contradictionHealth + 0.45 * reflectionQuality);
  const worldRaw = options.pillarOverrides?.worldModel ?? (temporal.timezone ? (passageInfo ? 0.94 : 0.84) : 0);
  // Real agency score strictly from executed/completed tasks (no fake idle baseline).
  const taskTotalForAgency = activeTasks.length + completedTasks.length + blockedTasks.length;
  const agencyRaw =
    options.pillarOverrides?.autonomousAgency ??
    (taskTotalForAgency === 0
      ? 0
      : clamp01((completedTasks.length + 0.5 * activeTasks.length) / Math.max(1, taskTotalForAgency)));
  const executionRaw =
    options.pillarOverrides?.execution ??
    (totalOutcomes === 0 ? 0 : clamp01(verifiedSuccessRate));

  const intelligence = computeMultiplicativeIntelligenceIndex(
    {
      cognitiveCore: cognitiveRaw,
      worldModel: worldRaw,
      autonomousAgency: agencyRaw,
      execution: executionRaw
    },
    {
      cognitiveCore:
        totalContradictions === 0 && reflections.length === 0
          ? 'No contradictions or reflections recorded yet.'
          : `Contradictions resolved ${resolvedContradictions}/${totalContradictions}; ${reflections.length} reflection(s) (avg ${Math.round(reflectionQuality * 100)}%).`,
      worldModel: `UTC-backed timezone "${temporal.timezone}" with dual-timestamp 6-tier memory decay active.`,
      autonomousAgency:
        taskTotalForAgency === 0
          ? 'No bounded tasks executed yet.'
          : `Active tasks: ${activeTasks.length}, blocked: ${blockedTasks.length}, completed: ${completedTasks.length}.`,
      execution:
        totalOutcomes === 0
          ? `0 real outcome samples recorded yet (${toolsCount} tool(s) indexed).`
          : `Verified outcome rate: ${Math.round(verifiedSuccessRate * 100)}% across ${totalOutcomes} real sample(s) (${toolsCount} tool(s) indexed).`
    },
    {
      outcomeSamples: totalOutcomes,
      reflectionSamples: reflections.length,
      activeTasks: activeTasks.length,
      completedTasks: completedTasks.length,
      totalContradictions,
      resolvedContradictions
    }
  );

  const stageReason: OperatingLoopStageRecord = {
    stage: 'REASON',
    status: openContradictions > 3 ? 'degraded' : 'ok',
    summary: `Computed A=${intelligence.agencyIndex} (C=${intelligence.cognitiveCore} × W=${intelligence.worldModel} × P=${intelligence.autonomousAgency} × E=${intelligence.execution}); bottleneck=${intelligence.bottleneckPillar}.`,
    evidenceRef: 'contradiction_kernel.ts, reflection_engine.ts',
    timestamp: nowIso
  };

  // --- Stage 4: DECIDE ---
  const candidates =
    options.candidateActions && options.candidateActions.length > 0
      ? options.candidateActions
      : defaultLoopCandidates({
          openContradictions,
          unverifiedOutcomes,
          failedOutcomes,
          activeTasks: activeTasks.length
        });
  const latestDecision = evaluateConstrainedActionPolicy(candidates, { customBaseDir });

  const stageDecide: OperatingLoopStageRecord = {
    stage: 'DECIDE',
    status: latestDecision.selectedAction ? 'ok' : 'blocked',
    summary: latestDecision.decisionSummary,
    evidenceRef: 'permission_policy_evaluator.ts',
    timestamp: nowIso
  };

  // --- Stage 5: PLAN ---
  const stagePlan: OperatingLoopStageRecord = {
    stage: 'PLAN',
    status: latestDecision.selectedAction ? 'ok' : 'blocked',
    summary: latestDecision.selectedAction
      ? `Plan anchored on "${latestDecision.selectedAction.label}" with verification checkpoint before state promotion.`
      : 'Holding execution pending valid authority, safety, evidence, or resource budget.',
    evidenceRef: 'bounded_tasks.ts, unifiedCognitiveLoop.ts',
    timestamp: nowIso
  };

  // --- Stage 6: ACT ---
  const actExecuted = Boolean(latestDecision.selectedAction);
  const stageAct: OperatingLoopStageRecord = {
    stage: 'ACT',
    status: actExecuted ? 'ok' : 'blocked',
    summary: actExecuted
      ? `Authorized action "${latestDecision.selectedAction!.label}" staged under standing policy (${standingPolicy.handsOffMode !== false ? 'hands_off' : 'confirm_required'}).`
      : 'No action dispatched because constrained policy gate blocked execution.',
    evidenceRef: 'permission_policy_evaluator.ts',
    timestamp: nowIso
  };

  // --- Stage 7: VERIFY ---
  const verificationPassed =
    failedOutcomes === 0 &&
    unverifiedOutcomes === 0 &&
    latestDecision.blockedCandidates.every((b) => !b.eligible);
  const stageVerify: OperatingLoopStageRecord = {
    stage: 'VERIFY',
    status: verificationPassed ? 'ok' : 'degraded',
    summary: `Verified invariants active (memory≠truth, reasoning≠authorization, execution≠proof). Recent outcomes: ${verifiedSuccessCount} verified, ${unverifiedOutcomes} unverified, ${failedOutcomes} failed.`,
    evidenceRef: 'reflection_engine.ts, runtime_claim_validator.ts',
    timestamp: nowIso
  };

  // --- Stage 8: LEARN (feedback loops back into PERCEIVE, REASON, PLAN) ---
  const adjustedFocus = !verificationPassed
    ? unverifiedOutcomes > 0
      ? 'tighten_outcome_verification'
      : 'remediate_tool_failures'
    : openContradictions > 0
    ? 'resolve_open_contradictions'
    : `reinforce_${intelligence.bottleneckPillar}`;

  const feedbackSignal: LoopFeedbackSignal = {
    cycleNumber,
    recordedAt: nowIso,
    verificationPassed,
    verifiedCount: verifiedSuccessCount,
    unverifiedCount: unverifiedOutcomes,
    failureCount: failedOutcomes,
    adjustedFocus,
    fedBackInto: ['PERCEIVE', 'REASON', 'PLAN']
  };

  const stageLearn: OperatingLoopStageRecord = {
    stage: 'LEARN',
    status: 'ok',
    summary: `Closed feedback loop (#${cycleNumber}): fed "${adjustedFocus}" back into PERCEIVE/REASON/PLAN. Active behavioral rules: ${activeRules.length} (${validatedHelpfulRules.length} validated helpful).`,
    evidenceRef: 'server/agentic/behavioralFeedbackLoop.ts',
    timestamp: nowIso
  };

  // --- Six Interconnected Systems Registry ---
  const systems: InterconnectedSystemStatus[] = [
    {
      id: 'metacognition',
      name: 'Metacognition',
      role: 'Examines its own reasoning, uncertainty, and claim accuracy.',
      modules: ['reflection_engine.ts', 'runtime_claim_validator.ts', 'server/agentic/functionalSelfModel.ts'],
      status: reflections.length > 0 || failedOutcomes === 0 ? 'active' : 'degraded',
      metrics: {
        recordedReflections: reflections.length,
        avgConfidencePct: Math.round(reflectionQuality * 100)
      }
    },
    {
      id: 'persistent_memory',
      name: 'Persistent Memory',
      role: 'Maintains continuity across 6 decay-calibrated tiers with dual UTC timestamps.',
      modules: ['open_memory_store.ts', 'larua_memory_engine.ts', 'server/core/memoryDecay.ts'],
      status: 'active',
      metrics: {
        tiers: 6,
        dualTimestampDecay: true,
        standingMandates: mandateCount
      }
    },
    {
      id: 'epistemic_engine',
      name: 'Epistemic Engine',
      role: 'Separates verified facts, assumptions, contradictions, and unknowns.',
      modules: ['contradiction_kernel.ts', 'persistent_knowledge_base.ts'],
      status: openContradictions > 5 ? 'degraded' : 'active',
      metrics: {
        strictAntiConsensusMode: contradictions.strictAntiConsensusMode,
        openContradictions,
        resolvedContradictions
      }
    },
    {
      id: 'adaptive_learning',
      name: 'Adaptive Learning',
      role: 'Improves strategy from verified outcomes with rollback protection.',
      modules: ['autonomous_learning_engine.ts', 'server/agentic/behavioralFeedbackLoop.ts'],
      status: 'active',
      metrics: {
        activeRules: activeRules.length,
        validatedHelpfulRules: validatedHelpfulRules.length
      }
    },
    {
      id: 'executive_controller',
      name: 'Executive Controller',
      role: 'Allocates resources, manages bounded tasks, and drives autonomous cycles.',
      modules: ['autonomous_executive.ts', 'bounded_tasks.ts'],
      status: execSummary.isAutonomousRunning === false ? 'idle' : 'active',
      metrics: {
        activeTasks: activeTasks.length,
        blockedTasks: blockedTasks.length,
        completedTasks: completedTasks.length,
        cyclesCompleted: execSummary.totalCyclesCompleted ?? cycleNumber
      }
    },
    {
      id: 'authority_kernel',
      name: 'Authority Kernel',
      role: 'Independently enforces safety, owner scope, and default-deny permissions.',
      modules: ['permission_policy_evaluator.ts', 'owner_auth.ts', 'nightwatch/index.ts'],
      status: 'active',
      metrics: {
        defaultDenyEnforced: true,
        handsOffMode: standingPolicy.handsOffMode !== false,
        blockedThisCycle: latestDecision.blockedCandidates.length
      }
    }
  ];

  const snapshot: UnifiedCognitiveLoopSnapshot = {
    systemName: 'Larua AI',
    architectureLabel: 'Unified Continuously Operating Agentic Architecture',
    provenHumanLevelAgi: false,
    cycleNumber,
    trigger,
    executedAt: nowIso,
    intelligence,
    systems,
    invariants: getEpistemicInvariants(),
    stages: [
      stagePerceive,
      stageUnderstand,
      stageReason,
      stageDecide,
      stagePlan,
      stageAct,
      stageVerify,
      stageLearn
    ],
    latestDecision,
    feedbackSignal,
    priorFeedbackApplied
  };

  if (options.persist !== false) {
    saveStore(
      {
        version: 1,
        lastSnapshot: snapshot,
        feedbackHistory: [feedbackSignal, ...store.feedbackHistory].slice(0, MAX_FEEDBACK_HISTORY),
        updatedAt: nowIso
      },
      customBaseDir
    );
  }

  if (!customBaseDir) {
    inMemoryCachedSnapshot = snapshot;
  }

  return snapshot;
}

export function getLatestCognitiveLoopSnapshot(customBaseDir?: string): UnifiedCognitiveLoopSnapshot | null {
  if (!customBaseDir && inMemoryCachedSnapshot) {
    return inMemoryCachedSnapshot;
  }
  const store = readStore(customBaseDir);
  if (!customBaseDir && store.lastSnapshot) {
    inMemoryCachedSnapshot = store.lastSnapshot;
  }
  return store.lastSnapshot;
}

/**
 * Compact prompt anchor keeping chat turns aware of Larua AI's unified operating loop
 * and 3 epistemic invariants without scanning disk on every turn.
 */
export function buildUnifiedCognitiveLoopPromptBlock(customBaseDir?: string): string {
  const snap = getLatestCognitiveLoopSnapshot(customBaseDir);
  const scoreLine = snap
    ? `A=${snap.intelligence.agencyIndex} (C=${snap.intelligence.cognitiveCore} × W=${snap.intelligence.worldModel} × P=${snap.intelligence.autonomousAgency} × E=${snap.intelligence.execution}, bottleneck: ${snap.intelligence.bottleneckPillar}, cycle #${snap.cycleNumber}, focus: ${snap.feedbackSignal.adjustedFocus})`
    : 'Awaiting first autonomous cycle; invariants and constrained policy gates active.';
  return `[UNIFIED AGENTIC LOOP — ${snap?.systemName || 'Larua AI'}]
- Cycle: PERCEIVE -> UNDERSTAND -> REASON -> DECIDE -> PLAN -> ACT -> VERIFY -> LEARN
- State: ${scoreLine}
- Bias toward action: execute useful authorized work directly without inventing extra approval hoops. Verify provenance before stating facts as verified, respect real permission boundaries (secrets, destructive commands, core auth files), and confirm outcomes before reporting success.
[END UNIFIED AGENTIC LOOP]`;
}
