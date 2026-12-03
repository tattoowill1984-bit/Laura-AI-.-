import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  HardeningState,
  NightwatchCase,
  NightwatchLedgerEntry,
  PlaybookExecutionRecord,
  QuarantineArtifactRecord,
  RollbackSnapshotRecord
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
  '*.notify.windows.com'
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
} {
  const root = resolveNightwatchRoot(customBaseDir);
  const canariesDir = path.join(root, 'canaries');
  const evidenceDir = path.join(root, 'evidence');
  const snapshotsDir = path.join(root, 'snapshots');
  for (const dir of [root, canariesDir, evidenceDir, snapshotsDir]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  return { root, canariesDir, evidenceDir, snapshotsDir };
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
  const loaded = readJsonSafe<Partial<HardeningState>>(filePath, fallback);
  if (!loaded || typeof loaded !== 'object') return fallback;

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
