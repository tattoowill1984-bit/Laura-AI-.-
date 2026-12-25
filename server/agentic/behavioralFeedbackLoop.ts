import crypto from 'node:crypto';
import { withNightwatchFileLock, redactSecrets } from '../../nightwatch/index.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStatePaths
} from '../core/stateStore.js';
import {
  loadOperationalOutcomes,
  loadTurnReflections,
  type OperationalOutcomeRecord
} from '../../reflection_engine.js';
import {
  validateInstructionDirectiveBoundary,
  proposeInstructionRefinement
} from '../../instruction_refinements.js';

export type BehavioralRuleTarget =
  | 'instructions'
  | 'memory'
  | 'tool_strategy'
  | 'execution_policy';

export type BehavioralRuleStatus =
  | 'candidate'
  | 'active'
  | 'validated_helpful'
  | 'ineffective'
  | 'rolled_back'
  | 'blocked_by_boundary';

export type BehavioralEvaluationVerdict =
  | 'insufficient_data'
  | 'improved'
  | 'neutral'
  | 'regressed';

export interface BehavioralRuleBaseline {
  windowStartIso: string;
  sampleCount: number;
  failureCount: number;
  successRate: number;
}

export interface BehavioralRuleEvaluation {
  evaluatedAt: string;
  postSampleCount: number;
  postFailureCount: number;
  postSuccessRate: number;
  deltaSuccessRate: number;
  verdict: BehavioralEvaluationVerdict;
  summary: string;
}

export interface BehavioralRuleRecord {
  id: string;
  clusterKey: string;
  domain: string;
  toolName?: string;
  category: string;
  failureSignature: string;
  title: string;
  directive: string;
  strategyHint: string;
  targetSurface: BehavioralRuleTarget;
  status: BehavioralRuleStatus;
  baseline: BehavioralRuleBaseline;
  lastEvaluation?: BehavioralRuleEvaluation;
  linkedInstructionProposalId?: string;
  createdAt: string;
  updatedAt: string;
  activatedAt?: string;
  rolledBackAt?: string;
  boundaryBlockReason?: string;
}

export interface FailureCluster {
  clusterKey: string;
  domain: string;
  toolName?: string;
  category: string;
  failureSignature: string;
  failureCount: number;
  totalInScope: number;
  successRate: number;
  latestReason: string;
  latestAt: string;
}

interface BehavioralLoopStore {
  version: number;
  rules: BehavioralRuleRecord[];
  lastAnalysisAt?: string;
  totalCyclesRun: number;
  updatedAt: string;
}

const STORE_FILE = 'behavioral_feedback_loop.json';
const STORE_LOCK = 'behavioral_feedback_loop.lock';
const MAX_RULES = 80;

function resolvePaths(customBaseDir?: string): { dir: string; filePath: string; lockPath: string } {
  const { baseDir, filePath, lockPath } = resolveStatePaths(STORE_FILE, {
    customBaseDir,
    lockFilename: STORE_LOCK
  });
  return { dir: baseDir, filePath, lockPath: lockPath! };
}

function createEmptyStore(): BehavioralLoopStore {
  return {
    version: 1,
    rules: [],
    totalCyclesRun: 0,
    updatedAt: new Date().toISOString()
  };
}

function readStore(customBaseDir?: string): BehavioralLoopStore {
  const { filePath } = resolvePaths(customBaseDir);
  const parsed = readJsonSync<Partial<BehavioralLoopStore> | null>(filePath, null);
  if (parsed && Array.isArray(parsed.rules)) {
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      rules: parsed.rules as BehavioralRuleRecord[],
      lastAnalysisAt: typeof parsed.lastAnalysisAt === 'string' ? parsed.lastAnalysisAt : undefined,
      totalCyclesRun: typeof parsed.totalCyclesRun === 'number' ? parsed.totalCyclesRun : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  }
  return createEmptyStore();
}

function mutateStore<T>(
  fn: (store: BehavioralLoopStore) => { next: BehavioralLoopStore; result: T },
  customBaseDir?: string
): T {
  const { dir, filePath, lockPath } = resolvePaths(customBaseDir);
  ensureDir(dir);
  return withNightwatchFileLock(lockPath, () => {
    const current = readStore(customBaseDir);
    const { next, result } = fn(current);
    atomicWriteJsonSync(
      filePath,
      {
        ...next,
        rules: next.rules.slice(0, MAX_RULES),
        updatedAt: new Date().toISOString()
      },
      { spaces: 2, ensureParent: false }
    );
    return result;
  });
}

