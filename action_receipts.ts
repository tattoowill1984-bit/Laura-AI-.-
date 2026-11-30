import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ActionReceipt } from './src/types.js';

const STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const RECEIPTS_FILE = path.join(STATE_DIR, 'action_receipts.json');
const MAX_RECEIPTS = 1000;

function ensureStateDir(): void {
  if (!fs.existsSync(STATE_DIR)) {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  }
}

function safeWriteJsonSync(filePath: string, data: unknown): void {
  ensureStateDir();
  const tempPath = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function loadAllActionReceipts(): ActionReceipt[] {
  ensureStateDir();
  if (!fs.existsSync(RECEIPTS_FILE)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(RECEIPTS_FILE, 'utf8');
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
}

export function hashReceiptInput(rawInput: unknown): string {
  try {
    const serialized = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput ?? '');
    return crypto.createHash('sha256').update(serialized).digest('hex').slice(0, 16);
  } catch {
    return crypto.createHash('sha256').update('unserializable').digest('hex').slice(0, 16);
  }
}

export function recordActionReceipt(input: RecordReceiptInput): ActionReceipt {
  const existing = loadAllActionReceipts();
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
    provenance: input.provenance
  };

  const updated = [receipt, ...existing].slice(0, MAX_RECEIPTS);
  safeWriteJsonSync(RECEIPTS_FILE, updated);
  return receipt;
}

export function getActionReceipts(limit = 50): ActionReceipt[] {
  return loadAllActionReceipts().slice(0, Math.max(1, Math.min(limit, MAX_RECEIPTS)));
}

export function clearActionReceipts(): void {
  safeWriteJsonSync(RECEIPTS_FILE, []);
}
