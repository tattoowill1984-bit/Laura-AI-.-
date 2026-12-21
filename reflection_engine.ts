import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ActionReceipt } from './src/types.js';

const DEFAULT_STORAGE_DIR = path.join(process.cwd(), '.sovereign_state');
const REFLECTIONS_FILENAME = 'turn_reflections.json';
const MAX_REFLECTIONS = 50;

export interface TurnReflectionEntry {
  id: string;
  timestamp: string;
  promptExcerpt: string;
  requestedEngine: string;
  actualEngine: string;
  usedFallback: boolean;
  streamedSuccessfully: boolean;
  latencyMs: number;
  qualityStatus: 'optimal' | 'degraded_fallback' | 'error_recovered' | 'blocked';
  toolsExecuted: string[];
  toolsFailed: string[];
  contradictionProtocol?: string;
  recognizedIssues: string[];
  improvementDirective: string;
}

export interface EvaluateTurnReflectionInput {
  prompt: string;
  requestedEngine: string;
  actualEngine: string;
  streamedSuccessfully: boolean;
  latencyMs: number;
  toolsUsed: string[];
  receipts: ActionReceipt[];
  blockedOrUnavailable: string[];
  claimDiscrepancies?: string[];
  dialecticalProtocolUsed?: string;
  customStorageDir?: string;
}

function getReflectionsPath(customStorageDir?: string): string {
  const base = customStorageDir || DEFAULT_STORAGE_DIR;
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  return path.join(base, REFLECTIONS_FILENAME);
}

