import crypto from 'node:crypto';
import { withNightwatchFileLock, redactSecrets } from '../../nightwatch/index.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStatePaths
} from '../core/stateStore.js';

export interface CompactableTurn {
  role: string;
  content: string;
  timestamp?: string;
  toolNames?: string[];
}

export interface CompactedContextSnapshot {
  id: string;
  sessionId: string;
  createdAt: string;
  compactedTurnCount: number;
  preservedTailCount: number;
  originalChars: number;
  compactedChars: number;
  estimatedTokensSaved: number;
  compressionRatio: number;
  decisions: string[];
  constraints: string[];
  openItems: string[];
  toolActions: string[];
  errorSignatures: string[];
  referencedPaths: string[];
  summaryText: string;
  preservedTail: CompactableTurn[];
}

interface CompactionStore {
  snapshots: Record<string, CompactedContextSnapshot[]>;
  updatedAt: string;
}

const STORE_FILE = 'context_compactions.json';
const STORE_LOCK = 'context_compactions.lock';
const MAX_SNAPSHOTS_PER_SESSION = 10;
const MAX_ITEMS_PER_BUCKET = 12;

function resolvePaths(customBaseDir?: string): { dir: string; filePath: string; lockPath: string } {
  const { baseDir, filePath, lockPath } = resolveStatePaths(STORE_FILE, {
    customBaseDir,
    lockFilename: STORE_LOCK
  });
  return { dir: baseDir, filePath, lockPath: lockPath! };
}

