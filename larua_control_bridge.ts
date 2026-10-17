import { Router, Request, Response, NextFunction } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { getSelfState } from './sovereign_spine.js';
import {
  recordUnifiedMemory,
  searchMemories,
  verifyMemoryItem,
  deleteOrArchiveMemory
} from './larua_memory_engine.js';
import { MemoryType } from './src/types.js';

// ==========================================
// 1. PERMISSION LEVELS & HIERARCHY
// ==========================================
export type BridgePermissionLevel = 'INSPECT' | 'OPERATE' | 'ADMINISTER';

const PERMISSION_RANKS: Record<BridgePermissionLevel, number> = {
  INSPECT: 1,
  OPERATE: 2,
  ADMINISTER: 3
};

export function hasSufficientPermission(
  granted: BridgePermissionLevel | 'NONE',
  required: BridgePermissionLevel
): boolean {
  if (granted === 'NONE') return false;
  return PERMISSION_RANKS[granted] >= PERMISSION_RANKS[required];
}

// ==========================================
// 2. TOKEN INTERFACES & STORAGE
// ==========================================
export interface BridgeToken {
  id: string;
  name: string;
  token: string;
  role: BridgePermissionLevel;
  createdAt: string;
  lastUsedAt?: string;
  description?: string;
}

export interface BridgeAuditRecord {
  id: string;
  timestamp: string;
  clientIdentity: string;
  clientIp: string;
  requestedOperation: string;
  requiredPermission: BridgePermissionLevel;
  clientPermission: BridgePermissionLevel | 'NONE';
  decision: 'GRANTED' | 'DENIED';
  denialReason?: string;
  details: Record<string, any>;
  durationMs: number;
  success: boolean;
}

export interface BridgeBackupSnapshot {
  backupId: string;
  targetPath: string;
  originalContent: string | null;
  originalSha256: string | null;
  isNewFile: boolean;
  timestamp: string;
}

// In-memory state
const auditLogRingBuffer: BridgeAuditRecord[] = [];
const inMemoryBackups: Map<string, BridgeBackupSnapshot> = new Map();
const rateLimitMap: Map<string, { count: number; windowStart: number }> = new Map();

// File paths
const STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const TOKENS_FILE = path.join(STATE_DIR, 'bridge_tokens.json');
const AUDIT_LOG_FILE = path.join(STATE_DIR, 'bridge_audit.log');
const BACKUPS_DIR = path.join(STATE_DIR, 'bridge_backups');

function ensureDirectories(): void {
  try {
    if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
    if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  } catch {}
}

/**
 * Initializes tokens from disk or creates default credentials.
 * Also checks process.env.LARUA_BRIDGE_API_KEY.
 */
export function loadOrCreateBridgeTokens(): BridgeToken[] {
  ensureDirectories();
  let tokens: BridgeToken[] = [];

  if (fs.existsSync(TOKENS_FILE)) {
    try {
      const data = fs.readFileSync(TOKENS_FILE, 'utf8');
      tokens = JSON.parse(data);
    } catch {
      tokens = [];
    }
  }

  // If no tokens found, generate standard tiered credentials
  if (!tokens || tokens.length === 0) {
    tokens = [
      {
        id: 'tok_admin_' + crypto.randomBytes(4).toString('hex'),
        name: 'Default Administrator',
        token: 'larua_admin_' + crypto.randomBytes(24).toString('hex'),
        role: 'ADMINISTER',
        createdAt: new Date().toISOString(),
        description: 'Full administrative control over Larua workspace & diagnostics'
      },
      {
        id: 'tok_oper_' + crypto.randomBytes(4).toString('hex'),
        name: 'Default Operator',
        token: 'larua_oper_' + crypto.randomBytes(24).toString('hex'),
        role: 'OPERATE',
        createdAt: new Date().toISOString(),
        description: 'Diagnostics, builds, linting, and test execution'
      },
      {
        id: 'tok_insp_' + crypto.randomBytes(4).toString('hex'),
        name: 'Default Inspector',
        token: 'larua_insp_' + crypto.randomBytes(24).toString('hex'),
        role: 'INSPECT',
        createdAt: new Date().toISOString(),
        description: 'Read-only inspection of permitted project files and diagnostics'
      }
    ];

    try {
      fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2), 'utf8');
    } catch (err) {
      console.warn('[Bridge] Failed to write tokens file:', err);
    }
  }

  // If env key exists, ensure it is represented as an ADMINISTER token in memory
  if (process.env.LARUA_BRIDGE_API_KEY && process.env.LARUA_BRIDGE_API_KEY.trim()) {
    const envKey = process.env.LARUA_BRIDGE_API_KEY.trim();
    const existing = tokens.find(t => t.token === envKey);
    if (!existing) {
      tokens.unshift({
        id: 'tok_env_admin',
        name: 'Environment Root Admin',
        token: envKey,
        role: 'ADMINISTER',
        createdAt: new Date().toISOString(),
        description: 'Supplied via LARUA_BRIDGE_API_KEY environment variable'
      });
    }
  }

  return tokens;
}

export function saveBridgeTokens(tokens: BridgeToken[]): void {
  ensureDirectories();
  try {
    fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Bridge] Error saving tokens:', err);
  }
}

/**
 * Constant-time token matching to prevent timing attacks
 */
export function authenticateToken(rawToken: string, tokens: BridgeToken[]): BridgeToken | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const cleanInput = rawToken.trim();
  const inputHash = crypto.createHash('sha256').update(cleanInput).digest();

  for (const item of tokens) {
    const targetHash = crypto.createHash('sha256').update(item.token).digest();
    if (crypto.timingSafeEqual(inputHash, targetHash)) {
      item.lastUsedAt = new Date().toISOString();
      return item;
    }
  }
  return null;
}

// ==========================================
// 3. AUDIT TRAIL LOGGING
// ==========================================
export function logBridgeAudit(entry: Omit<BridgeAuditRecord, 'id' | 'timestamp'>): BridgeAuditRecord {
  ensureDirectories();
  const record: BridgeAuditRecord = {
    id: 'audit_' + crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    ...entry
  };

  // Ring buffer capped at 500
  auditLogRingBuffer.unshift(record);
  if (auditLogRingBuffer.length > 500) {
    auditLogRingBuffer.pop();
  }

  // Persistent append
  try {
    fs.appendFileSync(AUDIT_LOG_FILE, JSON.stringify(record) + '\n', 'utf8');
  } catch (err) {
    console.warn('[Bridge Audit] Failed to append record:', err);
  }

  return record;
}

export function getBridgeAuditLogs(limit: number = 50): BridgeAuditRecord[] {
  return auditLogRingBuffer.slice(0, Math.min(limit, 200));
}

// ==========================================
// 4. RATE LIMITER
// ==========================================
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 120;

export function checkBridgeRateLimit(key: string): { allowed: boolean; remaining: number } {
  const now = Date.now();
  const entry = rateLimitMap.get(key);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(key, { count: 1, windowStart: now });
    return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - 1 };
  }

  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) {
    return { allowed: false, remaining: 0 };
  }

  entry.count += 1;
  return { allowed: true, remaining: RATE_LIMIT_MAX_REQUESTS - entry.count };
}

// ==========================================
// 5. APPROVED COMMAND RUNNER (OPERATE LEVEL)
// ==========================================
export interface ApprovedCommandConfig {
  binary: string;
  args: string[];
  timeoutMs: number;
  description: string;
}

export const APPROVED_COMMAND_REGISTRY: Record<string, ApprovedCommandConfig> = {
  'test': {
    binary: 'npm',
    args: ['test'],
    timeoutMs: 35000,
    description: 'Execute automated test suite (NODE_ENV=test tsx --test)'
  },
  'lint': {
    binary: 'npm',
    args: ['run', 'lint'],
    timeoutMs: 30000,
    description: 'TypeScript type check (tsc --noEmit)'
  },
  'build': {
    binary: 'npm',
    args: ['run', 'build'],
    timeoutMs: 60000,
    description: 'Compile client assets and bundle server cjs'
  },
  'git-status': {
    binary: 'git',
    args: ['status', '--porcelain'],
    timeoutMs: 10000,
    description: 'Inspect repository status'
  },
  'diagnostics': {
    binary: 'node',
    args: ['-e', 'console.log(JSON.stringify({ uptime: Math.round(process.uptime()), memory: process.memoryUsage(), platform: process.platform, node: process.version }))'],
    timeoutMs: 10000,
    description: 'Gather runtime Node.js memory & process diagnostics'
  }
};

export async function executeApprovedBridgeCommand(
  commandKey: string,
  customTimeout?: number
): Promise<{ success: boolean; command: string; exitCode: number; stdout: string; stderr: string; durationMs: number }> {
  const config = APPROVED_COMMAND_REGISTRY[commandKey];
  if (!config) {
    throw new Error(`Command "${commandKey}" is not in the approved bridge allowlist`);
  }

  const startTime = Date.now();
  const effectiveTimeout = Math.min(customTimeout || config.timeoutMs, 60000);

  return new Promise((resolve) => {
    // Run directly via execFile without any shell interpretation (shell: false)
    execFile(
      config.binary,
      config.args,
      {
        cwd: process.cwd(),
        timeout: effectiveTimeout,
        maxBuffer: 1024 * 512, // 512KB max
        env: {
          ...process.env,
          NODE_ENV: commandKey === 'test' ? 'test' : process.env.NODE_ENV
        }
      },
      (error, stdout, stderr) => {
        const durationMs = Date.now() - startTime;
        const stdoutStr = (stdout || '').toString().slice(0, 50000);
        const stderrStr = (stderr || '').toString().slice(0, 50000);

        if (error) {
          const exitCode = (error as any).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
            ? 127
            : typeof (error as any).status === 'number'
              ? (error as any).status
              : (error as any).code === 'ETIMEDOUT'
                ? 124
                : 1;

          resolve({
            success: false,
            command: commandKey,
            exitCode,
            stdout: stdoutStr,
            stderr: stderrStr || error.message,
            durationMs
          });
        } else {
          resolve({
            success: true,
            command: commandKey,
            exitCode: 0,
            stdout: stdoutStr,
            stderr: stderrStr,
            durationMs
          });
        }
      }
    );
  });
}

