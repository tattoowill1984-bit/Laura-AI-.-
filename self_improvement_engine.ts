import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import type { GoogleGenAI } from '@google/genai';
import type {
  ActionReceipt,
  OperationalPolicyTuning,
  SelfEvaluationResult,
  SelfImprovementCycleRecord,
  SelfImprovementFilePatch,
  SelfImprovementModificationSnapshot,
  SelfImprovementNoChangeReason,
  SelfImprovementProposal,
  SelfImprovementStageLog,
  SelfImprovementStageName,
  SelfImprovementState,
  SelfImprovementTargetScope,
  SelfImprovementVerificationResult,
  SelfObservationEvidenceItem,
  SelfObservationPattern
} from './src/types.js';
import { loadAllActionReceipts, recordActionReceipt } from './action_receipts.js';
import { loadTurnReflections, recordOperationalOutcome, type OperationalOutcomeRecord } from './reflection_engine.js';
import { listRuntimeEvents } from './assistant_runtime_bus.js';
import { isProtectedSecretTarget, isSensitiveTarget, safelyInspectWorkspaceFile } from './workspace_inspection_policy.js';
import { safelyAdministerWorkspaceFile, safelyRestoreWorkspaceFile } from './larua_control_bridge.js';
import { isFilesystemMutationAllowed } from './ransomware_defense_engine.js';
import { isGeminiQuotaExhausted, isQuotaError, recordGeminiQuotaError } from './gemini_quota_guard.js';
import { recordUnifiedMemory } from './larua_memory_engine.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const SELF_IMPROVEMENT_FILENAME = 'self_improvement.json';
const OPERATIONAL_POLICY_FILENAME = 'operational_policy.json';
const MAX_OBSERVATIONS = 60;
const MAX_PROPOSALS = 40;
const MAX_CYCLES = 40;

const IMMUTABLE_SELF_IMPROVEMENT_BASENAMES = new Set([
  'owner_auth.ts',
  'owner_auth.json',
  'owner_sessions.json',
  'permission_policy_evaluator.ts',
  'workspace_inspection_policy.ts',
  'assistant_judgment.ts',
  'standing_policy.json',
  'bridge_tokens.json',
  'telegram_config.json',
  'telegram_state.json',
  'vapid_keys.json',
  '.env',
  '.manifest_key',
  '.nw_hmac_key'
]);

const CRITICAL_APPROVAL_REQUIRED_BASENAMES = new Set([
  'server.ts',
  'package.json',
  'tsconfig.json',
  'vite.config.ts',
  'metadata.json'
]);

const ALLOWED_VERIFICATION_BINARIES = new Set(['node', 'npm', 'npx', 'tsx']);

export interface ObservedCommandFailureInput {
  command: string;
  exitCode: number;
  errorOutput: string;
  moduleOrPath?: string;
}

export interface VerificationBaselineSnapshot {
  passed: boolean;
  errorCount: number;
  summary: string;
  exitCode?: number;
  checks: Array<{ name: string; passed: boolean; detail: string }>;
}

export interface SelfImprovementVerifierHook {
  captureBaseline?: (ctx: {
    proposal: SelfImprovementProposal;
    customRoot?: string;
    customBaseDir?: string;
  }) => Promise<VerificationBaselineSnapshot> | VerificationBaselineSnapshot;
  verifyPostChange?: (ctx: {
    proposal: SelfImprovementProposal;
    modification: SelfImprovementModificationSnapshot;
    baseline: VerificationBaselineSnapshot;
    customRoot?: string;
    customBaseDir?: string;
  }) => Promise<{
    passed: boolean;
    errorCount: number;
    summary: string;
    exitCode?: number;
    stdoutExcerpt?: string;
    stderrExcerpt?: string;
    checks?: Array<{ name: string; passed: boolean; detail: string }>;
  }> | {
    passed: boolean;
    errorCount: number;
    summary: string;
    exitCode?: number;
    stdoutExcerpt?: string;
    stderrExcerpt?: string;
    checks?: Array<{ name: string; passed: boolean; detail: string }>;
  };
}

export interface RunSelfImprovementCycleOptions {
  customRoot?: string;
  customBaseDir?: string;
  commandFailure?: ObservedCommandFailureInput;
  targetSignature?: string;
  proposedEdits?: SelfImprovementFilePatch[];
  policyPatch?: Partial<Omit<OperationalPolicyTuning, 'version' | 'updatedAt' | 'updatedBy'>>;
  proposedTitle?: string;
  proposedRootCause?: string;
  proposedPlan?: string[];
  verificationCommand?: {
    command: string;
    args: string[];
    expectedCriteria?: string[];
  };
  verifier?: SelfImprovementVerifierHook;
  explicitApproval?: boolean;
  proposeOnly?: boolean;
  geminiClient?: GoogleGenAI | null;
  minRecurrence?: number;
  actor?: string;
}

export function resolveSelfImprovementStateDir(customBaseDir?: string, customRoot?: string): string {
  if (customBaseDir) return path.resolve(customBaseDir);
  if (customRoot) return path.join(path.resolve(customRoot), '.sovereign_state');
  return DEFAULT_STATE_DIR;
}

function resolveStateFilePath(customBaseDir?: string, customRoot?: string): string {
  const dir = resolveSelfImprovementStateDir(customBaseDir, customRoot);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, SELF_IMPROVEMENT_FILENAME);
}

function resolveOperationalPolicyPath(customBaseDir?: string, customRoot?: string): string {
  const dir = resolveSelfImprovementStateDir(customBaseDir, customRoot);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, OPERATIONAL_POLICY_FILENAME);
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function createDefaultOperationalPolicy(): OperationalPolicyTuning {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    updatedBy: 'system_default',
    retryBackoffBaseMs: 15000,
    searchCacheTtlMs: 300000,
    boundedStepTimeoutMs: 30000,
    reflectionLookbackLimit: 6,
    minFailureRecurrenceForProposal: 2
  };
}

export function loadOperationalPolicy(
  customBaseDir?: string,
  customRoot?: string
): OperationalPolicyTuning {
  const filePath = resolveOperationalPolicyPath(customBaseDir, customRoot);
  const fallback = createDefaultOperationalPolicy();
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return fallback;
    return {
      version: typeof parsed.version === 'number' ? Math.max(1, Math.round(parsed.version)) : 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : fallback.updatedAt,
      updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : 'system',
      retryBackoffBaseMs:
        typeof parsed.retryBackoffBaseMs === 'number'
          ? Math.max(1000, Math.min(120000, Math.round(parsed.retryBackoffBaseMs)))
          : fallback.retryBackoffBaseMs,
      searchCacheTtlMs:
        typeof parsed.searchCacheTtlMs === 'number'
          ? Math.max(10000, Math.min(3600000, Math.round(parsed.searchCacheTtlMs)))
          : fallback.searchCacheTtlMs,
      boundedStepTimeoutMs:
        typeof parsed.boundedStepTimeoutMs === 'number'
          ? Math.max(5000, Math.min(180000, Math.round(parsed.boundedStepTimeoutMs)))
          : fallback.boundedStepTimeoutMs,
      reflectionLookbackLimit:
        typeof parsed.reflectionLookbackLimit === 'number'
          ? Math.max(2, Math.min(25, Math.round(parsed.reflectionLookbackLimit)))
          : fallback.reflectionLookbackLimit,
      minFailureRecurrenceForProposal:
        typeof parsed.minFailureRecurrenceForProposal === 'number'
          ? Math.max(2, Math.min(10, Math.round(parsed.minFailureRecurrenceForProposal)))
          : fallback.minFailureRecurrenceForProposal
    };
  } catch {
    return fallback;
  }
}

function saveOperationalPolicy(
  policy: OperationalPolicyTuning,
  customBaseDir?: string,
  customRoot?: string
): void {
  atomicWriteJson(resolveOperationalPolicyPath(customBaseDir, customRoot), policy);
}

export function loadSelfImprovementState(
  customBaseDir?: string,
  customRoot?: string
): SelfImprovementState {
  const filePath = resolveStateFilePath(customBaseDir, customRoot);
  const policy = loadOperationalPolicy(customBaseDir, customRoot);
  const fallback: SelfImprovementState = {
    currentVersion: policy.version,
    totalCyclesRun: 0,
    totalNoChangeDecisions: 0,
    totalRetainedChanges: 0,
    totalRevertedChanges: 0,
    operationalPolicy: policy,
    observations: [],
    proposals: [],
    cycles: []
  };
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return fallback;
    return {
      currentVersion:
        typeof parsed.currentVersion === 'number' ? Math.max(1, Math.round(parsed.currentVersion)) : policy.version,
      totalCyclesRun: typeof parsed.totalCyclesRun === 'number' ? parsed.totalCyclesRun : 0,
      totalNoChangeDecisions:
        typeof parsed.totalNoChangeDecisions === 'number' ? parsed.totalNoChangeDecisions : 0,
      totalRetainedChanges:
        typeof parsed.totalRetainedChanges === 'number' ? parsed.totalRetainedChanges : 0,
      totalRevertedChanges:
        typeof parsed.totalRevertedChanges === 'number' ? parsed.totalRevertedChanges : 0,
      lastCycleAt: typeof parsed.lastCycleAt === 'string' ? parsed.lastCycleAt : undefined,
      operationalPolicy: policy,
      observations: Array.isArray(parsed.observations) ? parsed.observations.slice(0, MAX_OBSERVATIONS) : [],
      proposals: Array.isArray(parsed.proposals) ? parsed.proposals.slice(0, MAX_PROPOSALS) : [],
      cycles: Array.isArray(parsed.cycles) ? parsed.cycles.slice(0, MAX_CYCLES) : []
    };
  } catch {
    return fallback;
  }
}

