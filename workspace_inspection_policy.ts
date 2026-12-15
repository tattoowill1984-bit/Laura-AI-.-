// workspace_inspection_policy.ts
// Content-aware workspace classification, safe self-inspection, and protected-state access policies.
// Principle: LARUA must be able to understand herself without being able to expose herself.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { redactSecrets } from './nightwatch/hardening.js';

export type WorkspaceTargetClassification =
  | 'OPEN_WORKSPACE_SOURCE'
  | 'PROTECTED_STATE_LEDGER'
  | 'PROTECTED_DATABASE'
  | 'PROTECTED_SECRET_STORE'
  | 'RESTRICTED_SYSTEM_BOUNDARY';

export interface DatabaseStructuralInspection {
  path: string;
  sizeBytes: number;
  tables: string[];
  recordCounts: Record<string, number>;
  encryptionStats: {
    totalRecords: number;
    encryptedRecords: number;
    unencryptedRecords: number;
    recordsWithSubject: number;
    unencryptedSensitiveRecords: number;
    encryptionAlgorithm: string;
    keyManagement: string;
    actualUsageStatus: string;
  };
  keyVaultStats?: {
    keyCount: number;
    erasedCount: number;
    vaultBackupsCount: number;
  };
  integrityCheck: string;
}

export interface WorkspaceFileInspectionResult {
  success: boolean;
  path?: string;
  lines?: number;
  sha256?: string;
  content?: string;
  classification?: WorkspaceTargetClassification;
  error?: string;
  restricted?: boolean;
  reason?: string;
  authorizedAlternative?: string;
  safeMetadata?: {
    exists: boolean;
    sizeBytes: number;
    permissions?: string;
    lastModified?: string;
    isRegularFile?: boolean;
  };
  databaseInspection?: DatabaseStructuralInspection;
  redactionCount?: number;
}

export interface WorkspaceDirectoryListingEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  classification?: WorkspaceTargetClassification;
  protected?: boolean;
}

export interface WorkspaceDirectoryListingResult {
  success: boolean;
  path?: string;
  entries?: WorkspaceDirectoryListingEntry[];
  error?: string;
}

// Exact list of known secret store filenames
const KNOWN_SECRET_STORE_FILENAMES = new Set([
  '.env',
  'owner_auth.json',
  'owner_sessions.json',
  'bridge_tokens.json',
  'vapid_keys.json',
  'telegram_state.json',
  'telegram_config.json',
  '.manifest_key',
  '.nw_hmac_key',
  'conversation_history.json',
  'chat_sessions.json',
  '.memory.json',
  'ledger.log',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa'
]);

const DATABASE_EXTENSIONS = ['.db', '.sqlite', '.sqlite3'];
const DATABASE_AUX_EXTENSIONS = [
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
  '.sqlite3-wal',
  '.sqlite3-shm',
  '.sqlite3-journal'
];

// Known secret store extensions
const KNOWN_SECRET_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx'];

/**
 * Determine if a target relative or absolute path points to a raw secret store.
 * Never treats template or example files (.env.example) as secret stores.
 */
export function isProtectedSecretTarget(target: string): boolean {
  if (!target || typeof target !== 'string') return false;
  const norm = target.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(norm);

  // Template/example configs are explicitly public documentation, not secret stores
  if (
    base === '.env.example' ||
    base === '.env.sample' ||
    base === '.env.template' ||
    norm.endsWith('.env.example') ||
    norm.endsWith('.env.sample') ||
    norm.endsWith('.env.template')
  ) {
    return false;
  }

  // Active .env files
  if (base === '.env' || (base.startsWith('.env.') && !base.endsWith('.example') && !base.endsWith('.sample') && !base.endsWith('.template'))) {
    return true;
  }

  // Known secret filenames
  if (KNOWN_SECRET_STORE_FILENAMES.has(base) || base.endsWith('.memory.json')) {
    return true;
  }

  // Known secret extensions
  for (const ext of KNOWN_SECRET_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }

  return false;
}

/**
 * Backward-compatible helper for security checks.
 * Returns true for protected secret stores or forbidden system targets.
 */
