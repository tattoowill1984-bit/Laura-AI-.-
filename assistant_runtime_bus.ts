import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export type RuntimeEventType =
  | 'conversation'
  | 'observation'
  | 'memory_update'
  | 'task_lifecycle'
  | 'scheduled_event'
  | 'execution_failure'
  | 'context_change'
  | 'recovery';

export type RuntimeExecutionStatus =
  | 'pending'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'recovered';

export interface RuntimeEventRecord {
  id: string;
  type: RuntimeEventType;
  subtype: string;
  timestamp: string;
  source: string;
  provenance: string;
  executionStatus: RuntimeExecutionStatus;
  authorization: {
    scope: 'SYSTEM' | 'INSPECT' | 'OPERATE' | 'ADMINISTER' | 'STANDARD_CHAT';
    authorizedByUser: boolean;
    approvalRequired?: boolean;
  };
  summary: string;
  payload?: Record<string, unknown>;
  receiptId?: string;
}

export type RuntimeWorkKind =
  | 'conversation_review'
  | 'task_resume'
  | 'followup_check'
  | 'reminder_sync';

export type WorkRecoveryStrategy =
  | 'retry_transient'
  | 'retry_later_quota'
  | 'needs_credentials'
  | 'needs_user_decision'
  | 'resolved';

export interface RuntimeWorkItem {
  id: string;
  kind: RuntimeWorkKind;
  targetId?: string;
  reason: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  attempts: number;
  maxAttempts: number;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  recoveryStrategy?: WorkRecoveryStrategy;
  receiptId?: string;
  leaseOwner?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  lastHeartbeatAt?: string;
  payload?: Record<string, unknown>;
}

const DEFAULT_WORK_LEASE_MS = 120_000;

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const EVENTS_FILENAME = 'runtime_events.json';
const QUEUE_FILENAME = 'runtime_queue.json';
const MAX_EVENTS = 500;
const MAX_QUEUE_ITEMS = 200;

export const runtimeBus = new EventEmitter();
runtimeBus.setMaxListeners(100);