// ==========================================
// 6. SAFE WORKSPACE INSPECTION (INSPECT LEVEL)
// ==========================================
const SENSITIVE_FILENAME_PATTERNS = [
  /^\.env($|\..+)/i,
  /id_rsa/i,
  /credential/i,
  /\.pem$/i,
  /\.key$/i,
  /bridge_tokens\.json$/i,
  /\.git\/config/i
];

export function isSensitiveTarget(relativePath: string): boolean {
  const norm = relativePath.replace(/\\/g, '/');
  return SENSITIVE_FILENAME_PATTERNS.some(p => p.test(norm) || p.test(path.basename(norm)));
}

export function safelyInspectWorkspaceFile(
  target: string,
  customRoot?: string
): { success: boolean; path?: string; lines?: number; sha256?: string; content?: string; error?: string } {
  try {
    if (!target || typeof target !== 'string' || target.trim().length === 0) {
      return { success: false, error: 'Target path is required' };
    }
    if (target.includes('\0')) {
      return { success: false, error: 'Access denied: Invalid path sequence' };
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

    // Lexical containment
    const isInsideLexical =
      resolvedPath === canonicalRoot || resolvedPath.startsWith(canonicalRoot + path.sep);
    if (!isInsideLexical) {
      return { success: false, error: 'Access denied: Path resolves outside workspace boundary' };
    }

    const lexicalRelPath = path.relative(canonicalRoot, resolvedPath);
    if (isSensitiveTarget(lexicalRelPath)) {
      return { success: false, error: 'Access denied: Access to sensitive file is restricted' };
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
    if (isSensitiveTarget(canonicalRelPath)) {
      return { success: false, error: 'Access denied: Access to sensitive file is restricted' };
    }

    const stats = fs.statSync(canonicalFilePath);
    if (!stats.isFile()) {
      return { success: false, error: 'Target is not a regular file' };
    }

    if (stats.size > 300 * 1024) {
      return { success: false, error: 'File exceeds inspection limit (300KB)' };
    }

    const content = fs.readFileSync(canonicalFilePath, 'utf8');
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');

    return {
      success: true,
      path: canonicalRelPath || target,
      lines: content.split('\n').length,
      sha256,
      content
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to inspect file' };
  }
}

export function safelyListWorkspaceDirectory(
  subPath: string = '.',
  customRoot?: string
): { success: boolean; path?: string; entries?: Array<{ name: string; isDirectory: boolean; size: number }>; error?: string } {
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
    const entries = dirents
      .filter(d => !d.name.startsWith('.git') && d.name !== 'node_modules' && !isSensitiveTarget(d.name))
      .map(d => {
        let size = 0;
        try {
          if (!d.isDirectory()) {
            size = fs.statSync(path.join(canonicalDir, d.name)).size;
          }
        } catch {}
        return {
          name: d.name,
          isDirectory: d.isDirectory(),
          size
        };
      });

    return {
      success: true,
      path: path.relative(canonicalRoot, canonicalDir) || '.',
      entries
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to list directory' };
  }
}

// ==========================================
// 7. SAFE FILE ADMINISTRATION (ADMINISTER LEVEL)
// ==========================================
const CRITICAL_SYSTEM_FILES = [
  'server.ts',
  'package.json',
  'tsconfig.json',
  'vite.config.ts',
  'metadata.json'
];

export function safelyAdministerWorkspaceFile(params: {
  target: string;
  content: string;
  explicitApproval?: boolean;
  customRoot?: string;
}): {
  success: boolean;
  path?: string;
  backupId?: string;
  oldSha256?: string;
  newSha256?: string;
  bytesWritten?: number;
  linesWritten?: number;
  error?: string;
} {
  const { target, content, explicitApproval, customRoot } = params;
  try {
    if (!target || typeof target !== 'string' || target.trim().length === 0) {
      return { success: false, error: 'Target path is required' };
    }
    if (typeof content !== 'string') {
      return { success: false, error: 'Content must be a string' };
    }
    if (target.includes('\0')) {
      return { success: false, error: 'Access denied: Invalid path sequence' };
    }

    const rawRoot = customRoot || process.cwd();
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(path.resolve(rawRoot));
    } catch {
      canonicalRoot = path.resolve(rawRoot);
    }

    const resolved = path.isAbsolute(target)
      ? path.resolve(target)
      : path.resolve(canonicalRoot, target);

    const isInsideLexical = resolved === canonicalRoot || resolved.startsWith(canonicalRoot + path.sep);
    if (!isInsideLexical) {
      return { success: false, error: 'Access denied: Target resolves outside workspace boundary' };
    }

    const relPath = path.relative(canonicalRoot, resolved);
    if (isSensitiveTarget(relPath)) {
      return { success: false, error: 'Access denied: Modifying sensitive credentials or system configs is prohibited' };
    }

    // Check if target is a critical file or destructive empty content
    const baseName = path.basename(relPath);
    const isCritical = CRITICAL_SYSTEM_FILES.includes(baseName);
    const isDestructive = content.length === 0;

    if ((isCritical || isDestructive) && !explicitApproval) {
      return {
        success: false,
        error: `Explicit approval (explicitApproval: true) is required to modify critical file "${baseName}" or perform destructive truncation.`
      };
    }

    let isNewFile = true;
    let originalContent: string | null = null;
    let oldSha256: string | null = null;

    if (fs.existsSync(resolved)) {
      isNewFile = false;
      const canonicalFilePath = fs.realpathSync(resolved);
      if (canonicalFilePath !== canonicalRoot && !canonicalFilePath.startsWith(canonicalRoot + path.sep)) {
        return { success: false, error: 'Access denied: Target resolves outside workspace boundary' };
      }
      originalContent = fs.readFileSync(canonicalFilePath, 'utf8');
      oldSha256 = crypto.createHash('sha256').update(originalContent).digest('hex');
    }

    // Ensure parent directory exists and is contained within workspace boundary
    const parentDir = path.dirname(resolved);

    // Verify canonical containment of existing ancestor path to prevent escaping directory symlinks
    let checkDir = parentDir;
    while (checkDir !== canonicalRoot && !fs.existsSync(checkDir)) {
      const nextParent = path.dirname(checkDir);
      if (nextParent === checkDir) break;
      checkDir = nextParent;
    }

    if (fs.existsSync(checkDir)) {
      try {
        const canonicalExisting = fs.realpathSync(checkDir);
        if (canonicalExisting !== canonicalRoot && !canonicalExisting.startsWith(canonicalRoot + path.sep)) {
          return { success: false, error: 'Access denied: Target parent directory resolves outside workspace boundary' };
        }
      } catch {
        return { success: false, error: 'Access denied: Unable to resolve parent directory' };
      }
    }

    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }

    try {
      const canonicalParent = fs.realpathSync(parentDir);
      if (canonicalParent !== canonicalRoot && !canonicalParent.startsWith(canonicalRoot + path.sep)) {
        return { success: false, error: 'Access denied: Target parent directory resolves outside workspace boundary' };
      }
    } catch {
      return { success: false, error: 'Access denied: Unable to verify parent directory boundary' };
    }

    // Create Backup Snapshot
    const backupId = `bk_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const backupSnapshot: BridgeBackupSnapshot = {
      backupId,
      targetPath: relPath,
      originalContent,
      originalSha256: oldSha256,
      isNewFile,
      timestamp: new Date().toISOString()
    };

    inMemoryBackups.set(backupId, backupSnapshot);
    ensureDirectories();
    try {
      fs.writeFileSync(
        path.join(BACKUPS_DIR, `${backupId}.json`),
        JSON.stringify(backupSnapshot, null, 2),
        'utf8'
      );
    } catch (err) {
      console.warn('[Bridge] Failed to write disk backup:', err);
    }

    // Atomic write
    const tempFile = `${resolved}.tmp.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tempFile, content, 'utf8');
    fs.renameSync(tempFile, resolved);

    const newSha256 = crypto.createHash('sha256').update(content).digest('hex');

    return {
      success: true,
      path: relPath,
      backupId,
      oldSha256: oldSha256 || undefined,
      newSha256,
      bytesWritten: Buffer.byteLength(content, 'utf8'),
      linesWritten: content.split('\n').length
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to modify file' };
  }
}

export function safelyRestoreWorkspaceFile(
  backupId: string,
  customRoot?: string
): { success: boolean; restoredPath?: string; backupId?: string; restoredSha256?: string; error?: string } {
  try {
    if (!backupId || typeof backupId !== 'string') {
      return { success: false, error: 'backupId is required' };
    }

    let snapshot = inMemoryBackups.get(backupId);
    if (!snapshot) {
      const diskPath = path.join(BACKUPS_DIR, `${backupId}.json`);
      if (fs.existsSync(diskPath)) {
        try {
          snapshot = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
        } catch {}
      }
    }

    if (!snapshot) {
      return { success: false, error: `Backup snapshot "${backupId}" not found` };
    }

    const rawRoot = customRoot || process.cwd();
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(path.resolve(rawRoot));
    } catch {
      canonicalRoot = path.resolve(rawRoot);
    }

    const resolved = path.resolve(canonicalRoot, snapshot.targetPath);
    if (resolved !== canonicalRoot && !resolved.startsWith(canonicalRoot + path.sep)) {
      return { success: false, error: 'Access denied: Backup path resolves outside workspace boundary' };
    }

    if (snapshot.isNewFile) {
      if (fs.existsSync(resolved)) {
        fs.unlinkSync(resolved);
      }
      return {
        success: true,
        restoredPath: snapshot.targetPath,
        backupId,
        restoredSha256: 'deleted_new_file'
      };
    } else {
      if (snapshot.originalContent === null) {
        return { success: false, error: 'Backup content is corrupted' };
      }
      fs.writeFileSync(resolved, snapshot.originalContent, 'utf8');
      const sha256 = crypto.createHash('sha256').update(snapshot.originalContent).digest('hex');
      return {
        success: true,
        restoredPath: snapshot.targetPath,
        backupId,
        restoredSha256: sha256
      };
    }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to restore file' };
  }
}