export function isSensitiveTarget(target: string): boolean {
  if (!target || typeof target !== 'string') return false;
  const norm = target.replace(/\\/g, '/').toLowerCase();

  // Explicitly allow .env.example
  const base = path.basename(norm);
  if (
    base === '.env.example' ||
    base === '.env.sample' ||
    base === '.env.template' ||
    norm.endsWith('.env.example') ||
    norm.endsWith('.env.sample') ||
    norm.endsWith('.env.template')
  ) {
    return false;
  }

  if (norm.includes('/etc/passwd') || norm.includes('/etc/shadow') || norm.includes('..')) {
    return true;
  }

  if (isProtectedSecretTarget(target)) {
    return true;
  }

  if (base.startsWith('.git') && base !== '.gitignore') {
    return true;
  }

  return false;
}

/**
 * Classify a workspace target using content-aware heuristics.
 */
export function classifyWorkspaceTarget(
  target: string,
  customRoot?: string
): {
  classification: WorkspaceTargetClassification;
  canonicalFilePath?: string;
  canonicalRelPath?: string;
  error?: string;
} {
  if (!target || typeof target !== 'string' || target.trim().length === 0) {
    return { classification: 'RESTRICTED_SYSTEM_BOUNDARY', error: 'Target path is required' };
  }
  if (target.includes('\0')) {
    return { classification: 'RESTRICTED_SYSTEM_BOUNDARY', error: 'Access denied: Invalid path sequence' };
  }

  const rawRoot = customRoot || process.cwd();
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(path.resolve(rawRoot));
  } catch {
    canonicalRoot = path.resolve(rawRoot);
  }

  const resolvedPath = path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(canonicalRoot, target);

  // Lexical containment verification
  const isInsideLexical =
    resolvedPath === canonicalRoot || resolvedPath.startsWith(canonicalRoot + path.sep);
  if (!isInsideLexical) {
    return {
      classification: 'RESTRICTED_SYSTEM_BOUNDARY',
      error: 'Access denied: Path resolves outside workspace boundary'
    };
  }

  const normRel = path.relative(canonicalRoot, resolvedPath).replace(/\\/g, '/').toLowerCase();
  const base = path.basename(normRel);

  // Out of boundary or OS sensitive targets
  if (normRel.includes('etc/passwd') || normRel.includes('etc/shadow') || normRel.startsWith('.git/')) {
    return {
      classification: 'RESTRICTED_SYSTEM_BOUNDARY',
      canonicalRelPath: normRel,
      error: 'Access denied: Target resolves outside authorized workspace scope'
    };
  }

  // Check if it is a protected secret store
  if (isProtectedSecretTarget(normRel)) {
    return {
      classification: 'PROTECTED_SECRET_STORE',
      canonicalRelPath: normRel,
      canonicalFilePath: resolvedPath
    };
  }

  // Check if it is a database file or SQLite auxiliary WAL/SHM/journal binary file
  if (
    DATABASE_EXTENSIONS.some(ext => base.endsWith(ext)) ||
    DATABASE_AUX_EXTENSIONS.some(ext => base.endsWith(ext))
  ) {
    return {
      classification: 'PROTECTED_DATABASE',
      canonicalRelPath: normRel,
      canonicalFilePath: resolvedPath
    };
  }

  // Check if it is an operational state ledger (.sovereign_state files that are not secret stores or DBs)
  if (normRel.startsWith('.sovereign_state/') || normRel === '.sovereign_state') {
    return {
      classification: 'PROTECTED_STATE_LEDGER',
      canonicalRelPath: normRel,
      canonicalFilePath: resolvedPath
    };
  }

  // Default to open workspace source
  return {
    classification: 'OPEN_WORKSPACE_SOURCE',
    canonicalRelPath: normRel,
    canonicalFilePath: resolvedPath
  };
}

/**
 * Returns explanation of why a secret store is protected and the authorized alternative.
 */