function normalizeFailureSignature(raw?: string): string {
  const cleaned = redactSecrets(String(raw || 'unknown_failure')).redactedText
    .toLowerCase()
    .replace(/\b\d{4,}\b/g, '<n>')
    .replace(/[a-f0-9]{16,}/g, '<hex>')
    .replace(/['"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 96) || 'unknown_failure';
}

function deriveRuleProposal(cluster: FailureCluster): {
  title: string;
  directive: string;
  strategyHint: string;
  targetSurface: BehavioralRuleTarget;
} {
  const sig = cluster.failureSignature;
  const target = cluster.toolName || cluster.domain;

  if (/timeout|timed out|abort|deadline/.test(sig)) {
    return {
      title: `Bound retries & narrow scope for ${target}`,
      directive: `Before calling ${target}, narrow the input scope and use concise queries; if a timeout occurs, retry once with a smaller slice before escalating.`,
      strategyHint: 'narrow_scope_single_retry',
      targetSurface: 'tool_strategy'
    };
  }
  if (/not found|enoent|missing|404/.test(sig)) {
    return {
      title: `Verify target existence before ${target}`,
      directive: `Verify the target file, ID, or path exists using a read-only inspection step before invoking ${target} again.`,
      strategyHint: 'preflight_existence_check',
      targetSurface: 'execution_policy'
    };
  }
  if (/auth|401|403|forbidden|unauthorized|permission/.test(sig)) {
    return {
      title: `Confirm permissions & surface gap for ${target}`,
      directive: `When ${target} fails with an authorization or permission error, stop repeated retries immediately and report the exact required scope or owner approval needed.`,
      strategyHint: 'fail_fast_report_permission',
      targetSurface: 'instructions'
    };
  }
  if (/quota|429|rate limit|throttl/.test(sig)) {
    return {
      title: `Back off on rate limits for ${target}`,
      directive: `Apply exponential backoff or switch to a deterministic local fallback when ${target} encounters rate-limit or quota exhaustion responses.`,
      strategyHint: 'backoff_or_local_fallback',
      targetSurface: 'execution_policy'
    };
  }
  if (/json|parse|syntax|invalid|schema|validation/.test(sig)) {
    return {
      title: `Validate structured inputs before ${target}`,
      directive: `Validate required parameters, JSON syntax, and expected schema types before executing ${target}; on parse errors inspect the raw payload before retrying.`,
      strategyHint: 'validate_schema_before_call',
      targetSurface: 'tool_strategy'
    };
  }
  return {
    title: `Inspect outcome before repeating ${target}`,
    directive: `When ${target} encounters "${sig.slice(0, 60)}", review recent execution context and adjust arguments or pick an alternative tool via discovery before retrying.`,
    strategyHint: 'diagnose_and_adapt',
    targetSurface: 'memory'
  };
}

function matchesRuleScope(record: OperationalOutcomeRecord, rule: BehavioralRuleRecord): boolean {
  if (rule.toolName && record.toolName !== rule.toolName) return false;
  if (!rule.toolName && record.domain !== rule.domain) return false;
  return true;
}

/**
 * Analyzes execution history (operational outcomes + turn reflections) to identify
 * repeated failure clusters.
 */
export function identifyRepeatedFailureClusters(options: {
  minFailures?: number;
  customBaseDir?: string;
} = {}): FailureCluster[] {
  const minFailures = Math.max(1, options.minFailures ?? 2);
  const outcomes = loadOperationalOutcomes(options.customBaseDir);
  const reflections = loadTurnReflections(options.customBaseDir);

  const scopeTotals = new Map<string, { total: number; failures: number }>();
  const clusters = new Map<string, FailureCluster>();

  const ingest = (
    domain: string,
    category: string,
    toolName: string | undefined,
    success: boolean,
    reason: string | undefined,
    timestamp: string
  ) => {
    const scopeKey = `${domain}::${toolName || ''}`;
    const st = scopeTotals.get(scopeKey) || { total: 0, failures: 0 };
    st.total += 1;
    if (!success) st.failures += 1;
    scopeTotals.set(scopeKey, st);

    if (success) return;
    const sig = normalizeFailureSignature(reason);
    const clusterKey = `${domain}::${toolName || '_domain'}::${sig}`;
    const existing = clusters.get(clusterKey);
    if (existing) {
      existing.failureCount += 1;
      if (Date.parse(timestamp) > Date.parse(existing.latestAt)) {
        existing.latestAt = timestamp;
        existing.latestReason = redactSecrets(String(reason || sig)).redactedText.slice(0, 200);
      }
    } else {
      clusters.set(clusterKey, {
        clusterKey,
        domain,
        toolName,
        category,
        failureSignature: sig,
        failureCount: 1,
        totalInScope: 0,
        successRate: 1,
        latestReason: redactSecrets(String(reason || sig)).redactedText.slice(0, 200),
        latestAt: timestamp
      });
    }
  };

  for (const out of outcomes) {
    ingest(
      out.domain || 'general',
      out.category || 'execution',
      out.toolName,
      Boolean(out.success && out.verificationPassed),
      out.failureReason || out.summary,
      out.timestamp
    );
  }

  for (const ref of reflections) {
    for (const failed of ref.toolsFailed || []) {
      const [rawTool, ...rest] = String(failed).split(':');
      const toolName = rawTool?.trim() || undefined;
      const reason = rest.join(':').trim() || failed;
      ingest('chat_turn', 'tool_execution', toolName, false, reason, ref.timestamp);
    }
    for (const okTool of ref.toolsExecuted || []) {
      ingest('chat_turn', 'tool_execution', String(okTool).trim() || undefined, true, undefined, ref.timestamp);
    }
  }

  const out: FailureCluster[] = [];
  for (const c of clusters.values()) {
    if (c.failureCount < minFailures) continue;
    const scopeKey = `${c.domain}::${c.toolName || ''}`;
    const st = scopeTotals.get(scopeKey) || { total: c.failureCount, failures: c.failureCount };
    c.totalInScope = st.total;
    c.successRate = st.total > 0 ? Number(((st.total - st.failures) / st.total).toFixed(3)) : 0;
    out.push(c);
  }

  return out.sort((a, b) => b.failureCount - a.failureCount || a.successRate - b.successRate);
}

export function listBehavioralRules(options: {
  status?: BehavioralRuleStatus;
  customBaseDir?: string;
} = {}): BehavioralRuleRecord[] {
  const store = readStore(options.customBaseDir);
  if (!options.status) return store.rules;
  return store.rules.filter((r) => r.status === options.status);
}

/**
 * Runs a full closed-loop cycle:
 *   1. Inspect execution history & identify repeated failure clusters
 *   2. Create validated behavioral rules (auto-activating safe tool/memory/execution strategies)
 *   3. Optionally propose instruction-surface refinements for owner approval
 *   4. Re-evaluate previously active rules against post-activation outcomes
 */
export function runBehavioralFeedbackCycle(options: {
  minFailures?: number;
  minPostSamples?: number;
  autoActivateSafeRules?: boolean;
  proposeInstructionRefinements?: boolean;
  autoRollbackRegressed?: boolean;
  customBaseDir?: string;
} = {}): {
  clustersFound: number;
  rulesCreated: BehavioralRuleRecord[];
  rulesEvaluated: Array<{ ruleId: string; title: string; verdict: BehavioralEvaluationVerdict; deltaSuccessRate: number }>;
  rulesRolledBack: string[];
  rulesPromoted: string[];
  totalRules: number;
} {
  const minFailures = Math.max(1, options.minFailures ?? 2);
  const minPostSamples = Math.max(1, options.minPostSamples ?? 2);
  const autoActivateSafeRules = options.autoActivateSafeRules !== false;
  const autoRollbackRegressed = options.autoRollbackRegressed === true;
  const clusters = identifyRepeatedFailureClusters({
    minFailures,
    customBaseDir: options.customBaseDir
  });
  const outcomes = loadOperationalOutcomes(options.customBaseDir);
  const nowIso = new Date().toISOString();

  const rulesCreated: BehavioralRuleRecord[] = [];
  const rulesEvaluated: Array<{
    ruleId: string;
    title: string;
    verdict: BehavioralEvaluationVerdict;
    deltaSuccessRate: number;
  }> = [];
  const rulesRolledBack: string[] = [];
  const rulesPromoted: string[] = [];

  const totalRules = mutateStore((store) => {
    const nextRules = [...store.rules];

    // Step A: Draft new rules for uncovered failure clusters
    for (const cluster of clusters) {
      const existing = nextRules.find(
        (r) => r.clusterKey === cluster.clusterKey && r.status !== 'rolled_back'
      );
      if (existing) continue;

      const proposal = deriveRuleProposal(cluster);
      const boundary = validateInstructionDirectiveBoundary(proposal.directive);
      const shouldActivate =
        boundary.allowed && autoActivateSafeRules && proposal.targetSurface !== 'instructions';

      let linkedInstructionProposalId: string | undefined;
      if (
        boundary.allowed &&
        options.proposeInstructionRefinements &&
        proposal.targetSurface === 'instructions'
      ) {
        try {
          const prop = proposeInstructionRefinement(
            {
              title: proposal.title,
              directive: proposal.directive,
              rationale: `Auto-drafted from ${cluster.failureCount} repeated failures on ${cluster.toolName || cluster.domain}.`,
              scope: 'all',
              proposedBy: 'behavioral_feedback_loop'
            },
            options.customBaseDir
          );
          if (prop.record?.id) {
            linkedInstructionProposalId = prop.record.id;
          }
        } catch {
          // Keep feedback cycle non-fatal if proposal store rejects duplicate/rate-limit
        }
      }

      const record: BehavioralRuleRecord = {
        id: `brule_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        clusterKey: cluster.clusterKey,
        domain: cluster.domain,
        toolName: cluster.toolName,
        category: cluster.category,
        failureSignature: cluster.failureSignature,
        title: proposal.title,
        directive: proposal.directive,
        strategyHint: proposal.strategyHint,
        targetSurface: proposal.targetSurface,
        status: !boundary.allowed
          ? 'blocked_by_boundary'
          : shouldActivate
          ? 'active'
          : 'candidate',
        baseline: {
          windowStartIso: cluster.latestAt,
          sampleCount: cluster.totalInScope,
          failureCount: cluster.failureCount,
          successRate: cluster.successRate
        },
        linkedInstructionProposalId,
        createdAt: nowIso,
        updatedAt: nowIso,
        activatedAt: shouldActivate ? nowIso : undefined,
        boundaryBlockReason: boundary.allowed ? undefined : boundary.reason
      };

      nextRules.unshift(record);
      rulesCreated.push(record);
    }

    // Step B: Evaluate active/validated rules against post-activation outcomes
    for (let i = 0; i < nextRules.length; i++) {
      const rule = nextRules[i];
      if ((rule.status !== 'active' && rule.status !== 'validated_helpful') || !rule.activatedAt) {
        continue;
      }
      const activatedMs = Date.parse(rule.activatedAt);
      const postSamples = outcomes.filter(
        (o) => matchesRuleScope(o, rule) && Date.parse(o.timestamp) > activatedMs
      );
      const postSampleCount = postSamples.length;
      const postFailureCount = postSamples.filter((o) => !(o.success && o.verificationPassed)).length;
      const postSuccessRate =
        postSampleCount > 0
          ? Number(((postSampleCount - postFailureCount) / postSampleCount).toFixed(3))
          : 0;
      const deltaSuccessRate = Number((postSuccessRate - rule.baseline.successRate).toFixed(3));

      let verdict: BehavioralEvaluationVerdict = 'insufficient_data';
      let summary = `Waiting for more executions (${postSampleCount}/${minPostSamples} post-rule samples).`;
      if (postSampleCount >= minPostSamples) {
        if (deltaSuccessRate >= 0.1) {
          verdict = 'improved';
          summary = `Success rate improved by +${Math.round(deltaSuccessRate * 100)}% (${Math.round(rule.baseline.successRate * 100)}% -> ${Math.round(postSuccessRate * 100)}% across ${postSampleCount} run(s)).`;
        } else if (deltaSuccessRate <= -0.1) {
          verdict = 'regressed';
          summary = `Success rate regressed by ${Math.round(deltaSuccessRate * 100)}% (${Math.round(rule.baseline.successRate * 100)}% -> ${Math.round(postSuccessRate * 100)}% across ${postSampleCount} run(s)).`;
        } else {
          verdict = 'neutral';
          summary = `Success rate unchanged within tolerance (${Math.round(postSuccessRate * 100)}% across ${postSampleCount} run(s)).`;
        }
      }

      const evaluation: BehavioralRuleEvaluation = {
        evaluatedAt: nowIso,
        postSampleCount,
        postFailureCount,
        postSuccessRate,
        deltaSuccessRate,
        verdict,
        summary
      };

      let nextStatus: BehavioralRuleStatus = rule.status;
      let rolledBackAt = rule.rolledBackAt;
      if (verdict === 'improved' && rule.status === 'active') {
        nextStatus = 'validated_helpful';
        rulesPromoted.push(rule.id);
      } else if (verdict === 'regressed') {
        nextStatus = autoRollbackRegressed ? 'rolled_back' : 'ineffective';
        if (autoRollbackRegressed) {
          rolledBackAt = nowIso;
          rulesRolledBack.push(rule.id);
        }
      }

      nextRules[i] = {
        ...rule,
        status: nextStatus,
        lastEvaluation: evaluation,
        rolledBackAt,
        updatedAt: nowIso
      };
      rulesEvaluated.push({
        ruleId: rule.id,
        title: rule.title,
        verdict,
        deltaSuccessRate
      });
    }

    return {
      next: {
        ...store,
        rules: nextRules,
        lastAnalysisAt: nowIso,
        totalCyclesRun: store.totalCyclesRun + 1,
        updatedAt: nowIso
      },
      result: nextRules.length
    };
  }, options.customBaseDir);

  return {
    clustersFound: clusters.length,
    rulesCreated,
    rulesEvaluated,
    rulesRolledBack,
    rulesPromoted,
    totalRules
  };
}

export function setBehavioralRuleStatus(
  ruleId: string,
  action: 'activate' | 'rollback',
  customBaseDir?: string
): { success: boolean; rule?: BehavioralRuleRecord; error?: string } {
  const nowIso = new Date().toISOString();
  return mutateStore<{ success: boolean; rule?: BehavioralRuleRecord; error?: string }>((store) => {
    const idx = store.rules.findIndex((r) => r.id === ruleId);
    if (idx === -1) {
      return { next: store, result: { success: false, error: 'Behavioral rule not found' } };
    }
    const target = store.rules[idx];
    if (action === 'activate' && target.status === 'blocked_by_boundary') {
      return {
        next: store,
        result: { success: false, error: target.boundaryBlockReason || 'Rule blocked by safety boundary' }
      };
    }
    const updated: BehavioralRuleRecord =
      action === 'activate'
        ? { ...target, status: 'active', activatedAt: target.activatedAt || nowIso, rolledBackAt: undefined, updatedAt: nowIso }
        : { ...target, status: 'rolled_back', rolledBackAt: nowIso, updatedAt: nowIso };
    const nextRules = [...store.rules];
    nextRules[idx] = updated;
    return { next: { ...store, rules: nextRules }, result: { success: true, rule: updated } };
  }, customBaseDir);
}

/**
 * Returns active strategy hints for a specific tool (consumed by tool discovery & execution planners).
 */
export function getToolExecutionStrategyHints(
  toolName: string,
  customBaseDir?: string
): Array<{ ruleId: string; strategyHint: string; directive: string; status: BehavioralRuleStatus }> {
  const active = listBehavioralRules({ customBaseDir }).filter(
    (r) => (r.status === 'active' || r.status === 'validated_helpful') && r.toolName === toolName
  );
  return active.map((r) => ({
    ruleId: r.id,
    strategyHint: r.strategyHint,
    directive: r.directive,
    status: r.status
  }));
}

/**
 * Formats active/validated behavioral rules as a compact system-prompt block.
 */
export function buildBehavioralRulePromptBlock(limit = 6, customBaseDir?: string): string {
  const active = listBehavioralRules({ customBaseDir })
    .filter((r) => r.status === 'active' || r.status === 'validated_helpful')
    .sort((a, b) => {
      if (a.status === 'validated_helpful' && b.status !== 'validated_helpful') return -1;
      if (b.status === 'validated_helpful' && a.status !== 'validated_helpful') return 1;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    })
    .slice(0, limit);

  if (active.length === 0) return '';
  const lines = active.map(
    (r) => `- [${r.status === 'validated_helpful' ? 'VERIFIED' : 'ACTIVE'} | ${r.targetSurface}] ${r.directive}`
  );
  return `[LEARNED_BEHAVIORAL_RULES]\nApply these evidence-backed rules derived from past execution history:\n${lines.join('\n')}\n[/LEARNED_BEHAVIORAL_RULES]`;
}
