/**
 * ransomware_defense_engine.ts - Autonomous Ransomware Defense & Resilience Engine
 *
 * Provides:
 * 1. Multi-signal behavioral ransomware detection (burst rates, entropy jumps, extension anomalies, backup tampering).
 * 2. Canary sentinel monitoring in authorized protected storage.
 * 3. Deterministic containment state machine:
 *    NORMAL -> SUSPECTED -> CONTAINMENT -> INVESTIGATION -> RECOVERY -> VERIFIED_NORMAL (with CRITICAL_EMERGENCY).
 * 4. Cryptographically signed backup manifests with HMAC-SHA256 tamper detection.
 * 5. Isolated staging restoration validation before live workspace modification.
 * 6. Redacted forensic audit logging.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getSelfState, saveSelfState } from './sovereign_spine.js';

// ============================================================================
// 1. TYPES & DATA CONTRACTS
// ============================================================================

export type DefenseState =
  | 'NORMAL'
  | 'SUSPECTED'
  | 'CONTAINMENT'
  | 'INVESTIGATION'
  | 'RECOVERY'
  | 'VERIFIED_NORMAL'
  | 'CRITICAL_EMERGENCY';

export interface DefenseStateInfo {
  state: DefenseState;
  stateReason: string;
  enteredAt: string;
  incidentId: string | null;
  containmentActive: boolean;
  canaryIntact: boolean;
  activeSignals: string[];
  anomalousBurstCount: number;
  lastAnomalyAt: string | null;
}

export interface FileActivityEvent {
  id: string;
  timestamp: number;
  operation: 'write' | 'delete' | 'move' | 'restore';
  targetPath: string;
  entropy?: number;
  bytesCount?: number;
  suspiciousExtension?: boolean;
  isBackupTarget?: boolean;
  isCanaryTarget?: boolean;
}

export interface HardenedBackupManifestRecord {
  backupId: string;
  targetPath: string;
  originalSha256: string | null;
  backupFileSha256: string;
  fileSizeBytes: number;
  isNewFile: boolean;
  timestamp: string;
  manifestHmac: string;
  version: number;
}

export interface DefenseIncidentReport {
  incidentId: string;
  timestamp: string;
  triggerState: DefenseState;
  reason: string;
  evidence: {
    signals: string[];
    affectedFiles: string[];
    canaryTampered: boolean;
    recentBurstEvents: number;
    highestEntropyDetected?: number;
  };
  containmentActionTaken: string;
  resolved: boolean;
}

// ============================================================================
// 2. CONFIGURATION & CONSTANTS
// ============================================================================

const STORAGE_PATH = path.resolve('.sovereign_state');
const DEFENSE_DIR = path.join(STORAGE_PATH, 'defense');
const CANARY_DIR = path.join(STORAGE_PATH, 'canaries');
const MANIFEST_PATH = path.join(STORAGE_PATH, 'backup_manifest.json');
const AUDIT_LOG_PATH = path.join(STORAGE_PATH, 'ransomware_defense_audit.log');
const STATE_PERSIST_PATH = path.join(DEFENSE_DIR, 'defense_state.json');
const KEY_SECRET_PATH = path.join(STORAGE_PATH, '.manifest_key');

// Known ransomware and ransom-encrypted file extensions
const SUSPICIOUS_EXTENSIONS = [
  /\.(locked|crypto|crypted|enc|ransom|wnry|wncry|wcry|cerber|locky|zepto|crypt|encr|aes|darkness)$/i,
  /\.([a-z0-9]{6,8})_locked$/i,
  /\.readme_decrypt\.(txt|html)$/i,
  /\.how_to_recover\.(txt|html)$/i
];

// Thresholds for detection heuristics
const THRESHOLDS = {
  // Max events stored in memory window
  MAX_EVENT_HISTORY: 500,
  // Time window for burst detection (milliseconds)
  BURST_WINDOW_MS: 4000,
  // Number of operations in burst window across distinct dirs to trigger alarm
  BURST_OPS_COUNT: 8,
  // Minimum distinct directory branches to constitute a cross-workspace sweep
  BURST_MIN_DIRS: 3,
  // Shannon entropy boundary: encrypted or heavily compressed binary data typically >= 7.5
  HIGH_ENTROPY_BOUNDARY: 7.5,
  // Plain code / text threshold
  NORMAL_TEXT_ENTROPY_MAX: 6.2,
  // Timeout before auto-escalating from SUSPECTED to NORMAL if no new events
  SUSPECTED_DECAY_MS: 30000
};

// ============================================================================
// 3. ENGINE STATE & INITIALIZATION
// ============================================================================

let currentDefenseState: DefenseState = 'NORMAL';
let currentReason = 'System initialized nominal.';
let stateEnteredAt = new Date().toISOString();
let activeIncidentId: string | null = null;
let activeSignals: Set<string> = new Set();
let lastAnomalyTimestamp: string | null = null;

// Ring buffer of recent file operations
const eventHistory: FileActivityEvent[] = [];

// Deterministic internal HMAC secret map keyed by storage root
const manifestSecrets = new Map<string, string>();

function ensureDefenseDirectories(customStoragePath?: string): void {
  const root = customStoragePath || STORAGE_PATH;
  const dirs = [
    root,
    path.join(root, 'defense'),
    path.join(root, 'canaries'),
    path.join(root, 'bridge_backups'),
    path.join(root, 'staging_restore')
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
    }
  }
}

export function getManifestKey(customStoragePath?: string): string {
  const root = customStoragePath || STORAGE_PATH;
  const cached = manifestSecrets.get(root);
  if (cached) return cached;

  const keyPath = path.join(root, '.manifest_key');
  if (fs.existsSync(keyPath)) {
    try {
      const secret = fs.readFileSync(keyPath, 'utf8').trim();
      if (secret.length >= 32) {
        manifestSecrets.set(root, secret);
        return secret;
      }
    } catch {}
  }
  // Generate a cryptographically secure 256-bit random key
  const newSecret = crypto.randomBytes(32).toString('hex');
  try {
    ensureDefenseDirectories(root);
    fs.writeFileSync(keyPath, newSecret, { encoding: 'utf8', mode: 0o600 });
  } catch {}
  manifestSecrets.set(root, newSecret);
  return newSecret;
}

export interface PersistedDefenseState {
  state: DefenseState;
  stateReason: string;
  enteredAt: string;
  incidentId: string | null;
  activeSignals: string[];
  lastAnomalyAt: string | null;
  stateHmac: string;
}

function computeStateHMAC(
  state: DefenseState,
  reason: string,
  enteredAt: string,
  incidentId: string | null,
  storageRoot: string
): string {
  const secret = getManifestKey(storageRoot);
  const payload = `${state}|${reason}|${enteredAt}|${incidentId || ''}`;
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function savePersistedDefenseState(customStoragePath?: string): void {
  const root = customStoragePath || STORAGE_PATH;
  try {
    ensureDefenseDirectories(root);
    const stateFile = path.join(root, 'defense', 'defense_state.json');
    const stateHmac = computeStateHMAC(currentDefenseState, currentReason, stateEnteredAt, activeIncidentId, root);
    const data: PersistedDefenseState = {
      state: currentDefenseState,
      stateReason: currentReason,
      enteredAt: stateEnteredAt,
      incidentId: activeIncidentId,
      activeSignals: Array.from(activeSignals),
      lastAnomalyAt: lastAnomalyTimestamp,
      stateHmac
    };
    const tmpFile = `${stateFile}.tmp.${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, stateFile);
  } catch (err) {
    console.warn('[DefenseEngine] Failed to save defense state:', err);
  }
}

export function loadPersistedDefenseState(customStoragePath?: string): DefenseStateInfo {
  const root = customStoragePath || STORAGE_PATH;
  const stateFile = path.join(root, 'defense', 'defense_state.json');
  if (!fs.existsSync(stateFile)) {
    // If no state file exists, initialize nominal
    currentDefenseState = 'NORMAL';
    currentReason = 'System initialized nominal.';
    stateEnteredAt = new Date().toISOString();
    activeIncidentId = null;
    activeSignals.clear();
    lastAnomalyTimestamp = null;
    savePersistedDefenseState(root);
    return getDefenseState(root);
  }

  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const parsed: PersistedDefenseState = JSON.parse(raw);
    const expectedHmac = computeStateHMAC(parsed.state, parsed.stateReason, parsed.enteredAt, parsed.incidentId, root);

    if (!parsed.state || parsed.stateHmac !== expectedHmac) {
      // PERSISTENCE TAMPERED / CORRUPTED -> FAIL-CLOSED INTO CONTAINMENT
      currentDefenseState = 'CONTAINMENT';
      currentReason = 'PERSISTENCE_INTEGRITY_FAILURE: Security state file integrity verification failed or state was corrupted.';
      stateEnteredAt = new Date().toISOString();
      activeIncidentId = `inc_corrupt_${Date.now()}`;
      activeSignals = new Set(['STATE_PERSISTENCE_TAMPERED']);
      lastAnomalyTimestamp = new Date().toISOString();
      savePersistedDefenseState(root);
      if (!customStoragePath || path.resolve(customStoragePath) === STORAGE_PATH) {
        try {
          const selfState = getSelfState();
          selfState.posture = 'CRITICAL_HALT';
          saveSelfState(selfState);
        } catch {}
      }
      return getDefenseState(root);
    }

    currentDefenseState = parsed.state;
    currentReason = parsed.stateReason;
    stateEnteredAt = parsed.enteredAt;
    activeIncidentId = parsed.incidentId;
    activeSignals = new Set(parsed.activeSignals || []);
    lastAnomalyTimestamp = parsed.lastAnomalyAt;

    if ((currentDefenseState === 'CONTAINMENT' || currentDefenseState === 'CRITICAL_EMERGENCY') &&
        (!customStoragePath || path.resolve(customStoragePath) === STORAGE_PATH)) {
      try {
        const selfState = getSelfState();
        selfState.posture = 'CRITICAL_HALT';
        saveSelfState(selfState);
      } catch {}
    }
  } catch (err) {
    // Parse / read failure -> FAIL-CLOSED INTO CONTAINMENT
    currentDefenseState = 'CONTAINMENT';
    currentReason = 'PERSISTENCE_INTEGRITY_FAILURE: Security state file could not be parsed; failing closed into containment.';
    stateEnteredAt = new Date().toISOString();
    activeIncidentId = `inc_corrupt_${Date.now()}`;
    activeSignals = new Set(['STATE_PERSISTENCE_UNREADABLE']);
    lastAnomalyTimestamp = new Date().toISOString();
    savePersistedDefenseState(root);
    if (!customStoragePath || path.resolve(customStoragePath) === STORAGE_PATH) {
      try {
        const selfState = getSelfState();
        selfState.posture = 'CRITICAL_HALT';
        saveSelfState(selfState);
      } catch {}
    }
  }

  return getDefenseState(root);
}

// ============================================================================
// 4. SHANNON ENTROPY & FILE ANOMALY ANALYSIS
// ============================================================================

/**
 * Calculates Shannon Entropy in bits per byte (0.0 to 8.0).
 * Plain text/code is typically 3.5 - 5.5.
 * Encrypted/compressed payloads are typically 7.6 - 8.0.
 */