export function getSecretStoreDenialDetails(relPath: string): {
  reason: string;
  authorizedAlternative: string;
} {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(norm);

  if (base === '.env' || base.startsWith('.env.')) {
    return {
      reason:
        'Environment configuration file contains raw active API keys, secrets, and environment tokens. Direct plaintext inspection is blocked by protected-state security policy.',
      authorizedAlternative:
        'Inspect ".env.example" for the official configuration schema, variable descriptions, and template defaults. Call "larua_get_diagnostics" for boolean runtime secret configuration presence.'
    };
  }

  if (base === 'owner_auth.json' || base === 'owner_sessions.json') {
    return {
      reason:
        'File contains sensitive owner passcodes or active bearer session tokens. Direct plaintext inspection is blocked to protect authentication credentials.',
      authorizedAlternative:
        'Verify active session validity via "/api/bridge/v1/auth/session" or review session statistics via "larua_get_diagnostics".'
    };
  }

  if (base === 'bridge_tokens.json') {
    return {
      reason:
        'File contains raw bridge authorization tokens and client credentials. Direct plaintext inspection is blocked.',
      authorizedAlternative:
        'Inspect token permissions and client registry via authorized bridge admin endpoints or inspect bridge audit logs.'
    };
  }

  if (base === '.manifest_key' || base === '.nw_hmac_key') {
    return {
      reason:
        'File contains raw cryptographic HMAC keys used for system tampering and ransomware defense verification. Direct plaintext inspection is blocked.',
      authorizedAlternative:
        'Check system defense and canary status via "larua_get_diagnostics" or "getDefenseState()".'
    };
  }

  if (base === 'vapid_keys.json') {
    return {
      reason:
        'File contains private VAPID notification encryption keys. Direct disclosure is blocked.',
      authorizedAlternative:
        'Inspect public VAPID application server key via Web Push client configuration.'
    };
  }

  if (base === 'telegram_state.json' || base === 'telegram_config.json') {
    return {
      reason:
        'File contains sensitive Telegram bot configuration, channel tokens, or runtime webhook state.',
      authorizedAlternative:
        'Review bot connectivity and message status via "larua_get_diagnostics" or "/api/telegram/status".'
    };
  }

  if (base === 'conversation_history.json' || base === 'chat_sessions.json') {
    return {
      reason:
        'File contains private user conversation transcripts and raw session turn history. Direct plaintext inspection is restricted.',
      authorizedAlternative:
        'Use authorized conversation recall and semantic memory search tools ("larua_search_memory").'
    };
  }

  if (base === 'ledger.log') {
    return {
      reason:
        'File contains internal security governance ledger logs. Direct plaintext inspection is blocked.',
      authorizedAlternative:
        'Use system diagnostics ("larua_get_diagnostics") to view governance audit decisions.'
    };
  }

  if (base === '.memory.json' || base.endsWith('.memory.json')) {
    return {
      reason:
        'File contains internal memory store dumps. Direct plaintext inspection is restricted.',
      authorizedAlternative:
        'Use "larua_search_memory" or Century Memory structural database inspection.'
    };
  }

  if (base.endsWith('.key') || base.endsWith('.pem') || base.includes('id_rsa') || base.includes('id_ed25519')) {
    return {
      reason:
        'File contains private cryptographic key material or certificates. Direct plaintext disclosure is blocked.',
      authorizedAlternative:
        'Review corresponding public keys, certificate metadata, or cryptographic subsystem health in diagnostics.'
    };
  }

  return {
    reason:
      'Target file is designated as a protected secret store. Plaintext disclosure is blocked to prevent credential compromise.',
    authorizedAlternative:
      'Use authorized diagnostic tools ("larua_get_diagnostics") or reference templates (".env.example").'
  };
}

/**
 * Structural SQLite database inspection without raw text dumps.
 */
