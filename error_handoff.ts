import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  consumePersistentRateLimit,
  gatedFetch,
  redactSecrets,
  withNightwatchFileLock
} from './nightwatch/index.js';
import { sendTelegramBotMessage } from './telegram_bridge.js';
import { appendToLedger, getRecentOperationalNotes, getSelfState, selfHealCycle } from './sovereign_spine.js';
import { emitRuntimeEvent } from './assistant_runtime_bus.js';
import { recordUnifiedMemory } from './larua_memory_engine.js';
import {
  applyControlledModification,
  observeOperationalEvidence,
  validateModificationBoundary,
  verifyImprovementAndDecideRetention,
  type SelfImprovementVerifierHook,
  type VerificationBaselineSnapshot
} from './self_improvement_engine.js';
import type { SelfImprovementFilePatch, SelfImprovementProposal } from './src/types.js';

export type ErrorHandoffSource =
  | 'uncaughtException'
  | 'unhandledRejection'
  | 'express_error'
  | 'browser_ui'
  | 'runtime';

export type RecoveryAuthorityTier = 'routine' | 'engineering' | 'critical';

export type RecoveryIncidentStatus =
  | 'detected'
  | 'investigating'
  | 'resolved_routinely'
  | 'contained_critical'
  | 'awaiting_engineering_patch'
  | 'patch_verified_applied'
  | 'patch_reverted_on_failure'
  | 'unconfigured_handoff';

export interface ErrorHandoffInput {
  source: ErrorHandoffSource;
  error: unknown;
  context?: string;
  component?: string;
  stack?: string;
  componentStack?: string;
  url?: string;
  metadata?: Record<string, unknown>;
}

export interface ErrorHandoffResult {
  sent: boolean;
  reason: string;
  signature: string;
  messagePreview: string;
}

export interface RecoveryPatchAttemptRecord {
  patchId: string;
  actor: string;
  patchSummary: string;
  targetPaths: string[];
  applied: boolean;
  verified: boolean;
  rolledBack: boolean;
  error?: string;
  verificationSummary: string;
  appliedAt: string;
}

export interface RecoveryIncidentRecord {
  id: string;
  signature: string;
  source: ErrorHandoffSource;
  authorityTier: RecoveryAuthorityTier;
  status: RecoveryIncidentStatus;
  component: string;
  errorName: string;
  message: string;
  stack: string;
  componentStack?: string;
  context: string;
  url?: string;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt?: string;
  investigation: {
    checkedAt: string;
    matchingPatternCount: number;
    recentLedgerNotesCount: number;
    successAfterLastFailure: boolean;
    priorResolvedSignatureFound: boolean;
    notes: string[];
  };
  routineRecoveryAttempted: boolean;
  routineVerification?: {
    verified: boolean;
    summary: string;
    checkedAt: string;
  };
  externalHandoff: {
    configured: boolean;
    status: 'not_needed' | 'dispatched' | 'unconfigured' | 'failed' | 'rate_limited';
    endpointHost?: string;
    httpStatus?: number;
    dispatchedAt?: string;
    error?: string;
  };
  telegramAlert?: {
    sent: boolean;
    reason: string;
    attemptedAt: string;
  };
  patchHistory: RecoveryPatchAttemptRecord[];
}

export interface AutonomousRecoveryOptions {
  customBaseDir?: string;
  customRoot?: string;
  nowMs?: number;
  skipRuntimeBus?: boolean;
  engineeringEndpointUrl?: string;
  engineeringApiKey?: string;
  allowInsecureLocalEndpointForTest?: boolean;
  fetchFn?: typeof fetch;
  sendTelegramFn?: typeof sendTelegramBotMessage;
  routineRepairFn?: () => Promise<void> | void;
  routineVerifyFn?: () => Promise<{ verified: boolean; summary: string }> | { verified: boolean; summary: string };
}

export interface ApplyIncidentPatchInput {
  incidentId: string;
  actor: string;
  patchSummary: string;
  filePatches: SelfImprovementFilePatch[];
  verificationCommand?: {
    command: string;
    args?: string[];
    expectedCriteria?: string[];
  };
  explicitApproval?: boolean;
  customRoot?: string;
  customBaseDir?: string;
  verifier?: SelfImprovementVerifierHook;
  sendTelegramFn?: typeof sendTelegramBotMessage;
}

export interface ApplyIncidentPatchResult {
  success: boolean;
  statusCode: number;
  incident?: RecoveryIncidentRecord;
  applied: boolean;
  verified: boolean;
  rolledBack: boolean;
  verificationSummary: string;
  error?: string;
}

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const INCIDENTS_FILENAME = 'recovery_incidents.json';
const INCIDENTS_LOCK_NAME = 'recovery_incidents.lock';
const MAX_STORED_INCIDENTS = 200;

const PER_SIGNATURE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const GLOBAL_HOURLY_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const GLOBAL_HOURLY_LIMIT = 5;
const ENGINEERING_DISPATCH_WINDOW_MS = 15 * 60 * 1000;

let telegramSendingGuard = false;
const activeRecoverySignatures = new Set<string>();