function resolvePaths(customBaseDir?: string): {
  baseDir: string;
  eventsFile: string;
  queueFile: string;
} {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  return {
    baseDir,
    eventsFile: path.join(baseDir, EVENTS_FILENAME),
    queueFile: path.join(baseDir, QUEUE_FILENAME)
  };
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function safeWriteJsonAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonArray<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function emitRuntimeEvent(
  input: {
    type: RuntimeEventType;
    subtype: string;
    source: string;
    provenance: string;
    executionStatus?: RuntimeExecutionStatus;
    authorization?: Partial<RuntimeEventRecord['authorization']>;
    summary: string;
    payload?: Record<string, unknown>;
    receiptId?: string;
    timestamp?: string;
  },
  customBaseDir?: string
): RuntimeEventRecord {
  const { eventsFile } = resolvePaths(customBaseDir);
  const existing = readJsonArray<RuntimeEventRecord>(eventsFile);

  const event: RuntimeEventRecord = {
    id: `evt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    type: input.type,
    subtype: input.subtype,
    timestamp: input.timestamp || new Date().toISOString(),
    source: input.source,
    provenance: input.provenance,
    executionStatus: input.executionStatus || 'completed',
    authorization: {
      scope: input.authorization?.scope || 'SYSTEM',
      authorizedByUser: input.authorization?.authorizedByUser ?? false,
      ...(input.authorization?.approvalRequired !== undefined
        ? { approvalRequired: input.authorization.approvalRequired }
        : {})
    },
    summary: String(input.summary || '').slice(0, 400),
    ...(input.payload ? { payload: input.payload } : {}),
    ...(input.receiptId ? { receiptId: input.receiptId } : {})
  };

  safeWriteJsonAtomic(eventsFile, [event, ...existing].slice(0, MAX_EVENTS));

  if (!customBaseDir) {
    runtimeBus.emit('event', event);
    runtimeBus.emit(`event:${event.type}`, event);
  } else {
    runtimeBus.emit('scoped_event', { baseDir: path.resolve(customBaseDir), event });
  }

  return event;
}

export function listRuntimeEvents(
  options: {
    type?: RuntimeEventType;
    limit?: number;
    sinceTimestamp?: string;
  } = {},
  customBaseDir?: string
): RuntimeEventRecord[] {
  const { eventsFile } = resolvePaths(customBaseDir);
  let events = readJsonArray<RuntimeEventRecord>(eventsFile);

  if (options.type) {
    events = events.filter((e) => e.type === options.type);
  }
  if (options.sinceTimestamp) {
    const sinceMs = Date.parse(options.sinceTimestamp);
    if (Number.isFinite(sinceMs)) {
      events = events.filter((e) => Date.parse(e.timestamp) >= sinceMs);
    }
  }

  const limit = Math.max(1, Math.min(Number(options.limit) || 50, MAX_EVENTS));
  return events.slice(0, limit);
}

export function listRuntimeWorkQueue(customBaseDir?: string): RuntimeWorkItem[] {
  const { queueFile } = resolvePaths(customBaseDir);
  return readJsonArray<RuntimeWorkItem>(queueFile);
}

export function enqueueRuntimeWork(
  input: {
    kind: RuntimeWorkKind;
    targetId?: string;
    reason: string;
    maxAttempts?: number;
    delayMs?: number;
    payload?: Record<string, unknown>;
  },
  customBaseDir?: string
): { item: RuntimeWorkItem; deduplicated: boolean } {
  const { queueFile } = resolvePaths(customBaseDir);
  const queue = readJsonArray<RuntimeWorkItem>(queueFile);

  const activeExisting = queue.find(
    (q) =>
      (q.status === 'queued' || q.status === 'processing') &&
      q.kind === input.kind &&
      (q.targetId || '') === (input.targetId || '')
  );

  if (activeExisting) {
    return { item: activeExisting, deduplicated: true };
  }

  const nowMs = Date.now();
  const nextRunAt = new Date(nowMs + Math.max(0, Number(input.delayMs) || 0)).toISOString();
  const item: RuntimeWorkItem = {
    id: `wrk_${nowMs.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    kind: input.kind,
    ...(input.targetId ? { targetId: input.targetId } : {}),
    reason: input.reason.slice(0, 240),
    status: 'queued',
    attempts: 0,
    maxAttempts: Math.max(1, Math.min(Number(input.maxAttempts) || 3, 10)),
    nextRunAt,
    createdAt: new Date(nowMs).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    ...(input.payload ? { payload: input.payload } : {})
  };

  safeWriteJsonAtomic(queueFile, [item, ...queue].slice(0, MAX_QUEUE_ITEMS));

  if (!customBaseDir) {
    runtimeBus.emit('queue_wake', item);
  } else {
    runtimeBus.emit('scoped_queue_wake', { baseDir: path.resolve(customBaseDir), item });
  }

  return { item, deduplicated: false };
}

const WORK_KIND_PRIORITY: Record<RuntimeWorkKind, number> = {
  reminder_sync: 40,
  task_resume: 30,
  followup_check: 20,
  conversation_review: 10
};

function resolveExplicitPriorityScore(item: RuntimeWorkItem): number {
  const raw = item.payload?.priority;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'critical' || normalized === 'urgent') return 4;
    if (normalized === 'high') return 3;
    if (normalized === 'normal' || normalized === 'medium') return 2;
    if (normalized === 'low') return 1;
  }
  return 2;
}

