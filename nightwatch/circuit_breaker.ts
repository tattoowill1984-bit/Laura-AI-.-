import path from 'node:path';
import { appendLedgerEvent } from './integrity.js';
import { atomicWriteJson, ensureNightwatchDirs, readJsonSafe, withNightwatchFileLock } from './storage.js';

export type CircuitBreakerState = 'closed' | 'open' | 'half_open' | 'recovery_exhausted';

export interface CircuitBreakerConfig {
  failureThreshold: number;
  cooldownMs: number;
  maxRecoveryAttempts: number;
}

export interface CircuitBreakerRecord {
  subsystem: string;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  totalFailures: number;
  recoveryAttempts: number;
  config: CircuitBreakerConfig;
  lastFailureReason: string | null;
  lastFailureAt: string | null;
  openedAt: string | null;
  nextProbeAt: string | null;
  lastVerifiedAt: string | null;
  lastVerificationEvidence: string | null;
  updatedAt: string;
}

export interface CircuitBreakerStore {
  version: 1;
  updatedAt: string;
  breakers: Record<string, CircuitBreakerRecord>;
}

export interface CircuitVerificationOutcome {
  ok: boolean;
  evidence: string;
}

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 3,
  cooldownMs: 30_000,
  maxRecoveryAttempts: 3
};

function resolveBreakerPath(customBaseDir?: string): string {
  const { root } = ensureNightwatchDirs(customBaseDir);
  return path.join(root, 'circuit_breakers.json');
}

function loadStore(customBaseDir?: string): CircuitBreakerStore {
  const loaded = readJsonSafe<Partial<CircuitBreakerStore>>(resolveBreakerPath(customBaseDir), {});
  const breakers =
    loaded && loaded.breakers && typeof loaded.breakers === 'object' && !Array.isArray(loaded.breakers)
      ? (loaded.breakers as Record<string, CircuitBreakerRecord>)
      : {};
  return {
    version: 1,
    updatedAt: typeof loaded?.updatedAt === 'string' ? loaded.updatedAt : new Date().toISOString(),
    breakers
  };
}

function saveStore(store: CircuitBreakerStore, customBaseDir?: string): void {
  store.updatedAt = new Date().toISOString();
  atomicWriteJson(resolveBreakerPath(customBaseDir), store);
}

function ensureRecord(
  store: CircuitBreakerStore,
  subsystem: string,
  config?: Partial<CircuitBreakerConfig>
): CircuitBreakerRecord {
  const cleanName = String(subsystem || '').trim();
  if (!cleanName) {
    throw new Error('Circuit breaker subsystem name cannot be empty');
  }
  const existing = store.breakers[cleanName];
  if (existing) {
    if (config) {
      existing.config = {
        failureThreshold: Math.max(1, Math.floor(config.failureThreshold ?? existing.config.failureThreshold)),
        cooldownMs: Math.max(100, Math.floor(config.cooldownMs ?? existing.config.cooldownMs)),
        maxRecoveryAttempts: Math.max(1, Math.floor(config.maxRecoveryAttempts ?? existing.config.maxRecoveryAttempts))
      };
    }
    return existing;
  }

  const created: CircuitBreakerRecord = {
    subsystem: cleanName,
    state: 'closed',
    consecutiveFailures: 0,
    totalFailures: 0,
    recoveryAttempts: 0,
    config: {
      failureThreshold: Math.max(1, Math.floor(config?.failureThreshold ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.failureThreshold)),
      cooldownMs: Math.max(100, Math.floor(config?.cooldownMs ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.cooldownMs)),
      maxRecoveryAttempts: Math.max(1, Math.floor(config?.maxRecoveryAttempts ?? DEFAULT_CIRCUIT_BREAKER_CONFIG.maxRecoveryAttempts))
    },
    lastFailureReason: null,
    lastFailureAt: null,
    openedAt: null,
    nextProbeAt: null,
    lastVerifiedAt: null,
    lastVerificationEvidence: null,
    updatedAt: new Date().toISOString()
  };
  store.breakers[cleanName] = created;
  return created;
}

export function getCircuitBreakerStatus(
  subsystem: string,
  customBaseDir?: string
): CircuitBreakerRecord {
  const store = loadStore(customBaseDir);
  return ensureRecord(store, subsystem);
}