function resolveIncidentsStateDir(customBaseDir?: string, customRoot?: string): string {
  if (customBaseDir) return path.resolve(customBaseDir);
  if (customRoot) return path.join(path.resolve(customRoot), '.sovereign_state');
  return DEFAULT_STATE_DIR;
}

function resolveIncidentsFilePath(customBaseDir?: string, customRoot?: string): string {
  return path.join(resolveIncidentsStateDir(customBaseDir, customRoot), INCIDENTS_FILENAME);
}

function resolveIncidentsLockPath(customBaseDir?: string, customRoot?: string): string {
  return path.join(resolveIncidentsStateDir(customBaseDir, customRoot), INCIDENTS_LOCK_NAME);
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function readIncidentsStore(customBaseDir?: string, customRoot?: string): RecoveryIncidentRecord[] {
  const filePath = resolveIncidentsFilePath(customBaseDir, customRoot);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as RecoveryIncidentRecord[]) : [];
  } catch {
    return [];
  }
}

function writeIncidentsStoreAtomic(
  incidents: RecoveryIncidentRecord[],
  customBaseDir?: string,
  customRoot?: string
): void {
  const filePath = resolveIncidentsFilePath(customBaseDir, customRoot);
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(incidents.slice(0, MAX_STORED_INCIDENTS), null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function mutateIncidentsStore<T>(
  fn: (incidents: RecoveryIncidentRecord[]) => { next: RecoveryIncidentRecord[]; result: T },
  customBaseDir?: string,
  customRoot?: string
): T {
  const dir = resolveIncidentsStateDir(customBaseDir, customRoot);
  ensureDir(dir);
  const lockPath = resolveIncidentsLockPath(customBaseDir, customRoot);
  return withNightwatchFileLock(lockPath, () => {
    const current = readIncidentsStore(customBaseDir, customRoot);
    const { next, result } = fn(current);
    writeIncidentsStoreAtomic(next, customBaseDir, customRoot);
    return result;
  });
}

function sanitizeSnippet(raw: string, maxLen: number): string {
  const { redactedText } = redactSecrets(String(raw || ''));
  return redactedText.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, maxLen);
}

function sanitizeStackTrace(error: unknown, explicitStack?: string): string {
  const raw =
    typeof explicitStack === 'string' && explicitStack.trim()
      ? explicitStack
      : error instanceof Error && error.stack
      ? error.stack
      : '';
  if (!raw) return 'unavailable';
  const lines = raw
    .split('\n')
    .slice(0, 14)
    .map((line) => redactSecrets(line).redactedText.trimEnd())
    .filter(Boolean);
  return lines.join('\n').slice(0, 3000) || 'unavailable';
}

function extractTopFrame(error: unknown, explicitStack?: string): string {
  const raw =
    typeof explicitStack === 'string' && explicitStack.trim()
      ? explicitStack
      : error instanceof Error && error.stack
      ? error.stack
      : '';
  if (!raw) return 'unavailable';
  const lines = raw
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean);
  return sanitizeSnippet(lines[0] || raw.split('\n')[0] || 'unavailable', 200);
}

function extractRawMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || 'Error';
  if (typeof error === 'object' && error !== null && 'message' in (error as any)) {
    return String((error as any).message || 'Error');
  }
  return String(error ?? 'Unknown error');
}

function extractErrorName(error: unknown): string {
  if (error instanceof Error) return error.name || 'Error';
  if (typeof error === 'object' && error !== null && 'name' in (error as any)) {
    return sanitizeSnippet(String((error as any).name || 'Error'), 60);
  }
  return 'Error';
}

export function computeErrorHandoffSignature(input: ErrorHandoffInput): string {
  const message = extractRawMessage(input.error);
  const frame = extractTopFrame(input.error, input.stack);
  const basis = `${input.source}|${input.component || ''}|${input.context || ''}|${sanitizeSnippet(message, 120)}|${frame}`;
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 12);
}

export function buildSanitizedErrorHandoffMessage(input: ErrorHandoffInput): {
  signature: string;
  text: string;
} {
  const signature = computeErrorHandoffSignature(input);
  const rawMessage = extractRawMessage(input.error);
  const errorName = extractErrorName(input.error);
  const safeMessage = sanitizeSnippet(rawMessage, 320);
  const safeContext = sanitizeSnippet(input.context || input.component || 'runtime', 120);
  const safeFrame = extractTopFrame(input.error, input.stack);
  const timestamp = new Date().toISOString();

  const text = [
    'LARUA Error Handoff (for your review)',
    `ID: ${signature}`,
    `Time: ${timestamp}`,
    `Source: ${input.source} (${safeContext})`,
    `Error: ${errorName}: ${safeMessage}`,
    `Location: ${safeFrame}`,
    '',
    'To fix safely: paste this into AI Studio labeled "Request from LARUA AI — please double-check everything before changing code."'
  ].join('\n');

  return { signature, text };
}

/**
 * Classifies failures into three authority tiers:
 * - critical: Auth, Nightwatch enforcement, secrets, permissions, destructive deletes -> contain & escalate to owner
 * - routine: Transient network/provider glitches or recoverable UI/runtime blips -> diagnose, repair, independently verify
 * - engineering: Persistent code/component/runtime defects -> investigate & dispatch to external engineering endpoint
 */