function parseTimestampOrZero(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function claimNextRuntimeWorkItem(
  nowMs = Date.now(),
  customBaseDir?: string,
  options: { workerId?: string; leaseDurationMs?: number } = {}
): RuntimeWorkItem | null {
  const { queueFile } = resolvePaths(customBaseDir);
  const queue = readJsonArray<RuntimeWorkItem>(queueFile);
  const eligibleIndices: number[] = [];

  for (let i = 0; i < queue.length; i++) {
    const q = queue[i];
    // Never auto-resume processing, completed, failed, or future-scheduled work.
    if (q.status !== 'queued') continue;
    const nextMs = Date.parse(q.nextRunAt);
    if (!Number.isNaN(nextMs) && nextMs > nowMs) continue;
    eligibleIndices.push(i);
  }

  if (eligibleIndices.length === 0) return null;

  eligibleIndices.sort((idxA, idxB) => {
    const a = queue[idxA];
    const b = queue[idxB];

    // 1. Explicit payload priority (urgent/high > normal > low)
    const prioDiff = resolveExplicitPriorityScore(b) - resolveExplicitPriorityScore(a);
    if (prioDiff !== 0) return prioDiff;

    // 2. Deterministic work-kind tier (time-sensitive reminders & task resumes before background review)
    const kindDiff = (WORK_KIND_PRIORITY[b.kind] ?? 0) - (WORK_KIND_PRIORITY[a.kind] ?? 0);
    if (kindDiff !== 0) return kindDiff;

    // 3. Fresh ready items ahead of already-retried items so failing retries don't starve healthy work
    const retryDiff = (a.attempts > 0 ? 1 : 0) - (b.attempts > 0 ? 1 : 0);
    if (retryDiff !== 0) return retryDiff;

    // 4. Anti-starvation: earliest ready nextRunAt first
    const nextRunDiff = parseTimestampOrZero(a.nextRunAt) - parseTimestampOrZero(b.nextRunAt);
    if (nextRunDiff !== 0) return nextRunDiff;

    // 5. Stable oldest-created tie-breaker, then lexical id
    const createdDiff = parseTimestampOrZero(a.createdAt) - parseTimestampOrZero(b.createdAt);
    if (createdDiff !== 0) return createdDiff;

    return a.id.localeCompare(b.id);
  });

  const idx = eligibleIndices[0];
  const leaseMs = Math.max(5_000, Math.min(options.leaseDurationMs ?? DEFAULT_WORK_LEASE_MS, 15 * 60_000));
  const nowIso = new Date(nowMs).toISOString();
  const claimed: RuntimeWorkItem = {
    ...queue[idx],
    status: 'processing',
    attempts: queue[idx].attempts + 1,
    updatedAt: nowIso,
    leaseOwner: options.workerId || `worker_pid_${process.pid}`,
    leaseToken: `wl_${crypto.randomBytes(6).toString('hex')}`,
    leaseExpiresAt: new Date(nowMs + leaseMs).toISOString(),
    lastHeartbeatAt: nowIso
  };
  queue[idx] = claimed;
  safeWriteJsonAtomic(queueFile, queue);
  return claimed;
}

export function renewRuntimeWorkLease(
  workId: string,
  leaseToken: string,
  extendMs = DEFAULT_WORK_LEASE_MS,
  customBaseDir?: string
): boolean {
  const { queueFile } = resolvePaths(customBaseDir);
  const queue = readJsonArray<RuntimeWorkItem>(queueFile);
  const idx = queue.findIndex(
    (q) => q.id === workId && q.status === 'processing' && q.leaseToken === leaseToken
  );
  if (idx === -1) return false;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  queue[idx] = {
    ...queue[idx],
    lastHeartbeatAt: nowIso,
    leaseExpiresAt: new Date(nowMs + Math.max(5_000, extendMs)).toISOString(),
    updatedAt: nowIso
  };
  safeWriteJsonAtomic(queueFile, queue);
  return true;
}

export function classifyWorkFailureStrategy(errorText?: string): WorkRecoveryStrategy {
  const err = String(errorText || '');
  if (
    /\b(401|403)\b|API_KEY_INVALID|UNAUTHENTICATED|PERMISSION_DENIED|GMAIL_AUTH_REQUIRED|GMAIL_AUTH_EXPIRED|TELEGRAM_NOT_CONFIGURED|UNCONFIGURED_SMS_PROVIDER|ANDROID_COMPANION_NOT_PAIRED|needs_credentials|missing.*key|invalid api key/i.test(
      err
    )
  ) {
    return 'needs_credentials';
  }
  if (
    /\b429\b|RESOURCE_EXHAUSTED|daily_quota_locked|quota.*exhausted|rate[- ]?limit|retry_later_quota|quota cooldown/i.test(
      err
    )
  ) {
    return 'retry_later_quota';
  }
  if (
    /APPROVAL_REQUIRED|POLICY_DENIED|needs_user_decision|JUDGMENT_|confirmedFinancialCommitment|INVALID_ARGUMENTS/i.test(
      err
    )
  ) {
    return 'needs_user_decision';
  }
  return 'retry_transient';
}

export function finishRuntimeWorkItem(
  workId: string,
  outcome: {
    success: boolean;
    error?: string;
    retryable?: boolean;
    retryDelayMs?: number;
    receiptId?: string;
    recoveryStrategy?: WorkRecoveryStrategy;
  },
  customBaseDir?: string
): RuntimeWorkItem | null {
  const { queueFile } = resolvePaths(customBaseDir);
  const queue = readJsonArray<RuntimeWorkItem>(queueFile);
  const idx = queue.findIndex((q) => q.id === workId);
  if (idx === -1) return null;

  const current = queue[idx];
  const nowMs = Date.now();
  const strategy: WorkRecoveryStrategy = outcome.success
    ? 'resolved'
    : outcome.recoveryStrategy || classifyWorkFailureStrategy(outcome.error);
  const strategyAllowsRetry =
    strategy !== 'needs_credentials' && strategy !== 'needs_user_decision';
  const canRetry =
    !outcome.success &&
    Boolean(outcome.retryable) &&
    strategyAllowsRetry &&
    current.attempts < current.maxAttempts;

  const defaultDelayMs =
    strategy === 'retry_later_quota'
      ? Math.min(30 * 60_000, 5 * 60_000 * Math.pow(2, Math.max(0, current.attempts - 1)))
      : 15_000 * Math.pow(2, Math.max(0, current.attempts - 1));

  const updated: RuntimeWorkItem = {
    ...current,
    status: outcome.success ? 'completed' : canRetry ? 'queued' : 'failed',
    recoveryStrategy: strategy,
    updatedAt: new Date(nowMs).toISOString(),
    leaseOwner: undefined,
    leaseToken: undefined,
    leaseExpiresAt: undefined,
    ...(outcome.error ? { lastError: outcome.error.slice(0, 300) } : {}),
    ...(outcome.receiptId ? { receiptId: outcome.receiptId } : {}),
    ...(canRetry
      ? {
          nextRunAt: new Date(
            nowMs + Math.max(1000, outcome.retryDelayMs ?? defaultDelayMs)
          ).toISOString()
        }
      : {})
  };

  queue[idx] = updated;
  safeWriteJsonAtomic(queueFile, queue);
  return updated;
}

export function recoverStaleRuntimeWorkLeases(
  nowMs = Date.now(),
  customBaseDir?: string
): { recoveredCount: number; failedCount: number; recoveredIds: string[] } {
  const { queueFile } = resolvePaths(customBaseDir);
  const queue = readJsonArray<RuntimeWorkItem>(queueFile);
  let recoveredCount = 0;
  let failedCount = 0;
  const recoveredIds: string[] = [];
  const nowIso = new Date(nowMs).toISOString();

  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    if (item.status !== 'processing') continue;
    const expiresMs = item.leaseExpiresAt
      ? Date.parse(item.leaseExpiresAt)
      : Date.parse(item.updatedAt) + DEFAULT_WORK_LEASE_MS;
    if (Number.isNaN(expiresMs) || expiresMs <= nowMs) {
      if (item.attempts >= item.maxAttempts) {
        queue[i] = {
          ...item,
          status: 'failed',
          leaseOwner: undefined,
          leaseToken: undefined,
          leaseExpiresAt: undefined,
          updatedAt: nowIso,
          lastError: 'Lease expired repeatedly and reached maxAttempts budget.'
        };
        failedCount++;
      } else {
        queue[i] = {
          ...item,
          status: 'queued',
          leaseOwner: undefined,
          leaseToken: undefined,
          leaseExpiresAt: undefined,
          nextRunAt: nowIso,
          updatedAt: nowIso,
          lastError: 'Stale worker lease expired; reclaimed automatically for retry.'
        };
        recoveredCount++;
      }
      recoveredIds.push(item.id);
    }
  }

  if (recoveredIds.length > 0) {
    safeWriteJsonAtomic(queueFile, queue);
    emitRuntimeEvent(
      {
        type: 'recovery',
        subtype: 'stale_queue_lease_recovery',
        source: 'assistant_runtime_bus',
        provenance: 'Periodic stale-lease recovery scan',
        executionStatus: 'recovered',
        summary: `Reclaimed ${recoveredCount} stale queue lease(s) (${failedCount} exhausted budget)`,
        payload: { recoveredCount, failedCount, recoveredIds }
      },
      customBaseDir
    );
  }

  return { recoveredCount, failedCount, recoveredIds };
}

