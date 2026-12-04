// century_memory.ts — Architecture Spec 002 (v2) Natively Implemented in TypeScript
// Design rule: every claim the spec makes is ENFORCED in code or REPORTED honestly.
//
// * Canonical records are immutable (SQLite triggers). Lifecycle (layer/status) lives in an
//   append-only event table, so consolidation never rewrites history.
// * Private data is AES-256-GCM encrypted under per-subject keys held in a SEPARATE KeyVault
//   SQLite database (PRAGMA secure_delete=ON). Main-DB backups never contain keys. Erasure = destroy the key.
// * Everything derived from private data (summaries, beliefs) is encrypted under the same key,
//   so one key destruction covers the whole dependency tree.
// * Content hashes of private records are keyed MACs (HMAC-SHA256 under derived key), so they die with the key.
// * All consequential actions go into a SHA-256 hash-chained audit log.
// * Beliefs are bitemporal (valid_from/to, tx_from/to). Quarantine is itself a timed event:
//   history stays reconstructable (audit view) while active behavior excludes quarantined beliefs.
// * Foundational amendments need Ed25519 signatures from the CURRENT human steward roster
//   (quorum + 30-day cooling-off on consequential amendments). AI identities can propose, never approve.
// * Retrieval index is derived data: rebuildable from canonical text under any embedder,
//   and a model swap only goes live if golden queries still pass (unless forced).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const LAYERS = [
  'working',
  'episodic',
  'semantic',
  'procedural',
  'historical',
  'foundational'
] as const;

export type LayerName = (typeof LAYERS)[number];
export type SensitivityLevel = 'public' | 'private' | 'security_incident';

export const COOLING_OFF_DAYS = 30;

export const HONEST_LIMITS: readonly string[] = [
  'SQL triggers stop application bugs and accidental mutations, not someone with raw write access to the SQLite file. verifyIntegrity() and the hash-chained audit log detect tampering; full WORM prevention requires append-only OS/off-site anchoring of the latest audit hash.',
  'Cryptographic erasure covers stores managed by this system (primary KeyVault + registered vault backups). Plaintext copied or exported outside managed stores cannot be reclaimed, and main-DB backups still retain ciphertext (unreadable without the destroyed key).',
  'Vault backups protect keys and must be scrubbed on erasure; unreachable registered vault backups are detected and explicitly reported.',
  'Private subject-keyed records and derived private summaries/beliefs are NEVER added to the vector index (embeddings leak semantic content).',
  'Quarantine propagates to summaries and beliefs sourced from the quarantined record; derived belief-on-belief chains are reported via trace() rather than inferred.',
  'Consolidation signals (novelty, relevance, recurrence, evidence, sensitivity) are supplied by the caller; auditDiscards() re-evaluates recorded signals against newer policies.',
  'Steward Ed25519 private keys must live strictly offline, outside this runtime process and database.',
  'The built-in hash-trick embedder is a dependency-free stand-in; plug in a neural embedder via registerEmbedder().'
];

// RFC 8410 Ed25519 ASN.1 DER prefixes for 32-byte raw keys
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// ----------------------------------------------------------------------------
// Pure Cryptographic, Canonical JSON, Temporal, and Path Helpers
// ----------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Normalize YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ to canonical YYYY-MM-DDTHH:MM:SSZ UTC string
 * so lexicographical string comparison equals exact temporal comparison.
 */
export function ts(value: string): string {
  if (typeof value !== 'string') {
    throw new Error(`timestamp must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ, got ${String(value)}`);
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  let y: number;
  let m: number;
  let d: number;
  let hh = 0;
  let mm = 0;
  let ss = 0;

  if (dateOnly) {
    y = Number(dateOnly[1]);
    m = Number(dateOnly[2]);
    d = Number(dateOnly[3]);
  } else {
    const fullIso = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(value);
    if (!fullIso) {
      throw new Error(`timestamp must be YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ, got ${JSON.stringify(value)}`);
    }
    y = Number(fullIso[1]);
    m = Number(fullIso[2]);
    d = Number(fullIso[3]);
    hh = Number(fullIso[4]);
    mm = Number(fullIso[5]);
    ss = Number(fullIso[6]);
  }

  if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) {
    throw new Error(`timestamp has out-of-range fields: ${JSON.stringify(value)}`);
  }
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d ||
    dt.getUTCHours() !== hh ||
    dt.getUTCMinutes() !== mm ||
    dt.getUTCSeconds() !== ss
  ) {
    throw new Error(`invalid calendar timestamp: ${JSON.stringify(value)}`);
  }
  return `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}T${pad2(hh)}:${pad2(mm)}:${pad2(ss)}Z`;
}

export function nowUtcTs(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function addDays(t: string, days: number): string {
  const normalized = ts(t);
  const ms = Date.parse(normalized) + days * 86_400_000;
  const dt = new Date(ms);
  return (
    `${String(dt.getUTCFullYear()).padStart(4, '0')}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}` +
    `T${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}:${pad2(dt.getUTCSeconds())}Z`
  );
}

function sortKeysDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : sortKeysDeep(item)));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (val !== undefined) {
      sorted[key] = sortKeysDeep(val);
    }
  }
  return sorted;
}

/** Canonical compact JSON with recursively sorted keys (no whitespace). */
export function canon(obj: unknown): string {
  return JSON.stringify(sortKeysDeep(obj));
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function fileSha256Hex(filePath: string): string {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(65536);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      h.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

export function encryptAes256Gcm(plaintext: string, keyHex: string, aad: string): string {
  const key = Buffer.from(keyHex, 'hex');
  if (key.length !== 32) {
    throw new Error('AES-256-GCM key must be 32 bytes (64 hex chars)');
  }
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, enc, tag]).toString('hex');
}

export function decryptAes256Gcm(cipherHex: string, keyHex: string, aad: string): string {
  const raw = Buffer.from(cipherHex, 'hex');
  const key = Buffer.from(keyHex, 'hex');
  if (key.length !== 32 || raw.length < 28) {
    throw new Error('Invalid AES-256-GCM payload or key length');
  }
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return dec.toString('utf8');
}

/** Keyed content hash (separate derived key). Unverifiable and unguessable once key is destroyed. */
export function keyedMac(keyHex: string, text: string): string {
  const key = Buffer.from(keyHex, 'hex');
  const mk = crypto.createHmac('sha256', key).update('content-hash-v1', 'utf8').digest();
  return crypto.createHmac('sha256', mk).update(text, 'utf8').digest('hex');
}

function isValidHexBytes(hex: string, expectedBytes: number): boolean {
  return typeof hex === 'string' && hex.length === expectedBytes * 2 && /^[0-9a-f]+$/i.test(hex);
}

/**
 * Generates an Ed25519 steward keypair as raw 32-byte hex strings.
 * Keep privateHex strictly OFFLINE, never persisted inside this runtime or database.
 */
export function generateStewardKey(): { privateHex: string; publicHex: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privDer = privateKey.export({ format: 'der', type: 'pkcs8' });
  const pubDer = publicKey.export({ format: 'der', type: 'spki' });
  return {
    privateHex: privDer.subarray(privDer.length - 32).toString('hex'),
    publicHex: pubDer.subarray(pubDer.length - 32).toString('hex')
  };
}

export function signDigest(privateHex: string, digestHex: string): string {
  if (!isValidHexBytes(privateHex, 32)) {
    throw new Error('Ed25519 private key must be 32 bytes (64 hex chars)');
  }
  if (!/^[0-9a-f]+$/i.test(digestHex) || digestHex.length === 0 || digestHex.length % 2 !== 0) {
    throw new Error('Digest must be non-empty even-length hex');
  }
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(privateHex, 'hex')]);
  const keyObj = crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  return crypto.sign(null, Buffer.from(digestHex, 'hex'), keyObj).toString('hex');
}

export function verifyEd25519Signature(publicHex: string, sigHex: string, digestHex: string): boolean {
  try {
    if (!isValidHexBytes(publicHex, 32) || !isValidHexBytes(sigHex, 64)) {
      return false;
    }
    if (!/^[0-9a-f]+$/i.test(digestHex) || digestHex.length === 0 || digestHex.length % 2 !== 0) {
      return false;
    }
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicHex, 'hex')]);
    const pubKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(digestHex, 'hex'), pubKey, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

/**
 * Validates that a file path resolves strictly inside allowedRootDir (blocks traversal & symlink escapes).
 */
export function validateContainmentPath(targetPath: string, allowedRootDir: string): string {
  if (!targetPath || typeof targetPath !== 'string' || targetPath.includes('\0')) {
    throw new Error('Invalid file path');
  }
  const resolvedRoot = path.resolve(allowedRootDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });
  const canonicalRoot = fs.realpathSync(resolvedRoot);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(canonicalRoot, targetPath);

  if (candidate !== canonicalRoot && !candidate.startsWith(canonicalRoot + path.sep)) {
    throw new Error('Access denied: path resolves outside allowed boundary');
  }

  // Verify existing parent directory canonical path (prevents parent symlink escapes)
  const parentDir = path.dirname(candidate);
  if (fs.existsSync(parentDir)) {
    const canonicalParent = fs.realpathSync(parentDir);
    if (canonicalParent !== canonicalRoot && !canonicalParent.startsWith(canonicalRoot + path.sep)) {
      throw new Error('Access denied: symlink parent resolves outside allowed boundary');
    }
  }
  if (fs.existsSync(candidate)) {
    const canonicalExisting = fs.realpathSync(candidate);
    if (canonicalExisting !== canonicalRoot && !canonicalExisting.startsWith(canonicalRoot + path.sep)) {
      throw new Error('Access denied: target symlink resolves outside allowed boundary');
    }
  }
  return candidate;
}

// ----------------------------------------------------------------------------
// Pluggable Embedders (Derived Data Only, Never Source of Truth)
// ----------------------------------------------------------------------------

export type EmbedderFn = (text: string) => number[];