function readStore(customBaseDir?: string): CompactionStore {
  const { filePath } = resolvePaths(customBaseDir);
  const parsed = readJsonSync<Partial<CompactionStore> | null>(filePath, null);
  if (parsed && parsed.snapshots && typeof parsed.snapshots === 'object') {
    return {
      snapshots: parsed.snapshots as Record<string, CompactedContextSnapshot[]>,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  }
  return { snapshots: {}, updatedAt: new Date().toISOString() };
}

function pushUnique(bucket: string[], raw: string, maxLen = 180): void {
  const cleaned = redactSecrets(raw).redactedText.replace(/\s+/g, ' ').trim().slice(0, maxLen);
  if (!cleaned) return;
  const key = cleaned.toLowerCase();
  if (bucket.some((b) => b.toLowerCase() === key)) return;
  if (bucket.length < MAX_ITEMS_PER_BUCKET) {
    bucket.push(cleaned);
  }
}

/**
 * Deterministically compacts long-running task/session turns while preserving
 * key decisions, user constraints, open items, tool calls, errors, and file paths.
 */
export function compactContextTurns(input: {
  sessionId?: string;
  turns: CompactableTurn[];
  keepRecent?: number;
  previousSnapshot?: CompactedContextSnapshot | null;
  persist?: boolean;
  customBaseDir?: string;
}): CompactedContextSnapshot {
  const sessionId = (input.sessionId || 'default_session').trim().slice(0, 80) || 'default_session';
  const turns = Array.isArray(input.turns) ? input.turns : [];
  const keepRecent = Math.max(1, Math.min(input.keepRecent ?? 6, 30));

  const splitIndex = Math.max(0, turns.length - keepRecent);
  const olderTurns = turns.slice(0, splitIndex);
  const preservedTail = turns.slice(splitIndex).map((t) => ({
    role: String(t.role || 'user'),
    content: String(t.content || ''),
    timestamp: t.timestamp,
    toolNames: Array.isArray(t.toolNames) ? t.toolNames.slice(0, 20) : undefined
  }));

  const prev = input.previousSnapshot;
  const decisions: string[] = prev ? [...prev.decisions] : [];
  const constraints: string[] = prev ? [...prev.constraints] : [];
  const openItems: string[] = prev ? [...prev.openItems] : [];
  const toolActions: string[] = prev ? [...prev.toolActions] : [];
  const errorSignatures: string[] = prev ? [...prev.errorSignatures] : [];
  const referencedPaths: string[] = prev ? [...prev.referencedPaths] : [];

  for (const turn of olderTurns) {
    const text = String(turn.content || '');
    for (const tool of turn.toolNames || []) {
      pushUnique(toolActions, `tool:${tool}`, 80);
    }

    const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => s.length >= 12);
    for (const s of sentences) {
      if (/\b(decided|agreed|we will|proceed with|approved|confirmed|chosen|let's use)\b/i.test(s)) {
        pushUnique(decisions, s);
      }
      if (/\b(must|never|do not|don't|always|keep|preserve|constraint|requirement|only)\b/i.test(s)) {
        pushUnique(constraints, s);
      }
      if (/\b(todo|pending|remaining|next step|follow up|still need|blocked|awaiting)\b/i.test(s) || s.endsWith('?')) {
        pushUnique(openItems, s);
      }
      if (/\b(error|failed|exception|timeout|403|401|404|429|crash|bug|broken)\b/i.test(s)) {
        pushUnique(errorSignatures, s);
      }
    }

    const pathMatches = text.match(/(?:\.?\/)?[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)+\.(?:ts|tsx|js|jsx|json|md|py|sql|zip|pdf|docx)/g);
    if (pathMatches) {
      for (const p of pathMatches) pushUnique(referencedPaths, p, 120);
    }
  }

  const sections: string[] = [];
  if (constraints.length > 0) sections.push(`Constraints:\n- ${constraints.join('\n- ')}`);
  if (decisions.length > 0) sections.push(`Decisions:\n- ${decisions.join('\n- ')}`);
  if (openItems.length > 0) sections.push(`Open Items:\n- ${openItems.join('\n- ')}`);
  if (toolActions.length > 0) sections.push(`Tools Used: ${toolActions.join(', ')}`);
  if (errorSignatures.length > 0) sections.push(`Errors Seen:\n- ${errorSignatures.join('\n- ')}`);
  if (referencedPaths.length > 0) sections.push(`Files Referenced: ${referencedPaths.join(', ')}`);

  const compactedCount = (prev?.compactedTurnCount ?? 0) + olderTurns.length;
  const summaryText =
    sections.length > 0
      ? `[COMPACTED_CONTEXT turns=${compactedCount}]\n${sections.join('\n\n')}\n[/COMPACTED_CONTEXT]`
      : `[COMPACTED_CONTEXT turns=${compactedCount}] Earlier turns contained no high-salience constraints, decisions, or errors. [/COMPACTED_CONTEXT]`;

  const originalChars = turns.reduce((acc, t) => acc + String(t.content || '').length, 0);
  const tailChars = preservedTail.reduce((acc, t) => acc + t.content.length, 0);
  const compactedChars = summaryText.length + tailChars;
  const charsSaved = Math.max(0, originalChars - compactedChars);

  const snapshot: CompactedContextSnapshot = {
    id: `cmp_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    sessionId,
    createdAt: new Date().toISOString(),
    compactedTurnCount: compactedCount,
    preservedTailCount: preservedTail.length,
    originalChars,
    compactedChars,
    estimatedTokensSaved: Math.round(charsSaved / 4),
    compressionRatio: originalChars > 0 ? Number((compactedChars / originalChars).toFixed(3)) : 1,
    decisions,
    constraints,
    openItems,
    toolActions,
    errorSignatures,
    referencedPaths,
    summaryText,
    preservedTail
  };

  if (input.persist !== false) {
    const { dir, filePath, lockPath } = resolvePaths(input.customBaseDir);
    ensureDir(dir);
    withNightwatchFileLock(lockPath, () => {
      const store = readStore(input.customBaseDir);
      const list = store.snapshots[sessionId] || [];
      store.snapshots[sessionId] = [snapshot, ...list].slice(0, MAX_SNAPSHOTS_PER_SESSION);
      store.updatedAt = new Date().toISOString();
      atomicWriteJsonSync(filePath, store, { spaces: 2, ensureParent: false });
    });
  }

  return snapshot;
}

export function getLatestCompaction(
  sessionId: string,
  customBaseDir?: string
): CompactedContextSnapshot | null {
  const store = readStore(customBaseDir);
  return store.snapshots[sessionId]?.[0] || null;
}

export function getCompactionStats(customBaseDir?: string): {
  sessionsCompacted: number;
  totalSnapshots: number;
  totalTokensSaved: number;
} {
  const store = readStore(customBaseDir);
  const entries = Object.values(store.snapshots);
  let totalSnapshots = 0;
  let totalTokensSaved = 0;
  for (const list of entries) {
    totalSnapshots += list.length;
    for (const s of list) totalTokensSaved += s.estimatedTokensSaved || 0;
  }
  return {
    sessionsCompacted: entries.filter((l) => l.length > 0).length,
    totalSnapshots,
    totalTokensSaved
  };
}
