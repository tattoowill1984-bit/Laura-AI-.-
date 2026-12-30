import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  EpistemicCategory,
  MemoryType,
  MemoryProvenance,
  MemoryRevision,
  UnifiedMemoryItem,
  MemorySearchResult,
  SovereignMemoryItem
} from './src/types.js';
import { withCenturyMemory, nowUtcTs, type LayerName } from './century_memory.js';
import { recordActionReceipt } from './action_receipts.js';
import { atomicWriteJsonSync, ensureDir } from './server/core/stateStore.js';
import {
  buildDualTimestamps,
  evaluateMemoryDecay,
  type MemoryPinMode,
  type MemoryTierNumber,
  type MemoryWriteSource
} from './server/core/memoryDecay.js';

// ==========================================
// 1. STORAGE PATHS & CONSTANTS
// ==========================================
const STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const UNIFIED_MEMORY_FILE = path.join(STATE_DIR, 'unified_memory.json');
const LEGACY_LONG_TERM_FILE = path.join(STATE_DIR, 'long_term_memory.json');
const AUDIT_LEDGER_FILE = path.join(STATE_DIR, 'ledger.log');
const TOMBSTONES_FILE = path.join(STATE_DIR, 'memory_accountability_tombstones.json');

function resolveMemoryPaths(customBaseDir?: string): {
  baseDir: string;
  unifiedFile: string;
  legacyFile: string;
  auditLedgerFile: string;
  tombstonesFile: string;
} {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : STATE_DIR;
  return {
    baseDir,
    unifiedFile: path.join(baseDir, 'unified_memory.json'),
    legacyFile: path.join(baseDir, 'long_term_memory.json'),
    auditLedgerFile: path.join(baseDir, 'ledger.log'),
    tombstonesFile: path.join(baseDir, 'memory_accountability_tombstones.json')
  };
}

export interface MemoryTombstoneRecord {
  id: string;
  targetId: string;
  targetKey: string;
  action: 'archived' | 'hard_deleted' | 'pruned';
  reason: string;
  actor: string;
  contentDigestSha256: string;
  priorProvenance: string;
  reversible: boolean;
  timestamp: string;
}

