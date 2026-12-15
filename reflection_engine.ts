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
  if (recent.length === 0) {
    return '[POST-TURN REFLECTION & ERROR LEARNING]\n- No prior turn errors recorded yet; verify claims against live tools and memory.\n[END REFLECTION]';
  }

  const lines = ['[POST-TURN REFLECTION & ERROR LEARNING — Apply to Current Turn]'];
  for (const r of recent) {
    const issuesPart = r.recognizedIssues.length > 0 ? `Issues: ${r.recognizedIssues[0]}` : 'No errors';
    lines.push(
      `- [${r.qualityStatus.toUpperCase()} @ ${r.timestamp}] Engine: ${r.actualEngine} | ${issuesPart} -> Adjustment: ${r.improvementDirective}`
    );
  }
  lines.push('[END REFLECTION]');
  return lines.join('\n');
}

export interface OperationalOutcomeRecord {
  id: string;
  timestamp: string;
  domain: string;
  category: string;
  success: boolean;
  verificationPassed: boolean;
  summary: string;
  toolName?: string;
}

const OUTCOMES_FILENAME = 'operational_outcomes.json';
const MAX_OUTCOMES = 100;

export function recordOperationalOutcome(
  input: {
    domain: string;
    category: string;
    success: boolean;
    verificationPassed: boolean;
    summary: string;
    toolName?: string;
  },
  customStorageDir?: string
): OperationalOutcomeRecord {
  const base = customStorageDir || DEFAULT_STORAGE_DIR;
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  const filePath = path.join(base, OUTCOMES_FILENAME);
  let existing: OperationalOutcomeRecord[] = [];
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) existing = parsed;
    } catch {}
  }

  const record: OperationalOutcomeRecord = {
    id: `out_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    domain: input.domain,
    category: input.category,
    success: Boolean(input.success),
    verificationPassed: Boolean(input.verificationPassed),
    summary: String(input.summary || '').slice(0, 320),
    ...(input.toolName ? { toolName: input.toolName } : {})
  };

  existing.unshift(record);
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(existing.slice(0, MAX_OUTCOMES), null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return record;
}

