import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type LaruaRole = 'INSPECT' | 'OPERATE' | 'ADMINISTER';

export interface SessionRecord {
  id: string;
  role: LaruaRole;
  createdAt: number;
  expiresAt: number;
}

interface PersistedSessionEntry {
  tokenHash: string;
  role: LaruaRole;
  createdAt: number;
  expiresAt: number;
  ttlMs: number;
  lastSeenAt: number;
}

interface OwnerAuthFileRecord {
  version: 1;
  algorithm: 'scrypt';
  salt: string;
  hash: string;
  claimedAt: string;
}

export interface OwnerAuthStatusSnapshot {
  needsFirstRunClaim: boolean;
  envPasscodeConfigured: boolean;
  ownerClaimed: boolean;
}

export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const SLIDING_RENEWAL_INTERVAL_MS = 60 * 60 * 1000; // Refresh persisted expiry at most once per hour
const MAX_PERSISTED_SESSIONS = 200;

const activeSessionsByHash = new Map<string, PersistedSessionEntry>();
const failedAuthAttempts = new Map<string, { count: number; resetAt: number }>();

function getStateDir(): string {
  return path.join(process.cwd(), '.sovereign_state');
}

export function getSessionsFilePath(): string {
  const override = process.env.LARUA_SESSIONS_FILE;
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  return path.join(getStateDir(), 'owner_sessions.json');
}

export function getOwnerAuthFilePath(): string {
  const override = process.env.LARUA_OWNER_AUTH_FILE;
  if (override && override.trim()) {
    return path.resolve(override.trim());
  }
  return path.join(getStateDir(), 'owner_auth.json');
}

function ensureParentDir(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function atomicWritePrivateJson(filePath: string, data: unknown): void {
  ensureParentDir(filePath);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function hashSessionId(sessionId: string): string {
  return crypto.createHash('sha256').update(sessionId).digest('hex');
}

function isValidRole(role: unknown): role is LaruaRole {
  return role === 'INSPECT' || role === 'OPERATE' || role === 'ADMINISTER';
}

function loadDiskSessions(): Map<string, PersistedSessionEntry> {
  const filePath = getSessionsFilePath();
  const map = new Map<string, PersistedSessionEntry>();
  if (!fs.existsSync(filePath)) return map;

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const list: unknown[] = Array.isArray(parsed?.sessions) ? parsed.sessions : Array.isArray(parsed) ? parsed : [];
    const now = Date.now();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Partial<PersistedSessionEntry>;
      if (
        typeof entry.tokenHash === 'string' &&
        /^[a-f0-9]{64}$/i.test(entry.tokenHash) &&
        isValidRole(entry.role) &&
        typeof entry.createdAt === 'number' &&
        typeof entry.expiresAt === 'number' &&
        entry.expiresAt > now
      ) {
        map.set(entry.tokenHash, {
          tokenHash: entry.tokenHash,
          role: entry.role,
          createdAt: entry.createdAt,
          expiresAt: entry.expiresAt,
          ttlMs: typeof entry.ttlMs === 'number' && entry.ttlMs > 0 ? entry.ttlMs : DEFAULT_SESSION_TTL_MS,
          lastSeenAt: typeof entry.lastSeenAt === 'number' ? entry.lastSeenAt : entry.createdAt
        });
      }
    }
  } catch {
    // Ignore malformed disk file gracefully
  }
  return map;
}

function persistSessionsToDisk(): void {
  try {
    const now = Date.now();
    const diskMap = loadDiskSessions();
    for (const [k, v] of activeSessionsByHash.entries()) {
      if (v.expiresAt > now && v.ttlMs > 0) {
        diskMap.set(k, v);
      }
    }
    const validEntries = Array.from(diskMap.values())
      .filter((entry) => entry.expiresAt > now && entry.ttlMs > 0)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .slice(0, MAX_PERSISTED_SESSIONS);

    atomicWritePrivateJson(getSessionsFilePath(), {
      version: 1,
      updatedAt: new Date().toISOString(),
      sessions: validEntries
    });
  } catch {
    // Non-fatal if filesystem is read-only during a specific test
  }
}

export function clearInMemorySessionsForTesting(): void {
  activeSessionsByHash.clear();
}

