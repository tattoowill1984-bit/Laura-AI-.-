import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  RuntimeHeartbeatDeliveryRecord,
  RuntimeHeartbeatStatusSnapshot,
  ScheduledIdempotencyRecord
} from './src/types.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const IDEMPOTENCY_FILENAME = 'scheduled_idempotency.json';
const HEARTBEAT_LEDGER_FILENAME = 'runtime_heartbeat_ledger.json';
const MAX_IDEMPOTENCY_RECORDS = 250;
const MAX_HEARTBEAT_RECORDS = 120;

let inProcessLoopActiveFlag = false;

export function setInProcessLoopActive(active: boolean): void {
  inProcessLoopActiveFlag = Boolean(active);
}

export function isInProcessLoopActive(): boolean {
  return inProcessLoopActiveFlag;
}

interface HeartbeatLedgerFile {
  totalInProcessCount: number;
  totalExternalHttpCount: number;
  totalStaleLeasesRecovered: number;
  totalIdempotentSkips: number;
  missedWindowsDetected: number;
  lastInProcessAt?: string;
  lastExternalHttpAt?: string;
  lastAnyHeartbeatAt?: string;
  deliveries: RuntimeHeartbeatDeliveryRecord[];
}

function resolvePaths(customBaseDir?: string): {
  baseDir: string;
  idempotencyFile: string;
  heartbeatFile: string;
} {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  return {
    baseDir,
    idempotencyFile: path.join(baseDir, IDEMPOTENCY_FILENAME),
    heartbeatFile: path.join(baseDir, HEARTBEAT_LEDGER_FILENAME)
  };
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readIdempotencyList(filePath: string): ScheduledIdempotencyRecord[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as ScheduledIdempotencyRecord[]) : [];
  } catch {
    return [];
  }
}

function readHeartbeatLedger(filePath: string): HeartbeatLedgerFile {
  const empty: HeartbeatLedgerFile = {
    totalInProcessCount: 0,
    totalExternalHttpCount: 0,
    totalStaleLeasesRecovered: 0,
    totalIdempotentSkips: 0,
    missedWindowsDetected: 0,
    deliveries: []
  };
  if (!fs.existsSync(filePath)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return empty;
    return {
      totalInProcessCount: Number(parsed.totalInProcessCount) || 0,
      totalExternalHttpCount: Number(parsed.totalExternalHttpCount) || 0,
      totalStaleLeasesRecovered: Number(parsed.totalStaleLeasesRecovered) || 0,
      totalIdempotentSkips: Number(parsed.totalIdempotentSkips) || 0,
      missedWindowsDetected: Number(parsed.missedWindowsDetected) || 0,
      lastInProcessAt: typeof parsed.lastInProcessAt === 'string' ? parsed.lastInProcessAt : undefined,
      lastExternalHttpAt: typeof parsed.lastExternalHttpAt === 'string' ? parsed.lastExternalHttpAt : undefined,
      lastAnyHeartbeatAt: typeof parsed.lastAnyHeartbeatAt === 'string' ? parsed.lastAnyHeartbeatAt : undefined,
      deliveries: Array.isArray(parsed.deliveries) ? parsed.deliveries : []
    };
  } catch {
    return empty;
  }
}

export function computeScheduleWindowBucket(windowMs: number, nowMs = Date.now()): string {
  const safeWindow = Math.max(1000, windowMs);
  const bucketIndex = Math.floor(nowMs / safeWindow);
  const bucketStartIso = new Date(bucketIndex * safeWindow).toISOString();
  return `${safeWindow}ms:${bucketStartIso}`;
}

export function claimScheduledExecutionWindow(input: {
  jobKind: string;
  targetKey?: string;
  windowMs: number;
  nowMs?: number;
  customBaseDir?: string;
}): {
  allowed: boolean;
  key: string;
  windowBucket: string;
  existingRecord?: ScheduledIdempotencyRecord;
} {
  const nowMs = input.nowMs ?? Date.now();
  const windowBucket = computeScheduleWindowBucket(input.windowMs, nowMs);
  const key = `${input.jobKind}:${input.targetKey || 'default'}:${windowBucket}`;
  const { idempotencyFile } = resolvePaths(input.customBaseDir);
  const records = readIdempotencyList(idempotencyFile);
  const existing = records.find((r) => r.key === key && r.status === 'completed');

  if (existing) {
    return {
      allowed: false,
      key,
      windowBucket,
      existingRecord: existing
    };
  }

  return {
    allowed: true,
    key,
    windowBucket
  };
}

export function recordScheduledExecutionOutcome(input: {
  jobKind: string;
  targetKey?: string;
  windowBucket: string;
  status: 'completed' | 'skipped_duplicate';
  receiptId?: string;
  summary?: string;
  customBaseDir?: string;
}): ScheduledIdempotencyRecord {
  const { idempotencyFile } = resolvePaths(input.customBaseDir);
  const records = readIdempotencyList(idempotencyFile);
  const key = `${input.jobKind}:${input.targetKey || 'default'}:${input.windowBucket}`;

  const entry: ScheduledIdempotencyRecord = {
    key,
    jobKind: input.jobKind,
    windowBucket: input.windowBucket,
    status: input.status,
    executedAt: new Date().toISOString(),
    ...(input.receiptId ? { receiptId: input.receiptId } : {}),
    ...(input.summary ? { summary: input.summary.slice(0, 220) } : {})
  };

  if (input.status === 'completed') {
    const filtered = records.filter((r) => r.key !== key);
    atomicWriteJson(idempotencyFile, [entry, ...filtered].slice(0, MAX_IDEMPOTENCY_RECORDS));
  } else {
    atomicWriteJson(idempotencyFile, [entry, ...records].slice(0, MAX_IDEMPOTENCY_RECORDS));
  }

  return entry;
}