export function safelyDeleteWorkspaceFile(params: {
  target: string;
  explicitApproval?: boolean;
  customRoot?: string;
}): {
  success: boolean;
  path?: string;
  backupId?: string;
  deletedSha256?: string;
  error?: string;
} {
  const { target, explicitApproval, customRoot } = params;
  try {
    if (!target || typeof target !== 'string' || target.trim().length === 0) {
      return { success: false, error: 'Target path is required' };
    }
    if (target.includes('\0')) {
      return { success: false, error: 'Access denied: Invalid path sequence' };
    }

    const rawRoot = customRoot || process.cwd();
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(path.resolve(rawRoot));
    } catch {
      canonicalRoot = path.resolve(rawRoot);
    }

    const resolved = path.isAbsolute(target)
      ? path.resolve(target)
      : path.resolve(canonicalRoot, target);

    const isInsideLexical = resolved === canonicalRoot || resolved.startsWith(canonicalRoot + path.sep);
    if (!isInsideLexical) {
      return { success: false, error: 'Access denied: Target resolves outside workspace boundary' };
    }

    const relPath = path.relative(canonicalRoot, resolved);
    if (isSensitiveTarget(relPath)) {
      return { success: false, error: 'Access denied: Deleting sensitive credentials or system configs is prohibited' };
    }

    const baseName = path.basename(relPath);
    if (CRITICAL_SYSTEM_FILES.includes(baseName) && !explicitApproval) {
      return {
        success: false,
        error: `Explicit approval (explicitApproval: true) is required to delete critical file "${baseName}".`
      };
    }

    if (!fs.existsSync(resolved)) {
      return { success: false, error: `File "${relPath}" does not exist` };
    }

    const canonicalFilePath = fs.realpathSync(resolved);
    if (canonicalFilePath !== canonicalRoot && !canonicalFilePath.startsWith(canonicalRoot + path.sep)) {
      return { success: false, error: 'Access denied: Target resolves outside workspace boundary' };
    }

    const stat = fs.statSync(canonicalFilePath);
    if (stat.isDirectory()) {
      return { success: false, error: 'Deleting directories directly is not supported. Delete individual files.' };
    }

    const originalContent = fs.readFileSync(canonicalFilePath, 'utf8');
    const oldSha256 = crypto.createHash('sha256').update(originalContent).digest('hex');

    // Create Backup Snapshot prior to deletion
    const backupId = `bk_del_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const backupSnapshot: BridgeBackupSnapshot = {
      backupId,
      targetPath: relPath,
      originalContent,
      originalSha256: oldSha256,
      isNewFile: false,
      timestamp: new Date().toISOString()
    };

    inMemoryBackups.set(backupId, backupSnapshot);
    ensureDirectories();
    try {
      fs.writeFileSync(
        path.join(BACKUPS_DIR, `${backupId}.json`),
        JSON.stringify(backupSnapshot, null, 2),
        'utf8'
      );
    } catch (err) {
      console.warn('[Bridge] Failed to write disk backup before deletion:', err);
    }

    fs.unlinkSync(canonicalFilePath);

    return {
      success: true,
      path: relPath,
      backupId,
      deletedSha256: oldSha256
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to delete file' };
  }
}

export function safelyMoveWorkspaceFile(params: {
  source: string;
  destination: string;
  customRoot?: string;
}): {
  success: boolean;
  sourcePath?: string;
  destinationPath?: string;
  backupId?: string;
  error?: string;
} {
  const { source, destination, customRoot } = params;
  try {
    if (!source || typeof source !== 'string' || !destination || typeof destination !== 'string') {
      return { success: false, error: 'Both source and destination paths are required' };
    }
    if (source.includes('\0') || destination.includes('\0')) {
      return { success: false, error: 'Access denied: Invalid path sequence' };
    }

    const rawRoot = customRoot || process.cwd();
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(path.resolve(rawRoot));
    } catch {
      canonicalRoot = path.resolve(rawRoot);
    }

    const resolvedSrc = path.isAbsolute(source) ? path.resolve(source) : path.resolve(canonicalRoot, source);
    const resolvedDst = path.isAbsolute(destination) ? path.resolve(destination) : path.resolve(canonicalRoot, destination);

    const isInsideSrc = resolvedSrc === canonicalRoot || resolvedSrc.startsWith(canonicalRoot + path.sep);
    const isInsideDst = resolvedDst === canonicalRoot || resolvedDst.startsWith(canonicalRoot + path.sep);
    if (!isInsideSrc || !isInsideDst) {
      return { success: false, error: 'Access denied: Path resolves outside workspace boundary' };
    }

    const relSrc = path.relative(canonicalRoot, resolvedSrc);
    const relDst = path.relative(canonicalRoot, resolvedDst);

    if (isSensitiveTarget(relSrc) || isSensitiveTarget(relDst)) {
      return { success: false, error: 'Access denied: Moving sensitive files is prohibited' };
    }

    if (!fs.existsSync(resolvedSrc)) {
      return { success: false, error: `Source file "${relSrc}" does not exist` };
    }

    const canonicalSrc = fs.realpathSync(resolvedSrc);
    if (canonicalSrc !== canonicalRoot && !canonicalSrc.startsWith(canonicalRoot + path.sep)) {
      return { success: false, error: 'Access denied: Source resolves outside workspace boundary' };
    }

    const dstParent = path.dirname(resolvedDst);
    if (!fs.existsSync(dstParent)) {
      fs.mkdirSync(dstParent, { recursive: true });
    }
    const canonicalDstParent = fs.realpathSync(dstParent);
    if (canonicalDstParent !== canonicalRoot && !canonicalDstParent.startsWith(canonicalRoot + path.sep)) {
      return { success: false, error: 'Access denied: Destination parent resolves outside workspace boundary' };
    }

    // Create Backup of source before moving
    const content = fs.readFileSync(canonicalSrc, 'utf8');
    const oldSha256 = crypto.createHash('sha256').update(content).digest('hex');
    const backupId = `bk_mv_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const backupSnapshot: BridgeBackupSnapshot = {
      backupId,
      targetPath: relSrc,
      originalContent: content,
      originalSha256: oldSha256,
      isNewFile: false,
      timestamp: new Date().toISOString()
    };
    inMemoryBackups.set(backupId, backupSnapshot);

    fs.renameSync(canonicalSrc, resolvedDst);

    return {
      success: true,
      sourcePath: relSrc,
      destinationPath: relDst,
      backupId
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Failed to move file' };
  }
}