export function createAuthenticatedSession(
  role: LaruaRole = 'OPERATE',
  ttlMs: number = DEFAULT_SESSION_TTL_MS
): SessionRecord {
  const id = 'larua_sess_' + crypto.randomBytes(24).toString('hex');
  const tokenHash = hashSessionId(id);
  const now = Date.now();
  const expiresAt = now + ttlMs;
  const entry: PersistedSessionEntry = {
    tokenHash,
    role,
    createdAt: now,
    expiresAt,
    ttlMs,
    lastSeenAt: now
  };
  activeSessionsByHash.set(tokenHash, entry);
  if (ttlMs > 0) {
    persistSessionsToDisk();
  }
  return {
    id,
    role,
    createdAt: now,
    expiresAt
  };
}

export function validateSession(sessionId: string): SessionRecord | null {
  if (!sessionId || typeof sessionId !== 'string') return null;
  const clean = sessionId.trim();
  if (!clean) return null;

  const tokenHash = hashSessionId(clean);
  let entry = activeSessionsByHash.get(tokenHash);

  if (!entry) {
    const diskMap = loadDiskSessions();
    const fromDisk = diskMap.get(tokenHash);
    if (fromDisk) {
      entry = fromDisk;
      activeSessionsByHash.set(tokenHash, entry);
    }
  }

  if (!entry) return null;

  const now = Date.now();
  if (now > entry.expiresAt) {
    activeSessionsByHash.delete(tokenHash);
    persistSessionsToDisk();
    return null;
  }

  if (entry.ttlMs > 0 && now - entry.lastSeenAt > SLIDING_RENEWAL_INTERVAL_MS) {
    entry.lastSeenAt = now;
    entry.expiresAt = now + entry.ttlMs;
    persistSessionsToDisk();
  }

  return {
    id: clean,
    role: entry.role,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt
  };
}

export function revokeSession(sessionId: string): boolean {
  if (!sessionId || typeof sessionId !== 'string') return false;
  const clean = sessionId.trim();
  if (!clean) return false;
  const tokenHash = hashSessionId(clean);
  const existedInMem = activeSessionsByHash.delete(tokenHash);

  const diskMap = loadDiskSessions();
  const existedOnDisk = diskMap.delete(tokenHash);
  if (existedOnDisk) {
    try {
      const validEntries = Array.from(diskMap.values()).filter((e) => e.expiresAt > Date.now());
      atomicWritePrivateJson(getSessionsFilePath(), {
        version: 1,
        updatedAt: new Date().toISOString(),
        sessions: validEntries
      });
    } catch {
      // ignore
    }
  }
  return existedInMem || existedOnDisk;
}

function loadOwnerAuthRecord(): OwnerAuthFileRecord | null {
  const filePath = getOwnerAuthFilePath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<OwnerAuthFileRecord>;
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.algorithm === 'scrypt' &&
      typeof parsed.salt === 'string' &&
      typeof parsed.hash === 'string' &&
      parsed.salt.length >= 16 &&
      parsed.hash.length >= 64
    ) {
      return parsed as OwnerAuthFileRecord;
    }
  } catch {
    return null;
  }
  return null;
}

export function getOwnerAuthStatus(): OwnerAuthStatusSnapshot {
  const envPasscodeConfigured = Boolean(
    process.env.LARUA_OWNER_PASSCODE && process.env.LARUA_OWNER_PASSCODE.trim().length > 0
  );
  const ownerClaimed = Boolean(loadOwnerAuthRecord());
  return {
    needsFirstRunClaim: !envPasscodeConfigured && !ownerClaimed,
    envPasscodeConfigured,
    ownerClaimed
  };
}

export function claimOwnerPasscode(passcode: unknown): {
  ok: boolean;
  status?: number;
  error?: string;
  message?: string;
} {
  const status = getOwnerAuthStatus();
  if (status.envPasscodeConfigured) {
    return {
      ok: false,
      status: 403,
      error: 'ENV_LOCKED',
      message: 'An owner passcode is configured via server environment secrets; first-run claim is disabled.'
    };
  }
  if (status.ownerClaimed) {
    return {
      ok: false,
      status: 409,
      error: 'ALREADY_CLAIMED',
      message: 'Owner passcode has already been claimed. Sign in with your passcode or bridge token.'
    };
  }

  if (typeof passcode !== 'string') {
    return { ok: false, status: 400, error: 'INVALID_PASSCODE', message: 'Passcode must be a string.' };
  }
  const trimmed = passcode.trim();
  if (trimmed.length < 4 || trimmed.length > 128) {
    return {
      ok: false,
      status: 400,
      error: 'INVALID_PASSCODE',
      message: 'Passcode must be between 4 and 128 characters.'
    };
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(trimmed, salt, 64).toString('hex');
  const record: OwnerAuthFileRecord = {
    version: 1,
    algorithm: 'scrypt',
    salt,
    hash,
    claimedAt: new Date().toISOString()
  };

  const filePath = getOwnerAuthFilePath();
  ensureParentDir(filePath);
  try {
    const fd = fs.openSync(filePath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(record, null, 2), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true };
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      return {
        ok: false,
        status: 409,
        error: 'ALREADY_CLAIMED',
        message: 'Owner passcode has already been claimed.'
      };
    }
    return {
      ok: false,
      status: 500,
      error: 'CLAIM_FAILED',
      message: err?.message || 'Unable to store claimed owner passcode.'
    };
  }
}