export function listCircuitBreakers(customBaseDir?: string): CircuitBreakerRecord[] {
  const store = loadStore(customBaseDir);
  return Object.values(store.breakers).sort((a, b) => a.subsystem.localeCompare(b.subsystem));
}

export function hasNonClosedBreaker(
  excludeSubsystems: string[] = [],
  customBaseDir?: string
): { hasOpen: boolean; subsystems: string[] } {
  const excluded = new Set(excludeSubsystems.map((s) => s.trim()));
  const subsystems = listCircuitBreakers(customBaseDir)
    .filter((b) => !excluded.has(b.subsystem) && b.state !== 'closed')
    .map((b) => b.subsystem);
  return { hasOpen: subsystems.length > 0, subsystems };
}

export function canSubsystemExecute(
  subsystem: string,
  options: { nowMs?: number; customBaseDir?: string } = {}
): {
  allowed: boolean;
  state: CircuitBreakerState;
  reason: string;
  retryAfterMs: number;
} {
  const rec = getCircuitBreakerStatus(subsystem, options.customBaseDir);
  const now = typeof options.nowMs === 'number' ? options.nowMs : Date.now();

  if (rec.state === 'closed') {
    return { allowed: true, state: 'closed', reason: 'Circuit closed and healthy.', retryAfterMs: 0 };
  }
  if (rec.state === 'recovery_exhausted') {
    return {
      allowed: false,
      state: 'recovery_exhausted',
      reason: `Circuit "${rec.subsystem}" exhausted ${rec.config.maxRecoveryAttempts} bounded recovery attempts. Manual verified reset required.`,
      retryAfterMs: -1
    };
  }
  if (rec.state === 'half_open') {
    return {
      allowed: false,
      state: 'half_open',
      reason: `Circuit "${rec.subsystem}" is half-open awaiting independent recovery verification.`,
      retryAfterMs: 1000
    };
  }

  const nextProbeMs = rec.nextProbeAt ? Date.parse(rec.nextProbeAt) : 0;
  const remaining = Math.max(0, nextProbeMs - now);
  return {
    allowed: false,
    state: 'open',
    reason:
      remaining > 0
        ? `Circuit "${rec.subsystem}" is open (${rec.lastFailureReason || 'failure threshold reached'}); cooldown ${Math.ceil(remaining / 1000)}s left.`
        : `Circuit "${rec.subsystem}" cooldown elapsed; call attemptCircuitRecovery() with an independent verifier before resuming.`,
    retryAfterMs: remaining
  };
}

export function recordSubsystemFailure(
  subsystem: string,
  reason: string,
  options: {
    config?: Partial<CircuitBreakerConfig>;
    nowMs?: number;
    actor?: string;
    customBaseDir?: string;
  } = {}
): CircuitBreakerRecord {
  const now = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const iso = new Date(now).toISOString();
  let openedEvent: { subsystem: string; consecutiveFailures: number; threshold: number; nextProbeAt: string | null; reason: string } | null = null;

  const updated = withNightwatchFileLock(
    'circuit_breakers',
    () => {
      const store = loadStore(options.customBaseDir);
      const rec = ensureRecord(store, subsystem, options.config);
      const prevState = rec.state;

      rec.consecutiveFailures += 1;
      rec.totalFailures += 1;
      rec.lastFailureReason = String(reason || 'Unspecified subsystem failure').slice(0, 400);
      rec.lastFailureAt = iso;
      rec.updatedAt = iso;

      if (rec.state === 'closed' && rec.consecutiveFailures >= rec.config.failureThreshold) {
        rec.state = 'open';
        rec.openedAt = iso;
        rec.nextProbeAt = new Date(now + rec.config.cooldownMs).toISOString();
        rec.lastVerifiedAt = null;
      }

      saveStore(store, options.customBaseDir);

      if (prevState !== rec.state) {
        openedEvent = {
          subsystem: rec.subsystem,
          consecutiveFailures: rec.consecutiveFailures,
          threshold: rec.config.failureThreshold,
          nextProbeAt: rec.nextProbeAt,
          reason: rec.lastFailureReason
        };
      }
      return rec;
    },
    { customBaseDir: options.customBaseDir }
  );

  if (openedEvent) {
    const evt = openedEvent as { subsystem: string; consecutiveFailures: number; threshold: number; nextProbeAt: string | null; reason: string };
    appendLedgerEvent(
      {
        eventType: 'CIRCUIT_BREAKER_OPENED',
        actor: options.actor || 'nightwatch.circuit_breaker',
        summary: `Opened circuit breaker for subsystem "${evt.subsystem}" after ${evt.consecutiveFailures} failure(s): ${evt.reason}`,
        details: {
          subsystem: evt.subsystem,
          consecutiveFailures: evt.consecutiveFailures,
          threshold: evt.threshold,
          nextProbeAt: evt.nextProbeAt
        }
      },
      options.customBaseDir
    );
  }

  return updated;
}