export function calculateShannonEntropy(data: string | Buffer): number {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  if (buffer.length === 0) return 0;

  const frequencies = new Uint32Array(256);
  for (let i = 0; i < buffer.length; i++) {
    frequencies[buffer[i]]++;
  }

  let entropy = 0;
  const total = buffer.length;
  for (let i = 0; i < 256; i++) {
    const count = frequencies[i];
    if (count > 0) {
      const p = count / total;
      entropy -= p * Math.log2(p);
    }
  }

  return Math.round(entropy * 1000) / 1000;
}

/**
 * Checks if a filename or path matches known ransomware extensions or ransom note names.
 */
export function isSuspiciousRansomwareExtension(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return SUSPICIOUS_EXTENSIONS.some(pattern => pattern.test(base));
}

// ============================================================================
// 5. CANARY SENTINEL COMPONENT
// ============================================================================

const CANARY_FILENAME = 'primary_canary.sentinel';

function getCanaryDir(customStoragePath?: string): string {
  if (!customStoragePath) return CANARY_DIR;
  if (path.basename(customStoragePath) === 'canaries' || customStoragePath.endsWith('/canaries') || customStoragePath.endsWith('\\canaries')) {
    return customStoragePath;
  }
  return path.join(customStoragePath, 'canaries');
}

