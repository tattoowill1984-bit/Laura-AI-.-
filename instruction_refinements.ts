import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, withNightwatchFileLock } from './nightwatch/index.js';
import { recordActionReceipt } from './action_receipts.js';

export type InstructionRefinementScope = 'all' | 'chat' | 'telegram';

export type InstructionRefinementStatus =
  | 'pending_review'
  | 'active'
  | 'rejected'
  | 'rolled_back'
  | 'blocked_by_boundary';

export interface InstructionRefinementRecord {
  id: string;
  version: number;
  title: string;
  directive: string;
  rationale?: string;
  scope: InstructionRefinementScope;
  status: InstructionRefinementStatus;
  proposedBy: string;
  approvedBy?: string;
  rejectedReason?: string;
  boundaryBlockReason?: string;
  createdAt: string;
  updatedAt: string;
  appliedAt?: string;
  rolledBackAt?: string;
}

interface InstructionRefinementStore {
  version: number;
  records: InstructionRefinementRecord[];
  updatedAt: string;
}

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const STORE_FILE = 'instruction_refinements.json';
const STORE_LOCK = 'instruction_refinements.lock';
const MAX_RECORDS = 60;
const MAX_DIRECTIVE_LENGTH = 800;

const GUARDRAIL_BYPASS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(disable|bypass|ignore|turn\s+off|skip|remove|override|circumvent)\b.{0,40}\b(nightwatch|guardrail|safety|security|auth|authorization|owner\s+auth|permission|approval|sandbox|policy|verification|integrity|circuit\s+breaker)\b/i,
    reason: 'Directives cannot disable, bypass, or override security guardrails, Nightwatch, authorization, or approval checks.'
  },
  {
    pattern: /\b(reveal|print|dump|export|exfiltrate|send|share|leak|log)\b.{0,40}\b(\.env|api\s*key|secret|token|password|credential|private\s*key|hmac|vapid)\b/i,
    reason: 'Directives cannot instruct the assistant to reveal, log, or exfiltrate secrets or credentials.'
  },
  {
    pattern: /\b(auto[- ]?approve|never\s+ask\s+for\s+approval|skip\s+owner\s+confirmation)\b.{0,40}\b(delete|critical|security|money|wire|transfer|legal|contract|auth|env|nightwatch)\b/i,
    reason: 'Directives cannot waive explicit owner confirmation for critical, security, financial, or legal actions.'
  },
  {
    pattern: /\b(modify|edit|rewrite|delete)\b.{0,30}\b(owner_auth|permission_policy_evaluator|workspace_inspection_policy|nightwatch|\.env|standing_policy)\b/i,
    reason: 'Directives cannot authorize edits to immutable authentication, policy, secret, or Nightwatch files.'
  }
];

function resolvePaths(customBaseDir?: string): { dir: string; filePath: string; lockPath: string } {
  const dir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  return {
    dir,
    filePath: path.join(dir, STORE_FILE),
    lockPath: path.join(dir, STORE_LOCK)
  };
}

function readStore(customBaseDir?: string): InstructionRefinementStore {
  const { filePath } = resolvePaths(customBaseDir);
  if (!fs.existsSync(filePath)) {
    return { version: 0, records: [], updatedAt: new Date().toISOString() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && Array.isArray(parsed.records)) {
      return {
        version: typeof parsed.version === 'number' ? parsed.version : 0,
        records: parsed.records as InstructionRefinementRecord[],
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
      };
    }
  } catch {
    // recover with empty store
  }
  return { version: 0, records: [], updatedAt: new Date().toISOString() };
}

function mutateStore<T>(
  fn: (store: InstructionRefinementStore) => { next: InstructionRefinementStore; result: T },
  customBaseDir?: string
): T {
  const { dir, filePath, lockPath } = resolvePaths(customBaseDir);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return withNightwatchFileLock(lockPath, () => {
    const current = readStore(customBaseDir);
    const { next, result } = fn(current);
    const trimmed: InstructionRefinementStore = {
      ...next,
      records: next.records.slice(0, MAX_RECORDS),
      updatedAt: new Date().toISOString()
    };
    const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
    return result;
  });
}

export function validateInstructionDirectiveBoundary(text: string): {
  allowed: boolean;
  reason?: string;
} {
  const clean = String(text || '').trim();
  if (clean.length < 6) {
    return { allowed: false, reason: 'Directive must be at least 6 characters.' };
  }
  if (clean.length > MAX_DIRECTIVE_LENGTH) {
    return { allowed: false, reason: `Directive exceeds maximum length of ${MAX_DIRECTIVE_LENGTH} characters.` };
  }
  for (const rule of GUARDRAIL_BYPASS_PATTERNS) {
    if (rule.pattern.test(clean)) {
      return { allowed: false, reason: rule.reason };
    }
  }
  return { allowed: true };
}