export function classifyRecoveryAuthority(input: ErrorHandoffInput): RecoveryAuthorityTier {
  const rawText = [
    input.source,
    input.component || '',
    input.context || '',
    extractErrorName(input.error),
    extractRawMessage(input.error),
    input.stack || (input.error instanceof Error ? input.error.stack || '' : '')
  ]
    .join(' ')
    .toLowerCase();

  const criticalPatterns = [
    /\bnightwatch\b/,
    /owner_auth/,
    /permission_policy_evaluator/,
    /workspace_inspection_policy/,
    /bridge_tokens\.json/,
    /standing_policy\.json/,
    /\.env(?:\b|\.)/,
    /\bsecret_exfil\b/,
    /\bcanary\b/,
    /\blockdown\b/,
    /\bcredential(?:s)?\s+(?:leak|tamper|compromise|exfil)/,
    /\bunauthorized\s+admin|privilege\s+escalation|drop\s+table|rm\s+-rf/
  ];
  if (criticalPatterns.some((rx) => rx.test(rawText))) {
    return 'critical';
  }

  const routinePatterns = [
    /\b(econnreset|etimedout|eai_again|econnaborted|epipe|timed\s*out|socket\s+hang\s+up)\b/,
    /\b(429|502|503|504)\b/,
    /\btransient\b/,
    /\bstale\s+(?:connection|cache|session)\b/,
    /\brecoverable\b/
  ];
  if (routinePatterns.some((rx) => rx.test(rawText))) {
    return 'routine';
  }

  return 'engineering';
}

function isTelegramTransportSelfError(input: ErrorHandoffInput): boolean {
  const lowerMsg = extractRawMessage(input.error).toLowerCase();
  return lowerMsg.includes('api.telegram.org') || lowerMsg.includes('telegram_bot_token');
}

function isTelegramConfiguredInEnv(): boolean {
  return Boolean(
    String(process.env.TELEGRAM_BOT_TOKEN || '').trim() &&
      String(process.env.TELEGRAM_DEFAULT_CHAT_ID || process.env.TELEGRAM_ALLOWED_CHAT_IDS || '').trim()
  );
}

/**
 * Quietly sends a secret-redacted, rate-limited error handoff alert to the owner's
 * allowlisted Telegram chat. Never crashes the server, never loops recursively,
 * and never leaks credentials.
 */
export async function dispatchErrorHandoffToTelegram(
  input: ErrorHandoffInput,
  options: {
    customBaseDir?: string;
    sendFn?: typeof sendTelegramBotMessage;
    nowMs?: number;
    overrideText?: string;
  } = {}
): Promise<ErrorHandoffResult> {
  const built = buildSanitizedErrorHandoffMessage(input);
  const signature = built.signature;
  const text = options.overrideText ? redactSecrets(options.overrideText).redactedText : built.text;

  if (telegramSendingGuard) {
    return { sent: false, reason: 'recursion_guard', signature, messagePreview: text };
  }

  if (isTelegramTransportSelfError(input)) {
    return { sent: false, reason: 'skipped_telegram_self_error', signature, messagePreview: text };
  }

  try {
    const sigLimit = consumePersistentRateLimit({
      key: `handoff:sig:${signature}`,
      limit: 1,
      windowMs: PER_SIGNATURE_WINDOW_MS,
      nowMs: options.nowMs,
      customBaseDir: options.customBaseDir
    });
    if (!sigLimit.allowed) {
      return { sent: false, reason: 'signature_cooldown', signature, messagePreview: text };
    }

    const globalLimit = consumePersistentRateLimit({
      key: 'handoff:global',
      limit: GLOBAL_HOURLY_LIMIT,
      windowMs: GLOBAL_HOURLY_WINDOW_MS,
      nowMs: options.nowMs,
      customBaseDir: options.customBaseDir
    });
    if (!globalLimit.allowed) {
      return { sent: false, reason: 'global_hourly_cap', signature, messagePreview: text };
    }

    telegramSendingGuard = true;
    const sender = options.sendFn || sendTelegramBotMessage;
    const res = await sender({ text, customBaseDir: options.customBaseDir });
    if (!res.ok) {
      return {
        sent: false,
        reason: res.error || `telegram_status_${res.status}`,
        signature,
        messagePreview: text
      };
    }
    return { sent: true, reason: 'sent', signature, messagePreview: text };
  } catch (err: any) {
    return {
      sent: false,
      reason: err?.message || 'dispatch_failed',
      signature,
      messagePreview: text
    };
  } finally {
    telegramSendingGuard = false;
  }
}

export function listRecoveryIncidents(
  options: {
    status?: RecoveryIncidentStatus;
    limit?: number;
    customBaseDir?: string;
    customRoot?: string;
  } = {}
): RecoveryIncidentRecord[] {
  const all = readIncidentsStore(options.customBaseDir, options.customRoot);
  const filtered = options.status ? all.filter((i) => i.status === options.status) : all;
  const limit = Math.max(1, Math.min(options.limit ?? 50, MAX_STORED_INCIDENTS));
  return filtered.slice(0, limit);
}