export function makeHashEmbedder(dim = 1024, bigrams = false): EmbedderFn {
  return (text: string): number[] => {
    const toks = (text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
    const feats = [...toks];
    if (bigrams) {
      for (let i = 0; i < toks.length - 1; i++) {
        feats.push(`${toks[i]}_${toks[i + 1]}`);
      }
    }
    const vec = new Array<number>(dim).fill(0);
    for (const f of feats) {
      const h = parseInt(sha256Hex(f).slice(0, 8), 16);
      // Use unsigned shift >>> 31 to match Python's bit 31 check cleanly
      vec[h % dim] += ((h >>> 31) & 1) ? 1.0 : -1.0;
    }
    let normSq = 0;
    for (let i = 0; i < vec.length; i++) {
      normSq += vec[i] * vec[i];
    }
    const norm = Math.sqrt(normSq) || 1.0;
    return vec.map((x) => x / norm);
  };
}

// ----------------------------------------------------------------------------
// Consolidation Policy & Domain Interfaces
// ----------------------------------------------------------------------------

export interface RetentionSignals {
  novelty: number;
  relevance: number;
  recurrence: number;
  evidence?: boolean;
  unresolvedContradiction?: boolean;
  historicalSignificance?: boolean;
  sensitivity?: SensitivityLevel;
  explicitDeleteRequested?: boolean;
}

export type ConsolidationPolicyFn = (
  signals: RetentionSignals
) => [decision: string, reason: string, destLayer: LayerName | null, resultingStatus: string];

export interface ConsolidationResult {
  decisionId: string;
  recordId: string;
  decision: string;
  reason: string;
  summaryId: string | null;
  verified: boolean;
}

export interface CenturyRecord {
  recordId: string;
  content: string;
  layer: string;
  status: string;
  origin: string;
  trustState: string;
  createdAt: string;
  contentHash: string;
  quarantinedAt: string | null;
  encrypted: boolean;
  subjectId?: string | null;
}

export interface MemoryEdge {
  edgeId: string;
  sourceId: string;
  targetId: string;
  relation: string;
  weight: number;
  evidenceRecordId?: string | null;
  createdAt: string;
}

export interface WorkingContextEntry<T = any> {
  scopeKey: string;
  payload: T;
  updatedAt: string;
  expiresAt: string | null;
}

export interface HybridSearchOptions {
  k?: number;
  layers?: LayerName[];
  subjectId?: string | null;
  since?: string;
  until?: string;
  minScore?: number;
  modelVersion?: string;
  includeBeliefs?: boolean;
  includeEdges?: boolean;
}

export interface HybridSearchResultItem {
  recordId: string;
  content: string;
  layer: LayerName;
  origin: string;
  trustState: string;
  createdAt: string;
  lexicalScore: number;
  vectorScore: number;
  hybridScore: number;
  beliefs?: CenturyBelief[];
  edges?: MemoryEdge[];
}

export interface CenturySummary {
  summaryId: string;
  parentIds: string[];
  rootEvidenceIds: string[];
  content: string;
  claimsExtracted: string[] | null;
  claimsOmitted: string[] | null;
  uncertainty: string;
  methodVersion: string;
  missingEvidence: boolean;
  erased: boolean;
  quarantinedAt: string | null;
  createdAt: string;
}

export interface CenturyBelief {
  beliefId: string;
  topic: string;
  conclusion: string;
  encrypted: boolean;
  subjectId: string | null;
  validFrom: string;
  validTo: string | null;
  txFrom: string;
  txTo: string | null;
  sourceId: string;
  confidence: number;
  modelVersion: string;
  revisionReason: string;
  trustState: string;
  supersedes: string | null;
  quarantinedAt: string | null;
  quarantinedAsOfQuery?: boolean;
  sourceAvailable: boolean;
}

export type StewardApproval = [stewardId: string, signatureHex: string];

export interface IntegrityReport {
  recordsChecked: number;
  hashMismatches: string[];
  unverifiableErased: string[];
  auditChainOk: boolean;
  auditFirstBadSeq: number | null;
  auditEntries: number;
  auditHeadHash: string;
  ok: boolean;
}

export interface ErasureReport {
  subjectId: string;
  cryptographicKeysDestroyed: boolean;
  artifactsCovered: Record<string, number>;
  vaultBackupsScrubbed: number;
  vaultBackupsUnreachable: string[];
  completeErasureGuaranteed: boolean;
  residualRisks: string[];
}

export interface DiscardAuditReport {
  examined: number;
  wouldNowRetain: Array<{
    recordId: string;
    oldPolicy: string;
    newDecision: string;
  }>;
  missRate: number;
}

export interface ModelSwapReport {
  rebuilt: number;
  switched: boolean;
  mismatches: Array<{ query: string; old: string[]; new: string[] }>;
  from: string;
  to: string;
}

export interface CenturyOverviewReport {
  dbPath: string;
  vaultPath: string;
  activeModel: string;
  policyVersion: string;
  integrity: IntegrityReport;
  foundation: {
    version: number;
    principles: Record<string, unknown>;
    stewards: Record<string, string>;
    effectiveAt: string;
  } | null;
  counts: {
    canonicalRecords: number;
    encryptedPrivateRecords: number;
    summaries: number;
    beliefsActiveTx: number;
    quarantinedItems: number;
    erasedSubjects: number;
    deletionReceipts: number;
    tombstones: number;
    proposalsPendingOrPast: number;
    indexedItems: number;
  };
  awaitingPurgeAuthorization: string[];
  honestLimits: readonly string[];
}

function normalizeSignals(s: RetentionSignals): Required<RetentionSignals> {
  return {
    novelty: Number(s.novelty) || 0,
    relevance: Number(s.relevance) || 0,
    recurrence: Number(s.recurrence) || 0,
    evidence: Boolean(s.evidence),
    unresolvedContradiction: Boolean(s.unresolvedContradiction),
    historicalSignificance: Boolean(s.historicalSignificance),
    sensitivity: s.sensitivity || 'public',
    explicitDeleteRequested: Boolean(s.explicitDeleteRequested)
  };
}

export function defaultPolicy(
  input: RetentionSignals
): [decision: string, reason: string, destLayer: LayerName | null, resultingStatus: string] {
  const s = normalizeSignals(input);
  const isProtected = s.evidence || s.unresolvedContradiction || s.sensitivity === 'security_incident';
  if (s.explicitDeleteRequested && isProtected) {
    return [
      'escalate',
      'Conflict: deletion requested for protected material; held for steward review',
      null,
      'held'
    ];
  }
  if (s.sensitivity === 'security_incident') {
    return ['preserve', 'Security incident must remain traceable', 'historical', 'active'];
  }
  if (s.evidence) {
    return ['preserve', 'Consequential evidence cannot be discarded', 'historical', 'active'];
  }
  if (s.unresolvedContradiction) {
    return ['preserve', 'Unresolved contradiction retained for review', 'episodic', 'active'];
  }
  if (s.explicitDeleteRequested) {
    return [
      'propose_deletion',
      'Explicit deletion requested; staged, needs steward authorization to purge',
      null,
      'staged_for_deletion'
    ];
  }
  if (s.historicalSignificance || s.novelty >= 0.8) {
    return ['preserve', 'High novelty or historical significance', 'historical', 'active'];
  }
  if (s.relevance >= 0.4 || s.recurrence >= 0.5) {
    return ['consolidate', 'Moderate relevance/recurrence; consolidate with provenance', 'semantic', 'active'];
  }
  return ['archive', 'Low signals; archived with a review window before cold storage', null, 'archived'];
}

function atomicSqliteSnapshot(db: DatabaseSync, destPath: string): void {
  const resolvedDest = path.resolve(destPath);
  const dir = path.dirname(resolvedDest);
  fs.mkdirSync(dir, { recursive: true });
  const tmpDest = `${resolvedDest}.snapshot.${crypto.randomBytes(6).toString('hex')}`;
  try {
    db.prepare('VACUUM INTO ?').run(tmpDest);
    fs.renameSync(tmpDest, resolvedDest);
  } catch (err) {
    if (fs.existsSync(tmpDest)) {
      try {
        fs.unlinkSync(tmpDest);
      } catch {
        // ignore cleanup failure
      }
    }
    throw err;
  }
}

// ----------------------------------------------------------------------------
// KeyVault: Separate SQLite Database, Separate Lifecycle
// ----------------------------------------------------------------------------

export class KeyVault {
  public readonly path: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(vaultPath = ':memory:') {
    this.path = vaultPath;
    if (vaultPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(vaultPath)), { recursive: true });
    }
    this.db = new DatabaseSync(vaultPath);
    this.db.exec('PRAGMA secure_delete=ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS keys(pseudonym TEXT PRIMARY KEY, key_hex TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS erased(pseudonym TEXT PRIMARY KEY, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS vault_backups(path TEXT PRIMARY KEY);
    `);
    const saltRow = this.db.prepare("SELECT 1 FROM meta WHERE k='salt'").get();
    if (!saltRow) {
      this.db.prepare('INSERT INTO meta(k, v) VALUES(?, ?)').run('salt', crypto.randomBytes(32).toString('hex'));
    }
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  pseudonym(subjectRef: string): string {
    const row = this.db.prepare("SELECT v FROM meta WHERE k='salt'").get() as { v: string };
    const salt = Buffer.from(row.v, 'hex');
    return crypto.createHmac('sha256', salt).update(subjectRef, 'utf8').digest('hex').slice(0, 32);
  }

  getKey(pseudonym: string): string | null {
    const r = this.db.prepare('SELECT key_hex FROM keys WHERE pseudonym=?').get(pseudonym) as
      | { key_hex: string }
      | undefined;
    return r ? r.key_hex : null;
  }

  getOrCreateKey(pseudonym: string): string {
    const erasedRow = this.db.prepare('SELECT 1 FROM erased WHERE pseudonym=?').get(pseudonym);
    if (erasedRow) {
      throw new Error('subject was erased; refusing to create a new key (no resurrection)');
    }
    const existing = this.getKey(pseudonym);
    if (existing !== null) return existing;
    const newKey = crypto.randomBytes(32).toString('hex');
    this.db.prepare('INSERT INTO keys(pseudonym, key_hex) VALUES(?, ?)').run(pseudonym, newKey);
    return newKey;
  }

  erasedList(): Array<[pseudonym: string, at: string]> {
    const rows = this.db.prepare('SELECT pseudonym, at FROM erased ORDER BY at, pseudonym').all() as Array<{
      pseudonym: string;
      at: string;
    }>;
    return rows.map((r) => [r.pseudonym, r.at]);
  }

  /**
   * Vault backups are registered so erasure can scrub them later. Protect them like the vault.
   */
  backupToFile(destPath: string): string {
    const abs = path.resolve(destPath);
    atomicSqliteSnapshot(this.db, abs);
    this.db.prepare('INSERT OR IGNORE INTO vault_backups(path) VALUES(?)').run(abs);
    return destPath;
  }

  destroy(
    pseudonym: string,
    at: string
  ): { destroyed: boolean; backupsScrubbed: number; backupsUnreachable: string[] } {
    const normalizedAt = ts(at);
    const had = this.getKey(pseudonym) !== null;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.prepare('DELETE FROM keys WHERE pseudonym=?').run(pseudonym);
      this.db.prepare('INSERT OR IGNORE INTO erased(pseudonym, at) VALUES(?, ?)').run(pseudonym, normalizedAt);
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
    this.db.exec('VACUUM;');

    let scrubbed = 0;
    const unreachable: string[] = [];
    const backupRows = this.db.prepare('SELECT path FROM vault_backups').all() as Array<{ path: string }>;
    for (const row of backupRows) {
      const p = row.path;
      if (!fs.existsSync(p)) {
        unreachable.push(p);
        continue;
      }
      const b = new DatabaseSync(p);
      try {
        b.exec('PRAGMA secure_delete=ON;');
        b.exec('BEGIN IMMEDIATE;');
        try {
          b.prepare('DELETE FROM keys WHERE pseudonym=?').run(pseudonym);
          b.prepare('INSERT OR IGNORE INTO erased(pseudonym, at) VALUES(?, ?)').run(pseudonym, normalizedAt);
          b.exec('COMMIT;');
        } catch (innerErr) {
          b.exec('ROLLBACK;');
          throw innerErr;
        }
        b.exec('VACUUM;');
        scrubbed += 1;
      } finally {
        b.close();
      }
    }
    return { destroyed: had, backupsScrubbed: scrubbed, backupsUnreachable: unreachable };
  }
}

// ----------------------------------------------------------------------------
// Schema & Immutability Triggers
// ----------------------------------------------------------------------------

const IMMUTABLE_TABLES = [
  'record_state',
  'consolidation_decisions',
  'rollbacks',
  'summaries',
  'quarantine',
  'constitution',
  'proposals',
  'deletion_receipts',
  'tombstones',
  'audit_log'
] as const;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS canonical_records(
  record_id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  encrypted INTEGER NOT NULL,
  subject_id TEXT,
  origin TEXT NOT NULL,
  trust_state TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS record_state(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  record_id TEXT NOT NULL,
  layer TEXT NOT NULL,
  status TEXT NOT NULL,
  decision_id TEXT,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS consolidation_decisions(
  decision_id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  signals_json TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  dest_layer TEXT,
  summary_id TEXT,
  policy_version TEXT NOT NULL,
  verified INTEGER NOT NULL,
  prior_state_json TEXT NOT NULL,
  release_after TEXT
);
CREATE TABLE IF NOT EXISTS rollbacks(
  decision_id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS summaries(
  summary_id TEXT PRIMARY KEY,
  parent_ids_json TEXT NOT NULL,
  root_ids_json TEXT NOT NULL,
  body TEXT NOT NULL,
  encrypted INTEGER NOT NULL,
  subject_id TEXT,
  method_version TEXT NOT NULL,
  uncertainty TEXT NOT NULL,
  missing_at_creation INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS beliefs(
  belief_id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  conclusion TEXT NOT NULL,
  encrypted INTEGER NOT NULL,
  subject_id TEXT,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  tx_from TEXT NOT NULL,
  tx_to TEXT,
  source_id TEXT NOT NULL,
  confidence REAL NOT NULL,
  model_version TEXT NOT NULL,
  revision_reason TEXT NOT NULL,
  trust_state TEXT NOT NULL,
  supersedes TEXT
);
CREATE TABLE IF NOT EXISTS quarantine(
  target_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  at TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS constitution(
  version INTEGER PRIMARY KEY AUTOINCREMENT,
  principles_json TEXT NOT NULL,
  stewards_json TEXT NOT NULL,
  rationale TEXT NOT NULL,
  proposal_id TEXT,
  approvals_json TEXT NOT NULL,
  effective_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS proposals(
  proposal_id TEXT PRIMARY KEY,
  proposer TEXT NOT NULL,
  principles_json TEXT NOT NULL,
  stewards_json TEXT NOT NULL,
  rationale TEXT NOT NULL,
  impact TEXT NOT NULL,
  consequential INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dependencies(
  subject_id TEXT NOT NULL,
  artifact_type TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  PRIMARY KEY(subject_id, artifact_type, artifact_id)
);
CREATE TABLE IF NOT EXISTS deletion_receipts(
  receipt_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  status_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tombstones(
  tombstone_id TEXT PRIMARY KEY,
  record_class TEXT NOT NULL,
  reason_class TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  decision_id TEXT,
  authorized_by_json TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS idx(
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  model_version TEXT NOT NULL,
  vec_json TEXT NOT NULL,
  PRIMARY KEY(item_id, model_version)
);
CREATE TABLE IF NOT EXISTS memory_edges(
  edge_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  weight REAL DEFAULT 1.0,
  evidence_record_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_edges_source ON memory_edges(source_id);
CREATE INDEX IF NOT EXISTS idx_memory_edges_target ON memory_edges(target_id);

CREATE TABLE IF NOT EXISTS working_context(
  scope_key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
  record_id UNINDEXED,
  content,
  tokenize='porter'
);

CREATE TABLE IF NOT EXISTS purge_gate(open INTEGER NOT NULL);
INSERT INTO purge_gate SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM purge_gate);

CREATE TRIGGER IF NOT EXISTS canonical_no_update BEFORE UPDATE ON canonical_records
BEGIN SELECT RAISE(ABORT, 'append-only: canonical records are immutable'); END;

CREATE TRIGGER IF NOT EXISTS canonical_gated_delete BEFORE DELETE ON canonical_records
WHEN (SELECT open FROM purge_gate) = 0
BEGIN SELECT RAISE(ABORT, 'append-only: purge requires steward authorization'); END;

CREATE TRIGGER IF NOT EXISTS beliefs_no_delete BEFORE DELETE ON beliefs
BEGIN SELECT RAISE(ABORT, 'append-only: beliefs are never deleted'); END;

CREATE TRIGGER IF NOT EXISTS beliefs_limited_update BEFORE UPDATE ON beliefs
WHEN NOT (
  OLD.tx_to IS NULL AND NEW.tx_to IS NOT NULL
  AND OLD.belief_id = NEW.belief_id
  AND OLD.topic = NEW.topic
  AND OLD.conclusion = NEW.conclusion
  AND OLD.encrypted = NEW.encrypted
  AND ((OLD.subject_id IS NULL AND NEW.subject_id IS NULL) OR OLD.subject_id = NEW.subject_id)
  AND OLD.valid_from = NEW.valid_from
  AND ((OLD.valid_to IS NULL AND NEW.valid_to IS NULL) OR OLD.valid_to = NEW.valid_to)
  AND OLD.tx_from = NEW.tx_from
  AND OLD.source_id = NEW.source_id
  AND OLD.confidence = NEW.confidence
  AND OLD.model_version = NEW.model_version
  AND OLD.revision_reason = NEW.revision_reason
  AND OLD.trust_state = NEW.trust_state
  AND ((OLD.supersedes IS NULL AND NEW.supersedes IS NULL) OR OLD.supersedes = NEW.supersedes)
)
BEGIN SELECT RAISE(ABORT, 'append-only: only closing tx_to is allowed'); END;
`;

// ----------------------------------------------------------------------------
// CenturyMemorySystem
// ----------------------------------------------------------------------------

export interface CenturyMemoryOptions {
  dbPath?: string;
  vault?: KeyVault;
  policy?: ConsolidationPolicyFn;
  policyVersion?: string;
  retentionDays?: number;
}

export class CenturyMemorySystem {
  public readonly dbPath: string;
  public readonly vault: KeyVault;
  public readonly policy: ConsolidationPolicyFn;
  public readonly policyVersion: string;
  public readonly retentionDays: number;
  public reconciledErasures?: string[];
  public restoreReport?: IntegrityReport;

  private db: DatabaseSync;
  private txDepth = 0;
  private closed = false;
  private embedders: Map<string, EmbedderFn> = new Map();

  constructor(options: CenturyMemoryOptions = {}) {
    const dbPath = options.dbPath || ':memory:';
    this.dbPath = dbPath;
    if (!options.vault) {
      if (dbPath !== ':memory:') {
        throw new Error('a file-backed memory needs an explicit KeyVault (separate file)');
      }
      this.vault = new KeyVault(':memory:');
    } else {
      if (dbPath !== ':memory:' && options.vault.path !== ':memory:' && path.resolve(dbPath) === path.resolve(options.vault.path)) {
        throw new Error('KeyVault must reside in a separate file from the main memory database');
      }
      this.vault = options.vault;
    }

    this.policy = options.policy || defaultPolicy;
    this.policyVersion = options.policyVersion || 'consolidation-v2';
    this.retentionDays = options.retentionDays ?? 90;

    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode=WAL;');
    }
    this.db.exec(SCHEMA_SQL);
    for (const table of IMMUTABLE_TABLES) {
      this.db.exec(
        `CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} ` +
          `BEGIN SELECT RAISE(ABORT, 'append-only: ${table}'); END;` +
          `CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} ` +
          `BEGIN SELECT RAISE(ABORT, 'append-only: ${table}'); END;`
      );
    }
    this.db.prepare("INSERT OR IGNORE INTO meta(k, v) VALUES('active_model', 'hash-v1')").run();
    this.embedders.set('hash-v1', makeHashEmbedder());
    try {
      this.db.prepare(
        "INSERT OR IGNORE INTO records_fts(record_id, content) SELECT record_id, content FROM canonical_records WHERE encrypted = 0"
      ).run();
    } catch {
      // ignore backfill errors
    }
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  private withTx<T>(fn: () => T): T {
    const isOutermost = this.txDepth === 0;
    if (isOutermost) {
      this.db.exec('BEGIN IMMEDIATE;');
    }
    this.txDepth += 1;
    try {
      const result = fn();
      this.txDepth -= 1;
      if (isOutermost) {
        this.db.exec('COMMIT;');
      }
      return result;
    } catch (err) {
      this.txDepth -= 1;
      if (isOutermost) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error
        }
      }
      throw err;
    }
  }

  // ------------------------------------------------------------------ Audit Log
  private audit(at: string, actor: string, action: string, payload: Record<string, unknown>): void {
    const last = this.db.prepare('SELECT entry_hash FROM audit_log ORDER BY seq DESC LIMIT 1').get() as
      | { entry_hash: string }
      | undefined;
    const prev = last ? last.entry_hash : '0'.repeat(64);
    const p = canon(payload);
    const h = sha256Hex(`${prev}|${at}|${actor}|${action}|${p}`);
    this.db
      .prepare('INSERT INTO audit_log(at, actor, action, payload_json, prev_hash, entry_hash) VALUES(?,?,?,?,?,?)')
      .run(at, actor, action, p, prev, h);
  }

  auditTrail(): Array<{
    seq: number;
    at: string;
    actor: string;
    action: string;
    payload_json: string;
    prev_hash: string;
    entry_hash: string;
  }> {
    return this.db.prepare('SELECT * FROM audit_log ORDER BY seq').all() as any;
  }

  private auditChainStatus(): { ok: boolean; firstBadSeq: number | null; entries: number; headHash: string } {
    let prev = '0'.repeat(64);
    let n = 0;
    const rows = this.db.prepare('SELECT * FROM audit_log ORDER BY seq').all() as Array<{
      seq: number;
      at: string;
      actor: string;
      action: string;
      payload_json: string;
      prev_hash: string;
      entry_hash: string;
    }>;
    for (const r of rows) {
      n += 1;
      const expected = sha256Hex(`${prev}|${r.at}|${r.actor}|${r.action}|${r.payload_json}`);
      if (r.prev_hash !== prev || r.entry_hash !== expected) {
        return { ok: false, firstBadSeq: r.seq, entries: rows.length, headHash: prev };
      }
      prev = r.entry_hash;
    }
    return { ok: true, firstBadSeq: null, entries: n, headHash: prev };
  }

  // ------------------------------------------------------------- Record Access
  private recordRow(rid: string):
    | {
        record_id: string;
        content: string;
        encrypted: number;
        subject_id: string | null;
        origin: string;
        trust_state: string;
        content_hash: string;
        created_at: string;
      }
    | undefined {
    return this.db.prepare('SELECT * FROM canonical_records WHERE record_id=?').get(rid) as any;
  }

  private latestState(rid: string):
    | { seq: number; record_id: string; layer: string; status: string; decision_id: string | null; at: string }
    | undefined {
    return this.db.prepare('SELECT * FROM record_state WHERE record_id=? ORDER BY seq DESC LIMIT 1').get(rid) as any;
  }

  private setState(rid: string, layer: string, status: string, decisionId: string | null, at: string): void {
    this.db
      .prepare('INSERT INTO record_state(record_id, layer, status, decision_id, at) VALUES(?,?,?,?,?)')
      .run(rid, layer, status, decisionId, at);
  }

  private addDep(subjectId: string, kind: string, aid: string): void {
    this.db.prepare('INSERT OR IGNORE INTO dependencies(subject_id, artifact_type, artifact_id) VALUES(?,?,?)').run(subjectId, kind, aid);
  }

  private available(rid: string): boolean {
    const row = this.recordRow(rid);
    if (!row) return false;
    return !row.encrypted || (row.subject_id !== null && this.vault.getKey(row.subject_id) !== null);
  }

  ingestRecord(
    recordId: string,
    layer: LayerName,
    content: string,
    origin: string,
    createdAt: string,
    trustState = 'unverified',
    subjectRef: string | null = null
  ): string {
    if (!LAYERS.includes(layer)) {
      throw new Error(`layer must be one of ${[...LAYERS].sort().join(', ')}`);
    }
    if (layer === 'foundational') {
      throw new Error('foundational layer changes only through governed amendment');
    }
    if (!recordId || typeof recordId !== 'string') {
      throw new Error('recordId is required');
    }
    const normalizedAt = ts(createdAt);

    return this.withTx(() => {
      let subjectId: string | null = null;
      let encrypted = 0;
      let stored = content;
      let chash: string;

      if (subjectRef !== null && subjectRef !== undefined) {
        subjectId = this.vault.pseudonym(subjectRef);
        const key = this.vault.getOrCreateKey(subjectId);
        stored = encryptAes256Gcm(content, key, recordId);
        encrypted = 1;
        chash = keyedMac(key, content);
      } else {
        chash = sha256Hex(content);
      }

      this.db
        .prepare('INSERT INTO canonical_records(record_id, content, encrypted, subject_id, origin, trust_state, content_hash, created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(recordId, stored, encrypted, subjectId, origin, trustState, chash, normalizedAt);
      this.setState(recordId, layer, 'active', null, normalizedAt);

      if (subjectId) {
        this.addDep(subjectId, 'record', recordId);
      } else {
        this.indexItem(recordId, 'record', content);
        try {
          this.db.prepare('INSERT OR REPLACE INTO records_fts(record_id, content) VALUES(?, ?)').run(recordId, content);
        } catch {
          // ignore FTS insert errors
        }
      }

      this.audit(normalizedAt, 'system', 'ingest', {
        record_id: recordId,
        layer,
        origin,
        private: Boolean(subjectId)
      });
      return recordId;
    });
  }

  readRecord(recordId: string): CenturyRecord | null {
    const row = this.recordRow(recordId);
    if (!row) return null;
    let content = row.content;
    if (row.encrypted) {
      const key = row.subject_id ? this.vault.getKey(row.subject_id) : null;
      if (key === null) return null;
      content = decryptAes256Gcm(content, key, recordId);
    }
    const st = this.latestState(recordId);
    return {
      recordId,
      content,
      layer: st ? st.layer : 'unknown',
      status: st ? st.status : 'unknown',
      origin: row.origin,
      trustState: row.trust_state,
      createdAt: row.created_at,
      contentHash: row.content_hash,
      quarantinedAt: this.quarantinedAt(recordId),
      encrypted: Boolean(row.encrypted)
    };
  }

  timeline(since: string, until: string, layer?: LayerName): string[] {
    const s = ts(since);
    const u = ts(until);
    const rows = this.db
      .prepare('SELECT record_id FROM canonical_records WHERE created_at BETWEEN ? AND ? ORDER BY created_at')
      .all(s, u) as Array<{ record_id: string }>;
    return rows
      .filter((r) => !layer || this.latestState(r.record_id)?.layer === layer)
      .map((r) => r.record_id);
  }

  // -------------------------------------------------------------- Consolidation
  consolidate(
    recordId: string,
    signalsInput: RetentionSignals,
    decidedAt: string,
    summaryText?: string,
    actor = 'system'
  ): ConsolidationResult {
    const normalizedAt = ts(decidedAt);
    const signals = normalizeSignals(signalsInput);
    const rec = this.recordRow(recordId);
    if (!rec) {
      throw new Error(`record ${recordId} not found`);
    }
    const prior = this.latestState(recordId);
    if (!prior) {
      throw new Error(`record ${recordId} missing initial state`);
    }
    const [decision, reason, dest, status] = this.policy(signals);
    const layer = dest || prior.layer;
    const decisionId = `CDR-${crypto.randomBytes(4).toString('hex')}`;
    const releaseAfter = decision === 'archive' ? addDays(normalizedAt, this.retentionDays) : null;

    return this.withTx(() => {
      let summaryId: string | null = null;
      if (decision === 'consolidate' && summaryText) {
        summaryId = `S-${crypto.randomBytes(4).toString('hex')}`;
        // Honest defaults: omissions and uncertainty were NOT assessed by this code path.
        this.createSummaryInternal(
          summaryId,
          [recordId],
          summaryText,
          this.policyVersion,
          [summaryText],
          null,
          'unassessed',
          normalizedAt
        );
      }
      this.setState(recordId, layer, status, decisionId, normalizedAt);
      const verified = this.verifyDecision(recordId, status, summaryId);

      // Keep signal snake_case fields cleanly canonicalized inside signals_json for audit_discards parity
      const signalsStored = {
        novelty: signals.novelty,
        relevance: signals.relevance,
        recurrence: signals.recurrence,
        evidence: signals.evidence,
        unresolved_contradiction: signals.unresolvedContradiction,
        historical_significance: signals.historicalSignificance,
        sensitivity: signals.sensitivity,
        explicit_delete_requested: signals.explicitDeleteRequested
      };

      this.db
        .prepare('INSERT INTO consolidation_decisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          decisionId,
          recordId,
          rec.content_hash,
          normalizedAt,
          canon(signalsStored),
          decision,
          reason,
          dest,
          summaryId,
          this.policyVersion,
          verified ? 1 : 0,
          canon({ layer: prior.layer, status: prior.status }),
          releaseAfter
        );

      this.audit(normalizedAt, actor, 'consolidate', {
        decision_id: decisionId,
        record_id: recordId,
        decision,
        reason,
        policy_version: this.policyVersion,
        verified
      });

      return {
        decisionId,
        recordId,
        decision,
        reason,
        summaryId,
        verified
      };
    });
  }

  private verifyDecision(rid: string, expectedStatus: string, summaryId: string | null): boolean {
    const st = this.latestState(rid);
    if (!this.recordRow(rid) || !st || st.status !== expectedStatus) {
      return false;
    }
    if (summaryId) {
      const s = this.getSummary(summaryId);
      return Boolean(s && s.rootEvidenceIds.length > 0 && !s.missingEvidence);
    }
    return true;
  }

  rollbackConsolidation(decisionId: string, at: string, actor = 'system'): void {
    const normalizedAt = ts(at);
    const d = this.db.prepare('SELECT * FROM consolidation_decisions WHERE decision_id=?').get(decisionId) as
      | { record_id: string; prior_state_json: string }
      | undefined;
    if (!d) {
      throw new Error(`decision ${decisionId} not found`);
    }
    if (this.db.prepare('SELECT 1 FROM rollbacks WHERE decision_id=?').get(decisionId)) {
      throw new Error('already rolled back');
    }
    if (!this.recordRow(d.record_id)) {
      throw new Error('record has been purged; rollback impossible');
    }
    const latest = this.latestState(d.record_id);
    if (!latest || latest.decision_id !== decisionId) {
      throw new Error('not the latest decision for this record');
    }
    const prior = JSON.parse(d.prior_state_json) as { layer: string; status: string };
    this.withTx(() => {
      this.db.prepare('INSERT INTO rollbacks(decision_id, at, actor) VALUES(?,?,?)').run(decisionId, normalizedAt, actor);
      this.setState(d.record_id, prior.layer, prior.status, decisionId, normalizedAt);
      this.audit(normalizedAt, actor, 'rollback', { decision_id: decisionId, record_id: d.record_id });
    });
  }

  private latestStateJoin(statuses: string[]): Array<{
    record_id: string;
    layer: string;
    status: string;
    decision_id: string | null;
    signals_json: string;
    release_after: string | null;
    policy_version: string;
  }> {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => '?').join(',');
    return this.db
      .prepare(
        `SELECT rs.record_id, rs.layer, rs.status, rs.decision_id, d.signals_json, d.release_after, d.policy_version
         FROM record_state rs
         JOIN (SELECT record_id, MAX(seq) m FROM record_state GROUP BY record_id) l
           ON rs.record_id = l.record_id AND rs.seq = l.m
         JOIN consolidation_decisions d ON d.decision_id = rs.decision_id
         WHERE rs.status IN (${marks})`
      )
      .all(...statuses) as any;
  }

  processStaging(now: string): { movedToCold: string[]; awaitingPurgeAuthorization: string[] } {
    const normalizedNow = ts(now);
    const movedToCold: string[] = [];
    this.withTx(() => {
      for (const r of this.latestStateJoin(['archived'])) {
        if (r.release_after && r.release_after <= normalizedNow) {
          this.setState(r.record_id, r.layer, 'cold', r.decision_id, normalizedNow);
          this.audit(normalizedNow, 'system', 'cold_archive', { record_id: r.record_id });
          movedToCold.push(r.record_id);
        }
      }
    });
    const awaitingPurgeAuthorization = this.latestStateJoin(['staged_for_deletion']).map((r) => r.record_id);
    return { movedToCold, awaitingPurgeAuthorization };
  }

  auditDiscards(rescoringPolicy: ConsolidationPolicyFn, sample?: number, seed = 0): DiscardAuditReport {
    let rows = this.latestStateJoin(['archived', 'cold', 'staged_for_deletion']);
    if (sample !== undefined && sample < rows.length) {
      // Deterministic Fisher-Yates subset using seeded PRNG
      let state = (seed >>> 0) || 1;
      const rand = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
      };
      const copy = [...rows];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      rows = copy.slice(0, sample);
    }

    const misses: DiscardAuditReport['wouldNowRetain'] = [];
    for (const r of rows) {
      const raw = JSON.parse(r.signals_json) as Record<string, unknown>;
      const signals: RetentionSignals = {
        novelty: Number(raw.novelty) || 0,
        relevance: Number(raw.relevance) || 0,
        recurrence: Number(raw.recurrence) || 0,
        evidence: Boolean(raw.evidence),
        unresolvedContradiction: Boolean(raw.unresolved_contradiction ?? raw.unresolvedContradiction),
        historicalSignificance: Boolean(raw.historical_significance ?? raw.historicalSignificance),
        sensitivity: (raw.sensitivity as SensitivityLevel) || 'public',
        explicitDeleteRequested: Boolean(raw.explicit_delete_requested ?? raw.explicitDeleteRequested)
      };
      const [dec] = rescoringPolicy(signals);
      if (dec === 'preserve' || dec === 'consolidate' || dec === 'escalate') {
        misses.push({ recordId: r.record_id, oldPolicy: r.policy_version, newDecision: dec });
      }
    }
    return {
      examined: rows.length,
      wouldNowRetain: misses,
      missRate: rows.length > 0 ? misses.length / rows.length : 0.0
    };
  }

  // ------------------------------------------------------------------ Summaries
  createSummary(
    summaryId: string,
    parentIds: string[],
    content: string,
    methodVersion: string,
    claimsExtracted: string[],
    claimsOmitted: string[] | null,
    uncertainty: string,
    createdAt: string
  ): string {
    const normalizedAt = ts(createdAt);
    return this.withTx(() =>
      this.createSummaryInternal(
        summaryId,
        parentIds,
        content,
        methodVersion,
        claimsExtracted,
        claimsOmitted,
        uncertainty,
        normalizedAt
      )
    );
  }

  private createSummaryInternal(
    summaryId: string,
    parentIds: string[],
    content: string,
    methodVersion: string,
    claimsExtracted: string[],
    claimsOmitted: string[] | null,
    uncertainty: string,
    createdAt: string
  ): string {
    const roots = new Set<string>();
    const subjects = new Set<string>();
    let missing = 0;

    for (const pid of parentIds) {
      if (this.quarantinedAt(pid)) {
        throw new Error(`cannot summarize quarantined material: ${pid}`);
      }
      const ps = this.db.prepare('SELECT * FROM summaries WHERE summary_id=?').get(pid) as any;
      if (ps) {
        const parentRoots = JSON.parse(ps.root_ids_json) as string[];
        for (const r of parentRoots) roots.add(r);
        if (ps.subject_id) subjects.add(ps.subject_id);
        if (this.summaryMissing(ps)) missing = 1;
      } else {
        const row = this.recordRow(pid);
        if (row) {
          roots.add(pid);
          if (row.subject_id) subjects.add(row.subject_id);
        }
        if (!this.available(pid)) {
          missing = 1;
        }
      }
    }

    if (roots.size === 0) {
      missing = 1;
    }
    if (subjects.size > 1) {
      throw new Error(
        'summaries mixing several private subjects are not supported (one key must cover the whole dependency tree)'
      );
    }

    let body = canon({ content, claims_extracted: claimsExtracted, claims_omitted: claimsOmitted });
    let subjectId: string | null = null;
    let encrypted = 0;

    if (subjects.size === 1) {
      subjectId = Array.from(subjects)[0];
      const key = this.vault.getKey(subjectId);
      if (key === null) {
        throw new Error('subject key destroyed; cannot derive new artifacts');
      }
      body = encryptAes256Gcm(body, key, summaryId);
      encrypted = 1;
      this.addDep(subjectId, 'summary', summaryId);
    }

    const sortedRoots = Array.from(roots).sort();
    this.db
      .prepare('INSERT INTO summaries VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(
        summaryId,
        canon(parentIds),
        canon(sortedRoots),
        body,
        encrypted,
        subjectId,
        methodVersion,
        uncertainty,
        missing,
        createdAt
      );

    if (!encrypted) {
      this.indexItem(summaryId, 'summary', content);
    }

    this.audit(createdAt, 'system', 'summary', {
      summary_id: summaryId,
      roots: sortedRoots,
      missing_evidence: Boolean(missing)
    });
    return summaryId;
  }

  private summaryMissing(row: { missing_at_creation: number; root_ids_json: string }): boolean {
    if (row.missing_at_creation) return true;
    const roots = JSON.parse(row.root_ids_json) as string[];
    return roots.some((r) => !this.available(r));
  }

  private decodeSummaryBody(row: {
    summary_id: string;
    body: string;
    encrypted: number;
    subject_id: string | null;
  }): { content: string; claims_extracted: string[]; claims_omitted: string[] | null } | null {
    let body = row.body;
    if (row.encrypted) {
      const key = row.subject_id ? this.vault.getKey(row.subject_id) : null;
      if (key === null) return null;
      body = decryptAes256Gcm(body, key, row.summary_id);
    }
    return JSON.parse(body);
  }

  getSummary(summaryId: string): CenturySummary | null {
    const row = this.db.prepare('SELECT * FROM summaries WHERE summary_id=?').get(summaryId) as any;
    if (!row) return null;
    const body = this.decodeSummaryBody(row);
    return {
      summaryId,
      parentIds: JSON.parse(row.parent_ids_json),
      rootEvidenceIds: JSON.parse(row.root_ids_json),
      content: body ? body.content : '[erased]',
      claimsExtracted: body ? body.claims_extracted : null,
      claimsOmitted: body ? body.claims_omitted : null,
      uncertainty: row.uncertainty,
      methodVersion: row.method_version,
      missingEvidence: this.summaryMissing(row),
      erased: body === null,
      quarantinedAt: this.quarantinedAt(summaryId),
      createdAt: row.created_at
    };
  }

  // --------------------------------------------------------- Bitemporal Beliefs
  private subjectOfSource(sourceId: string): string | null {
    const r = this.recordRow(sourceId);
    if (r) return r.subject_id;
    const s = this.db.prepare('SELECT subject_id FROM summaries WHERE summary_id=?').get(sourceId) as
      | { subject_id: string | null }
      | undefined;
    return s ? s.subject_id : null;
  }

  recordBelief(
    beliefId: string,
    topic: string,
    conclusion: string,
    validFrom: string,
    txFrom: string,
    sourceId: string,
    confidence: number,
    modelVersion: string,
    revisionReason: string,
    supersedesBeliefId: string | null = null,
    validTo: string | null = null,
    trustState = 'corroborated'
  ): string {
    const vFrom = ts(validFrom);
    const tFrom = ts(txFrom);
    const vTo = validTo ? ts(validTo) : null;

    if (this.quarantinedAt(sourceId)) {
      throw new Error('source is quarantined; refusing to derive a belief from it');
    }

    const subjectId = this.subjectOfSource(sourceId);
    let stored = conclusion;
    let encrypted = 0;

    if (subjectId) {
      const key = this.vault.getKey(subjectId);
      if (key === null) {
        throw new Error('subject key destroyed');
      }
      stored = encryptAes256Gcm(conclusion, key, beliefId);
      encrypted = 1;
    }

    return this.withTx(() => {
      if (supersedesBeliefId) {
        const old = this.db.prepare('SELECT * FROM beliefs WHERE belief_id=?').get(supersedesBeliefId) as
          | { topic: string; tx_to: string | null; tx_from: string }
          | undefined;
        if (!old || old.topic !== topic || old.tx_to !== null) {
          throw new Error('can only supersede a live belief on the same topic');
        }
        if (tFrom < old.tx_from) {
          throw new Error('tx_from precedes the belief being superseded');
        }
        this.db.prepare('UPDATE beliefs SET tx_to=? WHERE belief_id=?').run(tFrom, supersedesBeliefId);
      }

      this.db
        .prepare('INSERT INTO beliefs VALUES(?,?,?,?,?,?,?,?,NULL,?,?,?,?,?,?)')
        .run(
          beliefId,
          topic,
          stored,
          encrypted,
          subjectId,
          vFrom,
          vTo,
          tFrom,
          sourceId,
          confidence,
          modelVersion,
          revisionReason,
          trustState,
          supersedesBeliefId
        );

      if (subjectId) {
        this.addDep(subjectId, 'belief', beliefId);
      }

      this.audit(tFrom, 'system', 'belief', {
        belief_id: beliefId,
        topic,
        source_id: sourceId,
        supersedes: supersedesBeliefId,
        model_version: modelVersion
      });
      return beliefId;
    });
  }

  latestActiveBelief(topic: string): CenturyBelief | null {
    const rows = this.db
      .prepare('SELECT * FROM beliefs WHERE topic=? AND tx_to IS NULL ORDER BY tx_from DESC LIMIT 1')
      .all(topic) as any[];
    return rows.length > 0 ? this.decodeBelief(rows[0]) : null;
  }

  upsertBelief(
    topic: string,
    conclusion: string,
    sourceId: string,
    confidence: number,
    revisionReason: string,
    options?: {
      beliefId?: string;
      validFrom?: string;
      txFrom?: string;
      modelVersion?: string;
      trustState?: string;
    }
  ): string {
    const existing = this.latestActiveBelief(topic);
    const baseTs = options?.txFrom ? ts(options.txFrom) : nowUtcTs();
    const effectiveTxFrom = existing && baseTs < existing.txFrom ? existing.txFrom : baseTs;
    const effectiveValidFrom = options?.validFrom ? ts(options.validFrom) : effectiveTxFrom;
    const beliefId =
      options?.beliefId ||
      `B-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    return this.recordBelief(
      beliefId,
      topic,
      conclusion,
      effectiveValidFrom,
      effectiveTxFrom,
      sourceId,
      confidence,
      options?.modelVersion || this.activeModel(),
      revisionReason,
      existing ? existing.beliefId : null,
      null,
      options?.trustState || 'corroborated'
    );
  }

  private decodeBelief(r: any): CenturyBelief {
    let conclusion = r.conclusion;
    if (r.encrypted) {
      const key = r.subject_id ? this.vault.getKey(r.subject_id) : null;
      conclusion = key ? decryptAes256Gcm(r.conclusion, key, r.belief_id) : '[erased]';
    }
    const qAt = this.quarantinedAt(r.belief_id);
    const hasSummary = Boolean(this.db.prepare('SELECT 1 FROM summaries WHERE summary_id=?').get(r.source_id));
    return {
      beliefId: r.belief_id,
      topic: r.topic,
      conclusion,
      encrypted: Boolean(r.encrypted),
      subjectId: r.subject_id,
      validFrom: r.valid_from,
      validTo: r.valid_to,
      txFrom: r.tx_from,
      txTo: r.tx_to,
      sourceId: r.source_id,
      confidence: r.confidence,
      modelVersion: r.model_version,
      revisionReason: r.revision_reason,
      trustState: r.trust_state,
      supersedes: r.supersedes,
      quarantinedAt: qAt,
      sourceAvailable: this.available(r.source_id) || hasSummary
    };
  }

  /** Audit View: what the system believed at asOfTx about validAt. Quarantined items are flagged. */
  queryBeliefAsOf(topic: string, asOfTx: string, validAt: string): CenturyBelief[] {
    const txT = ts(asOfTx);
    const valT = ts(validAt);
    const rows = this.db
      .prepare(
        `SELECT * FROM beliefs
         WHERE topic=? AND tx_from<=? AND (tx_to IS NULL OR tx_to>?)
           AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)
         ORDER BY tx_from`
      )
      .all(topic, txT, txT, valT, valT) as any[];

    return rows.map((r) => {
      const decoded = this.decodeBelief(r);
      decoded.quarantinedAsOfQuery = Boolean(decoded.quarantinedAt && decoded.quarantinedAt <= txT);
      return decoded;
    });
  }

  /** Behavior View: beliefs allowed to drive action now (not superseded, not quarantined). */
  activeBeliefs(topic: string, validAt: string, now: string): CenturyBelief[] {
    const normalizedNow = ts(now);
    return this.queryBeliefAsOf(topic, normalizedNow, validAt).filter(
      (b) => !(b.quarantinedAt && b.quarantinedAt <= normalizedNow)
    );
  }

  listTopics(): string[] {
    const rows = this.db.prepare('SELECT DISTINCT topic FROM beliefs ORDER BY topic').all() as Array<{ topic: string }>;
    return rows.map((r) => r.topic);
  }

  // ----------------------------------------------------------------- Quarantine
  private quarantinedAt(itemId: string): string | null {
    const found: string[] = [];
    const check = (target: string) => {
      const r = this.db.prepare('SELECT at FROM quarantine WHERE target_id=?').get(target) as { at: string } | undefined;
      if (r) found.push(r.at);
    };

    check(itemId);

    const s = this.db.prepare('SELECT root_ids_json FROM summaries WHERE summary_id=?').get(itemId) as
      | { root_ids_json: string }
      | undefined;
    if (s) {
      for (const rid of JSON.parse(s.root_ids_json) as string[]) {
        check(rid);
      }
    }

    const b = this.db.prepare('SELECT source_id FROM beliefs WHERE belief_id=?').get(itemId) as
      | { source_id: string }
      | undefined;
    if (b) {
      const sub = this.quarantinedAt(b.source_id);
      if (sub) found.push(sub);
    }

    return found.length > 0 ? found.sort()[0] : null;
  }

  quarantineRecord(
    recordId: string,
    at: string,
    reason: string,
    actor = 'system'
  ): { summaries: string[]; beliefs: string[] } {
    const normalizedAt = ts(at);
    if (!this.recordRow(recordId)) {
      throw new Error('record not found');
    }
    const existingQ = this.db.prepare('SELECT 1 FROM quarantine WHERE target_id=?').get(recordId);
    if (!existingQ) {
      this.withTx(() => {
        this.db
          .prepare("INSERT INTO quarantine(target_id, kind, at, reason) VALUES(?, 'record', ?, ?)")
          .run(recordId, normalizedAt, reason);
        this.audit(normalizedAt, actor, 'quarantine', { record_id: recordId, reason });
      });
    }

    const summaryRows = this.db
      .prepare('SELECT summary_id, root_ids_json FROM summaries')
      .all() as Array<{ summary_id: string; root_ids_json: string }>;
    const sums = summaryRows
      .filter((r) => (JSON.parse(r.root_ids_json) as string[]).includes(recordId))
      .map((r) => r.summary_id);

    const sumSet = new Set(sums);
    const beliefRows = this.db
      .prepare('SELECT belief_id, source_id FROM beliefs')
      .all() as Array<{ belief_id: string; source_id: string }>;
    const beliefs = beliefRows
      .filter((r) => r.source_id === recordId || sumSet.has(r.source_id))
      .map((r) => r.belief_id);

    return { summaries: sums, beliefs };
  }

  // ----------------------------------------------------------------- Governance
  private foundationRow():
    | {
        version: number;
        principles_json: string;
        stewards_json: string;
        rationale: string;
        proposal_id: string | null;
        approvals_json: string;
        effective_at: string;
      }
    | undefined {
    return this.db.prepare('SELECT * FROM constitution ORDER BY version DESC LIMIT 1').get() as any;
  }

  foundationCurrent(): {
    version: number;
    principles: Record<string, unknown>;
    stewards: Record<string, string>;
    effectiveAt: string;
  } | null {
    const r = this.foundationRow();
    if (!r) return null;
    return {
      version: r.version,
      principles: JSON.parse(r.principles_json),
      stewards: JSON.parse(r.stewards_json),
      effectiveAt: r.effective_at
    };
  }

  private validateStewardsMap(stewards: Record<string, string>): void {
    const ids = Object.keys(stewards || {});
    if (ids.length === 0 || ids.some((s) => !s || s.startsWith('ai:'))) {
      throw new Error("stewards must be non-empty and human (no 'ai:' identities)");
    }
    for (const sid of ids) {
      if (!isValidHexBytes(stewards[sid], 32)) {
        throw new Error(`steward "${sid}" must provide a valid 32-byte (64 hex chars) Ed25519 public key`);
      }
    }
  }

  initializeFoundation(
    principles: Record<string, unknown>,
    stewards: Record<string, string>,
    effectiveAt: string
  ): number {
    if (this.foundationRow()) {
      throw new Error('constitution already initialized; use governed amendments');
    }
    this.validateStewardsMap(stewards);
    const normalizedAt = ts(effectiveAt);

    return this.withTx(() => {
      const info = this.db
        .prepare(
          'INSERT INTO constitution(principles_json, stewards_json, rationale, proposal_id, approvals_json, effective_at) VALUES(?,?,?,?,?,?)'
        )
        .run(canon(principles), canon(stewards), 'Initial constitution', null, '[]', normalizedAt);
      this.audit(normalizedAt, 'human_founder', 'constitution_init', {
        stewards: Object.keys(stewards).sort()
      });
      return Number(info.lastInsertRowid);
    });
  }

  proposeFoundationalAmendment(
    proposer: string,
    proposedPrinciples: Record<string, unknown>,
    rationale: string,
    impactAssessment: string,
    createdAt: string,
    proposedStewards: Record<string, string> | null = null,
    consequential = true
  ): string {
    const cur = this.foundationCurrent();
    if (!cur) {
      throw new Error('no constitution');
    }
    const stewards = proposedStewards !== null ? proposedStewards : cur.stewards;
    this.validateStewardsMap(stewards);
    const normalizedAt = ts(createdAt);
    const pid = `PROP-${crypto.randomBytes(4).toString('hex')}`;
    const digest = sha256Hex(
      canon({
        proposal_id: pid,
        principles: proposedPrinciples,
        stewards,
        rationale,
        created_at: normalizedAt,
        consequential: Boolean(consequential)
      })
    );

    return this.withTx(() => {
      this.db
        .prepare('INSERT INTO proposals VALUES(?,?,?,?,?,?,?,?,?)')
        .run(
          pid,
          proposer,
          canon(proposedPrinciples),
          canon(stewards),
          rationale,
          impactAssessment,
          consequential ? 1 : 0,
          normalizedAt,
          digest
        );
      this.audit(normalizedAt, proposer, 'amendment_proposed', { proposal_id: pid, digest });
      return pid;
    });
  }

  proposalDigest(proposalId: string): string {
    const row = this.db.prepare('SELECT digest FROM proposals WHERE proposal_id=?').get(proposalId) as
      | { digest: string }
      | undefined;
    if (!row) {
      throw new Error(`unknown proposal: ${proposalId}`);
    }
    return row.digest;
  }

  private verifyQuorum(digestHex: string, approvals: StewardApproval[], consequential: boolean): string[] {
    const cur = this.foundationCurrent();
    if (!cur) {
      throw new Error('no constitution');
    }
    const stewards = cur.stewards;
    const n = Object.keys(stewards).length;
    const need = consequential ? Math.ceil((2 * n) / 3) : Math.floor(n / 2) + 1;
    const valid = new Set<string>();

    for (const [sid, sig] of approvals) {
      if (!sid || sid.startsWith('ai:') || !(sid in stewards)) {
        continue;
      }
      if (verifyEd25519Signature(stewards[sid], sig, digestHex)) {
        valid.add(sid);
      }
    }

    if (valid.size < need) {
      throw new Error(`quorum not met: ${valid.size}/${need} valid signatures from the CURRENT stewards`);
    }
    return Array.from(valid).sort();
  }

  approveAmendment(proposalId: string, approvals: StewardApproval[], effectiveAt: string): number {
    const p = this.db.prepare('SELECT * FROM proposals WHERE proposal_id=?').get(proposalId) as any;
    if (!p) {
      throw new Error('unknown proposal');
    }
    if (this.db.prepare('SELECT 1 FROM constitution WHERE proposal_id=?').get(proposalId)) {
      throw new Error('proposal already applied');
    }
    const normalizedAt = ts(effectiveAt);
    const signers = this.verifyQuorum(p.digest, approvals, Boolean(p.consequential));
    if (p.consequential && normalizedAt < addDays(p.created_at, COOLING_OFF_DAYS)) {
      throw new Error(`cooling-off: consequential amendments take effect >= ${COOLING_OFF_DAYS} days after proposal`);
    }

    const signerSet = new Set(signers);
    return this.withTx(() => {
      const info = this.db
        .prepare(
          'INSERT INTO constitution(principles_json, stewards_json, rationale, proposal_id, approvals_json, effective_at) VALUES(?,?,?,?,?,?)'
        )
        .run(
          p.principles_json,
          p.stewards_json,
          p.rationale,
          proposalId,
          canon(approvals.filter(([s]) => signerSet.has(s))),
          normalizedAt
        );
      const version = Number(info.lastInsertRowid);
      this.audit(normalizedAt, 'stewards', 'amendment_applied', {
        proposal_id: proposalId,
        signers,
        version
      });
      return version;
    });
  }

  // ----------------------------------------------------------- Purge & Erasure
  purgeDigest(recordId: string, reasonClass: string): string {
    const rec = this.recordRow(recordId);
    if (!rec) {
      throw new Error('record not found');
    }
    return sha256Hex(`purge|${recordId}|${rec.content_hash}|${reasonClass}`);
  }

  authorizePurge(recordId: string, approvals: StewardApproval[], at: string, reasonClass: string): string {
    const normalizedAt = ts(at);
    const rec = this.recordRow(recordId);
    if (!rec) {
      throw new Error('record not found');
    }
    const st = this.latestState(recordId);
    if (!st || !['staged_for_deletion', 'archived', 'cold'].includes(st.status)) {
      throw new Error('preserved, active or held material is protected from purge');
    }
    const signers = this.verifyQuorum(this.purgeDigest(recordId, reasonClass), approvals, true);
    const decisionRow = st.decision_id
      ? (this.db.prepare('SELECT policy_version FROM consolidation_decisions WHERE decision_id=?').get(st.decision_id) as
          | { policy_version: string }
          | undefined)
      : undefined;
    const pv = decisionRow ? decisionRow.policy_version : this.policyVersion;
    const tid = `T-${crypto.randomBytes(4).toString('hex')}`;

    return this.withTx(() => {
      this.db.prepare('UPDATE purge_gate SET open=1').run();
      try {
        this.db.prepare('DELETE FROM canonical_records WHERE record_id=?').run(recordId);
      } finally {
        this.db.prepare('UPDATE purge_gate SET open=0').run();
      }
      this.db.prepare('DELETE FROM idx WHERE item_id=?').run(recordId);
      try {
        this.db.prepare('DELETE FROM records_fts WHERE record_id=?').run(recordId);
      } catch {
        // ignore
      }
      this.db
        .prepare('INSERT INTO tombstones VALUES(?,?,?,?,?,?,?)')
        .run(tid, st.layer, reasonClass, pv, st.decision_id, canon(signers), normalizedAt);
      this.audit(normalizedAt, 'stewards', 'purge', {
        tombstone_id: tid,
        record_class: st.layer,
        reason_class: reasonClass,
        policy_version: pv
      });
      return tid;
    });
  }

  eraseSubject(
    subjectRef: string,
    at: string,
    reasonClass = 'subject_request',
    externalCopiesExist = false,
    actor = 'system'
  ): ErasureReport {
    const normalizedAt = ts(at);
    const sid = this.vault.pseudonym(subjectRef);
    const depRows = this.db
      .prepare('SELECT artifact_type, COUNT(*) AS cnt FROM dependencies WHERE subject_id=? GROUP BY artifact_type')
      .all(sid) as Array<{ artifact_type: string; cnt: number }>;
    const counts: Record<string, number> = {};
    for (const r of depRows) {
      counts[r.artifact_type] = r.cnt;
    }

    const v = this.vault.destroy(sid, normalizedAt);
    const complete = !externalCopiesExist && v.backupsUnreachable.length === 0;
    const status: ErasureReport = {
      subjectId: sid,
      cryptographicKeysDestroyed: v.destroyed,
      artifactsCovered: counts,
      vaultBackupsScrubbed: v.backupsScrubbed,
      vaultBackupsUnreachable: v.backupsUnreachable,
      completeErasureGuaranteed: complete,
      residualRisks: [
        'Ciphertext remains in the primary DB and in main-DB backups; unreadable without the destroyed key.',
        'Plaintext copied or exported outside managed stores cannot be reached by this system.',
        'Anyone holding the vault salt can re-derive this pseudonym from a guessed subject_ref.'
      ]
    };

    this.withTx(() => {
      this.db
        .prepare('DELETE FROM idx WHERE item_id IN (SELECT artifact_id FROM dependencies WHERE subject_id=?)')
        .run(sid);
      this.db.prepare('INSERT INTO deletion_receipts VALUES(?,?,?,?)').run(
        `RCPT-${crypto.randomBytes(4).toString('hex')}`,
        sid,
        canon({
          reason_class: reasonClass,
          artifacts_covered: counts,
          keys_destroyed: v.destroyed,
          complete,
          policy_version: this.policyVersion
        }),
        normalizedAt
      );
      this.audit(normalizedAt, actor, 'erase_subject', {
        subject_id: sid,
        reason_class: reasonClass,
        artifacts_covered: counts,
        complete
      });
    });

    return status;
  }

  reconcileErasures(): string[] {
    const done: string[] = [];
    this.withTx(() => {
      for (const [pseud, at] of this.vault.erasedList()) {
        // Always ensure idx holds zero artifacts for any erased subject after restoring a backup
        this.db
          .prepare('DELETE FROM idx WHERE item_id IN (SELECT artifact_id FROM dependencies WHERE subject_id=?)')
          .run(pseud);
        if (!this.db.prepare('SELECT 1 FROM deletion_receipts WHERE subject_id=?').get(pseud)) {
          this.db.prepare('INSERT INTO deletion_receipts VALUES(?,?,?,?)').run(
            `RCPT-${crypto.randomBytes(4).toString('hex')}`,
            pseud,
            canon({ reconciled_after_restore: true, keys_destroyed: true }),
            at
          );
          this.audit(at, 'system', 'erasure_reconciled', { subject_id: pseud });
          done.push(pseud);
        }
      }
    });
    return done;
  }

  // -------------------------------------------------------- Retrieval + Models
  registerEmbedder(version: string, fn: EmbedderFn): void {
    this.embedders.set(version, fn);
  }

  activeModel(): string {
    const row = this.db.prepare("SELECT v FROM meta WHERE k='active_model'").get() as { v: string };
    return row.v;
  }

  private indexItem(itemId: string, kind: string, text: string, version?: string): void {
    const modelVer = version || this.activeModel();
    const fn = this.embedders.get(modelVer);
    if (!fn) {
      throw new Error(`embedder for ${JSON.stringify(modelVer)} not registered; call registerEmbedder()`);
    }
    this.db
      .prepare('INSERT OR REPLACE INTO idx(item_id, kind, model_version, vec_json) VALUES(?,?,?,?)')
      .run(itemId, kind, modelVer, JSON.stringify(fn(text)));
  }

  searchIndex(query: string, k = 5, modelVersion?: string): string[] {
    const version = modelVersion || this.activeModel();
    const fn = this.embedders.get(version);
    if (!fn) {
      throw new Error(`embedder for ${JSON.stringify(version)} not registered; call registerEmbedder()`);
    }
    const qv = fn(query);
    const scored: Array<{ score: number; itemId: string }> = [];
    const rows = this.db.prepare('SELECT item_id, kind, vec_json FROM idx WHERE model_version=?').all(version) as Array<{
      item_id: string;
      kind: string;
      vec_json: string;
    }>;

    for (const r of rows) {
      if (this.quarantinedAt(r.item_id)) continue;
      if (r.kind === 'record' && !this.available(r.item_id)) continue;
      const vec = JSON.parse(r.vec_json) as number[];
      let score = 0;
      const len = Math.min(qv.length, vec.length);
      for (let i = 0; i < len; i++) {
        score += qv[i] * vec[i];
      }
      if (score >= 0.1) {
        scored.push({ score, itemId: r.item_id });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0;
    });
    return scored.slice(0, k).map((x) => x.itemId);
  }

  replaceModelAndRebuildIndex(
    newVersion: string,
    embedder?: EmbedderFn,
    goldenQueries: string[] = [],
    k = 5,
    force = false
  ): ModelSwapReport {
    if (embedder) {
      this.registerEmbedder(newVersion, embedder);
    }
    const old = this.activeModel();
    const items: Array<[string, string, string]> = [];

    const pubRecords = this.db
      .prepare('SELECT record_id, content FROM canonical_records WHERE encrypted=0')
      .all() as Array<{ record_id: string; content: string }>;
    for (const r of pubRecords) {
      items.push([r.record_id, 'record', r.content]);
    }

    const pubSummaries = this.db.prepare('SELECT * FROM summaries WHERE encrypted=0').all() as any[];
    for (const r of pubSummaries) {
      const body = this.decodeSummaryBody(r);
      if (body) {
        items.push([r.summary_id, 'summary', body.content]);
      }
    }

    this.withTx(() => {
      this.db.prepare('DELETE FROM idx WHERE model_version=?').run(newVersion);
      for (const [iid, kind, text] of items) {
        this.indexItem(iid, kind, text, newVersion);
      }
    });

    const mismatches: ModelSwapReport['mismatches'] = [];
    for (const q of goldenQueries) {
      const a = new Set(this.searchIndex(q, k, old));
      const b = new Set(this.searchIndex(q, k, newVersion));
      const same = a.size === b.size && Array.from(a).every((x) => b.has(x));
      if (!same) {
        mismatches.push({
          query: q,
          old: Array.from(a).sort(),
          new: Array.from(b).sort()
        });
      }
    }

    const switched = force || mismatches.length === 0;
    this.withTx(() => {
      if (switched) {
        this.db.prepare("UPDATE meta SET v=? WHERE k='active_model'").run(newVersion);
      }
      this.audit(nowUtcTs(), 'system', 'model_swap', {
        from: old,
        to: newVersion,
        switched,
        mismatches: mismatches.length
      });
    });

    return {
      rebuilt: items.length,
      switched,
      mismatches,
      from: old,
      to: newVersion
    };
  }

  trace(itemId: string): Record<string, unknown> | null {
    const b = this.db.prepare('SELECT * FROM beliefs WHERE belief_id=?').get(itemId) as any;
    if (b) {
      return {
        kind: 'belief',
        source: b.source_id,
        supersedes: b.supersedes,
        sourceTrace: this.trace(b.source_id)
      };
    }
    const s = this.getSummary(itemId);
    if (s) {
      return {
        kind: 'summary',
        parents: s.parentIds,
        roots: s.rootEvidenceIds,
        missingEvidence: s.missingEvidence
      };
    }
    const r = this.recordRow(itemId);
    if (r) {
      return {
        kind: 'record',
        origin: r.origin,
        createdAt: r.created_at,
        contentHash: r.content_hash
      };
    }
    return null;
  }

  // ------------------------------------------------------- Integrity + Recovery
  verifyIntegrity(): IntegrityReport {
    const hashMismatches: string[] = [];
    const unverifiableErased: string[] = [];
    const records = this.db.prepare('SELECT * FROM canonical_records').all() as Array<{
      record_id: string;
      content: string;
      encrypted: number;
      subject_id: string | null;
      content_hash: string;
    }>;

    for (const r of records) {
      let ok = false;
      try {
        if (r.encrypted) {
          const key = r.subject_id ? this.vault.getKey(r.subject_id) : null;
          if (key === null) {
            unverifiableErased.push(r.record_id);
            continue;
          }
          const pt = decryptAes256Gcm(r.content, key, r.record_id);
          ok = keyedMac(key, pt) === r.content_hash;
        } else {
          ok = sha256Hex(r.content) === r.content_hash;
        }
      } catch {
        ok = false;
      }
      if (!ok) {
        hashMismatches.push(r.record_id);
      }
    }

    const chain = this.auditChainStatus();
    return {
      recordsChecked: records.length,
      hashMismatches,
      unverifiableErased,
      auditChainOk: chain.ok,
      auditFirstBadSeq: chain.firstBadSeq,
      auditEntries: chain.entries,
      auditHeadHash: chain.headHash,
      ok: hashMismatches.length === 0 && chain.ok
    };
  }

  /** Snapshot of the MAIN database only (never contains KeyVault keys). Returns pinned SHA-256 hex. */
  backupToFile(destPath: string): string {
    atomicSqliteSnapshot(this.db, destPath);
    return fileSha256Hex(path.resolve(destPath));
  }

  static restoreFromFile(
    backupPath: string,
    restoredPath: string,
    expectedSha256: string,
    vault: KeyVault,
    options: Omit<CenturyMemoryOptions, 'dbPath' | 'vault'> = {}
  ): CenturyMemorySystem {
    if (fileSha256Hex(backupPath) !== expectedSha256) {
      throw new Error('backup checksum mismatch; refusing to restore');
    }
    fs.mkdirSync(path.dirname(path.resolve(restoredPath)), { recursive: true });
    fs.copyFileSync(backupPath, restoredPath);
    const mem = new CenturyMemorySystem({ ...options, dbPath: restoredPath, vault });
    mem.reconciledErasures = mem.reconcileErasures();
    mem.restoreReport = mem.verifyIntegrity();
    return mem;
  }

  // -------------------------------------------------------- Runtime Inspection
  overview(includeFullAudit = false): CenturyOverviewReport & {
    recentAudit?: ReturnType<CenturyMemorySystem['auditTrail']>;
    recentTombstones?: any[];
    recentReceipts?: any[];
    recentQuarantine?: any[];
  } {
    const count = (sql: string): number => (this.db.prepare(sql).get() as { c: number }).c;
    const integrity = this.verifyIntegrity();
    const awaitingPurgeAuthorization = this.latestStateJoin(['staged_for_deletion']).map((r) => r.record_id);

    const base: CenturyOverviewReport = {
      dbPath: this.dbPath,
      vaultPath: this.vault.path,
      activeModel: this.activeModel(),
      policyVersion: this.policyVersion,
      integrity,
      foundation: this.foundationCurrent(),
      counts: {
        canonicalRecords: count('SELECT COUNT(*) AS c FROM canonical_records'),
        encryptedPrivateRecords: count('SELECT COUNT(*) AS c FROM canonical_records WHERE encrypted=1'),
        summaries: count('SELECT COUNT(*) AS c FROM summaries'),
        beliefsActiveTx: count('SELECT COUNT(*) AS c FROM beliefs WHERE tx_to IS NULL'),
        quarantinedItems: count('SELECT COUNT(*) AS c FROM quarantine'),
        erasedSubjects: this.vault.erasedList().length,
        deletionReceipts: count('SELECT COUNT(*) AS c FROM deletion_receipts'),
        tombstones: count('SELECT COUNT(*) AS c FROM tombstones'),
        proposalsPendingOrPast: count('SELECT COUNT(*) AS c FROM proposals'),
        indexedItems: count('SELECT COUNT(*) AS c FROM idx')
      },
      awaitingPurgeAuthorization,
      honestLimits: HONEST_LIMITS
    };

    if (!includeFullAudit) {
      return base;
    }

    return {
      ...base,
      recentAudit: this.db.prepare('SELECT * FROM audit_log ORDER BY seq DESC LIMIT 40').all() as any,
      recentTombstones: this.db.prepare('SELECT * FROM tombstones ORDER BY at DESC LIMIT 20').all() as any,
      recentReceipts: this.db.prepare('SELECT * FROM deletion_receipts ORDER BY recorded_at DESC LIMIT 20').all() as any,
      recentQuarantine: this.db.prepare('SELECT * FROM quarantine ORDER BY at DESC LIMIT 20').all() as any
    };
  }

  // ------------------------------------------------------------------ Graph Edges (Understand)
  addEdge(edge: {
    edgeId?: string;
    sourceId: string;
    targetId: string;
    relation: string;
    weight?: number;
    evidenceRecordId?: string | null;
    createdAt?: string;
  }): MemoryEdge {
    const edgeId = edge.edgeId || `edge_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = ts(edge.createdAt || nowUtcTs());
    const weight = typeof edge.weight === 'number' ? edge.weight : 1.0;
    const evidenceRecordId = edge.evidenceRecordId || null;

    this.withTx(() => {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO memory_edges(edge_id, source_id, target_id, relation, weight, evidence_record_id, created_at) VALUES(?,?,?,?,?,?,?)'
        )
        .run(edgeId, edge.sourceId, edge.targetId, edge.relation, weight, evidenceRecordId, createdAt);
    });

    return {
      edgeId,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      relation: edge.relation,
      weight,
      evidenceRecordId: evidenceRecordId || undefined,
      createdAt
    };
  }

  getEdges(entityId: string, direction: 'source' | 'target' | 'both' = 'both'): MemoryEdge[] {
    let sql = '';
    let params: string[] = [];
    if (direction === 'source') {
      sql = 'SELECT * FROM memory_edges WHERE source_id=? ORDER BY created_at DESC';
      params = [entityId];
    } else if (direction === 'target') {
      sql = 'SELECT * FROM memory_edges WHERE target_id=? ORDER BY created_at DESC';
      params = [entityId];
    } else {
      sql = 'SELECT * FROM memory_edges WHERE source_id=? OR target_id=? ORDER BY created_at DESC';
      params = [entityId, entityId];
    }
    const rows = this.db.prepare(sql).all(...params) as Array<{
      edge_id: string;
      source_id: string;
      target_id: string;
      relation: string;
      weight: number;
      evidence_record_id: string | null;
      created_at: string;
    }>;

    return rows.map((r) => ({
      edgeId: r.edge_id,
      sourceId: r.source_id,
      targetId: r.target_id,
      relation: r.relation,
      weight: Number(r.weight),
      evidenceRecordId: r.evidence_record_id || undefined,
      createdAt: r.created_at
    }));
  }

  removeEdge(edgeId: string): boolean {
    return this.withTx(() => {
      const res = this.db.prepare('DELETE FROM memory_edges WHERE edge_id=?').run(edgeId);
      return res.changes > 0;
    });
  }

  listAllEdges(limit = 200): MemoryEdge[] {
    const rows = this.db.prepare('SELECT * FROM memory_edges ORDER BY created_at DESC LIMIT ?').all(limit) as Array<{
      edge_id: string;
      source_id: string;
      target_id: string;
      relation: string;
      weight: number;
      evidence_record_id: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      edgeId: r.edge_id,
      sourceId: r.source_id,
      targetId: r.target_id,
      relation: r.relation,
      weight: Number(r.weight),
      evidenceRecordId: r.evidence_record_id || undefined,
      createdAt: r.created_at
    }));
  }

  // ------------------------------------------------------------------ Fast Working Memory Context
  setWorkingContext(scopeKey: string, payload: unknown, ttlMs?: number): WorkingContextEntry {
    const updatedAt = nowUtcTs();
    const expiresAt = typeof ttlMs === 'number' ? new Date(Date.now() + ttlMs).toISOString() : null;
    const payloadJson = JSON.stringify(payload);

    this.withTx(() => {
      this.db
        .prepare(
          'INSERT INTO working_context(scope_key, payload_json, updated_at, expires_at) VALUES(?,?,?,?) ON CONFLICT(scope_key) DO UPDATE SET payload_json=excluded.payload_json, updated_at=excluded.updated_at, expires_at=excluded.expires_at'
        )
        .run(scopeKey, payloadJson, updatedAt, expiresAt);
    });

    return {
      scopeKey,
      payload,
      updatedAt,
      expiresAt
    };
  }

  getWorkingContext<T = unknown>(scopeKey: string): T | null {
    const row = this.db.prepare('SELECT payload_json, expires_at FROM working_context WHERE scope_key=?').get(scopeKey) as
      | { payload_json: string; expires_at: string | null }
      | undefined;
    if (!row) return null;

    if (row.expires_at) {
      const expMs = Date.parse(row.expires_at);
      if (!Number.isNaN(expMs) && Date.now() > expMs) {
        this.deleteWorkingContext(scopeKey);
        return null;
      }
    }

    try {
      return JSON.parse(row.payload_json) as T;
    } catch {
      return null;
    }
  }

  deleteWorkingContext(scopeKey: string): boolean {
    return this.withTx(() => {
      const res = this.db.prepare('DELETE FROM working_context WHERE scope_key=?').run(scopeKey);
      return res.changes > 0;
    });
  }

  listWorkingContexts(prefix?: string): WorkingContextEntry[] {
    const nowIso = new Date().toISOString();
    try {
      this.withTx(() => {
        this.db.prepare('DELETE FROM working_context WHERE expires_at IS NOT NULL AND expires_at < ?').run(nowIso);
      });
    } catch {
      // ignore
    }

    let sql = 'SELECT scope_key, payload_json, updated_at, expires_at FROM working_context';
    const params: string[] = [];
    if (prefix) {
      sql += ' WHERE scope_key LIKE ?';
      params.push(`${prefix}%`);
    }
    sql += ' ORDER BY updated_at DESC';

    const rows = this.db.prepare(sql).all(...params) as Array<{
      scope_key: string;
      payload_json: string;
      updated_at: string;
      expires_at: string | null;
    }>;

    return rows.map((r) => {
      let payload: unknown;
      try {
        payload = JSON.parse(r.payload_json);
      } catch {
        payload = r.payload_json;
      }
      return {
        scopeKey: r.scope_key,
        payload,
        updatedAt: r.updated_at,
        expiresAt: r.expires_at
      };
    });
  }

  // ------------------------------------------------------------------ Hybrid Search (FTS5 + Vector + Recency)
  searchHybrid(query: string, options: HybridSearchOptions = {}): HybridSearchResultItem[] {
    const k = options.k && options.k > 0 ? options.k : 5;
    const trimmed = (query || '').trim();

    // 1. Lexical retrieval via SQLite FTS5 Porter stemmer
    const lexicalScores = new Map<string, number>();
    if (trimmed.length > 0) {
      const tokens = trimmed
        .toLowerCase()
        .replace(/[^a-z0-9_\s]/g, ' ')
        .trim()
        .split(/\s+/)
        .filter((t) => t.length > 1);

      if (tokens.length > 0) {
        const ftsQuery = tokens.map((t) => `"${t}"*`).join(' OR ');
        try {
          const ftsRows = this.db
            .prepare(
              'SELECT record_id, bm25(records_fts) AS rank FROM records_fts WHERE records_fts MATCH ? LIMIT 100'
            )
            .all(ftsQuery) as Array<{ record_id: string; rank: number }>;

          if (ftsRows.length > 0) {
            const ranks = ftsRows.map((r) => r.rank);
            const minRank = Math.min(...ranks);
            const maxRank = Math.max(...ranks);
            const spread = Math.abs(minRank - maxRank) || 1;
            for (const r of ftsRows) {
              const norm = Math.max(0.1, Math.min(1.0, 1.0 - ((r.rank - minRank) / spread) * 0.7));
              lexicalScores.set(r.record_id, norm);
            }
          }
        } catch {
          // Fall back to LIKE if FTS fails
          try {
            const likeRows = this.db
              .prepare('SELECT record_id FROM canonical_records WHERE encrypted = 0 AND content LIKE ? LIMIT 50')
              .all(`%${trimmed}%`) as Array<{ record_id: string }>;
            for (const r of likeRows) {
              lexicalScores.set(r.record_id, 0.7);
            }
          } catch {
            // ignore
          }
        }
      }
    }

    // 2. Vector retrieval via cosine similarity over idx table
    const vectorScores = new Map<string, number>();
    if (trimmed.length > 0) {
      const version = options.modelVersion || this.activeModel();
      const embedder = this.embedders.get(version);
      if (embedder) {
        try {
          const qv = embedder(trimmed);
          const rows = this.db
            .prepare('SELECT item_id, kind, vec_json FROM idx WHERE model_version=?')
            .all(version) as Array<{ item_id: string; kind: string; vec_json: string }>;

          for (const r of rows) {
            if (this.quarantinedAt(r.item_id)) continue;
            if (r.kind === 'record' && !this.available(r.item_id)) continue;
            try {
              const vec = JSON.parse(r.vec_json) as number[];
              let dot = 0;
              const len = Math.min(qv.length, vec.length);
              for (let i = 0; i < len; i++) {
                dot += qv[i] * vec[i];
              }
              if (dot > 0.05) {
                vectorScores.set(r.item_id, Math.max(0, Math.min(1, dot)));
              }
            } catch {
              // ignore parse errors
            }
          }
        } catch {
          // ignore
        }
      }
    }

    // 3. Pool candidates
    const candidateIds = new Set<string>([
      ...Array.from(lexicalScores.keys()),
      ...Array.from(vectorScores.keys())
    ]);
    if (candidateIds.size === 0) {
      const recent = this.db
        .prepare('SELECT record_id FROM canonical_records ORDER BY created_at DESC LIMIT ?')
        .all(k * 2) as Array<{ record_id: string }>;
      for (const r of recent) {
        candidateIds.add(r.record_id);
      }
    }

    const LAYER_WEIGHTS: Record<string, number> = {
      foundational: 1.2,
      semantic: 1.15,
      procedural: 1.1,
      historical: 1.0,
      episodic: 0.95,
      working: 0.9
    };

    const results: HybridSearchResultItem[] = [];

    for (const recordId of Array.from(candidateIds)) {
      if (this.quarantinedAt(recordId)) continue;
      if (!this.available(recordId)) continue;

      const rec = this.readRecord(recordId);
      if (!rec) continue;

      const recLayer = (LAYERS.includes(rec.layer as LayerName) ? rec.layer : 'working') as LayerName;
      if (options.layers && options.layers.length > 0 && !options.layers.includes(recLayer)) {
        continue;
      }
      if (options.subjectId && rec.subjectId !== options.subjectId) {
        continue;
      }
      if (options.since && rec.createdAt < options.since) {
        continue;
      }
      if (options.until && rec.createdAt > options.until) {
        continue;
      }

      const lex = lexicalScores.get(recordId) || 0;
      const vec = vectorScores.get(recordId) || 0;
      const rawScore = lex > 0 && vec > 0 ? lex * 0.45 + vec * 0.55 : Math.max(lex, vec, 0.2);

      const layerWeight = LAYER_WEIGHTS[recLayer] || 1.0;
      const ageHours = (Date.now() - new Date(rec.createdAt).getTime()) / (1000 * 3600);
      const recencyBoost = ageHours < 24 ? 1.15 : ageHours < 168 ? 1.08 : 1.0;

      const hybridScore = Number((rawScore * layerWeight * recencyBoost).toFixed(4));
      if (options.minScore !== undefined && hybridScore < options.minScore) {
        continue;
      }

      const item: HybridSearchResultItem = {
        recordId: rec.recordId,
        content: rec.content,
        layer: recLayer,
        origin: rec.origin,
        trustState: rec.trustState,
        createdAt: rec.createdAt,
        lexicalScore: Number(lex.toFixed(4)),
        vectorScore: Number(vec.toFixed(4)),
        hybridScore
      };

      if (options.includeBeliefs) {
        try {
          const beliefs = this.db
            .prepare('SELECT * FROM beliefs WHERE (source_id=? OR topic LIKE ?) AND tx_to IS NULL ORDER BY tx_from DESC LIMIT 5')
            .all(rec.recordId, `%${trimmed.slice(0, 30)}%`) as any[];
          item.beliefs = beliefs.map((b) => ({
            beliefId: b.belief_id,
            topic: b.topic,
            conclusion: b.conclusion,
            encrypted: Boolean(b.encrypted),
            subjectId: b.subject_id,
            validFrom: b.valid_from,
            validTo: b.valid_to,
            txFrom: b.tx_from,
            txTo: b.tx_to,
            sourceId: b.source_id,
            confidence: Number(b.confidence),
            modelVersion: b.model_version,
            revisionReason: b.revision_reason,
            trustState: b.trust_state,
            supersedes: b.supersedes,
            quarantinedAt: this.quarantinedAt(b.belief_id),
            sourceAvailable: this.available(b.source_id)
          }));
        } catch {
          // ignore
        }
      }

      if (options.includeEdges) {
        item.edges = this.getEdges(rec.recordId);
      }

      results.push(item);
    }

    results.sort((a, b) => {
      if (b.hybridScore !== a.hybridScore) return b.hybridScore - a.hybridScore;
      return b.createdAt.localeCompare(a.createdAt);
    });

    return results.slice(0, k);
  }
}