export function recordSubsystemSuccess(
  subsystem: string,
  options: { nowMs?: number; customBaseDir?: string } = {}
): CircuitBreakerRecord {
  const now = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  return withNightwatchFileLock(
    'circuit_breakers',
    () => {
      const store = loadStore(options.customBaseDir);
      const rec = ensureRecord(store, subsystem);
      // IMPORTANT: A generic success call MUST NOT silently close an open/half_open/recovery_exhausted circuit.
      // Only attemptCircuitRecovery() with an independent verifier can transition back to closed.
      if (rec.state === 'closed') {
        rec.consecutiveFailures = 0;
        rec.updatedAt = new Date(now).toISOString();
        saveStore(store, options.customBaseDir);
      }
      return rec;
    },
    { customBaseDir: options.customBaseDir }
  );
}

function isNightwatchSelfActor(actor?: string): boolean {
  const clean = String(actor || '').trim().toLowerCase();
  return !clean || clean === 'nightwatch' || clean.startsWith('nightwatch.') || clean.startsWith('nightwatch-');
}

/**
 * Deterministic bounded recovery with mandatory independent verification.
 * - Refuses to probe before cooldown elapses (unless owner manually sets allowImmediateProbe=true).
 * - Nightwatch itself CANNOT override recovery_exhausted or bypass cooldown (owner-only reset).
 * - Transitions open -> half_open, runs verifyFn(), and closes ONLY if verifyFn returns { ok: true }.
 * - Caps retries at config.maxRecoveryAttempts, entering recovery_exhausted when exceeded.
 */