export function verifyOwnerPasscode(passcode: unknown): boolean {
  if (typeof passcode !== 'string') return false;
  const trimmed = passcode.trim();
  if (!trimmed || trimmed.length > 128) return false;

  const envPasscode = process.env.LARUA_OWNER_PASSCODE?.trim();
  if (envPasscode && envPasscode.length > 0) {
    const a = crypto.createHash('sha256').update(trimmed).digest();
    const b = crypto.createHash('sha256').update(envPasscode).digest();
    return crypto.timingSafeEqual(a, b);
  }

  const record = loadOwnerAuthRecord();
  if (!record) return false;

  try {
    const derived = crypto.scryptSync(trimmed, record.salt, 64);
    const stored = Buffer.from(record.hash, 'hex');
    if (derived.length !== stored.length) return false;
    return crypto.timingSafeEqual(derived, stored);
  } catch {
    return false;
  }
}

export function checkAuthRateLimit(clientKey: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const entry = failedAuthAttempts.get(clientKey);
  if (!entry || now >= entry.resetAt) {
    return { allowed: true };
  }
  if (entry.count >= 10) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
    };
  }
  return { allowed: true };
}

export function recordAuthFailure(clientKey: string): void {
  const now = Date.now();
  const entry = failedAuthAttempts.get(clientKey);
  if (!entry || now >= entry.resetAt) {
    failedAuthAttempts.set(clientKey, { count: 1, resetAt: now + 5 * 60 * 1000 });
  } else {
    entry.count += 1;
  }
}

export function clearAuthFailures(clientKey: string): void {
  failedAuthAttempts.delete(clientKey);
}

function isLocalLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase().trim();
  const hostname = clean.replace(/:\d+$/, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '0.0.0.0' || hostname === '[::1]';
}

/**
 * Determines whether an incoming browser UI request originates from the owner's
 * trusted local/dev preview workspace (e.g. NODE_ENV=development on ais-dev-* or localhost)
 * as opposed to an external/shared deployment (ais-pre-*) or unauthenticated API script.
 */
export function isTrustedDevWorkspaceRequest(req: { headers?: Record<string, any> } | undefined): boolean {
  if (!req || !req.headers) return false;
  if (process.env.NODE_ENV !== 'development') return false;

  const kService = String(process.env.K_SERVICE || '').trim().toLowerCase();
  if (kService.startsWith('ais-pre-')) {
    return false;
  }

  const headers = req.headers;
  const requestedWith = String(headers['x-requested-with'] || '').trim().toLowerCase();
  if (requestedWith !== 'laruaui') {
    return false;
  }

  const cookieHeader = String(headers.cookie || '');
  if (/\blarua_manual_signout=1\b/.test(cookieHeader)) {
    return false;
  }

  const hostHeader = String(headers['x-forwarded-host'] || headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!hostHeader || hostHeader.startsWith('ais-pre-')) {
    return false;
  }

  const originHeader = typeof headers.origin === 'string' ? headers.origin.trim() : '';
  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      if (originHost !== hostHeader) {
        return false;
      }
    } catch {
      return false;
    }
  }

  const rawAppUrl = (process.env.APP_URL || '').trim();
  if (rawAppUrl) {
    try {
      const appHost = new URL(rawAppUrl).host.toLowerCase();
      if (appHost.startsWith('ais-pre-')) {
        return false;
      }
      if (appHost.startsWith('ais-dev-')) {
        return hostHeader === appHost || isLocalLoopbackHost(hostHeader);
      }
      return hostHeader === appHost || isLocalLoopbackHost(hostHeader);
    } catch {
      return isLocalLoopbackHost(hostHeader);
    }
  }

  return isLocalLoopbackHost(hostHeader) || hostHeader.startsWith('ais-dev-');
}