function appendMemoryTombstone(
  record: Omit<MemoryTombstoneRecord, 'id' | 'timestamp'>,
  customBaseDir?: string
): MemoryTombstoneRecord {
  const paths = resolveMemoryPaths(customBaseDir);
  ensureStateDir(paths.baseDir);
  let existing: MemoryTombstoneRecord[] = [];
  if (fs.existsSync(paths.tombstonesFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.tombstonesFile, 'utf8'));
      if (Array.isArray(parsed)) existing = parsed;
    } catch {
      existing = [];
    }
  }
  const full: MemoryTombstoneRecord = {
    id: `tomb_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ...record
  };
  existing.unshift(full);
  safeWriteJsonSync(paths.tombstonesFile, existing.slice(0, 500), paths.baseDir);
  return full;
}

export function getUnifiedMemoryTombstones(limit: number = 100, customBaseDir?: string): MemoryTombstoneRecord[] {
  const paths = resolveMemoryPaths(customBaseDir);
  if (!fs.existsSync(paths.tombstonesFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.tombstonesFile, 'utf8'));
    return Array.isArray(parsed) ? parsed.slice(0, limit) : [];
  } catch {
    return [];
  }
}

export interface MemoryStoreData {
  version: string;
  lastUpdated: string;
  items: UnifiedMemoryItem[];
}

// Memory in-memory cache (only used for default production directory)
let cachedStore: MemoryStoreData | null = null;

function ensureStateDir(baseDir: string = STATE_DIR): void {
  ensureDir(baseDir);
}

// Atomic file write using temporary file & rename
function safeWriteJsonSync(filePath: string, data: any, baseDir: string = path.dirname(filePath)): void {
  ensureDir(baseDir);
  atomicWriteJsonSync(filePath, data, { spaces: 2, ensureParent: false });
}

// ==========================================
// 2. PRIVACY & SENSITIVE DATA SCRUBBING
// ==========================================
export function sanitizeMemoryContent(text: string): string {
  if (!text || typeof text !== 'string') return '';
  let cleaned = text;
  cleaned = cleaned.replace(/(AIza[0-9A-Za-z-_]{25,45})/g, '[REDACTED_SECRET]');
  cleaned = cleaned.replace(/(sk-[a-zA-Z0-9_-]{20,})/g, '[REDACTED_SECRET]');
  cleaned = cleaned.replace(/(ghp_[a-zA-Z0-9]{36})/g, '[REDACTED_SECRET]');
  cleaned = cleaned.replace(/(larua_(?:admin|oper|insp|sess)_[a-f0-9]{16,})/gi, '[REDACTED_SECRET]');
  cleaned = cleaned.replace(/(bearer\s+)[a-zA-Z0-9_\-\.]{8,}/gi, '$1[REDACTED_SECRET]');
  cleaned = cleaned.replace(
    /((?:LARUA_BRIDGE_API_KEY|CUSTOM_GEMINI_API_KEY|GEMINI_API_KEY|OPENAI_API_KEY|password|secret)\s*[:=]\s*['"]?)[^\s'",]{4,}/gi,
    '$1[REDACTED_SECRET]'
  );

  // Redact exact literal matches of configured server secrets so custom key formats cannot persist to memory
  const runtimeSecrets = [
    process.env.LARUA_BRIDGE_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.CUSTOM_GEMINI_API_KEY,
    process.env.GEMINI_API_KEY
  ];
  for (const secretVal of runtimeSecrets) {
    const trimmed = typeof secretVal === 'string' ? secretVal.trim() : '';
    if (trimmed.length >= 8 && cleaned.includes(trimmed)) {
      cleaned = cleaned.split(trimmed).join('[REDACTED_SECRET]');
    }
  }
  return cleaned;
}

/**
 * Detects pasted developer session recaps, compiler diagnostics, test logs, stack traces,
 * and assistant status dumps so they never pollute persistent user memory or learning rules.
 */
export function isDeveloperOrAssistantNoise(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  // Compiler diagnostics, test runner logs, stack traces, diffs
  if (
    /\bTS\d{4}\b/.test(trimmed) ||
    /\btsc\s+--noEmit\b|\btsx\s+--test\b|\bnode\s+--test\b|\bnpm\s+run\s+(?:lint|test|build)\b/i.test(trimmed) ||
    /\bassert\.(?:equal|deepEqual|ok|match|rejects|throws)\b/.test(trimmed) ||
    /\b(?:All tests and build checks|Ran for \d+m\s+\d+s|Exited with code)\b/i.test(trimmed) ||
    /^\s*at\s+[\w.$]+\s*\([^)]+:\d+:\d+\)/m.test(trimmed) ||
    /```[\s\S]*```/.test(trimmed)
  ) {
    return true;
  }

  // Developer patch notes / multi-file architecture recaps / internal baseline strings
  if (
    /\/[a-z0-9_.-]+\.tsx?\b[\s\S]{0,160}\b(?:Forwarded|Modified|Updated|Refactored|Removed|Added|Deleted)\b/i.test(trimmed) ||
    /\bChecked internal baseline for\b/i.test(trimmed) ||
    /\bUpgraded due-commitment follow-through handling\b/i.test(trimmed) ||
    /\bReconciles Logistics follow-through\b/i.test(trimmed) ||
    /\bForwarded customBaseDir\b/i.test(trimmed) ||
    /\bcontinuous multimodal ingestion \(the senses\b/i.test(trimmed)
  ) {
    return true;
  }

  // Multi-line pasted source code / JSON dumps
  const lines = trimmed.split(/\r?\n/);
  if (lines.length >= 6) {
    const codeLineCount = lines.filter((l) =>
      /^\s*(?:import\s+|export\s+|const\s+|let\s+|function\s+|async\s+|interface\s+|type\s+|assert\.|[{}\[\]])/.test(l)
    ).length;
    if (codeLineCount >= 2) return true;
  }

  return false;
}

// ==========================================
// 3. SEEDING & MIGRATION OF EXISTING MEMORIES
// ==========================================
function buildDefaultUnifiedSeed(): UnifiedMemoryItem[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'mem_core_identity',
      type: 'VERIFIED_FACT',
      key: 'identity_engine_profile',
      content: 'Larua AI is an autonomous cognitive assistant operating with verifiable evidence, search grounding, dialectical conflict resolution, and persistent memory continuity.',
      confidence: 1.0,
      provenance: {
        source: 'System Core Configuration & Verified Architecture',
        sourceType: 'system',
        verifiedAt: now,
        verifiedBy: 'system_manifest'
      },
      tags: ['identity', 'architecture', 'verified'],
      version: 1,
      status: 'active',
      pinned: true,
      createdAt: now,
      updatedAt: now,
      accessCount: 10
    },
    {
      id: 'mem_project_decision_stack',
      type: 'PROJECT_DECISION',
      key: 'project_technical_stack',
      content: 'Project Larua runs on Node.js/Express with Vite/React, Tailwind CSS, TypeScript, and local SQLite (century_memory.db) and open memory state in .sovereign_state.',
      confidence: 1.0,
      provenance: {
        source: 'Workspace Package and Configuration Inspection',
        sourceType: 'file',
        context: 'package.json, server.ts, vite.config.ts',
        verifiedAt: now,
        verifiedBy: 'filesystem_audit'
      },
      tags: ['stack', 'express', 'react', 'vite', 'typescript'],
      version: 1,
      status: 'active',
      pinned: true,
      createdAt: now,
      updatedAt: now,
      accessCount: 8
    },
    {
      id: 'mem_anti_consensus_protocol',
      type: 'PROJECT_DECISION',
      key: 'non_averaging_dialectics',
      content: 'When evaluating contradictory technical claims, Larua applies explicit dialectical protocols (REVISE, CONTEXTUALIZE, BRANCH, DEFER, REJECT) rather than averaging competing claims into false consensus.',
      confidence: 1.0,
      provenance: {
        source: 'Contradiction Kernel Protocol Specification',
        sourceType: 'system',
        verifiedAt: now,
        verifiedBy: 'contradiction_kernel'
      },
      tags: ['dialectics', 'reasoning', 'protocols'],
      version: 1,
      status: 'active',
      pinned: true,
      createdAt: now,
      updatedAt: now,
      accessCount: 6
    }
  ];
}

/**
 * Loads the unified memory store from disk.
 * Migrates existing legacy memories if present to preserve all user data.
 */
export function loadUnifiedMemoryStore(customBaseDir?: string): MemoryStoreData {
  if (!customBaseDir && cachedStore) {
    return cachedStore;
  }

  const paths = resolveMemoryPaths(customBaseDir);
  ensureStateDir(paths.baseDir);

  if (fs.existsSync(paths.unifiedFile)) {
    try {
      const data = fs.readFileSync(paths.unifiedFile, 'utf8');
      const parsedStore = JSON.parse(data);
      if (parsedStore && Array.isArray(parsedStore.items)) {
        if (!customBaseDir) {
          cachedStore = parsedStore;
        }
        return parsedStore;
      }
    } catch (err) {
      console.warn('[MemoryEngine] Failed to parse unified_memory.json, recovering from backup or legacy store:', err);
    }
  }

  // Check legacy long_term_memory.json to migrate user data seamlessly
  const seedItems = buildDefaultUnifiedSeed();
  if (fs.existsSync(paths.legacyFile)) {
    try {
      const legacyRaw = fs.readFileSync(paths.legacyFile, 'utf8');
      const legacyItems: SovereignMemoryItem[] = JSON.parse(legacyRaw);
      if (Array.isArray(legacyItems)) {
        for (const leg of legacyItems) {
          // Check if already in seed
          const exists = seedItems.some(s => s.key === leg.key || s.id === leg.id);
          if (!exists) {
            let mType: MemoryType = 'VERIFIED_FACT';
            let srcType: MemoryProvenance['sourceType'] = 'system';
            if (leg.category === 'user_model') {
              mType = 'USER_STATEMENT';
              srcType = 'user';
            } else if (leg.category === 'directive') {
              mType = 'PROJECT_DECISION';
              srcType = 'system';
            } else if (leg.category === 'epiphany') {
              mType = 'INFERENCE';
              srcType = 'inference';
            }

            seedItems.push({
              id: leg.id || 'mem_' + Math.random().toString(36).substr(2, 9),
              type: mType,
              key: leg.key || 'migrated_key_' + Math.random().toString(36).substr(2, 6),
              content: leg.content || '',
              confidence: leg.confidence || 0.95,
              provenance: {
                source: leg.category === 'user_model' ? 'User Conversation Turn' : 'Legacy Sovereign Storage',
                sourceType: srcType,
                verifiedAt: leg.category === 'user_model' ? leg.createdAt : undefined
              },
              tags: [leg.category || 'general', 'migrated'],
              version: 1,
              status: 'active',
              pinned: leg.category === 'user_model' || leg.category === 'directive',
              createdAt: leg.createdAt || new Date().toISOString(),
              updatedAt: leg.updatedAt || new Date().toISOString(),
              accessCount: 1
            });
          }
        }
      }
    } catch (err) {
      console.warn('[MemoryEngine] Notice reading legacy long_term_memory:', err);
    }
  }

  const freshStore: MemoryStoreData = {
    version: '2.0.0',
    lastUpdated: new Date().toISOString(),
    items: seedItems
  };
  if (!customBaseDir) {
    cachedStore = freshStore;
  }

  try {
    safeWriteJsonSync(paths.unifiedFile, freshStore, paths.baseDir);
    syncLegacyLongTermFile(freshStore.items, customBaseDir);
  } catch (err) {
    console.warn('[MemoryEngine] Notice saving initial unified store:', err);
  }

  return freshStore;
}

/**
 * Keeps legacy long_term_memory.json in sync for backward compatibility with existing views.
 */
function syncLegacyLongTermFile(items: UnifiedMemoryItem[], customBaseDir?: string): void {
  try {
    const paths = resolveMemoryPaths(customBaseDir);
    const legacyItems: SovereignMemoryItem[] = items
      .filter(i => i.status === 'active')
      .map(i => {
        let cat: SovereignMemoryItem['category'] = 'core_fact';
        if (i.type === 'USER_STATEMENT') cat = 'user_model';
        else if (i.type === 'PROJECT_DECISION') cat = 'directive';
        else if (i.type === 'UNFINISHED_TASK') cat = 'directive';
        else if (i.type === 'INFERENCE' || i.type === 'UNCERTAIN') cat = 'epiphany';
        else if (i.type === 'VERIFIED_FACT') cat = 'core_fact';

        return {
          id: i.id,
          category: cat,
          key: i.key,
          content: i.content,
          confidence: i.confidence,
          createdAt: i.createdAt,
          updatedAt: i.updatedAt
        };
      });

    safeWriteJsonSync(paths.legacyFile, legacyItems, paths.baseDir);
  } catch {}
}

export function saveUnifiedMemoryStore(store: MemoryStoreData, customBaseDir?: string): void {
  const paths = resolveMemoryPaths(customBaseDir);
  store.lastUpdated = new Date().toISOString();
  if (!customBaseDir) {
    cachedStore = store;
  }
  safeWriteJsonSync(paths.unifiedFile, store, paths.baseDir);
  syncLegacyLongTermFile(store.items, customBaseDir);
}

function logMemoryAudit(type: string, details: Record<string, any>, customBaseDir?: string): void {
  try {
    const paths = resolveMemoryPaths(customBaseDir);
    ensureStateDir(paths.baseDir);
    const entry = JSON.stringify({
      id: 'mem_aud_' + Math.random().toString(36).substr(2, 9),
      type,
      details,
      timestamp: new Date().toISOString()
    }) + '\n';
    fs.appendFileSync(paths.auditLedgerFile, entry, 'utf8');
  } catch {}
}

// ==========================================
// 4. TEXT TOKENIZATION & SIMILARITY UTILITIES
// ==========================================
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'were',
  'will', 'would', 'there', 'their', 'what', 'when', 'which', 'about',
  'into', 'then', 'also', 'some', 'could', 'other', 'than', 'only',
  'how', 'why', 'who', 'where', 'actually', 'really', 'just', 'best',
  'guess', 'think', 'know', 'does', 'did', 'can', 'should', 'you',
  'your', 'yours', 'mine', 'ours', 'they', 'them', 'been', 'being',
  'has', 'had', 'make', 'making', 'creating', 'maintaining', 'working',
  'real', 'actual', 'okay', 'sure', 'please', 'tell', 'show', 'give',
  'help', 'are', 'was', 'not', 'but', 'out', 'all', 'any'
]);

function normalizeStem(token: string): string {
  const lower = token.toLowerCase();
  if (lower.length <= 4) return lower;
  return lower.replace(/(?:ing|ed|es|ies|s)$/i, (m) => (m.toLowerCase() === 'ies' ? 'y' : ''));
}

function matchesTokenLexically(fullText: string, token: string): boolean {
  if (token.includes('_') || token.includes('-') || token.length >= 9) {
    if (fullText.includes(token)) return true;
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(fullText)) {
    return true;
  }
  const stem = normalizeStem(token);
  if (stem.length >= 4 && stem !== token.toLowerCase()) {
    const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escapedStem}[a-z]*`, 'i').test(fullText);
  }
  return false;
}

export function tokenizeText(text: string): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 2 && !STOP_WORDS.has(t));
}