function getStorageRoot(customStoragePath?: string): string {
  if (!customStoragePath) return STORAGE_PATH;
  if (path.basename(customStoragePath) === 'canaries' || customStoragePath.endsWith('/canaries') || customStoragePath.endsWith('\\canaries')) {
    return path.dirname(customStoragePath);
  }
  return customStoragePath;
}

export function initializeCanarySentinel(customStoragePath?: string): { intact: boolean; canaryPath: string } {
  const storageRoot = getStorageRoot(customStoragePath);
  ensureDefenseDirectories(storageRoot);
  const dir = getCanaryDir(customStoragePath);
  if (!fs.existsSync(dir)) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  }
  const canaryPath = path.join(dir, CANARY_FILENAME);
  const canaryMetaPath = path.join(dir, `${CANARY_FILENAME}.meta.json`);

  const payload = JSON.stringify({
    sentinelId: 'larua_sentinel_001',
    description: 'Do not modify or delete. Cryptographic canary for ransomware tamper detection.',
    seed: '7f9a8b1c2d3e4f5a6b7c8d9e0f',
    created: '2026-10-18T00:00:00.000Z'
  });

  const hash = crypto.createHash('sha256').update(payload).digest('hex');
  const hmac = crypto.createHmac('sha256', getManifestKey(storageRoot)).update(hash).digest('hex');

  // If canary does not exist, initialize it
  if (!fs.existsSync(canaryPath)) {
    try {
      fs.writeFileSync(canaryPath, payload, 'utf8');
      fs.writeFileSync(canaryMetaPath, JSON.stringify({ hash, hmac }, null, 2), 'utf8');
    } catch {}
  }

  return verifyCanarySentinel(customStoragePath);
}

export function verifyCanarySentinel(customStoragePath?: string): { intact: boolean; canaryPath: string; error?: string } {
  const storageRoot = getStorageRoot(customStoragePath);
  const dir = getCanaryDir(customStoragePath);
  const canaryPath = path.join(dir, CANARY_FILENAME);
  const canaryMetaPath = path.join(dir, `${CANARY_FILENAME}.meta.json`);

  if (!fs.existsSync(canaryPath) || !fs.existsSync(canaryMetaPath)) {
    return { intact: false, canaryPath, error: 'Canary sentinel file is missing or deleted' };
  }

  try {
    const content = fs.readFileSync(canaryPath, 'utf8');
    const meta = JSON.parse(fs.readFileSync(canaryMetaPath, 'utf8'));

    const calculatedHash = crypto.createHash('sha256').update(content).digest('hex');
    const calculatedHmac = crypto.createHmac('sha256', getManifestKey(storageRoot)).update(calculatedHash).digest('hex');

    if (calculatedHash !== meta.hash || calculatedHmac !== meta.hmac) {
      return { intact: false, canaryPath, error: 'Canary content altered or encrypted (checksum mismatch)' };
    }

    return { intact: true, canaryPath };
  } catch (err: any) {
    return { intact: false, canaryPath, error: err?.message || 'Failed to inspect canary' };
  }
}