export function loadTurnReflections(customStorageDir?: string): TurnReflectionEntry[] {
  const filePath = getReflectionsPath(customStorageDir);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveTurnReflections(entries: TurnReflectionEntry[], customStorageDir?: string): void {
  const filePath = getReflectionsPath(customStorageDir);
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(entries.slice(0, MAX_REFLECTIONS), null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function evaluateAndRecordTurnReflection(input: EvaluateTurnReflectionInput): TurnReflectionEntry {
  const toolsFailed = input.receipts
    .filter((r) => r.outcome === 'failed' || r.outcome === 'blocked')
    .map((r) => `${r.capabilityUsed}: ${r.reasonIfBlocked || r.summary}`);

  const toolsExecuted = input.receipts
    .filter((r) => r.outcome === 'executed')
    .map((r) => r.capabilityUsed);

  const usedFallback =
    Boolean(input.actualEngine) &&
    Boolean(input.requestedEngine) &&
    input.actualEngine !== input.requestedEngine;

  const recognizedIssues: string[] = [];
  for (const b of input.blockedOrUnavailable) {
    if (b && !recognizedIssues.includes(b)) {
      recognizedIssues.push(b);
    }
  }
  for (const f of toolsFailed) {
    if (!recognizedIssues.includes(f)) {
      recognizedIssues.push(`Tool issue — ${f}`);
    }
  }
  if (usedFallback) {
    recognizedIssues.push(
      `Primary engine [${input.requestedEngine}] did not fulfill turn; fell back to [${input.actualEngine}].`
    );
  }
  if (Array.isArray(input.claimDiscrepancies)) {
    for (const c of input.claimDiscrepancies) {
      if (c && !recognizedIssues.includes(c)) {
        recognizedIssues.push(`Unverified runtime claim — ${c}`);
      }
    }
  }
  if (!input.streamedSuccessfully) {
    recognizedIssues.push('Response stream failed to deliver output.');
  }

  let qualityStatus: TurnReflectionEntry['qualityStatus'] = 'optimal';
  if (!input.streamedSuccessfully) {
    qualityStatus = 'blocked';
  } else if (toolsFailed.length > 0 || (input.claimDiscrepancies && input.claimDiscrepancies.length > 0)) {
    qualityStatus = 'error_recovered';
  } else if (usedFallback || input.blockedOrUnavailable.length > 0) {
    qualityStatus = 'degraded_fallback';
  }

  // Formulate concrete decision improvement for subsequent turns
  let improvementDirective =
    'Continue verifying facts against live tool/memory provenance before answering.';
  if (!input.streamedSuccessfully) {
    improvementDirective =
      'Previous turn failed to stream; verify engine availability and return explicit diagnostic status immediately.';
  } else if (input.claimDiscrepancies && input.claimDiscrepancies.length > 0) {
    improvementDirective =
      'Previous turn contained an unverified runtime execution claim; only state tools, searches, files, or memories executed when backed by live ActionReceipts.';
  } else if (toolsFailed.length > 0) {
    const joinedFailures = toolsFailed.join(' | ');
    if (/GMAIL_AUTH_REQUIRED|Google.*sign in/i.test(joinedFailures)) {
      improvementDirective =
        'Gmail operation failed due to missing Google OAuth session token; prompt user to Sign in with Google before attempting email reads or sends.';
    } else if (/UNCONFIGURED_SMS_PROVIDER|TELEGRAM_NOT_CONFIGURED|ANDROID_COMPANION_NOT_PAIRED/i.test(joinedFailures)) {
      improvementDirective =
        'SMS/messaging transport is not configured (pair an Android companion phone or configure Telegram Bot); state the exact missing configuration instead of retrying or claiming delivery.';
    } else if (/JUDGMENT_/i.test(joinedFailures)) {
      improvementDirective =
        'Pre-action judgment declined or deferred an external communication; respect privacy, recipient clarity, and timing constraints before retrying.';
    } else {
      improvementDirective = `Avoid repeating failed tool path (${toolsFailed[0].slice(0, 100)}); validate arguments/authorization scope before invoking tools.`;
    }
  } else if (usedFallback) {
    const quotaHit = recognizedIssues.some((i) => /quota|429|rate-limit/i.test(i));
    const unavailableHit = recognizedIssues.some((i) => /503|high demand|UNAVAILABLE/i.test(i));
    if (quotaHit) {
      improvementDirective =
        'Cloud primary hit quota rate-limit; prefer concise prompts and deterministic/local tools where possible until quota resets.';
    } else if (unavailableHit) {
      improvementDirective =
        'Cloud fallback experienced transient 503 high demand; expect automatic backoff retry or local synthesis when upstream spikes.';
    } else {
      improvementDirective = `Fallback [${input.actualEngine}] answered instead of [${input.requestedEngine}]; state actual tool/reasoning limitations honestly.`;
    }
  } else if (input.dialecticalProtocolUsed) {
    improvementDirective = `Contradiction resolved using [${input.dialecticalProtocolUsed}]; keep competing evidence preserved without averaging.`;
  }

  const entry: TurnReflectionEntry = {
    id: `trefl_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    promptExcerpt: (input.prompt || '').trim().slice(0, 120),
    requestedEngine: input.requestedEngine,
    actualEngine: input.actualEngine,
    usedFallback,
    streamedSuccessfully: input.streamedSuccessfully,
    latencyMs: input.latencyMs,
    qualityStatus,
    toolsExecuted: Array.from(new Set(toolsExecuted)),
    toolsFailed,
    contradictionProtocol: input.dialecticalProtocolUsed,
    recognizedIssues: recognizedIssues.slice(0, 6),
    improvementDirective
  };

  const existing = loadTurnReflections(input.customStorageDir);
  existing.unshift(entry);
  saveTurnReflections(existing, input.customStorageDir);
  return entry;
}

export function getRecentReflections(limit = 10, customStorageDir?: string): TurnReflectionEntry[] {
  return loadTurnReflections(customStorageDir).slice(0, limit);
}

export function buildReflectionPromptContext(limit = 4, customStorageDir?: string): string {
  const recent = getRecentReflections(limit, customStorageDir);
  const patterns = summarizeToolOutcomePatterns({ customStorageDir, maxPatterns: 4 });

  if (recent.length === 0 && patterns.length === 0) {
    return '[POST-TURN REFLECTION & ERROR LEARNING]\n- No prior turn errors recorded yet; verify claims against live tools and memory.\n[END REFLECTION]';
  }

  const lines = ['[POST-TURN REFLECTION & ERROR LEARNING — Apply to Current Turn]'];
  for (const r of recent) {
    const issuesPart = r.recognizedIssues.length > 0 ? `Issues: ${r.recognizedIssues[0]}` : 'No errors';
    lines.push(
      `- [${r.qualityStatus.toUpperCase()} @ ${r.timestamp}] Engine: ${r.actualEngine} | ${issuesPart} -> Adjustment: ${r.improvementDirective}`
    );
  }
  if (patterns.length > 0) {
    lines.push('[OPERATIONAL OUTCOME LESSONS — Active Tool/Verification Signals]');
    for (const p of patterns) {
      const uncertaintyPart = p.latestUncertainty ? ` | Uncertainty: ${p.latestUncertainty}` : '';
      const recoveryPart = p.recoveryStatus && p.recoveryStatus !== 'none' ? ` | Recovery: ${p.recoveryStatus}` : '';
      lines.push(
        `- [${p.toolName}] ${p.failureCount} failed / ${p.unverifiedCount} unverified (of ${p.totalCount} recent) | Latest: ${p.latestFailureReason}${uncertaintyPart}${recoveryPart} -> Adjustment: ${p.recommendedAdjustment}`
      );
    }
  }
  lines.push('[END REFLECTION]');
  return lines.join('\n');
}

export type OutcomeRecoveryStatus =
  | 'none'
  | 'awaiting_repair'
  | 'awaiting_user_direction'
  | 'auto_adjusted'
  | 'resolved';

export interface OperationalOutcomeRecord {
  id: string;
  timestamp: string;
  domain: string;
  category: string;
  success: boolean;
  verificationPassed: boolean;
  summary: string;
  toolName?: string;
  failedStep?: string;
  failureReason?: string;
  provenance?: string;
  uncertainty?: string;
  recoveryStatus?: OutcomeRecoveryStatus;
}

export interface ToolOutcomePattern {
  toolName: string;
  totalCount: number;
  failureCount: number;
  unverifiedCount: number;
  latestTimestamp: string;
  latestFailureReason: string;
  latestUncertainty?: string;
  recoveryStatus?: OutcomeRecoveryStatus;
  needsAdjustment: boolean;
  recommendedAdjustment: string;
}

const OUTCOMES_FILENAME = 'operational_outcomes.json';
const MAX_OUTCOMES = 100;

export function loadOperationalOutcomes(customStorageDir?: string): OperationalOutcomeRecord[] {
  const base = customStorageDir || DEFAULT_STORAGE_DIR;
  const filePath = path.join(base, OUTCOMES_FILENAME);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function summarizeToolOutcomePatterns(options: {
  customStorageDir?: string;
  windowSize?: number;
  maxPatterns?: number;
} = {}): ToolOutcomePattern[] {
  const windowSize = Math.max(1, options.windowSize ?? 40);
  const maxPatterns = Math.max(1, options.maxPatterns ?? 6);
  const recent = loadOperationalOutcomes(options.customStorageDir).slice(0, windowSize);

  const buckets = new Map<
    string,
    {
      total: number;
      failures: number;
      unverified: number;
      latestTs: string;
      latestReason: string;
      latestUncertainty?: string;
      latestRecovery?: OutcomeRecoveryStatus;
    }
  >();

  for (const rec of recent) {
    const key = (rec.toolName || rec.domain || 'runtime').trim();
    if (!key || key === 'self_improvement') continue;
    const isFail = !rec.success;
    const isUnverified = rec.success && !rec.verificationPassed;
    const existing = buckets.get(key) || {
      total: 0,
      failures: 0,
      unverified: 0,
      latestTs: rec.timestamp,
      latestReason: ''
    };
    existing.total += 1;
    if (isFail) existing.failures += 1;
    if (isUnverified) existing.unverified += 1;
    if ((isFail || isUnverified) && !existing.latestReason) {
      existing.latestTs = rec.timestamp;
      existing.latestReason = (rec.failureReason || rec.summary || 'unverified outcome').slice(0, 180);
      existing.latestUncertainty = rec.uncertainty;
      existing.latestRecovery = rec.recoveryStatus || (isFail ? 'awaiting_repair' : 'awaiting_repair');
    }
    buckets.set(key, existing);
  }

  const patterns: ToolOutcomePattern[] = [];
  for (const [toolName, b] of buckets.entries()) {
    const issueCount = b.failures + b.unverified;
    if (issueCount === 0) continue;
    const needsAdjustment = b.failures >= 2 || b.unverified >= 1 || issueCount / b.total >= 0.5;
    let recommendedAdjustment = `Verify ${toolName} inputs and concrete output evidence before reporting completion.`;
    if (b.unverified > 0) {
      recommendedAdjustment = `Previous ${toolName} result lacked verifiable evidence; inspect returned fields explicitly and disclose uncertainty if incomplete.`;
    } else if (/GMAIL_AUTH|sign in|oauth/i.test(b.latestReason)) {
      recommendedAdjustment = `Do not retry ${toolName} until Google OAuth session is connected; state the auth limitation clearly.`;
    } else if (/UNCONFIGURED_SMS|TELEGRAM_NOT_CONFIGURED|ANDROID_COMPANION_NOT_PAIRED/i.test(b.latestReason)) {
      recommendedAdjustment = `Messaging transport is unconfigured for ${toolName}; explain the missing bridge instead of retrying.`;
    } else if (b.failures >= 2) {
      recommendedAdjustment = `${toolName} failed repeatedly (${b.failures}x); validate preconditions or pick an authorized alternative before retrying.`;
    }

    patterns.push({
      toolName,
      totalCount: b.total,
      failureCount: b.failures,
      unverifiedCount: b.unverified,
      latestTimestamp: b.latestTs,
      latestFailureReason: b.latestReason,
      ...(b.latestUncertainty ? { latestUncertainty: b.latestUncertainty } : {}),
      ...(b.latestRecovery ? { recoveryStatus: b.latestRecovery } : {}),
      needsAdjustment,
      recommendedAdjustment
    });
  }

  return patterns
    .sort((a, b) => {
      const scoreA = a.failureCount * 2 + a.unverifiedCount * 2;
      const scoreB = b.failureCount * 2 + b.unverifiedCount * 2;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return (Date.parse(b.latestTimestamp) || 0) - (Date.parse(a.latestTimestamp) || 0);
    })
    .slice(0, maxPatterns);
}

export function shouldAdjustToolApproach(
  toolName: string,
  customStorageDir?: string
): { adjust: boolean; pattern: ToolOutcomePattern | null } {
  const normalized = String(toolName || '').trim();
  const patterns = summarizeToolOutcomePatterns({ customStorageDir, maxPatterns: 20 });
  const match = patterns.find((p) => p.toolName === normalized) || null;
  return {
    adjust: Boolean(match?.needsAdjustment),
    pattern: match
  };
}

export function recordOperationalOutcome(
  input: {
    domain: string;
    category: string;
    success: boolean;
    verificationPassed: boolean;
    summary: string;
    toolName?: string;
    failedStep?: string;
    failureReason?: string;
    provenance?: string;
    uncertainty?: string;
    recoveryStatus?: OutcomeRecoveryStatus;
  },
  customStorageDir?: string
): OperationalOutcomeRecord {
  const base = customStorageDir || DEFAULT_STORAGE_DIR;
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  const filePath = path.join(base, OUTCOMES_FILENAME);
  const existing = loadOperationalOutcomes(customStorageDir);

  const record: OperationalOutcomeRecord = {
    id: `out_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    domain: input.domain,
    category: input.category,
    success: Boolean(input.success),
    verificationPassed: Boolean(input.verificationPassed),
    summary: String(input.summary || '').slice(0, 320),
    ...(input.toolName ? { toolName: input.toolName } : {}),
    ...(input.failedStep ? { failedStep: String(input.failedStep).slice(0, 120) } : {}),
    ...(input.failureReason ? { failureReason: String(input.failureReason).slice(0, 240) } : {}),
    ...(input.provenance ? { provenance: String(input.provenance).slice(0, 160) } : {}),
    ...(input.uncertainty ? { uncertainty: String(input.uncertainty).slice(0, 240) } : {}),
    ...(input.recoveryStatus ? { recoveryStatus: input.recoveryStatus } : {})
  };

  existing.unshift(record);
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(existing.slice(0, MAX_OUTCOMES), null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return record;
}

export interface SessionCatchUpBrief {
  hasNotableState: boolean;
  generatedAt: string;
  sinceIso: string;
  citationsCount: number;
  lines: string[];
  promptBlock: string;
}

function readJsonArraySafe<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Generates a concise, citation-backed working brief directly from immutable
 * ground-truth rows (provider_requests, operational_outcomes, runtime_queue,
 * action_receipts) — never from rolling summaries of summaries.
 */
export function buildSessionCatchUpBrief(options: {
  sinceIso?: string;
  nowMs?: number;
  customStorageDir?: string;
  maxItemsPerSection?: number;
} = {}): SessionCatchUpBrief {
  const nowMs = options.nowMs ?? Date.now();
  const baseDir = options.customStorageDir || DEFAULT_STORAGE_DIR;
  const maxPerSection = Math.max(1, Math.min(options.maxItemsPerSection ?? 3, 8));
  const sinceMs =
    options.sinceIso && Number.isFinite(Date.parse(options.sinceIso))
      ? Date.parse(options.sinceIso)
      : nowMs - 24 * 60 * 60 * 1000;
  const sinceIso = new Date(sinceMs).toISOString();

  const lines: string[] = [];
  let citationsCount = 0;

  // 1. Active provider blockers (daily quota lock, auth error, recent rate limit)
  const providerReqs = readJsonArraySafe<{
    id: string;
    timestamp: string;
    providerId: string;
    modelName: string;
    status: string;
    errorMessage?: string;
  }>(path.join(baseDir, 'provider_requests.json'));
  const seenModels = new Set<string>();
  const blockerLines: string[] = [];
  for (const r of providerReqs) {
    const key = `${r.providerId}:${r.modelName}`;
    if (seenModels.has(key)) continue;
    seenModels.add(key);
    const tsMs = Date.parse(r.timestamp) || 0;
    const isFresh =
      (r.status === 'daily_quota_locked' && nowMs - tsMs <= 6 * 60 * 60 * 1000) ||
      (r.status === 'auth_error' && nowMs - tsMs <= 30 * 60 * 1000) ||
      (r.status === 'rate_limited' && nowMs - tsMs <= 5 * 60 * 1000);
    if (isFresh && blockerLines.length < maxPerSection) {
      blockerLines.push(
        `- Provider blocker [${r.id}]: ${r.providerId}/${r.modelName} is ${r.status} (${(r.errorMessage || '').slice(0, 120)})`
      );
      citationsCount += 1;
    }
  }
  lines.push(...blockerLines);

  // 2. Background work awaiting credentials, quota, or user decision
  const queueItems = readJsonArraySafe<{
    id: string;
    kind: string;
    status: string;
    recoveryStrategy?: string;
    lastError?: string;
    updatedAt: string;
  }>(path.join(baseDir, 'runtime_queue.json'));
  const blockedQueue = queueItems
    .filter(
      (q) =>
        q.recoveryStrategy === 'needs_credentials' ||
        q.recoveryStrategy === 'needs_user_decision' ||
        q.recoveryStrategy === 'retry_later_quota'
    )
    .filter((q) => (Date.parse(q.updatedAt) || 0) >= sinceMs)
    .slice(0, maxPerSection);
  for (const q of blockedQueue) {
    lines.push(
      `- Background work [${q.id}] (${q.kind}) status=${q.status} strategy=${q.recoveryStrategy}: ${(q.lastError || '').slice(0, 120)}`
    );
    citationsCount += 1;
  }

  // 3. Unverified or failed operational outcomes since last session
  const outcomes = loadOperationalOutcomes(options.customStorageDir)
    .filter((o) => (!o.success || !o.verificationPassed) && (Date.parse(o.timestamp) || 0) >= sinceMs)
    .slice(0, maxPerSection);
  for (const o of outcomes) {
    lines.push(
      `- Outcome [${o.id}] (${o.toolName || o.domain}): ${o.success ? 'unverified' : 'failed'} — ${(o.failureReason || o.summary).slice(0, 130)}`
    );
    citationsCount += 1;
  }

  // 4. Recent verified external/workspace receipts since last session
  const receipts = readJsonArraySafe<{
    id: string;
    timestamp: string;
    actionType: string;
    capabilityUsed: string;
    outcome: string;
    verified?: boolean;
    summary: string;
  }>(path.join(baseDir, 'action_receipts.json'))
    .filter(
      (r) =>
        r.outcome === 'executed' &&
        r.verified !== false &&
        (Date.parse(r.timestamp) || 0) >= sinceMs &&
        r.actionType !== 'autonomous_learning'
    )
    .slice(0, maxPerSection);
  for (const r of receipts) {
    lines.push(`- Verified action [${r.id}] (${r.capabilityUsed}): ${r.summary.slice(0, 120)}`);
    citationsCount += 1;
  }

  const generatedAt = new Date(nowMs).toISOString();
  const hasNotableState = lines.length > 0;
  const promptBlock = hasNotableState
    ? [
        `[SESSION CATCH-UP BRIEF — Cited from Immutable Records since ${sinceIso}]`,
        ...lines,
        '[END SESSION CATCH-UP BRIEF]'
      ].join('\n')
    : '[SESSION CATCH-UP BRIEF]\n- No active provider locks, failed outcomes, or blocked background work recorded.\n[END SESSION CATCH-UP BRIEF]';

  return {
    hasNotableState,
    generatedAt,
    sinceIso,
    citationsCount,
    lines,
    promptBlock
  };
}