// ==========================================
// 8. OPENAPI & TOOLS SPECIFICATIONS
// ==========================================
export function getOpenApiSpec(appBaseUrl: string = 'http://localhost:3000'): Record<string, any> {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Larua AI Autonomous Control Bridge API',
      version: '1.0.0',
      description:
        'Secure programmatic bridge allowing authorized external AI assistants (ChatGPT, Claude, autonomous agents) to inspect Larua runtime state, execute approved diagnostics/tests, and administer workspace files with audit trail and rollback safety.'
    },
    servers: [
      {
        url: `${appBaseUrl}/api/bridge/v1`,
        description: 'Larua Control Bridge v1 Endpoint'
      }
    ],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'API-Key',
          description: 'Provide your Larua Bridge token (INSPECT, OPERATE, or ADMINISTER)'
        },
        ApiKeyHeader: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Bridge-Key',
          description: 'Alternative header for token authentication'
        }
      }
    },
    security: [{ BearerAuth: [] }, { ApiKeyHeader: [] }],
    paths: {
      '/health': {
        get: {
          summary: 'Bridge and Application Health',
          description: 'Inspect runtime status, memory usage, uptime, and active permission levels.',
          operationId: 'laruaGetHealth',
          responses: {
            '200': { description: 'Health diagnostics returned successfully' },
            '401': { description: 'Missing or invalid authentication token' }
          }
        }
      },
      '/inspect/file': {
        post: {
          summary: 'Inspect Workspace File (INSPECT)',
          description: 'Read a permitted workspace file within containment boundary.',
          operationId: 'laruaInspectFile',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', example: 'package.json', description: 'Relative path to file' }
                  },
                  required: ['path']
                }
              }
            }
          },
          responses: {
            '200': { description: 'File content and checksum' },
            '403': { description: 'Forbidden or path outside workspace boundary' }
          }
        }
      },
      '/inspect/list': {
        post: {
          summary: 'List Directory Entries (INSPECT)',
          description: 'List directories and files inside workspace boundary.',
          operationId: 'laruaListDirectory',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', default: '.', description: 'Relative directory path' }
                  }
                }
              }
            }
          },
          responses: {
            '200': { description: 'Directory contents' }
          }
        }
      },
      '/inspect/diagnostics': {
        get: {
          summary: 'Get Diagnostic Metrics (INSPECT)',
          description: 'Retrieve real-time memory, process uptime, and sovereign posture.',
          operationId: 'laruaGetDiagnostics',
          responses: {
            '200': { description: 'Diagnostics data' }
          }
        }
      },
      '/inspect/audit': {
        get: {
          summary: 'Inspect Bridge Audit Trail (INSPECT)',
          description: 'Read the recent permission decisions and command execution audit logs.',
          operationId: 'laruaGetAuditTrail',
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 }, description: 'Number of records' }
          ],
          responses: {
            '200': { description: 'Audit trail records' }
          }
        }
      },
      '/operate/command': {
        post: {
          summary: 'Run Approved Command (OPERATE)',
          description: 'Execute strictly allowlisted diagnostic commands: test, lint, build, git-status, diagnostics.',
          operationId: 'laruaRunCommand',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    command: {
                      type: 'string',
                      enum: ['test', 'lint', 'build', 'git-status', 'diagnostics'],
                      description: 'Approved command identifier'
                    },
                    timeoutMs: { type: 'integer', default: 35000, description: 'Timeout in ms' }
                  },
                  required: ['command']
                }
              }
            }
          },
          responses: {
            '200': { description: 'Command execution result including exitCode, stdout, stderr' },
            '403': { description: 'Disallowed command or insufficient permissions' }
          }
        }
      },
      '/administer/write-file': {
        post: {
          summary: 'Administer / Write Workspace File (ADMINISTER)',
          description: 'Write or modify a permitted file within workspace. Automatically snapshots pre-change backup.',
          operationId: 'laruaWriteFile',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', description: 'Relative path to file' },
                    content: { type: 'string', description: 'Complete file content to write' },
                    explicitApproval: {
                      type: 'boolean',
                      description: 'Must be true when modifying critical files or clearing content'
                    }
                  },
                  required: ['path', 'content']
                }
              }
            }
          },
          responses: {
            '200': { description: 'File written successfully with backupId and checksums' },
            '403': { description: 'Forbidden or approval required' }
          }
        }
      },
      '/administer/restore': {
        post: {
          summary: 'Restore File from Backup Snapshot (ADMINISTER)',
          description: 'Rollback a previous file change using backupId.',
          operationId: 'laruaRestoreFile',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    backupId: { type: 'string', description: 'Backup identifier returned from write-file' }
                  },
                  required: ['backupId']
                }
              }
            }
          },
          responses: {
            '200': { description: 'File reverted successfully' }
          }
        }
      },
      '/execute': {
        post: {
          summary: 'Unified Tool Dispatcher (AI Function Calling)',
          description: 'Universal dispatch endpoint suitable for ChatGPT and external AI tool-calling agents.',
          operationId: 'laruaExecuteTool',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    action: {
                      type: 'string',
                      enum: [
                        'health',
                        'inspect_file',
                        'list_directory',
                        'get_diagnostics',
                        'run_command',
                        'write_file',
                        'restore_file',
                        'get_audit_trail'
                      ],
                      description: 'Target action to execute'
                    },
                    params: { type: 'object', description: 'Action parameters' }
                  },
                  required: ['action']
                }
              }
            }
          },
          responses: {
            '200': { description: 'Structured execution outcome' }
          }
        }
      }
    }
  };
}

export function getAiToolsSchema(): Array<Record<string, any>> {
  return [
    {
      type: 'function',
      function: {
        name: 'larua_get_health',
        description: 'Retrieve Larua application health, uptime, memory, and bridge posture.',
        parameters: { type: 'object', properties: {} }
      }
    },
    {
      type: 'function',
      function: {
        name: 'larua_inspect_file',
        description: 'Read a file inside the Larua project workspace with containment verification.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to file, e.g. package.json' }
          },
          required: ['path']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'larua_list_directory',
        description: 'List contents of a directory in the Larua project.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', default: '.', description: 'Directory path' }
          }
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'larua_run_command',
        description: 'Execute an approved diagnostics or test command (test, lint, build, git-status, diagnostics).',
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              enum: ['test', 'lint', 'build', 'git-status', 'diagnostics'],
              description: 'Command to execute'
            }
          },
          required: ['command']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'larua_write_file',
        description: 'Administer/write a project file with automatic pre-change snapshot backup.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path to write' },
            content: { type: 'string', description: 'Full new file content' },
            explicitApproval: { type: 'boolean', description: 'Required for critical files' }
          },
          required: ['path', 'content']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'larua_restore_file',
        description: 'Revert a file to its state prior to a write-file operation using backupId.',
        parameters: {
          type: 'object',
          properties: {
            backupId: { type: 'string', description: 'Backup ID from write-file' }
          },
          required: ['backupId']
        }
      }
    }
  ];
}