// ----------------------------------------------------------------------------
// Workspace Singleton Accessor (Separated Main DB & Vault DB in .sovereign_state)
// ----------------------------------------------------------------------------

let workspaceInstance: {
  baseDir: string;
  vault: KeyVault;
  system: CenturyMemorySystem;
} | null = null;

export function getCenturyBackupsDir(customBaseDir?: string): string {
  const baseDir = customBaseDir || path.resolve(process.cwd(), '.sovereign_state');
  const dir = path.join(baseDir, 'century_backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getCenturyMemorySystem(customBaseDir?: string): CenturyMemorySystem {
  const baseDir = path.resolve(customBaseDir || path.resolve(process.cwd(), '.sovereign_state'));
  if (workspaceInstance && workspaceInstance.baseDir === baseDir) {
    return workspaceInstance.system;
  }
  if (workspaceInstance) {
    try {
      workspaceInstance.system.close();
      workspaceInstance.vault.close();
    } catch {
      // ignore close failures
    }
    workspaceInstance = null;
  }
  fs.mkdirSync(baseDir, { recursive: true });
  const vaultPath = path.join(baseDir, 'century_vault.db');
  const dbPath = path.join(baseDir, 'century_memory.db');
  const vault = new KeyVault(vaultPath);
  const system = new CenturyMemorySystem({ dbPath, vault });
  workspaceInstance = { baseDir, vault, system };
  return system;
}

export function replaceWorkspaceCenturySystem(
  newSystem: CenturyMemorySystem,
  newVault: KeyVault,
  customBaseDir?: string
): void {
  const baseDir = path.resolve(customBaseDir || path.resolve(process.cwd(), '.sovereign_state'));
  if (workspaceInstance) {
    try {
      workspaceInstance.system.close();
      if (workspaceInstance.vault !== newVault) {
        workspaceInstance.vault.close();
      }
    } catch {
      // ignore
    }
  }
  workspaceInstance = { baseDir, vault: newVault, system: newSystem };
}

export function closeWorkspaceCenturySystem(): void {
  if (workspaceInstance) {
    try {
      workspaceInstance.system.close();
      workspaceInstance.vault.close();
    } catch {
      // ignore
    }
    workspaceInstance = null;
  }
}

export function withCenturyMemory<T>(
  customBaseDir: string | undefined,
  fn: (mem: CenturyMemorySystem) => T
): T {
  const defaultDir = path.resolve(process.cwd(), '.sovereign_state');
  const targetDir = path.resolve(customBaseDir || defaultDir);

  if (!customBaseDir || targetDir === defaultDir || (workspaceInstance && workspaceInstance.baseDir === targetDir)) {
    const sys = getCenturyMemorySystem(targetDir);
    return fn(sys);
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const vault = new KeyVault(path.join(targetDir, 'century_vault.db'));
  const sys = new CenturyMemorySystem({
    dbPath: path.join(targetDir, 'century_memory.db'),
    vault
  });
  try {
    return fn(sys);
  } finally {
    try {
      sys.close();
    } catch {
      // ignore close error
    }
    try {
      vault.close();
    } catch {
      // ignore close error
    }
  }
}