export function countActiveRuntimeWorkLeases(nowMs = Date.now(), customBaseDir?: string): number {
  const { queueFile } = resolvePaths(customBaseDir);
  const queue = readJsonArray<RuntimeWorkItem>(queueFile);
  return queue.filter((q) => {
    if (q.status !== 'processing') return false;
    const exp = q.leaseExpiresAt ? Date.parse(q.leaseExpiresAt) : NaN;
    return !Number.isFinite(exp) || exp > nowMs;
  }).length;
}

export function recoverInterruptedRuntimeWork(customBaseDir?: string): number {
  const { queueFile } = resolvePaths(customBaseDir);
  const queue = readJsonArray<RuntimeWorkItem>(queueFile);
  let recovered = 0;
  const nowIso = new Date().toISOString();

  for (let i = 0; i < queue.length; i++) {
    if (queue[i].status === 'processing') {
      queue[i] = {
        ...queue[i],
        status: 'queued',
        leaseOwner: undefined,
        leaseToken: undefined,
        leaseExpiresAt: undefined,
        nextRunAt: nowIso,
        updatedAt: nowIso,
        lastError: 'Interrupted while processing; re-queued cleanly after startup recovery'
      };
      recovered++;
    }
  }

  if (recovered > 0) {
    safeWriteJsonAtomic(queueFile, queue);
    emitRuntimeEvent(
      {
        type: 'recovery',
        subtype: 'queue_recovery',
        source: 'assistant_runtime_bus',
        provenance: 'Startup recovery scan',
        executionStatus: 'recovered',
        summary: `Recovered ${recovered} interrupted background work item(s) back to queued state`,
        payload: { recovered }
      },
      customBaseDir
    );
  }

  return recovered;
}