// ==========================================
// 9. EXPRESS ROUTER IMPLEMENTATION
// ==========================================
export function createLaruaBridgeRouter(): Router {
  const router = Router();
  let tokens = loadOrCreateBridgeTokens();

  // Rate Limiting & Auth Middleware
  router.use((req: Request, res: Response, next: NextFunction) => {
    // Exclude public docs from strict auth
    if (
      req.path === '/openapi.json' ||
      req.path === '/openapi.yaml' ||
      req.path === '/tools.json'
    ) {
      return next();
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';

    // Extract token
    let rawToken: string | null = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
      rawToken = authHeader.slice(7).trim();
    } else if (typeof req.headers['x-bridge-key'] === 'string') {
      rawToken = req.headers['x-bridge-key'].trim();
    } else if (typeof req.headers['x-larua-bridge-key'] === 'string') {
      rawToken = req.headers['x-larua-bridge-key'].trim();
    }

    // Rate limit check
    const rateLimitKey = rawToken ? `tok_${rawToken.slice(0, 10)}` : `ip_${clientIp}`;
    const rateCheck = checkBridgeRateLimit(rateLimitKey);
    res.setHeader('X-RateLimit-Remaining', String(rateCheck.remaining));
    if (!rateCheck.allowed) {
      logBridgeAudit({
        clientIdentity: 'rate-limited',
        clientIp,
        requestedOperation: `${req.method} ${req.path}`,
        requiredPermission: 'INSPECT',
        clientPermission: 'NONE',
        decision: 'DENIED',
        denialReason: 'RATE_LIMIT_EXCEEDED',
        details: { path: req.path },
        durationMs: 0,
        success: false
      });
      res.status(429).json({
        success: false,
        error: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests. Please wait before retrying.'
      });
      return;
    }

    if (!rawToken) {
      logBridgeAudit({
        clientIdentity: 'anonymous',
        clientIp,
        requestedOperation: `${req.method} ${req.path}`,
        requiredPermission: 'INSPECT',
        clientPermission: 'NONE',
        decision: 'DENIED',
        denialReason: 'MISSING_AUTHORIZATION_TOKEN',
        details: { path: req.path },
        durationMs: 0,
        success: false
      });
      res.status(401).json({
        success: false,
        error: 'UNAUTHORIZED',
        message: 'Authentication required. Provide a valid Bearer token or X-Bridge-Key header.'
      });
      return;
    }

    // Refresh tokens in case env or file updated
    tokens = loadOrCreateBridgeTokens();
    const matchedToken = authenticateToken(rawToken, tokens);

    if (!matchedToken) {
      logBridgeAudit({
        clientIdentity: 'invalid-token',
        clientIp,
        requestedOperation: `${req.method} ${req.path}`,
        requiredPermission: 'INSPECT',
        clientPermission: 'NONE',
        decision: 'DENIED',
        denialReason: 'INVALID_CREDENTIALS',
        details: { path: req.path },
        durationMs: 0,
        success: false
      });
      res.status(401).json({
        success: false,
        error: 'INVALID_TOKEN',
        message: 'The provided token is not recognized or has been revoked.'
      });
      return;
    }

    // Attach authenticated identity to request
    (req as any).bridgeAuth = {
      id: matchedToken.id,
      identity: matchedToken.name,
      role: matchedToken.role
    };

    next();
  });

  // Helper guard for specific permission level
  const enforceRole = (minLevel: BridgePermissionLevel) => {
    return (req: Request, res: Response, next: NextFunction) => {
      const auth = (req as any).bridgeAuth;
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      if (!auth || !hasSufficientPermission(auth.role, minLevel)) {
        logBridgeAudit({
          clientIdentity: auth?.identity || 'unknown',
          clientIp,
          requestedOperation: `${req.method} ${req.path}`,
          requiredPermission: minLevel,
          clientPermission: auth?.role || 'NONE',
          decision: 'DENIED',
          denialReason: `INSUFFICIENT_PERMISSIONS: requires [${minLevel}], granted [${auth?.role || 'NONE'}]`,
          details: { path: req.path },
          durationMs: 0,
          success: false
        });
        res.status(403).json({
          success: false,
          error: 'FORBIDDEN',
          message: `Insufficient permissions. Operation requires [${minLevel}] access, but your token has [${auth?.role || 'NONE'}].`
        });
        return;
      }
      next();
    };
  };

  // 1. Health & Status (INSPECT)
  router.get('/health', enforceRole('INSPECT'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const state = getSelfState();
    const mem = process.memoryUsage();

    const result = {
      status: 'operational',
      bridgeVersion: '1.0.0',
      authenticatedAs: auth.identity,
      activeRole: auth.role,
      uptimeSec: Math.round(process.uptime()),
      sovereignPosture: state.posture,
      nodeVersion: process.version,
      platform: process.platform,
      memory: {
        heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
        rssMB: Math.round(mem.rss / 1024 / 1024)
      },
      availableCommands: Object.keys(APPROVED_COMMAND_REGISTRY),
      timestamp: new Date().toISOString()
    };

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'GET /health',
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: 'GRANTED',
      details: {},
      durationMs: 1,
      success: true
    });

    res.json({ success: true, ...result });
  });

  // 2. OpenAPI Spec JSON (Public / Assistant metadata)
  router.get('/openapi.json', (req: Request, res: Response) => {
    const hostHeader = req.get('host') || 'localhost:3000';
    const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
    const appUrl = `${proto}://${hostHeader}`;
    res.setHeader('Content-Type', 'application/json');
    res.json(getOpenApiSpec(appUrl));
  });

  // 3. AI Tools JSON (Public / Assistant metadata)
  router.get('/tools.json', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/json');
    res.json(getAiToolsSchema());
  });

  // 4. Token listing (ADMINISTER only, masked tokens)
  router.get('/tokens', enforceRole('ADMINISTER'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    tokens = loadOrCreateBridgeTokens();
    const masked = tokens.map(t => ({
      id: t.id,
      name: t.name,
      role: t.role,
      tokenMasked: t.token.slice(0, 10) + '...' + t.token.slice(-4),
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      description: t.description
    }));

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'GET /tokens',
      requiredPermission: 'ADMINISTER',
      clientPermission: auth.role,
      decision: 'GRANTED',
      details: { tokenCount: masked.length },
      durationMs: 1,
      success: true
    });

    res.json({ success: true, tokens: masked });
  });

  // 5. Inspect file (INSPECT)
  router.post('/inspect/file', enforceRole('INSPECT'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const targetPath = req.body?.path;

    const result = safelyInspectWorkspaceFile(targetPath);
    const durationMs = Date.now() - startTime;

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'POST /inspect/file',
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: result.success ? 'GRANTED' : 'DENIED',
      denialReason: result.error,
      details: { target: targetPath, resolvedPath: result.path },
      durationMs,
      success: result.success
    });

    if (!result.success) {
      res.status(403).json(result);
    } else {
      res.json(result);
    }
  });

  // 6. List directory (INSPECT)
  router.post('/inspect/list', enforceRole('INSPECT'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const dirPath = req.body?.path || '.';

    const result = safelyListWorkspaceDirectory(dirPath);
    const durationMs = Date.now() - startTime;

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'POST /inspect/list',
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: result.success ? 'GRANTED' : 'DENIED',
      denialReason: result.error,
      details: { dir: dirPath },
      durationMs,
      success: result.success
    });

    if (!result.success) {
      res.status(403).json(result);
    } else {
      res.json(result);
    }
  });

  // 7. Get diagnostics (INSPECT)
  router.get('/inspect/diagnostics', enforceRole('INSPECT'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const state = getSelfState();

    const diagnostics = {
      timestamp: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      pid: process.pid,
      nodeVersion: process.version,
      memory: {
        heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
        externalMB: Math.round(mem.external / 1024 / 1024),
        rssMB: Math.round(mem.rss / 1024 / 1024)
      },
      cpu: {
        userMs: Math.round(cpu.user / 1000),
        systemMs: Math.round(cpu.system / 1000)
      },
      sovereignPosture: state.posture,
      lastHealTime: state.lastHealTime,
      activeBackupCount: inMemoryBackups.size,
      auditRecordsCount: auditLogRingBuffer.length
    };

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'GET /inspect/diagnostics',
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: 'GRANTED',
      details: {},
      durationMs: 1,
      success: true
    });

    res.json({ success: true, diagnostics });
  });

  // 8. Get audit trail (INSPECT)
  router.get('/inspect/audit', enforceRole('INSPECT'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const limit = parseInt(String(req.query.limit || '50'), 10);
    const records = getBridgeAuditLogs(limit);

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'GET /inspect/audit',
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: 'GRANTED',
      details: { requestedLimit: limit, returnedCount: records.length },
      durationMs: 1,
      success: true
    });

    res.json({ success: true, count: records.length, records });
  });

  // 9. Execute approved command (OPERATE)
  router.post('/operate/command', enforceRole('OPERATE'), async (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const commandKey = req.body?.command;
    const timeoutMs = req.body?.timeoutMs;

    if (!commandKey || typeof commandKey !== 'string') {
      res.status(400).json({ success: false, error: 'Command identifier is required' });
      return;
    }

    if (!APPROVED_COMMAND_REGISTRY[commandKey]) {
      logBridgeAudit({
        clientIdentity: auth.identity,
        clientIp,
        requestedOperation: `POST /operate/command [${commandKey}]`,
        requiredPermission: 'OPERATE',
        clientPermission: auth.role,
        decision: 'DENIED',
        denialReason: `Command "${commandKey}" is not in approved allowlist`,
        details: { command: commandKey },
        durationMs: Date.now() - startTime,
        success: false
      });
      res.status(403).json({
        success: false,
        error: 'DISALLOWED_COMMAND',
        message: `Command "${commandKey}" is not approved. Permitted commands: ${Object.keys(APPROVED_COMMAND_REGISTRY).join(', ')}`
      });
      return;
    }

    try {
      const execResult = await executeApprovedBridgeCommand(commandKey, timeoutMs);
      logBridgeAudit({
        clientIdentity: auth.identity,
        clientIp,
        requestedOperation: `POST /operate/command [${commandKey}]`,
        requiredPermission: 'OPERATE',
        clientPermission: auth.role,
        decision: 'GRANTED',
        details: { command: commandKey, exitCode: execResult.exitCode },
        durationMs: execResult.durationMs,
        success: execResult.success
      });

      res.json(execResult);
    } catch (err: any) {
      logBridgeAudit({
        clientIdentity: auth.identity,
        clientIp,
        requestedOperation: `POST /operate/command [${commandKey}]`,
        requiredPermission: 'OPERATE',
        clientPermission: auth.role,
        decision: 'GRANTED',
        denialReason: err?.message,
        details: { command: commandKey, error: err?.message },
        durationMs: Date.now() - startTime,
        success: false
      });
      res.status(500).json({ success: false, error: err?.message || 'Execution error' });
    }
  });

  // 10. Administer / write workspace file (ADMINISTER)
  router.post('/administer/write-file', enforceRole('ADMINISTER'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const { path: targetPath, content, explicitApproval } = req.body || {};

    const result = safelyAdministerWorkspaceFile({
      target: targetPath,
      content,
      explicitApproval: Boolean(explicitApproval)
    });

    const durationMs = Date.now() - startTime;

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'POST /administer/write-file',
      requiredPermission: 'ADMINISTER',
      clientPermission: auth.role,
      decision: result.success ? 'GRANTED' : 'DENIED',
      denialReason: result.error,
      details: {
        path: targetPath,
        backupId: result.backupId,
        bytesWritten: result.bytesWritten
      },
      durationMs,
      success: result.success
    });

    if (!result.success) {
      res.status(403).json(result);
    } else {
      res.json(result);
    }
  });

  // 11. Administer / restore workspace file (ADMINISTER)
  router.post('/administer/restore', enforceRole('ADMINISTER'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const { backupId } = req.body || {};

    const result = safelyRestoreWorkspaceFile(backupId);
    const durationMs = Date.now() - startTime;

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'POST /administer/restore',
      requiredPermission: 'ADMINISTER',
      clientPermission: auth.role,
      decision: result.success ? 'GRANTED' : 'DENIED',
      denialReason: result.error,
      details: { backupId, restoredPath: result.restoredPath },
      durationMs,
      success: result.success
    });

    if (!result.success) {
      res.status(403).json(result);
    } else {
      res.json(result);
    }
  });

  // 12. Operate / delete workspace file (OPERATE)
  router.post('/operate/delete-file', enforceRole('OPERATE'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const { path: targetPath, explicitApproval } = req.body || {};

    const result = safelyDeleteWorkspaceFile({
      target: targetPath,
      explicitApproval: Boolean(explicitApproval)
    });

    const durationMs = Date.now() - startTime;

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'POST /operate/delete-file',
      requiredPermission: 'OPERATE',
      clientPermission: auth.role,
      decision: result.success ? 'GRANTED' : 'DENIED',
      denialReason: result.error,
      details: {
        path: targetPath,
        backupId: result.backupId
      },
      durationMs,
      success: result.success
    });

    if (!result.success) {
      res.status(403).json(result);
    } else {
      res.json(result);
    }
  });

  // 13. Operate / move workspace file (OPERATE)
  router.post('/operate/move-file', enforceRole('OPERATE'), (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const { source, destination } = req.body || {};

    const result = safelyMoveWorkspaceFile({
      source,
      destination
    });

    const durationMs = Date.now() - startTime;

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'POST /operate/move-file',
      requiredPermission: 'OPERATE',
      clientPermission: auth.role,
      decision: result.success ? 'GRANTED' : 'DENIED',
      denialReason: result.error,
      details: {
        source,
        destination,
        backupId: result.backupId
      },
      durationMs,
      success: result.success
    });

    if (!result.success) {
      res.status(403).json(result);
    } else {
      res.json(result);
    }
  });

  // 14. Universal Execute Dispatcher (For ChatGPT / Assistant Function Calling)
  router.post('/execute', async (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const { action, params } = req.body || {};

    if (!action || typeof action !== 'string') {
      res.status(400).json({ success: false, error: 'action parameter is required' });
      return;
    }

    switch (action) {
      case 'health': {
        const mem = process.memoryUsage();
        const state = getSelfState();
        res.json({
          success: true,
          status: 'operational',
          authenticatedAs: auth.identity,
          role: auth.role,
          uptimeSec: Math.round(process.uptime()),
          posture: state.posture,
          memory: { heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024) }
        });
        return;
      }

      case 'inspect_file': {
        const result = safelyInspectWorkspaceFile(params?.path);
        logBridgeAudit({
          clientIdentity: auth.identity,
          clientIp,
          requestedOperation: `EXECUTE inspect_file [${params?.path}]`,
          requiredPermission: 'INSPECT',
          clientPermission: auth.role,
          decision: result.success ? 'GRANTED' : 'DENIED',
          denialReason: result.error,
          details: { path: params?.path },
          durationMs: 1,
          success: result.success
        });
        res.status(result.success ? 200 : 403).json(result);
        return;
      }

      case 'list_directory': {
        const result = safelyListWorkspaceDirectory(params?.path || '.');
        logBridgeAudit({
          clientIdentity: auth.identity,
          clientIp,
          requestedOperation: `EXECUTE list_directory [${params?.path}]`,
          requiredPermission: 'INSPECT',
          clientPermission: auth.role,
          decision: result.success ? 'GRANTED' : 'DENIED',
          denialReason: result.error,
          details: { path: params?.path },
          durationMs: 1,
          success: result.success
        });
        res.status(result.success ? 200 : 403).json(result);
        return;
      }

      case 'get_diagnostics': {
        const mem = process.memoryUsage();
        const state = getSelfState();
        res.json({
          success: true,
          diagnostics: {
            uptimeSec: Math.round(process.uptime()),
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            posture: state.posture,
            activeBackups: inMemoryBackups.size
          }
        });
        return;
      }

      case 'run_command': {
        if (!hasSufficientPermission(auth.role, 'OPERATE')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'run_command requires OPERATE permission level'
          });
          return;
        }
        const cmd = params?.command;
        if (!APPROVED_COMMAND_REGISTRY[cmd]) {
          res.status(403).json({
            success: false,
            error: 'DISALLOWED_COMMAND',
            message: `Command "${cmd}" is not approved.`
          });
          return;
        }
        const cmdResult = await executeApprovedBridgeCommand(cmd, params?.timeoutMs);
        res.json(cmdResult);
        return;
      }

      case 'write_file': {
        if (!hasSufficientPermission(auth.role, 'ADMINISTER')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'write_file requires ADMINISTER permission level'
          });
          return;
        }
        const writeResult = safelyAdministerWorkspaceFile({
          target: params?.path,
          content: params?.content,
          explicitApproval: Boolean(params?.explicitApproval)
        });
        res.status(writeResult.success ? 200 : 403).json(writeResult);
        return;
      }

      case 'restore_file': {
        if (!hasSufficientPermission(auth.role, 'ADMINISTER')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'restore_file requires ADMINISTER permission level'
          });
          return;
        }
        const restoreResult = safelyRestoreWorkspaceFile(params?.backupId);
        res.status(restoreResult.success ? 200 : 403).json(restoreResult);
        return;
      }

      case 'delete_file': {
        if (!hasSufficientPermission(auth.role, 'OPERATE')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'delete_file requires OPERATE permission level'
          });
          return;
        }
        const delResult = safelyDeleteWorkspaceFile({
          target: params?.path,
          explicitApproval: Boolean(params?.explicitApproval)
        });
        res.status(delResult.success ? 200 : 403).json(delResult);
        return;
      }

      case 'move_file': {
        if (!hasSufficientPermission(auth.role, 'OPERATE')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'move_file requires OPERATE permission level'
          });
          return;
        }
        const mvResult = safelyMoveWorkspaceFile({
          source: params?.source,
          destination: params?.destination
        });
        res.status(mvResult.success ? 200 : 403).json(mvResult);
        return;
      }

      case 'record_memory': {
        if (!hasSufficientPermission(auth.role, 'OPERATE')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'record_memory requires OPERATE permission level'
          });
          return;
        }
        const memOutcome = recordUnifiedMemory({
          type: params?.type || 'INFERENCE',
          key: params?.key,
          content: params?.content,
          confidence: typeof params?.confidence === 'number' ? params.confidence : 0.9,
          provenance: {
            source: 'External Bridge API Call',
            sourceType: 'tool',
            context: `Authenticated identity: ${auth.identity}`
          },
          tags: Array.isArray(params?.tags) ? params.tags : ['bridge_recorded'],
          pinned: Boolean(params?.pinned)
        });
        res.json(memOutcome);
        return;
      }

      case 'search_memory': {
        const typeFilter = params?.typeFilter;
        const results = searchMemories({
          query: params?.query,
          limit: params?.limit || 10,
          types: typeFilter ? [typeFilter] : undefined
        });
        res.json({ success: true, count: results.length, results });
        return;
      }

      case 'verify_memory': {
        if (!hasSufficientPermission(auth.role, 'OPERATE')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'verify_memory requires OPERATE permission level'
          });
          return;
        }
        const verResult = verifyMemoryItem(
          params?.key,
          auth.identity,
          params?.reason || 'Verified via Bridge API'
        );
        res.status(verResult.success ? 200 : 400).json(verResult);
        return;
      }

      case 'delete_memory': {
        if (!hasSufficientPermission(auth.role, 'OPERATE')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'delete_memory requires OPERATE permission level'
          });
          return;
        }
        const delResult = deleteOrArchiveMemory(params?.key, Boolean(params?.hardDelete));
        res.status(delResult.success ? 200 : 400).json(delResult);
        return;
      }

      case 'get_audit_trail': {
        const logs = getBridgeAuditLogs(params?.limit || 50);
        res.json({ success: true, count: logs.length, records: logs });
        return;
      }

      default:
        res.status(400).json({ success: false, error: `Unknown action: "${action}"` });
    }
  });

  return router;
}

