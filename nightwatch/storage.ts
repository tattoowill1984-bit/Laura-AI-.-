import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  HardeningState,
  InvestigationFindingRecord,
  NightwatchCase,
  NightwatchLedgerEntry,
  PendingApprovalRecord,
  PlaybookExecutionRecord,
  QuarantineArtifactRecord,
  RemediationVerificationReport,
  RollbackSnapshotRecord,
  ThreatIntelCacheEntry
} from './models.js';

export const DEFAULT_EGRESS_ALLOWLIST_HOSTS: string[] = [
  'generativelanguage.googleapis.com',
  '*.googleapis.com',
  'accounts.google.com',
  'oauth2.googleapis.com',
  'api.openai.com',
  'api.anthropic.com',
  'html.duckduckgo.com',
  'duckduckgo.com',
  'en.wikipedia.org',
  '*.wikipedia.org',
  'upload.wikimedia.org',
  '*.wikimedia.org',
  'example.com',
  '*.example.com',
  'example.org',
  '*.example.org',
  'api.telegram.org',
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
  '*.push.services.mozilla.com',
  '*.push.apple.com',
  '*.notify.windows.com',
  'www.virustotal.com',
  'mb-api.abuse.ch',
  'urlhaus-api.abuse.ch',
  'api.abuseipdb.com',
  'api.osv.dev'
];

export function resolveNightwatchRoot(customBaseDir?: string): string {
  const stateRoot = customBaseDir
    ? path.resolve(customBaseDir)
    : path.resolve(process.cwd(), '.sovereign_state');
  return path.join(stateRoot, 'nightwatch');
}