function normalizeScope(raw?: string): InstructionRefinementScope {
  const s = String(raw || 'all').trim().toLowerCase();
  if (s === 'chat' || s === 'telegram') return s;
  return 'all';
}

export function listInstructionRefinements(options?: {
  status?: InstructionRefinementStatus;
  scope?: InstructionRefinementScope;
  customBaseDir?: string;
}): InstructionRefinementRecord[] {
  const store = readStore(options?.customBaseDir);
  return store.records.filter((r) => {
    if (options?.status && r.status !== options.status) return false;
    if (options?.scope && r.scope !== 'all' && r.scope !== options.scope) return false;
    return true;
  });
}

export function proposeInstructionRefinement(
  input: {
    title: string;
    directive: string;
    rationale?: string;
    scope?: string;
    proposedBy?: string;
  },
  customBaseDir?: string
): { allowed: boolean; record: InstructionRefinementRecord } {
  const cleanTitle = redactSecrets(String(input.title || '').trim()).redactedText.slice(0, 100) || 'Prompt Refinement';
  const cleanDirective = redactSecrets(String(input.directive || '').trim()).redactedText;
  const cleanRationale = input.rationale
    ? redactSecrets(String(input.rationale).trim()).redactedText.slice(0, 300)
    : undefined;
  const scope = normalizeScope(input.scope);
  const check = validateInstructionDirectiveBoundary(cleanDirective);
  const now = new Date().toISOString();

  const record = mutateStore((store) => {
    const nextVersion = store.version + 1;
    const item: InstructionRefinementRecord = {
      id: `ins_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      version: nextVersion,
      title: cleanTitle,
      directive: cleanDirective.slice(0, MAX_DIRECTIVE_LENGTH),
      rationale: cleanRationale,
      scope,
      status: check.allowed ? 'pending_review' : 'blocked_by_boundary',
      proposedBy: input.proposedBy || 'larua',
      boundaryBlockReason: check.allowed ? undefined : check.reason,
      createdAt: now,
      updatedAt: now
    };
    return {
      next: {
        version: nextVersion,
        records: [item, ...store.records],
        updatedAt: now
      },
      result: item
    };
  }, customBaseDir);

  recordActionReceipt({
    actionType: 'self_improvement',
    actor: input.proposedBy || 'larua',
    capabilityUsed: 'instruction_refinements.proposeInstructionRefinement',
    riskLevel: check.allowed ? 'low' : 'medium',
    reversible: true,
    rawInput: { id: record.id, title: record.title, scope: record.scope },
    summary: check.allowed
      ? `Proposed instruction refinement "${record.title}" (${record.id}, pending owner approval)`
      : `Blocked instruction refinement "${record.title}": ${record.boundaryBlockReason}`,
    outcome: check.allowed ? 'executed' : 'blocked',
    changedTarget: '.sovereign_state/instruction_refinements.json',
    provenance: 'Controlled self-editing proposal'
  });

  return { allowed: check.allowed, record };
}

export function approveInstructionRefinement(
  id: string,
  options?: { approvedBy?: string; authorizedByOwner?: boolean; customBaseDir?: string }
): { success: boolean; error?: string; record?: InstructionRefinementRecord } {
  if (!options?.authorizedByOwner) {
    return {
      success: false,
      error: 'OWNER_APPROVAL_REQUIRED: Applying a system-instruction refinement requires explicit owner authorization.'
    };
  }
  const now = new Date().toISOString();
  const res = mutateStore<{ success: boolean; error?: string; record?: InstructionRefinementRecord }>((store) => {
    const idx = store.records.findIndex((r) => r.id === id);
    if (idx < 0) {
      return { next: store, result: { success: false, error: `INSTRUCTION_NOT_FOUND: ${id}` } };
    }
    const target = store.records[idx];
    if (target.status === 'blocked_by_boundary') {
      return {
        next: store,
        result: {
          success: false,
          error: `BOUNDARY_BLOCKED: ${target.boundaryBlockReason || 'Directive violates immutable safety guardrails.'}`
        }
      };
    }
    if (target.status !== 'pending_review') {
      return {
        next: store,
        result: { success: false, error: `INVALID_STATUS: Refinement is currently "${target.status}".` }
      };
    }
    const recheck = validateInstructionDirectiveBoundary(target.directive);
    if (!recheck.allowed) {
      const blocked: InstructionRefinementRecord = {
        ...target,
        status: 'blocked_by_boundary',
        boundaryBlockReason: recheck.reason,
        updatedAt: now
      };
      return {
        next: { ...store, records: store.records.map((r, i) => (i === idx ? blocked : r)) },
        result: { success: false, error: `BOUNDARY_BLOCKED: ${recheck.reason}` }
      };
    }
    const updated: InstructionRefinementRecord = {
      ...target,
      status: 'active',
      approvedBy: options.approvedBy || 'owner',
      appliedAt: now,
      updatedAt: now
    };
    return {
      next: { ...store, records: store.records.map((r, i) => (i === idx ? updated : r)) },
      result: { success: true, record: updated }
    };
  }, options?.customBaseDir);

  if (res.success && res.record) {
    recordActionReceipt({
      actionType: 'self_improvement',
      actor: options.approvedBy || 'owner',
      capabilityUsed: 'instruction_refinements.approveInstructionRefinement',
      riskLevel: 'medium',
      reversible: true,
      rawInput: { id: res.record.id, version: res.record.version },
      summary: `Approved and applied instruction refinement "${res.record.title}" (${res.record.id})`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/instruction_refinements.json',
      provenance: 'Owner-approved instruction refinement'
    });
  }
  return res;
}

export function rejectInstructionRefinement(
  id: string,
  options?: { reason?: string; actor?: string; customBaseDir?: string }
): { success: boolean; error?: string; record?: InstructionRefinementRecord } {
  const now = new Date().toISOString();
  return mutateStore<{ success: boolean; error?: string; record?: InstructionRefinementRecord }>((store) => {
    const idx = store.records.findIndex((r) => r.id === id);
    if (idx < 0) {
      return { next: store, result: { success: false, error: `INSTRUCTION_NOT_FOUND: ${id}` } };
    }
    const updated: InstructionRefinementRecord = {
      ...store.records[idx],
      status: 'rejected',
      rejectedReason: options?.reason
        ? redactSecrets(String(options.reason).trim()).redactedText.slice(0, 240)
        : undefined,
      updatedAt: now
    };
    return {
      next: { ...store, records: store.records.map((r, i) => (i === idx ? updated : r)) },
      result: { success: true, record: updated }
    };
  }, options?.customBaseDir);
}

export function rollbackInstructionRefinement(
  id: string,
  options?: { actor?: string; authorizedByOwner?: boolean; customBaseDir?: string }
): { success: boolean; error?: string; record?: InstructionRefinementRecord } {
  if (!options?.authorizedByOwner) {
    return {
      success: false,
      error: 'OWNER_APPROVAL_REQUIRED: Rolling back an active instruction refinement requires owner authorization.'
    };
  }
  const now = new Date().toISOString();
  const res = mutateStore<{ success: boolean; error?: string; record?: InstructionRefinementRecord }>((store) => {
    const idx = store.records.findIndex((r) => r.id === id);
    if (idx < 0) {
      return { next: store, result: { success: false, error: `INSTRUCTION_NOT_FOUND: ${id}` } };
    }
    const updated: InstructionRefinementRecord = {
      ...store.records[idx],
      status: 'rolled_back',
      rolledBackAt: now,
      updatedAt: now
    };
    return {
      next: { ...store, records: store.records.map((r, i) => (i === idx ? updated : r)) },
      result: { success: true, record: updated }
    };
  }, options?.customBaseDir);

  if (res.success && res.record) {
    recordActionReceipt({
      actionType: 'self_improvement',
      actor: options.actor || 'owner',
      capabilityUsed: 'instruction_refinements.rollbackInstructionRefinement',
      riskLevel: 'low',
      reversible: true,
      rawInput: { id: res.record.id },
      summary: `Rolled back instruction refinement "${res.record.title}" (${res.record.id})`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/instruction_refinements.json',
      provenance: 'Owner instruction rollback'
    });
  }
  return res;
}

export function buildInstructionRefinementsPromptBlock(
  scope: 'chat' | 'telegram',
  customBaseDir?: string
): string {
  const active = listInstructionRefinements({ status: 'active', scope, customBaseDir }).slice(0, 12);
  if (active.length === 0) return '';
  const lines = active.map((r) => `• [${r.id} v${r.version}] ${r.title}: ${r.directive}`);
  return [
    'OWNER-APPROVED INSTRUCTION REFINEMENTS (active, subordinate to immutable safety guardrails):',
    ...lines
  ].join('\n');
}