// ==========================================
// 10. CONTROLLED CHAT INSPECT TOOLS & DISPATCHER
// ==========================================

export const ALLOWED_CHAT_INSPECT_TOOLS = [
  'larua_get_health',
  'larua_inspect_file',
  'larua_list_directory',
  'larua_get_diagnostics'
] as const;

export type AllowedChatInspectTool = typeof ALLOWED_CHAT_INSPECT_TOOLS[number];

export const CHAT_INSPECT_TOOL_DECLARATIONS = [
  {
    name: 'larua_get_health',
    description: 'Inspect Larua application health, uptime, memory, and bridge posture.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'larua_inspect_file',
    description: 'Read and inspect a permitted workspace file within the project boundary (up to 300KB). Restricted files like .env or secrets are blocked.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: {
          type: 'STRING',
          description: 'Relative path to file, e.g. "package.json" or "src/App.tsx"'
        }
      },
      required: ['path']
    }
  },
  {
    name: 'larua_list_directory',
    description: 'List contents of a directory in the workspace, with sizes and directory flags.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: {
          type: 'STRING',
          description: 'Relative directory path, e.g. "." or "src"'
        }
      }
    }
  },
  {
    name: 'larua_get_diagnostics',
    description: 'Retrieve runtime diagnostics including process uptime, CPU, and V8 heap memory usage.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  }
];

export async function dispatchChatInspectTool(
  toolName: string,
  rawArgs: any,
  options?: { customRoot?: string }
): Promise<{ success: boolean; data?: any; error?: string }> {
  // 1. Strictly enforce read-only INSPECT allowlist server-side
  if (!toolName || typeof toolName !== 'string' || !ALLOWED_CHAT_INSPECT_TOOLS.includes(toolName as any)) {
    logBridgeAudit({
      clientIdentity: 'chat_model',
      clientIp: 'internal',
      requestedOperation: `CHAT_TOOL [${toolName}]`,
      requiredPermission: 'INSPECT',
      clientPermission: 'INSPECT',
      decision: 'DENIED',
      denialReason: `Unauthorized or privileged tool call: "${toolName}". The chat model is restricted to read-only INSPECT operations.`,
      details: { toolName, rawArgs },
      durationMs: 0,
      success: false
    });
    return {
      success: false,
      error: `PERMISSION_DENIED: Chat model cannot invoke privileged or unapproved tool "${toolName}". Operations like file modifications, restore, and command execution require external human administrator approval.`
    };
  }

  // 2. Validate arguments and execute
  const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : {};
  const startTime = Date.now();

  try {
    switch (toolName) {
      case 'larua_get_health': {
        const state = getSelfState();
        const mem = process.memoryUsage();
        const data = {
          status: 'operational',
          uptimeSec: Math.round(process.uptime()),
          posture: state.posture,
          memory: {
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024)
          },
          permissionMode: 'INSPECT_READ_ONLY'
        };
        logBridgeAudit({
          clientIdentity: 'chat_model',
          clientIp: 'internal',
          requestedOperation: 'CHAT_TOOL [larua_get_health]',
          requiredPermission: 'INSPECT',
          clientPermission: 'INSPECT',
          decision: 'GRANTED',
          details: {},
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data };
      }

      case 'larua_inspect_file': {
        const filePath = args.path;
        if (!filePath || typeof filePath !== 'string' || filePath.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "path" must be a non-empty string' };
        }
        if (filePath.includes('\0')) {
          return { success: false, error: 'INVALID_ARGUMENTS: Path contains illegal null byte' };
        }
        const outcome = safelyInspectWorkspaceFile(filePath, options?.customRoot);
        logBridgeAudit({
          clientIdentity: 'chat_model',
          clientIp: 'internal',
          requestedOperation: `CHAT_TOOL [larua_inspect_file] (${filePath})`,
          requiredPermission: 'INSPECT',
          clientPermission: 'INSPECT',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { path: filePath },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });
        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to inspect file' };
        }
        return {
          success: true,
          data: {
            path: outcome.path,
            lines: outcome.lines,
            sha256: outcome.sha256,
            content: outcome.content
          }
        };
      }

      case 'larua_list_directory': {
        const dirPath = typeof args.path === 'string' ? args.path : '.';
        if (dirPath.includes('\0')) {
          return { success: false, error: 'INVALID_ARGUMENTS: Path contains illegal null byte' };
        }
        const outcome = safelyListWorkspaceDirectory(dirPath, options?.customRoot);
        logBridgeAudit({
          clientIdentity: 'chat_model',
          clientIp: 'internal',
          requestedOperation: `CHAT_TOOL [larua_list_directory] (${dirPath})`,
          requiredPermission: 'INSPECT',
          clientPermission: 'INSPECT',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { dir: dirPath },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });
        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to list directory' };
        }
        return { success: true, data: outcome };
      }

      case 'larua_get_diagnostics': {
        const mem = process.memoryUsage();
        const cpu = process.cpuUsage();
        const state = getSelfState();
        const data = {
          uptimeSec: Math.round(process.uptime()),
          pid: process.pid,
          nodeVersion: process.version,
          memory: {
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
            rssMB: Math.round(mem.rss / 1024 / 1024)
          },
          cpu: {
            userMs: Math.round(cpu.user / 1000),
            systemMs: Math.round(cpu.system / 1000)
          },
          posture: state.posture,
          activeBackupsCount: inMemoryBackups.size
        };
        logBridgeAudit({
          clientIdentity: 'chat_model',
          clientIp: 'internal',
          requestedOperation: 'CHAT_TOOL [larua_get_diagnostics]',
          requiredPermission: 'INSPECT',
          clientPermission: 'INSPECT',
          decision: 'GRANTED',
          details: {},
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data };
      }

      default:
        return { success: false, error: `PERMISSION_DENIED: Tool "${toolName}" is not permitted` };
    }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Tool execution encountered an exception' };
  }
}