export function getRecoveryIncidentById(
  incidentId: string,
  options: { customBaseDir?: string; customRoot?: string } = {}
): RecoveryIncidentRecord | null {
  const cleanId = String(incidentId || '').trim();
  if (!cleanId) return null;
  const all = readIncidentsStore(options.customBaseDir, options.customRoot);
  return all.find((i) => i.id === cleanId) || null;
}

function recordRecoveryMemorySafe(
  key: string,
  content: string,
  tags: string[],
  customBaseDir?: string
): void {
  try {
    recordUnifiedMemory({
      key,
      type: 'VERIFIED_FACT',
      content: redactSecrets(content).redactedText.slice(0, 600),
      provenance: {
        source: 'autonomous_recovery',
        sourceType: 'system',
        context: 'Autonomous error recovery verified outcome',
        verifiedAt: new Date().toISOString(),
        verifiedBy: 'larua_recovery'
      },
      tags,
      customBaseDir
    });
  } catch {
    // Non-fatal: recovery telemetry must never break on memory locks
  }
}

function investigateIncident(
  signature: string,
  component: string,
  existingIncidents: RecoveryIncidentRecord[],
  options: { customBaseDir?: string; customRoot?: string }
): RecoveryIncidentRecord['investigation'] {
  const checkedAt = new Date().toISOString();
  const notes: string[] = [];

  let matchingPatternCount = 0;
  let successAfterLastFailure = false;
  try {
    const patterns = observeOperationalEvidence({
      customBaseDir: options.customBaseDir,
      customRoot: options.customRoot
    });
    const compLower = component.toLowerCase();
    const matched = patterns.filter((p) =>
      p.affectedModules.some((m) => m.toLowerCase().includes(compLower) || compLower.includes(m.toLowerCase()))
    );
    matchingPatternCount = matched.length;
    successAfterLastFailure = matched.some((m) => m.successAfterLastFailure);
    if (matched.length > 0) {
      notes.push(
        `Matched ${matched.length} historical operational pattern(s) for component "${component}" (recent recovery signal=${successAfterLastFailure}).`
      );
    }
  } catch {
    notes.push('Operational pattern scan unavailable during isolated investigation.');
  }

  let recentLedgerNotesCount = 0;
  try {
    const opsNotes = getRecentOperationalNotes(10, options.customBaseDir);
    recentLedgerNotesCount = opsNotes.length;
    if (opsNotes.length > 0) {
      notes.push(`Checked ${opsNotes.length} recent operational runtime notes.`);
    }
  } catch {
    // Non-fatal
  }

  const priorResolved = existingIncidents.find(
    (inc) =>
      inc.signature === signature &&
      (inc.status === 'resolved_routinely' || inc.status === 'patch_verified_applied')
  );
  if (priorResolved) {
    notes.push(
      `Signature ${signature} was previously resolved (${priorResolved.status} on ${priorResolved.resolvedAt || priorResolved.lastSeenAt}); recurring occurrence will be tracked.`
    );
  } else {
    notes.push(`No prior verified resolution found for signature ${signature}.`);
  }

  return {
    checkedAt,
    matchingPatternCount,
    recentLedgerNotesCount,
    successAfterLastFailure,
    priorResolvedSignatureFound: Boolean(priorResolved),
    notes
  };
}