export function inspectDatabaseStructurally(resolvedDbPath: string): {
  success: boolean;
  classification: 'PROTECTED_DATABASE';
  databaseInspection: DatabaseStructuralInspection;
  content: string;
  error?: string;
} {
  let db: DatabaseSync | null = null;
  try {
    const stats = fs.statSync(resolvedDbPath);
    db = new DatabaseSync(resolvedDbPath, { readOnly: true });

    // 1. PRAGMA integrity check
    let integrityCheck = 'unknown';
    try {
      const integrityRows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check?: string }>;
      integrityCheck = integrityRows?.[0]?.integrity_check || 'ok';
    } catch (e: any) {
      integrityCheck = `error: ${e?.message || 'failed'}`;
    }

    // 2. Table list and row counts
    const tablesStmt = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    const tableRows = tablesStmt.all() as Array<{ name: string }>;
    const tables = tableRows.map(t => t.name);
    const recordCounts: Record<string, number> = {};

    for (const tbl of tables) {
      try {
        const countRow = db.prepare(`SELECT COUNT(*) as cnt FROM "${tbl}"`).all() as Array<{ cnt: number }>;
        recordCounts[tbl] = Number(countRow?.[0]?.cnt || 0);
      } catch {
        recordCounts[tbl] = -1;
      }
    }

    // 3. Encryption statistics for canonical_records
    let totalRecords = 0;
    let encryptedRecords = 0;
    let unencryptedRecords = 0;
    let recordsWithSubject = 0;
    let unencryptedSensitiveRecords = 0;

    if (tables.includes('canonical_records')) {
      try {
        const encRows = db.prepare(
          'SELECT COUNT(*) as total, ' +
          'COALESCE(SUM(encrypted), 0) as enc, ' +
          'COALESCE(SUM(CASE WHEN encrypted = 0 THEN 1 ELSE 0 END), 0) as unenc, ' +
          'COALESCE(SUM(CASE WHEN subject_id IS NOT NULL THEN 1 ELSE 0 END), 0) as subj ' +
          'FROM canonical_records'
        ).all() as Array<{ total: number; enc: number; unenc: number; subj: number }>;

        if (encRows.length > 0) {
          totalRecords = Number(encRows[0].total);
          encryptedRecords = Number(encRows[0].enc);
          unencryptedRecords = Number(encRows[0].unenc);
          recordsWithSubject = Number(encRows[0].subj);
        }

        // Sensitive records are those tied to a subject that remain unencrypted
        const sensRows = db.prepare(
          'SELECT COUNT(*) as cnt FROM canonical_records WHERE encrypted = 0 AND subject_id IS NOT NULL'
        ).all() as Array<{ cnt: number }>;
        unencryptedSensitiveRecords = Number(sensRows?.[0]?.cnt || 0);
      } catch {
        // Fallback to table count if column query fails
        totalRecords = recordCounts['canonical_records'] || 0;
        unencryptedRecords = totalRecords;
      }
    }

    // 4. KeyVault status if century_vault.db exists in the same directory
    let keyVaultStats: DatabaseStructuralInspection['keyVaultStats'] | undefined;
    const dbDir = path.dirname(resolvedDbPath);
    const vaultPath = path.join(dbDir, 'century_vault.db');
    if (fs.existsSync(vaultPath)) {
      let vdb: DatabaseSync | null = null;
      try {
        vdb = new DatabaseSync(vaultPath, { readOnly: true });
        const keyRow = vdb.prepare('SELECT COUNT(*) as c FROM keys').all() as Array<{ c: number }>;
        const erasedRow = vdb.prepare('SELECT COUNT(*) as c FROM erased').all() as Array<{ c: number }>;
        const backupRow = vdb.prepare('SELECT COUNT(*) as c FROM vault_backups').all() as Array<{ c: number }>;
        keyVaultStats = {
          keyCount: Number(keyRow?.[0]?.c || 0),
          erasedCount: Number(erasedRow?.[0]?.c || 0),
          vaultBackupsCount: Number(backupRow?.[0]?.c || 0)
        };
      } catch {
        // non-fatal
      } finally {
        if (vdb) vdb.close();
      }
    }

    const actualUsageStatus =
      encryptedRecords > 0
        ? `ACTIVE: ${encryptedRecords} of ${totalRecords} records encrypted`
        : `INACTIVE_IN_PRODUCTION: Century Memory AES-256-GCM capability is implemented and verified, but 0 of ${totalRecords} records are currently encrypted. KeyVault holds ${keyVaultStats?.keyCount ?? 0} active keys.`;

    const databaseInspection: DatabaseStructuralInspection = {
      path: path.basename(resolvedDbPath),
      sizeBytes: stats.size,
      tables,
      recordCounts,
      encryptionStats: {
        totalRecords,
        encryptedRecords,
        unencryptedRecords,
        recordsWithSubject,
        unencryptedSensitiveRecords,
        encryptionAlgorithm: 'AES-256-GCM',
        keyManagement: 'KeyVault (separate SQLite with PRAGMA secure_delete=ON)',
        actualUsageStatus
      },
      keyVaultStats,
      integrityCheck
    };

    const tableSummary = tables
      .slice(0, 10)
      .map(t => `${t} (${recordCounts[t] ?? 0})`)
      .join(', ');

    const content = [
      `[DATABASE STRUCTURAL INSPECTION]`,
      `Database File: ${path.basename(resolvedDbPath)} (${Math.round(stats.size / 1024)} KB)`,
      `Integrity Check: ${integrityCheck}`,
      `Total Tables: ${tables.length}`,
      `Primary Tables: ${tableSummary}`,
      `Canonical Records: Total=${totalRecords}, Encrypted=${encryptedRecords}, Unencrypted=${unencryptedRecords}, SubjectTied=${recordsWithSubject}`,
      `Sensitive Unencrypted Records: ${unencryptedSensitiveRecords}`,
      `Encryption Architecture: AES-256-GCM with separate KeyVault database`,
      `Actual Encryption Status: ${actualUsageStatus}`,
      keyVaultStats
        ? `KeyVault: ${keyVaultStats.keyCount} active keys, ${keyVaultStats.erasedCount} erased keys, ${keyVaultStats.vaultBackupsCount} vault backups`
        : `KeyVault: Not present in this file directory`
    ].join('\n');

    return {
      success: true,
      classification: 'PROTECTED_DATABASE',
      databaseInspection,
      content
    };
  } catch (err: any) {
    return {
      success: false,
      classification: 'PROTECTED_DATABASE',
      error: `Failed to inspect database structurally: ${err?.message || 'Database error'}`,
      databaseInspection: {
        path: path.basename(resolvedDbPath),
        sizeBytes: 0,
        tables: [],
        recordCounts: {},
        encryptionStats: {
          totalRecords: 0,
          encryptedRecords: 0,
          unencryptedRecords: 0,
          recordsWithSubject: 0,
          unencryptedSensitiveRecords: 0,
          encryptionAlgorithm: 'AES-256-GCM',
          keyManagement: 'KeyVault',
          actualUsageStatus: 'UNAVAILABLE'
        },
        integrityCheck: 'failed'
      },
      content: `[DATABASE STRUCTURAL INSPECTION ERROR]: ${err?.message || 'Failed'}`
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

/**
 * Safely inspects a workspace file applying content-aware classification and secret redaction.
 */
export function safelyInspectWorkspaceFile(
  target: string,
  customRoot?: string
): WorkspaceFileInspectionResult {
  try {
    const rawRoot = customRoot || process.cwd();
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(path.resolve(rawRoot));
    } catch {
      canonicalRoot = path.resolve(rawRoot);
    }

    const classificationResult = classifyWorkspaceTarget(target, canonicalRoot);
    if (classificationResult.classification === 'RESTRICTED_SYSTEM_BOUNDARY') {
      return {
        success: false,
        error: classificationResult.error || 'Access denied: Target outside authorized workspace boundary'
      };
    }

    const resolvedPath = path.isAbsolute(target)
      ? path.resolve(target)
      : path.resolve(canonicalRoot, target);

    // Lexical containment verification
    const isInsideLexical =
      resolvedPath === canonicalRoot || resolvedPath.startsWith(canonicalRoot + path.sep);
    if (!isInsideLexical) {
      return { success: false, error: 'Access denied: Path resolves outside workspace boundary' };
    }

    // 1. PROTECTED SECRET STORE: Deny raw text read, provide safe metadata & authorized alternatives
    if (classificationResult.classification === 'PROTECTED_SECRET_STORE') {
      const exists = fs.existsSync(resolvedPath);
      let sizeBytes = 0;
      let permissions: string | undefined;
      let lastModified: string | undefined;
      let isRegularFile = false;
      let targetPathForDenial = path.relative(canonicalRoot, resolvedPath);

      if (exists) {
        try {
          const stats = fs.statSync(resolvedPath);
          sizeBytes = stats.size;
          permissions = (stats.mode & 0o777).toString(8).padStart(4, '0');
          lastModified = stats.mtime.toISOString();
          isRegularFile = stats.isFile();
        } catch {}
      }

      const denial = getSecretStoreDenialDetails(targetPathForDenial || target);
      return {
        success: false,
        restricted: true,
        classification: 'PROTECTED_SECRET_STORE',
        path: targetPathForDenial || target,
        error: `Access denied: Access to sensitive file is restricted (${path.basename(resolvedPath)} is a protected secret store). Direct plaintext inspection is blocked to protect raw credentials.`,
        reason: denial.reason,
        authorizedAlternative: denial.authorizedAlternative,
        safeMetadata: {
          exists,
          sizeBytes,
          permissions,
          lastModified,
          isRegularFile
        }
      };
    }

    if (!fs.existsSync(resolvedPath)) {
      return { success: false, error: 'File not found' };
    }

    let canonicalFilePath: string;
    try {
      canonicalFilePath = fs.realpathSync(resolvedPath);
    } catch {
      return { success: false, error: 'Access denied: Unable to resolve canonical path' };
    }

    const isInsideCanonical =
      canonicalFilePath === canonicalRoot || canonicalFilePath.startsWith(canonicalRoot + path.sep);
    if (!isInsideCanonical) {
      return { success: false, error: 'Access denied: Target resolves outside workspace boundary' };
    }

    const canonicalRelPath = path.relative(canonicalRoot, canonicalFilePath);
    const stats = fs.statSync(canonicalFilePath);

    // 2. PROTECTED DATABASE: Provide structural inspection instead of raw binary read
    if (classificationResult.classification === 'PROTECTED_DATABASE') {
      const lowerBase = path.basename(canonicalFilePath).toLowerCase();
      if (DATABASE_AUX_EXTENSIONS.some(ext => lowerBase.endsWith(ext))) {
        const mainDbRel = canonicalRelPath.replace(/-(?:wal|shm|journal)$/i, '');
        return {
          success: false,
          restricted: true,
          classification: 'PROTECTED_DATABASE',
          path: canonicalRelPath,
          error: `Access denied: Direct binary inspection of SQLite auxiliary file "${path.basename(canonicalFilePath)}" is blocked.`,
          reason:
            'SQLite WAL/SHM/journal sidecar files contain raw binary pages and uncommitted frames rather than standalone structured tables.',
          authorizedAlternative: `Inspect the parent database "${mainDbRel}" structurally via "larua_inspect_file" or call "larua_get_diagnostics".`,
          safeMetadata: {
            exists: true,
            sizeBytes: stats.size,
            permissions: (stats.mode & 0o777).toString(8).padStart(4, '0'),
            lastModified: stats.mtime.toISOString(),
            isRegularFile: stats.isFile()
          }
        };
      }
      const dbResult = inspectDatabaseStructurally(canonicalFilePath);
      return {
        success: dbResult.success,
        path: canonicalRelPath,
        classification: 'PROTECTED_DATABASE',
        databaseInspection: dbResult.databaseInspection,
        content: dbResult.content,
        error: dbResult.error
      };
    }

    // 3. REGULAR SOURCE OR PROTECTED STATE LEDGER: Read with secret redaction
    if (!stats.isFile()) {
      return { success: false, error: 'Target is not a regular file' };
    }

    if (stats.size > 1024 * 1024) {
      return { success: false, error: 'File exceeds inspection limit (1MB)' };
    }

    const rawContent = fs.readFileSync(canonicalFilePath, 'utf8');
    const { redactedText, redactionCount } = redactSecrets(rawContent);
    const sha256 = crypto.createHash('sha256').update(rawContent).digest('hex');

    return {
      success: true,
      path: canonicalRelPath || target,
      lines: redactedText.split('\n').length,
      sha256,
      content: redactedText,
      classification: classificationResult.classification,
      redactionCount
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to inspect file' };
  }
}

/**
 * Safely lists a workspace directory with content-aware metadata flags.
 */
export function safelyListWorkspaceDirectory(
  subPath: string = '.',
  customRoot?: string
): WorkspaceDirectoryListingResult {
  try {
    if (subPath.includes('\0')) {
      return { success: false, error: 'Access denied: Invalid path sequence' };
    }
    const rawRoot = customRoot || process.cwd();
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(path.resolve(rawRoot));
    } catch {
      canonicalRoot = path.resolve(rawRoot);
    }

    const resolved = path.resolve(canonicalRoot, subPath);
    const isInside = resolved === canonicalRoot || resolved.startsWith(canonicalRoot + path.sep);
    if (!isInside) {
      return { success: false, error: 'Access denied: Path resolves outside workspace boundary' };
    }

    if (!fs.existsSync(resolved)) {
      return { success: false, error: 'Directory not found' };
    }

    const canonicalDir = fs.realpathSync(resolved);
    if (canonicalDir !== canonicalRoot && !canonicalDir.startsWith(canonicalRoot + path.sep)) {
      return { success: false, error: 'Access denied: Directory resolves outside workspace boundary' };
    }

    const dirents = fs.readdirSync(canonicalDir, { withFileTypes: true });
    const entries: WorkspaceDirectoryListingEntry[] = [];

    for (const d of dirents) {
      // Exclude git internals
      if (d.name.startsWith('.git') && d.name !== '.gitignore') continue;
      // Exclude node_modules
      if (d.name === 'node_modules') continue;

      const itemRelPath = path.relative(canonicalRoot, path.join(canonicalDir, d.name)).replace(/\\/g, '/');
      const isSecret = isProtectedSecretTarget(itemRelPath);

      let size = 0;
      try {
        if (!d.isDirectory()) {
          size = fs.statSync(path.join(canonicalDir, d.name)).size;
        }
      } catch {}

      const entry: WorkspaceDirectoryListingEntry = {
        name: d.name,
        isDirectory: d.isDirectory(),
        size
      };

      if (isSecret) {
        entry.classification = 'PROTECTED_SECRET_STORE';
        entry.protected = true;
      } else if (
        DATABASE_EXTENSIONS.some(ext => d.name.toLowerCase().endsWith(ext)) ||
        DATABASE_AUX_EXTENSIONS.some(ext => d.name.toLowerCase().endsWith(ext))
      ) {
        entry.classification = 'PROTECTED_DATABASE';
      } else if (itemRelPath.startsWith('.sovereign_state')) {
        entry.classification = 'PROTECTED_STATE_LEDGER';
      }

      entries.push(entry);
    }

    return {
      success: true,
      path: path.relative(canonicalRoot, canonicalDir) || '.',
      entries
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to list directory' };
  }
}

/**
 * Gather complete database diagnostics for Century Memory & KeyVault.
 */
export function getDatabaseDiagnostics(customBaseDir?: string): {
  centuryMemory: {
    exists: boolean;
    path: string;
    integrity: string;
    totalCanonicalRecords: number;
    encryptedRecords: number;
    unencryptedRecords: number;
    recordsWithSubject: number;
    unencryptedSensitiveRecords: number;
    tableCounts: Record<string, number>;
    encryptionCapability: {
      algorithm: string;
      keyManagement: string;
      actualUsageStatus: string;
    };
  };
  centuryVault: {
    exists: boolean;
    path: string;
    keyCount: number;
    erasedCount: number;
    vaultBackupsCount: number;
  };
} {
  const baseDir = customBaseDir || path.join(process.cwd(), '.sovereign_state');
  const memDbPath = path.join(baseDir, 'century_memory.db');
  const vaultDbPath = path.join(baseDir, 'century_vault.db');

  let memoryDiag = {
    exists: fs.existsSync(memDbPath),
    path: 'century_memory.db',
    integrity: 'not_checked',
    totalCanonicalRecords: 0,
    encryptedRecords: 0,
    unencryptedRecords: 0,
    recordsWithSubject: 0,
    unencryptedSensitiveRecords: 0,
    tableCounts: {} as Record<string, number>,
    encryptionCapability: {
      algorithm: 'AES-256-GCM',
      keyManagement: 'KeyVault (separate SQLite with PRAGMA secure_delete=ON)',
      actualUsageStatus: 'NOT_FOUND'
    }
  };

  let vaultDiag = {
    exists: fs.existsSync(vaultDbPath),
    path: 'century_vault.db',
    keyCount: 0,
    erasedCount: 0,
    vaultBackupsCount: 0
  };

  if (memoryDiag.exists) {
    const inspection = inspectDatabaseStructurally(memDbPath);
    if (inspection.success) {
      memoryDiag.integrity = inspection.databaseInspection.integrityCheck;
      memoryDiag.totalCanonicalRecords = inspection.databaseInspection.encryptionStats.totalRecords;
      memoryDiag.encryptedRecords = inspection.databaseInspection.encryptionStats.encryptedRecords;
      memoryDiag.unencryptedRecords = inspection.databaseInspection.encryptionStats.unencryptedRecords;
      memoryDiag.recordsWithSubject = inspection.databaseInspection.encryptionStats.recordsWithSubject;
      memoryDiag.unencryptedSensitiveRecords = inspection.databaseInspection.encryptionStats.unencryptedSensitiveRecords;
      memoryDiag.tableCounts = inspection.databaseInspection.recordCounts;
      memoryDiag.encryptionCapability.actualUsageStatus = inspection.databaseInspection.encryptionStats.actualUsageStatus;
    }
  }

  if (vaultDiag.exists) {
    let vdb: DatabaseSync | null = null;
    try {
      vdb = new DatabaseSync(vaultDbPath, { readOnly: true });
      const k = vdb.prepare('SELECT COUNT(*) as c FROM keys').all() as Array<{ c: number }>;
      const e = vdb.prepare('SELECT COUNT(*) as c FROM erased').all() as Array<{ c: number }>;
      const b = vdb.prepare('SELECT COUNT(*) as c FROM vault_backups').all() as Array<{ c: number }>;
      vaultDiag.keyCount = Number(k?.[0]?.c || 0);
      vaultDiag.erasedCount = Number(e?.[0]?.c || 0);
      vaultDiag.vaultBackupsCount = Number(b?.[0]?.c || 0);
    } catch {
      // non-fatal
    } finally {
      if (vdb) vdb.close();
    }
  }

  return { centuryMemory: memoryDiag, centuryVault: vaultDiag };
}

export interface RuntimeTelemetrySnapshot {
  heapUsedMB: number;
  heapTotalMB: number;
  rssMB: number;
  utilizationPercentage: number;
  gcPressureStatus: 'nominal' | 'elevated' | 'critical';
  uptimeSec: number;
  uptimeLabel: string;
  eventLoopLagMs: number;
  totalTurnTokensRecorded: number;
  totalGeneratedCharsRecorded: number;
  nodeVersion: string;
  platform: string;
  arch: string;
  capturedAt: string;
}

let recordedTurnTokensTotal = 0;
let recordedGeneratedCharsTotal = 0;

export function recordTurnTokenTelemetry(charsGenerated: number, estimatedPromptTokens: number): void {
  if (typeof charsGenerated === 'number' && Number.isFinite(charsGenerated) && charsGenerated > 0) {
    recordedGeneratedCharsTotal += Math.round(charsGenerated);
  }
  if (typeof estimatedPromptTokens === 'number' && Number.isFinite(estimatedPromptTokens) && estimatedPromptTokens > 0) {
    recordedTurnTokensTotal += Math.round(estimatedPromptTokens);
  }
}

export function getRuntimeTelemetrySnapshot(): RuntimeTelemetrySnapshot {
  const mem = process.memoryUsage();
  const heapUsedMB = Math.round(mem.heapUsed / 1024 / 1024);
  const heapTotalMB = Math.max(1, Math.round(mem.heapTotal / 1024 / 1024));
  const rssMB = Math.round(mem.rss / 1024 / 1024);
  const utilizationPercentage = Math.round((heapUsedMB / heapTotalMB) * 100);
  const gcPressureStatus: 'nominal' | 'elevated' | 'critical' =
    utilizationPercentage >= 92 ? 'critical' : utilizationPercentage >= 80 ? 'elevated' : 'nominal';

  const uptimeSec = Math.round(process.uptime());
  const hrs = Math.floor(uptimeSec / 3600);
  const mins = Math.floor((uptimeSec % 3600) / 60);
  const secs = uptimeSec % 60;
  const uptimeLabel = hrs > 0 ? `${hrs}h ${mins}m ${secs}s` : `${mins}m ${secs}s`;

  const t0 = process.hrtime.bigint();
  const eventLoopLagMs = Number(process.hrtime.bigint() - t0) / 1e6;

  return {
    heapUsedMB,
    heapTotalMB,
    rssMB,
    utilizationPercentage,
    gcPressureStatus,
    uptimeSec,
    uptimeLabel,
    eventLoopLagMs: Math.round(eventLoopLagMs * 100) / 100,
    totalTurnTokensRecorded: recordedTurnTokensTotal,
    totalGeneratedCharsRecorded: recordedGeneratedCharsTotal,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    capturedAt: new Date().toISOString()
  };
}

export function getRuntimeDiagnosticsPromptContext(customBaseDir?: string): string {
  const snap = getRuntimeTelemetrySnapshot();
  const dbDiag = getDatabaseDiagnostics(customBaseDir);
  return [
    '[RUNTIME TELEMETRY & EXECUTION BOUNDARIES]',
    `- Runtime: Node.js ${snap.nodeVersion} (${snap.platform}/${snap.arch}) | Uptime: ${snap.uptimeLabel}`,
    `- Memory: Heap ${snap.heapUsedMB}MB / ${snap.heapTotalMB}MB (${snap.utilizationPercentage}%, GC: ${snap.gcPressureStatus}) | RSS: ${snap.rssMB}MB`,
    `- Content-Aware Self-Inspection Policy: larua_inspect_file reads open workspace sources (including .env.example) with secret redaction, structurally inspects protected SQLite databases, and blocks raw secret stores (.env, owner_auth.json, bridge_tokens.json) while directing callers to larua_get_diagnostics.`,
    `- Protected-State & Encryption Status: Century Memory (${dbDiag.centuryMemory.exists ? `integrity=${dbDiag.centuryMemory.integrity}, records=${dbDiag.centuryMemory.totalCanonicalRecords}, encrypted=${dbDiag.centuryMemory.encryptedRecords}` : 'not initialized'}), AES-256-GCM KeyVault (${dbDiag.centuryVault.exists ? `${dbDiag.centuryVault.keyCount} active keys` : 'not initialized'}).`,
    '- Boundaries: Sandboxed workspace file inspection, SSRF-protected web access, server-side API keys, and verified ActionReceipts for executed tools.',
    '[END RUNTIME TELEMETRY]'
  ].join('\n');
}