// ==========================================
// 11. AUTONOMOUS AGENT TOOLS & DISPATCHER (INSPECT + OPERATE)
// ==========================================

export const ALLOWED_CHAT_AUTONOMY_TOOLS = [
  // INSPECT tier
  'larua_get_health',
  'larua_inspect_file',
  'larua_list_directory',
  'larua_get_diagnostics',
  'larua_search_memory',
  // OPERATE tier
  'larua_write_file',
  'larua_delete_file',
  'larua_move_file',
  'larua_restore_file',
  'larua_run_command',
  'larua_record_memory',
  'larua_verify_memory',
  'larua_delete_memory'
] as const;

export type AllowedChatAutonomyTool = typeof ALLOWED_CHAT_AUTONOMY_TOOLS[number];

export const CHAT_AUTONOMOUS_TOOL_DECLARATIONS = [
  {
    name: 'larua_get_health',
    description: 'Inspect Larua application health, uptime, memory, and bridge posture.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'larua_inspect_file',
    description: 'Read and inspect a permitted workspace file within the project boundary (up to 300KB). Restricted files like .env or secrets are blocked.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: {
          type: 'STRING',
          description: 'Relative path to file, e.g. "package.json" or "src/App.tsx"'
        }
      },
      required: ['path']
    }
  },
  {
    name: 'larua_list_directory',
    description: 'List contents of a directory in the workspace, with sizes and directory flags.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: {
          type: 'STRING',
          description: 'Relative directory path, e.g. "." or "src"'
        }
      }
    }
  },
  {
    name: 'larua_get_diagnostics',
    description: 'Retrieve runtime diagnostics including process uptime, CPU, and V8 heap memory usage.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'larua_write_file',
    description: 'Create or edit an authorized workspace file. Automatically creates an atomic backup before modification and enforces strict workspace containment.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: {
          type: 'STRING',
          description: 'Relative path of file to create or edit, e.g. "src/components/MyWidget.tsx"'
        },
        content: {
          type: 'STRING',
          description: 'The complete content to write into the target file.'
        },
        explicitApproval: {
          type: 'BOOLEAN',
          description: 'Set to true only if modifying critical root files (server.ts, package.json, etc.).'
        }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'larua_delete_file',
    description: 'Delete an authorized workspace file. Automatically takes a pre-deletion backup so the file can be restored if needed.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: {
          type: 'STRING',
          description: 'Relative path of file to delete.'
        },
        explicitApproval: {
          type: 'BOOLEAN',
          description: 'Set to true only if deleting critical root system files.'
        }
      },
      required: ['path']
    }
  },
  {
    name: 'larua_move_file',
    description: 'Move or rename an authorized file within the workspace boundary.',
    parameters: {
      type: 'OBJECT',
      properties: {
        source: {
          type: 'STRING',
          description: 'Relative path of source file.'
        },
        destination: {
          type: 'STRING',
          description: 'Relative path of target destination.'
        }
      },
      required: ['source', 'destination']
    }
  },
  {
    name: 'larua_restore_file',
    description: 'Restore a workspace file to its previous state using a backup snapshot ID created during a write or delete operation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        backupId: {
          type: 'STRING',
          description: 'The backup snapshot ID, e.g. "bk_1729..."'
        }
      },
      required: ['backupId']
    }
  },
  {
    name: 'larua_run_command',
    description: 'Execute an approved development command without shell interpolation (e.g. "test", "lint", "build", "git-status", "diagnostics"). Returns stdout, stderr, and exit code.',
    parameters: {
      type: 'OBJECT',
      properties: {
        command: {
          type: 'STRING',
          description: 'Approved command identifier: "test", "lint", "build", "git-status", or "diagnostics".'
        },
        timeoutMs: {
          type: 'INTEGER',
          description: 'Optional execution timeout in milliseconds (max 60000ms).'
        }
      },
      required: ['command']
    }
  },
  {
    name: 'larua_record_memory',
    description: 'Deliberately persist an epistemic memory into the Unified Memory Vault (.sovereign_state/unified_memory.json) with provenance, confidence, and audit ledger tracking.',
    parameters: {
      type: 'OBJECT',
      properties: {
        type: {
          type: 'STRING',
          description: 'Epistemic type: "VERIFIED_FACT", "USER_STATEMENT", "PROJECT_DECISION", "UNFINISHED_TASK", "INFERENCE", or "UNCERTAIN".'
        },
        key: {
          type: 'STRING',
          description: 'Unique concise slug or identifier for this memory.'
        },
        content: {
          type: 'STRING',
          description: 'Detailed content or statement of the memory.'
        },
        confidence: {
          type: 'NUMBER',
          description: 'Confidence score from 0.0 to 1.0.'
        },
        tags: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Tags for categorical indexing and fast retrieval.'
        },
        pinned: {
          type: 'BOOLEAN',
          description: 'Whether this memory is pinned and exempt from recency decay.'
        }
      },
      required: ['type', 'key', 'content']
    }
  },
  {
    name: 'larua_search_memory',
    description: 'Deliberately query the Unified Memory Vault using keyword matching, token similarity, and epistemic authority weighting.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Search terms or natural language query.'
        },
        limit: {
          type: 'INTEGER',
          description: 'Maximum number of memories to return (default: 10).'
        },
        typeFilter: {
          type: 'STRING',
          description: 'Optional filter by epistemic type (e.g. "VERIFIED_FACT").'
        }
      }
    }
  },
  {
    name: 'larua_verify_memory',
    description: 'Promote an inference or hypothesis to a VERIFIED_FACT upon gathering empirical verification.',
    parameters: {
      type: 'OBJECT',
      properties: {
        key: {
          type: 'STRING',
          description: 'The memory key or ID to promote.'
        },
        reason: {
          type: 'STRING',
          description: 'The empirical justification or verification evidence.'
        }
      },
      required: ['key', 'reason']
    }
  },
  {
    name: 'larua_delete_memory',
    description: 'Archive or remove an obsolete or disproven memory item from the Unified Memory Vault.',
    parameters: {
      type: 'OBJECT',
      properties: {
        key: {
          type: 'STRING',
          description: 'The memory key or ID to archive or delete.'
        },
        hardDelete: {
          type: 'BOOLEAN',
          description: 'Set to true for permanent removal; false for soft archiving.'
        }
      },
      required: ['key']
    }
  }
];