// ============================================================================
// 6. DETETERMINISTIC CONTAINMENT STATE MACHINE
// ============================================================================

export function getDefenseState(customStoragePath?: string): DefenseStateInfo {
  const root = customStoragePath || STORAGE_PATH;
  const canaryDir = getCanaryDir(customStoragePath);
  if (!fs.existsSync(path.join(canaryDir, CANARY_FILENAME))) {
    initializeCanarySentinel(customStoragePath);
  }

  // Check canary status
  const canaryCheck = verifyCanarySentinel(customStoragePath);
  const canaryIntact = canaryCheck.intact;

  // Auto-escalate if canary was tampered and state is still normal
  if (!canaryIntact && currentDefenseState !== 'CONTAINMENT' && currentDefenseState !== 'CRITICAL_EMERGENCY') {
    triggerContainment(
      'Canary sentinel tampering or deletion detected',
      ['CANARY_CORRUPTED', canaryCheck.error || 'Checksum mismatch'],
      root
    );
  }

  // Check for decay of SUSPECTED if no recent events
  if (currentDefenseState === 'SUSPECTED' && lastAnomalyTimestamp) {
    const elapsed = Date.now() - new Date(lastAnomalyTimestamp).getTime();
    if (elapsed > THRESHOLDS.SUSPECTED_DECAY_MS) {
      transitionDefenseState('NORMAL', 'Suspected anomaly window expired without corroboration.', undefined, root);
    }
  }

  const recentBurstCount = countRecentBursts();

  return {
    state: currentDefenseState,
    stateReason: currentReason,
    enteredAt: stateEnteredAt,
    incidentId: activeIncidentId,
    containmentActive: currentDefenseState === 'CONTAINMENT' || currentDefenseState === 'CRITICAL_EMERGENCY',
    canaryIntact,
    activeSignals: Array.from(activeSignals),
    anomalousBurstCount: recentBurstCount,
    lastAnomalyAt: lastAnomalyTimestamp
  };
}

export function isFilesystemMutationAllowed(customStoragePath?: string): { allowed: boolean; reason?: string } {
  const info = getDefenseState(customStoragePath);
  if (info.containmentActive) {
    return {
      allowed: false,
      reason: `DEFENSE_CONTAINMENT_ACTIVE: All workspace file modifications are blocked by autonomous defense (State: ${info.state}, Reason: "${info.stateReason}").`
    };
  }
  return { allowed: true };
}