export function ensureNightwatchDirs(customBaseDir?: string): {
  root: string;
  canariesDir: string;
  evidenceDir: string;
  snapshotsDir: string;
  quarantineVaultDir: string;
} {
  const root = resolveNightwatchRoot(customBaseDir);
  const canariesDir = path.join(root, 'canaries');
  const evidenceDir = path.join(root, 'evidence');
  const snapshotsDir = path.join(root, 'snapshots');
  const quarantineVaultDir = path.join(root, 'quarantine_vault');
  for (const dir of [root, canariesDir, evidenceDir, snapshotsDir, quarantineVaultDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
  return { root, canariesDir, evidenceDir, snapshotsDir, quarantineVaultDir };
}

export function resolveConfinedPath(baseDir: string, targetFilename: string): string {
  const canonicalBase = path.resolve(baseDir);
  const candidate = path.resolve(canonicalBase, targetFilename);
  if (candidate !== canonicalBase && !candidate.startsWith(canonicalBase + path.sep)) {
    throw new Error(`Path escapes confined Nightwatch directory: ${targetFilename}`);
  }
  return candidate;
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function readJsonSafe<T>(filePath: string, fallback: T): T {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed as T;
  } catch {
    return fallback;
  }
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + Math.max(1, ms);
    while (Date.now() < end) {
      // fallback busy-wait only if Atomics.wait is disallowed
    }
  }
}

/**
 * Exclusive inter-process file lock using atomic O_CREAT|O_EXCL ('wx') lockfiles.
 * Prevents read-modify-write lost updates and ledger chain forks across concurrent workers/processes.
 */
export function withNightwatchFileLock<T>(
  lockName: string,
  fn: () => T,
  options: { customBaseDir?: string; timeoutMs?: number; staleMs?: number } = {}
): T {
  const { root } = ensureNightwatchDirs(options.customBaseDir);
  const safeName = lockName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const lockPath = path.join(root, `.${safeName}.lock`);
  const timeoutMs = options.timeoutMs ?? 8000;
  const staleMs = options.staleMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;

  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    } catch (err: any) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      // Recover stale locks left by crashed processes
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared concurrently; retry immediately
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring Nightwatch file lock "${safeName}" after ${timeoutMs}ms.`);
      }
      sleepSyncMs(12 + Math.floor(Math.random() * 18));
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

const keyCache = new Map<string, string>();

export function getNightwatchHmacKey(customBaseDir?: string): string {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const cached = keyCache.get(root);
  if (cached) return cached;

  const keyPath = path.join(root, '.nw_hmac_key');
  if (fs.existsSync(keyPath)) {
    try {
      const existing = fs.readFileSync(keyPath, 'utf8').trim();
      if (existing.length >= 32) {
        keyCache.set(root, existing);
        return existing;
      }
    } catch {}
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(keyPath, generated, { encoding: 'utf8', mode: 0o600 });
  } catch {}
  keyCache.set(root, generated);
  return generated;
}

export function createDefaultHardeningState(): HardeningState {
  const envExtra = String(process.env.NIGHTWATCH_EGRESS_ALLOWLIST || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const envModeRaw = String(process.env.NIGHTWATCH_EGRESS_MODE || '').trim().toLowerCase();
  const mode =
    envModeRaw === 'open' || envModeRaw === 'locked' || envModeRaw === 'allowlist'
      ? envModeRaw
      : 'allowlist';

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    lockdown: {
      active: false,
      reason: null,
      activatedAt: null,
      activatedBy: null
    },
    frozenCapabilities: {},
    egress: {
      mode,
      allowlistHosts: Array.from(new Set([...DEFAULT_EGRESS_ALLOWLIST_HOSTS, ...envExtra])),
      blockedHosts: []
    },
    baselines: {},
    canaries: {}
  };
}

export function loadHardeningState(customBaseDir?: string): HardeningState {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const filePath = path.join(root, 'hardening_state.json');
  const fallback = createDefaultHardeningState();

  // Fail-closed: if hardening_state.json EXISTS but cannot be read or parsed as JSON,
  // engage synthetic lockdown + full capability freeze instead of silently allowing tools.
  if (!fs.existsSync(filePath)) {
    return fallback;
  }

  let loaded: Partial<HardeningState>;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('hardening_state.json is not a valid object');
    }
    loaded = parsed as Partial<HardeningState>;
  } catch (err: any) {
    const now = new Date().toISOString();
    const failReason = `Fail-closed lockdown: hardening_state.json is corrupt or unreadable (${err?.message || 'parse error'}).`;
    return {
      ...fallback,
      updatedAt: now,
      lockdown: {
        active: true,
        reason: failReason,
        activatedAt: now,
        activatedBy: 'nightwatch-fail-closed'
      },
      frozenCapabilities: {
        file_write: { capability: 'file_write', reason: failReason, frozenAt: now, frozenBy: 'nightwatch-fail-closed' },
        outbound_web: { capability: 'outbound_web', reason: failReason, frozenAt: now, frozenBy: 'nightwatch-fail-closed' },
        external_comms: { capability: 'external_comms', reason: failReason, frozenAt: now, frozenBy: 'nightwatch-fail-closed' },
        llm_external: { capability: 'llm_external', reason: failReason, frozenAt: now, frozenBy: 'nightwatch-fail-closed' },
        autonomous_tools: { capability: 'autonomous_tools', reason: failReason, frozenAt: now, frozenBy: 'nightwatch-fail-closed' }
      },
      egress: {
        ...fallback.egress,
        mode: 'locked'
      }
    };
  }

  const mode =
    loaded.egress?.mode === 'open' || loaded.egress?.mode === 'locked' || loaded.egress?.mode === 'allowlist'
      ? loaded.egress.mode
      : 'allowlist';

  return {
    version: 1,
    updatedAt: typeof loaded.updatedAt === 'string' ? loaded.updatedAt : fallback.updatedAt,
    lockdown: {
      active: Boolean(loaded.lockdown?.active),
      reason: typeof loaded.lockdown?.reason === 'string' ? loaded.lockdown.reason : null,
      activatedAt: typeof loaded.lockdown?.activatedAt === 'string' ? loaded.lockdown.activatedAt : null,
      activatedBy: typeof loaded.lockdown?.activatedBy === 'string' ? loaded.lockdown.activatedBy : null
    },
    frozenCapabilities:
      loaded.frozenCapabilities && typeof loaded.frozenCapabilities === 'object'
        ? loaded.frozenCapabilities
        : {},
    egress: {
      mode,
      allowlistHosts: Array.isArray(loaded.egress?.allowlistHosts)
        ? Array.from(new Set(loaded.egress.allowlistHosts.map((h) => String(h).toLowerCase())))
        : fallback.egress.allowlistHosts,
      blockedHosts: Array.isArray(loaded.egress?.blockedHosts)
        ? Array.from(new Set(loaded.egress.blockedHosts.map((h) => String(h).toLowerCase())))
        : []
    },
    baselines: loaded.baselines && typeof loaded.baselines === 'object' ? loaded.baselines : {},
    canaries: loaded.canaries && typeof loaded.canaries === 'object' ? loaded.canaries : {}
  };
}

export function saveHardeningState(state: HardeningState, customBaseDir?: string): HardeningState {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const updated: HardeningState = {
    ...state,
    version: 1,
    updatedAt: new Date().toISOString()
  };
  atomicWriteJson(path.join(root, 'hardening_state.json'), updated);
  return updated;
}

export function loadCases(customBaseDir?: string): NightwatchCase[] {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<NightwatchCase[]>(path.join(root, 'cases.json'), []);
  return Array.isArray(raw) ? raw : [];
}

export function saveCases(cases: NightwatchCase[], customBaseDir?: string): void {
  const { root } = ensureNightwatchDirs(customBaseDir);
  atomicWriteJson(path.join(root, 'cases.json'), cases.slice(-300));
}

export function loadLedgerChain(customBaseDir?: string): NightwatchLedgerEntry[] {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<NightwatchLedgerEntry[]>(path.join(root, 'ledger_chain.json'), []);
  return Array.isArray(raw) ? raw : [];
}

export function saveLedgerChain(entries: NightwatchLedgerEntry[], customBaseDir?: string): void {
  const { root } = ensureNightwatchDirs(customBaseDir);
  atomicWriteJson(path.join(root, 'ledger_chain.json'), entries);
}

export function loadPlaybookRuns(customBaseDir?: string): PlaybookExecutionRecord[] {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<PlaybookExecutionRecord[]>(path.join(root, 'playbook_runs.json'), []);
  return Array.isArray(raw) ? raw : [];
}

export function savePlaybookRuns(runs: PlaybookExecutionRecord[], customBaseDir?: string): void {
  const { root } = ensureNightwatchDirs(customBaseDir);
  atomicWriteJson(path.join(root, 'playbook_runs.json'), runs.slice(-500));
}

export function loadQuarantineRecords(customBaseDir?: string): QuarantineArtifactRecord[] {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<QuarantineArtifactRecord[]>(path.join(root, 'quarantine.json'), []);
  return Array.isArray(raw) ? raw : [];
}

export function saveQuarantineRecords(records: QuarantineArtifactRecord[], customBaseDir?: string): void {
  const { root } = ensureNightwatchDirs(customBaseDir);
  atomicWriteJson(path.join(root, 'quarantine.json'), records.slice(-300));
}

export function loadRollbackSnapshots(customBaseDir?: string): RollbackSnapshotRecord[] {
  const { snapshotsDir } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<RollbackSnapshotRecord[]>(path.join(snapshotsDir, 'index.json'), []);
  return Array.isArray(raw) ? raw : [];
}

export function saveRollbackSnapshots(records: RollbackSnapshotRecord[], customBaseDir?: string): void {
  const { snapshotsDir } = ensureNightwatchDirs(customBaseDir);
  atomicWriteJson(path.join(snapshotsDir, 'index.json'), records.slice(-100));
}

export function loadInvestigationFindings(customBaseDir?: string): InvestigationFindingRecord[] {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<InvestigationFindingRecord[]>(path.join(root, 'findings.json'), []);
  return Array.isArray(raw) ? raw : [];
}

export function saveInvestigationFindings(records: InvestigationFindingRecord[], customBaseDir?: string): void {
  const { root } = ensureNightwatchDirs(customBaseDir);
  atomicWriteJson(path.join(root, 'findings.json'), records.slice(-600));
}

export function loadThreatIntelCache(customBaseDir?: string): Record<string, ThreatIntelCacheEntry> {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<Record<string, ThreatIntelCacheEntry>>(path.join(root, 'threat_intel_cache.json'), {});
  return raw && typeof raw === 'object' ? raw : {};
}

export function saveThreatIntelCache(cache: Record<string, ThreatIntelCacheEntry>, customBaseDir?: string): void {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const entries = Object.entries(cache)
    .sort((a, b) => (b[1]?.expiresAtMs || 0) - (a[1]?.expiresAtMs || 0))
    .slice(0, 400);
  atomicWriteJson(path.join(root, 'threat_intel_cache.json'), Object.fromEntries(entries));
}

export function loadPendingApprovals(customBaseDir?: string): PendingApprovalRecord[] {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<PendingApprovalRecord[]>(path.join(root, 'approvals.json'), []);
  return Array.isArray(raw) ? raw : [];
}

export function savePendingApprovals(records: PendingApprovalRecord[], customBaseDir?: string): void {
  const { root } = ensureNightwatchDirs(customBaseDir);
  atomicWriteJson(path.join(root, 'approvals.json'), records.slice(-300));
}

export function loadRemediationReports(customBaseDir?: string): RemediationVerificationReport[] {
  const { root } = ensureNightwatchDirs(customBaseDir);
  const raw = readJsonSafe<RemediationVerificationReport[]>(path.join(root, 'remediation_reports.json'), []);
  return Array.isArray(raw) ? raw : [];
}

export function saveRemediationReports(records: RemediationVerificationReport[], customBaseDir?: string): void {
  const { root } = ensureNightwatchDirs(customBaseDir);
  atomicWriteJson(path.join(root, 'remediation_reports.json'), records.slice(-300));
}