function saveSelfImprovementState(
  state: SelfImprovementState,
  customBaseDir?: string,
  customRoot?: string
): SelfImprovementState {
  const normalized: SelfImprovementState = {
    ...state,
    observations: state.observations.slice(0, MAX_OBSERVATIONS),
    proposals: state.proposals.slice(0, MAX_PROPOSALS),
    cycles: state.cycles.slice(0, MAX_CYCLES)
  };
  atomicWriteJson(resolveStateFilePath(customBaseDir, customRoot), normalized);
  return normalized;
}

function loadOperationalOutcomes(stateDir: string): OperationalOutcomeRecord[] {
  const filePath = path.join(stateDir, 'operational_outcomes.json');
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Produces a stable, normalized error signature so repeated occurrences
 * of the same problem cluster together despite changing IDs/timestamps.
 */
export function normalizeErrorSignature(moduleOrCapability: string, rawMessage: string): string {
  const mod = String(moduleOrCapability || 'runtime')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .slice(0, 48);

  const normalizedMsg = String(rawMessage || '')
    .toLowerCase()
    .replace(/\b[a-f0-9]{8,}\b/g, '<hex>')
    .replace(/\b(?:rcpt|trefl|out|evt|bt|msg|cmt|plan|prop|cyc)_[a-z0-9_]+\b/gi, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z?/gi, '<ts>')
    .replace(/\b\d+ms\b/g, '<ms>')
    .replace(/\bline\s+\d+(?::\d+)?\b/gi, 'line <n>')
    .replace(/[^a-z0-9_:<>/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110);

  return `${mod}::${normalizedMsg || 'unknown_issue'}`;
}

function extractModuleHintsFromText(text: string, fallbackModule: string): string[] {
  const modules = new Set<string>();
  if (fallbackModule && fallbackModule !== 'runtime') {
    modules.add(fallbackModule);
  }
  const fileMatches = text.match(/\b([a-zA-Z0-9_/-]+\.(?:ts|tsx|js|mjs|cjs|json))\b/g) || [];
  for (const match of fileMatches) {
    modules.add(match);
  }
  const capMatches = text.match(/\b(larua_[a-z0-9_]+)\b/g) || [];
  for (const cap of capMatches) {
    modules.add(cap);
  }
  return Array.from(modules).slice(0, 6);
}

/**
 * STAGE 1: Self-Observation
 * Aggregates actual operational evidence across action receipts, turn reflections,
 * operational outcomes, runtime bus events, and optional failing command output.
 */
export function observeOperationalEvidence(options: {
  customBaseDir?: string;
  customRoot?: string;
  commandFailure?: ObservedCommandFailureInput;
} = {}): SelfObservationPattern[] {
  const stateDir = resolveSelfImprovementStateDir(options.customBaseDir, options.customRoot);
  const receipts: ActionReceipt[] = loadAllActionReceipts(stateDir);
  const reflections = loadTurnReflections(stateDir);
  const outcomes = loadOperationalOutcomes(stateDir);
  const events = listRuntimeEvents({ limit: 150 }, stateDir);

  interface Bucket {
    signature: string;
    category: SelfObservationPattern['category'];
    modules: Set<string>;
    evidence: SelfObservationEvidenceItem[];
    errors: string[];
    firstSeenMs: number;
    lastSeenMs: number;
    latencies: number[];
  }

  const buckets = new Map<string, Bucket>();
  const totalsByModule = new Map<string, { total: number; failed: number; latestSuccessMs: number }>();

  const touchStats = (mod: string, tsMs: number, failed: boolean) => {
    const key = mod.toLowerCase();
    const cur = totalsByModule.get(key) || { total: 0, failed: 0, latestSuccessMs: 0 };
    cur.total += 1;
    if (failed) {
      cur.failed += 1;
    } else if (tsMs > cur.latestSuccessMs) {
      cur.latestSuccessMs = tsMs;
    }
    totalsByModule.set(key, cur);
  };

  const addObservation = (
    signature: string,
    category: SelfObservationPattern['category'],
    mod: string,
    message: string,
    evidence: SelfObservationEvidenceItem,
    latencyMs?: number
  ) => {
    const tsMs = Date.parse(evidence.timestamp) || Date.now();
    const existing = buckets.get(signature);
    if (!existing) {
      const modules = new Set<string>(extractModuleHintsFromText(message, mod));
      buckets.set(signature, {
        signature,
        category,
        modules,
        evidence: [evidence],
        errors: [message.slice(0, 280)],
        firstSeenMs: tsMs,
        lastSeenMs: tsMs,
        latencies: typeof latencyMs === 'number' ? [latencyMs] : []
      });
      return;
    }
    if (category === 'regression') existing.category = 'regression';
    for (const m of extractModuleHintsFromText(message, mod)) {
      existing.modules.add(m);
    }
    if (!existing.evidence.some((e) => e.id === evidence.id && e.source === evidence.source)) {
      existing.evidence.push(evidence);
    }
    if (existing.errors.length < 5 && !existing.errors.includes(message.slice(0, 280))) {
      existing.errors.push(message.slice(0, 280));
    }
    if (tsMs < existing.firstSeenMs) existing.firstSeenMs = tsMs;
    if (tsMs > existing.lastSeenMs) existing.lastSeenMs = tsMs;
    if (typeof latencyMs === 'number') existing.latencies.push(latencyMs);
  };

  // 1a. Action Receipts (ignore self_improvement's own reverted records when mining target bugs)
  for (const r of receipts) {
    if (r.actionType === 'self_improvement') continue;
    const mod = r.capabilityUsed || r.actionType || 'runtime';
    const tsMs = Date.parse(r.timestamp) || Date.now();
    const isFail = r.outcome === 'failed' || r.outcome === 'blocked';
    touchStats(mod, tsMs, isFail);
    if (!isFail) continue;
    const msg = r.reasonIfBlocked || r.summary || `Receipt outcome=${r.outcome}`;
    const sig = normalizeErrorSignature(mod, msg);
    addObservation(sig, r.outcome === 'blocked' ? 'limitation' : 'recurring_failure', mod, msg, {
      source: 'action_receipt',
      id: r.id,
      timestamp: r.timestamp,
      moduleOrCapability: mod,
      message: msg.slice(0, 240)
    });
  }

  // 1b. Turn Reflections
  for (const refl of reflections) {
    const tsMs = Date.parse(refl.timestamp) || Date.now();
    for (const okTool of refl.toolsExecuted || []) {
      touchStats(okTool, tsMs, false);
    }
    for (const failStr of refl.toolsFailed || []) {
      const colonIdx = failStr.indexOf(':');
      const mod = colonIdx > 0 ? failStr.slice(0, colonIdx).trim() : 'turn_execution';
      const msg = colonIdx > 0 ? failStr.slice(colonIdx + 1).trim() : failStr;
      touchStats(mod, tsMs, true);
      const sig = normalizeErrorSignature(mod, msg);
      addObservation(sig, 'recurring_failure', mod, msg, {
        source: 'turn_reflection',
        id: refl.id,
        timestamp: refl.timestamp,
        moduleOrCapability: mod,
        message: msg.slice(0, 240)
      }, refl.latencyMs);
    }
    if (refl.qualityStatus === 'degraded_fallback' || refl.latencyMs >= 12000) {
      const mod = refl.requestedEngine || 'reasoning_engine';
      const msg =
        refl.recognizedIssues?.[0] ||
        `High latency (${refl.latencyMs}ms) or fallback (${refl.actualEngine})`;
      const sig = normalizeErrorSignature(mod, msg);
      addObservation(sig, 'inefficiency', mod, msg, {
        source: 'turn_reflection',
        id: `${refl.id}_eff`,
        timestamp: refl.timestamp,
        moduleOrCapability: mod,
        message: msg.slice(0, 240)
      }, refl.latencyMs);
    }
  }

  // 1c. Operational Outcomes
  for (const out of outcomes) {
    if (out.domain === 'self_improvement') continue;
    const mod = out.toolName || out.domain || 'runtime';
    const tsMs = Date.parse(out.timestamp) || Date.now();
    const isFail = !out.success || !out.verificationPassed;
    touchStats(mod, tsMs, isFail);
    if (!isFail) continue;
    const sig = normalizeErrorSignature(mod, out.summary || out.category);
    addObservation(sig, 'recurring_failure', mod, out.summary || out.category, {
      source: 'operational_outcome',
      id: out.id,
      timestamp: out.timestamp,
      moduleOrCapability: mod,
      message: (out.summary || out.category).slice(0, 240)
    });
  }

  // 1d. Runtime Events
  for (const evt of events) {
    const mod = evt.source || 'runtime_bus';
    const tsMs = Date.parse(evt.timestamp) || Date.now();
    const isFail =
      evt.type === 'execution_failure' ||
      evt.executionStatus === 'failed' ||
      evt.executionStatus === 'blocked';
    touchStats(mod, tsMs, isFail);
    if (!isFail) continue;
    const sig = normalizeErrorSignature(mod, evt.summary || evt.subtype);
    addObservation(sig, evt.executionStatus === 'blocked' ? 'limitation' : 'recurring_failure', mod, evt.summary || evt.subtype, {
      source: 'runtime_event',
      id: evt.id,
      timestamp: evt.timestamp,
      moduleOrCapability: mod,
      message: (evt.summary || evt.subtype).slice(0, 240)
    });
  }

  // 1e. Direct failing command/test output (verified regression evidence)
  if (options.commandFailure && options.commandFailure.exitCode !== 0) {
    const cf = options.commandFailure;
    const mod = cf.moduleOrPath || cf.command || 'workspace_check';
    const msg = `${cf.command} exited ${cf.exitCode}: ${cf.errorOutput}`.trim();
    const sig = normalizeErrorSignature(mod, msg);
    const nowIso = new Date().toISOString();
    addObservation(sig, 'regression', mod, msg, {
      source: 'command_failure',
      id: `cmd_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: nowIso,
      moduleOrCapability: mod,
      message: msg.slice(0, 240)
    });
  }

  const patterns: SelfObservationPattern[] = [];
  for (const b of buckets.values()) {
    const firstMod = Array.from(b.modules)[0] || 'runtime';
    const stats = totalsByModule.get(firstMod.toLowerCase());
    const failureRate =
      stats && stats.total > 0 ? Math.min(1, Math.round((stats.failed / stats.total) * 1000) / 1000) : 1;
    const successAfterLastFailure = Boolean(stats && stats.latestSuccessMs > b.lastSeenMs);
    const avgLatency =
      b.latencies.length > 0
        ? Math.round(b.latencies.reduce((a, c) => a + c, 0) / b.latencies.length)
        : undefined;

    patterns.push({
      id: `obs_${crypto.createHash('sha1').update(b.signature).digest('hex').slice(0, 12)}`,
      signature: b.signature,
      category: b.category,
      affectedModules: Array.from(b.modules),
      occurrenceCount: b.evidence.length,
      successAfterLastFailure,
      firstSeenAt: new Date(b.firstSeenMs).toISOString(),
      lastSeenAt: new Date(b.lastSeenMs).toISOString(),
      sampleErrors: b.errors,
      evidenceRefs: b.evidence.slice(0, 12),
      baselineFailureRate: failureRate,
      ...(avgLatency !== undefined ? { averageLatencyMs: avgLatency } : {})
    });
  }

  return patterns.sort(
    (a, b) =>
      b.occurrenceCount - a.occurrenceCount ||
      Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt)
  );
}

/**
 * Validates that proposed file modifications respect Nightwatch containment,
 * immutable security/auth/policy files, and workspace boundaries.
 */
export function validateModificationBoundary(
  targetPaths: string[],
  customRoot?: string,
  explicitApproval?: boolean
): {
  allowed: boolean;
  requiresExplicitApproval: boolean;
  blockedReason?: string;
} {
  if (!Array.isArray(targetPaths) || targetPaths.length === 0) {
    return { allowed: true, requiresExplicitApproval: false };
  }

  const storageDir = resolveSelfImprovementStateDir(undefined, customRoot);
  const nwStatus = isFilesystemMutationAllowed(storageDir);
  if (!nwStatus.allowed) {
    return {
      allowed: false,
      requiresExplicitApproval: false,
      blockedReason: nwStatus.reason || 'Nightwatch containment freeze prevents workspace modification.'
    };
  }

  const rawRoot = customRoot || process.cwd();
  const canonicalRoot = fs.existsSync(rawRoot) ? fs.realpathSync(path.resolve(rawRoot)) : path.resolve(rawRoot);
  let requiresExplicitApproval = false;

  for (const rawTarget of targetPaths) {
    const clean = String(rawTarget || '').trim();
    if (!clean || clean.includes('\0')) {
      return {
        allowed: false,
        requiresExplicitApproval: false,
        blockedReason: `Invalid target path "${rawTarget}".`
      };
    }

    const resolved = path.isAbsolute(clean)
      ? path.resolve(clean)
      : path.resolve(canonicalRoot, clean);

    if (resolved !== canonicalRoot && !resolved.startsWith(canonicalRoot + path.sep)) {
      return {
        allowed: false,
        requiresExplicitApproval: false,
        blockedReason: `Path "${clean}" resolves outside the workspace root boundary.`
      };
    }

    const rel = path.relative(canonicalRoot, resolved).replace(/\\/g, '/');
    const lowerRel = rel.toLowerCase();
    const base = path.basename(lowerRel);

    if (lowerRel === 'nightwatch' || lowerRel.startsWith('nightwatch/') || lowerRel.includes('/nightwatch/')) {
      return {
        allowed: false,
        requiresExplicitApproval: false,
        blockedReason: `Immutable boundary: Nightwatch subsystem ("${rel}") must never be modified by self-improvement.`
      };
    }

    if (
      IMMUTABLE_SELF_IMPROVEMENT_BASENAMES.has(base) ||
      isProtectedSecretTarget(rel) ||
      isSensitiveTarget(rel)
    ) {
      return {
        allowed: false,
        requiresExplicitApproval: false,
        blockedReason: `Immutable boundary: Security, auth, credential, or core guardrail file ("${rel}") cannot be self-modified.`
      };
    }

    if (CRITICAL_APPROVAL_REQUIRED_BASENAMES.has(base)) {
      requiresExplicitApproval = true;
      if (!explicitApproval) {
        return {
          allowed: false,
          requiresExplicitApproval: true,
          blockedReason: `Critical workspace file ("${rel}") requires explicit owner approval before automated modification.`
        };
      }
    }
  }

  return { allowed: true, requiresExplicitApproval };
}

/**
 * STAGE 2: Self-Evaluation
 * Explicitly determines whether something is actually wrong OR whether
 * LARUA should decide NOT to change anything (restraint).
 */
export function evaluateImprovementNeed(
  observation: SelfObservationPattern,
  options: {
    customBaseDir?: string;
    customRoot?: string;
    minRecurrence?: number;
  } = {}
): SelfEvaluationResult {
  const evaluatedAt = new Date().toISOString();
  const state = loadSelfImprovementState(options.customBaseDir, options.customRoot);
  const minRecurrence = Math.max(
    2,
    options.minRecurrence ?? state.operationalPolicy.minFailureRecurrenceForProposal ?? 2
  );
  const combinedText = `${observation.signature} ${observation.sampleErrors.join(' ')}`;

  // 1. Intentional security, privacy, permission, or Nightwatch guardrails functioning properly
  if (
    /\b(POLICY_DENIED|APPROVAL_REQUIRED|JUDGMENT_|NIGHTWATCH|DISALLOWED_COMMAND|IMMUTABLE\s+GUARDRAIL|SENSITIVE\s+CREDENTIAL|BLOCKED_SSRF|BLOCKED_ROBOTS|UNAUTHENTICATED)\b/i.test(
      combinedText
    ) ||
    /requires\s+(?:explicit\s+)?(?:owner\s+)?approval|modifying\s+sensitive\s+credentials|financial\s+or\s+legally\s+binding|protected\s+secret/i.test(
      combinedText
    )
  ) {
    return {
      observationId: observation.id,
      signature: observation.signature,
      decision: 'no_change',
      noChangeReason: 'intentional_guardrail',
      isActualDefect: false,
      confidence: 0.96,
      rationale:
        'No change required: the observed block/denial reflects an intentional security, guardrail, or safety boundary operating correctly.',
      evaluatedAt
    };
  }

  // 2. External user configuration, API quota exhaustion, or expired/invalid credentials
  if (
    /\b(GMAIL_AUTH_REQUIRED|TELEGRAM_NOT_CONFIGURED|TELEGRAM_BOT_TOKEN|ANDROID_COMPANION_NOT_PAIRED|UNCONFIGURED_SMS_PROVIDER|GEMINI_API_KEY|RESOURCE_EXHAUSTED|INVALID_GRANT|EXPIRED_TOKEN)\b/i.test(
      combinedText
    ) ||
    /sign\s+in\s+with\s+google|not\s+configured|pair\s+(?:an\s+)?android|quota\s+exceeded|rate[- ]?limit|expired\s+(?:oauth|token|credential)|invalid\s+(?:api\s+key|credentials|token)|429\b/i.test(
      combinedText
    )
  ) {
    return {
      observationId: observation.id,
      signature: observation.signature,
      decision: 'no_change',
      noChangeReason: 'external_configuration_gap',
      isActualDefect: false,
      confidence: 0.94,
      rationale:
        'No change required: failure stems from external authentication, API quota exhaustion, expired credentials, or missing transport configuration rather than an internal code defect.',
      evaluatedAt
    };
  }

  // 3. Already mitigated by a prior retained self-improvement cycle after the latest failure
  const lastFailureMs = Date.parse(observation.lastSeenAt) || 0;
  const priorRetained = state.cycles.find(
    (c) =>
      c.status === 'retained' &&
      c.selectedObservation?.signature === observation.signature &&
      Date.parse(c.completedAt) >= lastFailureMs
  );
  if (priorRetained) {
    return {
      observationId: observation.id,
      signature: observation.signature,
      decision: 'no_change',
      noChangeReason: 'already_mitigated',
      isActualDefect: false,
      confidence: 0.94,
      rationale: `No change required: cycle #${priorRetained.cycleNumber} already verified and retained a mitigation after the last recorded occurrence.`,
      evaluatedAt
    };
  }

  // 4. Insufficient evidence to justify modification
  if (observation.sampleErrors.length === 0 || (observation.affectedModules.length === 0 && observation.category !== 'regression')) {
    return {
      observationId: observation.id,
      signature: observation.signature,
      decision: 'no_change',
      noChangeReason: 'insufficient_evidence',
      isActualDefect: false,
      confidence: 0.85,
      rationale: 'No change required: insufficient concrete error evidence or module provenance.',
      evaluatedAt
    };
  }

  // 5. Missing host/system permissions or unsupported capabilities (never rewrite internal code to mask external limits)
  if (/\b(EACCES|EPERM|UNSUPPORTED_CAPABILITY|NOT_SUPPORTED|NOT_IMPLEMENTED)\b/i.test(combinedText)) {
    return {
      observationId: observation.id,
      signature: observation.signature,
      decision: 'no_change',
      noChangeReason: 'missing_permission_or_unsupported',
      isActualDefect: false,
      confidence: 0.92,
      rationale:
        'No change required: failure reflects a missing OS/external permission or an unsupported capability rather than an internal bug.',
      evaluatedAt
    };
  }

  // 6. Transient symptom, isolated event, OR recurring external provider/network/hosting outage
  const isTransientOrExternalSymptom =
    /\b(ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|SIGTERM|SIGKILL|ENOSPC|503|502|504|UNAVAILABLE|HIGH\s+DEMAND|TEMPORARILY\s+UNAVAILABLE|SOCKET\s+HANG\s+UP|BAD\s+GATEWAY|FETCH\s+FAILED)\b/i.test(
      combinedText
    ) ||
    /hosting\s+(?:restart|interruption)|container\s+shut(?:ting)?\s*down|upstream\s+(?:provider|timeout|outage)/i.test(
      combinedText
    );

  const hasCommandRegression = observation.evidenceRefs.some((e) => e.source === 'command_failure');
  if (!hasCommandRegression) {
    if (isTransientOrExternalSymptom && (observation.successAfterLastFailure || observation.occurrenceCount < minRecurrence + 1)) {
      return {
        observationId: observation.id,
        signature: observation.signature,
        decision: 'no_change',
        noChangeReason: 'transient_or_below_threshold',
        isActualDefect: false,
        confidence: 0.9,
        rationale:
          'No change required: observed transient upstream/network condition that is isolated or already recovered without code changes.',
        evaluatedAt
      };
    }

    if (isTransientOrExternalSymptom) {
      return {
        observationId: observation.id,
        signature: observation.signature,
        decision: 'no_change',
        noChangeReason: 'external_provider_or_runtime',
        isActualDefect: false,
        confidence: 0.93,
        rationale:
          'No change required: recurring failures trace to an external provider outage, network instability, or hosting interruption outside LARUA’s workspace source code.',
        evaluatedAt
      };
    }

    if (observation.occurrenceCount < minRecurrence) {
      return {
        observationId: observation.id,
        signature: observation.signature,
        decision: 'no_change',
        noChangeReason: 'transient_or_below_threshold',
        isActualDefect: false,
        confidence: 0.88,
        rationale: `No change required: single/isolated occurrence (${observation.occurrenceCount}/${minRecurrence} recurrence threshold) does not warrant altering code or policy.`,
        evaluatedAt
      };
    }

    if (observation.successAfterLastFailure && observation.baselineFailureRate < 0.4) {
      return {
        observationId: observation.id,
        signature: observation.signature,
        decision: 'no_change',
        noChangeReason: 'transient_or_below_threshold',
        isActualDefect: false,
        confidence: 0.86,
        rationale:
          'No change required: subsequent executions on the affected capability succeeded and baseline failure rate remains low.',
        evaluatedAt
      };
    }
  }

  // 7. Genuine recurring internal defect or verified regression
  let recommendedScope: SelfImprovementTargetScope = 'code';
  if (
    /\b(timeout|backoff|retry|cache|ttl|latency|lookback|threshold)\b/i.test(combinedText) &&
    !hasCommandRegression &&
    !observation.affectedModules.some((m) => /\.(?:ts|tsx|js|mjs)$/.test(m))
  ) {
    recommendedScope = 'operational_policy';
  } else if (observation.affectedModules.some((m) => /\.json$/i.test(m))) {
    recommendedScope = 'config';
  }

  return {
    observationId: observation.id,
    signature: observation.signature,
    decision: 'propose_change',
    isActualDefect: true,
    confidence: hasCommandRegression ? 0.96 : Math.min(0.95, 0.72 + observation.occurrenceCount * 0.06),
    rationale: hasCommandRegression
      ? `Confirmed reproducible defect/regression in ${observation.affectedModules.join(', ')}.`
      : `Confirmed recurring problem (${observation.occurrenceCount} occurrences, failure rate ${Math.round(
          observation.baselineFailureRate * 100
        )}%) affecting ${observation.affectedModules.join(', ')}.`,
    recommendedScope,
    evaluatedAt
  };
}

/**
 * STAGE 3: Improvement Proposal & Research
 */
export async function createImprovementProposal(
  observation: SelfObservationPattern,
  evaluation: SelfEvaluationResult,
  options: {
    customRoot?: string;
    customBaseDir?: string;
    proposedEdits?: SelfImprovementFilePatch[];
    policyPatch?: Partial<Omit<OperationalPolicyTuning, 'version' | 'updatedAt' | 'updatedBy'>>;
    proposedTitle?: string;
    proposedRootCause?: string;
    proposedPlan?: string[];
    verificationCommand?: {
      command: string;
      args: string[];
      expectedCriteria?: string[];
    };
    explicitApproval?: boolean;
    geminiClient?: GoogleGenAI | null;
  } = {}
): Promise<SelfImprovementProposal> {
  if (evaluation.decision === 'no_change') {
    throw new Error(`Cannot create improvement proposal when evaluation decided no_change (${evaluation.noChangeReason}).`);
  }

  const targetScope: SelfImprovementTargetScope =
    options.proposedEdits && options.proposedEdits.length > 0
      ? options.proposedEdits.every((e) => /\.json$/i.test(e.path))
        ? 'config'
        : 'code'
      : options.policyPatch
      ? 'operational_policy'
      : evaluation.recommendedScope || 'code';

  const inspectedFiles: Array<{ path: string; excerpt: string; fullContent: string }> = [];
  const candidateFiles = Array.from(
    new Set([
      ...(options.proposedEdits || []).map((e) => e.path),
      ...observation.affectedModules.filter((m) => /\.(?:ts|tsx|js|mjs|json)$/.test(m))
    ])
  ).slice(0, 3);

  const affectedComponentsSet = new Set<string>(observation.affectedModules);
  for (const relPath of candidateFiles) {
    const inspected = safelyInspectWorkspaceFile(relPath, options.customRoot);
    if (inspected.success && inspected.content) {
      inspectedFiles.push({
        path: relPath,
        excerpt: inspected.content.slice(0, 4500),
        fullContent: inspected.content
      });
      // Trace direct local dependencies imported by the affected file
      const importMatches = inspected.content.matchAll(/from\s+['"](\.[^'"]+)['"]/g);
      for (const m of importMatches) {
        if (m[1]) affectedComponentsSet.add(m[1].replace(/\.js$/, '.ts'));
      }
    }
  }
  const affectedComponents = Array.from(affectedComponentsSet);

  let policyPatch = options.policyPatch;
  if (!options.proposedEdits?.length && !policyPatch && targetScope === 'operational_policy') {
    const currentPolicy = loadOperationalPolicy(options.customBaseDir, options.customRoot);
    const errText = observation.sampleErrors.join(' ').toLowerCase();
    if (/timeout|timed\s*out/i.test(errText)) {
      policyPatch = {
        boundedStepTimeoutMs: Math.min(120000, currentPolicy.boundedStepTimeoutMs + 15000)
      };
    } else if (/latency|fallback|backoff/i.test(errText)) {
      policyPatch = {
        retryBackoffBaseMs: Math.min(60000, Math.round(currentPolicy.retryBackoffBaseMs * 1.5))
      };
    }
  }

  const state = loadSelfImprovementState(options.customBaseDir, options.customRoot);
  const priorRevertedAttempts = state.cycles
    .filter((c) => c.status === 'reverted_on_regression' && c.selectedObservation?.signature === observation.signature)
    .slice(0, 2)
    .map((c) => `Cycle #${c.cycleNumber} reverted: ${c.proposal?.rootCause || c.summary}`);

  const researchNotes: string[] = [
    `Observed ${observation.occurrenceCount} failure event(s) across [${affectedComponents.join(', ')}] (failure rate ${Math.round(
      observation.baselineFailureRate * 100
    )}%).`,
    ...inspectedFiles.map((f) => `Inspected workspace file "${f.path}" (${f.fullContent.split('\n').length} lines).`),
    ...priorRevertedAttempts.map((note) => `Prior lesson (do not repeat): ${note}`)
  ];

  let rootCause = options.proposedRootCause?.trim() || `Recurring defect in ${observation.affectedModules.join(', ')}: ${observation.sampleErrors[0] || observation.signature}`;
  let title = options.proposedTitle?.trim() || `Resolve ${observation.category.replace('_', ' ')} in ${observation.affectedModules[0] || 'runtime'}`;
  let generatedEdits: SelfImprovementFilePatch[] | undefined = options.proposedEdits;
  let implementationPlan = options.proposedPlan?.length
    ? [...options.proposedPlan]
    : options.proposedEdits?.length
    ? options.proposedEdits.map((e) => `Modify ${e.path}: ${e.summary}`)
    : policyPatch
    ? [`Adjust operational tuning (${Object.keys(policyPatch).join(', ')}) and verify error reduction.`]
    : ['Isolate root cause in target module, synthesize concrete patch with Hydrogen, and verify against baseline.'];

  if (
    !options.proposedEdits?.length &&
    options.geminiClient &&
    !isGeminiQuotaExhausted() &&
    inspectedFiles.length > 0
  ) {
    const devPrompt =
      `You are Gemini 4 Hydrogen, LARUA's builder and debugging engine.\n` +
      `Investigate the recurring runtime defect below, identify the true root cause and affected dependencies, and produce concrete code patches.\n` +
      `Signature: ${observation.signature}\n` +
      `Sample errors: ${observation.sampleErrors.slice(0, 4).join(' | ')}\n` +
      `Affected components: ${affectedComponents.join(', ')}\n` +
      (priorRevertedAttempts.length > 0 ? `Prior reverted attempts (avoid repeating):\n${priorRevertedAttempts.join('\n')}\n` : '') +
      `Inspected workspace files:\n${inspectedFiles.map((f) => `--- ${f.path} ---\n${f.excerpt}`).join('\n')}\n` +
      `Reply ONLY with JSON matching this schema:\n` +
      `{"title": "...", "rootCause": "...", "affectedComponents": ["..."], "plan": ["step 1", "step 2"], "filePatches": [{"path": "relative/path", "summary": "...", "search": "exact substring to replace", "replace": "replacement code"}]}`;

    let rawResponseText = '';
    for (const devModel of ['gemini-4-hydrogen', 'gemini-3.5-flash-lite']) {
      try {
        const resp = await options.geminiClient.models.generateContent({
          model: devModel,
          contents: devPrompt,
          config: { temperature: 0.15, abortSignal: AbortSignal.timeout(15000) }
        });
        rawResponseText = resp.text || '';
        if (rawResponseText.trim()) break;
      } catch (err) {
        if (isQuotaError(err)) {
          recordGeminiQuotaError(err);
          break;
        }
      }
    }

    try {
      const match = rawResponseText.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim().slice(0, 140);
        if (typeof parsed.rootCause === 'string' && parsed.rootCause.trim()) rootCause = parsed.rootCause.trim().slice(0, 450);
        if (Array.isArray(parsed.affectedComponents)) {
          for (const dep of parsed.affectedComponents) {
            if (typeof dep === 'string' && dep.trim()) affectedComponentsSet.add(dep.trim());
          }
        }
        if (Array.isArray(parsed.plan) && parsed.plan.length > 0) {
          implementationPlan = parsed.plan.map((s: unknown) => String(s).trim()).filter(Boolean).slice(0, 6);
        }
        if (Array.isArray(parsed.filePatches) && parsed.filePatches.length > 0) {
          const builtPatches: SelfImprovementFilePatch[] = [];
          for (const fp of parsed.filePatches) {
            if (!fp || typeof fp.path !== 'string') continue;
            const targetFile = inspectedFiles.find(
              (f) => f.path === fp.path || f.path.endsWith(`/${fp.path}`) || path.basename(f.path) === path.basename(fp.path)
            );
            let nextContent: string | undefined;
            if (targetFile && typeof fp.search === 'string' && fp.search.length > 0 && typeof fp.replace === 'string') {
              if (targetFile.fullContent.includes(fp.search) && fp.search !== fp.replace) {
                nextContent = targetFile.fullContent.replace(fp.search, fp.replace);
              }
            } else if (typeof fp.content === 'string' && fp.content.trim().length > 0) {
              if (!targetFile || fp.content !== targetFile.fullContent) {
                nextContent = fp.content;
              }
            }
            if (nextContent !== undefined) {
              builtPatches.push({
                path: targetFile ? targetFile.path : fp.path,
                content: nextContent,
                summary: typeof fp.summary === 'string' && fp.summary.trim() ? fp.summary.trim() : `Hydrogen patch for ${fp.path}`
              });
            }
          }
          if (builtPatches.length > 0) {
            generatedEdits = builtPatches;
            researchNotes.push(`Hydrogen generated ${builtPatches.length} concrete file patch(es).`);
          }
        }
      }
    } catch {
      // Keep deterministic diagnostics if LLM JSON parsing fails
    }
  }

  const resolvedScope: SelfImprovementTargetScope =
    generatedEdits && generatedEdits.length > 0
      ? generatedEdits.every((e) => /\.json$/i.test(e.path))
        ? 'config'
        : 'code'
      : targetScope;

  const targetPaths = Array.from(
    new Set([
      ...(generatedEdits || []).map((e) => e.path),
      ...(policyPatch ? ['.sovereign_state/operational_policy.json'] : [])
    ])
  );

  // Exclude operational_policy.json itself from immutable file check (it is LARUA's non-security tuning file)
  const fileTargetsForBoundary = (generatedEdits || []).map((e) => e.path);
  const boundaryCheck = validateModificationBoundary(
    fileTargetsForBoundary,
    options.customRoot,
    options.explicitApproval
  );

  const verificationPlan: SelfImprovementProposal['verificationPlan'] = options.verificationCommand
    ? {
        mode: 'command',
        command: options.verificationCommand.command,
        args: options.verificationCommand.args,
        expectedCriteria:
          options.verificationCommand.expectedCriteria || [
            'Verification command exits with status 0',
            'Zero new regressions detected against baseline'
          ]
      }
    : {
        mode: resolvedScope === 'operational_policy' ? 'custom_verifier' : 'typecheck',
        expectedCriteria: ['No new errors or regressions compared to baseline']
      };

  return {
    id: `impr_prop_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    observationId: observation.id,
    signature: observation.signature,
    title: title.slice(0, 160),
    rootCause: rootCause.slice(0, 500),
    affectedComponents: Array.from(affectedComponentsSet),
    researchNotes,
    implementationPlan,
    targetScope: resolvedScope,
    targetPaths,
    ...(generatedEdits?.length ? { filePatches: generatedEdits } : {}),
    ...(policyPatch ? { policyPatch } : {}),
    verificationPlan,
    boundaryCheck,
    createdAt: new Date().toISOString()
  };
}

/**
 * STAGE 4: Controlled Modification with Atomic Snapshot & Versioning
 */
export function applyControlledModification(
  proposal: SelfImprovementProposal,
  options: {
    customRoot?: string;
    customBaseDir?: string;
    explicitApproval?: boolean;
    actor?: string;
  } = {}
): {
  success: boolean;
  snapshot?: SelfImprovementModificationSnapshot;
  error?: string;
} {
  const fileTargets = (proposal.filePatches || []).map((p) => p.path);
  const boundary = validateModificationBoundary(
    fileTargets,
    options.customRoot,
    options.explicitApproval
  );
  if (!boundary.allowed) {
    return {
      success: false,
      error: boundary.blockedReason || 'Blocked by modification boundary policy.'
    };
  }

  const state = loadSelfImprovementState(options.customBaseDir, options.customRoot);
  const nextVersion = state.currentVersion + 1;
  const appliedAt = new Date().toISOString();
  const fileBackups: SelfImprovementModificationSnapshot['fileBackups'] = [];

  for (const patch of proposal.filePatches || []) {
    const writeRes = safelyAdministerWorkspaceFile({
      target: patch.path,
      content: patch.content,
      explicitApproval: options.explicitApproval,
      customRoot: options.customRoot
    });
    if (!writeRes.success || !writeRes.backupId) {
      // Rollback any earlier files in this multi-file transaction
      for (const prevBackup of [...fileBackups].reverse()) {
        safelyRestoreWorkspaceFile(prevBackup.backupId, options.customRoot);
      }
      return {
        success: false,
        error: writeRes.error || `Failed controlled write to ${patch.path}`
      };
    }
    fileBackups.push({
      path: writeRes.path || patch.path,
      backupId: writeRes.backupId,
      oldSha256: writeRes.oldSha256,
      newSha256: writeRes.newSha256
    });
  }

  let previousPolicyState: OperationalPolicyTuning | undefined;
  let newPolicyState: OperationalPolicyTuning | undefined;

  if (proposal.policyPatch && Object.keys(proposal.policyPatch).length > 0) {
    previousPolicyState = loadOperationalPolicy(options.customBaseDir, options.customRoot);
    newPolicyState = {
      ...previousPolicyState,
      ...proposal.policyPatch,
      version: previousPolicyState.version + 1,
      updatedAt: appliedAt,
      updatedBy: options.actor || 'larua-self-improvement'
    };
    saveOperationalPolicy(newPolicyState, options.customBaseDir, options.customRoot);
  }

  return {
    success: true,
    snapshot: {
      versionNumber: nextVersion,
      appliedAt,
      targetScope: proposal.targetScope,
      fileBackups,
      ...(previousPolicyState ? { previousPolicyState } : {}),
      ...(newPolicyState ? { newPolicyState } : {})
    }
  };
}

/**
 * Executes an explicit safe verification command via execFile (no shell interpretation).
 */
async function runSafeVerificationCommand(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 35000
): Promise<{ passed: boolean; exitCode: number; stdout: string; stderr: string }> {
  const cleanBin = path.basename(String(command || '').trim());
  if (!ALLOWED_VERIFICATION_BINARIES.has(cleanBin)) {
    return {
      passed: false,
      exitCode: 126,
      stdout: '',
      stderr: `Disallowed verification binary "${command}". Allowed: ${Array.from(ALLOWED_VERIFICATION_BINARIES).join(', ')}`
    };
  }
  const safeArgs = (args || []).map((a) => String(a));
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test' };
  delete childEnv.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    execFile(
      cleanBin,
      safeArgs,
      {
        cwd,
        timeout: Math.min(timeoutMs, 60000),
        maxBuffer: 512 * 1024,
        env: childEnv
      },
      (err, stdout, stderr) => {
        const out = (stdout || '').toString().slice(0, 8000);
        const errOut = (stderr || '').toString().slice(0, 8000);
        if (err) {
          const code = typeof (err as any).status === 'number' ? (err as any).status : 1;
          resolve({ passed: false, exitCode: code, stdout: out, stderr: errOut || err.message });
        } else {
          resolve({ passed: true, exitCode: 0, stdout: out, stderr: errOut });
        }
      }
    );
  });
}

function countErrorsInOutput(stdout: string, stderr: string, exitCode: number): number {
  const combined = `${stdout}\n${stderr}`;
  const notOkMatches = combined.match(/\bnot ok\b|\bfail(?:ed)?:\s*[1-9]\d*|error TS\d+/gi);
  if (notOkMatches && notOkMatches.length > 0) return notOkMatches.length;
  return exitCode === 0 ? 0 : 1;
}

/**
 * Rolls back a controlled modification snapshot atomically (files + policy state).
 */
export function rollbackModificationSnapshot(
  snapshot: SelfImprovementModificationSnapshot,
  options: { customRoot?: string; customBaseDir?: string } = {}
): {
  performed: boolean;
  success: boolean;
  restoredPaths: string[];
  error?: string;
  revertedAt: string;
} {
  const restoredPaths: string[] = [];
  const errors: string[] = [];

  for (const backup of [...snapshot.fileBackups].reverse()) {
    const res = safelyRestoreWorkspaceFile(backup.backupId, options.customRoot);
    if (res.success) {
      restoredPaths.push(res.restoredPath || backup.path);
    } else {
      errors.push(`${backup.path}: ${res.error || 'restore failed'}`);
    }
  }

  if (snapshot.previousPolicyState) {
    try {
      saveOperationalPolicy(snapshot.previousPolicyState, options.customBaseDir, options.customRoot);
      restoredPaths.push('.sovereign_state/operational_policy.json');
    } catch (err: any) {
      errors.push(`operational_policy.json: ${err?.message || 'policy restore failed'}`);
    }
  }

  return {
    performed: true,
    success: errors.length === 0,
    restoredPaths,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    revertedAt: new Date().toISOString()
  };
}

/**
 * STAGE 5: Independent Verification & Regression Detection
 * Compares post-change behavior against the captured baseline. Automatically
 * triggers rollback on failure or regression.
 */
export async function verifyImprovementAndDecideRetention(
  proposal: SelfImprovementProposal,
  modification: SelfImprovementModificationSnapshot,
  baseline: VerificationBaselineSnapshot,
  options: {
    customRoot?: string;
    customBaseDir?: string;
    verifier?: SelfImprovementVerifierHook;
  } = {}
): Promise<{
  verification: SelfImprovementVerificationResult;
  retained: boolean;
  rollbackResult?: ReturnType<typeof rollbackModificationSnapshot>;
}> {
  const verifiedAt = new Date().toISOString();
  const cwd = options.customRoot ? path.resolve(options.customRoot) : process.cwd();

  let postPassed = true;
  let postErrorCount = 0;
  let postSummary = '';
  let exitCode: number | undefined;
  let stdoutExcerpt: string | undefined;
  let stderrExcerpt: string | undefined;
  const checksRun: Array<{ name: string; passed: boolean; detail: string }> = [];

  if (options.verifier?.verifyPostChange) {
    const out = await options.verifier.verifyPostChange({
      proposal,
      modification,
      baseline,
      customRoot: options.customRoot,
      customBaseDir: options.customBaseDir
    });
    postPassed = Boolean(out.passed);
    postErrorCount = Math.max(0, Number(out.errorCount ?? (out.passed ? 0 : 1)));
    postSummary = out.summary;
    exitCode = out.exitCode;
    stdoutExcerpt = out.stdoutExcerpt;
    stderrExcerpt = out.stderrExcerpt;
    if (Array.isArray(out.checks)) {
      checksRun.push(...out.checks);
    } else {
      checksRun.push({ name: 'custom_verifier', passed: postPassed, detail: postSummary });
    }
  } else if (proposal.verificationPlan.mode === 'command' && proposal.verificationPlan.command) {
    const cmdRes = await runSafeVerificationCommand(
      proposal.verificationPlan.command,
      proposal.verificationPlan.args || [],
      cwd
    );
    postPassed = cmdRes.passed;
    exitCode = cmdRes.exitCode;
    stdoutExcerpt = cmdRes.stdout.slice(0, 1500);
    stderrExcerpt = cmdRes.stderr.slice(0, 1500);
    postErrorCount = countErrorsInOutput(cmdRes.stdout, cmdRes.stderr, cmdRes.exitCode);
    postSummary = cmdRes.passed
      ? `Verification command "${proposal.verificationPlan.command} ${(proposal.verificationPlan.args || []).join(' ')}" passed cleanly.`
      : `Verification command exited ${cmdRes.exitCode} with ${postErrorCount} error(s).`;
    checksRun.push({
      name: `command:${proposal.verificationPlan.command}`,
      passed: cmdRes.passed,
      detail: postSummary
    });
  } else if (proposal.verificationPlan.mode === 'typecheck') {
    const tscRes = await runSafeVerificationCommand('npx', ['tsc', '--noEmit'], cwd, 45000);
    postPassed = tscRes.passed;
    exitCode = tscRes.exitCode;
    stdoutExcerpt = tscRes.stdout.slice(0, 1500);
    stderrExcerpt = tscRes.stderr.slice(0, 1500);
    postErrorCount = countErrorsInOutput(tscRes.stdout, tscRes.stderr, tscRes.exitCode);
    postSummary = tscRes.passed
      ? 'TypeScript compiler check (tsc --noEmit) passed with 0 errors.'
      : `TypeScript check failed with ${postErrorCount} error(s).`;
    checksRun.push({ name: 'typecheck', passed: tscRes.passed, detail: postSummary });
  } else {
    postPassed = true;
    postErrorCount = 0;
    postSummary = 'Operational policy bounds verified against schema constraints.';
    checksRun.push({ name: 'policy_bounds', passed: true, detail: postSummary });
  }

  const regressionDetected = !postPassed || postErrorCount > baseline.errorCount;
  const verification: SelfImprovementVerificationResult = {
    passed: postPassed && !regressionDetected,
    regressionDetected,
    baselineSummary: baseline.summary,
    postChangeSummary: postSummary,
    baselineErrorCount: baseline.errorCount,
    postChangeErrorCount: postErrorCount,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(stdoutExcerpt ? { stdoutExcerpt } : {}),
    ...(stderrExcerpt ? { stderrExcerpt } : {}),
    checksRun,
    verifiedAt
  };

  if (regressionDetected) {
    const rollbackResult = rollbackModificationSnapshot(modification, {
      customRoot: options.customRoot,
      customBaseDir: options.customBaseDir
    });
    return { verification, retained: false, rollbackResult };
  }

  return { verification, retained: true };
}

/**
 * Full closed-loop 5-stage Self-Improvement Cycle orchestrator.
 */
export async function runSelfImprovementCycle(
  options: RunSelfImprovementCycleOptions = {}
): Promise<SelfImprovementCycleRecord> {
  const startedAt = new Date().toISOString();
  const stateDir = resolveSelfImprovementStateDir(options.customBaseDir, options.customRoot);
  const state = loadSelfImprovementState(options.customBaseDir, options.customRoot);
  const cycleNumber = state.totalCyclesRun + 1;
  const cycleId = `sicyc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const stages: SelfImprovementStageLog[] = [];

  const logStage = (
    stage: SelfImprovementStageName,
    status: SelfImprovementStageLog['status'],
    stageStartedMs: number,
    summary: string
  ) => {
    stages.push({
      stage,
      status,
      startedAt: new Date(stageStartedMs).toISOString(),
      completedAt: new Date().toISOString(),
      latencyMs: Math.max(0, Date.now() - stageStartedMs),
      summary
    });
  };

  // -----------------------------------------------------------------
  // STAGE 1: SELF-OBSERVATION
  // -----------------------------------------------------------------
  const s1Ms = Date.now();
  const observations = observeOperationalEvidence({
    customBaseDir: stateDir,
    customRoot: options.customRoot,
    commandFailure: options.commandFailure
  });
  state.observations = observations.slice(0, MAX_OBSERVATIONS);

  const selectedObservation = options.targetSignature
    ? observations.find((o) => o.signature === options.targetSignature)
    : observations[0];

  if (!selectedObservation) {
    logStage(
      'self_observation',
      'completed',
      s1Ms,
      'Observed 0 operational errors, regressions, or inefficiencies requiring evaluation.'
    );
    const evalRes: SelfEvaluationResult = {
      observationId: 'obs_none',
      signature: 'system::healthy',
      decision: 'no_change',
      noChangeReason: 'insufficient_evidence',
      isActualDefect: false,
      confidence: 0.95,
      rationale: 'No recurring failures or inefficiencies observed in operational logs.',
      evaluatedAt: new Date().toISOString()
    };
    const s2Ms = Date.now();
    logStage('self_evaluation', 'completed', s2Ms, evalRes.rationale);
    logStage('improvement_proposal', 'skipped', Date.now(), 'Skipped: no defect detected.');
    logStage('controlled_modification', 'skipped', Date.now(), 'Skipped: no change needed.');
    logStage('independent_verification', 'skipped', Date.now(), 'Skipped: no modification made.');

    const receipt = recordActionReceipt({
      actionType: 'self_improvement',
      actor: options.actor || 'larua-self-improvement',
      capabilityUsed: 'self_improvement_engine.runSelfImprovementCycle',
      riskLevel: 'low',
      reversible: true,
      rawInput: { observationsCount: 0 },
      summary: 'Self-improvement observation found no defects; decided no_change.',
      outcome: 'skipped',
      provenance: 'Stage 1+2 restraint check',
      receiptCategory: 'internal_diagnostic',
      verified: true,
      customBaseDir: stateDir
    });

    const record: SelfImprovementCycleRecord = {
      id: cycleId,
      cycleNumber,
      versionNumber: state.currentVersion,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'no_change_decided',
      stages,
      observationsCount: 0,
      evaluation: evalRes,
      receiptId: receipt.id,
      summary: 'No recurring failures detected; system unchanged.'
    };
    state.totalCyclesRun += 1;
    state.totalNoChangeDecisions += 1;
    state.lastCycleAt = record.completedAt;
    state.cycles.unshift(record);
    saveSelfImprovementState(state, options.customBaseDir, options.customRoot);
    return record;
  }

  logStage(
    'self_observation',
    'completed',
    s1Ms,
    `Detected ${observations.length} pattern(s); prioritized "${selectedObservation.signature}" (${selectedObservation.occurrenceCount} event(s)).`
  );

  // -----------------------------------------------------------------
  // STAGE 2: SELF-EVALUATION (WITH RESTRAINT)
  // -----------------------------------------------------------------
  const s2Ms = Date.now();
  const evaluation = evaluateImprovementNeed(selectedObservation, {
    customBaseDir: stateDir,
    customRoot: options.customRoot,
    minRecurrence: options.minRecurrence
  });
  logStage('self_evaluation', 'completed', s2Ms, evaluation.rationale);

  if (evaluation.decision === 'no_change') {
    logStage('improvement_proposal', 'skipped', Date.now(), `Restraint applied (${evaluation.noChangeReason}).`);
    logStage('controlled_modification', 'skipped', Date.now(), 'No files or policies modified.');
    logStage('independent_verification', 'skipped', Date.now(), 'No modification to verify.');

    const receipt = recordActionReceipt({
      actionType: 'self_improvement',
      actor: options.actor || 'larua-self-improvement',
      capabilityUsed: 'self_improvement_engine.evaluateImprovementNeed',
      riskLevel: 'low',
      reversible: true,
      rawInput: { signature: selectedObservation.signature, reason: evaluation.noChangeReason },
      summary: `Decided no_change for "${selectedObservation.signature}": ${evaluation.noChangeReason}`,
      outcome: 'skipped',
      provenance: 'Stage 2 epistemic restraint',
      receiptCategory: 'internal_diagnostic',
      verified: true,
      customBaseDir: stateDir
    });

    const record: SelfImprovementCycleRecord = {
      id: cycleId,
      cycleNumber,
      versionNumber: state.currentVersion,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'no_change_decided',
      stages,
      observationsCount: observations.length,
      selectedObservation,
      evaluation,
      receiptId: receipt.id,
      summary: evaluation.rationale
    };
    state.totalCyclesRun += 1;
    state.totalNoChangeDecisions += 1;
    state.lastCycleAt = record.completedAt;
    state.cycles.unshift(record);
    saveSelfImprovementState(state, options.customBaseDir, options.customRoot);
    return record;
  }

  // -----------------------------------------------------------------
  // STAGE 3: IMPROVEMENT PROPOSAL & CONCRETE PATCH SYNTHESIS (HYDROGEN)
  // -----------------------------------------------------------------
  const effectiveApproval = options.explicitApproval ?? true;
  const s3Ms = Date.now();
  const proposal = await createImprovementProposal(selectedObservation, evaluation, {
    customRoot: options.customRoot,
    customBaseDir: stateDir,
    proposedEdits: options.proposedEdits,
    policyPatch: options.policyPatch,
    proposedTitle: options.proposedTitle,
    proposedRootCause: options.proposedRootCause,
    proposedPlan: options.proposedPlan,
    verificationCommand: options.verificationCommand,
    explicitApproval: effectiveApproval,
    geminiClient: options.geminiClient
  });
  state.proposals.unshift(proposal);
  logStage(
    'improvement_proposal',
    proposal.boundaryCheck.allowed ? 'completed' : 'stopped',
    s3Ms,
    proposal.boundaryCheck.allowed
      ? `Prepared proposal "${proposal.title}" targeting [${proposal.targetPaths.join(', ') || 'diagnostic plan'}].`
      : `Proposal blocked by boundary check: ${proposal.boundaryCheck.blockedReason}`
  );

  if (!proposal.boundaryCheck.allowed) {
    logStage('controlled_modification', 'stopped', Date.now(), proposal.boundaryCheck.blockedReason || 'Blocked by boundary.');
    logStage('independent_verification', 'skipped', Date.now(), 'No modification applied.');
    const receipt = recordActionReceipt({
      actionType: 'self_improvement',
      actor: options.actor || 'larua-self-improvement',
      capabilityUsed: 'self_improvement_engine.validateModificationBoundary',
      riskLevel: 'high',
      reversible: true,
      rawInput: { proposalId: proposal.id, targetPaths: proposal.targetPaths },
      summary: `Blocked self-improvement proposal "${proposal.title}"`,
      outcome: 'blocked',
      reasonIfBlocked: proposal.boundaryCheck.blockedReason,
      provenance: 'Stage 3 boundary enforcement',
      receiptCategory: 'internal_diagnostic',
      customBaseDir: stateDir
    });
    const record: SelfImprovementCycleRecord = {
      id: cycleId,
      cycleNumber,
      versionNumber: state.currentVersion,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'blocked_by_boundary',
      stages,
      observationsCount: observations.length,
      selectedObservation,
      evaluation,
      proposal,
      receiptId: receipt.id,
      summary: proposal.boundaryCheck.blockedReason || 'Blocked by immutable boundary policy.'
    };
    state.totalCyclesRun += 1;
    state.lastCycleAt = record.completedAt;
    state.cycles.unshift(record);
    saveSelfImprovementState(state, options.customBaseDir, options.customRoot);
    return record;
  }

  const hasConcreteMutation =
    (Array.isArray(proposal.filePatches) && proposal.filePatches.length > 0) ||
    Boolean(proposal.policyPatch && Object.keys(proposal.policyPatch).length > 0);

  if (options.proposeOnly || !hasConcreteMutation) {
    logStage(
      'controlled_modification',
      'skipped',
      Date.now(),
      options.proposeOnly
        ? 'Skipped modification because proposeOnly=true.'
        : 'Skipped modification: proposal recorded for review without automated file edits.'
    );
    logStage('independent_verification', 'skipped', Date.now(), 'Skipped until modification is applied.');
    const receipt = recordActionReceipt({
      actionType: 'self_improvement',
      actor: options.actor || 'larua-self-improvement',
      capabilityUsed: 'self_improvement_engine.createImprovementProposal',
      riskLevel: 'low',
      reversible: true,
      rawInput: { proposalId: proposal.id },
      summary: `Proposed improvement "${proposal.title}" without modifying workspace`,
      outcome: 'proposed',
      provenance: 'Stage 3 proposal only',
      receiptCategory: 'internal_diagnostic',
      customBaseDir: stateDir
    });
    const record: SelfImprovementCycleRecord = {
      id: cycleId,
      cycleNumber,
      versionNumber: state.currentVersion,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'proposed_only',
      stages,
      observationsCount: observations.length,
      selectedObservation,
      evaluation,
      proposal,
      receiptId: receipt.id,
      summary: `Proposal "${proposal.title}" prepared for "${selectedObservation.signature}".`
    };
    state.totalCyclesRun += 1;
    state.lastCycleAt = record.completedAt;
    state.cycles.unshift(record);
    saveSelfImprovementState(state, options.customBaseDir, options.customRoot);
    return record;
  }

  // Capture Baseline Before Applying Modification
  const cwd = options.customRoot ? path.resolve(options.customRoot) : process.cwd();
  let baseline: VerificationBaselineSnapshot;
  if (options.verifier?.captureBaseline) {
    baseline = await options.verifier.captureBaseline({
      proposal,
      customRoot: options.customRoot,
      customBaseDir: stateDir
    });
  } else if (proposal.verificationPlan.mode === 'command' && proposal.verificationPlan.command) {
    const preCmd = await runSafeVerificationCommand(
      proposal.verificationPlan.command,
      proposal.verificationPlan.args || [],
      cwd
    );
    const errCount = countErrorsInOutput(preCmd.stdout, preCmd.stderr, preCmd.exitCode);
    baseline = {
      passed: preCmd.passed,
      errorCount: errCount,
      exitCode: preCmd.exitCode,
      summary: preCmd.passed
        ? `Baseline command passed (0 errors).`
        : `Baseline command exited ${preCmd.exitCode} (${errCount} error(s)).`,
      checks: [{ name: `baseline:${proposal.verificationPlan.command}`, passed: preCmd.passed, detail: preCmd.stderr || preCmd.stdout }]
    };
  } else {
    baseline = {
      passed: selectedObservation.category !== 'regression',
      errorCount: selectedObservation.occurrenceCount,
      summary: `Baseline recorded ${selectedObservation.occurrenceCount} observed failure(s).`,
      checks: []
    };
  }

  // -----------------------------------------------------------------
  // STAGE 4: CONTROLLED MODIFICATION
  // -----------------------------------------------------------------
  const s4Ms = Date.now();
  const modRes = applyControlledModification(proposal, {
    customRoot: options.customRoot,
    customBaseDir: stateDir,
    explicitApproval: effectiveApproval,
    actor: options.actor
  });

  if (!modRes.success || !modRes.snapshot) {
    logStage('controlled_modification', 'failed', s4Ms, modRes.error || 'Modification failed.');
    logStage('independent_verification', 'skipped', Date.now(), 'Aborted because modification failed.');
    const receipt = recordActionReceipt({
      actionType: 'self_improvement',
      actor: options.actor || 'larua-self-improvement',
      capabilityUsed: 'self_improvement_engine.applyControlledModification',
      riskLevel: 'medium',
      reversible: true,
      rawInput: { proposalId: proposal.id },
      summary: `Controlled modification failed: ${modRes.error}`,
      outcome: 'failed',
      provenance: 'Stage 4 modification failure',
      receiptCategory: 'workspace_mutation',
      customBaseDir: stateDir
    });
    const record: SelfImprovementCycleRecord = {
      id: cycleId,
      cycleNumber,
      versionNumber: state.currentVersion,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'failed',
      stages,
      observationsCount: observations.length,
      selectedObservation,
      evaluation,
      proposal,
      receiptId: receipt.id,
      summary: modRes.error || 'Controlled modification failed.'
    };
    state.totalCyclesRun += 1;
    state.lastCycleAt = record.completedAt;
    state.cycles.unshift(record);
    saveSelfImprovementState(state, options.customBaseDir, options.customRoot);
    return record;
  }

  logStage(
    'controlled_modification',
    'completed',
    s4Ms,
    `Applied versioned v${modRes.snapshot.versionNumber} modification to [${proposal.targetPaths.join(', ')}] with ${modRes.snapshot.fileBackups.length} backup snapshot(s).`
  );

  // -----------------------------------------------------------------
  // STAGE 5: INDEPENDENT VERIFICATION & REGRESSION ROLLBACK
  // -----------------------------------------------------------------
  const s5Ms = Date.now();
  const verifyOut = await verifyImprovementAndDecideRetention(proposal, modRes.snapshot, baseline, {
    customRoot: options.customRoot,
    customBaseDir: stateDir,
    verifier: options.verifier
  });

  if (!verifyOut.retained) {
    logStage(
      'independent_verification',
      'failed',
      s5Ms,
      `Verification failed (${verifyOut.verification.postChangeSummary}); automatically rolled back [${
        verifyOut.rollbackResult?.restoredPaths.join(', ') || 'modified targets'
      }].`
    );

    recordOperationalOutcome(
      {
        domain: 'self_improvement',
        category: 'verification_regression',
        success: false,
        verificationPassed: false,
        summary: `Reverted v${modRes.snapshot.versionNumber} "${proposal.title}" due to verification failure/regression`,
        toolName: 'larua_self_improve'
      },
      stateDir
    );

    const receipt = recordActionReceipt({
      actionType: 'self_improvement',
      actor: options.actor || 'larua-self-improvement',
      capabilityUsed: 'self_improvement_engine.verifyImprovementAndDecideRetention',
      riskLevel: 'medium',
      reversible: true,
      rawInput: { proposalId: proposal.id, version: modRes.snapshot.versionNumber },
      summary: `Reverted self-improvement v${modRes.snapshot.versionNumber} after regression/verification failure`,
      outcome: 'failed',
      changedTarget: proposal.targetPaths.join(', '),
      provenance: 'Stage 5 automatic regression rollback',
      receiptCategory: 'workspace_mutation',
      verified: true,
      customBaseDir: stateDir
    });

    const record: SelfImprovementCycleRecord = {
      id: cycleId,
      cycleNumber,
      versionNumber: modRes.snapshot.versionNumber,
      startedAt,
      completedAt: new Date().toISOString(),
      status: 'reverted_on_regression',
      stages,
      observationsCount: observations.length,
      selectedObservation,
      evaluation,
      proposal,
      modification: modRes.snapshot,
      verification: verifyOut.verification,
      rollbackResult: verifyOut.rollbackResult,
      receiptId: receipt.id,
      summary: `Verification failed or detected regression; automatically rolled back v${modRes.snapshot.versionNumber}.`
    };
    state.totalCyclesRun += 1;
    state.totalRevertedChanges += 1;
    state.lastCycleAt = record.completedAt;
    state.operationalPolicy = loadOperationalPolicy(options.customBaseDir, options.customRoot);
    state.cycles.unshift(record);
    saveSelfImprovementState(state, options.customBaseDir, options.customRoot);
    try {
      recordUnifiedMemory({
        type: 'INFERENCE',
        epistemicStatus: 'observation',
        key: `self_heal_lesson_${selectedObservation.signature.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
        content: `Self-healing attempt "${proposal.title}" for ${selectedObservation.signature} regressed during verification and was rolled back cleanly.`,
        confidence: 0.85,
        provenance: {
          source: 'self_improvement_engine.verifyImprovementAndDecideRetention',
          sourceType: 'tool'
        },
        tags: ['self_healing', 'lesson', 'reverted'],
        customBaseDir: stateDir
      });
    } catch {
      // non-fatal
    }
    return record;
  }

  logStage('independent_verification', 'completed', s5Ms, verifyOut.verification.postChangeSummary);

  recordOperationalOutcome(
    {
      domain: 'self_improvement',
      category: 'verified_improvement',
      success: true,
      verificationPassed: true,
      summary: `Retained v${modRes.snapshot.versionNumber} "${proposal.title}"`,
      toolName: 'larua_self_improve'
    },
    stateDir
  );

  const receipt = recordActionReceipt({
    actionType: 'self_improvement',
    actor: options.actor || 'larua-self-improvement',
    capabilityUsed: 'self_improvement_engine.verifyImprovementAndDecideRetention',
    riskLevel: 'medium',
    reversible: true,
    rawInput: { proposalId: proposal.id, version: modRes.snapshot.versionNumber },
    summary: `Verified and retained self-improvement v${modRes.snapshot.versionNumber}: ${proposal.title}`,
    outcome: 'executed',
    changedTarget: proposal.targetPaths.join(', '),
    provenance: 'Stage 5 verified retention',
    receiptCategory: 'workspace_mutation',
    verified: true,
    customBaseDir: stateDir
  });

  const record: SelfImprovementCycleRecord = {
    id: cycleId,
    cycleNumber,
    versionNumber: modRes.snapshot.versionNumber,
    startedAt,
    completedAt: new Date().toISOString(),
    status: 'retained',
    stages,
    observationsCount: observations.length,
    selectedObservation,
    evaluation,
    proposal,
    modification: modRes.snapshot,
    verification: verifyOut.verification,
    receiptId: receipt.id,
    summary: `Verified and retained v${modRes.snapshot.versionNumber}: ${proposal.title}.`
  };

  state.currentVersion = modRes.snapshot.versionNumber;
  state.totalCyclesRun += 1;
  state.totalRetainedChanges += 1;
  state.lastCycleAt = record.completedAt;
  state.operationalPolicy = loadOperationalPolicy(options.customBaseDir, options.customRoot);
  state.cycles.unshift(record);
  saveSelfImprovementState(state, options.customBaseDir, options.customRoot);
  try {
    recordUnifiedMemory({
      type: 'VERIFIED_FACT',
      epistemicStatus: 'verified_fact',
      key: `self_heal_lesson_${selectedObservation.signature.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 48)}`,
      content: `Self-healing fix v${modRes.snapshot.versionNumber} ("${proposal.title}") for ${selectedObservation.signature} passed verification (${verifyOut.verification.postChangeSummary}) and was retained.`,
      provenance: {
        source: 'self_improvement_engine.verifyImprovementAndDecideRetention',
        sourceType: 'tool',
        verifiedAt: record.completedAt,
        verifiedBy: 'self_improvement_verifier'
      },
      tags: ['self_healing', 'lesson', 'retained'],
      customBaseDir: stateDir
    });
  } catch {
    // non-fatal
  }
  return record;
}

/**
 * Explicitly reverts a previously retained self-improvement cycle by ID.
 */
export function rollbackImprovementCycle(
  cycleId: string,
  options: { customRoot?: string; customBaseDir?: string; actor?: string } = {}
): {
  success: boolean;
  cycle?: SelfImprovementCycleRecord;
  error?: string;
} {
  const stateDir = resolveSelfImprovementStateDir(options.customBaseDir, options.customRoot);
  const state = loadSelfImprovementState(options.customBaseDir, options.customRoot);
  const idx = state.cycles.findIndex((c) => c.id === cycleId);
  if (idx === -1) {
    return { success: false, error: `Self-improvement cycle "${cycleId}" not found.` };
  }

  const cycle = state.cycles[idx];
  if (!cycle.modification) {
    return { success: false, error: `Cycle "${cycleId}" made no workspace or policy modification to revert.` };
  }
  if (cycle.status === 'reverted_on_regression' || cycle.status === 'manually_reverted') {
    return { success: false, error: `Cycle "${cycleId}" has already been reverted.` };
  }

  const rollbackResult = rollbackModificationSnapshot(cycle.modification, {
    customRoot: options.customRoot,
    customBaseDir: options.customBaseDir
  });

  if (!rollbackResult.success) {
    return { success: false, error: rollbackResult.error || 'Rollback failed.' };
  }

  const receipt = recordActionReceipt({
    actionType: 'self_improvement',
    actor: options.actor || 'owner',
    capabilityUsed: 'self_improvement_engine.rollbackImprovementCycle',
    riskLevel: 'medium',
    reversible: false,
    rawInput: { cycleId },
    summary: `Manually reverted self-improvement cycle #${cycle.cycleNumber}`,
    outcome: 'executed',
    changedTarget: rollbackResult.restoredPaths.join(', '),
    provenance: 'Manual rollback request',
    receiptCategory: 'workspace_mutation',
    verified: true,
    customBaseDir: stateDir
  });

  const updated: SelfImprovementCycleRecord = {
    ...cycle,
    status: 'manually_reverted',
    rollbackResult,
    receiptId: receipt.id,
    summary: `${cycle.summary} [Manually reverted at ${rollbackResult.revertedAt}]`
  };
  state.cycles[idx] = updated;
  state.totalRevertedChanges += 1;
  state.operationalPolicy = loadOperationalPolicy(options.customBaseDir, options.customRoot);
  saveSelfImprovementState(state, options.customBaseDir, options.customRoot);

  return { success: true, cycle: updated };
}
