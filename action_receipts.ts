import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ActionReceipt } from './src/types.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const MAX_RECEIPTS = 1000;

function resolveReceiptsFile(customBaseDir?: string): { stateDir: string; receiptsFile: string } {
  const stateDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  return {
    stateDir,
    receiptsFile: path.join(stateDir, 'action_receipts.json')
  };
}

function ensureStateDir(stateDir: string): void {
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }
}

function safeWriteJsonSync(filePath: string, stateDir: string, data: unknown): void {
  ensureStateDir(stateDir);
  const tempPath = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function loadAllActionReceipts(customBaseDir?: string): ActionReceipt[] {
  const { receiptsFile } = resolveReceiptsFile(customBaseDir);
  if (!fs.existsSync(receiptsFile)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(receiptsFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export interface RecordReceiptInput {
  actionType: ActionReceipt['actionType'];
  actor?: string;
  capabilityUsed: string;
  riskLevel?: ActionReceipt['riskLevel'];
  reversible?: boolean;
  executor?: string;
  rawInput?: unknown;
  summary: string;
  outcome: ActionReceipt['outcome'];
  changedTarget?: string;
  reasonIfBlocked?: string;
  provenance: string;
  receiptCategory?: ActionReceipt['receiptCategory'];
  verified?: boolean;
  customBaseDir?: string;
}

export function hashReceiptInput(rawInput: unknown): string {
  try {
    const serialized = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    return crypto.createHash('sha256').update(serialized).digest('hex').slice(0, 16);
  } catch {
    return crypto.createHash('sha256').update('unserializable').digest('hex').slice(0, 16);
  }
}

function inferReceiptCategory(actionType: ActionReceipt['actionType']): NonNullable<ActionReceipt['receiptCategory']> {
  if (actionType === 'autonomous_learning' || actionType === 'judgment_eval') {
    return 'internal_diagnostic';
  }
  if (
    actionType === 'memory_write' ||
    actionType === 'reminder_create' ||
    actionType === 'reminder_update' ||
    actionType === 'reminder_delete' ||
    actionType === 'self_improvement'
  ) {
    return 'workspace_mutation';
  }
  return 'external_action';
}

export function recordActionReceipt(input: RecordReceiptInput): ActionReceipt {
  const { stateDir, receiptsFile } = resolveReceiptsFile(input.customBaseDir);
  const existing = loadAllActionReceipts(input.customBaseDir);
  const receipt: ActionReceipt = {
    id: `rcpt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    actionType: input.actionType,
    actor: input.actor || 'larua-runtime',
    capabilityUsed: input.capabilityUsed,
    riskLevel: input.riskLevel || 'low',
    reversible: input.reversible ?? true,
    executor: input.executor || 'server.ts',
    inputHash: hashReceiptInput(input.rawInput),
    summary: input.summary,
    outcome: input.outcome,
    changedTarget: input.changedTarget,
    reasonIfBlocked: input.reasonIfBlocked,
    provenance: input.provenance,
    receiptCategory: input.receiptCategory || inferReceiptCategory(input.actionType),
    ...(input.verified !== undefined ? { verified: input.verified } : {})
  };

  const updated = [receipt, ...existing].slice(0, MAX_RECEIPTS);
  safeWriteJsonSync(receiptsFile, stateDir, updated);
  return receipt;
}

export function getActionReceipts(limit = 50, customBaseDir?: string): ActionReceipt[] {
  return loadAllActionReceipts(customBaseDir).slice(0, Math.max(1, Math.min(limit, MAX_RECEIPTS)));
}

export function clearActionReceipts(customBaseDir?: string): void {
  const { stateDir, receiptsFile } = resolveReceiptsFile(customBaseDir);
  safeWriteJsonSync(receiptsFile, stateDir, []);
}