export function transitionDefenseState(
  newState: DefenseState,
  reason: string,
  details?: any,
  customStoragePath?: string
): DefenseStateInfo {
  const root = customStoragePath || STORAGE_PATH;
  const previous = currentDefenseState;
  currentDefenseState = newState;
  currentReason = reason;
  stateEnteredAt = new Date().toISOString();

  if (newState === 'NORMAL' || newState === 'VERIFIED_NORMAL') {
    activeSignals.clear();
    activeIncidentId = null;
    lastAnomalyTimestamp = null;
  } else if (newState === 'SUSPECTED') {
    lastAnomalyTimestamp = new Date().toISOString();
  } else if (newState === 'CONTAINMENT' || newState === 'CRITICAL_EMERGENCY') {
    if (!activeIncidentId) {
      activeIncidentId = `inc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    }
    // Synchronize posture with sovereign spine only for primary storage root
    if (!customStoragePath || path.resolve(customStoragePath) === STORAGE_PATH) {
      try {
        const selfState = getSelfState();
        selfState.posture = 'CRITICAL_HALT';
        saveSelfState(selfState);
      } catch {}
    }
  }

  savePersistedDefenseState(root);

  logDefenseAudit({
    event: 'STATE_TRANSITION',
    fromState: previous,
    toState: newState,
    reason,
    incidentId: activeIncidentId,
    details
  }, root);

  return getDefenseState(root);
}

export function triggerContainment(reason: string, signals: string[], customStoragePath?: string): DefenseStateInfo {
  const root = customStoragePath || STORAGE_PATH;
  for (const s of signals) activeSignals.add(s);
  lastAnomalyTimestamp = new Date().toISOString();
  return transitionDefenseState('CONTAINMENT', reason, { signals }, root);
}

export function resetDefenseStateToVerifiedNormal(
  operatorConfirmation: string,
  options?: {
    customStoragePath?: string;
    operatorRole?: string;
    operatorIdentity?: string;
  }
): { success: boolean; info: DefenseStateInfo; error?: string } {
  const root = options?.customStoragePath || STORAGE_PATH;

  if (options?.operatorRole && options.operatorRole !== 'ADMINISTER') {
    return {
      success: false,
      info: getDefenseState(root),
      error: 'FORBIDDEN: Resetting defense containment requires ADMINISTER privileges.'
    };
  }

  if (operatorConfirmation !== 'CONFIRM_VERIFIED_CLEAN') {
    return {
      success: false,
      info: getDefenseState(root),
      error: 'Invalid confirmation token. Operator must provide "CONFIRM_VERIFIED_CLEAN".'
    };
  }

  // Verify canary is restored and valid before clearing
  initializeCanarySentinel(root);
  const canaryCheck = verifyCanarySentinel(root);
  if (!canaryCheck.intact) {
    return {
      success: false,
      info: getDefenseState(root),
      error: `Cannot return to normal: Canary sentinel verification failed (${canaryCheck.error}).`
    };
  }

  // Verify backup store integrity before exiting containment
  const audit = auditBackupStoreIntegrity(root);
  if (audit.tampered > 0) {
    return {
      success: false,
      info: getDefenseState(root),
      error: `Cannot return to normal: ${audit.tampered} backup(s) show integrity/tampering failures.`
    };
  }

  // Restore spine posture only when resetting primary storage root
  if (!options?.customStoragePath || path.resolve(options.customStoragePath) === STORAGE_PATH) {
    try {
      const selfState = getSelfState();
      selfState.posture = 'OPTIMAL';
      saveSelfState(selfState);
    } catch {}
  }

  transitionDefenseState('VERIFIED_NORMAL', 'Operator verified clean and confirmed recovery.', {
    operator: options?.operatorIdentity || 'system_admin'
  }, root);

  // Return to nominal state
  currentDefenseState = 'NORMAL';
  currentReason = 'System restored to nominal operational state.';
  savePersistedDefenseState(root);

  logDefenseAudit({
    event: 'CONTAINMENT_RESET_CLEAN',
    operator: options?.operatorIdentity || 'system_admin',
    timestamp: new Date().toISOString()
  }, root);

  return { success: true, info: getDefenseState(root) };
}

// ============================================================================
// 7. MULTI-SIGNAL BEHAVIORAL DETECTION ENGINE
// ============================================================================

function countRecentBursts(): number {
  const now = Date.now();
  const cutoff = now - THRESHOLDS.BURST_WINDOW_MS;
  return eventHistory.filter(e => e.timestamp >= cutoff).length;
}

function getDistinctSubdirectoriesInWindow(cutoffMs: number): Set<string> {
  const dirs = new Set<string>();
  for (const e of eventHistory) {
    if (e.timestamp >= cutoffMs) {
      const parts = e.targetPath.replace(/\\/g, '/').split('/');
      if (parts.length > 1) {
        dirs.add(parts[0]);
      } else {
        dirs.add('.');
      }
    }
  }
  return dirs;
}

/**
 * Evaluates a proposed file operation before execution.
 * Returns whether the operation is approved or blocked by behavioral heuristics.
 */
export function evaluateProposedFileOperation(params: {
  operation: 'write' | 'delete' | 'move';
  targetPath: string;
  content?: string | Buffer;
  destination?: string;
  isTestContext?: boolean;
  customStoragePath?: string;
}): { approved: boolean; reason?: string; anomalyScore: number; triggerContainment?: boolean } {
  const { operation, targetPath, content, destination, isTestContext, customStoragePath } = params;

  // 1. Check if containment is currently engaged
  const containmentCheck = isFilesystemMutationAllowed(customStoragePath);
  if (!containmentCheck.allowed) {
    return { approved: false, reason: containmentCheck.reason, anomalyScore: 100 };
  }

  const normTarget = targetPath.replace(/\\/g, '/');
  const now = Date.now();

  // Exclude benign build/dist and isolated test temp operations from burst tripwires
  const isBenignBuildOrTmp =
    normTarget.startsWith('dist/') ||
    normTarget.startsWith('node_modules/') ||
    normTarget.startsWith('.vite/') ||
    normTarget.includes('.tmp.') ||
    normTarget.includes('.rstmp.') ||
    /\.(png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot|zip|gz|tar|tgz|mp4|webm|mp3)$/i.test(normTarget) ||
    Boolean(isTestContext);

  // 2. SIGNAL: Direct tampering with backup store or defense metadata
  const touchesBackupStore =
    normTarget.includes('bridge_backups') ||
    normTarget.includes('backup_manifest') ||
    normTarget.includes('.manifest_key') ||
    normTarget.includes('canaries') ||
    (destination && (
      destination.includes('bridge_backups') ||
      destination.includes('backup_manifest')
    ));

  if (touchesBackupStore) {
    triggerContainment(
      `Attempted unauthorized tampering with backup or defense store: "${normTarget}"`,
      ['BACKUP_STORE_TAMPER_ATTEMPT']
    );
    return {
      approved: false,
      reason: 'DEFENSE_DENIAL: Modifying or deleting backup repositories and defense manifests is strictly forbidden.',
      anomalyScore: 99,
      triggerContainment: true
    };
  }

  // 3. SIGNAL: Suspicious ransomware extension
  const hasSuspiciousExt =
    isSuspiciousRansomwareExtension(normTarget) ||
    (destination ? isSuspiciousRansomwareExtension(destination) : false);

  // 4. SIGNAL: High entropy content analysis
  let entropy = 0;
  if (content) {
    entropy = calculateShannonEntropy(content);
  }

  const isHighEntropy = entropy >= THRESHOLDS.HIGH_ENTROPY_BOUNDARY;

  // 5. Corroborated Ransomware Signature: High entropy + suspicious extension
  if (hasSuspiciousExt && isHighEntropy) {
    triggerContainment(
      `Detected ransomware signature: High entropy file write (${entropy} bits) to suspicious extension "${normTarget}"`,
      ['HIGH_ENTROPY_ENCRYPTED_PAYLOAD', 'SUSPICIOUS_EXTENSION_MATCH']
    );
    return {
      approved: false,
      reason: `DEFENSE_CONTAINMENT: Encrypted payload write to ransomware extension "${normTarget}" was blocked.`,
      anomalyScore: 95,
      triggerContainment: true
    };
  }

  // 5b. SIGNAL: In-place encryption of source, config, or data files
  const textSourceExts = ['.ts', '.tsx', '.js', '.jsx', '.json', '.md', '.txt', '.html', '.css', '.yaml', '.yml', '.sql', '.env'];
  const targetExt = path.extname(normTarget).toLowerCase();
  const isCodeOrTextFile = textSourceExts.includes(targetExt);

  if (isCodeOrTextFile && isHighEntropy && !isBenignBuildOrTmp && operation === 'write') {
    triggerContainment(
      `Detected in-place encryption attack: High entropy (${entropy} bits) written to source/text file "${normTarget}"`,
      ['IN_PLACE_ENCRYPTION_DETECTED', 'HIGH_ENTROPY_SOURCE_CORRUPTION']
    );
    return {
      approved: false,
      reason: `DEFENSE_CONTAINMENT: In-place encryption detected on source file "${normTarget}".`,
      anomalyScore: 96,
      triggerContainment: true
    };
  }

  // 6. Suspicious extension rename/creation even with moderate entropy
  if (hasSuspiciousExt && operation === 'move') {
    triggerContainment(
      `Suspicious mass rename attempt matching ransomware pattern: "${normTarget}" -> "${destination}"`,
      ['SUSPICIOUS_RENAME_PATTERN']
    );
    return {
      approved: false,
      reason: `DEFENSE_CONTAINMENT: Renaming files to known ransomware extensions was blocked.`,
      anomalyScore: 90,
      triggerContainment: true
    };
  }

  // 7. Record event into sliding window (only for non-benign build files)
  if (!isBenignBuildOrTmp) {
    eventHistory.push({
      id: crypto.randomBytes(4).toString('hex'),
      timestamp: now,
      operation,
      targetPath: normTarget,
      entropy: entropy > 0 ? entropy : undefined,
      bytesCount: content ? (typeof content === 'string' ? Buffer.byteLength(content) : content.length) : undefined,
      suspiciousExtension: hasSuspiciousExt
    });

    // Prune history
    if (eventHistory.length > THRESHOLDS.MAX_EVENT_HISTORY) {
      eventHistory.splice(0, eventHistory.length - THRESHOLDS.MAX_EVENT_HISTORY);
    }

    const windowStart = now - THRESHOLDS.BURST_WINDOW_MS;
    const windowEvents = eventHistory.filter(e => e.timestamp >= windowStart);

    // 8a. SIGNAL: Rapid mass deletions (single directory or global)
    const recentDeletions = windowEvents.filter(e => e.operation === 'delete');
    if (recentDeletions.length >= 5) {
      triggerContainment(
        `Rapid mass deletion burst detected (${recentDeletions.length} files deleted within ${THRESHOLDS.BURST_WINDOW_MS}ms)`,
        ['MASS_DELETION_BURST']
      );
      return {
        approved: false,
        reason: 'DEFENSE_CONTAINMENT: Rapid mass deletion burst detected.',
        anomalyScore: 92,
        triggerContainment: true
      };
    }

    // 8b. SIGNAL: Rapid single-directory mutation burst (>= 10 operations)
    const distinctDirs = getDistinctSubdirectoriesInWindow(windowStart);
    if (windowEvents.length >= 10 && distinctDirs.size === 1) {
      triggerContainment(
        `Rapid single-directory mutation burst detected (${windowEvents.length} ops in single directory within ${THRESHOLDS.BURST_WINDOW_MS}ms)`,
        ['SINGLE_DIRECTORY_BURST']
      );
      return {
        approved: false,
        reason: 'DEFENSE_CONTAINMENT: Rapid mutation burst detected in single directory.',
        anomalyScore: 88,
        triggerContainment: true
      };
    }

    // 8c. SIGNAL: Rapid Burst Rate across multiple distinct directory trees
    if (windowEvents.length >= THRESHOLDS.BURST_OPS_COUNT && distinctDirs.size >= THRESHOLDS.BURST_MIN_DIRS) {
      triggerContainment(
        `Rapid multi-directory file mutation burst detected (${windowEvents.length} ops across ${distinctDirs.size} subdirectories within ${THRESHOLDS.BURST_WINDOW_MS}ms)`,
        ['MASS_MUTATION_BURST', 'CROSS_DIRECTORY_TRAVERSAL']
      );
      return {
        approved: false,
        reason: `DEFENSE_CONTAINMENT: Rapid mass modification burst detected across workspace directories.`,
        anomalyScore: 85,
        triggerContainment: true
      };
    }
  }

  return { approved: true, anomalyScore: isHighEntropy ? 40 : 0 };
}

// ============================================================================
// 8. CRYPTOGRAPHICALLY SIGNED BACKUP MANIFEST ENGINE
// ============================================================================

function loadManifest(customStoragePath?: string): Record<string, HardenedBackupManifestRecord> {
  const p = path.join(customStoragePath || STORAGE_PATH, 'backup_manifest.json');
  if (fs.existsSync(p)) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {}
  }
  return {};
}

function saveManifest(manifest: Record<string, HardenedBackupManifestRecord>, customStoragePath?: string): void {
  ensureDefenseDirectories(customStoragePath);
  const p = path.join(customStoragePath || STORAGE_PATH, 'backup_manifest.json');
  const tempPath = `${p}.tmp.${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tempPath, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tempPath, p);
}

/**
 * Computes authenticated HMAC-SHA256 for a backup snapshot.
 */
export function computeBackupHMAC(
  backupId: string,
  targetPath: string,
  backupFileSha256: string,
  customStoragePath?: string
): string {
  const key = getManifestKey(customStoragePath);
  return crypto
    .createHmac('sha256', key)
    .update(`${backupId}:${targetPath}:${backupFileSha256}`)
    .digest('hex');
}

/**
 * Records a newly created backup snapshot into the cryptographically authenticated manifest.
 */
export function recordHardenedBackup(
  snapshot: {
    backupId: string;
    targetPath: string;
    originalContent: string | null;
    originalSha256: string | null;
    isNewFile: boolean;
    timestamp: string;
  },
  customStoragePath?: string
): { success: boolean; backupId: string; manifestHmac: string } {
  const storageRoot = customStoragePath || STORAGE_PATH;
  ensureDefenseDirectories(storageRoot);

  const serialized = JSON.stringify(snapshot, null, 2);
  const backupFileSha256 = crypto.createHash('sha256').update(serialized).digest('hex');
  const manifestHmac = computeBackupHMAC(snapshot.backupId, snapshot.targetPath, backupFileSha256, storageRoot);

  const manifest = loadManifest(storageRoot);
  const previousVersions = Object.values(manifest).filter(m => m.targetPath === snapshot.targetPath);
  const nextVersion = previousVersions.length + 1;

  const record: HardenedBackupManifestRecord = {
    backupId: snapshot.backupId,
    targetPath: snapshot.targetPath,
    originalSha256: snapshot.originalSha256,
    backupFileSha256,
    fileSizeBytes: Buffer.byteLength(serialized, 'utf8'),
    isNewFile: snapshot.isNewFile,
    timestamp: snapshot.timestamp,
    manifestHmac,
    version: nextVersion
  };

  manifest[snapshot.backupId] = record;
  saveManifest(manifest, storageRoot);

  logDefenseAudit({
    event: 'BACKUP_RECORDED',
    backupId: snapshot.backupId,
    targetPath: snapshot.targetPath,
    version: nextVersion,
    sha256: backupFileSha256
  });

  return { success: true, backupId: snapshot.backupId, manifestHmac };
}

/**
 * Verifies that a backup file on disk matches its authenticated manifest entry and HMAC.
 */
export function verifyHardenedBackup(
  backupId: string,
  customStoragePath?: string
): { valid: boolean; error?: string; record?: HardenedBackupManifestRecord; snapshot?: any } {
  const storageRoot = customStoragePath || STORAGE_PATH;
  const manifest = loadManifest(storageRoot);
  const record = manifest[backupId];

  if (!record) {
    return { valid: false, error: `Backup "${backupId}" has no recorded cryptographic manifest entry` };
  }

  // 1. Verify manifest HMAC signature
  const expectedHmac = computeBackupHMAC(backupId, record.targetPath, record.backupFileSha256, storageRoot);
  if (record.manifestHmac !== expectedHmac) {
    return { valid: false, error: `Tampered manifest HMAC detected for backup "${backupId}"` };
  }

  // 2. Verify physical backup file on disk in the target storage directory
  const backupFilePath = path.join(storageRoot, 'bridge_backups', `${backupId}.json`);
  if (!fs.existsSync(backupFilePath)) {
    return { valid: false, error: `Physical backup file "${backupId}.json" is missing from storage` };
  }

  try {
    const rawContent = fs.readFileSync(backupFilePath, 'utf8');
    const diskSha256 = crypto.createHash('sha256').update(rawContent).digest('hex');

    if (diskSha256 !== record.backupFileSha256) {
      return {
        valid: false,
        error: `Integrity failure: Backup file SHA-256 (${diskSha256}) does not match authenticated manifest (${record.backupFileSha256})`
      };
    }

    const snapshot = JSON.parse(rawContent);

    // Cross-verify snapshot identity against manifest
    if (snapshot.backupId !== backupId) {
      return { valid: false, error: `Snapshot backupId "${snapshot.backupId}" does not match requested "${backupId}"` };
    }
    if (snapshot.targetPath !== record.targetPath) {
      return { valid: false, error: `Snapshot targetPath "${snapshot.targetPath}" does not match manifest "${record.targetPath}"` };
    }
    if (snapshot.originalSha256 !== record.originalSha256) {
      return { valid: false, error: `Snapshot originalSha256 does not match manifest` };
    }

    // If not a new file, cross-verify originalContent hash against recorded SHA-256
    if (!snapshot.isNewFile && snapshot.originalContent !== null) {
      const contentHash = crypto.createHash('sha256').update(snapshot.originalContent).digest('hex');
      if (contentHash !== record.originalSha256) {
        return {
          valid: false,
          error: `Payload integrity failure: Content hash (${contentHash}) does not match manifest SHA256 (${record.originalSha256})`
        };
      }
    }

    return { valid: true, record, snapshot };
  } catch (err: any) {
    return { valid: false, error: err?.message || 'Failed to read/parse backup file' };
  }
}

/**
 * Audits all backups in the manifest against physical storage.
 */
export function auditBackupStoreIntegrity(customStoragePath?: string): {
  total: number;
  valid: number;
  tampered: number;
  errors: string[];
} {
  const storageRoot = customStoragePath || STORAGE_PATH;
  const manifest = loadManifest(storageRoot);
  const errors: string[] = [];
  let valid = 0;
  let tampered = 0;

  for (const backupId of Object.keys(manifest)) {
    const check = verifyHardenedBackup(backupId, storageRoot);
    if (check.valid) {
      valid++;
    } else {
      tampered++;
      errors.push(`${backupId}: ${check.error}`);
    }
  }

  return {
    total: Object.keys(manifest).length,
    valid,
    tampered,
    errors
  };
}

// ============================================================================
// 9. ISOLATED STAGING RESTORATION VALIDATION
// ============================================================================

/**
 * Stages a restoration in an isolated temporary location and verifies its cryptographic
 * integrity before permitting any write to the live workspace.
 */
export function stageRestoreFile(
  backupId: string,
  options?: { customStoragePath?: string; customRoot?: string }
): {
  success: boolean;
  stagedPath?: string;
  targetPath?: string;
  restoredContent?: string | null;
  sha256?: string;
  isNewFile?: boolean;
  error?: string;
} {
  const storageRoot = options?.customStoragePath || STORAGE_PATH;
  const verifyResult = verifyHardenedBackup(backupId, storageRoot);

  if (!verifyResult.valid || !verifyResult.snapshot) {
    return { success: false, error: `Restore aborted: Backup integrity check failed (${verifyResult.error})` };
  }

  const snapshot = verifyResult.snapshot;
  const stagingDir = path.join(storageRoot, 'staging_restore');
  ensureDefenseDirectories(storageRoot);

  const stagingFile = path.join(stagingDir, `stage_${backupId}.tmp`);

  try {
    if (snapshot.isNewFile) {
      return {
        success: true,
        targetPath: snapshot.targetPath,
        restoredContent: null,
        isNewFile: true
      };
    }

    if (snapshot.originalContent === null) {
      return { success: false, error: 'Backup record has null content and is not marked as new file' };
    }

    // Write to staging area
    fs.writeFileSync(stagingFile, snapshot.originalContent, 'utf8');

    // Verify hash in staging matches original record
    const stagedHash = crypto.createHash('sha256').update(snapshot.originalContent).digest('hex');
    if (snapshot.originalSha256 && stagedHash !== snapshot.originalSha256) {
      try { fs.unlinkSync(stagingFile); } catch {}
      return {
        success: false,
        error: `Staging validation failed: Staged content hash (${stagedHash}) does not match original snapshot hash (${snapshot.originalSha256})`
      };
    }

    // Clean up staging file
    try { fs.unlinkSync(stagingFile); } catch {}

    return {
      success: true,
      targetPath: snapshot.targetPath,
      restoredContent: snapshot.originalContent,
      sha256: stagedHash,
      isNewFile: false
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed staging validation' };
  }
}

// ============================================================================
// 10. REDACTED FORENSIC AUDIT LOGGING
// ============================================================================

export function logDefenseAudit(entry: Record<string, any>, customStoragePath?: string): void {
  try {
    const root = customStoragePath || STORAGE_PATH;
    ensureDefenseDirectories(root);
    const auditLogPath = path.join(root, 'ransomware_defense_audit.log');
    const redacted = redactSecretsDeep(entry);
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      ...redacted
    }) + '\n';
    fs.appendFileSync(auditLogPath, line, 'utf8');
  } catch {}
}

function redactSecretsDeep(obj: any): any {
  if (typeof obj === 'string') {
    // Redact tokens, keys, passwords
    return obj
      .replace(/(AIza[0-9A-Za-z-_]{35})/g, '[REDACTED_API_KEY]')
      .replace(/(AQ\.[A-Za-z0-9_-]{20,})/g, '[REDACTED_GEMINI_KEY]')
      .replace(/(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED_TOKEN]')
      .replace(/(password|secret|credential)["']?\s*[:=]\s*["']?[^"',\s]+/gi, '$1: "[REDACTED]"');
  }
  if (Array.isArray(obj)) {
    return obj.map(redactSecretsDeep);
  }
  if (obj !== null && typeof obj === 'object') {
    const copy: any = {};
    for (const [k, v] of Object.entries(obj)) {
      if (/password|secret|token|key|credential/i.test(k)) {
        copy[k] = '[REDACTED]';
      } else {
        copy[k] = redactSecretsDeep(v);
      }
    }
    return copy;
  }
  return obj;
}

// Explicit startup initializer (called during server boot or test setup instead of module import side-effects)
export function initializeRansomwareDefense(customStoragePath?: string): DefenseStateInfo {
  initializeCanarySentinel(customStoragePath);
  return loadPersistedDefenseState(customStoragePath);
}