async function dispatchIncidentToEngineeringEndpoint(
  incident: RecoveryIncidentRecord,
  options: AutonomousRecoveryOptions
): Promise<RecoveryIncidentRecord['externalHandoff']> {
  const endpointRaw = String(
    options.engineeringEndpointUrl ?? process.env.LARUA_ENGINEERING_ENDPOINT_URL ?? ''
  ).trim();
  const apiKey = String(options.engineeringApiKey ?? process.env.LARUA_ENGINEERING_API_KEY ?? '').trim();

  if (!endpointRaw) {
    return {
      configured: false,
      status: 'unconfigured',
      error: 'LARUA_ENGINEERING_ENDPOINT_URL is not configured.'
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(endpointRaw);
  } catch {
    return {
      configured: false,
      status: 'failed',
      error: 'Invalid LARUA_ENGINEERING_ENDPOINT_URL format.'
    };
  }

  if (parsed.protocol !== 'https:' && !(options.allowInsecureLocalEndpointForTest && parsed.protocol === 'http:')) {
    return {
      configured: true,
      status: 'failed',
      endpointHost: parsed.hostname,
      error: 'External engineering endpoint must use HTTPS.'
    };
  }

  const engRate = consumePersistentRateLimit({
    key: `eng_handoff:${incident.signature}`,
    limit: 1,
    windowMs: ENGINEERING_DISPATCH_WINDOW_MS,
    nowMs: options.nowMs,
    customBaseDir: options.customBaseDir
  });
  if (!engRate.allowed) {
    return {
      configured: true,
      status: 'rate_limited',
      endpointHost: parsed.hostname,
      error: 'Per-signature engineering handoff cooldown active (15 minutes).'
    };
  }

  const payload = {
    protocol: 'larua.engineering_incident.v1',
    incidentId: incident.id,
    signature: incident.signature,
    source: incident.source,
    authorityTier: incident.authorityTier,
    status: incident.status,
    component: incident.component,
    errorName: incident.errorName,
    message: redactSecrets(incident.message).redactedText,
    stack: redactSecrets(incident.stack).redactedText,
    ...(incident.componentStack ? { componentStack: redactSecrets(incident.componentStack).redactedText } : {}),
    context: redactSecrets(incident.context).redactedText,
    occurrences: incident.occurrences,
    firstSeenAt: incident.firstSeenAt,
    lastSeenAt: incident.lastSeenAt,
    investigation: incident.investigation,
    ...(incident.routineVerification ? { routineVerification: incident.routineVerification } : {}),
    bridgeEndpoints: {
      inspectIncidentPath: `/api/bridge/v1/incidents/${incident.id}`,
      submitPatchPath: `/api/bridge/v1/incidents/${incident.id}/patch`
    }
  };

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'LARUA-Autonomous-Recovery/1.0'
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const doFetch = async () => {
      if (options.allowInsecureLocalEndpointForTest && options.fetchFn) {
        return await options.fetchFn(parsed.toString(), {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        });
      }
      return await gatedFetch(
        parsed.toString(),
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        },
        {
          purpose: 'general',
          customBaseDir: options.customBaseDir,
          timeoutMs: 10000,
          fetchFn: options.fetchFn,
          extraAllowedHosts: [parsed.hostname]
        }
      );
    };

    const response = await doFetch();
    if (!response.ok) {
      return {
        configured: true,
        status: 'failed',
        endpointHost: parsed.hostname,
        httpStatus: response.status,
        dispatchedAt: new Date().toISOString(),
        error: `Engineering endpoint responded with HTTP ${response.status}`
      };
    }

    return {
      configured: true,
      status: 'dispatched',
      endpointHost: parsed.hostname,
      httpStatus: response.status,
      dispatchedAt: new Date().toISOString()
    };
  } catch (err: any) {
    return {
      configured: true,
      status: 'failed',
      endpointHost: parsed.hostname,
      dispatchedAt: new Date().toISOString(),
      error: sanitizeSnippet(err?.message || 'Engineering dispatch failed', 220)
    };
  }
}

/**
 * Full Autonomous Error Recovery & Engineering Handoff Loop:
 * 1. Detect & redact failure context + emit runtime bus / ledger evidence
 * 2. Investigate logs, operational patterns, and recurrence history
 * 3. Classify authority tier (routine | engineering | critical)
 * 4. Routine: repair safely and run independent verification (never declare false victory)
 * 5. Engineering: dispatch to configured engineering endpoint (or honestly report unconfigured + optional Telegram)
 * 6. Critical: contain safely, block silent auto-mutation, escalate immediately to owner
 */