export async function attemptCircuitRecovery(
  subsystem: string,
  verifyFn: () => Promise<CircuitVerificationOutcome> | CircuitVerificationOutcome,
  options: {
    nowMs?: number;
    actor?: string;
    allowImmediateProbe?: boolean;
    customBaseDir?: string;
  } = {}
): Promise<{
  closed: boolean;
  attempted: boolean;
  record: CircuitBreakerRecord;
  reason: string;
}> {
  const now = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const iso = new Date(now).toISOString();
  const isOwnerOverride = Boolean(options.allowImmediateProbe && !isNightwatchSelfActor(options.actor));

  const gateResult = withNightwatchFileLock<{
    proceed: boolean;
    closed?: boolean;
    record: CircuitBreakerRecord;
    reason?: string;
  }>(
    'circuit_breakers',
    () => {
      const store = loadStore(options.customBaseDir);
      const rec = ensureRecord(store, subsystem);

      if (rec.state === 'closed') {
        return {
          proceed: false,
          closed: true,
          record: rec,
          reason: `Circuit "${rec.subsystem}" is already closed.`
        };
      }

      if (options.allowImmediateProbe && isNightwatchSelfActor(options.actor)) {
        return {
          proceed: false,
          closed: false,
          record: rec,
          reason: `Nightwatch cannot self-reset circuit breaker "${rec.subsystem}"; owner actor authorization is required.`
        };
      }

      if (rec.state === 'recovery_exhausted' && !isOwnerOverride) {
        return {
          proceed: false,
          closed: false,
          record: rec,
          reason: `Circuit "${rec.subsystem}" exhausted bounded recovery attempts (${rec.recoveryAttempts}/${rec.config.maxRecoveryAttempts}). Owner override required.`
        };
      }

      if (rec.state === 'open' && !isOwnerOverride) {
        const nextProbeMs = rec.nextProbeAt ? Date.parse(rec.nextProbeAt) : 0;
        if (now < nextProbeMs) {
          return {
            proceed: false,
            closed: false,
            record: rec,
            reason: `Cooldown still active for "${rec.subsystem}" until ${rec.nextProbeAt}.`
          };
        }
      }

      if (rec.recoveryAttempts >= rec.config.maxRecoveryAttempts && !isOwnerOverride) {
        rec.state = 'recovery_exhausted';
        rec.updatedAt = iso;
        saveStore(store, options.customBaseDir);
        return {
          proceed: false,
          closed: false,
          record: rec,
          reason: `Bounded recovery limit reached (${rec.recoveryAttempts}/${rec.config.maxRecoveryAttempts}).`
        };
      }

      // Enter half_open and persist immediately before running independent verifier
      rec.state = 'half_open';
      rec.recoveryAttempts += 1;
      rec.updatedAt = iso;
      saveStore(store, options.customBaseDir);
      return { proceed: true, record: rec };
    },
    { customBaseDir: options.customBaseDir }
  );

  if (!gateResult.proceed) {
    return {
      closed: Boolean(gateResult.closed),
      attempted: false,
      record: gateResult.record,
      reason: gateResult.reason || 'Recovery probe refused.'
    };
  }

  let outcome: CircuitVerificationOutcome;
  try {
    outcome = await verifyFn();
  } catch (err: any) {
    outcome = {
      ok: false,
      evidence: `Independent verification threw error: ${err?.message || 'unknown error'}`
    };
  }

  const afterNow = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const afterIso = new Date(afterNow).toISOString();
  const afterStore = loadStore(options.customBaseDir);
  const afterRec = ensureRecord(afterStore, subsystem);

  afterRec.lastVerificationEvidence = String(outcome.evidence || '').slice(0, 400);
  afterRec.updatedAt = afterIso;

  if (outcome.ok) {
    afterRec.state = 'closed';
    afterRec.consecutiveFailures = 0;
    afterRec.recoveryAttempts = 0;
    afterRec.openedAt = null;
    afterRec.nextProbeAt = null;
    afterRec.lastVerifiedAt = afterIso;
    saveStore(afterStore, options.customBaseDir);

    appendLedgerEvent(
      {
        eventType: 'CIRCUIT_BREAKER_VERIFIED_CLOSED',
        actor: options.actor || 'nightwatch.circuit_breaker',
        summary: `Closed circuit breaker "${afterRec.subsystem}" after independent verification passed: ${afterRec.lastVerificationEvidence}`,
        details: {
          subsystem: afterRec.subsystem,
          evidence: afterRec.lastVerificationEvidence
        }
      },
      options.customBaseDir
    );

    return {
      closed: true,
      attempted: true,
      record: afterRec,
      reason: `Verified recovery succeeded: ${afterRec.lastVerificationEvidence}`
    };
  }

  // Verification failed — NEVER close circuit
  afterRec.lastFailureReason = afterRec.lastVerificationEvidence || 'Independent recovery verification failed';
  afterRec.lastFailureAt = afterIso;
  if (afterRec.recoveryAttempts >= afterRec.config.maxRecoveryAttempts) {
    afterRec.state = 'recovery_exhausted';
    afterRec.nextProbeAt = null;
  } else {
    afterRec.state = 'open';
    afterRec.nextProbeAt = new Date(afterNow + afterRec.config.cooldownMs).toISOString();
  }
  saveStore(afterStore, options.customBaseDir);

  appendLedgerEvent(
    {
      eventType: afterRec.state === 'recovery_exhausted' ? 'CIRCUIT_BREAKER_RECOVERY_EXHAUSTED' : 'CIRCUIT_BREAKER_RECOVERY_FAILED',
      actor: options.actor || 'nightwatch.circuit_breaker',
      summary: `Recovery attempt ${afterRec.recoveryAttempts}/${afterRec.config.maxRecoveryAttempts} failed for "${afterRec.subsystem}": ${afterRec.lastVerificationEvidence}`,
      details: {
        subsystem: afterRec.subsystem,
        state: afterRec.state,
        recoveryAttempts: afterRec.recoveryAttempts,
        maxRecoveryAttempts: afterRec.config.maxRecoveryAttempts,
        evidence: afterRec.lastVerificationEvidence
      }
    },
    options.customBaseDir
  );

  return {
    closed: false,
    attempted: true,
    record: afterRec,
    reason:
      afterRec.state === 'recovery_exhausted'
        ? `Independent verification failed and bounded retries exhausted (${afterRec.recoveryAttempts}/${afterRec.config.maxRecoveryAttempts}).`
        : `Independent verification failed (${afterRec.recoveryAttempts}/${afterRec.config.maxRecoveryAttempts}); circuit remains open.`
  };
}
