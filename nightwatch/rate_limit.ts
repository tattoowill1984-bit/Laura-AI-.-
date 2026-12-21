import path from 'node:path';
import { atomicWriteJson, ensureNightwatchDirs, readJsonSafe, withNightwatchFileLock } from './storage.js';

export interface RateLimitBucketRecord {
  key: string;
  timestamps: number[];
  windowMs: number;
  limit: number;
  updatedAt: string;
}

export interface RateLimitStore {
  version: 1;
  updatedAt: string;
  buckets: Record<string, RateLimitBucketRecord>;
}

export interface RateLimitResult {
  allowed: boolean;
  key: string;
  limit: number;
  remaining: number;
  windowMs: number;
  countInWindow: number;
  resetAt: string;
  retryAfterMs: number;
  persisted: true;
  storageBackend: 'filesystem_atomic_json';
}

const MAX_BUCKETS = 1000;

function resolveRateLimitPath(customBaseDir?: string): string {
  const { root } = ensureNightwatchDirs(customBaseDir);
  return path.join(root, 'rate_limits.json');
}

function loadStore(customBaseDir?: string): RateLimitStore {
  const filePath = resolveRateLimitPath(customBaseDir);
  const loaded = readJsonSafe<Partial<RateLimitStore>>(filePath, {});
  const buckets =
    loaded && loaded.buckets && typeof loaded.buckets === 'object' && !Array.isArray(loaded.buckets)
      ? (loaded.buckets as Record<string, RateLimitBucketRecord>)
      : {};
  return {
    version: 1,
    updatedAt: typeof loaded?.updatedAt === 'string' ? loaded.updatedAt : new Date().toISOString(),
    buckets
  };
}

function saveStore(store: RateLimitStore, customBaseDir?: string): void {
  const now = Date.now();
  const kept: Array<[string, RateLimitBucketRecord]> = [];
  for (const [k, b] of Object.entries(store.buckets)) {
    if (!b || !Array.isArray(b.timestamps)) continue;
    const windowMs = Math.max(1000, Number(b.windowMs) || 60_000);
    const active = b.timestamps.filter((t) => typeof t === 'number' && now - t < windowMs);
    if (active.length > 0) {
      kept.push([k, { ...b, timestamps: active }]);
    }
  }
  kept.sort((a, b) => {
    const aLast = a[1].timestamps[a[1].timestamps.length - 1] || 0;
    const bLast = b[1].timestamps[b[1].timestamps.length - 1] || 0;
    return bLast - aLast;
  });
  const next: RateLimitStore = {
    version: 1,
    updatedAt: new Date().toISOString(),
    buckets: Object.fromEntries(kept.slice(0, MAX_BUCKETS))
  };
  atomicWriteJson(resolveRateLimitPath(customBaseDir), next);
}

/**
 * Persistent atomic sliding-window rate limiter.
 * Survives process restarts by storing bucket timestamps in .sovereign_state/nightwatch/rate_limits.json.
 * Note: single-node filesystem persistence — not a distributed multi-instance PostgreSQL/Redis limiter.
 */
export function consumePersistentRateLimit(
  input: {
    key: string;
    limit: number;
    windowMs: number;
    cost?: number;
    nowMs?: number;
    customBaseDir?: string;
  }
): RateLimitResult {
  const cleanKey = String(input.key || '').trim().slice(0, 180);
  if (!cleanKey) {
    throw new Error('Rate limit key cannot be empty');
  }
  const limit = Math.max(1, Math.floor(input.limit));
  const windowMs = Math.max(1000, Math.floor(input.windowMs));
  const cost = Math.max(1, Math.floor(input.cost ?? 1));
  const now = typeof input.nowMs === 'number' ? input.nowMs : Date.now();

  return withNightwatchFileLock(
    'rate_limits',
    () => {
      const store = loadStore(input.customBaseDir);
      const existing = store.buckets[cleanKey];
      const activeTimestamps = (existing?.timestamps || [])
        .filter((t) => typeof t === 'number' && now - t < windowMs)
        .sort((a, b) => a - b);

      if (activeTimestamps.length + cost > limit) {
        const oldest = activeTimestamps[0] ?? now;
        const retryAfterMs = Math.max(0, windowMs - (now - oldest));
        store.buckets[cleanKey] = {
          key: cleanKey,
          timestamps: activeTimestamps,
          windowMs,
          limit,
          updatedAt: new Date(now).toISOString()
        };
        saveStore(store, input.customBaseDir);
        return {
          allowed: false,
          key: cleanKey,
          limit,
          remaining: Math.max(0, limit - activeTimestamps.length),
          windowMs,
          countInWindow: activeTimestamps.length,
          resetAt: new Date(oldest + windowMs).toISOString(),
          retryAfterMs,
          persisted: true,
          storageBackend: 'filesystem_atomic_json'
        };
      }

      for (let i = 0; i < cost; i++) {
        activeTimestamps.push(now);
      }
      store.buckets[cleanKey] = {
        key: cleanKey,
        timestamps: activeTimestamps,
        windowMs,
        limit,
        updatedAt: new Date(now).toISOString()
      };
      saveStore(store, input.customBaseDir);

      const oldest = activeTimestamps[0] ?? now;
      return {
        allowed: true,
        key: cleanKey,
        limit,
        remaining: Math.max(0, limit - activeTimestamps.length),
        windowMs,
        countInWindow: activeTimestamps.length,
        resetAt: new Date(oldest + windowMs).toISOString(),
        retryAfterMs: 0,
        persisted: true,
        storageBackend: 'filesystem_atomic_json'
      };
    },
    { customBaseDir: input.customBaseDir }
  );
}

export function inspectPersistentRateLimits(customBaseDir?: string): {
  storageBackend: 'filesystem_atomic_json';
  bucketCount: number;
  buckets: RateLimitBucketRecord[];
} {
  const store = loadStore(customBaseDir);
  const buckets = Object.values(store.buckets);
  return {
    storageBackend: 'filesystem_atomic_json',
    bucketCount: buckets.length,
    buckets
  };
}