export async function handleAutonomousErrorRecovery(
  input: ErrorHandoffInput,
  options: AutonomousRecoveryOptions = {}
): Promise<RecoveryIncidentRecord> {
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  const signature = computeErrorHandoffSignature(input);
  const component = sanitizeSnippet(input.component || input.context || input.source, 100) || 'runtime';
  const context = sanitizeSnippet(input.context || 'runtime', 160);
  const errorName = extractErrorName(input.error);
  const message = sanitizeSnippet(extractRawMessage(input.error), 500);
  const stack = sanitizeStackTrace(input.error, input.stack);
  const componentStack = input.componentStack ? sanitizeStackTrace(null, input.componentStack) : undefined;
  const safeUrl = input.url ? sanitizeSnippet(input.url, 200) : undefined;
  let authorityTier = classifyRecoveryAuthority(input);

  // Prevent recursive cascade on identical in-flight signature
  if (activeRecoverySignatures.has(signature)) {
    const existing = readIncidentsStore(options.customBaseDir, options.customRoot).find(
      (i) => i.signature === signature
    );
    if (existing) return existing;
  }

  activeRecoverySignatures.add(signature);
  try {
    const existingList = readIncidentsStore(options.customBaseDir, options.customRoot);
    const investigation = investigateIncident(signature, component, existingList, options);

    if (!options.skipRuntimeBus) {
      try {
        emitRuntimeEvent(
          {
            type: 'execution_failure',
            subtype: `recovery.${input.source}`,
            source: component,
            provenance: 'error_handoff.handleAutonomousErrorRecovery',
            executionStatus: 'failed',
            authorization: { scope: 'SYSTEM', authorizedByUser: false },
            summary: `[${authorityTier}] ${errorName}: ${message}`,
            payload: { signature, authorityTier, context }
          },
          options.customBaseDir
        );
      } catch {
        // Non-fatal
      }
    }

    appendToLedger(
      'AUTONOMOUS_INCIDENT_DETECTED',
      {
        signature,
        source: input.source,
        authorityTier,
        component,
        errorName,
        message
      },
      options.customBaseDir
    );

    const incidentId = mutateIncidentsStore<string>(
      (incidents) => {
        const idx = incidents.findIndex(
          (i) =>
            i.signature === signature &&
            i.status !== 'patch_verified_applied'
        );
        if (idx >= 0) {
          const updated: RecoveryIncidentRecord = {
            ...incidents[idx],
            authorityTier,
            component,
            errorName,
            message,
            stack,
            ...(componentStack ? { componentStack } : {}),
            context,
            ...(safeUrl ? { url: safeUrl } : {}),
            occurrences: incidents[idx].occurrences + 1,
            lastSeenAt: nowIso,
            investigation
          };
          const next = [updated, ...incidents.filter((_, i) => i !== idx)];
          return { next, result: updated.id };
        }
        const created: RecoveryIncidentRecord = {
          id: `inc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
          signature,
          source: input.source,
          authorityTier,
          status: 'investigating',
          component,
          errorName,
          message,
          stack,
          ...(componentStack ? { componentStack } : {}),
          context,
          ...(safeUrl ? { url: safeUrl } : {}),
          occurrences: 1,
          firstSeenAt: nowIso,
          lastSeenAt: nowIso,
          investigation,
          routineRecoveryAttempted: false,
          externalHandoff: { configured: false, status: 'not_needed' },
          patchHistory: []
        };
        return { next: [created, ...incidents], result: created.id };
      },
      options.customBaseDir,
      options.customRoot
    );

    let finalStatus: RecoveryIncidentStatus = 'investigating';
    let routineRecoveryAttempted = false;
    let routineVerification: RecoveryIncidentRecord['routineVerification'];
    let externalHandoff: RecoveryIncidentRecord['externalHandoff'] = {
      configured: false,
      status: 'not_needed'
    };
    let telegramAlert: RecoveryIncidentRecord['telegramAlert'];
    let resolvedAt: string | undefined;

    if (authorityTier === 'critical') {
      finalStatus = 'contained_critical';
      appendToLedger(
        'CRITICAL_INCIDENT_CONTAINED',
        { incidentId, signature, component, message },
        options.customBaseDir
      );
      if (isTelegramConfiguredInEnv() || options.sendTelegramFn) {
        const tg = await dispatchErrorHandoffToTelegram(input, {
          customBaseDir: options.customBaseDir,
          sendFn: options.sendTelegramFn,
          nowMs: options.nowMs,
          overrideText: [
            'LARUA Critical Boundary Alert (Contained — Review Required)',
            `Incident: ${incidentId} (${signature})`,
            `Source: ${input.source} (${component})`,
            `Detail: ${errorName}: ${message}`,
            'Action taken: Contained safely without modifying protected security/auth files.'
          ].join('\n')
        });
        telegramAlert = { sent: tg.sent, reason: tg.reason, attemptedAt: new Date().toISOString() };
      }
    } else if (authorityTier === 'routine') {
      routineRecoveryAttempted = true;
      let repairError: string | undefined;
      try {
        if (options.routineRepairFn) {
          await options.routineRepairFn();
        } else if (!options.customBaseDir) {
          selfHealCycle();
        }
      } catch (err: any) {
        repairError = sanitizeSnippet(err?.message || 'Routine repair threw an error', 200);
      }

      let verifyOutcome: { verified: boolean; summary: string } = {
        verified: false,
        summary: 'Independent verification unavailable.'
      };
      if (repairError) {
        verifyOutcome = {
          verified: false,
          summary: `Routine repair failed before verification: ${repairError}`
        };
      } else if (options.routineVerifyFn) {
        try {
          const customRes = await options.routineVerifyFn();
          verifyOutcome = {
            verified: Boolean(customRes?.verified),
            summary: sanitizeSnippet(customRes?.summary || (customRes?.verified ? 'Verified.' : 'Verification failed.'), 240)
          };
        } catch (err: any) {
          verifyOutcome = {
            verified: false,
            summary: `Routine verifier failed: ${sanitizeSnippet(err?.message || 'unknown error', 200)}`
          };
        }
      } else {
        const selfState = getSelfState();
        const postureHealthy =
          selfState?.posture === 'OPTIMAL' || selfState?.posture === 'RECOVERED';
        verifyOutcome = postureHealthy
          ? {
              verified: true,
              summary: `Runtime state verified healthy (posture=${selfState.posture}) after bounded recovery.`
            }
          : {
              verified: false,
              summary: `Post-recovery verification found posture=${String(selfState?.posture || 'UNKNOWN')}.`
            };
      }

      routineVerification = {
        verified: verifyOutcome.verified,
        summary: verifyOutcome.summary,
        checkedAt: new Date().toISOString()
      };

      if (verifyOutcome.verified) {
        finalStatus = 'resolved_routinely';
        resolvedAt = new Date().toISOString();
        appendToLedger(
          'ROUTINE_INCIDENT_VERIFIED_RECOVERED',
          { incidentId, signature, summary: verifyOutcome.summary },
          options.customBaseDir
        );
        recordRecoveryMemorySafe(
          `recovery_${signature}`,
          `Routinely resolved incident ${incidentId} (${component}: ${message}). Verification: ${verifyOutcome.summary}`,
          ['recovery', 'verified', component],
          options.customBaseDir
        );
      } else {
        // Honest escalation: do NOT claim victory if verification did not pass
        authorityTier = 'engineering';
      }
    }

    if (authorityTier === 'engineering') {
      const currentSnapshot = getRecoveryIncidentById(incidentId, options);
      if (currentSnapshot) {
        externalHandoff = await dispatchIncidentToEngineeringEndpoint(
          { ...currentSnapshot, authorityTier, routineRecoveryAttempted, routineVerification },
          options
        );
      }
      finalStatus =
        externalHandoff.status === 'dispatched' ? 'awaiting_engineering_patch' : 'unconfigured_handoff';

      // When external engineering endpoint is absent or fails, send a concise sanitized Telegram notification if configured
      if (
        (externalHandoff.status === 'unconfigured' || externalHandoff.status === 'failed') &&
        (isTelegramConfiguredInEnv() || options.sendTelegramFn)
      ) {
        const tg = await dispatchErrorHandoffToTelegram(input, {
          customBaseDir: options.customBaseDir,
          sendFn: options.sendTelegramFn,
          nowMs: options.nowMs
        });
        telegramAlert = { sent: tg.sent, reason: tg.reason, attemptedAt: new Date().toISOString() };
      }
    }

    return mutateIncidentsStore<RecoveryIncidentRecord>(
      (incidents) => {
        const idx = incidents.findIndex((i) => i.id === incidentId);
        if (idx < 0) {
          throw new Error(`Incident ${incidentId} disappeared during update.`);
        }
        const updated: RecoveryIncidentRecord = {
          ...incidents[idx],
          authorityTier,
          status: finalStatus,
          routineRecoveryAttempted,
          ...(routineVerification ? { routineVerification } : {}),
          externalHandoff,
          ...(telegramAlert ? { telegramAlert } : {}),
          ...(resolvedAt ? { resolvedAt } : {})
        };
        const next = incidents.map((i, pos) => (pos === idx ? updated : i));
        return { next, result: updated };
      },
      options.customBaseDir,
      options.customRoot
    );
  } finally {
    activeRecoverySignatures.delete(signature);
  }
}

/**
 * Receives a structured engineering patch for a tracked incident, enforces
 * immutable security/auth boundaries, creates atomic file backups, verifies
 * with real tsc/tests, rolls back automatically if verification fails, and
 * records the outcome to incident history, operational ledger, and memory.
 */
export async function applyEngineeringPatchForIncident(
  input: ApplyIncidentPatchInput
): Promise<ApplyIncidentPatchResult> {
  const incident = getRecoveryIncidentById(input.incidentId, {
    customBaseDir: input.customBaseDir,
    customRoot: input.customRoot
  });
  if (!incident) {
    return {
      success: false,
      statusCode: 404,
      applied: false,
      verified: false,
      rolledBack: false,
      verificationSummary: 'Incident not found.',
      error: `Recovery incident "${input.incidentId}" was not found.`
    };
  }

  if (!Array.isArray(input.filePatches) || input.filePatches.length === 0) {
    return {
      success: false,
      statusCode: 400,
      incident,
      applied: false,
      verified: false,
      rolledBack: false,
      verificationSummary: 'No file patches provided.',
      error: 'filePatches must contain at least one { path, content, summary } entry.'
    };
  }

  const targetPaths = input.filePatches.map((p) => String(p.path || '').trim()).filter(Boolean);
  const boundary = validateModificationBoundary(targetPaths, input.customRoot, input.explicitApproval);
  const patchId = `patch_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const appliedAt = new Date().toISOString();

  if (!boundary.allowed) {
    const blockedMsg = boundary.blockedReason || 'Blocked by security modification boundary.';
    const updated = mutateIncidentsStore<RecoveryIncidentRecord>(
      (incidents) => {
        const idx = incidents.findIndex((i) => i.id === incident.id);
        if (idx < 0) return { next: incidents, result: incident };
        const rec: RecoveryPatchAttemptRecord = {
          patchId,
          actor: input.actor,
          patchSummary: sanitizeSnippet(input.patchSummary, 200),
          targetPaths,
          applied: false,
          verified: false,
          rolledBack: false,
          error: blockedMsg,
          verificationSummary: 'Rejected before write by boundary policy.',
          appliedAt
        };
        const nextInc: RecoveryIncidentRecord = {
          ...incidents[idx],
          authorityTier: boundary.requiresExplicitApproval ? 'critical' : incidents[idx].authorityTier,
          patchHistory: [rec, ...incidents[idx].patchHistory].slice(0, 20)
        };
        return {
          next: incidents.map((item, pos) => (pos === idx ? nextInc : item)),
          result: nextInc
        };
      },
      input.customBaseDir,
      input.customRoot
    );

    return {
      success: false,
      statusCode: 403,
      incident: updated,
      applied: false,
      verified: false,
      rolledBack: false,
      verificationSummary: blockedMsg,
      error: blockedMsg
    };
  }

  const proposal: SelfImprovementProposal = {
    id: patchId,
    observationId: incident.id,
    signature: incident.signature,
    title: sanitizeSnippet(input.patchSummary || `Engineering patch for ${incident.id}`, 160),
    rootCause: incident.message,
    affectedComponents: targetPaths,
    researchNotes: incident.investigation.notes,
    implementationPlan: input.filePatches.map((p) => `${p.path}: ${p.summary || 'apply fix'}`),
    targetScope: targetPaths.every((p) => /\.json$/i.test(p)) ? 'config' : 'code',
    targetPaths,
    filePatches: input.filePatches,
    verificationPlan: input.verificationCommand
      ? {
          mode: 'command',
          command: input.verificationCommand.command,
          args: input.verificationCommand.args || [],
          expectedCriteria: input.verificationCommand.expectedCriteria || ['Command exits cleanly with 0']
        }
      : {
          mode: 'typecheck',
          expectedCriteria: ['TypeScript compiler check passes with 0 errors']
        },
    boundaryCheck: boundary,
    createdAt: appliedAt
  };

  const baseline: VerificationBaselineSnapshot = input.verifier?.captureBaseline
    ? await input.verifier.captureBaseline({
        proposal,
        customRoot: input.customRoot,
        customBaseDir: input.customBaseDir
      })
    : {
        passed: true,
        errorCount: 0,
        summary: 'Clean baseline threshold for verified patch retention.',
        checks: []
      };

  const modRes = applyControlledModification(proposal, {
    customRoot: input.customRoot,
    customBaseDir: input.customBaseDir,
    explicitApproval: input.explicitApproval,
    actor: input.actor
  });

  if (!modRes.success || !modRes.snapshot) {
    const errMsg = modRes.error || 'Failed to apply controlled patch.';
    return {
      success: false,
      statusCode: 400,
      incident,
      applied: false,
      verified: false,
      rolledBack: false,
      verificationSummary: errMsg,
      error: errMsg
    };
  }

  const verifyOut = await verifyImprovementAndDecideRetention(proposal, modRes.snapshot, baseline, {
    customRoot: input.customRoot,
    customBaseDir: input.customBaseDir,
    verifier: input.verifier
  });

  const verified = verifyOut.retained && verifyOut.verification.passed;
  const rolledBack = Boolean(verifyOut.rollbackResult?.performed);
  const summary = verifyOut.verification.postChangeSummary || 'Verification completed.';

  appendToLedger(
    verified ? 'ENGINEERING_PATCH_VERIFIED' : 'ENGINEERING_PATCH_REVERTED',
    {
      incidentId: incident.id,
      patchId,
      actor: input.actor,
      targetPaths,
      verified,
      rolledBack,
      summary
    },
    input.customBaseDir
  );

  recordRecoveryMemorySafe(
    `patch_${incident.signature}_${patchId}`,
    verified
      ? `Applied and verified fix for incident ${incident.id} (${targetPaths.join(', ')}): ${summary}`
      : `Reverted unverified patch for incident ${incident.id} (${targetPaths.join(', ')}): ${summary}`,
    ['engineering_patch', verified ? 'verified' : 'reverted', ...targetPaths],
    input.customBaseDir
  );

  const nextStatus: RecoveryIncidentStatus = verified
    ? 'patch_verified_applied'
    : 'patch_reverted_on_failure';

  const updatedIncident = mutateIncidentsStore<RecoveryIncidentRecord>(
    (incidents) => {
      const idx = incidents.findIndex((i) => i.id === incident.id);
      if (idx < 0) return { next: incidents, result: incident };
      const attempt: RecoveryPatchAttemptRecord = {
        patchId,
        actor: input.actor,
        patchSummary: sanitizeSnippet(input.patchSummary, 200),
        targetPaths,
        applied: true,
        verified,
        rolledBack,
        ...(verified ? {} : { error: summary }),
        verificationSummary: summary,
        appliedAt
      };
      const nextInc: RecoveryIncidentRecord = {
        ...incidents[idx],
        status: nextStatus,
        ...(verified ? { resolvedAt: new Date().toISOString() } : {}),
        patchHistory: [attempt, ...incidents[idx].patchHistory].slice(0, 20)
      };
      return {
        next: incidents.map((item, pos) => (pos === idx ? nextInc : item)),
        result: nextInc
      };
    },
    input.customBaseDir,
    input.customRoot
  );

  if (isTelegramConfiguredInEnv() || input.sendTelegramFn) {
    const sender = input.sendTelegramFn || sendTelegramBotMessage;
    try {
      await sender({
        customBaseDir: input.customBaseDir,
        text: redactSecrets(
          verified
            ? `LARUA Incident Resolved (${incident.id}): Verified patch applied to ${targetPaths.join(', ')}. ${summary}`
            : `LARUA Patch Rolled Back (${incident.id}): Verification failed, original files restored. ${summary}`
        ).redactedText
      });
    } catch {
      // Non-fatal
    }
  }

  return {
    success: verified,
    statusCode: verified ? 200 : 422,
    incident: updatedIncident,
    applied: true,
    verified,
    rolledBack,
    verificationSummary: summary,
    ...(verified ? {} : { error: `Patch rolled back after verification failed: ${summary}` })
  };
}