export function listScheduledIdempotencyRecords(limit = 30, customBaseDir?: string): ScheduledIdempotencyRecord[] {
  const { idempotencyFile } = resolvePaths(customBaseDir);
  return readIdempotencyList(idempotencyFile).slice(0, Math.max(1, limit));
}

export function recordHeartbeatDelivery(input: {
  source: 'in_process' | 'external_http' | 'manual_ui';
  verified: boolean;
  durationMs: number;
  staleLeasesRecovered: number;
  workClaimedCount: number;
  skippedDuplicate: boolean;
  windowBucket: string;
  expectedIntervalMs?: number;
  nowMs?: number;
  note?: string;
  customBaseDir?: string;
}): RuntimeHeartbeatDeliveryRecord {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const { heartbeatFile } = resolvePaths(input.customBaseDir);
  const ledger = readHeartbeatLedger(heartbeatFile);

  const expectedInterval = Math.max(5000, input.expectedIntervalMs ?? 20_000);
  if (ledger.lastAnyHeartbeatAt) {
    const prevMs = Date.parse(ledger.lastAnyHeartbeatAt);
    if (Number.isFinite(prevMs)) {
      const gapMs = nowMs - prevMs;
      // Only count genuine missed windows (> 2.5x expected interval)
      if (gapMs > expectedInterval * 2.5) {
        const missed = Math.max(1, Math.floor(gapMs / expectedInterval) - 1);
        ledger.missedWindowsDetected += missed;
      }
    }
  }

  if (input.source === 'in_process') {
    ledger.totalInProcessCount += 1;
    ledger.lastInProcessAt = nowIso;
  } else if (input.source === 'external_http') {
    ledger.totalExternalHttpCount += 1;
    ledger.lastExternalHttpAt = nowIso;
  }
  ledger.lastAnyHeartbeatAt = nowIso;
  ledger.totalStaleLeasesRecovered += Math.max(0, input.staleLeasesRecovered);
  if (input.skippedDuplicate) {
    ledger.totalIdempotentSkips += 1;
  }

  const record: RuntimeHeartbeatDeliveryRecord = {
    id: `hb_${nowMs.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    source: input.source,
    verified: input.verified,
    timestamp: nowIso,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    staleLeasesRecovered: Math.max(0, input.staleLeasesRecovered),
    workClaimedCount: Math.max(0, input.workClaimedCount),
    skippedDuplicate: input.skippedDuplicate,
    windowBucket: input.windowBucket,
    ...(input.note ? { note: input.note.slice(0, 220) } : {})
  };

  ledger.deliveries = [record, ...ledger.deliveries].slice(0, MAX_HEARTBEAT_RECORDS);
  atomicWriteJson(heartbeatFile, ledger);
  return record;
}

export function getRuntimeHeartbeatStatus(input: {
  expectedIntervalMs?: number;
  inProcessLoopActive?: boolean;
  activeQueueLeasesCount?: number;
  activeTaskLeasesCount?: number;
  customBaseDir?: string;
} = {}): RuntimeHeartbeatStatusSnapshot {
  const { idempotencyFile, heartbeatFile } = resolvePaths(input.customBaseDir);
  const ledger = readHeartbeatLedger(heartbeatFile);
  const idempotency = readIdempotencyList(idempotencyFile);
  const externalSecretConfigured = Boolean(
    process.env.LARUA_HEARTBEAT_SECRET && process.env.LARUA_HEARTBEAT_SECRET.trim().length >= 8
  );

  return {
    externalSecretConfigured,
    inProcessLoopActive: input.inProcessLoopActive ?? inProcessLoopActiveFlag,
    expectedIntervalMs: input.expectedIntervalMs ?? 20_000,
    lastInProcessAt: ledger.lastInProcessAt,
    lastExternalHttpAt: ledger.lastExternalHttpAt,
    lastAnyHeartbeatAt: ledger.lastAnyHeartbeatAt,
    externalDeliveryVerified: ledger.totalExternalHttpCount > 0 && Boolean(ledger.lastExternalHttpAt),
    totalInProcessCount: ledger.totalInProcessCount,
    totalExternalHttpCount: ledger.totalExternalHttpCount,
    totalStaleLeasesRecovered: ledger.totalStaleLeasesRecovered,
    totalIdempotentSkips: ledger.totalIdempotentSkips,
    missedWindowsDetected: ledger.missedWindowsDetected,
    activeQueueLeasesCount: input.activeQueueLeasesCount ?? 0,
    activeTaskLeasesCount: input.activeTaskLeasesCount ?? 0,
    recentDeliveries: ledger.deliveries.slice(0, 20),
    recentScheduledWindows: idempotency.slice(0, 20)
  };
}
