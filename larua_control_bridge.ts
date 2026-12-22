import { Router, Request, Response, NextFunction } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { getSelfState } from './sovereign_spine.js';
import {
  recordUnifiedMemory,
  searchMemories,
  searchUnifiedAndCenturyMemories,
  verifyMemoryItem,
  deleteOrArchiveMemory
} from './larua_memory_engine.js';
import { AuthorizationScope, MemoryType } from './src/types.js';
import {
  evaluateProposedFileOperation,
  isFilesystemMutationAllowed,
  recordHardenedBackup,
  stageRestoreFile,
  verifyHardenedBackup,
  getDefenseState,
  auditBackupStoreIntegrity,
  triggerContainment,
  resetDefenseStateToVerifiedNormal
} from './ransomware_defense_engine.js';
import { getActiveReasoningEngineId, listReasoningEngines } from './swappable_engine.js';
import {
  getLastGeminiProviderStatus,
  getQuotaRemainingCooldownSec,
  isGeminiQuotaExhausted
} from './gemini_quota_guard.js';
import { evaluateToolExecutionPolicy } from './permission_policy_evaluator.js';
import { gateFileWriteWithNightwatch } from './nightwatch/integration.js';

function buildLlmRuntimeDiagnosticSummary() {
  const activeEngineId = getActiveReasoningEngineId();
  const engines = listReasoningEngines();
  let activeModelName: string = activeEngineId;
  let fallbackOrder: string[] = [];
  let autoFallbackEnabled = true;
  let connectionHealth: Record<string, any> = {};
  let lastHealthCheckAt: string | undefined;

  try {
    const connPath = path.join(process.cwd(), '.sovereign_state', 'llm_connections.json');
    if (fs.existsSync(connPath)) {
      const parsed = JSON.parse(fs.readFileSync(connPath, 'utf8'));
      if (typeof parsed?.activeModelName === 'string' && parsed.activeModelName.trim()) {
        activeModelName = parsed.activeModelName.trim();
      }
      if (Array.isArray(parsed?.fallbackOrder)) fallbackOrder = parsed.fallbackOrder;
      if (typeof parsed?.autoFallbackEnabled === 'boolean') autoFallbackEnabled = parsed.autoFallbackEnabled;
      if (parsed?.health && typeof parsed.health === 'object') connectionHealth = parsed.health;
      if (typeof parsed?.lastHealthCheckAt === 'string') lastHealthCheckAt = parsed.lastHealthCheckAt;
    }
  } catch {
    // non-fatal
  }

  const activeHealth = connectionHealth[activeEngineId];
  const activeEngineDesc = engines.find((e) => e.id === activeEngineId);
  const activeProvider =
    activeEngineId === 'gemini-4-hydrogen' || activeEngineId === 'gemini-3.5-flash-lite'
      ? 'Google Gemini'
      : 'Larua Local Core';

  return {
    activeProvider,
    activeEngineId,
    activeModelName,
    connectionStatus: activeHealth?.status || (activeEngineDesc?.available ? 'configured' : 'unavailable'),
    connectionStatusReason: activeHealth?.statusReason || activeEngineDesc?.availabilityReason,
    lastHealthCheckAt,
    quotaCooldownActive: isGeminiQuotaExhausted(),
    quotaCooldownRemainingSec: getQuotaRemainingCooldownSec(),
    lastGeminiProviderStatus: getLastGeminiProviderStatus(),
    fallbackOrder,
    autoFallbackEnabled,
    engines: engines.map((e) => ({
      id: e.id,
      modelName: e.modelName,
      available: e.available,
      reason: e.availabilityReason,
      healthStatus: connectionHealth[e.id]?.status || (e.available ? 'ready' : 'unavailable')
    }))
  };
}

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
      fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2), { encoding: 'utf8', mode: 0o600 });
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
    fs.writeFileSync(TOKENS_FILE, JSON.stringify(tokens, null, 2), { encoding: 'utf8', mode: 0o600 });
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
  'git-diff': {
    binary: 'git',
    args: ['diff', '--stat'],
    timeoutMs: 10000,
    description: 'Show working tree diff summary'
  },
  'git-log': {
    binary: 'git',
    args: ['log', '-n', '15', '--oneline'],
    timeoutMs: 10000,
    description: 'Show recent git commit history'
  },
  'git-branch': {
    binary: 'git',
    args: ['branch', '-a'],
    timeoutMs: 10000,
    description: 'List local and remote git branches'
  },
  'typecheck': {
    binary: 'npx',
    args: ['tsc', '--noEmit'],
    timeoutMs: 45000,
    description: 'Run TypeScript compiler check without emitting files'
  },
  'npm-list': {
    binary: 'npm',
    args: ['ls', '--depth=0'],
    timeoutMs: 20000,
    description: 'List installed top-level npm dependencies'
  },
  'node-version': {
    binary: 'node',
    args: ['-v'],
    timeoutMs: 5000,
    description: 'Check active Node.js runtime version'
  },
  'disk-usage': {
    binary: 'df',
    args: ['-h', '.'],
    timeoutMs: 5000,
    description: 'Check available workspace disk capacity'
  },
  'env-check': {
    binary: 'node',
    args: [
      '-e',
      'console.log(JSON.stringify({ nodeEnv: process.env.NODE_ENV || null, hasGeminiKey: Boolean((process.env.GEMINI_API_KEY || "").trim()), hasOwnerPasscode: Boolean((process.env.LARUA_OWNER_PASSCODE || "").trim()) }))'
    ],
    timeoutMs: 5000,
    description: 'Check boolean presence of runtime capabilities without revealing secret values'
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
  const effectiveTimeout = Math.min(customTimeout || config.timeoutMs, 120000);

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
export type {
  WorkspaceTargetClassification,
  WorkspaceFileInspectionResult,
  WorkspaceDirectoryListingResult,
  DatabaseStructuralInspection
} from './workspace_inspection_policy.js';

export {
  classifyWorkspaceTarget,
  isProtectedSecretTarget,
  isSensitiveTarget,
  getSecretStoreDenialDetails,
  inspectDatabaseStructurally,
  safelyInspectWorkspaceFile,
  safelyListWorkspaceDirectory,
  getDatabaseDiagnostics
} from './workspace_inspection_policy.js';

import {
  safelyInspectWorkspaceFile,
  safelyListWorkspaceDirectory,
  isSensitiveTarget,
  getDatabaseDiagnostics
} from './workspace_inspection_policy.js';

/** @deprecated Superseded by content-aware policies in workspace_inspection_policy.ts (isProtectedSecretTarget / classifyWorkspaceTarget). */
export const SENSITIVE_FILENAME_PATTERNS = [
  /^\.env($|\..+)/i,
  /id_rsa/i,
  /id_ed25519/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /bridge_tokens\.json$/i,
  /owner_auth\.json$/i,
  /owner_sessions\.json$/i,
  /(^|\/)\.git(\/|$)/i
];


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

    const nwFileGate = gateFileWriteWithNightwatch({
      targetPath: relPath,
      operation: 'write',
      customBaseDir: customRoot ? path.join(customRoot, '.sovereign_state') : undefined
    });
    if (!nwFileGate.allowed) {
      return { success: false, error: nwFileGate.reason || 'Blocked by Nightwatch file_write freeze' };
    }

    // Evaluate proposed write with behavioral ransomware defense engine
    const defenseEval = evaluateProposedFileOperation({
      operation: 'write',
      targetPath: relPath,
      content,
      isTestContext: Boolean(customRoot)
    });
    if (!defenseEval.approved) {
      return { success: false, error: defenseEval.reason || 'Blocked by ransomware defense' };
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
      const targetBackupsDir = customRoot
        ? path.join(customRoot, '.sovereign_state', 'bridge_backups')
        : BACKUPS_DIR;
      if (!fs.existsSync(targetBackupsDir)) {
        try { fs.mkdirSync(targetBackupsDir, { recursive: true }); } catch {}
      }
      fs.writeFileSync(
        path.join(targetBackupsDir, `${backupId}.json`),
        JSON.stringify(backupSnapshot, null, 2),
        'utf8'
      );
      recordHardenedBackup(
        backupSnapshot,
        customRoot ? path.join(customRoot, '.sovereign_state') : undefined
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

    const storageRoot = customRoot ? path.join(customRoot, '.sovereign_state') : undefined;

    // CRIT-01: Enforce containment policy on restore operations as on other mutations
    const containmentCheck = isFilesystemMutationAllowed(storageRoot);
    if (!containmentCheck.allowed) {
      return { success: false, error: containmentCheck.reason };
    }

    // CRIT-01: Reject every restore for which manifest authenticity and backup integrity cannot be verified
    const manifestCheck = verifyHardenedBackup(backupId, storageRoot);
    if (!manifestCheck.valid || !manifestCheck.record || !manifestCheck.snapshot) {
      return {
        success: false,
        error: `Restore rejected: Backup integrity verification failed (${manifestCheck.error || 'Missing or invalid manifest entry'})`
      };
    }

    const record = manifestCheck.record;
    const snapshot = manifestCheck.snapshot;

    // CRIT-01: Verify snapshot identity and path binding
    if (snapshot.backupId !== backupId || record.backupId !== backupId) {
      return { success: false, error: 'Restore rejected: Backup ID mismatch between request and manifest' };
    }
    if (snapshot.targetPath !== record.targetPath) {
      return { success: false, error: 'Restore rejected: Target path mismatch between snapshot and manifest' };
    }

    // Stage restoration in isolated scratch space and verify digest before live modification
    const stageResult = stageRestoreFile(backupId, { customStoragePath: storageRoot, customRoot });
    if (!stageResult.success) {
      return { success: false, error: `Restore rejected: Staging verification failed (${stageResult.error})` };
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

    const relPath = path.relative(canonicalRoot, resolved);
    if (isSensitiveTarget(relPath)) {
      return { success: false, error: 'Access denied: Restoring sensitive credentials or system configs is prohibited' };
    }

    const dstParent = path.dirname(resolved);
    if (!fs.existsSync(dstParent)) {
      fs.mkdirSync(dstParent, { recursive: true });
    }
    const canonicalDstParent = fs.realpathSync(dstParent);
    if (canonicalDstParent !== canonicalRoot && !canonicalDstParent.startsWith(canonicalRoot + path.sep)) {
      return { success: false, error: 'Access denied: Destination directory resolves outside workspace boundary' };
    }

    // Inspect existing destination object for symlinks or collision threats
    let destExists = false;
    let destIsSymlink = false;
    try {
      const lstat = fs.lstatSync(resolved);
      destExists = true;
      destIsSymlink = lstat.isSymbolicLink();
    } catch {
      destExists = false;
    }

    if (destExists) {
      if (destIsSymlink) {
        // Inspect where the symlink points before modifying
        try {
          const canonicalDest = fs.realpathSync(resolved);
          if (canonicalDest !== canonicalRoot && !canonicalDest.startsWith(canonicalRoot + path.sep)) {
            return { success: false, error: 'Access denied: Destination symlink resolves outside workspace boundary' };
          }
          if (isSensitiveTarget(path.relative(canonicalRoot, canonicalDest))) {
            return { success: false, error: 'Access denied: Destination symlink targets sensitive path' };
          }
        } catch {
          // Dangling or broken symlink
        }
        // Safely unlink the symlink so restore never writes through an existing symlink
        fs.unlinkSync(resolved);
      } else {
        const stat = fs.statSync(resolved);
        if (stat.isDirectory()) {
          return { success: false, error: 'Cannot restore file onto an existing directory' };
        }
      }
    }

    if (snapshot.isNewFile) {
      if (fs.existsSync(resolved) || destIsSymlink) {
        try {
          fs.unlinkSync(resolved);
        } catch {}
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

      // Safe atomic write via temporary file
      const tempFile = `${resolved}.rstmp.${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(tempFile, snapshot.originalContent, 'utf8');

      // Verify written hash matches record
      const sha256 = crypto.createHash('sha256').update(snapshot.originalContent).digest('hex');
      if (record.originalSha256 && sha256 !== record.originalSha256) {
        try { fs.unlinkSync(tempFile); } catch {}
        return { success: false, error: 'Integrity check failed: Written content digest mismatch' };
      }

      fs.renameSync(tempFile, resolved);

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

    const nwFileGate = gateFileWriteWithNightwatch({
      targetPath: relPath,
      operation: 'delete',
      customBaseDir: customRoot ? path.join(customRoot, '.sovereign_state') : undefined
    });
    if (!nwFileGate.allowed) {
      return { success: false, error: nwFileGate.reason || 'Blocked by Nightwatch file_write freeze' };
    }

    // Evaluate proposed deletion with behavioral ransomware defense engine
    const defenseEval = evaluateProposedFileOperation({
      operation: 'delete',
      targetPath: relPath,
      isTestContext: Boolean(customRoot)
    });
    if (!defenseEval.approved) {
      return { success: false, error: defenseEval.reason || 'Blocked by ransomware defense' };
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
      const targetBackupsDir = customRoot
        ? path.join(customRoot, '.sovereign_state', 'bridge_backups')
        : BACKUPS_DIR;
      if (!fs.existsSync(targetBackupsDir)) {
        try { fs.mkdirSync(targetBackupsDir, { recursive: true }); } catch {}
      }
      fs.writeFileSync(
        path.join(targetBackupsDir, `${backupId}.json`),
        JSON.stringify(backupSnapshot, null, 2),
        'utf8'
      );
      recordHardenedBackup(
        backupSnapshot,
        customRoot ? path.join(customRoot, '.sovereign_state') : undefined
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
  overwrite?: boolean;
}): {
  success: boolean;
  sourcePath?: string;
  destinationPath?: string;
  backupId?: string;
  error?: string;
} {
  const { source, destination, customRoot, overwrite } = params;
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

    // Evaluate proposed move with behavioral ransomware defense engine
    const defenseEval = evaluateProposedFileOperation({
      operation: 'move',
      targetPath: relSrc,
      destination: relDst,
      isTestContext: Boolean(customRoot)
    });
    if (!defenseEval.approved) {
      return { success: false, error: defenseEval.reason || 'Blocked by ransomware defense' };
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

    // Inspect destination object for existing files, symlinks, or directories
    let dstExists = false;
    let dstIsSymlink = false;
    try {
      const dstLstat = fs.lstatSync(resolvedDst);
      dstExists = true;
      dstIsSymlink = dstLstat.isSymbolicLink();
    } catch {
      dstExists = false;
    }

    if (dstExists) {
      if (dstIsSymlink) {
        // Prevent moves that overwrite or follow unsafe destination symlinks
        try {
          const canonicalDst = fs.realpathSync(resolvedDst);
          if (canonicalDst !== canonicalRoot && !canonicalDst.startsWith(canonicalRoot + path.sep)) {
            return { success: false, error: 'Access denied: Destination symlink resolves outside workspace boundary' };
          }
          if (isSensitiveTarget(path.relative(canonicalRoot, canonicalDst))) {
            return { success: false, error: 'Access denied: Destination symlink targets sensitive path' };
          }
        } catch {
          // Dangling or broken symlink
        }

        if (!overwrite) {
          return { success: false, error: `Destination "${relDst}" already exists as a symlink. Collision prevented.` };
        }
        // Safely unlink symlink so rename does not follow the symlink target
        fs.unlinkSync(resolvedDst);
      } else {
        const stat = fs.statSync(resolvedDst);
        if (stat.isDirectory()) {
          return { success: false, error: `Destination "${relDst}" is an existing directory. Cannot overwrite directory.` };
        }
        if (!overwrite) {
          return { success: false, error: `Destination file "${relDst}" already exists. Collision prevented.` };
        }
      }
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
                      enum: Object.keys(APPROVED_COMMAND_REGISTRY),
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
                        'get_audit_trail',
                        'bluetooth_status',
                        'bluetooth_execute'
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
      },
      '/bluetooth/status': {
        get: {
          summary: 'Inspect Android Bluetooth & BLE GATT Bridge Status (INSPECT)',
          description: 'List paired Android Bluetooth adapters, discovered BLE peripherals, cached GATT profiles, and recent Bluetooth jobs.',
          operationId: 'laruaGetBluetoothStatus',
          responses: {
            '200': { description: 'Bluetooth bridge status returned' }
          }
        }
      },
      '/bluetooth/devices/{address}': {
        get: {
          summary: 'Inspect Cached GATT Profile for Peripheral (INSPECT)',
          description: 'Retrieve discovered GATT services, characteristics, and decoded characteristic values for a Bluetooth device address.',
          operationId: 'laruaGetBluetoothDeviceProfile',
          parameters: [
            { name: 'address', in: 'path', required: true, schema: { type: 'string' }, description: 'Peripheral MAC address or Web Bluetooth ID' }
          ],
          responses: {
            '200': { description: 'Peripheral GATT profile returned' },
            '404': { description: 'Peripheral not found' }
          }
        }
      },
      '/bluetooth/execute': {
        post: {
          summary: 'Execute or Queue Android Bluetooth & GATT Operation (OPERATE)',
          description: 'Queue BLE scan, adapter status, GATT service discovery, or characteristic read/write for the paired Android companion.',
          operationId: 'laruaExecuteBluetooth',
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
                        'status',
                        'list_devices',
                        'gatt_profile',
                        'adapter_status',
                        'scan',
                        'discover_services',
                        'read_characteristic',
                        'write_characteristic'
                      ]
                    },
                    deviceId: { type: 'string' },
                    targetAddress: { type: 'string' },
                    serviceUuid: { type: 'string' },
                    characteristicUuid: { type: 'string' },
                    writeValueHex: { type: 'string' },
                    writeValueText: { type: 'string' },
                    scanDurationMs: { type: 'integer' },
                    nameFilter: { type: 'string' },
                    waitMs: { type: 'integer' }
                  },
                  required: ['action']
                }
              }
            }
          },
          responses: {
            '200': { description: 'Bluetooth operation queued or completed' },
            '400': { description: 'Validation error or Android companion not paired' }
          }
        }
      },
      '/incidents': {
        get: {
          summary: 'List Autonomous Recovery Incidents (INSPECT)',
          description: 'List captured runtime, server, and browser UI incidents along with investigation notes, routine verification results, and external handoff status.',
          operationId: 'laruaListRecoveryIncidents',
          parameters: [
            { name: 'status', in: 'query', schema: { type: 'string' }, description: 'Optional incident status filter' },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 }, description: 'Max incidents returned' }
          ],
          responses: {
            '200': { description: 'Incidents returned successfully' }
          }
        }
      },
      '/incidents/{id}': {
        get: {
          summary: 'Inspect Specific Recovery Incident (INSPECT)',
          operationId: 'laruaGetRecoveryIncident',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Incident ID' }
          ],
          responses: {
            '200': { description: 'Incident details' },
            '404': { description: 'Incident not found' }
          }
        }
      },
      '/incidents/{id}/patch': {
        post: {
          summary: 'Submit & Verify Engineering Patch for Incident (OPERATE)',
          description: 'Receives proposed file patches for an open incident, validates workspace & security boundaries, snapshots backups, verifies with compiler/tests, and automatically rolls back on regression.',
          operationId: 'laruaApplyIncidentPatch',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Incident ID' }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    patchSummary: { type: 'string' },
                    filePatches: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          path: { type: 'string' },
                          content: { type: 'string' },
                          summary: { type: 'string' }
                        },
                        required: ['path', 'content']
                      }
                    },
                    verificationCommand: {
                      type: 'object',
                      properties: {
                        command: { type: 'string' },
                        args: { type: 'array', items: { type: 'string' } }
                      }
                    },
                    explicitApproval: { type: 'boolean' }
                  },
                  required: ['filePatches']
                }
              }
            }
          },
          responses: {
            '200': { description: 'Patch applied, verified, and retained' },
            '403': { description: 'Blocked by security boundary or missing ADMINISTER approval' },
            '422': { description: 'Patch failed verification and was automatically rolled back' }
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
    },
    {
      type: 'function',
      function: {
        name: 'analyze_internet_image',
        description: 'Perform visual inspection, object detection, OCR, and diagram analysis on an internet image URL.',
        parameters: {
          type: 'object',
          properties: {
            imageUrl: { type: 'string', description: 'HTTP/HTTPS URL of the internet image' },
            customPrompt: { type: 'string', description: 'Optional specific visual analysis instructions' }
          },
          required: ['imageUrl']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'analyze_internet_video',
        description: 'Perform temporal video analysis, keyframe scene breakdown, and transcript extraction on an internet video URL.',
        parameters: {
          type: 'object',
          properties: {
            videoUrl: { type: 'string', description: 'HTTP/HTTPS URL of the internet video stream or page' },
            customPrompt: { type: 'string', description: 'Optional specific temporal/video analysis prompt' }
          },
          required: ['videoUrl']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'extract_and_analyze_page_media',
        description: 'Crawl an internet web page, extract all embedded visual assets (images and videos), and perform parallel AI visual perception.',
        parameters: {
          type: 'object',
          properties: {
            pageUrl: { type: 'string', description: 'Target web page URL' },
            mediaType: { type: 'string', enum: ['all', 'images', 'videos'], description: 'Types of media to analyze' },
            maxItems: { type: 'number', description: 'Maximum media items to analyze (default 4)' }
          },
          required: ['pageUrl']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'larua_bluetooth_manage',
        description: 'Inspect or execute Android Bluetooth & BLE GATT operations through the paired Android phone companion bridge.',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: [
                'status',
                'list_devices',
                'gatt_profile',
                'adapter_status',
                'scan',
                'discover_services',
                'read_characteristic',
                'write_characteristic'
              ],
              description: 'Bluetooth bridge action'
            },
            deviceId: { type: 'string', description: 'Optional paired Android companion device ID' },
            targetAddress: { type: 'string', description: 'Bluetooth peripheral address or Web Bluetooth ID' },
            serviceUuid: { type: 'string', description: 'GATT service UUID' },
            characteristicUuid: { type: 'string', description: 'GATT characteristic UUID' },
            writeValueHex: { type: 'string', description: 'Hex bytes for characteristic write' },
            writeValueText: { type: 'string', description: 'UTF-8 string for characteristic write' },
            scanDurationMs: { type: 'integer', description: 'BLE scan duration in ms (1500-20000)' },
            nameFilter: { type: 'string', description: 'Optional device name substring filter' },
            waitMs: { type: 'integer', description: 'Optional wait window in ms for Android companion completion' }
          },
          required: ['action']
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
      tokenMasked:
        t.id === 'tok_env_admin'
          ? '[ENV_SECRET_REDACTED]'
          : t.token.length > 16
          ? t.token.slice(0, 6) + '••••' + t.token.slice(-4)
          : '••••••••',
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
      auditRecordsCount: auditLogRingBuffer.length,
      database: getDatabaseDiagnostics(),
      securityPolicy: {
        mode: 'CONTENT_AWARE_ACCESS_CONTROL',
        secretRedactionActive: true
      }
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
    const { source, destination, overwrite } = req.body || {};

    const result = safelyMoveWorkspaceFile({
      source,
      destination,
      overwrite: Boolean(overwrite)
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
            activeBackups: inMemoryBackups.size,
            database: getDatabaseDiagnostics(),
            securityPolicy: {
              mode: 'CONTENT_AWARE_ACCESS_CONTROL',
              secretRedactionActive: true
            }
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
          destination: params?.destination,
          overwrite: Boolean(params?.overwrite)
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

      case 'bluetooth_status': {
        const { getBluetoothBridgeStatus } = await import('./bluetooth_bridge.js');
        const btStatus = getBluetoothBridgeStatus();
        logBridgeAudit({
          clientIdentity: auth.identity,
          clientIp,
          requestedOperation: 'EXECUTE bluetooth_status',
          requiredPermission: 'INSPECT',
          clientPermission: auth.role,
          decision: 'GRANTED',
          details: {
            pairedAdapters: btStatus.pairedBluetoothDevicesCount,
            discoveredPeripherals: btStatus.discoveredPeripheralsCount
          },
          durationMs: 1,
          success: true
        });
        res.json({ success: true, ...btStatus });
        return;
      }

      case 'bluetooth_execute': {
        if (!hasSufficientPermission(auth.role, 'OPERATE')) {
          res.status(403).json({
            success: false,
            error: 'FORBIDDEN',
            message: 'bluetooth_execute requires OPERATE permission level'
          });
          return;
        }
        const btOutcome = await executeBluetoothBridgeOperation(params || {});
        logBridgeAudit({
          clientIdentity: auth.identity,
          clientIp,
          requestedOperation: `EXECUTE bluetooth_execute [${params?.action || 'unknown'}]`,
          requiredPermission: 'OPERATE',
          clientPermission: auth.role,
          decision: 'GRANTED',
          denialReason: btOutcome.error,
          details: {
            action: params?.action,
            targetAddress: params?.targetAddress,
            jobId: btOutcome.job?.id
          },
          durationMs: 1,
          success: btOutcome.success
        });
        res.status(btOutcome.statusCode).json(btOutcome.body);
        return;
      }

      default:
        res.status(400).json({ success: false, error: `Unknown action: "${action}"` });
    }
  });

  async function executeBluetoothBridgeOperation(
    rawInput: Record<string, any>,
    customBaseDir?: string
  ): Promise<{ statusCode: number; success: boolean; job?: any; error?: string; body: Record<string, any> }> {
    const {
      getBluetoothBridgeStatus,
      getBluetoothPeripheralProfile,
      queueBluetoothJob,
      waitForBluetoothJobCompletion
    } = await import('./bluetooth_bridge.js');
    const btAction = typeof rawInput.action === 'string' ? rawInput.action.trim() : '';
    if (btAction === 'status' || btAction === 'list_devices') {
      const status = getBluetoothBridgeStatus(customBaseDir);
      return { statusCode: 200, success: true, body: { success: true, ...status } };
    }
    if (btAction === 'gatt_profile') {
      const addr = typeof (rawInput.targetAddress || rawInput.address) === 'string'
        ? String(rawInput.targetAddress || rawInput.address).trim()
        : '';
      if (!addr) {
        return {
          statusCode: 400,
          success: false,
          error: 'targetAddress is required for gatt_profile',
          body: { success: false, error: 'INVALID_BT_ADDRESS', message: 'targetAddress is required for gatt_profile' }
        };
      }
      const profile = getBluetoothPeripheralProfile(addr, customBaseDir);
      if (!profile) {
        return {
          statusCode: 404,
          success: false,
          error: `Bluetooth peripheral not found: ${addr}`,
          body: { success: false, error: 'PERIPHERAL_NOT_FOUND', message: `No Bluetooth peripheral cached for "${addr}".` }
        };
      }
      return { statusCode: 200, success: true, body: { success: true, device: profile } };
    }

    const queued = queueBluetoothJob(
      {
        action: btAction as any,
        deviceId: typeof rawInput.deviceId === 'string' ? rawInput.deviceId : undefined,
        targetAddress: typeof rawInput.targetAddress === 'string' ? rawInput.targetAddress : undefined,
        serviceUuid: typeof rawInput.serviceUuid === 'string' ? rawInput.serviceUuid : undefined,
        characteristicUuid:
          typeof rawInput.characteristicUuid === 'string' ? rawInput.characteristicUuid : undefined,
        writeValueHex: typeof rawInput.writeValueHex === 'string' ? rawInput.writeValueHex : undefined,
        writeValueText: typeof rawInput.writeValueText === 'string' ? rawInput.writeValueText : undefined,
        scanDurationMs: typeof rawInput.scanDurationMs === 'number' ? rawInput.scanDurationMs : undefined,
        nameFilter: typeof rawInput.nameFilter === 'string' ? rawInput.nameFilter : undefined
      },
      customBaseDir
    );
    if (!queued.success || !queued.job) {
      return {
        statusCode: 400,
        success: false,
        error: queued.error,
        body: { success: false, errorCode: queued.errorCode, error: queued.error || 'Failed to queue Bluetooth job' }
      };
    }

    const waitMs =
      typeof rawInput.waitMs === 'number' && Number.isFinite(rawInput.waitMs)
        ? Math.max(0, Math.min(rawInput.waitMs, 15000))
        : 0;
    const job =
      waitMs > 0 ? (await waitForBluetoothJobCompletion(queued.job.id, waitMs, customBaseDir)) || queued.job : queued.job;

    return {
      statusCode: 200,
      success: true,
      job,
      body: {
        success: true,
        queued: true,
        job
      }
    };
  }

  // 14. Ransomware Defense Telemetry & Status
  router.get('/defense/status', enforceRole('INSPECT'), (_req: Request, res: Response) => {
    res.json({ success: true, ...getDefenseState() });
  });

  // 15. Backup Store Cryptographic Integrity Audit
  router.get('/defense/audit-backups', enforceRole('INSPECT'), (_req: Request, res: Response) => {
    const audit = auditBackupStoreIntegrity();
    res.json({ success: true, ...audit });
  });

  // 16. Manual Emergency Containment
  router.post('/defense/contain', enforceRole('OPERATE'), (req: Request, res: Response) => {
    const reason = req.body?.reason || 'Operator manually initiated emergency containment';
    const state = triggerContainment(reason, ['OPERATOR_INITIATED']);
    res.json({ success: true, state });
  });

  // 17. Operator Verified Normal Recovery Reset
  router.post('/defense/reset', enforceRole('ADMINISTER'), (req: Request, res: Response) => {
    const confirmation = req.body?.confirmation;
    const outcome = resetDefenseStateToVerifiedNormal(confirmation);
    res.status(outcome.success ? 200 : 400).json(outcome);
  });

  // 18. Bluetooth & BLE GATT Companion Bridge Routes
  router.get('/bluetooth/status', enforceRole('INSPECT'), async (req: Request, res: Response) => {
    const { getBluetoothBridgeStatus } = await import('./bluetooth_bridge.js');
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const btStatus = getBluetoothBridgeStatus();
    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'GET /bluetooth/status',
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: 'GRANTED',
      details: {
        pairedAdapters: btStatus.pairedBluetoothDevicesCount,
        discoveredPeripherals: btStatus.discoveredPeripheralsCount
      },
      durationMs: 1,
      success: true
    });
    res.json({ success: true, ...btStatus });
  });

  router.get('/bluetooth/devices/:address', enforceRole('INSPECT'), async (req: Request, res: Response) => {
    const { getBluetoothPeripheralProfile } = await import('./bluetooth_bridge.js');
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const profile = getBluetoothPeripheralProfile(req.params.address);
    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: `GET /bluetooth/devices/${req.params.address}`,
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: 'GRANTED',
      denialReason: profile ? undefined : 'PERIPHERAL_NOT_FOUND',
      details: { address: req.params.address },
      durationMs: 1,
      success: Boolean(profile)
    });
    if (!profile) {
      res.status(404).json({
        success: false,
        error: 'PERIPHERAL_NOT_FOUND',
        message: `No Bluetooth peripheral cached for "${req.params.address}".`
      });
      return;
    }
    res.json({ success: true, device: profile });
  });

  router.post('/bluetooth/execute', enforceRole('OPERATE'), async (req: Request, res: Response) => {
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const outcome = await executeBluetoothBridgeOperation(req.body || {});
    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: `POST /bluetooth/execute [${req.body?.action || 'unknown'}]`,
      requiredPermission: 'OPERATE',
      clientPermission: auth.role,
      decision: 'GRANTED',
      denialReason: outcome.error,
      details: {
        action: req.body?.action,
        targetAddress: req.body?.targetAddress,
        jobId: outcome.job?.id
      },
      durationMs: Date.now() - startTime,
      success: outcome.success
    });
    res.status(outcome.statusCode).json(outcome.body);
  });

  // 19. Autonomous Recovery & Engineering Incident Bridge Routes
  router.get('/incidents', enforceRole('INSPECT'), async (req: Request, res: Response) => {
    const { listRecoveryIncidents } = await import('./error_handoff.js');
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const status = typeof req.query?.status === 'string' ? (req.query.status.trim() as any) : undefined;
    const limit = Math.max(1, Math.min(Number(req.query?.limit || 50), 200));
    const incidents = listRecoveryIncidents({ status, limit });
    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: 'GET /incidents',
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: 'GRANTED',
      details: { count: incidents.length, status: status || 'all' },
      durationMs: 1,
      success: true
    });
    res.json({
      success: true,
      count: incidents.length,
      engineeringEndpointConfigured: Boolean(String(process.env.LARUA_ENGINEERING_ENDPOINT_URL || '').trim()),
      incidents
    });
  });

  router.get('/incidents/:id', enforceRole('INSPECT'), async (req: Request, res: Response) => {
    const { getRecoveryIncidentById } = await import('./error_handoff.js');
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const incident = getRecoveryIncidentById(req.params.id);
    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: `GET /incidents/${req.params.id}`,
      requiredPermission: 'INSPECT',
      clientPermission: auth.role,
      decision: 'GRANTED',
      denialReason: incident ? undefined : 'INCIDENT_NOT_FOUND',
      details: { incidentId: req.params.id },
      durationMs: 1,
      success: Boolean(incident)
    });
    if (!incident) {
      res.status(404).json({
        success: false,
        error: 'INCIDENT_NOT_FOUND',
        message: `Recovery incident "${req.params.id}" not found.`
      });
      return;
    }
    res.json({ success: true, incident });
  });

  router.post('/incidents/:id/patch', enforceRole('OPERATE'), async (req: Request, res: Response) => {
    const { applyEngineeringPatchForIncident } = await import('./error_handoff.js');
    const auth = (req as any).bridgeAuth;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const startTime = Date.now();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const canApproveCritical = hasSufficientPermission(auth.role, 'ADMINISTER');

    const outcome = await applyEngineeringPatchForIncident({
      incidentId: req.params.id,
      actor: auth.identity,
      patchSummary: typeof body.patchSummary === 'string' ? body.patchSummary : `Bridge patch by ${auth.identity}`,
      filePatches: Array.isArray(body.filePatches) ? body.filePatches : [],
      verificationCommand:
        body.verificationCommand && typeof body.verificationCommand === 'object'
          ? body.verificationCommand
          : undefined,
      explicitApproval: Boolean(body.explicitApproval) && canApproveCritical
    });

    logBridgeAudit({
      clientIdentity: auth.identity,
      clientIp,
      requestedOperation: `POST /incidents/${req.params.id}/patch`,
      requiredPermission: 'OPERATE',
      clientPermission: auth.role,
      decision: outcome.statusCode === 403 ? 'DENIED' : 'GRANTED',
      denialReason: outcome.error,
      details: {
        incidentId: req.params.id,
        applied: outcome.applied,
        verified: outcome.verified,
        rolledBack: outcome.rolledBack
      },
      durationMs: Date.now() - startTime,
      success: outcome.success
    });

    res.status(outcome.statusCode).json(outcome);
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
    description: 'Inspect a workspace file within the project boundary (up to 1MB) with content-aware classification: source code, .env.example, and operational ledgers are readable with secret redaction; SQLite .db files return safe structural metadata, integrity checks, and truthful encryption counts; raw secret stores (.env, tokens, keys) are blocked and return safe metadata plus an authorized alternative.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: {
          type: 'STRING',
          description: 'Relative path to file, e.g. "package.json", ".env.example", or ".sovereign_state/century_memory.db"'
        }
      },
      required: ['path']
    }
  },
  {
    name: 'larua_list_directory',
    description: 'List contents of a directory in the workspace, with sizes, directory flags, and content-aware protection classifications.',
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
    description: 'Retrieve live runtime diagnostics including process uptime, CPU, V8 heap memory, Nightwatch defense state, Century Memory & KeyVault SQLite integrity/record/encryption counts, content-aware security policy rules, and boolean presence flags for configured environment secrets.',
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
): Promise<{
  success: boolean;
  data?: any;
  error?: string;
  restricted?: boolean;
  reason?: string;
  authorizedAlternative?: string;
  safeMetadata?: any;
}> {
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
      error: `PERMISSION_DENIED: Tool "${toolName}" is outside read-only INSPECT tool scope.`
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
          permissionMode: 'INSPECT_READ_ONLY',
          llmRuntime: buildLlmRuntimeDiagnosticSummary()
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
          return {
            success: false,
            error: outcome.error || 'Failed to inspect file',
            restricted: outcome.restricted,
            reason: outcome.reason,
            authorizedAlternative: outcome.authorizedAlternative,
            safeMetadata: outcome.safeMetadata
          };
        }
        return {
          success: true,
          data: {
            path: outcome.path,
            lines: outcome.lines,
            sha256: outcome.sha256,
            content: outcome.content,
            classification: outcome.classification,
            databaseInspection: outcome.databaseInspection,
            redactionCount: outcome.redactionCount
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
        const defenseInfo = getDefenseState();
        const baseDir = options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined;
        const dbDiag = getDatabaseDiagnostics(baseDir);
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
          activeBackupsCount: inMemoryBackups.size,
          defense: {
            state: defenseInfo.state,
            containmentActive: defenseInfo.containmentActive,
            canaryIntact: defenseInfo.canaryIntact
          },
          database: dbDiag,
          securityPolicy: {
            mode: 'CONTENT_AWARE_ACCESS_CONTROL',
            secretRedactionActive: true,
            inspectionRules: {
              sourceCodeReadableWithSecretRedaction: true,
              configurationTemplatesReadable: true,
              stateLedgersReadableWithSecretRedaction: true,
              databaseDirectBinaryReadBlocked: true,
              databaseStructuralInspectionAllowed: true,
              secretStoresRawReadBlockedWithAlternative: true
            }
          },
          environmentSecrets: {
            geminiApiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
            laruaBridgeApiKeyConfigured: Boolean(process.env.LARUA_BRIDGE_API_KEY),
            ownerPasscodeConfigured: Boolean(process.env.LARUA_OWNER_PASSCODE),
            vapidConfigured: Boolean(process.env.VAPID_PRIVATE_KEY),
            telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN)
          },
          llmRuntime: buildLlmRuntimeDiagnosticSummary()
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
    description: 'Inspect a workspace file within the project boundary (up to 1MB) with content-aware classification: source code, .env.example, and operational ledgers are readable with secret redaction; SQLite .db files return safe structural metadata, integrity checks, and truthful encryption counts; raw secret stores (.env, tokens, keys) are blocked and return safe metadata plus an authorized alternative.',
    parameters: {
      type: 'OBJECT',
      properties: {
        path: {
          type: 'STRING',
          description: 'Relative path to file, e.g. "package.json", ".env.example", or ".sovereign_state/century_memory.db"'
        }
      },
      required: ['path']
    }
  },
  {
    name: 'larua_list_directory',
    description: 'List contents of a directory in the workspace, with sizes, directory flags, and content-aware protection classifications.',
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
    description: 'Retrieve live runtime diagnostics including process uptime, CPU, V8 heap memory, Nightwatch defense state, Century Memory & KeyVault SQLite integrity/record/encryption counts, content-aware security policy rules, and boolean presence flags for configured environment secrets.',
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
        },
        overwrite: {
          type: 'BOOLEAN',
          description: 'Optional explicit approval to overwrite destination if it already exists.'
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
    description: 'Execute an approved development command without shell interpolation (e.g. "test", "lint", "typecheck", "build", "git-status", "git-diff", "git-log", "git-branch", "npm-list", "node-version", "disk-usage", "env-check", "diagnostics"). Returns stdout, stderr, and exit code.',
    parameters: {
      type: 'OBJECT',
      properties: {
        command: {
          type: 'STRING',
          description: `Approved command identifier: ${Object.keys(APPROVED_COMMAND_REGISTRY).map((k) => `"${k}"`).join(', ')}.`
        },
        timeoutMs: {
          type: 'INTEGER',
          description: 'Optional execution timeout in milliseconds (max 120000ms).'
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
  options?: {
    customRoot?: string;
    customBaseDir?: string;
    authorizedByUser?: boolean;
    explicitStepApproval?: boolean;
    authorizedScope?: AuthorizationScope;
    autoConfirmSafeOutbound?: boolean;
    confirmedFinancialCommitment?: boolean;
    source?: string;
  }
): Promise<{
  success: boolean;
  data?: any;
  error?: string;
  restricted?: boolean;
  reason?: string;
  authorizedAlternative?: string;
  safeMetadata?: any;
}> {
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
      error: `PERMISSION_DENIED: Tool "${toolName}" is not in the permitted autonomous tool scope.`
    };
  }

  const args = (rawArgs && typeof rawArgs === 'object') ? rawArgs : {};
  const policyBaseDir =
    options?.customBaseDir ||
    (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
  const policyEval = evaluateToolExecutionPolicy({
    toolName,
    toolArgs: args,
    authorizedByUser: options?.authorizedByUser,
    explicitStepApproval: options?.explicitStepApproval,
    authorizedScope: options?.authorizedScope,
    autoConfirmSafeOutbound: options?.autoConfirmSafeOutbound,
    confirmedFinancialCommitment: options?.confirmedFinancialCommitment,
    source: options?.source || clientIdentity,
    customBaseDir: policyBaseDir
  });
  if (!policyEval.allowed) {
    logBridgeAudit({
      clientIdentity,
      clientIp,
      requestedOperation: `AUTONOMOUS_TOOL [${toolName}]`,
      requiredPermission: 'OPERATE',
      clientPermission: 'OPERATE',
      decision: 'DENIED',
      denialReason: policyEval.reason,
      details: { toolName, policyDecision: policyEval.decision, tier: policyEval.tier },
      durationMs: Date.now() - startTime,
      success: false
    });
    return {
      success: false,
      error:
        policyEval.decision === 'deny'
          ? `POLICY_DENIED: ${policyEval.reason}`
          : `APPROVAL_REQUIRED: ${policyEval.reason}`
    };
  }

  try {
    switch (toolName) {
      // --- INSPECT TIER ---
      case 'larua_get_health': {
        const state = getSelfState();
        const mem = process.memoryUsage();
        const defenseInfo = getDefenseState();
        const data = {
          status: defenseInfo.containmentActive ? 'contained' : 'operational',
          uptimeSec: Math.round(process.uptime()),
          posture: state.posture,
          memory: {
            heapUsedMB: Math.round(mem.heapUsed / 1024 / 1024),
            heapTotalMB: Math.round(mem.heapTotal / 1024 / 1024)
          },
          permissionMode: 'STANDING_INSPECT_OPERATE',
          defense: {
            state: defenseInfo.state,
            containmentActive: defenseInfo.containmentActive,
            canaryIntact: defenseInfo.canaryIntact,
            anomalousBurstCount: defenseInfo.anomalousBurstCount
          },
          llmRuntime: buildLlmRuntimeDiagnosticSummary()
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
          return {
            success: false,
            error: outcome.error || 'Failed to inspect file',
            restricted: outcome.restricted,
            reason: outcome.reason,
            authorizedAlternative: outcome.authorizedAlternative,
            safeMetadata: outcome.safeMetadata
          };
        }
        return {
          success: true,
          data: {
            path: outcome.path,
            lines: outcome.lines,
            sha256: outcome.sha256,
            content: outcome.content,
            classification: outcome.classification,
            databaseInspection: outcome.databaseInspection,
            redactionCount: outcome.redactionCount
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
        const defenseInfo = getDefenseState();
        const baseDir = options?.customBaseDir || (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const dbDiag = getDatabaseDiagnostics(baseDir);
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
          activeBackupsCount: inMemoryBackups.size,
          defense: {
            state: defenseInfo.state,
            containmentActive: defenseInfo.containmentActive,
            canaryIntact: defenseInfo.canaryIntact
          },
          database: dbDiag,
          securityPolicy: {
            mode: 'CONTENT_AWARE_ACCESS_CONTROL',
            secretRedactionActive: true,
            inspectionRules: {
              sourceCodeReadableWithSecretRedaction: true,
              configurationTemplatesReadable: true,
              stateLedgersReadableWithSecretRedaction: true,
              databaseDirectBinaryReadBlocked: true,
              databaseStructuralInspectionAllowed: true,
              secretStoresRawReadBlockedWithAlternative: true
            }
          },
          environmentSecrets: {
            geminiApiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
            laruaBridgeApiKeyConfigured: Boolean(process.env.LARUA_BRIDGE_API_KEY),
            ownerPasscodeConfigured: Boolean(process.env.LARUA_OWNER_PASSCODE),
            vapidConfigured: Boolean(process.env.VAPID_PRIVATE_KEY),
            telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN)
          },
          llmRuntime: buildLlmRuntimeDiagnosticSummary()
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
        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);

        const { results, centuryHits } = searchUnifiedAndCenturyMemories({
          query,
          limit,
          types: typeFilter ? [typeFilter] : undefined,
          customBaseDir
        });
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `AUTONOMOUS_TOOL [larua_search_memory] ("${query}")`,
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { query, count: results.length, centuryHitsCount: centuryHits.length },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: { count: results.length, results, centuryHits } };
      }

      // --- OPERATE TIER: WORKSPACE FILES ---
      case 'larua_write_file': {
        const filePath = args.path;
        const content = args.content;
        const explicitApproval = Boolean(args.explicitApproval || options?.explicitStepApproval);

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
        const explicitApproval = Boolean(args.explicitApproval || options?.explicitStepApproval);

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
          overwrite: Boolean(args.overwrite),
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

        if (!execResult.success) {
          return {
            success: false,
            error:
              execResult.stderr?.trim() ||
              (execResult as any).error ||
              `Command "${command}" failed with exit code ${execResult.exitCode}`,
            data: { ...execResult, recoverable: false }
          };
        }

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

        const effectiveBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);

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
          pinned,
          customBaseDir: effectiveBaseDir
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

        const effectiveBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const outcome = verifyMemoryItem(key.trim(), 'Autonomous Agent Verified', reason.trim(), {
          customBaseDir: effectiveBaseDir
        });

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

        const effectiveBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const outcome = deleteOrArchiveMemory(
          key.trim(),
          hardDelete,
          hardDelete ? 'Explicit operator hard deletion' : 'Archived by operator',
          'User',
          { customBaseDir: effectiveBaseDir }
        );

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

// ==========================================
// 12. COMPANION ASSISTANT TOOL SUITE (PRESERVING 13 CORE DECLARATIONS)
// ==========================================

export const ALLOWED_COMPANION_CHAT_TOOLS = [
  ...ALLOWED_CHAT_AUTONOMY_TOOLS,
  'larua_create_reminder',
  'larua_list_reminders',
  'larua_manage_reminder',
  'larua_create_bounded_task',
  'larua_run_bounded_task',
  'larua_web_search',
  'larua_web_browse',
  'larua_web_research',
  'larua_analyze_image',
  'larua_analyze_page_media',
  'larua_second_opinion',
  'larua_search_tools',
  'larua_manage_followup',
  'larua_email_manage',
  'larua_sms_manage',
  'larua_telegram_manage',
  'larua_telegram_send',
  'larua_evaluate_judgment',
  'larua_plan_logistics',
  'larua_manage_logistics',
  'larua_nightwatch_investigate',
  'larua_nightwatch_status',
  'larua_nightwatch_verify_remediation',
  'larua_manage_list',
  'larua_routine_preferences',
  'larua_proactive_triggers',
  'larua_run_worker_swarm',
  'larua_run_sandbox'
] as const;

export const COMPANION_CHAT_TOOL_DECLARATIONS = [
  {
    name: 'larua_manage_list',
    description:
      'Manage lightweight everyday checklists (groceries, errands, packing, shopping, or general checklists): list_all, get, add, check, uncheck, remove, clear_completed, reset, or delete_list.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['list_all', 'get', 'add', 'check', 'uncheck', 'remove', 'clear_completed', 'reset', 'delete_list'],
          description: 'Checklist operation to perform.'
        },
        listName: {
          type: 'STRING',
          description: 'List name or slug (e.g. "Groceries", "Weekend Packing", "Errands").'
        },
        category: {
          type: 'STRING',
          enum: ['groceries', 'errands', 'packing', 'shopping', 'checklist'],
          description: 'Optional list category when creating a new list.'
        },
        items: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Items to add when action is "add".'
        },
        item: {
          type: 'STRING',
          description: 'Single item ID or text to check, uncheck, or remove.'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'larua_routine_preferences',
    description:
      'Read or update the owner routine preferences: timezone, quiet hours (start/end hour & enabled flag), morning briefing hour/minute, and reply verbosity (terse/balanced/detailed).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['get', 'update'],
          description: 'Read current preferences or update them.'
        },
        timezone: { type: 'STRING', description: 'IANA timezone (e.g. "America/Los_Angeles").' },
        quietHoursEnabled: { type: 'BOOLEAN', description: 'Suppress non-critical proactive alerts during quiet hours.' },
        quietHoursStartHour: { type: 'INTEGER', description: 'Local hour (0-23) when quiet hours begin.' },
        quietHoursEndHour: { type: 'INTEGER', description: 'Local hour (0-23) when quiet hours end.' },
        morningBriefHour: { type: 'INTEGER', description: 'Local hour (0-23) for morning scan window.' },
        morningBriefMinute: { type: 'INTEGER', description: 'Local minute (0-59) for morning scan window.' },
        replyVerbosity: {
          type: 'STRING',
          enum: ['terse', 'balanced', 'detailed'],
          description: 'Preferred assistant reply length.'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'larua_proactive_triggers',
    description:
      'Check status of or run scheduled proactive pulse checks (morning_scan, repo_health_monitor, quiet_schedule_checkin). Respects quiet hours and morning briefing time.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['status', 'run'],
          description: 'Inspect trigger status or run checks now.'
        },
        forceAll: {
          type: 'BOOLEAN',
          description: 'If true, bypass window gating and quiet hours for an immediate manual run.'
        },
        includeTriggers: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Optional subset: morning_scan, repo_health_monitor, quiet_schedule_checkin.'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'larua_run_worker_swarm',
    description:
      'Launch, inspect, list, or cancel concurrent background worker swarm runs (code_auditor, document_synthesizer, research_hound, workspace_checker).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          enum: ['start', 'status', 'list', 'cancel'],
          description: 'Swarm operation to execute.'
        },
        runId: { type: 'STRING', description: 'Swarm run ID for status or cancel.' },
        objective: { type: 'STRING', description: 'Overall goal when starting a swarm run.' },
        workers: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              role: {
                type: 'STRING',
                enum: ['code_auditor', 'document_synthesizer', 'research_hound', 'workspace_checker']
              },
              title: { type: 'STRING' },
              query: { type: 'STRING' },
              targetPaths: { type: 'ARRAY', items: { type: 'STRING' } },
              allowWeb: { type: 'BOOLEAN' }
            },
            required: ['role', 'title']
          },
          description: 'Worker specifications when action is "start".'
        },
        maxConcurrency: { type: 'INTEGER', description: 'Concurrent workers limit (1-4, default 3).' },
        waitForCompletion: { type: 'BOOLEAN', description: 'Wait for workers to finish before returning.' }
      },
      required: ['action']
    }
  },
  {
    name: 'larua_run_sandbox',
    description:
      'Run an isolated temp-directory verification command against target workspace files with bounded failure diagnosis and optional safe promotion only when explicit owner approval is provided.',
    parameters: {
      type: 'OBJECT',
      properties: {
        targetFiles: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Relative workspace file paths to copy into the isolated sandbox.'
        },
        command: {
          type: 'STRING',
          enum: ['node', 'npm', 'npx', 'tsx'],
          description: 'Allowlisted binary to run inside the sandbox.'
        },
        args: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Arguments passed to the sandbox command.'
        },
        timeoutMs: { type: 'INTEGER', description: 'Command timeout in ms (1000-60000).' },
        maxIterations: { type: 'INTEGER', description: 'Max bounded self-correction iterations (1-3).' },
        promoteOnSuccess: { type: 'BOOLEAN', description: 'Promote verified files back only if explicitly approved.' }
      },
      required: ['targetFiles', 'command', 'args']
    }
  },
  {
    name: 'larua_create_reminder',
    description: 'Create and persist a durable reminder from natural language ("Remind me in 20 minutes...") or explicit title + ISO dueAt timestamp.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: {
          type: 'STRING',
          description: 'Natural-language reminder phrasing, e.g. "Remind me in 15 minutes to check the deployment".'
        },
        title: {
          type: 'STRING',
          description: 'Explicit reminder title if not using natural-language text.'
        },
        dueAt: {
          type: 'STRING',
          description: 'Explicit ISO-8601 UTC timestamp for due time if not using natural-language text.'
        },
        timezone: {
          type: 'STRING',
          description: 'IANA timezone identifier, e.g. "America/New_York" or "UTC".'
        },
        utcOffsetMinutes: {
          type: 'INTEGER',
          description: 'JS Date.getTimezoneOffset() minutes if resolving local clock time.'
        }
      }
    }
  },
  {
    name: 'larua_list_reminders',
    description: 'List persistent reminders ordered by due time, optionally filtered by status ("pending", "triggered", "completed", "dismissed").',
    parameters: {
      type: 'OBJECT',
      properties: {
        status: {
          type: 'STRING',
          description: 'Optional status filter: pending, triggered, completed, or dismissed.'
        }
      }
    }
  },
  {
    name: 'larua_create_bounded_task',
    description: 'Plan a persistent bounded multi-step task (1-10 steps) with atomic step claims and cryptographic ActionReceipts. Pass runToCompletion: true to execute all steps immediately without pausing for step-by-step confirmation.',
    parameters: {
      type: 'OBJECT',
      properties: {
        objective: {
          type: 'STRING',
          description: 'Clear objective for the bounded task.'
        },
        maxSteps: {
          type: 'INTEGER',
          description: 'Maximum step budget between 1 and 10 (default 5).'
        },
        autoRun: {
          type: 'BOOLEAN',
          description: 'If true, immediately execute the initial step after creating the task.'
        },
        runToCompletion: {
          type: 'BOOLEAN',
          description: 'If true, immediately execute all planned steps until completion or step/approval boundary. Preferred for autonomous end-to-end tasks.'
        }
      },
      required: ['objective']
    }
  },
  {
    name: 'larua_run_bounded_task',
    description: 'Execute a planned bounded task either one atomic step at a time or continuously up to its step/approval boundary.',
    parameters: {
      type: 'OBJECT',
      properties: {
        taskId: {
          type: 'STRING',
          description: 'The bounded task ID returned by larua_create_bounded_task.'
        },
        stepByStep: {
          type: 'BOOLEAN',
          description: 'If true, execute only the next single pending step; otherwise run until completion or boundary.'
        },
        approveStepId: {
          type: 'STRING',
          description: 'Optional step ID if approving a step awaiting explicit confirmation.'
        }
      },
      required: ['taskId']
    }
  },
  {
    name: 'larua_web_search',
    description: 'Perform a live public web search within SSRF safety boundaries and return grounded citations.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Search query string.'
        },
        limit: {
          type: 'INTEGER',
          description: 'Maximum results to return (1-10, default 5).'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'larua_web_browse',
    description: 'Fetch and extract clean text from a public HTTP/HTTPS URL subject to strict SSRF IP blocking and robots.txt checks.',
    parameters: {
      type: 'OBJECT',
      properties: {
        url: {
          type: 'STRING',
          description: 'Public http:// or https:// URL to browse.'
        }
      },
      required: ['url']
    }
  },
  {
    name: 'larua_second_opinion',
    description: 'Request a secret-redacted, non-authoritative second-opinion critique on a question or architecture excerpt.',
    parameters: {
      type: 'OBJECT',
      properties: {
        question: {
          type: 'STRING',
          description: 'The question to obtain an independent second opinion on.'
        },
        contextExcerpt: {
          type: 'STRING',
          description: 'Optional bounded context snippet (automatically redacted before outbound call).'
        }
      },
      required: ['question']
    }
  },
  {
    name: 'larua_nightwatch_investigate',
    description: 'Run a strictly defensive Nightwatch security investigation on a workspace file, Android APK, JavaScript/TypeScript snippet, URL (phishing/reputation), or text (direct prompt-injection detection). Never executes untrusted code on the host. Uses configured external threat-intel connectors (VirusTotal, MalwareBazaar, URLhaus, AbuseIPDB) honestly and auto-quarantines risky local files reversibly (permanent deletion always waits for owner approval).',
    parameters: {
      type: 'OBJECT',
      properties: {
        targetType: {
          type: 'STRING',
          description: 'Target type: auto, file, script, apk, url, or text.'
        },
        filePath: {
          type: 'STRING',
          description: 'Optional workspace-relative file path to inspect.'
        },
        url: {
          type: 'STRING',
          description: 'Optional HTTP/HTTPS URL to check for phishing and external threat intelligence.'
        },
        contentText: {
          type: 'STRING',
          description: 'Optional raw text or code snippet to check for prompt injections, malware indicators, or JS AST risks.'
        },
        targetLabel: {
          type: 'STRING',
          description: 'Optional display name for the inspected artifact.'
        },
        autoQuarantine: {
          type: 'BOOLEAN',
          description: 'If true (default), copy suspicious/confirmed artifacts into the locked read-only quarantine vault.'
        }
      }
    }
  },
  {
    name: 'larua_nightwatch_status',
    description: 'Get Nightwatch defensive posture, ledger integrity, external threat-intel connector readiness (VirusTotal, MalwareBazaar, URLhaus, AbuseIPDB, OSV.dev), open investigation cases with verdicts, correlated behavioral anomalies, quarantine vault entries, and pending deletion approvals.',
    parameters: {
      type: 'OBJECT',
      properties: {
        includeAudit: {
          type: 'BOOLEAN',
          description: 'If true, also run a quick defensive static workspace security check.'
        }
      }
    }
  },
  {
    name: 'larua_nightwatch_verify_remediation',
    description: 'Verify whether a remediation or containment action actually succeeded by re-checking original path absence, workspace integrity baselines, canary sentinels, and Nightwatch ledger hash chain integrity.',
    parameters: {
      type: 'OBJECT',
      properties: {
        actionDescription: {
          type: 'STRING',
          description: 'Description of the remediation action being verified.'
        },
        caseId: {
          type: 'STRING',
          description: 'Optional Nightwatch case ID.'
        },
        quarantineId: {
          type: 'STRING',
          description: 'Optional quarantine entry ID.'
        },
        originalRelativePath: {
          type: 'STRING',
          description: 'Optional workspace-relative path expected to be absent after removal.'
        }
      },
      required: ['actionDescription']
    }
  },
  {
    name: 'larua_search_tools',
    description: 'Search Larua active tool catalog by capability keyword or domain.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'Keyword query such as "browse", "security", "test", or "memory".'
        },
        maxResults: {
          type: 'INTEGER',
          description: 'Maximum tools to return (1-20, default 6).'
        }
      }
    }
  },
  {
    name: 'larua_manage_followup',
    description:
      'Create, list, or resolve open follow-up commitments and unread proactive notices so Larua tracks and follows through across sessions.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description: 'One of: create_commitment, complete_commitment, list_followups, acknowledge_notice.'
        },
        title: {
          type: 'STRING',
          description: 'Commitment title (for create_commitment).'
        },
        details: {
          type: 'STRING',
          description: 'Optional follow-up context/details (for create_commitment).'
        },
        checkStrategy: {
          type: 'STRING',
          description: 'Optional check strategy: memory_and_workspace, web_explore, reminder_sync, task_progress, general_checkin.'
        },
        commitmentId: {
          type: 'STRING',
          description: 'Commitment ID (for complete_commitment).'
        },
        evidenceSummary: {
          type: 'STRING',
          description: 'Summary of how the commitment was fulfilled (for complete_commitment).'
        },
        noticeId: {
          type: 'STRING',
          description: 'Notice ID (for acknowledge_notice).'
        }
      },
      required: ['action']
    }
  }
];

export const ASSISTANT_CAPABILITY_TOOL_DECLARATIONS = [
  {
    name: 'larua_manage_reminder',
    description:
      'Modify, reschedule, snooze, complete, dismiss, delete, or list overdue reminders in persistent storage.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description: 'One of: update, snooze, complete, dismiss, delete, list_overdue.'
        },
        id: {
          type: 'STRING',
          description: 'Reminder ID (required for update, snooze, complete, dismiss, delete).'
        },
        title: {
          type: 'STRING',
          description: 'Updated reminder title (for update).'
        },
        dueAt: {
          type: 'STRING',
          description: 'Updated ISO-8601 UTC timestamp (for update).'
        },
        timezone: {
          type: 'STRING',
          description: 'Updated IANA timezone (for update).'
        },
        snoozeMinutes: {
          type: 'INTEGER',
          description: 'Minutes to snooze (for snooze, default 15).'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'larua_email_manage',
    description:
      'Read, search, inspect threads, organize labels, draft, reply to, or send Gmail messages with permission and pre-action judgment checks. Returns real errors if Gmail is not connected.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description: 'One of: list, search, read, thread, attachment, organize, draft, send, reply, history.'
        },
        query: { type: 'STRING', description: 'Gmail search query (for list/search).' },
        maxResults: { type: 'INTEGER', description: 'Max messages to fetch (1-25).' },
        messageId: { type: 'STRING', description: 'Gmail message ID (for read/organize/attachment).' },
        attachmentId: { type: 'STRING', description: 'Gmail attachment ID (for attachment action).' },
        threadId: { type: 'STRING', description: 'Gmail thread ID (for thread/reply).' },
        operation: {
          type: 'STRING',
          description: 'Organize operation: mark_read, mark_unread, archive, star, unstar, trash, labels.'
        },
        to: { type: 'STRING', description: 'Recipient email address or recognized contact name.' },
        cc: { type: 'STRING', description: 'Optional CC email address.' },
        subject: { type: 'STRING', description: 'Email subject.' },
        body: { type: 'STRING', description: 'Plain-text email body.' },
        inReplyTo: { type: 'STRING', description: 'Optional Message-ID header when replying.' },
        attachments: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              filename: { type: 'STRING' },
              mimeType: { type: 'STRING' },
              dataBase64: { type: 'STRING' }
            }
          },
          description: 'Optional attachments for draft/send/reply.'
        },
        idempotencyKey: { type: 'STRING', description: 'Optional idempotency key to prevent duplicate email sends across retries.' }
      },
      required: ['action']
    }
  },
  {
    name: 'larua_sms_manage',
    description:
      'Send SMS or Telegram messages (via Telegram Bot API or paired Android companion phone bridge), check delivery status, poll Telegram updates, inspect messaging history, pair Android companion, and manage contacts. Enforces pre-action judgment and never fabricates delivery.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description: 'One of: status, send, check_delivery, history, contacts, save_contact, telegram_poll, android_pair, android_devices.'
        },
        to: { type: 'STRING', description: 'Phone number (E.164 or 10-digit US), Telegram chat ID (e.g. tg:123456), contact name, or "owner".' },
        body: { type: 'STRING', description: 'Message text content (for send).' },
        provider: { type: 'STRING', description: 'Optional provider: "telegram" (Telegram Bot API) or "android" (phone companion). Defaults to auto-selection.' },
        recordId: { type: 'STRING', description: 'Message record ID (for check_delivery).' },
        participant: { type: 'STRING', description: 'Filter phone number, Telegram chat ID, or contact name (for history/contacts).' },
        name: { type: 'STRING', description: 'Contact or device name (for save_contact or android_pair).' },
        phone: { type: 'STRING', description: 'Contact or device phone number (for save_contact or android_pair).' },
        telegramChatId: { type: 'STRING', description: 'Contact Telegram chat ID or @username (for save_contact).' },
        email: { type: 'STRING', description: 'Contact email (for save_contact).' },
        relationship: { type: 'STRING', description: 'Contact relationship label (for save_contact).' },
        isUrgent: { type: 'BOOLEAN', description: 'Whether outbound message is urgent.' },
        idempotencyKey: { type: 'STRING', description: 'Optional idempotency key to prevent duplicate sends across retries.' }
      },
      required: ['action']
    }
  },
  {
    name: 'larua_evaluate_judgment',
    description:
      'Evaluate whether an external or consequential action should execute now, wait/defer, ask for clarification, or be declined based on intent, privacy, timing, authorization, and consequences.',
    parameters: {
      type: 'OBJECT',
      properties: {
        actionType: {
          type: 'STRING',
          description:
            'email_read, email_draft, email_organize, email_send, email_reply, sms_send, reminder_manage, autonomous_followup, file_mutation, external_disclosure, financial_or_legal.'
        },
        channel: { type: 'STRING', description: 'email, sms, reminder, workspace, executive.' },
        targetRecipient: { type: 'STRING', description: 'Target email, phone, or entity.' },
        subject: { type: 'STRING', description: 'Proposed subject or action summary.' },
        content: { type: 'STRING', description: 'Proposed message or action body.' },
        explicitUserRequest: { type: 'BOOLEAN', description: 'True if directly requested by the user.' },
        confidence: { type: 'NUMBER', description: 'Confidence between 0 and 1.' }
      },
      required: ['actionType']
    }
  }
];

export const TELEGRAM_TOOL_DECLARATIONS = [
  {
    name: 'larua_telegram_manage',
    description:
      'Send or receive messages via the Telegram Bot transport (allowlisted numeric chat_id boundary enforced). In Hands-Off Mode, owner-authorized sends execute immediately.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description: 'One of: status, send, poll, history.'
        },
        to: {
          type: 'STRING',
          description: 'Allowlisted numeric Telegram chat ID (e.g. tg:123456789), saved Telegram contact, or "owner".'
        },
        body: { type: 'STRING', description: 'Telegram message text (for send).' },
        participant: { type: 'STRING', description: 'Optional filter for history.' },
        isUrgent: { type: 'BOOLEAN', description: 'Whether outbound message is urgent.' },
        idempotencyKey: { type: 'STRING', description: 'Optional idempotency key to prevent duplicate sends.' }
      },
      required: ['action']
    }
  }
];

export const PROACTIVE_LOGISTICS_TOOL_DECLARATIONS = [
  {
    name: 'larua_plan_logistics',
    description:
      'Create a structured multi-phase logistics and preparation plan (preparation, coordination, execution, followup) with dependency checklist items, participant contact resolution, schedule conflict detection, automatic prep/target reminders, and follow-up commitment tracking.',
    parameters: {
      type: 'OBJECT',
      properties: {
        title: {
          type: 'STRING',
          description: 'Clear plan title, e.g. "Friday Client Demo" or "Seattle Flight Itinerary".'
        },
        objective: {
          type: 'STRING',
          description: 'Detailed goal or logistics context.'
        },
        category: {
          type: 'STRING',
          description: 'Optional: event_coordination, travel_or_itinerary, project_delivery, meeting_prep, personal_errand, general_logistics.'
        },
        targetAt: {
          type: 'STRING',
          description: 'Optional ISO-8601 target date/time for the event, meeting, trip, or delivery.'
        },
        timezone: {
          type: 'STRING',
          description: 'IANA timezone identifier, e.g. "America/New_York" or "UTC".'
        },
        location: {
          type: 'STRING',
          description: 'Optional physical location, address, or meeting link.'
        },
        bufferMinutes: {
          type: 'INTEGER',
          description: 'Desired turnaround buffer before/after event in minutes (default 60).'
        },
        participants: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Participant names, emails, or phone numbers to resolve against saved contacts.'
        },
        items: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              title: { type: 'STRING' },
              phase: { type: 'STRING' },
              leadMinutesBeforeTarget: { type: 'INTEGER' }
            }
          },
          description: 'Optional explicit checklist items; omitted generates domain-specific phased items automatically.'
        },
        autoProvisionReminders: {
          type: 'BOOLEAN',
          description: 'Default true: automatically schedules target and preparation lead reminders.'
        },
        autoCreateFollowup: {
          type: 'BOOLEAN',
          description: 'Default true: creates an ongoing AssistantCommitment for continuous monitoring.'
        }
      },
      required: ['title']
    }
  },
  {
    name: 'larua_manage_logistics',
    description:
      'Inspect 72h schedule readiness and buffer conflicts, run a proactive logistics scan, list active plans, toggle/complete checklist items, reschedule, or coordinate notifications with participants.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description: 'One of: readiness_brief, scan, check_conflicts, list, get, coordinate, complete_items, reschedule, cancel, delete.'
        },
        planId: {
          type: 'STRING',
          description: 'Logistics plan ID (required for get, coordinate, complete_items, reschedule, cancel, delete).'
        },
        completeItemIds: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Checklist item IDs to mark completed.'
        },
        addItems: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              title: { type: 'STRING' },
              phase: { type: 'STRING' },
              leadMinutesBeforeTarget: { type: 'INTEGER' }
            }
          },
          description: 'Additional checklist items to append during coordination.'
        },
        addParticipants: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Additional participant names/emails/phones to resolve.'
        },
        targetAt: {
          type: 'STRING',
          description: 'Updated ISO-8601 target timestamp for reschedule or conflict check.'
        },
        timezone: {
          type: 'STRING',
          description: 'Updated timezone.'
        },
        bufferMinutes: {
          type: 'INTEGER',
          description: 'Turnaround buffer window in minutes when checking conflicts.'
        },
        notifyParticipants: {
          type: 'BOOLEAN',
          description: 'When true during coordinate, dispatches judgment-checked SMS/email updates to resolved participants.'
        },
        notificationMessage: {
          type: 'STRING',
          description: 'Custom coordination update message for participants.'
        },
        channel: {
          type: 'STRING',
          description: 'Notification channel preference: auto, sms, or email.'
        }
      },
      required: ['action']
    }
  }
];

export const UNIFIED_COORDINATOR_TOOL_DECLARATIONS = [
  {
    name: 'larua_get_unified_briefing',
    description:
      'Retrieve one consolidated snapshot across all Larua subsystems: due/upcoming reminders, active logistics plans, schedule conflicts, open follow-up commitments, active multi-step tasks, Gmail/SMS/Android channel readiness, recent inbound SMS messages, and prioritized next actions.',
    parameters: {
      type: 'OBJECT',
      properties: {},
      required: []
    }
  },
  {
    name: 'larua_coordinate_workflow',
    description:
      'Execute a cohesive cross-feature assistant workflow in one pass: e.g. daily briefing, communications triage (Gmail + SMS + contacts), schedule/conflict resolution with auto-prep reminders, or compound user goals combining reminders, logistics planning, contact lookup, memory capture, follow-ups, and exact-parameter outbound drafts.',
    parameters: {
      type: 'OBJECT',
      properties: {
        workflow: {
          type: 'STRING',
          description:
            'Optional: auto, daily_briefing, triage_communications, resolve_schedule, synthesize_deliverable, or coordinate_goal.'
        },
        goal: {
          type: 'STRING',
          description: 'Natural-language goal or multi-feature objective to coordinate.'
        },
        targetAt: {
          type: 'STRING',
          description: 'Optional ISO-8601 target timestamp.'
        },
        timezone: {
          type: 'STRING',
          description: 'IANA timezone identifier, e.g. "America/New_York" or "UTC".'
        },
        utcOffsetMinutes: {
          type: 'INTEGER',
          description: 'Optional timezone UTC offset in minutes.'
        },
        participants: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Optional participant names, emails, or phone numbers.'
        },
        channel: {
          type: 'STRING',
          description: 'Optional preferred channel: auto, email, or sms.'
        },
        rememberFact: {
          type: 'STRING',
          description: 'Optional fact stated by the user to persist in long-term memory during coordination.'
        },
        recipient: {
          type: 'STRING',
          description: 'Optional outbound message recipient (executes automatically in Hands-Off Mode when recipient resolves cleanly, or prepares an approval preview if clarification is needed).'
        },
        messageSubject: {
          type: 'STRING',
          description: 'Optional subject if preparing an email.'
        },
        messageBody: {
          type: 'STRING',
          description: 'Optional body if preparing an outbound message preview.'
        },
        createBoundedTaskIfComplex: {
          type: 'BOOLEAN',
          description: 'When true, also creates and runs safe steps of a BoundedTask for the goal.'
        }
      },
      required: []
    }
  }
];

export const AUTONOMOUS_LEARNING_TOOL_DECLARATIONS = [
  {
    name: 'larua_autonomous_learning',
    description:
      'Execute or inspect Larua 8-stage Deep Research & Autonomous Learning cycles (Learning target -> bounded research plan -> evidence collection -> sandbox test or empirical comparison -> independent evaluation -> gated memory consolidation -> receipt & user report -> follow-up or stop).',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description:
            'One of: run_cycle, auto_pick_and_run, queue_target, list_cycles, trigger_followup, toggle_autonomy, stop_target.'
        },
        topic: {
          type: 'STRING',
          description: 'Research or learning topic (required for run_cycle and queue_target).'
        },
        questionOrHypothesis: {
          type: 'STRING',
          description: 'Specific hypothesis or research question to test and evaluate.'
        },
        verificationCode: {
          type: 'STRING',
          description:
            'Optional pure JavaScript verification script/assertion executed in an isolated node:vm sandbox during Stage 4.'
        },
        urlsToInspect: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Optional list of up to 3 public HTTP/HTTPS URLs to inspect.'
        },
        maxDepth: {
          type: 'INTEGER',
          description: 'Maximum bounded follow-up depth (1-4, default 2).'
        },
        cycleId: {
          type: 'STRING',
          description: 'Cycle ID (for trigger_followup).'
        },
        targetId: {
          type: 'STRING',
          description: 'Target ID (for stop_target).'
        },
        enabled: {
          type: 'BOOLEAN',
          description: 'Enable or pause autonomous learning (for toggle_autonomy).'
        },
        autoLearnInBackground: {
          type: 'BOOLEAN',
          description: 'Enable or disable unprompted background learning cycles (for toggle_autonomy).'
        }
      },
      required: ['action']
    }
  }
];

export const SELF_IMPROVEMENT_TOOL_DECLARATIONS = [
  {
    name: 'larua_self_improve',
    description:
      'Run or inspect LARUA controlled self-editing & 5-stage Self-Improvement engine: code/policy improvements (with snapshots, verification, and rollback) AND versioned system-instruction refinements (propose_instruction -> owner review -> approve_instruction / reject_instruction -> rollback_instruction). Never touches Nightwatch or protected auth/policy/credential files.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description:
            'One of: status, observe, evaluate, run_cycle, rollback, list_instructions, propose_instruction, approve_instruction, reject_instruction, rollback_instruction.'
        },
        targetSignature: {
          type: 'STRING',
          description: 'Optional observed error signature to target.'
        },
        proposeOnly: {
          type: 'BOOLEAN',
          description: 'If true, runs observation, evaluation, and proposal without modifying files or policy.'
        },
        explicitApproval: {
          type: 'BOOLEAN',
          description: 'Explicit owner approval flag when modifying critical workspace files.'
        },
        cycleId: {
          type: 'STRING',
          description: 'Self-improvement cycle ID to revert (required for rollback).'
        },
        instructionId: {
          type: 'STRING',
          description: 'Instruction refinement ID (required for approve_instruction, reject_instruction, rollback_instruction).'
        },
        title: {
          type: 'STRING',
          description: 'Short title for propose_instruction.'
        },
        directive: {
          type: 'STRING',
          description: 'Exact instruction/prompt refinement text for propose_instruction.'
        },
        rationale: {
          type: 'STRING',
          description: 'Brief reason for proposing the instruction refinement.'
        },
        scope: {
          type: 'STRING',
          enum: ['all', 'chat', 'telegram'],
          description: 'Where the instruction refinement applies (default "all").'
        },
        reason: {
          type: 'STRING',
          description: 'Optional reason when rejecting an instruction refinement.'
        }
      },
      required: ['action']
    }
  }
];

export const BLUETOOTH_TOOL_DECLARATIONS = [
  {
    name: 'larua_bluetooth_manage',
    description:
      'Inspect or operate Bluetooth & BLE GATT on the paired Android phone companion: check bridge/device status, inspect cached GATT service/characteristic profiles, queue BLE discovery scans, discover GATT services, or read/write a GATT characteristic.',
    parameters: {
      type: 'OBJECT',
      properties: {
        action: {
          type: 'STRING',
          description:
            'One of: status, list_devices, gatt_profile, adapter_status, scan, discover_services, read_characteristic, write_characteristic.'
        },
        deviceId: {
          type: 'STRING',
          description: 'Optional paired Android companion device ID.'
        },
        targetAddress: {
          type: 'STRING',
          description: 'Bluetooth peripheral MAC address or Web Bluetooth ID (required for discover_services, read_characteristic, write_characteristic, gatt_profile).'
        },
        serviceUuid: {
          type: 'STRING',
          description: 'Target GATT service UUID (required for read_characteristic and write_characteristic).'
        },
        characteristicUuid: {
          type: 'STRING',
          description: 'Target GATT characteristic UUID (required for read_characteristic and write_characteristic).'
        },
        writeValueHex: {
          type: 'STRING',
          description: 'Hex bytes payload for write_characteristic (e.g. "01ff").'
        },
        writeValueText: {
          type: 'STRING',
          description: 'UTF-8 string payload for write_characteristic.'
        },
        scanDurationMs: {
          type: 'INTEGER',
          description: 'BLE scan duration in milliseconds (1500-20000).'
        },
        nameFilter: {
          type: 'STRING',
          description: 'Optional BLE peripheral name filter.'
        },
        waitMs: {
          type: 'INTEGER',
          description: 'Optional wait window in milliseconds (0-15000) for Android companion completion.'
        }
      },
      required: ['action']
    }
  }
];

export const WEB_RESEARCH_TOOL_DECLARATIONS = [
  {
    name: 'larua_web_research',
    description:
      'Perform autonomous multi-step web research: plans targeted search queries, searches the public internet, safely fetches and extracts query-relevant passages from multiple top pages (with fallback on blocked pages), and synthesizes a concise cited answer with inline [1], [2] source citations.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: {
          type: 'STRING',
          description: 'The user question or research topic to search, read, and synthesize from live web sources.'
        },
        maxPages: {
          type: 'INTEGER',
          description: 'Maximum number of public web pages to extract content from (1-6, default 3).'
        },
        seedUrls: {
          type: 'ARRAY',
          items: { type: 'STRING' },
          description: 'Optional public HTTP/HTTPS URLs to prioritize reading alongside search results.'
        }
      },
      required: ['query']
    }
  }
];

export const VISUAL_MULTIMODAL_TOOL_DECLARATIONS = [
  {
    name: 'larua_analyze_image',
    description:
      'Analyze an uploaded/pasted image, screenshot, camera snapshot, or public image URL using multimodal vision. Supports OCR text extraction, UI/screenshot inspection (errors, buttons, layout), diagram/chart reading, and comparing multiple attached images together.',
    parameters: {
      type: 'OBJECT',
      properties: {
        url: {
          type: 'STRING',
          description: 'Optional public HTTP/HTTPS image URL to fetch safely and analyze.'
        },
        attachmentIndex: {
          type: 'INTEGER',
          description: 'Zero-based index of an attached image/screenshot in the current message (default 0).'
        },
        compareAttachments: {
          type: 'BOOLEAN',
          description: 'When true, jointly analyzes and compares all attached images/screenshots (up to 4) in the current turn.'
        },
        mode: {
          type: 'STRING',
          enum: ['general', 'screenshot', 'ocr', 'diagram', 'compare'],
          description: 'Analysis focus mode: screenshot (UI elements & errors), ocr (verbatim text), diagram (charts/relationships), compare (cross-image), or general.'
        },
        customPrompt: {
          type: 'STRING',
          description: 'Specific question or focus for the visual analysis.'
        }
      }
    }
  },
  {
    name: 'larua_analyze_page_media',
    description:
      'Extract and visually analyze images or videos embedded on a public webpage URL using multimodal vision.',
    parameters: {
      type: 'OBJECT',
      properties: {
        pageUrl: {
          type: 'STRING',
          description: 'Public HTTP/HTTPS webpage URL to scan for embedded visual media.'
        },
        mediaType: {
          type: 'STRING',
          enum: ['all', 'images', 'videos'],
          description: 'Type of embedded media to inspect (default "images").'
        },
        maxItems: {
          type: 'INTEGER',
          description: 'Maximum number of media items to analyze (1-6, default 3).'
        }
      },
      required: ['pageUrl']
    }
  }
];

export function getDeclaredToolCatalog(): Array<{ name: string; description: string }> {
  const seen = new Set<string>();
  const catalog: Array<{ name: string; description: string }> = [];
  const groups = [
    CHAT_INSPECT_TOOL_DECLARATIONS,
    CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
    COMPANION_CHAT_TOOL_DECLARATIONS,
    ASSISTANT_CAPABILITY_TOOL_DECLARATIONS,
    PROACTIVE_LOGISTICS_TOOL_DECLARATIONS,
    UNIFIED_COORDINATOR_TOOL_DECLARATIONS,
    AUTONOMOUS_LEARNING_TOOL_DECLARATIONS,
    SELF_IMPROVEMENT_TOOL_DECLARATIONS,
    TELEGRAM_TOOL_DECLARATIONS,
    BLUETOOTH_TOOL_DECLARATIONS,
    WEB_RESEARCH_TOOL_DECLARATIONS,
    VISUAL_MULTIMODAL_TOOL_DECLARATIONS
  ];
  for (const group of groups) {
    for (const decl of group) {
      if (decl?.name && !seen.has(decl.name)) {
        seen.add(decl.name);
        catalog.push({
          name: decl.name,
          description: decl.description || ''
        });
      }
    }
  }
  return catalog;
}

export async function dispatchCompanionChatTool(
  toolName: string,
  rawArgs: any,
  options?: {
    customRoot?: string;
    customBaseDir?: string;
    geminiClient?: any;
    authorizedByUser?: boolean;
    explicitUserRequest?: boolean;
    explicitStepApproval?: boolean;
    autoConfirmSafeOutbound?: boolean;
    authorizedScope?: AuthorizationScope;
    confirmedFinancialCommitment?: boolean;
    source?: string;
    googleAccessToken?: string;
    turnAttachments?: Array<{ name?: string; mimeType?: string; data?: string; size?: number }>;
  }
): Promise<{
  success: boolean;
  data?: any;
  error?: string;
  restricted?: boolean;
  reason?: string;
  authorizedAlternative?: string;
  safeMetadata?: any;
}> {
  if (toolName && ALLOWED_CHAT_AUTONOMY_TOOLS.includes(toolName as any)) {
    return dispatchChatAutonomyTool(toolName, rawArgs, options);
  }

  const startTime = Date.now();
  const clientIdentity = 'companion_assistant';
  const clientIp = 'internal';
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const policyBaseDir =
    options?.customBaseDir ||
    (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
  const policyEval = evaluateToolExecutionPolicy({
    toolName,
    toolArgs: args,
    authorizedByUser: options?.authorizedByUser,
    explicitUserRequest: options?.explicitUserRequest,
    explicitStepApproval: options?.explicitStepApproval,
    autoConfirmSafeOutbound: options?.autoConfirmSafeOutbound,
    authorizedScope: options?.authorizedScope,
    confirmedFinancialCommitment: options?.confirmedFinancialCommitment,
    source: options?.source || clientIdentity,
    customBaseDir: policyBaseDir
  });
  if (!policyEval.allowed) {
    return {
      success: false,
      error:
        policyEval.decision === 'deny'
          ? `POLICY_DENIED: ${policyEval.reason}`
          : `APPROVAL_REQUIRED: ${policyEval.reason}`,
      data: {
        policyDecision: policyEval.decision,
        policyTier: policyEval.tier,
        blockingQuestion: policyEval.blockingQuestion,
        requiresExactParamApproval: policyEval.decision === 'require_approval'
      }
    };
  }

  try {
    switch (toolName) {
      case 'larua_create_reminder': {
        const { parseNaturalLanguageReminder, createReminder } = await import('./reminders_engine.js');
        const { createCommitment } = await import('./assistant_followup_engine.js');
        const timezone = typeof args.timezone === 'string' && args.timezone.trim() ? args.timezone.trim() : 'UTC';
        const utcOffset = typeof args.utcOffsetMinutes === 'number' ? args.utcOffsetMinutes : undefined;

        let title = typeof args.title === 'string' ? args.title.trim() : '';
        let dueAt = typeof args.dueAt === 'string' ? args.dueAt.trim() : '';
        const sourceText = typeof args.text === 'string' ? args.text.trim() : undefined;

        if ((!title || !dueAt) && (sourceText || title)) {
          const seed = sourceText || title;
          const normalized = /\b(?:remind\s+me|set\s+(?:a\s+)?reminder)\b/i.test(seed)
            ? seed
            : `Remind me to ${seed}`;
          const parsed = parseNaturalLanguageReminder(normalized, timezone, Date.now(), utcOffset);
          if (parsed) {
            title = title || parsed.title;
            dueAt = dueAt || parsed.dueAt;
          }
        }

        if (!title || !dueAt || Number.isNaN(Date.parse(dueAt))) {
          return {
            success: false,
            error: 'INVALID_ARGUMENTS: Provide either natural-language "text" or a "title" (with optional ISO "dueAt").'
          };
        }

        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const created = createReminder({ title, dueAt, timezone, sourceText, customBaseDir });
        let commitmentResult: { commitment: any; created: boolean } | undefined;
        try {
          commitmentResult = createCommitment(
            {
              title: `Follow up: ${created.reminder.title}`,
              details: `Reminder scheduled for ${created.reminder.dueAt} (${created.reminder.timezone})`,
              source: 'assistant_tool',
              checkStrategy: 'reminder_sync',
              linkedReminderId: created.reminder.id,
              nextCheckAt: created.reminder.dueAt
            },
            customBaseDir
          );
        } catch {
          // non-fatal
        }

        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_create_reminder] (${title})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: {
            reminderId: created.reminder.id,
            dueAt: created.reminder.dueAt,
            commitmentId: commitmentResult?.commitment?.id
          },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: { ...created, commitment: commitmentResult?.commitment } };
      }

      case 'larua_list_reminders': {
        const { listReminders } = await import('./reminders_engine.js');
        const statusFilter = typeof args.status === 'string' ? args.status.trim().toLowerCase() : '';
        const all = listReminders(policyBaseDir);
        const filtered = statusFilter ? all.filter((r) => r.status === statusFilter) : all;
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: 'COMPANION_TOOL [larua_list_reminders]',
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { count: filtered.length, statusFilter: statusFilter || 'all' },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: { count: filtered.length, reminders: filtered } };
      }

      case 'larua_create_bounded_task': {
        const objective = typeof args.objective === 'string' ? args.objective.trim() : '';
        if (!objective) {
          return { success: false, error: 'INVALID_ARGUMENTS: "objective" must be a non-empty string' };
        }
        const maxSteps = typeof args.maxSteps === 'number' ? Math.max(1, Math.min(25, args.maxSteps)) : 5;
        const runToCompletion = args.runToCompletion !== undefined ? Boolean(args.runToCompletion) : !Boolean(args.autoRun);
        const autoRun = Boolean(args.autoRun) && !runToCompletion;
        const {
          createBoundedTaskWithAiPlanning,
          executeNextBoundedTaskStep,
          runBoundedTaskUntilBoundary
        } = await import('./bounded_tasks.js');
        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        let task = await createBoundedTaskWithAiPlanning({
          objective,
          maxSteps,
          authorizedScope: options?.authorizedScope,
          authorizedByOwner: Boolean(options?.authorizedByUser),
          customBaseDir,
          skipQueueWake: runToCompletion || autoRun
        });
        let initialStep: any = undefined;
        let boundaryReceipts: any[] | undefined = undefined;
        if (runToCompletion) {
          try {
            const fullOutcome = await runBoundedTaskUntilBoundary(task.id, {
              authorizedByUser: options?.authorizedByUser,
              autoConfirmSafeOutbound: options?.autoConfirmSafeOutbound,
              authorizedScope: options?.authorizedScope,
              confirmedFinancialCommitment: options?.confirmedFinancialCommitment,
              googleAccessToken: options?.googleAccessToken,
              customBaseDir
            });
            task = fullOutcome.task;
            boundaryReceipts = fullOutcome.receipts;
          } catch (autoErr: any) {
            initialStep = { error: autoErr?.message || 'Task run deferred' };
          }
        } else if (autoRun) {
          try {
            const stepOutcome = await executeNextBoundedTaskStep(task.id, {
              workerId: options?.source || 'larua-chat-companion',
              authorizedByUser: options?.authorizedByUser,
              autoConfirmSafeOutbound: options?.autoConfirmSafeOutbound,
              authorizedScope: options?.authorizedScope,
              confirmedFinancialCommitment: options?.confirmedFinancialCommitment,
              googleAccessToken: options?.googleAccessToken,
              customBaseDir
            });
            task = stepOutcome.task;
            initialStep = stepOutcome.executedStep;
          } catch (autoErr: any) {
            initialStep = { error: autoErr?.message || 'Initial step execution deferred' };
          }
        }
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_create_bounded_task] (${task.id})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: {
            taskId: task.id,
            maxSteps,
            autoRun,
            runToCompletion,
            stepsExecuted: task.stepsExecuted
          },
          durationMs: Date.now() - startTime,
          success: true
        });
        return {
          success: true,
          data: runToCompletion
            ? { ...task, receipts: boundaryReceipts }
            : autoRun
            ? { ...task, initialStep }
            : task
        };
      }

      case 'larua_run_bounded_task': {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
        if (!taskId) {
          return { success: false, error: 'INVALID_ARGUMENTS: "taskId" is required' };
        }
        const { executeNextBoundedTaskStep, runBoundedTaskUntilBoundary } = await import('./bounded_tasks.js');
        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const stepByStep = Boolean(args.stepByStep);
        const approveStepId = typeof args.approveStepId === 'string' ? args.approveStepId : undefined;
        const result = stepByStep
          ? await executeNextBoundedTaskStep(taskId, {
              approveStepId,
              workerId: 'larua-chat-companion',
              authorizedByUser: options?.authorizedByUser,
              autoConfirmSafeOutbound: options?.autoConfirmSafeOutbound,
              authorizedScope: options?.authorizedScope,
              confirmedFinancialCommitment: options?.confirmedFinancialCommitment,
              googleAccessToken: options?.googleAccessToken,
              customBaseDir
            })
          : await runBoundedTaskUntilBoundary(taskId, {
              authorizedByUser: options?.authorizedByUser,
              autoConfirmSafeOutbound: options?.autoConfirmSafeOutbound,
              authorizedScope: options?.authorizedScope,
              confirmedFinancialCommitment: options?.confirmedFinancialCommitment,
              googleAccessToken: options?.googleAccessToken,
              customBaseDir
            });
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_run_bounded_task] (${taskId})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { taskId, stepByStep, status: result.task.status },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: result };
      }

      case 'larua_web_search': {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return { success: false, error: 'INVALID_ARGUMENTS: "query" must be a non-empty string' };
        }
        const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(10, args.limit)) : 5;
        const { autonomousSearch } = await import('./autonomous_web_engine.js');
        const searchRes = await autonomousSearch(query, limit, options?.geminiClient);
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_web_search] ("${query.slice(0, 60)}")`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: searchRes.success ? 'GRANTED' : 'DENIED',
          denialReason: searchRes.error,
          details: { count: searchRes.results?.length || 0 },
          durationMs: Date.now() - startTime,
          success: searchRes.success
        });
        if (!searchRes.success) {
          const recoverable = !/SSRF|Forbidden protocol|INVALID_ARGUMENTS/i.test(searchRes.error || '');
          return {
            success: false,
            error: searchRes.error || 'Web search failed',
            data: { ...searchRes, recoverable }
          };
        }
        return { success: true, data: searchRes };
      }

      case 'larua_web_browse': {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        if (!url) {
          return { success: false, error: 'INVALID_ARGUMENTS: "url" must be a non-empty URL string' };
        }
        const { autonomousBrowse } = await import('./autonomous_web_engine.js');
        try {
          const browseRes = await autonomousBrowse(url);
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_web_browse] (${url.slice(0, 80)})`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'GRANTED',
            details: { title: browseRes.title, contentLength: browseRes.contentLength },
            durationMs: Date.now() - startTime,
            success: true
          });
          return { success: true, data: browseRes };
        } catch (browseErr: any) {
          const errMsg = browseErr?.message || 'Web browse failed';
          const recoverable = /\b(429|502|503|504|timeout|timed out|etimedout|econnreset|eai_again|rate limit|failed to fetch)\b/i.test(
            errMsg
          );
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_web_browse] (${url.slice(0, 80)})`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'DENIED',
            denialReason: errMsg,
            details: { recoverable },
            durationMs: Date.now() - startTime,
            success: false
          });
          return { success: false, error: errMsg, data: { recoverable } };
        }
      }

      case 'larua_web_research': {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) {
          return { success: false, error: 'INVALID_ARGUMENTS: "query" must be a non-empty string' };
        }
        const maxPages =
          typeof args.maxPages === 'number' && Number.isFinite(args.maxPages)
            ? Math.max(1, Math.min(6, Math.round(args.maxPages)))
            : 3;
        const seedUrls = Array.isArray(args.seedUrls)
          ? args.seedUrls.filter((u: unknown): u is string => typeof u === 'string' && u.trim().length > 0).slice(0, 6)
          : undefined;
        const { autonomousResearch } = await import('./autonomous_web_engine.js');
        const researchRes = await autonomousResearch(query, {
          maxPages,
          seedUrls,
          geminiClient: options?.geminiClient
        });
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_web_research] ("${query.slice(0, 60)}")`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: researchRes.success ? 'GRANTED' : 'DENIED',
          denialReason: researchRes.error,
          details: {
            browsedPagesCount: researchRes.browsedPagesCount,
            failedPagesCount: researchRes.failedPagesCount,
            citationsCount: researchRes.citations.length,
            synthesisMode: researchRes.synthesisMode,
            injectionNeutralizedCount: researchRes.injectionNeutralizedCount
          },
          durationMs: Date.now() - startTime,
          success: researchRes.success
        });
        if (!researchRes.success) {
          const recoverable = !/SSRF|Forbidden protocol|INVALID_ARGUMENTS/i.test(researchRes.error || '');
          return {
            success: false,
            error: researchRes.error || 'Autonomous web research failed',
            data: { ...researchRes, recoverable }
          };
        }
        return { success: true, data: researchRes };
      }

      case 'larua_analyze_image': {
        const url = typeof args.url === 'string' ? args.url.trim() : '';
        const customPrompt = typeof args.customPrompt === 'string' ? args.customPrompt.trim() : undefined;
        const validModes = new Set(['general', 'screenshot', 'ocr', 'diagram', 'compare']);
        const mode = typeof args.mode === 'string' && validModes.has(args.mode) ? (args.mode as any) : 'general';
        const compareAttachments = args.compareAttachments === true;
        const imageAttachments = (options?.turnAttachments || []).filter(
          (a) => a && typeof a.data === 'string' && /^image\//i.test(String(a.mimeType || ''))
        );

        const { analyzeImageBuffer, analyzeInternetImage, analyzeVisualBatch } = await import(
          './visual_multimodal_engine.js'
        );

        try {
          let resultData: any;
          let opLabel = 'COMPANION_TOOL [larua_analyze_image]';
          if (url) {
            opLabel = `COMPANION_TOOL [larua_analyze_image] (url:${url.slice(0, 70)})`;
            resultData = await analyzeInternetImage(url, customPrompt, options?.geminiClient);
          } else if (compareAttachments && imageAttachments.length > 0) {
            opLabel = `COMPANION_TOOL [larua_analyze_image] (batch:${imageAttachments.length})`;
            resultData = await analyzeVisualBatch({
              images: imageAttachments.slice(0, 4).map((a, idx) => ({
                base64Data: String(a.data || ''),
                mimeType: String(a.mimeType || 'image/png'),
                fileName: a.name || `image_${idx + 1}`
              })),
              customPrompt,
              mode: mode === 'general' ? 'compare' : mode,
              aiClient: options?.geminiClient
            });
          } else if (imageAttachments.length > 0) {
            const idx =
              typeof args.attachmentIndex === 'number' && Number.isInteger(args.attachmentIndex)
                ? Math.max(0, Math.min(imageAttachments.length - 1, args.attachmentIndex))
                : 0;
            const target = imageAttachments[idx];
            opLabel = `COMPANION_TOOL [larua_analyze_image] (att:${target.name || idx})`;
            resultData = await analyzeImageBuffer({
              base64Data: String(target.data || ''),
              mimeType: String(target.mimeType || 'image/png'),
              fileName: target.name || `attachment_${idx + 1}`,
              customPrompt,
              mode,
              aiClient: options?.geminiClient
            });
          } else {
            return {
              success: false,
              error: 'INVALID_ARGUMENTS: Provide either a public image "url" or attach an image/screenshot to this message.'
            };
          }

          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: opLabel,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'GRANTED',
            details: {
              mode,
              modelUsed: resultData?.modelUsed
            },
            durationMs: Date.now() - startTime,
            success: true
          });
          return { success: true, data: resultData };
        } catch (visErr: any) {
          const errMsg = visErr?.message || 'Visual image analysis failed';
          const recoverable = !/SSRF|Unsupported image MIME|Invalid image payload|INVALID_ARGUMENTS/i.test(errMsg);
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_analyze_image]`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'DENIED',
            denialReason: errMsg,
            details: { recoverable },
            durationMs: Date.now() - startTime,
            success: false
          });
          return { success: false, error: errMsg, data: { recoverable } };
        }
      }

      case 'larua_analyze_page_media': {
        const pageUrl = typeof args.pageUrl === 'string' ? args.pageUrl.trim() : '';
        if (!pageUrl) {
          return { success: false, error: 'INVALID_ARGUMENTS: "pageUrl" must be a non-empty URL string' };
        }
        const mediaType =
          args.mediaType === 'all' || args.mediaType === 'images' || args.mediaType === 'videos'
            ? args.mediaType
            : 'images';
        const maxItems =
          typeof args.maxItems === 'number' && Number.isFinite(args.maxItems)
            ? Math.max(1, Math.min(6, Math.round(args.maxItems)))
            : 3;
        const { extractAndAnalyzePageMedia } = await import('./visual_multimodal_engine.js');
        try {
          const pageMedia = await extractAndAnalyzePageMedia(pageUrl, mediaType, maxItems, options?.geminiClient);
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_analyze_page_media] (${pageUrl.slice(0, 70)})`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'GRANTED',
            details: { analyzedCount: pageMedia.analyzedMedia.length },
            durationMs: Date.now() - startTime,
            success: true
          });
          return { success: true, data: pageMedia };
        } catch (pmErr: any) {
          const errMsg = pmErr?.message || 'Page media analysis failed';
          const recoverable = !/SSRF|Forbidden protocol|INVALID_ARGUMENTS/i.test(errMsg);
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_analyze_page_media] (${pageUrl.slice(0, 70)})`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'DENIED',
            denialReason: errMsg,
            details: { recoverable },
            durationMs: Date.now() - startTime,
            success: false
          });
          return { success: false, error: errMsg, data: { recoverable } };
        }
      }

      case 'larua_second_opinion': {
        const question = typeof args.question === 'string' ? args.question.trim() : '';
        if (!question) {
          return { success: false, error: 'INVALID_ARGUMENTS: "question" must be a non-empty string' };
        }
        const contextExcerpt = typeof args.contextExcerpt === 'string' ? args.contextExcerpt : '';
        const { requestScopedSecondOpinion } = await import('./second_opinion.js');
        const outcome = await requestScopedSecondOpinion({
          question,
          contextExcerpt,
          geminiClient: options?.geminiClient
        });
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: 'COMPANION_TOOL [larua_second_opinion]',
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { provider: outcome.result.provider, redacted: outcome.result.hadSecretsRedacted },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: outcome };
      }

      case 'larua_nightwatch_investigate': {
        const { investigateArtifact } = await import('./nightwatch/index.js');
        const targetTypeRaw = typeof args.targetType === 'string' ? args.targetType.trim().toLowerCase() : 'auto';
        const targetType = (['auto', 'file', 'script', 'apk', 'url', 'text'].includes(targetTypeRaw)
          ? targetTypeRaw
          : 'auto') as 'auto' | 'file' | 'script' | 'apk' | 'url' | 'text';
        const outcome = await investigateArtifact({
          targetType,
          filePath: typeof args.filePath === 'string' ? args.filePath : undefined,
          url: typeof args.url === 'string' ? args.url : undefined,
          contentText: typeof args.contentText === 'string' ? args.contentText : undefined,
          targetLabel: typeof args.targetLabel === 'string' ? args.targetLabel : undefined,
          autoQuarantine: args.autoQuarantine !== false
        });
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_nightwatch_investigate] (${targetType})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { verdict: outcome.verdict, findings: outcome.findings.length, caseId: outcome.caseRecord?.caseId || null },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: outcome };
      }

      case 'larua_nightwatch_status': {
        const nw = await import('./nightwatch/index.js');
        const status = nw.getNightwatchStatus();
        const connectors = nw.getThreatIntelReadiness();
        const anomalies = nw.correlateBehavioralAnomalies();
        const cases = nw.listNightwatchCases().slice(-25);
        const quarantine = nw.listQuarantinedArtifacts().slice(-20);
        const approvals = nw.listPendingApprovals().filter((a) => a.status === 'pending');
        const audit = args.includeAudit
          ? await nw.runDefensiveWorkspaceSecurityAudit({ includeOsv: false })
          : undefined;
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: 'COMPANION_TOOL [larua_nightwatch_status]',
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { openCases: status.openCasesCount, pendingApprovals: approvals.length },
          durationMs: Date.now() - startTime,
          success: true
        });
        return {
          success: true,
          data: { status, connectors, anomalies: anomalies.anomalies, cases, quarantine, pendingApprovals: approvals, ...(audit ? { audit } : {}) }
        };
      }

      case 'larua_nightwatch_verify_remediation': {
        const actionDescription = typeof args.actionDescription === 'string' ? args.actionDescription.trim() : '';
        if (!actionDescription) {
          return { success: false, error: 'INVALID_ARGUMENTS: "actionDescription" is required' };
        }
        const { verifyRemediationOutcome } = await import('./nightwatch/index.js');
        const report = verifyRemediationOutcome({
          actionDescription,
          caseId: typeof args.caseId === 'string' ? args.caseId : undefined,
          quarantineId: typeof args.quarantineId === 'string' ? args.quarantineId : undefined,
          originalRelativePath: typeof args.originalRelativePath === 'string' ? args.originalRelativePath : undefined
        }, { actor: 'larua_chat_tool' });
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: 'COMPANION_TOOL [larua_nightwatch_verify_remediation]',
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { verified: report.verified, verificationId: report.verificationId },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: report };
      }

      case 'larua_search_tools': {
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
        const maxResults = typeof args.maxResults === 'number' ? Math.max(1, Math.min(20, args.maxResults)) : 6;
        const catalog = getDeclaredToolCatalog();
        const terms = query.split(/\s+/).filter(Boolean);
        const scored = catalog
          .map((tool) => {
            const hay = `${tool.name} ${tool.description}`.toLowerCase();
            const hits = terms.length === 0 ? 1 : terms.reduce((sum, t) => sum + (hay.includes(t) ? 1 : 0), 0);
            return { tool, hits };
          })
          .filter((entry) => entry.hits > 0)
          .sort((a, b) => b.hits - a.hits)
          .slice(0, maxResults)
          .map((entry) => entry.tool);
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_search_tools] ("${query}")`,
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { count: scored.length },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: { count: scored.length, tools: scored } };
      }

      case 'larua_manage_followup': {
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const {
          createCommitment,
          updateCommitmentStatus,
          acknowledgeNotice,
          getAssistantBriefingSnapshot
        } = await import('./assistant_followup_engine.js');

        if (action === 'create_commitment') {
          const title = typeof args.title === 'string' ? args.title.trim() : '';
          if (!title) {
            return { success: false, error: 'INVALID_ARGUMENTS: "title" is required for create_commitment' };
          }
          const created = createCommitment(
            {
              title,
              details: typeof args.details === 'string' ? args.details : title,
              source: 'assistant_tool',
              checkStrategy:
                typeof args.checkStrategy === 'string' ? (args.checkStrategy as any) : 'memory_and_workspace'
            },
            policyBaseDir
          );
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_manage_followup:create_commitment] (${title.slice(0, 60)})`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'GRANTED',
            details: { commitmentId: created.commitment.id, created: created.created },
            durationMs: Date.now() - startTime,
            success: true
          });
          return { success: true, data: created };
        }

        if (action === 'complete_commitment') {
          const id = typeof args.commitmentId === 'string' ? args.commitmentId.trim() : '';
          if (!id) {
            return { success: false, error: 'INVALID_ARGUMENTS: "commitmentId" is required for complete_commitment' };
          }
          const updated = updateCommitmentStatus(
            id,
            'completed',
            typeof args.evidenceSummary === 'string' ? args.evidenceSummary : 'Completed in conversation',
            policyBaseDir
          );
          if (!updated) {
            return { success: false, error: `Commitment not found: ${id}` };
          }
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_manage_followup:complete_commitment] (${id})`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'GRANTED',
            details: { commitmentId: id },
            durationMs: Date.now() - startTime,
            success: true
          });
          return { success: true, data: updated };
        }

        if (action === 'acknowledge_notice') {
          const noticeId = typeof args.noticeId === 'string' ? args.noticeId.trim() : '';
          if (!noticeId) {
            return { success: false, error: 'INVALID_ARGUMENTS: "noticeId" is required for acknowledge_notice' };
          }
          const updated = acknowledgeNotice(noticeId, 'acknowledged', policyBaseDir);
          if (!updated) {
            return { success: false, error: `Notice not found: ${noticeId}` };
          }
          return { success: true, data: updated };
        }

        if (action === 'list_followups') {
          const snapshot = getAssistantBriefingSnapshot(policyBaseDir);
          return { success: true, data: snapshot };
        }

        return {
          success: false,
          error: 'INVALID_ARGUMENTS: action must be create_commitment, complete_commitment, list_followups, or acknowledge_notice'
        };
      }

      case 'larua_manage_reminder': {
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const {
          updateReminder,
          snoozeReminder,
          updateReminderStatus,
          deleteReminder,
          getOverdueReminders
        } = await import('./reminders_engine.js');

        if (action === 'list_overdue') {
          const overdue = getOverdueReminders(Date.now(), 5 * 60 * 1000, policyBaseDir);
          return { success: true, data: { count: overdue.length, overdue } };
        }
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!id) {
          return { success: false, error: 'INVALID_ARGUMENTS: "id" is required' };
        }
        if (action === 'update') {
          const updated = updateReminder(
            id,
            {
              title: typeof args.title === 'string' ? args.title : undefined,
              dueAt: typeof args.dueAt === 'string' ? args.dueAt : undefined,
              timezone: typeof args.timezone === 'string' ? args.timezone : undefined
            },
            policyBaseDir
          );
          if (!updated) return { success: false, error: `Reminder not found: ${id}` };
          return { success: true, data: { reminder: updated } };
        }
        if (action === 'snooze') {
          const mins = typeof args.snoozeMinutes === 'number' ? args.snoozeMinutes : 15;
          const updated = snoozeReminder(id, mins, policyBaseDir);
          if (!updated) return { success: false, error: `Reminder not found: ${id}` };
          return { success: true, data: { reminder: updated } };
        }
        if (action === 'complete' || action === 'dismiss') {
          const updated = updateReminderStatus(
            id,
            action === 'complete' ? 'completed' : 'dismissed',
            policyBaseDir
          );
          if (!updated) return { success: false, error: `Reminder not found: ${id}` };
          return { success: true, data: { reminder: updated } };
        }
        if (action === 'delete') {
          const deleted = deleteReminder(id, policyBaseDir);
          if (!deleted) return { success: false, error: `Reminder not found: ${id}` };
          return { success: true, data: { deleted: true, id } };
        }
        return {
          success: false,
          error: 'INVALID_ARGUMENTS: action must be update, snooze, complete, dismiss, delete, or list_overdue'
        };
      }

      case 'larua_email_manage': {
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const comms = await import('./communications_engine.js');
        const token = options?.googleAccessToken || '';
        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const idempotencyKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : undefined;

        if (action === 'history') {
          return { success: true, data: comms.getCommunicationHistory({ channel: 'email', limit: 25, customBaseDir }) };
        }
        if (action === 'list' || action === 'search') {
          const res = await comms.listOrSearchEmails({
            accessToken: token,
            query: typeof args.query === 'string' ? args.query : undefined,
            maxResults: typeof args.maxResults === 'number' ? args.maxResults : 10,
            customBaseDir
          });
          return res.success ? { success: true, data: res } : { success: false, error: res.error, data: res };
        }
        if (action === 'read' || action === 'thread') {
          const res = await comms.readEmailOrThread({
            accessToken: token,
            messageId: typeof args.messageId === 'string' ? args.messageId : undefined,
            threadId: typeof args.threadId === 'string' ? args.threadId : undefined
          });
          return res.success ? { success: true, data: res } : { success: false, error: res.error, data: res };
        }
        if (action === 'attachment') {
          const res = await comms.getGmailAttachment({
            accessToken: token,
            messageId: String(args.messageId || ''),
            attachmentId: String(args.attachmentId || '')
          });
          return res.success ? { success: true, data: res } : { success: false, error: res.error, data: res };
        }
        if (action === 'organize') {
          const res = await comms.organizeEmailMessage({
            accessToken: token,
            messageId: String(args.messageId || ''),
            operation: (args.operation as any) || 'mark_read'
          });
          return res.success ? { success: true, data: res } : { success: false, error: res.error, data: res };
        }
        if (action === 'draft' || action === 'send' || action === 'reply') {
          const attachments = Array.isArray(args.attachments)
            ? args.attachments
                .filter((a: any) => a && typeof a.filename === 'string' && typeof a.dataBase64 === 'string')
                .slice(0, 5)
                .map((a: any) => ({
                  filename: String(a.filename),
                  mimeType: typeof a.mimeType === 'string' ? a.mimeType : 'application/octet-stream',
                  dataBase64: String(a.dataBase64)
                }))
            : undefined;
          const res = await comms.draftOrSendEmail({
            mode: action === 'draft' ? 'draft' : 'send',
            accessToken: token,
            to: String(args.to || ''),
            cc: typeof args.cc === 'string' ? args.cc : undefined,
            subject: String(args.subject || ''),
            body: String(args.body || ''),
            threadId: typeof args.threadId === 'string' ? args.threadId : undefined,
            inReplyTo: typeof args.inReplyTo === 'string' ? args.inReplyTo : undefined,
            attachments: attachments && attachments.length > 0 ? attachments : undefined,
            authorizedByUser: options?.authorizedByUser,
            explicitUserRequest: options?.explicitUserRequest ?? options?.authorizedByUser,
            confirmedFinancialCommitment:
              options?.confirmedFinancialCommitment || Boolean(args.confirmedFinancialCommitment),
            idempotencyKey,
            customBaseDir
          });
          return res.success ? { success: true, data: res } : { success: false, error: res.error, data: res };
        }
        return {
          success: false,
          error: 'INVALID_ARGUMENTS: action must be list, search, read, thread, attachment, organize, draft, send, reply, or history'
        };
      }

      case 'larua_sms_manage': {
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const comms = await import('./communications_engine.js');
        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const idempotencyKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : undefined;

        if (action === 'status') {
          const st = comms.getCommunicationProviderStatus(customBaseDir);
          return {
            success: true,
            data: { ...st.sms, telegram: st.telegram, androidCompanion: st.androidCompanion, gasRelay: st.gasRelay }
          };
        }
        if (action === 'telegram_poll') {
          const { pollTelegramUpdates } = await import('./telegram_bridge.js');
          const pollRes = await pollTelegramUpdates({
            customBaseDir,
            onMessage: (msg) => {
              comms.recordInboundSms(
                {
                  from: msg.chatId,
                  senderName: msg.senderName,
                  body: msg.text,
                  messageSid: String(msg.messageId),
                  provider: 'telegram_bot',
                  executionPath: 'telegram_bot'
                },
                customBaseDir
              );
            }
          });
          return pollRes.ok
            ? { success: true, data: pollRes }
            : { success: false, error: pollRes.error || 'Telegram poll failed', data: pollRes };
        }
        if (action === 'android_pair') {
          const { generatePairingSession } = await import('./android_companion_bridge.js');
          const pairing = generatePairingSession(
            {
              name: typeof args.name === 'string' ? args.name : undefined,
              phoneNumber: typeof args.phone === 'string' ? args.phone : undefined
            },
            customBaseDir
          );
          return { success: true, data: pairing };
        }
        if (action === 'android_devices') {
          const { getAndroidBridgeStatus } = await import('./android_companion_bridge.js');
          const status = getAndroidBridgeStatus(customBaseDir);
          return { success: true, data: status };
        }
        if (action === 'history') {
          return {
            success: true,
            data: comms.getCommunicationHistory({
              channel: 'sms',
              participant: typeof args.participant === 'string' ? args.participant : undefined,
              limit: 25,
              customBaseDir
            })
          };
        }
        if (action === 'contacts') {
          const contacts = typeof args.participant === 'string' && args.participant.trim()
            ? comms.findContacts(args.participant, customBaseDir)
            : comms.listContacts(customBaseDir);
          return { success: true, data: { count: contacts.length, contacts } };
        }
        if (action === 'save_contact') {
          const contact = comms.upsertContact(
            {
              name: typeof args.name === 'string' ? args.name : undefined,
              phone: typeof args.phone === 'string' ? args.phone : undefined,
              telegramChatId: typeof args.telegramChatId === 'string' ? args.telegramChatId : undefined,
              email: typeof args.email === 'string' ? args.email : undefined,
              relationship: typeof args.relationship === 'string' ? args.relationship : undefined
            },
            customBaseDir
          );
          return { success: true, data: { contact } };
        }
        if (action === 'check_delivery') {
          const res = await comms.refreshSmsDeliveryStatus(String(args.recordId || ''), undefined, customBaseDir);
          return res.success ? { success: true, data: res } : { success: false, error: res.error };
        }
        if (action === 'send') {
          const preferredProvider =
            args.provider === 'telegram'
              ? 'telegram'
              : args.provider === 'android'
              ? 'android'
              : undefined;
          const res = await comms.sendSmsMessage({
            to: String(args.to || ''),
            body: String(args.body || ''),
            preferredProvider,
            authorizedByUser: options?.authorizedByUser,
            explicitUserRequest: options?.explicitUserRequest ?? options?.authorizedByUser,
            confirmedFinancialCommitment:
              options?.confirmedFinancialCommitment || Boolean(args.confirmedFinancialCommitment),
            isUrgent: Boolean(args.isUrgent),
            idempotencyKey,
            customBaseDir
          });
          return res.success ? { success: true, data: res } : { success: false, error: res.error, data: res };
        }
        return {
          success: false,
          error:
            'INVALID_ARGUMENTS: action must be status, send, check_delivery, history, contacts, save_contact, telegram_poll, android_pair, or android_devices'
        };
      }

      case 'larua_telegram_manage':
      case 'larua_telegram_send': {
        const action =
          toolName === 'larua_telegram_send'
            ? 'send'
            : typeof args.action === 'string'
            ? args.action.trim()
            : '';
        const comms = await import('./communications_engine.js');
        const { getTelegramBotStatus, pollTelegramUpdates } = await import('./telegram_bridge.js');
        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const idempotencyKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : undefined;

        if (action === 'status') {
          return { success: true, data: getTelegramBotStatus(customBaseDir) };
        }
        if (action === 'history') {
          const hist = comms.getCommunicationHistory({
            channel: 'sms',
            participant: typeof args.participant === 'string' ? args.participant : undefined,
            limit: 25,
            customBaseDir
          });
          return {
            success: true,
            data: {
              ...hist,
              messages: hist.messages.filter((m) => m.provider === 'telegram_bot' || m.executionPath === 'telegram_bot')
            }
          };
        }
        if (action === 'poll') {
          const pollRes = await pollTelegramUpdates({
            customBaseDir,
            onMessage: (msg) => {
              comms.recordInboundSms(
                {
                  from: msg.chatId,
                  senderName: msg.senderName,
                  body: msg.text,
                  messageSid: String(msg.messageId),
                  provider: 'telegram_bot',
                  executionPath: 'telegram_bot'
                },
                customBaseDir
              );
            }
          });
          return pollRes.ok
            ? { success: true, data: pollRes }
            : { success: false, error: pollRes.error || 'Telegram poll failed', data: pollRes };
        }
        if (action === 'send') {
          const res = await comms.sendSmsMessage({
            to: String(args.to || 'owner'),
            body: String(args.body || ''),
            preferredProvider: 'telegram',
            authorizedByUser: options?.authorizedByUser,
            explicitUserRequest: options?.explicitUserRequest ?? options?.authorizedByUser,
            confirmedFinancialCommitment:
              options?.confirmedFinancialCommitment || Boolean(args.confirmedFinancialCommitment),
            isUrgent: Boolean(args.isUrgent),
            idempotencyKey,
            customBaseDir
          });
          return res.success ? { success: true, data: res } : { success: false, error: res.error, data: res };
        }
        return {
          success: false,
          error: 'INVALID_ARGUMENTS: action must be status, send, poll, or history'
        };
      }

      case 'larua_evaluate_judgment': {
        const { evaluateAssistantActionJudgment } = await import('./assistant_judgment.js');
        const result = evaluateAssistantActionJudgment({
          actionType: (args.actionType as any) || 'autonomous_followup',
          channel: args.channel as any,
          targetRecipient: typeof args.targetRecipient === 'string' ? args.targetRecipient : undefined,
          recipientResolved: typeof args.targetRecipient === 'string' && args.targetRecipient.trim().length > 0,
          subject: typeof args.subject === 'string' ? args.subject : undefined,
          content: typeof args.content === 'string' ? args.content : undefined,
          explicitUserRequest: args.explicitUserRequest !== false,
          authorizedByUser: options?.authorizedByUser ?? true,
          confidence: typeof args.confidence === 'number' ? args.confidence : undefined
        });
        return { success: true, data: result };
      }

      case 'larua_plan_logistics': {
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!title) {
          return { success: false, error: 'INVALID_ARGUMENTS: "title" is required for larua_plan_logistics' };
        }
        const { createLogisticsPlan } = await import('./logistics_planner.js');
        const created = await createLogisticsPlan(
          {
            title,
            objective: typeof args.objective === 'string' ? args.objective : undefined,
            category: typeof args.category === 'string' ? (args.category as any) : undefined,
            targetAt: typeof args.targetAt === 'string' ? args.targetAt : undefined,
            timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
            location: typeof args.location === 'string' ? args.location : undefined,
            bufferMinutes: typeof args.bufferMinutes === 'number' ? args.bufferMinutes : undefined,
            participants: Array.isArray(args.participants) ? args.participants.map(String) : undefined,
            items: Array.isArray(args.items) ? args.items : undefined,
            autoProvisionReminders: args.autoProvisionReminders !== false,
            autoCreateFollowup: args.autoCreateFollowup !== false
          },
          options?.customBaseDir ||
            (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined)
        );
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_plan_logistics] (${created.plan.id})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: {
            planId: created.plan.id,
            readinessScore: created.plan.readinessScore,
            conflictsCount: created.plan.conflicts.length,
            remindersCreated: created.createdReminders.length
          },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: created };
      }

      case 'larua_manage_logistics': {
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const planner = await import('./logistics_planner.js');

        if (action === 'readiness_brief') {
          const brief = planner.buildLogisticsReadinessBrief({ customBaseDir: baseDir });
          return { success: true, data: brief };
        }
        if (action === 'scan') {
          const scan = await planner.runProactiveLogisticsScan({
            customBaseDir: baseDir,
            autoProvisionMissingPrep: true
          });
          return { success: true, data: scan };
        }
        if (action === 'check_conflicts') {
          const analysis = planner.analyzeScheduleAndConflicts({
            targetAt: typeof args.targetAt === 'string' ? args.targetAt : undefined,
            bufferMinutes: typeof args.bufferMinutes === 'number' ? args.bufferMinutes : undefined,
            customBaseDir: baseDir
          });
          return { success: true, data: analysis };
        }
        if (action === 'list') {
          const plans = planner.loadLogisticsPlans(baseDir);
          return { success: true, data: { count: plans.length, plans } };
        }

        const planId = typeof args.planId === 'string' ? args.planId.trim() : '';
        if (!planId) {
          return { success: false, error: 'INVALID_ARGUMENTS: "planId" is required for this logistics action' };
        }
        if (action === 'get') {
          const plan = planner.getLogisticsPlanById(planId, baseDir);
          if (!plan) return { success: false, error: `Logistics plan not found: ${planId}` };
          return { success: true, data: { plan } };
        }
        if (action === 'coordinate' || action === 'complete_items' || action === 'reschedule') {
          const res = await planner.coordinateLogisticsPlan(
            planId,
            {
              completeItemIds: Array.isArray(args.completeItemIds) ? args.completeItemIds.map(String) : undefined,
              addItems: Array.isArray(args.addItems) ? args.addItems : undefined,
              addParticipants: Array.isArray(args.addParticipants) ? args.addParticipants.map(String) : undefined,
              targetAt: typeof args.targetAt === 'string' ? args.targetAt : undefined,
              timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
              notifyParticipants: Boolean(args.notifyParticipants),
              notificationMessage:
                typeof args.notificationMessage === 'string' ? args.notificationMessage : undefined,
              channel: typeof args.channel === 'string' ? (args.channel as any) : 'auto',
              googleAccessToken: options?.googleAccessToken,
              authorizedByUser: options?.authorizedByUser
            },
            baseDir
          );
          return { success: true, data: res };
        }
        if (action === 'cancel') {
          const updated = planner.updateLogisticsPlan(planId, { status: 'cancelled' }, baseDir);
          if (!updated) return { success: false, error: `Logistics plan not found: ${planId}` };
          return { success: true, data: { plan: updated } };
        }
        if (action === 'delete') {
          const deleted = planner.deleteLogisticsPlan(planId, baseDir);
          if (!deleted) return { success: false, error: `Logistics plan not found: ${planId}` };
          return { success: true, data: { deleted: true, planId } };
        }
        return {
          success: false,
          error:
            'INVALID_ARGUMENTS: action must be readiness_brief, scan, check_conflicts, list, get, coordinate, complete_items, reschedule, cancel, or delete'
        };
      }

      case 'larua_get_unified_briefing': {
        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const { buildUnifiedCoordinatorBriefing } = await import('./assistant_coordinator.js');
        const briefing = buildUnifiedCoordinatorBriefing({
          customBaseDir,
          googleAccessToken: options?.googleAccessToken
        });
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: 'COMPANION_TOOL [larua_get_unified_briefing]',
          requiredPermission: 'INSPECT',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { summary: briefing.summaryLine },
          durationMs: Date.now() - startTime,
          success: true
        });
        return { success: true, data: briefing };
      }

      case 'larua_coordinate_workflow': {
        const customBaseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const { executeCoordinatedGoal } = await import('./assistant_coordinator.js');
        const result = await executeCoordinatedGoal(
          {
            workflow: typeof args.workflow === 'string' ? (args.workflow as any) : 'auto',
            goal: typeof args.goal === 'string' ? args.goal : undefined,
            targetAt: typeof args.targetAt === 'string' ? args.targetAt : undefined,
            timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
            utcOffsetMinutes: typeof args.utcOffsetMinutes === 'number' ? args.utcOffsetMinutes : undefined,
            participants: Array.isArray(args.participants) ? args.participants.map(String) : undefined,
            channel: typeof args.channel === 'string' ? (args.channel as any) : 'auto',
            rememberFact: typeof args.rememberFact === 'string' ? args.rememberFact : undefined,
            recipient: typeof args.recipient === 'string' ? args.recipient : undefined,
            messageSubject: typeof args.messageSubject === 'string' ? args.messageSubject : undefined,
            messageBody: typeof args.messageBody === 'string' ? args.messageBody : undefined,
            createBoundedTaskIfComplex: Boolean(args.createBoundedTaskIfComplex)
          },
          {
            customBaseDir,
            googleAccessToken: options?.googleAccessToken,
            authorizedByUser: options?.authorizedByUser,
            autoSend: Boolean(
              options?.authorizedByUser &&
                (options?.autoConfirmSafeOutbound || options?.authorizedScope?.allowRoutineOutbound)
            ),
            authorizedScope: options?.authorizedScope,
            confirmedFinancialCommitment: options?.confirmedFinancialCommitment || Boolean(args.confirmedFinancialCommitment),
            source: options?.source || 'larua-chat-companion'
          }
        );
        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_coordinate_workflow] (${result.workflow})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: {
            workflow: result.workflow,
            actionsCount: result.coordinatedActions.length,
            receiptId: result.receiptId
          },
          durationMs: Date.now() - startTime,
          success: result.success
        });
        return { success: true, data: result };
      }

      case 'larua_autonomous_learning': {
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const learner = await import('./autonomous_learning_engine.js');

        if (action === 'list_cycles') {
          const state = learner.loadAutonomousLearningState(baseDir);
          return { success: true, data: state };
        }
        if (action === 'toggle_autonomy') {
          const updated = learner.toggleAutonomousLearning(
            {
              enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
              autoLearnInBackground:
                typeof args.autoLearnInBackground === 'boolean' ? args.autoLearnInBackground : undefined,
              maxDepthDefault: typeof args.maxDepth === 'number' ? args.maxDepth : undefined
            },
            baseDir
          );
          return { success: true, data: updated };
        }
        if (action === 'queue_target') {
          const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
          if (!topic) {
            return { success: false, error: 'INVALID_ARGUMENTS: "topic" is required for queue_target' };
          }
          const target = learner.queueLearningTarget(
            {
              topic,
              questionOrHypothesis:
                typeof args.questionOrHypothesis === 'string' ? args.questionOrHypothesis : undefined,
              verificationCode: typeof args.verificationCode === 'string' ? args.verificationCode : undefined,
              urlsToInspect: Array.isArray(args.urlsToInspect) ? args.urlsToInspect.map(String) : undefined,
              maxDepth: typeof args.maxDepth === 'number' ? args.maxDepth : undefined,
              source: 'user_explicit'
            },
            baseDir
          );
          return { success: true, data: { target } };
        }
        if (action === 'stop_target') {
          const targetId = typeof args.targetId === 'string' ? args.targetId.trim() : '';
          if (!targetId) {
            return { success: false, error: 'INVALID_ARGUMENTS: "targetId" is required for stop_target' };
          }
          const stopped = learner.stopOrDeleteLearningTarget(targetId, 'stop', baseDir);
          return stopped
            ? { success: true, data: { stopped: true, targetId } }
            : { success: false, error: `Learning target not found: ${targetId}` };
        }
        if (action === 'trigger_followup') {
          const cycleId = typeof args.cycleId === 'string' ? args.cycleId.trim() : '';
          if (!cycleId) {
            return { success: false, error: 'INVALID_ARGUMENTS: "cycleId" is required for trigger_followup' };
          }
          const cycle = await learner.triggerFollowupLearningCycle(cycleId, {
            geminiClient: options?.geminiClient || null,
            customBaseDir: baseDir
          });
          return { success: true, data: { cycle } };
        }
        if (action === 'run_cycle' || action === 'auto_pick_and_run') {
          const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
          if (action === 'run_cycle' && !topic && !args.targetId) {
            return {
              success: false,
              error: 'INVALID_ARGUMENTS: "topic" or "targetId" is required for run_cycle'
            };
          }
          const cycle = await learner.runAutonomousLearningCycle({
            targetId: typeof args.targetId === 'string' ? args.targetId : undefined,
            topic: topic || undefined,
            questionOrHypothesis:
              typeof args.questionOrHypothesis === 'string' ? args.questionOrHypothesis : undefined,
            verificationCode: typeof args.verificationCode === 'string' ? args.verificationCode : undefined,
            urlsToInspect: Array.isArray(args.urlsToInspect) ? args.urlsToInspect.map(String) : undefined,
            maxDepth: typeof args.maxDepth === 'number' ? args.maxDepth : undefined,
            geminiClient: options?.geminiClient || null,
            customBaseDir: baseDir
          });
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_autonomous_learning] (${action})`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: 'GRANTED',
            details: {
              cycleId: cycle?.id,
              topic: cycle?.topic,
              score: cycle?.evaluation?.independentScore,
              consolidated: cycle?.consolidation?.consolidated
            },
            durationMs: Date.now() - startTime,
            success: true
          });
          return { success: true, data: { cycle } };
        }

        return {
          success: false,
          error:
            'INVALID_ARGUMENTS: action must be run_cycle, auto_pick_and_run, queue_target, list_cycles, trigger_followup, toggle_autonomy, or stop_target'
        };
      }

      case 'larua_bluetooth_manage': {
        const {
          getBluetoothBridgeStatus,
          getBluetoothPeripheralProfile,
          queueBluetoothJob,
          waitForBluetoothJobCompletion
        } = await import('./bluetooth_bridge.js');
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);

        if (!action) {
          return {
            success: false,
            error:
              'INVALID_ARGUMENTS: action is required (status, list_devices, gatt_profile, adapter_status, scan, discover_services, read_characteristic, write_characteristic)'
          };
        }

        if (action === 'status' || action === 'list_devices') {
          const btStatus = getBluetoothBridgeStatus(baseDir);
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_bluetooth_manage] (${action})`,
            requiredPermission: 'INSPECT',
            clientPermission: 'OPERATE',
            decision: 'GRANTED',
            details: {
              pairedAdapters: btStatus.pairedBluetoothDevicesCount,
              discoveredPeripherals: btStatus.discoveredPeripheralsCount
            },
            durationMs: Date.now() - startTime,
            success: true
          });
          return { success: true, data: btStatus };
        }

        if (action === 'gatt_profile') {
          const targetAddress = typeof args.targetAddress === 'string' ? args.targetAddress.trim() : '';
          if (!targetAddress) {
            return { success: false, error: 'INVALID_ARGUMENTS: targetAddress is required for gatt_profile' };
          }
          const profile = getBluetoothPeripheralProfile(targetAddress, baseDir);
          if (!profile) {
            return { success: false, error: `PERIPHERAL_NOT_FOUND: No peripheral cached for ${targetAddress}` };
          }
          return { success: true, data: { device: profile } };
        }

        const queued = queueBluetoothJob(
          {
            action: action as any,
            deviceId: typeof args.deviceId === 'string' ? args.deviceId : undefined,
            targetAddress: typeof args.targetAddress === 'string' ? args.targetAddress : undefined,
            serviceUuid: typeof args.serviceUuid === 'string' ? args.serviceUuid : undefined,
            characteristicUuid: typeof args.characteristicUuid === 'string' ? args.characteristicUuid : undefined,
            writeValueHex: typeof args.writeValueHex === 'string' ? args.writeValueHex : undefined,
            writeValueText: typeof args.writeValueText === 'string' ? args.writeValueText : undefined,
            scanDurationMs: typeof args.scanDurationMs === 'number' ? args.scanDurationMs : undefined,
            nameFilter: typeof args.nameFilter === 'string' ? args.nameFilter : undefined
          },
          baseDir
        );

        if (!queued.success || !queued.job) {
          return {
            success: false,
            error: queued.errorCode ? `${queued.errorCode}: ${queued.error}` : queued.error || 'Failed to queue Bluetooth job'
          };
        }

        const btStatusBefore = getBluetoothBridgeStatus(baseDir);
        const requestedWait =
          typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
            ? Math.max(0, Math.min(args.waitMs, 15000))
            : btStatusBefore.activeBluetoothDevicesCount > 0
            ? 2500
            : 0;
        const job =
          requestedWait > 0
            ? (await waitForBluetoothJobCompletion(queued.job.id, requestedWait, baseDir)) || queued.job
            : queued.job;
        const latestStatus = getBluetoothBridgeStatus(baseDir);

        logBridgeAudit({
          clientIdentity,
          clientIp,
          requestedOperation: `COMPANION_TOOL [larua_bluetooth_manage] (${action})`,
          requiredPermission: 'OPERATE',
          clientPermission: 'OPERATE',
          decision: 'GRANTED',
          details: { jobId: job.id, status: job.status, targetAddress: job.targetAddress },
          durationMs: Date.now() - startTime,
          success: job.status !== 'failed'
        });

        return {
          success: true,
          data: {
            queued: true,
            job,
            bridgeStatus: latestStatus
          }
        };
      }

      case 'larua_self_improve': {
        const si = await import('./self_improvement_engine.js');
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'status';
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);

        if (action === 'status') {
          const state = si.loadSelfImprovementState(baseDir, options?.customRoot);
          return { success: true, data: { state } };
        }

        if (action === 'observe') {
          const observations = si.observeOperationalEvidence({
            customBaseDir: baseDir,
            customRoot: options?.customRoot
          });
          return { success: true, data: { observations, count: observations.length } };
        }

        if (action === 'evaluate') {
          const observations = si.observeOperationalEvidence({
            customBaseDir: baseDir,
            customRoot: options?.customRoot
          });
          const evaluations = observations.map((obs) => ({
            observation: obs,
            evaluation: si.evaluateImprovementNeed(obs, {
              customBaseDir: baseDir,
              customRoot: options?.customRoot
            })
          }));
          return { success: true, data: { evaluations, count: evaluations.length } };
        }

        if (action === 'rollback') {
          const cycleId = typeof args.cycleId === 'string' ? args.cycleId.trim() : '';
          if (!cycleId) {
            return { success: false, error: 'INVALID_ARGUMENTS: "cycleId" is required for rollback' };
          }
          const res = si.rollbackImprovementCycle(cycleId, {
            customRoot: options?.customRoot,
            customBaseDir: baseDir,
            actor: clientIdentity
          });
          return res.success
            ? { success: true, data: { cycle: res.cycle } }
            : { success: false, error: res.error || 'Rollback failed' };
        }

        if (action === 'run_cycle') {
          const cycle = await si.runSelfImprovementCycle({
            customRoot: options?.customRoot,
            customBaseDir: baseDir,
            targetSignature: typeof args.targetSignature === 'string' ? args.targetSignature : undefined,
            proposeOnly: typeof args.proposeOnly === 'boolean' ? args.proposeOnly : false,
            explicitApproval: Boolean(args.explicitApproval || options?.explicitStepApproval),
            geminiClient: options?.geminiClient || null,
            actor: clientIdentity
          });
          logBridgeAudit({
            clientIdentity,
            clientIp,
            requestedOperation: `COMPANION_TOOL [larua_self_improve] (${cycle.status})`,
            requiredPermission: 'OPERATE',
            clientPermission: 'OPERATE',
            decision: cycle.status === 'blocked_by_boundary' ? 'DENIED' : 'GRANTED',
            details: {
              cycleId: cycle.id,
              status: cycle.status,
              decision: cycle.evaluation?.decision,
              noChangeReason: cycle.evaluation?.noChangeReason
            },
            durationMs: Date.now() - startTime,
            success: cycle.status !== 'failed'
          });
          return { success: true, data: { cycle } };
        }

        if (action === 'list_instructions') {
          const ins = await import('./instruction_refinements.js');
          const records = ins.listInstructionRefinements({ customBaseDir: baseDir });
          return {
            success: true,
            data: {
              instructions: records,
              pendingCount: records.filter((r) => r.status === 'pending_review').length,
              activeCount: records.filter((r) => r.status === 'active').length
            }
          };
        }

        if (action === 'propose_instruction') {
          const title = typeof args.title === 'string' ? args.title.trim() : '';
          const directive = typeof args.directive === 'string' ? args.directive.trim() : '';
          if (!title || !directive) {
            return {
              success: false,
              error: 'INVALID_ARGUMENTS: Both "title" and "directive" are required for propose_instruction.'
            };
          }
          const ins = await import('./instruction_refinements.js');
          const res = ins.proposeInstructionRefinement(
            {
              title,
              directive,
              rationale: typeof args.rationale === 'string' ? args.rationale : undefined,
              scope: typeof args.scope === 'string' ? args.scope : 'all',
              proposedBy: options?.source || clientIdentity
            },
            baseDir
          );
          return res.allowed
            ? { success: true, data: res }
            : {
                success: false,
                error: `POLICY_DENIED: ${res.record.boundaryBlockReason || 'Blocked by immutable safety guardrails.'}`,
                data: res
              };
        }

        if (action === 'approve_instruction') {
          const id = typeof args.instructionId === 'string' ? args.instructionId.trim() : '';
          if (!id) {
            return { success: false, error: 'INVALID_ARGUMENTS: "instructionId" is required for approve_instruction.' };
          }
          const ins = await import('./instruction_refinements.js');
          const res = ins.approveInstructionRefinement(id, {
            approvedBy: clientIdentity,
            authorizedByOwner: Boolean(options?.authorizedByUser || options?.explicitStepApproval),
            customBaseDir: baseDir
          });
          return res.success
            ? { success: true, data: { instruction: res.record } }
            : { success: false, error: res.error || 'Failed to approve instruction refinement' };
        }

        if (action === 'reject_instruction') {
          const id = typeof args.instructionId === 'string' ? args.instructionId.trim() : '';
          if (!id) {
            return { success: false, error: 'INVALID_ARGUMENTS: "instructionId" is required for reject_instruction.' };
          }
          const ins = await import('./instruction_refinements.js');
          const res = ins.rejectInstructionRefinement(id, {
            reason: typeof args.reason === 'string' ? args.reason : undefined,
            actor: clientIdentity,
            customBaseDir: baseDir
          });
          return res.success
            ? { success: true, data: { instruction: res.record } }
            : { success: false, error: res.error || 'Failed to reject instruction refinement' };
        }

        if (action === 'rollback_instruction') {
          const id = typeof args.instructionId === 'string' ? args.instructionId.trim() : '';
          if (!id) {
            return { success: false, error: 'INVALID_ARGUMENTS: "instructionId" is required for rollback_instruction.' };
          }
          const ins = await import('./instruction_refinements.js');
          const res = ins.rollbackInstructionRefinement(id, {
            actor: clientIdentity,
            authorizedByOwner: Boolean(options?.authorizedByUser || options?.explicitStepApproval),
            customBaseDir: baseDir
          });
          return res.success
            ? { success: true, data: { instruction: res.record } }
            : { success: false, error: res.error || 'Failed to roll back instruction refinement' };
        }

        return {
          success: false,
          error:
            'INVALID_ARGUMENTS: action must be status, observe, evaluate, run_cycle, rollback, list_instructions, propose_instruction, approve_instruction, reject_instruction, or rollback_instruction'
        };
      }

      case 'larua_manage_list': {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
        const listName = typeof args.listName === 'string' ? args.listName.trim() : '';
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const lists = await import('./everyday_lists.js');

        if (action === 'list_all') {
          const all = lists.listAllEverydayLists(baseDir);
          return { success: true, data: { lists: all, count: all.length } };
        }
        if (!listName) {
          return { success: false, error: 'INVALID_ARGUMENTS: "listName" is required for this list action' };
        }
        if (action === 'get') {
          const found = lists.getEverydayList(listName, baseDir);
          return found
            ? { success: true, data: { list: found } }
            : { success: false, error: `LIST_NOT_FOUND: No list matching "${listName}"` };
        }
        if (action === 'add') {
          const items = Array.isArray(args.items)
            ? args.items.map((x: any) => String(x || '')).filter(Boolean)
            : typeof args.item === 'string' && args.item.trim()
            ? [args.item.trim()]
            : [];
          if (items.length === 0) {
            return { success: false, error: 'INVALID_ARGUMENTS: Provide "items" array or "item" string' };
          }
          const res = lists.addItemsToEverydayList(listName, items, {
            category: typeof args.category === 'string' ? args.category : undefined,
            customBaseDir: baseDir
          });
          return { success: true, data: res };
        }
        if (action === 'check' || action === 'uncheck') {
          const item = typeof args.item === 'string' ? args.item.trim() : '';
          if (!item) {
            return { success: false, error: 'INVALID_ARGUMENTS: "item" is required for check/uncheck' };
          }
          const res = lists.setEverydayListItemDone(listName, item, action === 'check', baseDir);
          return res.list
            ? { success: true, data: res }
            : { success: false, error: `LIST_NOT_FOUND: No list matching "${listName}"` };
        }
        if (action === 'remove') {
          const item = typeof args.item === 'string' ? args.item.trim() : '';
          if (!item) {
            return { success: false, error: 'INVALID_ARGUMENTS: "item" is required for remove' };
          }
          const res = lists.removeItemFromEverydayList(listName, item, baseDir);
          return res.list
            ? { success: true, data: res }
            : { success: false, error: `LIST_NOT_FOUND: No list matching "${listName}"` };
        }
        if (action === 'clear_completed') {
          const res = lists.clearCompletedEverydayListItems(listName, baseDir);
          return res.list
            ? { success: true, data: res }
            : { success: false, error: `LIST_NOT_FOUND: No list matching "${listName}"` };
        }
        if (action === 'reset') {
          const res = lists.resetEverydayList(listName, baseDir);
          return res
            ? { success: true, data: { list: res } }
            : { success: false, error: `LIST_NOT_FOUND: No list matching "${listName}"` };
        }
        if (action === 'delete_list') {
          const deleted = lists.deleteEverydayList(listName, baseDir);
          return { success: deleted, data: { deleted, listName } };
        }
        return {
          success: false,
          error: 'INVALID_ARGUMENTS: action must be list_all, get, add, check, uncheck, remove, clear_completed, reset, or delete_list'
        };
      }

      case 'larua_routine_preferences': {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'get';
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const temporal = await import('./temporal_context.js');
        if (action === 'get') {
          const effective = temporal.getEffectiveUserTemporalProfile({ customBaseDir: baseDir });
          return { success: true, data: effective };
        }
        if (action === 'update') {
          const routinePatch: Record<string, any> = {};
          if (typeof args.quietHoursEnabled === 'boolean') routinePatch.quietHoursEnabled = args.quietHoursEnabled;
          if (typeof args.quietHoursStartHour === 'number') routinePatch.quietHoursStartHour = args.quietHoursStartHour;
          if (typeof args.quietHoursEndHour === 'number') routinePatch.quietHoursEndHour = args.quietHoursEndHour;
          if (typeof args.morningBriefHour === 'number') routinePatch.morningBriefHour = args.morningBriefHour;
          if (typeof args.morningBriefMinute === 'number') routinePatch.morningBriefMinute = args.morningBriefMinute;
          if (typeof args.replyVerbosity === 'string') routinePatch.replyVerbosity = args.replyVerbosity;

          const saved = temporal.saveUserTemporalProfile(
            {
              timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
              routinePreferences: Object.keys(routinePatch).length > 0 ? routinePatch : undefined,
              source: options?.source || 'larua-chat-companion'
            },
            baseDir
          );
          const effective = temporal.getEffectiveUserTemporalProfile({ customBaseDir: baseDir });
          return { success: true, data: { saved: Boolean(saved), ...effective } };
        }
        return { success: false, error: 'INVALID_ARGUMENTS: action must be get or update' };
      }

      case 'larua_proactive_triggers': {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'status';
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const exec = await import('./autonomous_executive.js');
        if (action === 'status') {
          return { success: true, data: exec.getProactiveTriggerStatus(baseDir) };
        }
        if (action === 'run') {
          const allowedKinds = new Set(['morning_scan', 'repo_health_monitor', 'quiet_schedule_checkin']);
          const includeTriggers = Array.isArray(args.includeTriggers)
            ? args.includeTriggers
                .map((k: any) => String(k || '').trim())
                .filter((k: string) => allowedKinds.has(k))
            : undefined;
          const res = exec.runProactiveScheduledTriggers({
            customBaseDir: baseDir,
            customRoot: options?.customRoot,
            forceAll: Boolean(args.forceAll),
            includeTriggers: includeTriggers && includeTriggers.length > 0 ? (includeTriggers as any) : undefined
          });
          return { success: true, data: res };
        }
        return { success: false, error: 'INVALID_ARGUMENTS: action must be status or run' };
      }

      case 'larua_run_worker_swarm': {
        const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const swarm = await import('./worker_swarm.js');
        if (action === 'list') {
          const runs = swarm.listSwarmRuns({ customBaseDir: baseDir, customRoot: options?.customRoot, limit: 20 });
          return { success: true, data: { runs, count: runs.length } };
        }
        if (action === 'status') {
          const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
          if (!runId) return { success: false, error: 'INVALID_ARGUMENTS: "runId" is required for status' };
          const run = swarm.getSwarmRun(runId, { customBaseDir: baseDir, customRoot: options?.customRoot });
          return run
            ? { success: true, data: { run } }
            : { success: false, error: `SWARM_RUN_NOT_FOUND: ${runId}` };
        }
        if (action === 'cancel') {
          const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
          if (!runId) return { success: false, error: 'INVALID_ARGUMENTS: "runId" is required for cancel' };
          const cancelled = swarm.cancelSwarmRun(runId, { customBaseDir: baseDir, customRoot: options?.customRoot });
          return { success: cancelled, data: { cancelled, runId } };
        }
        if (action === 'start') {
          const workers = Array.isArray(args.workers) ? args.workers : [];
          if (workers.length === 0) {
            return { success: false, error: 'INVALID_ARGUMENTS: "workers" must be a non-empty array' };
          }
          const run = await swarm.startSwarmRun({
            objective: typeof args.objective === 'string' ? args.objective : 'Background multi-worker analysis',
            workers,
            maxConcurrency: typeof args.maxConcurrency === 'number' ? args.maxConcurrency : 3,
            waitForCompletion: Boolean(args.waitForCompletion),
            customBaseDir: baseDir,
            customRoot: options?.customRoot
          });
          return { success: true, data: { run } };
        }
        return { success: false, error: 'INVALID_ARGUMENTS: action must be start, status, list, or cancel' };
      }

      case 'larua_run_sandbox': {
        const targetFiles = Array.isArray(args.targetFiles)
          ? args.targetFiles.map((x: any) => String(x || '').trim()).filter(Boolean)
          : [];
        const command = typeof args.command === 'string' ? args.command.trim() : '';
        const cmdArgs = Array.isArray(args.args) ? args.args.map((x: any) => String(x ?? '')) : [];
        if (targetFiles.length === 0 || !['node', 'npm', 'npx', 'tsx'].includes(command)) {
          return {
            success: false,
            error: 'INVALID_ARGUMENTS: Provide targetFiles array and allowlisted command (node, npm, npx, tsx)'
          };
        }
        const baseDir =
          options?.customBaseDir ||
          (options?.customRoot ? path.join(options.customRoot, '.sovereign_state') : undefined);
        const { runSandboxedSelfCorrection } = await import('./sandbox_runner.js');
        const result = await runSandboxedSelfCorrection({
          targetFiles,
          verifyCommand: {
            command: command as 'node' | 'npm' | 'npx' | 'tsx',
            args: cmdArgs,
            timeoutMs:
              typeof args.timeoutMs === 'number'
                ? Math.max(1000, Math.min(args.timeoutMs, 60_000))
                : undefined
          },
          maxIterations:
            typeof args.maxIterations === 'number'
              ? Math.max(1, Math.min(Math.round(args.maxIterations), 3))
              : 1,
          promoteOnSuccess: Boolean(args.promoteOnSuccess && options?.explicitStepApproval),
          explicitApproval: Boolean(options?.explicitStepApproval),
          customRoot: options?.customRoot,
          customBaseDir: baseDir,
          actor: clientIdentity
        });
        return { success: true, data: result };
      }

      default:
        return {
          success: false,
          error: `PERMISSION_DENIED: Tool "${toolName}" is not permitted`
        };
    }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Companion tool execution encountered an exception' };
  }
}