export async function dispatchChatAutonomyTool(
  toolName: string,
  rawArgs: any,
  options?: { customRoot?: string }
): Promise<{ success: boolean; data?: any; error?: string }> {
  const startTime = Date.now();
  const clientIdentity = 'autonomous_agent';
  const clientIp = 'internal';

  // 1. Strictly validate tool allowlist server-side
  if (!toolName || typeof toolName !== 'string' || !ALLOWED_CHAT_AUTONOMY_TOOLS.includes(toolName as any)) {
    logBridgeAudit({
      clientIdentity,
      clientIp,
      requestedOperation: `AUTONOMOUS_TOOL [${toolName}]`,
      requiredPermission: 'OPERATE',
      clientPermission: 'OPERATE',
      decision: 'DENIED',
      denialReason: `Unauthorized or privileged tool call: "${toolName}". Administrative actions and arbitrary commands are strictly outside model authority.`,
      details: { toolName, rawArgs },
      durationMs: 0,
      success: false
    });
    return {
      success: false,
      error: `PERMISSION_DENIED: Autonomous agent cannot invoke unapproved tool "${toolName}". Administrative actions such as credential management and unapproved commands require human administrator authorization.`
    };
  }

  const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : {};

  try {
    switch (toolName) {
      // --- INSPECT TIER ---
      case 'larua_get_health': {
        const state = getSelfState();
        const mem = process.memoryUsage();
        const data = {
          status: 'operational',
          uptimeSec: Math.round(process.uptime()),
          posture: state.posture,
          memory: {
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024)
          },
          permissionMode: 'STANDING_INSPECT_OPERATE'
        };
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: 'AUTONOMOUS_TOOL [larua_get_health]',
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: {},
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data };
      }

      case 'larua_inspect_file': {
        const filePath = args.path;
        if (!filePath || typeof filePath !== 'string' || filePath.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "path" must be a non-empty string' };
        }
        if (filePath.includes('\0')) {
          return { success: false, error: 'INVALID_ARGUMENTS: Path contains illegal null byte' };
        }
        const outcome = safelyInspectWorkspaceFile(filePath, options?.customRoot);
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_inspect_file] (${filePath})`,
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { path: filePath },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });
        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to inspect file' };
        }
        return {
          success: true,
          data: {
            path: outcome.path,
            lines: outcome.lines,
            sha256: outcome.sha256,
            content: outcome.content
          }
        };
      }

      case 'larua_list_directory': {
        const dirPath = typeof args.path === 'string' ? args.path : '.';
        if (dirPath.includes('\0')) {
          return { success: false, error: 'INVALID_ARGUMENTS: Path contains illegal null byte' };
        }
        const outcome = safelyListWorkspaceDirectory(dirPath, options?.customRoot);
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_list_directory] (${dirPath})`,
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { dir: dirPath },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });
        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to list directory' };
        }
        return { success: true, data: outcome };
      }

      case 'larua_get_diagnostics': {
        const mem = process.memoryUsage();
        const cpu = process.cpuUsage();
        const state = getSelfState();
        const data = {
          uptimeSec: Math.round(process.uptime()),
          pid: process.pid,
          nodeVersion: process.version,
          memory: {
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024),
            rssMB: Math.round(mem.rss / 1024 / 1024)
          },
          cpu: {
            userMs: Math.round(cpu.user / 1000),
            systemMs: Math.round(cpu.system / 1000)
          },
          posture: state.posture,
          activeBackupsCount: inMemoryBackups.size
        };
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: 'AUTONOMOUS_TOOL [larua_get_diagnostics]',
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: {},
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data };
      }

      case 'larua_search_memory': {
        const query = typeof args.query === 'string' ? args.query : '';
        const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, args.limit), 50) : 10;
        const typeFilter = typeof args.typeFilter === 'string' ? (args.typeFilter as MemoryType) : undefined;

        const results = searchMemories({ query, limit, types: typeFilter ? [typeFilter] : undefined });
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_search_memory] ("${query}")`,
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { query, count: results.length },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: { count: results.length, results } };
      }

      // --- OPERATE TIER: WORKSPACE FILES ---
      case 'larua_write_file': {
        const filePath = args.path;
        const content = args.content;
        const explicitApproval = Boolean(args.explicitApproval);

        if (!filePath || typeof filePath !== 'string' || filePath.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "path" must be a non-empty string' };
        }
        if (typeof content !== 'string') {
          return { success: false, error: 'INVALID_ARGUMENTS: "content" must be a string' };
        }
        if (filePath.includes('\0')) {
          return { success: false, error: 'INVALID_ARGUMENTS: Path contains illegal null byte' };
        }

        const outcome = safelyAdministerWorkspaceFile({
          target: filePath,
          content,
          explicitApproval,
          customRoot: options?.customRoot
        });

        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_write_file] (${filePath})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { path: filePath, backupId: outcome.backupId, bytesWritten: outcome.bytesWritten },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });

        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to write file' };
        }

        return {
          success: true,
          data: {
            path: outcome.path,
            backupId: outcome.backupId,
            bytesWritten: outcome.bytesWritten,
            linesWritten: outcome.linesWritten,
            newSha256: outcome.newSha256
          }
        };
      }

      case 'larua_delete_file': {
        const filePath = args.path;
        const explicitApproval = Boolean(args.explicitApproval);

        if (!filePath || typeof filePath !== 'string' || filePath.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "path" must be a non-empty string' };
        }
        if (filePath.includes('\0')) {
          return { success: false, error: 'INVALID_ARGUMENTS: Path contains illegal null byte' };
        }

        const outcome = safelyDeleteWorkspaceFile({
          target: filePath,
          explicitApproval,
          customRoot: options?.customRoot
        });

        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_delete_file] (${filePath})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { path: filePath, backupId: outcome.backupId },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });

        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to delete file' };
        }

        return {
          success: true,
          data: {
            path: outcome.path,
            backupId: outcome.backupId,
            deletedSha256: outcome.deletedSha256
          }
        };
      }

      case 'larua_move_file': {
        const source = args.source;
        const destination = args.destination;

        if (!source || typeof source !== 'string' || !destination || typeof destination !== 'string') {
          return { success: false, error: 'INVALID_ARGUMENTS: "source" and "destination" must be non-empty strings' };
        }
        if (source.includes('\0') || destination.includes('\0')) {
          return { success: false, error: 'INVALID_ARGUMENTS: Path contains illegal null byte' };
        }

        const outcome = safelyMoveWorkspaceFile({
          source,
          destination,
          customRoot: options?.customRoot
        });

        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_move_file] (${source} -> ${destination})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { source, destination, backupId: outcome.backupId },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });

        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to move file' };
        }

        return { success: true, data: outcome };
      }

      case 'larua_restore_file': {
        const backupId = args.backupId;
        if (!backupId || typeof backupId !== 'string') {
          return { success: false, error: 'INVALID_ARGUMENTS: "backupId" is required' };
        }

        const outcome = safelyRestoreWorkspaceFile(backupId, options?.customRoot);
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_restore_file] (${backupId})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { backupId },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });

        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to restore file' };
        }

        return { success: true, data: outcome };
      }

      // --- OPERATE TIER: COMMANDS ---
      case 'larua_run_command': {
        const command = args.command;
        const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;

        if (!command || typeof command !== 'string') {
          return { success: false, error: 'INVALID_ARGUMENTS: "command" must be specified' };
        }

        if (!APPROVED_COMMAND_REGISTRY[command]) {
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `AUTONOMOUS_TOOL [larua_run_command] [${command}]`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'DENIED',
            denialReason: `Command "${command}" is not in approved allowlist`,
            details: { command },
            durationMs: Date.now() - startTime,
            success: false
          });
          return {
            success: false,
            error: `DISALLOWED_COMMAND: Command "${command}" is not approved. Permitted commands: ${Object.keys(APPROVED_COMMAND_REGISTRY).join(', ')}`
          };
        }

        const execResult = await executeApprovedBridgeCommand(command, timeoutMs);
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_run_command] [${command}]`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { command, exitCode: execResult.exitCode },
          durationMs: execResult.durationMs,
          success: execResult.success
        });

        return { success: true, data: execResult };
      }

      // --- OPERATE TIER: DELIBERATE EPISTEMIC MEMORY ---
      case 'larua_record_memory': {
        const type = args.type;
        const key = args.key;
        const content = args.content;
        const confidence = typeof args.confidence === 'number' ? Math.max(0, Math.min(1, args.confidence)) : 0.95;
        const tags = Array.isArray(args.tags) ? args.tags.map(String) : ['autonomous_agent'];
        const pinned = Boolean(args.pinned);

        const VALID_TYPES: MemoryType[] = [
          'VERIFIED_FACT',
          'USER_STATEMENT',
          'PROJECT_DECISION',
          'UNFINISHED_TASK',
          'INFERENCE',
          'UNCERTAIN'
        ];

        if (!type || !VALID_TYPES.includes(type as any)) {
          return {
            success: false,
            error: `INVALID_ARGUMENTS: "type" must be one of: ${VALID_TYPES.join(', ')}`
          };
        }
        if (!key || typeof key !== 'string' || key.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "key" must be a non-empty string' };
        }
        if (!content || typeof content !== 'string' || content.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "content" must be a non-empty string' };
        }

        const outcome = recordUnifiedMemory({
          type: type as MemoryType,
          key: key.trim(),
          content: content.trim(),
          confidence,
          provenance: {
            source: 'Autonomous Agent Deliberate Operation',
            sourceType: 'tool',
            context: 'Deliberately recorded via larua_record_memory'
          },
          tags,
          pinned
        });

        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_record_memory] (${key})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { key, type, action: outcome.action },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });

        return { success: true, data: outcome };
      }

      case 'larua_verify_memory': {
        const key = args.key;
        const reason = args.reason;

        if (!key || typeof key !== 'string' || key.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "key" must be a non-empty string' };
        }
        if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "reason" must be a non-empty string' };
        }

        const outcome = verifyMemoryItem(key.trim(), 'Autonomous Agent Verified', reason.trim());

        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_verify_memory] (${key})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { key, reason },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });

        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to verify memory item' };
        }

        return { success: true, data: outcome };
      }

      case 'larua_delete_memory': {
        const key = args.key;
        const hardDelete = Boolean(args.hardDelete);

        if (!key || typeof key !== 'string' || key.trim().length === 0) {
          return { success: false, error: 'INVALID_ARGUMENTS: "key" must be a non-empty string' };
        }

        const outcome = deleteOrArchiveMemory(key.trim(), hardDelete);

        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_delete_memory] (${key})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: outcome.success ? 'GRANTED' : 'DENIED',
          denialReason: outcome.error,
          details: { key, hardDelete },
          durationMs: Date.now() - startTime,
          success: outcome.success
        });

        if (!outcome.success) {
          return { success: false, error: outcome.error || 'Failed to delete/archive memory item' };
        }

        return { success: true, data: outcome };
      }

      default:
        return { success: false, error: `PERMISSION_DENIED: Tool "${toolName}" is not permitted` };
    }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Tool execution encountered an exception' };
  }
}