export function computeJaccardSimilarity(textA: string, textB: string): number {
  const setA = new Set(tokenizeText(textA));
  const setB = new Set(tokenizeText(textB));
  if (setA.size === 0 && setB.size === 0) return 1.0;
  if (setA.size === 0 || setB.size === 0) return 0.0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// ==========================================
// 5. SEARCHABLE RETRIEVAL & RELEVANCE RANKING
// ==========================================
export interface MemorySearchOptions {
  query?: string;
  types?: MemoryType[];
  tags?: string[];
  status?: 'active' | 'archived' | 'superseded' | 'all';
  limit?: number;
  minConfidence?: number;
  sinceMs?: number;
  untilMs?: number;
  nowMs?: number;
  customBaseDir?: string;
  includeCentury?: boolean;
}

function formatMemoryRelativeAge(isoOrMs: string | number | undefined, nowMs: number): string {
  if (!isoOrMs) return 'unknown age';
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return 'unknown age';
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  return `${diffDays}d ago`;
}

export function searchMemories(options: MemorySearchOptions = {}): MemorySearchResult[] {
  const store = loadUnifiedMemoryStore(options.customBaseDir);
  const {
    query = '',
    types,
    tags,
    status = 'active',
    limit = 20,
    minConfidence = 0.0
  } = options;

  const rawTokens = tokenizeText(query);
  const normalizedQuery = query.trim().toLowerCase();

  const results: MemorySearchResult[] = [];
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const hasTemporalQueryCue = /\b(recent|latest|today|yesterday|earlier|just now|this week|current|now)\b/i.test(
    query
  );

  for (const item of store.items) {
    // Status filter
    if (status !== 'all' && item.status !== status) continue;

    // Type filter
    if (types && types.length > 0 && !types.includes(item.type)) continue;

    // Confidence filter
    if (item.confidence < minConfidence) continue;

    // Time window filter
    const itemMs = Date.parse(item.updatedAt || item.createdAt);
    if (typeof options.sinceMs === 'number' && (!Number.isFinite(itemMs) || itemMs < options.sinceMs)) continue;
    if (typeof options.untilMs === 'number' && (!Number.isFinite(itemMs) || itemMs > options.untilMs)) continue;

    // Tag filter
    if (tags && tags.length > 0) {
      const hasTag = tags.some(t => item.tags.map(it => it.toLowerCase()).includes(t.toLowerCase()));
      if (!hasTag) continue;
    }

    const itemFullText = `${item.key} ${item.content} ${item.tags.join(' ')} ${item.provenance.source}`.toLowerCase();
    const matchedTokens: string[] = [];

    let relevanceScore = 50; // Baseline for unqueried list
    let matchExplanation = 'General index retrieval';

    if (rawTokens.length > 0) {
      let tokenHits = 0;
      for (const token of rawTokens) {
        if (matchesTokenLexically(itemFullText, token)) {
          tokenHits++;
          matchedTokens.push(token);
        }
      }

      if (tokenHits === 0) {
        continue; // No lexical match
      }

      // Base score from token hit ratio
      const tokenRatio = tokenHits / rawTokens.length;
      relevanceScore = Math.round(tokenRatio * 60);

      // Exact phrase bonus in content or key (+25)
      if (normalizedQuery.length > 3 && (item.content.toLowerCase().includes(normalizedQuery) || item.key.toLowerCase().includes(normalizedQuery))) {
        relevanceScore += 25;
        matchExplanation = 'Exact phrase match in memory content/key';
      } else {
        matchExplanation = `Lexical match on tokens: ${matchedTokens.slice(0, 4).join(', ')}`;
      }
    }

    // Provenance & Epistemic Authority Boost
    if (item.type === 'USER_STATEMENT') {
      relevanceScore += 20; // Direct user statements have high epistemic priority
    } else if (item.type === 'PROJECT_DECISION') {
      relevanceScore += 18;
    } else if (item.type === 'VERIFIED_FACT') {
      relevanceScore += 15;
    } else if (item.type === 'UNFINISHED_TASK') {
      relevanceScore += 12;
    } else if (item.type === 'UNCERTAIN') {
      relevanceScore -= 10; // Penalize uncertain hypotheses
    }

    // Confidence scaling (+ up to 10 points)
    relevanceScore += Math.round((item.confidence || 0.5) * 10);

    // Pinned bonus (+15)
    if (item.pinned) {
      relevanceScore += 15;
    }

    // Tiered exponential half-life decay calibration (respects event_time vs ingestion_time, floor, and retrieval reinforcement)
    const tierForItem: MemoryTierNumber =
      item.pin_mode === 'invariant'
        ? 6
        : item.pinned
        ? 5
        : item.type === 'UNFINISHED_TASK'
        ? 3
        : item.type === 'INFERENCE' || item.type === 'UNCERTAIN'
        ? 2
        : 4;
    const decayEval = evaluateMemoryDecay(
      {
        tier: tierForItem,
        event_time: item.event_time || item.createdAt || item.updatedAt,
        ingestion_time: item.ingestion_time || item.updatedAt || item.createdAt,
        half_life_hours: item.half_life_hours,
        pin_mode: item.pin_mode || (item.pinned ? 'pinned' : 'none'),
        retrieval_count: item.retrieval_count ?? item.accessCount ?? 0
      },
      nowMs
    );
    item.decayWeight = decayEval.weight;
    item.skewHours = decayEval.skewHours;
    if (Number.isFinite(itemMs) || decayEval.isInvariant) {
      const recencyMultiplier = hasTemporalQueryCue ? 1.5 : 1.0;
      const decayDelta = Math.round((decayEval.weight * 18 - 10) * recencyMultiplier);
      if (decayEval.isInvariant) {
        relevanceScore += 10;
      } else if (decayDelta >= 0) {
        relevanceScore += decayDelta;
      } else if (!item.pinned) {
        relevanceScore = Math.max(8, relevanceScore + decayDelta);
      }
    }

    relevanceScore = Math.min(100, Math.max(0, relevanceScore));

    results.push({
      item,
      relevanceScore,
      matchedTokens,
      matchExplanation
    });
  }

  // Unify retrieval with authoritative century_memory.db when active items are requested
  const centuryDbPath = resolveMemoryPaths(options.customBaseDir).baseDir;
  const shouldIncludeCentury =
    options.includeCentury !== false &&
    (status === 'active' || status === 'all') &&
    (Boolean(options.customBaseDir) || fs.existsSync(path.join(centuryDbPath, 'century_memory.db')));

  if (shouldIncludeCentury) {
    try {
      withCenturyMemory(options.customBaseDir, (century) => {
        const seenKeys = new Set(store.items.map((it) => it.key.toLowerCase()));
        const seenContent = new Set(store.items.map((it) => it.content.toLowerCase()));
        const now = nowUtcTs();

        for (const topic of century.listTopics()) {
          if (seenKeys.has(topic.toLowerCase())) continue;
          const active = century.activeBeliefs(topic, now, now);
          for (const b of active) {
            if (b.encrypted || b.quarantinedAt) continue;
            if (seenContent.has(b.conclusion.toLowerCase())) continue;

            const inferredType: MemoryType = b.trustState === 'verified' ? 'VERIFIED_FACT' : 'USER_STATEMENT';
            if (types && types.length > 0 && !types.includes(inferredType)) continue;
            if (b.confidence < minConfidence) continue;

            const itemIso = b.txFrom || b.validFrom;
            const itemMs = Date.parse(itemIso);
            if (typeof options.sinceMs === 'number' && (!Number.isFinite(itemMs) || itemMs < options.sinceMs)) continue;
            if (typeof options.untilMs === 'number' && (!Number.isFinite(itemMs) || itemMs > options.untilMs)) continue;

            const candidateTags = ['century_belief', b.trustState];
            if (tags && tags.length > 0) {
              const hasTag = tags.some((t) => candidateTags.includes(t.toLowerCase()));
              if (!hasTag) continue;
            }

            const fullText = `${b.topic} ${b.conclusion} ${b.sourceId}`.toLowerCase();
            const matchedTokens: string[] = [];
            let score = 52;
            if (rawTokens.length > 0) {
              let tokenHits = 0;
              for (const tok of rawTokens) {
                if (matchesTokenLexically(fullText, tok)) {
                  tokenHits++;
                  matchedTokens.push(tok);
                }
              }
              if (tokenHits === 0) continue;
              score = Math.round((tokenHits / rawTokens.length) * 60);
              if (normalizedQuery.length > 3 && (b.conclusion.toLowerCase().includes(normalizedQuery) || b.topic.toLowerCase().includes(normalizedQuery))) {
                score += 25;
              }
            }
            score = Math.min(100, Math.max(0, score + Math.round((b.confidence || 0.5) * 10) + 15));

            seenKeys.add(b.topic.toLowerCase());
            seenContent.add(b.conclusion.toLowerCase());
            results.push({
              item: {
                id: b.beliefId,
                type: inferredType,
                key: b.topic,
                content: b.conclusion,
                confidence: b.confidence,
                provenance: {
                  source: `Century Belief (${b.sourceId})`,
                  sourceType: 'system',
                  context: b.revisionReason
                },
                tags: candidateTags,
                version: 1,
                status: 'active',
                createdAt: b.validFrom,
                updatedAt: b.txFrom,
                accessCount: 1
              },
              relevanceScore: score,
              matchedTokens,
              matchExplanation: 'Active canonical Century Memory belief'
            });
          }
        }

        if (query.trim().length > 0) {
          const hybridHits = century.searchHybrid(query, { k: Math.min(8, limit) });
          for (const rec of hybridHits) {
            if (seenContent.has(rec.content.toLowerCase())) continue;
            const inferredType: MemoryType = rec.trustState === 'verified' ? 'VERIFIED_FACT' : 'PROJECT_DECISION';
            if (types && types.length > 0 && !types.includes(inferredType)) continue;
            const conf = rec.trustState === 'verified' ? 1.0 : 0.85;
            if (conf < minConfidence) continue;

            const itemMs = Date.parse(rec.createdAt);
            if (typeof options.sinceMs === 'number' && (!Number.isFinite(itemMs) || itemMs < options.sinceMs)) continue;
            if (typeof options.untilMs === 'number' && (!Number.isFinite(itemMs) || itemMs > options.untilMs)) continue;

            const candidateTags = ['century_record', rec.layer];
            if (tags && tags.length > 0) {
              const hasTag = tags.some((t) => candidateTags.includes(t.toLowerCase()));
              if (!hasTag) continue;
            }

            const fullText = `${rec.recordId} ${rec.content} ${rec.origin}`.toLowerCase();
            const matchedTokens = rawTokens.filter((tok) => matchesTokenLexically(fullText, tok));
            if (rawTokens.length > 0 && matchedTokens.length === 0) continue;

            seenContent.add(rec.content.toLowerCase());
            results.push({
              item: {
                id: rec.recordId,
                type: inferredType,
                key: rec.recordId,
                content: rec.content,
                confidence: conf,
                provenance: {
                  source: `Century Record (${rec.origin})`,
                  sourceType: 'system'
                },
                tags: candidateTags,
                version: 1,
                status: 'active',
                createdAt: rec.createdAt,
                updatedAt: rec.createdAt,
                accessCount: 1
              },
              relevanceScore: Math.min(99, Math.round(70 + rec.hybridScore * 20)),
              matchedTokens,
              matchExplanation: `Canonical Century Memory (${rec.layer}) match`
            });
          }
        }
      });
    } catch {
      // non-fatal if Century DB is unavailable
    }
  }

  // Sort descending by relevance score, then confidence, then updatedAt
  results.sort((a, b) => {
    if (b.relevanceScore !== a.relevanceScore) {
      return b.relevanceScore - a.relevanceScore;
    }
    if (b.item.confidence !== a.item.confidence) {
      return b.item.confidence - a.item.confidence;
    }
    return new Date(b.item.updatedAt).getTime() - new Date(a.item.updatedAt).getTime();
  });

  return results.slice(0, limit);
}

export function syncUnifiedItemToCentury(
  item: UnifiedMemoryItem,
  action: 'create' | 'update' | 'verify' | 'archive' | 'delete' | 'prune',
  options?: { customBaseDir?: string; reason?: string; actor?: string; syncCentury?: boolean }
): { synced: boolean; recordId?: string; beliefId?: string; quarantinedCount?: number; receiptId?: string } {
  const shouldSync =
    Boolean(options?.customBaseDir) || Boolean(options?.syncCentury) || process.env.NODE_ENV !== 'test';
  if (!shouldSync) {
    return { synced: false };
  }

  const cleanTopic = item.key.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const stamp = nowUtcTs();

  return withCenturyMemory(options?.customBaseDir, (century) => {
    if (action === 'archive' || action === 'delete' || action === 'prune') {
      let quarantinedCount = 0;
      const reason = options?.reason || `Memory ${action} on [${cleanTopic}]`;
      const actor = options?.actor || 'larua-memory-engine';

      const activeBelief = century.latestActiveBelief(cleanTopic);
      if (activeBelief && !activeBelief.quarantinedAt) {
        try {
          century.quarantineRecord(activeBelief.sourceId, stamp, reason, actor);
          quarantinedCount++;
        } catch {
          // ignore if sourceId is a summary or external ref
        }
      }

      const candidates = century.searchIndex(cleanTopic, 8);
      for (const cid of candidates) {
        if (cid.startsWith(`UMEM-${cleanTopic}-`)) {
          const rec = century.readRecord(cid);
          if (rec && !rec.quarantinedAt) {
            try {
              century.quarantineRecord(cid, stamp, reason, actor);
              quarantinedCount++;
            } catch {
              // ignore duplicate
            }
          }
        }
      }

      const resolvedDbPath = path.join(resolveMemoryPaths(options?.customBaseDir).baseDir, 'century_memory.db');
      const receipt = recordActionReceipt({
        actionType: 'memory_write',
        actor,
        capabilityUsed: 'century_memory.quarantineRecord',
        riskLevel: 'low',
        reversible: action === 'archive',
        rawInput: { key: cleanTopic, action, quarantinedCount },
        summary: `Propagated memory ${action} for [${cleanTopic}] to Century Memory (${quarantinedCount} record(s) quarantined)`,
        outcome: 'executed',
        changedTarget: resolvedDbPath,
        provenance: `Memory accountability (${action})`,
        receiptCategory: 'internal_diagnostic',
        customBaseDir: options?.customBaseDir
      });

      return { synced: true, quarantinedCount, receiptId: receipt.id };
    }

    const layer: LayerName =
      item.type === 'VERIFIED_FACT' || item.type === 'PROJECT_DECISION'
        ? 'semantic'
        : item.type === 'INFERENCE' || item.type === 'UNCERTAIN'
        ? 'working'
        : 'episodic';
    const hasVerificationEvidence = Boolean(
      item.provenance?.verifiedAt || item.provenance?.verifiedBy
    );
    const trustState =
      item.type === 'VERIFIED_FACT' && hasVerificationEvidence
        ? 'verified'
        : item.type === 'INFERENCE' || item.type === 'UNCERTAIN'
        ? 'unverified'
        : item.type === 'PROJECT_DECISION' || item.type === 'USER_STATEMENT'
        ? 'corroborated'
        : 'unverified';
    const isPrivate = item.tags.some((t) => /^(private|confidential|secret)$/i.test(t));
    const recordId = `UMEM-${cleanTopic}-v${item.version || 1}-${crypto.randomBytes(3).toString('hex')}`;

    century.ingestRecord(
      recordId,
      layer,
      item.content,
      `unified_memory:${item.provenance.sourceType}:${item.provenance.source}`,
      stamp,
      trustState,
      isPrivate ? 'owner:private' : null
    );

    century.consolidate(
      recordId,
      {
        novelty: action === 'create' ? 0.8 : 0.55,
        relevance: Math.max(0.45, Math.min(1, item.confidence ?? 0.85)),
        recurrence: Math.min(1, 0.3 + (item.accessCount || 1) * 0.1),
        evidence: item.type === 'VERIFIED_FACT' || item.type === 'PROJECT_DECISION',
        sensitivity: isPrivate ? 'private' : 'public'
      },
      stamp,
      isPrivate ? undefined : item.content,
      options?.actor || 'larua-memory-engine'
    );

    const beliefId = century.upsertBelief(
      cleanTopic,
      item.content,
      recordId,
      Math.max(0, Math.min(1, item.confidence ?? 0.85)),
      options?.reason || `Unified memory ${action} (v${item.version || 1})`,
      {
        txFrom: stamp,
        validFrom: stamp,
        trustState
      }
    );

    return { synced: true, recordId, beliefId };
  });
}

export function searchUnifiedAndCenturyMemories(options: {
  query?: string;
  types?: MemoryType[];
  limit?: number;
  nowMs?: number;
  customBaseDir?: string;
  includeCentury?: boolean;
} = {}): { results: MemorySearchResult[]; centuryHits: Array<{ id: string; kind: 'record' | 'belief'; topic?: string; content: string; confidence: number; source: string }> } {
  const limit = options.limit ?? 10;
  const query = options.query || '';
  const results = searchMemories({
    query,
    types: options.types,
    status: 'active',
    limit,
    nowMs: options.nowMs,
    customBaseDir: options.customBaseDir,
    includeCentury: false
  });

  const centuryHits: Array<{ id: string; kind: 'record' | 'belief'; topic?: string; content: string; confidence: number; source: string }> = [];
  const shouldQueryCentury = options.includeCentury !== false && !options.types;
  if (shouldQueryCentury) {
    try {
      withCenturyMemory(options.customBaseDir, (century) => {
        const seenContent = new Set(results.map((r) => r.item.content.toLowerCase()));
        const existingKeys = new Set(results.map((r) => r.item.key.toLowerCase()));
        const now = nowUtcTs();
        const queryTokens = tokenizeText(query);

        // 1. Query matching active bitemporal beliefs first
        for (const topic of century.listTopics()) {
          const topicMatches =
            queryTokens.length === 0 ||
            queryTokens.some((tok) => topic.toLowerCase().includes(tok));
          if (!topicMatches) continue;
          const active = century.activeBeliefs(topic, now, now);
          for (const b of active) {
            if (b.encrypted) continue;
            centuryHits.push({
              id: b.beliefId,
              kind: 'belief',
              topic: b.topic,
              content: b.conclusion,
              confidence: b.confidence,
              source: b.sourceId
            });
            if (!existingKeys.has(b.topic.toLowerCase()) && !seenContent.has(b.conclusion.toLowerCase())) {
              seenContent.add(b.conclusion.toLowerCase());
              results.push({
                item: {
                  id: b.beliefId,
                  type: b.trustState === 'verified' ? 'VERIFIED_FACT' : 'USER_STATEMENT',
                  key: b.topic,
                  content: b.conclusion,
                  confidence: b.confidence,
                  provenance: {
                    source: `Century Belief (${b.sourceId})`,
                    sourceType: 'system',
                    context: b.revisionReason
                  },
                  tags: ['century_belief', b.trustState],
                  version: 1,
                  status: 'active',
                  createdAt: b.validFrom,
                  updatedAt: b.txFrom,
                  accessCount: 1
                },
                relevanceScore: 78,
                matchedTokens: queryTokens,
                matchExplanation: 'Active non-quarantined Century Memory belief'
              });
            }
          }
        }

        // 2. Also query Century Hybrid Index (FTS5 BM25 + Vector + Layer/Recency Boost)
        if (query.trim().length > 0) {
          const hybridHits = century.searchHybrid(query, { k: Math.min(8, limit) });
          for (const rec of hybridHits) {
            centuryHits.push({
              id: rec.recordId,
              kind: 'record',
              content: rec.content,
              confidence: rec.trustState === 'verified' ? 1.0 : 0.85,
              source: rec.origin
            });
            if (!seenContent.has(rec.content.toLowerCase())) {
              seenContent.add(rec.content.toLowerCase());
              results.push({
                item: {
                  id: rec.recordId,
                  type: rec.trustState === 'verified' ? 'VERIFIED_FACT' : 'PROJECT_DECISION',
                  key: rec.recordId,
                  content: rec.content,
                  confidence: rec.trustState === 'verified' ? 1.0 : 0.85,
                  provenance: {
                    source: `Century Record (${rec.origin})`,
                    sourceType: 'system'
                  },
                  tags: ['century_record', rec.layer],
                  version: 1,
                  status: 'active',
                  createdAt: rec.createdAt,
                  updatedAt: rec.createdAt,
                  accessCount: 1
                },
                relevanceScore: Math.min(99, Math.round(70 + rec.hybridScore * 20)),
                matchedTokens: queryTokens,
                matchExplanation: `Century Memory (${rec.layer}) hybrid match (score ${rec.hybridScore})`
              });
            }
          }
        }
      });
    } catch {
      // non-fatal if Century DB is unavailable
    }
  }

  return {
    results: results.slice(0, limit),
    centuryHits
  };
}

function resolveEpistemicCategory(
  type: MemoryType,
  provenance: MemoryProvenance,
  explicit?: EpistemicCategory
): EpistemicCategory {
  if (explicit) return explicit;
  const isVerified = Boolean(provenance?.verifiedAt || provenance?.verifiedBy);
  if (type === 'VERIFIED_FACT' && isVerified) return 'verified_fact';
  if (type === 'USER_STATEMENT' || provenance.sourceType === 'user') return 'user_statement';
  if (type === 'PROJECT_DECISION') return 'belief';
  if (type === 'INFERENCE' || type === 'UNCERTAIN' || provenance.sourceType === 'inference') return 'inference';
  if (provenance.sourceType === 'tool') return 'observation';
  return 'information';
}

function calibrateDefaultConfidence(
  type: MemoryType,
  epistemic: EpistemicCategory,
  provided?: number
): number {
  const raw = typeof provided === 'number' && Number.isFinite(provided) ? Math.max(0, Math.min(1, provided)) : undefined;
  if (type === 'VERIFIED_FACT' && epistemic === 'verified_fact') {
    return 1.0;
  }
  if (type === 'UNCERTAIN') {
    return raw !== undefined ? Math.min(raw, 0.59) : 0.45;
  }
  if (type === 'INFERENCE' || epistemic === 'inference') {
    return raw !== undefined ? Math.min(raw, 0.78) : 0.6;
  }
  if (type === 'VERIFIED_FACT') {
    // Missing verification evidence: do not automatically classify as 1.0 certainty
    return raw !== undefined ? Math.min(raw, 0.78) : 0.72;
  }
  if (raw !== undefined) return raw;
  if (type === 'PROJECT_DECISION') return 0.85;
  if (type === 'USER_STATEMENT') return 0.82;
  if (type === 'UNFINISHED_TASK') return 0.75;
  return 0.68;
}

function areStatementsContradictory(contentA: string, contentB: string): boolean {
  const a = contentA.trim().toLowerCase();
  const b = contentB.trim().toLowerCase();
  if (!a || !b || a === b) return false;
  const sim = computeJaccardSimilarity(a, b);
  if (sim < 0.35 || sim >= 0.92) return false;

  const negA = /\b(not|never|no longer|stopped|disabled|disable|removed|false|instead|cannot|won't)\b/i.test(a);
  const negB = /\b(not|never|no longer|stopped|disabled|disable|removed|false|instead|cannot|won't)\b/i.test(b);
  if (negA !== negB) return true;

  const numsA = Array.from(a.matchAll(/\b\d+(?:\.\d+)?\b/g)).map((m) => m[0]);
  const numsB = Array.from(b.matchAll(/\b\d+(?:\.\d+)?\b/g)).map((m) => m[0]);
  if (numsA.length > 0 && numsB.length > 0 && numsA.join(',') !== numsB.join(',')) {
    return true;
  }

  return false;
}

// ==========================================
// 6. RECORDING, CONSOLIDATION & DEDUPLICATION
// ==========================================
export interface RecordMemoryInput {
  type: MemoryType;
  epistemicStatus?: EpistemicCategory;
  key: string;
  content: string;
  confidence?: number;
  provenance: MemoryProvenance;
  tags?: string[];
  pinned?: boolean;
  customBaseDir?: string;
  syncCentury?: boolean;
  event_time?: string;
  ingestion_time?: string;
  half_life_hours?: number;
  pin_mode?: MemoryPinMode;
  authority?: string;
  source?: MemoryWriteSource;
  timezone?: string;
  utcOffsetMinutes?: number;
  nowMs?: number;
}

export function recordUnifiedMemory(input: RecordMemoryInput): {
  success: boolean;
  item: UnifiedMemoryItem;
  action: 'created' | 'updated' | 'consolidated';
  previousItem?: UnifiedMemoryItem;
  contradictionsDetected?: string[];
} {
  const store = loadUnifiedMemoryStore(input.customBaseDir);
  const cleanKey = input.key.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const cleanContent = sanitizeMemoryContent(input.content.trim());
  const now = new Date().toISOString();

  const epistemicStatus = resolveEpistemicCategory(input.type, input.provenance, input.epistemicStatus);
  const confidence = calibrateDefaultConfidence(input.type, epistemicStatus, input.confidence);

  // 1. Check for exact key match
  const existingKeyIndex = store.items.findIndex(
    i => i.key.toLowerCase() === cleanKey && i.status === 'active'
  );

  if (existingKeyIndex >= 0) {
    const existing = store.items[existingKeyIndex];
    const previousCopy = { ...existing };

    // Prevent inference from overwriting verified fact or user statement without explicit flag
    if (
      (existing.type === 'VERIFIED_FACT' || existing.type === 'USER_STATEMENT' || existing.type === 'PROJECT_DECISION') &&
      input.type === 'INFERENCE'
    ) {
      throw new Error(`Epistemic safety: An unverified INFERENCE cannot silently overwrite an existing ${existing.type} for key "${cleanKey}".`);
    }

    const revision: MemoryRevision = {
      timestamp: now,
      action: 'updated',
      previousContent: existing.content,
      note: `Updated via ${input.provenance.source}`
    };

    const dual = buildDualTimestamps({
      text: cleanContent,
      eventTime: input.event_time,
      ingestionTime: input.ingestion_time,
      existingEventTime: existing.event_time || existing.createdAt,
      existingIngestionTime: existing.ingestion_time || existing.updatedAt,
      source: input.source || 'live',
      nowMs: input.nowMs ?? Date.parse(now),
      timezone: input.timezone,
      utcOffsetMinutes: input.utcOffsetMinutes
    });

    // Failure Mode 2 guard on same-key updates: don't let an older retrospective observation overwrite a newer verified fact
    const existingEventMs = Date.parse(existing.event_time || existing.createdAt || existing.updatedAt || '');
    const incomingEventMs = Date.parse(dual.event_time);
    const incomingIsOlderRetrospective =
      Number.isFinite(existingEventMs) &&
      Number.isFinite(incomingEventMs) &&
      incomingEventMs + 60_000 < existingEventMs &&
      input.source !== 'backfill' &&
      !input.event_time;

    existing.content = incomingIsOlderRetrospective ? existing.content : cleanContent;
    existing.type = incomingIsOlderRetrospective ? existing.type : input.type;
    existing.epistemicStatus = incomingIsOlderRetrospective ? existing.epistemicStatus : epistemicStatus;
    existing.confidence = incomingIsOlderRetrospective ? existing.confidence : confidence;
    // Failure Mode 3 guard: backfill re-index preserves ingestion_time / updatedAt
    existing.updatedAt = dual.backfillPreservedIngest ? existing.updatedAt : dual.ingestion_time;
    existing.event_time = incomingIsOlderRetrospective ? (existing.event_time || existing.createdAt) : dual.event_time;
    existing.ingestion_time = dual.ingestion_time;
    existing.skewHours = dual.skewHours;
    if (typeof input.half_life_hours === 'number' && input.half_life_hours > 0) {
      existing.half_life_hours = input.half_life_hours;
    }
    if (input.pin_mode) {
      existing.pin_mode = input.pin_mode;
    }
    if (input.authority) {
      existing.authority = input.authority;
    }
    existing.source = input.source || existing.source || 'live';
    existing.version = (existing.version || 1) + 1;
    existing.provenance = input.provenance;
    existing.outdated = false;
    if (input.tags) {
      existing.tags = Array.from(new Set([...existing.tags, ...input.tags]));
    }
    if (typeof input.pinned === 'boolean') {
      existing.pinned = input.pinned;
    }
    existing.history = [...(existing.history || []), revision];

    saveUnifiedMemoryStore(store, input.customBaseDir);
    logMemoryAudit('MEMORY_UPDATED', { key: cleanKey, version: existing.version, epistemicStatus }, input.customBaseDir);
    try {
      syncUnifiedItemToCentury(existing, 'update', {
        customBaseDir: input.customBaseDir,
        syncCentury: input.syncCentury,
        reason: `Updated via ${input.provenance.source}`
      });
    } catch {
      // non-fatal Century sync warning
    }

    return {
      success: true,
      item: existing,
      action: 'updated',
      previousItem: previousCopy
    };
  }

  // 2. Check for near-identical duplicate content (Deduplication)
  for (let i = 0; i < store.items.length; i++) {
    const candidate = store.items[i];
    if (candidate.status !== 'active') continue;

    const sim = computeJaccardSimilarity(candidate.content, cleanContent);
    if (sim >= 0.88 && !areStatementsContradictory(candidate.content, cleanContent)) {
      // Near-duplicate found! Consolidate with existing entry carefully
      const previousCopy = { ...candidate };
      candidate.accessCount = (candidate.accessCount || 0) + 1;
      candidate.updatedAt = now;
      if (input.tags) {
        candidate.tags = Array.from(new Set([...candidate.tags, ...input.tags]));
      }

      // If incoming has higher epistemic authority, promote carefully preserving history
      if (
        (input.type === 'USER_STATEMENT' || (input.type === 'VERIFIED_FACT' && epistemicStatus === 'verified_fact')) &&
        (candidate.type === 'INFERENCE' || candidate.type === 'UNCERTAIN')
      ) {
        candidate.type = input.type;
        candidate.epistemicStatus = epistemicStatus;
        candidate.content = cleanContent;
        candidate.confidence = confidence;
        candidate.provenance = input.provenance;
        candidate.version = (candidate.version || 1) + 1;
        candidate.history = [
          ...(candidate.history || []),
          {
            timestamp: now,
            action: 'verified',
            previousContent: previousCopy.content,
            note: `Promoted from ${previousCopy.type} to ${input.type} via consolidation`
          }
        ];
      }

      saveUnifiedMemoryStore(store, input.customBaseDir);
      logMemoryAudit('MEMORY_CONSOLIDATED', {
        key: candidate.key,
        similarity: Math.round(sim * 100)
      }, input.customBaseDir);
      if (input.type !== candidate.type || previousCopy.content !== candidate.content) {
        try {
          syncUnifiedItemToCentury(candidate, 'update', {
            customBaseDir: input.customBaseDir,
            syncCentury: input.syncCentury,
            reason: `Promoted from ${previousCopy.type} via consolidation`
          });
        } catch {
          // non-fatal
        }
      }

      return {
        success: true,
        item: candidate,
        action: 'consolidated',
        previousItem: previousCopy
      };
    }
  }

  // 3. Create fresh memory item and check for cross-key contradictions without erasing history
  const newItemId = 'mem_' + Math.random().toString(36).substr(2, 9);
  const contradictionsDetected: string[] = [];
  const supersedesIds: string[] = [];
  const authorityRank: Record<MemoryType, number> = {
    VERIFIED_FACT: 5,
    USER_STATEMENT: 4,
    PROJECT_DECISION: 3,
    UNFINISHED_TASK: 2,
    INFERENCE: 1,
    UNCERTAIN: 0
  };

  for (const other of store.items) {
    if (other.status !== 'active') continue;
    if (!areStatementsContradictory(other.content, cleanContent)) continue;

    contradictionsDetected.push(other.id);
    const incomingOutranks =
      authorityRank[input.type] > authorityRank[other.type] ||
      (authorityRank[input.type] === authorityRank[other.type] && epistemicStatus === 'verified_fact');

    if (incomingOutranks) {
      other.status = 'superseded';
      other.supersededBy = newItemId;
      other.outdated = true;
      other.updatedAt = now;
      other.history = [
        ...(other.history || []),
        {
          timestamp: now,
          action: 'updated',
          previousContent: other.content,
          note: `Reconciled/superseded by ${cleanKey} (${newItemId}) without erasing prior record`
        }
      ];
      supersedesIds.push(other.id);
      logMemoryAudit(
        'MEMORY_CONTRADICTION_RECONCILED',
        { oldKey: other.key, oldId: other.id, newKey: cleanKey, newId: newItemId },
        input.customBaseDir
      );
    } else {
      other.contradictsIds = Array.from(new Set([...(other.contradictsIds || []), newItemId]));
      logMemoryAudit(
        'MEMORY_CONTRADICTION_DETECTED',
        { itemA: other.key, itemB: cleanKey },
        input.customBaseDir
      );
    }
  }

  const dualNew = buildDualTimestamps({
    text: cleanContent,
    eventTime: input.event_time,
    ingestionTime: input.ingestion_time,
    source: input.source || 'live',
    nowMs: input.nowMs ?? Date.parse(now),
    timezone: input.timezone,
    utcOffsetMinutes: input.utcOffsetMinutes
  });

  const newItem: UnifiedMemoryItem = {
    id: newItemId,
    type: input.type,
    epistemicStatus,
    key: cleanKey,
    content: cleanContent,
    confidence,
    provenance: input.provenance,
    tags: input.tags || ['general'],
    version: 1,
    ...(supersedesIds.length > 0 ? { supersedes: supersedesIds } : {}),
    ...(contradictionsDetected.length > 0 && supersedesIds.length === 0
      ? { contradictsIds: contradictionsDetected }
      : {}),
    status: 'active',
    pinned: Boolean(input.pinned),
    createdAt: dualNew.event_time,
    updatedAt: dualNew.ingestion_time,
    accessCount: 1,
    event_time: dualNew.event_time,
    ingestion_time: dualNew.ingestion_time,
    ...(typeof input.half_life_hours === 'number' && input.half_life_hours > 0
      ? { half_life_hours: input.half_life_hours }
      : {}),
    pin_mode: input.pin_mode || (input.pinned ? 'pinned' : 'none'),
    authority: input.authority || epistemicStatus,
    retrieval_count: 0,
    source: input.source || 'live',
    skewHours: dualNew.skewHours,
    history: [
      {
        timestamp: now,
        action: 'created',
        note: `Initial recording (${epistemicStatus}) from ${input.provenance.source}`
      }
    ]
  };

  store.items.push(newItem);
  saveUnifiedMemoryStore(store, input.customBaseDir);
  logMemoryAudit('MEMORY_CREATED', { id: newItem.id, key: cleanKey, type: newItem.type, epistemicStatus }, input.customBaseDir);
  try {
    syncUnifiedItemToCentury(newItem, 'create', {
      customBaseDir: input.customBaseDir,
      syncCentury: input.syncCentury,
      reason: `Initial recording (${epistemicStatus}) from ${input.provenance.source}`
    });
  } catch {
    // non-fatal
  }

  return {
    success: true,
    item: newItem,
    action: 'created',
    ...(contradictionsDetected.length > 0 ? { contradictionsDetected } : {})
  };
}

// ==========================================
// 7. CORRECTION & VERIFICATION HANDLING
// ==========================================
export function correctMemory(
  idOrKey: string,
  newContent: string,
  reason: string,
  author: string = 'User',
  options?: { customBaseDir?: string; syncCentury?: boolean }
): { success: boolean; item?: UnifiedMemoryItem; error?: string } {
  const store = loadUnifiedMemoryStore(options?.customBaseDir);
  const lower = idOrKey.toLowerCase();
  const item = store.items.find(
    i => (i.id === idOrKey || i.key.toLowerCase() === lower) && i.status === 'active'
  );

  if (!item) {
    return { success: false, error: `Memory with ID or key "${idOrKey}" not found` };
  }

  const previousContent = item.content;
  const now = new Date().toISOString();

  const revision: MemoryRevision = {
    timestamp: now,
    action: 'corrected',
    previousContent,
    note: reason,
    author
  };

  item.content = sanitizeMemoryContent(newContent.trim());
  item.version = (item.version || 1) + 1;
  item.updatedAt = now;
  item.history = [...(item.history || []), revision];

  // If user corrected an inference, promote to USER_STATEMENT with high confidence
  if (item.type === 'INFERENCE' || item.type === 'UNCERTAIN') {
    item.type = 'USER_STATEMENT';
    item.confidence = 1.0;
    item.provenance = {
      source: `Explicit User Correction: ${reason}`,
      sourceType: 'user',
      verifiedAt: now,
      verifiedBy: author
    };
  }

  saveUnifiedMemoryStore(store, options?.customBaseDir);
  logMemoryAudit('MEMORY_CORRECTED', { id: item.id, key: item.key, reason }, options?.customBaseDir);
  try {
    syncUnifiedItemToCentury(item, 'update', {
      customBaseDir: options?.customBaseDir,
      syncCentury: options?.syncCentury,
      reason,
      actor: author
    });
  } catch {
    // non-fatal
  }

  return { success: true, item };
}

export function verifyMemoryItem(
  idOrKey: string,
  verifier: string,
  sourceEvidence: string,
  options?: { customBaseDir?: string; syncCentury?: boolean }
): { success: boolean; item?: UnifiedMemoryItem; error?: string } {
  const store = loadUnifiedMemoryStore(options?.customBaseDir);
  const lower = idOrKey.toLowerCase();
  const item = store.items.find(
    i => (i.id === idOrKey || i.key.toLowerCase() === lower) && i.status === 'active'
  );

  if (!item) {
    return { success: false, error: `Memory "${idOrKey}" not found` };
  }

  const now = new Date().toISOString();
  item.type = 'VERIFIED_FACT';
  item.confidence = 1.0;
  item.updatedAt = now;
  item.provenance.verifiedAt = now;
  item.provenance.verifiedBy = verifier;
  item.provenance.context = sourceEvidence;

  item.history = [
    ...(item.history || []),
    {
      timestamp: now,
      action: 'verified',
      note: `Verified by ${verifier} using ${sourceEvidence}`
    }
  ];

  saveUnifiedMemoryStore(store, options?.customBaseDir);
  logMemoryAudit('MEMORY_VERIFIED', { id: item.id, key: item.key, verifier }, options?.customBaseDir);
  try {
    syncUnifiedItemToCentury(item, 'verify', {
      customBaseDir: options?.customBaseDir,
      syncCentury: options?.syncCentury,
      reason: `Verified by ${verifier}: ${sourceEvidence}`,
      actor: verifier
    });
  } catch {
    // non-fatal
  }

  return { success: true, item };
}

// ==========================================
// 8. DELETION, ARCHIVING & RETENTION PRUNING
// ==========================================
export function deleteOrArchiveMemory(
  idOrKey: string,
  hardDelete: boolean = false,
  reason: string = hardDelete ? 'Explicit operator hard deletion' : 'Archived by operator',
  actor: string = 'User',
  options?: { customBaseDir?: string; syncCentury?: boolean }
): { success: boolean; deletedCount: number; tombstoneDigest?: string; error?: string } {
  const store = loadUnifiedMemoryStore(options?.customBaseDir);
  const lower = idOrKey.toLowerCase();
  const targetIndex = store.items.findIndex(
    i => i.id === idOrKey || i.key.toLowerCase() === lower
  );

  if (targetIndex === -1) {
    return { success: false, deletedCount: 0, error: `Memory "${idOrKey}" not found` };
  }

  const item = store.items[targetIndex];
  const digest = crypto.createHash('sha256').update(`${item.key}\n${item.content}`).digest('hex');

  if (hardDelete) {
    store.items.splice(targetIndex, 1);
  } else {
    item.status = 'archived';
    item.updatedAt = new Date().toISOString();
    item.history = [
      ...(item.history || []),
      {
        timestamp: new Date().toISOString(),
        action: 'updated',
        note: `Archived (${reason})`
      }
    ];
  }

  saveUnifiedMemoryStore(store, options?.customBaseDir);
  appendMemoryTombstone({
    targetId: item.id,
    targetKey: item.key,
    action: hardDelete ? 'hard_deleted' : 'archived',
    reason: reason.trim() || (hardDelete ? 'Explicit hard delete' : 'Archived'),
    actor: actor.trim() || 'User',
    contentDigestSha256: digest,
    priorProvenance: item.provenance?.source || 'unknown',
    reversible: !hardDelete
  }, options?.customBaseDir);
  logMemoryAudit(hardDelete ? 'MEMORY_HARD_DELETED' : 'MEMORY_ARCHIVED', {
    id: item.id,
    key: item.key,
    reason,
    digest
  }, options?.customBaseDir);
  try {
    syncUnifiedItemToCentury(item, hardDelete ? 'delete' : 'archive', {
      customBaseDir: options?.customBaseDir,
      syncCentury: options?.syncCentury,
      reason,
      actor
    });
  } catch {
    // non-fatal
  }

  return { success: true, deletedCount: 1, tombstoneDigest: digest };
}

/**
 * Prunes expired or low-confidence unpinned inferences while strictly preserving
 * VERIFIED_FACT, USER_STATEMENT, PROJECT_DECISION, UNFINISHED_TASK, and pinned entries.
 */
export function pruneMemoryVault(options: {
  maxInferenceAgeDays?: number;
  minConfidenceThreshold?: number;
  customBaseDir?: string;
  syncCentury?: boolean;
} = {}): {
  prunedCount: number;
  remainingCount: number;
} {
  const store = loadUnifiedMemoryStore(options.customBaseDir);
  const maxAgeDays = options.maxInferenceAgeDays || 14;
  const minConfidence = options.minConfidenceThreshold || 0.45;
  const nowMs = Date.now();
  const maxAgeMs = maxAgeDays * 24 * 3600 * 1000;

  const initialCount = store.items.length;
  const removedItems: UnifiedMemoryItem[] = [];
  store.items = store.items.filter(item => {
    // PROTECTED: Never prune verified facts, user statements, project decisions, or pinned items
    if (
      item.type === 'VERIFIED_FACT' ||
      item.type === 'USER_STATEMENT' ||
      item.type === 'PROJECT_DECISION' ||
      item.type === 'UNFINISHED_TASK' ||
      item.pinned
    ) {
      return true;
    }

    // Only candidates for pruning are unpinned INFERENCE or UNCERTAIN entries
    const ageMs = nowMs - new Date(item.updatedAt || item.createdAt).getTime();
    if (ageMs > maxAgeMs || item.confidence < minConfidence) {
      removedItems.push(item);
      return false;
    }

    return true;
  });

  const prunedCount = initialCount - store.items.length;
  if (prunedCount > 0) {
    saveUnifiedMemoryStore(store, options.customBaseDir);
    for (const removed of removedItems) {
      appendMemoryTombstone({
        targetId: removed.id,
        targetKey: removed.key,
        action: 'pruned',
        reason: `Retention prune (unpinned ${removed.type}, confidence=${removed.confidence})`,
        actor: 'memory-retention-pruner',
        contentDigestSha256: crypto.createHash('sha256').update(`${removed.key}\n${removed.content}`).digest('hex'),
        priorProvenance: removed.provenance?.source || 'inference',
        reversible: false
      }, options.customBaseDir);
      try {
        syncUnifiedItemToCentury(removed, 'prune', {
          customBaseDir: options.customBaseDir,
          syncCentury: options.syncCentury,
          reason: `Retention prune (unpinned ${removed.type}, confidence=${removed.confidence})`,
          actor: 'memory-retention-pruner'
        });
      } catch {
        // non-fatal
      }
    }
    logMemoryAudit('MEMORY_VAULT_PRUNED', { prunedCount, remaining: store.items.length }, options.customBaseDir);
  }

  return { prunedCount, remainingCount: store.items.length };
}

// ==========================================
// 9. EXPORT & IMPORT (JSON & MARKDOWN)
// ==========================================
export function exportMemoryVault(format: 'json' | 'markdown' = 'json'): string {
  const store = loadUnifiedMemoryStore();
  const activeItems = store.items.filter(i => i.status === 'active');

  if (format === 'json') {
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        version: store.version,
        totalItems: activeItems.length,
        items: activeItems
      },
      null,
      2
    );
  }

  // Markdown format
  let md = `# Larua AI — Persistent Epistemic Memory Vault\n\n`;
  md += `*Exported on ${new Date().toISOString()} | Active Items: ${activeItems.length}*\n\n`;

  const sections: Array<{ title: string; type: MemoryType }> = [
    { title: 'Verified Facts (Ground Truth)', type: 'VERIFIED_FACT' },
    { title: 'User Statements & Preferences', type: 'USER_STATEMENT' },
    { title: 'Project Decisions & Architecture', type: 'PROJECT_DECISION' },
    { title: 'Unfinished Tasks & Pending Actions', type: 'UNFINISHED_TASK' },
    { title: 'Working Inferences & Deductions', type: 'INFERENCE' },
    { title: 'Uncertain Hypotheses', type: 'UNCERTAIN' }
  ];

  for (const sec of sections) {
    const subset = activeItems.filter(i => i.type === sec.type);
    if (subset.length === 0) continue;

    md += `## ${sec.title} (${subset.length})\n\n`;
    for (const item of subset) {
      md += `### [${item.key}]\n`;
      md += `> ${item.content}\n\n`;
      md += `- **Confidence**: ${(item.confidence * 100).toFixed(0)}%\n`;
      md += `- **Source**: ${item.provenance.source} (${item.provenance.sourceType})\n`;
      if (item.provenance.verifiedAt) {
        md += `- **Verified**: ${item.provenance.verifiedAt} by ${item.provenance.verifiedBy || 'system'}\n`;
      }
      md += `- **Tags**: ${item.tags.join(', ')}\n`;
      md += `- **Version**: ${item.version} | **Pinned**: ${item.pinned ? 'Yes' : 'No'}\n\n`;
    }
  }

  return md;
}

export function importMemoryVault(
  importedJson: string | object,
  mode: 'merge' | 'replace' = 'merge'
): { success: boolean; importedCount: number; skippedCount: number; error?: string } {
  try {
    const raw = typeof importedJson === 'string' ? JSON.parse(importedJson) : importedJson;
    const items: UnifiedMemoryItem[] = Array.isArray(raw) ? raw : (raw?.items || []);

    if (!Array.isArray(items)) {
      return { success: false, importedCount: 0, skippedCount: 0, error: 'Invalid memory import structure' };
    }

    const store = loadUnifiedMemoryStore();
    let importedCount = 0;
    let skippedCount = 0;

    if (mode === 'replace') {
      store.items = [];
    }

    for (const item of items) {
      if (!item.key || !item.content || !item.type) {
        skippedCount++;
        continue;
      }

      recordUnifiedMemory({
        type: item.type,
        key: item.key,
        content: item.content,
        confidence: item.confidence,
        provenance: item.provenance || { source: 'Imported File', sourceType: 'file' },
        tags: item.tags,
        pinned: item.pinned
      });
      importedCount++;
    }

    logMemoryAudit('MEMORY_VAULT_IMPORTED', { importedCount, skippedCount, mode });
    return { success: true, importedCount, skippedCount };
  } catch (err: any) {
    return { success: false, importedCount: 0, skippedCount: 0, error: err?.message || 'Import parse failed' };
  }
}

// ==========================================
// 10. CONVERSATION CONTEXT & PROMPT INJECTION
// ==========================================
/**
 * Formulates a rich, structured memory context to inject into prompt system/context
 * strictly distinguishing Verified Facts, User Statements, Project Decisions, and Inferences.
 */
export function getMemoryPromptContext(
  userPrompt: string,
  maxItems: number = 6,
  nowMs: number = Date.now(),
  customBaseDir?: string
): string {
  const { results: matches } = searchUnifiedAndCenturyMemories({
    query: userPrompt,
    limit: maxItems,
    nowMs,
    customBaseDir,
    includeCentury: Boolean(customBaseDir) || process.env.NODE_ENV !== 'test'
  });

  if (matches.length === 0) {
    return '';
  }

  let block = `\n\n[Larua Persistent Memory Vault - Verified Continuity & Provenance]:\n`;
  block += `The following items have been retrieved from your persistent local memory. Adhere strictly to epistemic status AND temporal freshness:\n`;

  for (const m of matches) {
    const item = m.item;
    const label = item.type.replace('_', ' ');
    const confPct = Math.round((item.confidence || 1.0) * 100);
    const refIso = item.updatedAt || item.createdAt;
    const refMs = Date.parse(refIso);
    const ageLabel = formatMemoryRelativeAge(refIso, nowMs);
    const staleTag =
      !item.pinned && Number.isFinite(refMs) && nowMs - refMs > 30 * 86_400_000 ? ' | AGING>30d' : '';

    // Track recall
    item.lastRecalledAt = new Date(nowMs).toISOString();
    item.accessCount = (item.accessCount || 0) + 1;

    block += `• [${label} | Updated ${ageLabel}${staleTag}] (Key: ${item.key}, Confidence: ${confPct}%, Source: ${item.provenance.source}, Recorded: ${refIso}):\n  "${item.content}"\n`;
  }

  block += `RULE: Never contradict a USER STATEMENT or PROJECT DECISION. Never present an INFERENCE or UNCERTAIN item as established fact without verification. Weigh older unpinned items against newer updates.\n`;

  // Update access count asynchronously in store
  const store = loadUnifiedMemoryStore(customBaseDir);
  saveUnifiedMemoryStore(store, customBaseDir);

  return block;
}

/**
 * Extracts and records new facts or decisions from user prompts if explicit directives are detected.
 */
export function autoConsolidateTurnMemories(userText: string, modelReply: string): void {
  if (!userText || userText.length < 5) return;
  const trimmedUser = userText.trim();
  if (isDeveloperOrAssistantNoise(trimmedUser)) return;
  const isQuestion =
    trimmedUser.endsWith('?') ||
    /^(what|who|where|when|why|how|do you|did you|can you|could you|would you|will you|are you|is )\b/i.test(
      trimmedUser
    );

  // 1. Detect explicit declarative user statements / facts (never capture questions like "What do you remember about me?")
  const rememberMatch = !isQuestion
    ? trimmedUser.match(
        /^(?:please\s+)?(?:remember\s+that|remember\s*[:,]?\s+(?!about\b|me\b)|my\s+(?:name|role|goal|timezone|email|preferred|favorite|project|job|dog|cat|pronouns)\s+is|we\s+decided\s+(?:to|that))\s+(.+)/i
      ) ||
      trimmedUser.match(/(?:remember\s+that|my\s+\w+\s+is|we\s+decided\s+(?:to|that))\s+(.+)/i)
    : null;
  if (rememberMatch) {
    const rawStatement = rememberMatch[0].trim();
    if (rawStatement.length >= 6 && !/^about me\??$/i.test(rawStatement) && !isDeveloperOrAssistantNoise(rawStatement)) {
      const keyCandidate = 'user_pref_' + Math.random().toString(36).substr(2, 6);
      recordUnifiedMemory({
        type: 'USER_STATEMENT',
        epistemicStatus: 'user_statement',
        key: keyCandidate,
        content: rawStatement,
        confidence: 0.84,
        provenance: {
          source: 'User conversation turn',
          sourceType: 'user',
          context: userText.slice(0, 150)
        },
        tags: ['user_preference', 'auto_consolidated'],
        pinned: true
      });
    }
  }

  // 2. Detect unfinished task commitments in model reply (e.g., "TODO:", "Next steps:", "Pending:")
  const taskMatch = modelReply.match(/(?:(?:TODO|Next\s+steps?|Pending)\s*:\s*)([^\n]+)/i);
  if (taskMatch && taskMatch[1]) {
    const taskContent = taskMatch[1].trim();
    if (taskContent.length > 8 && taskContent.length < 200 && !isDeveloperOrAssistantNoise(taskContent)) {
      recordUnifiedMemory({
        type: 'UNFINISHED_TASK',
        epistemicStatus: 'belief',
        key: 'task_' + Math.random().toString(36).substr(2, 6),
        content: taskContent,
        confidence: 0.72,
        provenance: {
          source: 'Assistant conversation commitments',
          sourceType: 'inference',
          context: 'Generated in assistant reply'
        },
        tags: ['todo', 'task'],
        pinned: false
      });
    }
  }
}
