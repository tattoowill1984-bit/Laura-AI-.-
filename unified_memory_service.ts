import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CenturyMemorySystem,
  CenturyRecord,
  CenturyBelief,
  MemoryEdge,
  WorkingContextEntry,
  HybridSearchOptions,
  HybridSearchResultItem,
  LayerName,
  withCenturyMemory,
  getCenturyMemorySystem,
  ts
} from './century_memory.js';
import { recordActionReceipt } from './action_receipts.js';

// ----------------------------------------------------------------------------
// Types & Interfaces
// ----------------------------------------------------------------------------

export interface RememberLink {
  targetId: string;
  relation: string;
  weight?: number;
}

export interface RememberInput {
  recordId?: string;
  content: string;
  layer?: LayerName;
  origin?: string;
  subjectRef?: string | null;
  topic?: string;
  confidence?: number;
  trustState?: 'unverified' | 'provisional' | 'verified' | 'attested' | 'deprecated';
  links?: RememberLink[];
  supersedesBeliefId?: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

export interface RememberResult {
  recordId: string;
  beliefId?: string;
  layer: LayerName;
  edgesCreated: number;
  createdAt: string;
  receiptId?: string;
}

export interface UnderstandResult {
  id: string;
  record: CenturyRecord | null;
  trace: Record<string, unknown> | null;
  edges: MemoryEdge[];
  beliefs: CenturyBelief[];
  workingContext?: unknown;
}

export interface ReconcileOptions {
  supersedesBeliefId?: string;
  confidence?: number;
  trustState?: 'unverified' | 'provisional' | 'verified' | 'attested' | 'deprecated';
  subjectRef?: string | null;
  revisionReason?: string;
  customBaseDir?: string;
}

export interface ReconcileResult {
  beliefId: string;
  topic: string;
  conclusion: string;
  supersededId?: string | null;
  txFrom: string;
  receiptId?: string;
}

export interface MigrationSummary {
  migratedUnified: number;
  migratedLongTerm: number;
  migratedKnowledgeBase: number;
  migratedEdges: number;
  migratedWorkingContext: number;
  totalMigrated: number;
  receiptId?: string;
}

function nowUtcIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function normalizeCenturyTs(raw?: unknown): string {
  if (raw === undefined || raw === null || raw === '') {
    return ts(nowUtcIso());
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return ts(nowUtcIso());
    if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/.test(trimmed)) {
      return ts(trimmed);
    }
    const parsedMs = Date.parse(trimmed);
    if (!Number.isNaN(parsedMs)) {
      return ts(new Date(parsedMs).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    }
    return ts(trimmed);
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return ts(new Date(raw).toISOString().replace(/\.\d{3}Z$/, 'Z'));
  }
  return ts(String(raw));
}

function normalizeLegacyMigrationTs(raw?: unknown): string {
  try {
    return normalizeCenturyTs(raw);
  } catch {
    return ts(nowUtcIso());
  }
}

// ----------------------------------------------------------------------------
// Unified Memory Service Class
// ----------------------------------------------------------------------------

export class UnifiedMemoryService {
  private customBaseDir?: string;

  constructor(customBaseDir?: string) {
    this.customBaseDir = customBaseDir;
  }

  private withMem<T>(fn: (mem: CenturyMemorySystem) => T): T {
    return withCenturyMemory(this.customBaseDir, fn);
  }

  // --------------------------------------------------------------------------
  // 1. Authoritative REMEMBER
  // --------------------------------------------------------------------------
  remember(input: RememberInput): RememberResult {
    const rawContent = (input.content || '').trim();
    if (!rawContent) {
      throw new Error('remember requires non-empty content');
    }

    const createdAt = normalizeCenturyTs(input.createdAt);
    const layer: LayerName = input.layer === 'foundational' ? 'semantic' : (input.layer || 'semantic');
    const origin = input.origin || 'user_interaction';
    const trustState = input.trustState || 'unverified';
    const recordId = input.recordId || `rec_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    return this.withMem((mem) => {
      // Ingest canonical record into Century Memory without auto-promoting unverified claims
      mem.ingestRecord(recordId, layer, rawContent, origin, createdAt, trustState, input.subjectRef || null);

      let beliefId: string | undefined;
      if (input.topic) {
        const defaultConf =
          trustState === 'verified' || trustState === 'attested'
            ? 0.92
            : trustState === 'provisional'
            ? 0.72
            : 0.6;
        const confidence = typeof input.confidence === 'number' ? Math.max(0, Math.min(1, input.confidence)) : defaultConf;
        const existingBelief = mem.latestActiveBelief(input.topic);
        const revisionReason = input.metadata?.reason
          ? String(input.metadata.reason)
          : existingBelief && existingBelief.conclusion !== rawContent
          ? `Contradicting/updated claim from ${origin} (supersedes ${existingBelief.beliefId})`
          : 'Unified remember assertion';
        beliefId = mem.upsertBelief(
          input.topic,
          rawContent,
          recordId,
          confidence,
          revisionReason,
          {
            validFrom: createdAt,
            txFrom: createdAt,
            trustState
          }
        );
      }

      let edgesCreated = 0;
      if (input.links && Array.isArray(input.links)) {
        for (const link of input.links) {
          if (link.targetId && link.relation) {
            mem.addEdge({
              sourceId: recordId,
              targetId: link.targetId,
              relation: link.relation,
              weight: link.weight ?? 1.0,
              evidenceRecordId: recordId,
              createdAt
            });
            edgesCreated++;
          }
        }
      }

      const resolvedDbPath = this.customBaseDir
        ? path.join(path.resolve(this.customBaseDir), 'century_memory.db')
        : '.sovereign_state/century_memory.db';
      const receipt = recordActionReceipt({
        actionType: 'memory_write',
        actor: origin,
        capabilityUsed: 'unified_memory.remember',
        riskLevel: 'low',
        reversible: true,
        rawInput: { recordId, layer, topic: input.topic, edgesCreated },
        summary: `Stored memory record ${recordId} in ${layer} layer${input.topic ? ` with belief [${input.topic}]` : ''}`,
        outcome: 'executed',
        changedTarget: resolvedDbPath,
        provenance: 'Unified Memory Engine',
        receiptCategory: 'internal_diagnostic',
        customBaseDir: this.customBaseDir
      });

      return {
        recordId,
        beliefId,
        layer,
        edgesCreated,
        createdAt,
        receiptId: receipt.id
      };
    });
  }

  // --------------------------------------------------------------------------
  // 2. Authoritative UNDERSTAND
  // --------------------------------------------------------------------------
  understand(entityOrRecordId: string): UnderstandResult {
    const id = (entityOrRecordId || '').trim();
    if (!id) {
      throw new Error('understand requires a valid identifier');
    }

    return this.withMem((mem) => {
      const record = mem.readRecord(id);
      const trace = mem.trace(id);
      const edges = mem.getEdges(id);

      // Find relevant beliefs connected as source or topic
      let beliefs: CenturyBelief[] = [];
      try {
        const activeBelief = mem.latestActiveBelief(id);
        if (activeBelief) {
          beliefs.push(activeBelief);
        }
      } catch {
        // ignore
      }

      // Also check working context with matching key
      const working = mem.getWorkingContext(id) || undefined;

      return {
        id,
        record,
        trace,
        edges,
        beliefs,
        workingContext: working
      };
    });
  }

  // --------------------------------------------------------------------------
  // 3. Authoritative RECONCILE
  // --------------------------------------------------------------------------
  reconcile(
    topic: string,
    conclusion: string,
    evidenceRecordId: string,
    options: ReconcileOptions = {}
  ): ReconcileResult {
    const cleanTopic = (topic || '').trim();
    if (!cleanTopic) {
      throw new Error('reconcile requires a non-empty topic');
    }

    const now = nowUtcIso();
    const revisionReason = options.revisionReason || 'Unified reconciliation';

    return this.withMem((mem) => {
      const existing = mem.latestActiveBelief(cleanTopic);
      const supersedes = existing ? existing.beliefId : null;
      const evidenceRec = mem.readRecord(evidenceRecordId);
      const resolvedTrustState =
        options.trustState ||
        (evidenceRec?.trustState === 'verified' ? 'verified' : 'provisional');
      const confidence =
        typeof options.confidence === 'number'
          ? Math.max(0, Math.min(1, options.confidence))
          : resolvedTrustState === 'verified'
          ? 0.92
          : 0.78;

      const beliefId = mem.upsertBelief(
        cleanTopic,
        conclusion,
        evidenceRecordId,
        confidence,
        revisionReason,
        {
          txFrom: ts(now),
          validFrom: ts(now),
          trustState: resolvedTrustState
        }
      );

      const resolvedDbPath = this.customBaseDir
        ? path.join(path.resolve(this.customBaseDir), 'century_memory.db')
        : '.sovereign_state/century_memory.db';
      const receipt = recordActionReceipt({
        actionType: 'memory_write',
        actor: 'unified_memory_service',
        capabilityUsed: 'unified_memory.reconcile',
        riskLevel: 'low',
        reversible: true,
        rawInput: { topic: cleanTopic, conclusion, supersedes, beliefId },
        summary: `Reconciled belief [${cleanTopic}] (beliefId: ${beliefId}${supersedes ? `, superseded ${supersedes}` : ''})`,
        outcome: 'executed',
        changedTarget: resolvedDbPath,
        provenance: 'Unified Memory Reconcile',
        receiptCategory: 'internal_diagnostic',
        customBaseDir: this.customBaseDir
      });

      return {
        beliefId,
        topic: cleanTopic,
        conclusion,
        supersededId: supersedes,
        txFrom: ts(now),
        receiptId: receipt.id
      };
    });
  }

  // --------------------------------------------------------------------------
  // 4. Authoritative RETRIEVE
  // --------------------------------------------------------------------------
  retrieve(query: string, options: HybridSearchOptions = {}): HybridSearchResultItem[] {
    return this.withMem((mem) => mem.searchHybrid(query, options));
  }

  // --------------------------------------------------------------------------
  // Fast Working Memory Operations
  // --------------------------------------------------------------------------
  setWorkingContext(scopeKey: string, payload: unknown, ttlMs?: number): WorkingContextEntry {
    return this.withMem((mem) => mem.setWorkingContext(scopeKey, payload, ttlMs));
  }

  getWorkingContext<T = unknown>(scopeKey: string): T | null {
    return this.withMem((mem) => mem.getWorkingContext<T>(scopeKey));
  }

  deleteWorkingContext(scopeKey: string): boolean {
    return this.withMem((mem) => mem.deleteWorkingContext(scopeKey));
  }

  listWorkingContexts(prefix?: string): WorkingContextEntry[] {
    return this.withMem((mem) => mem.listWorkingContexts(prefix));
  }

  // --------------------------------------------------------------------------
  // One-time Migration / Seeding from Legacy Files
  // --------------------------------------------------------------------------
  migrateLegacyMemoryFiles(): MigrationSummary {
    const baseDir = this.customBaseDir || path.resolve(process.cwd(), '.sovereign_state');
    let migratedUnified = 0;
    let migratedLongTerm = 0;
    let migratedKnowledgeBase = 0;
    let migratedEdges = 0;
    let migratedWorkingContext = 0;

    return this.withMem((mem) => {
      // 1. Migrate unified_memory.json
      const uPath = path.join(baseDir, 'unified_memory.json');
      if (fs.existsSync(uPath)) {
        try {
          const uData = JSON.parse(fs.readFileSync(uPath, 'utf8'));
          const items = Array.isArray(uData.items) ? uData.items : [];
          for (const item of items) {
            if (!item.id || !item.content) continue;
            const recId = `UMEM-${item.id}`;
            // Check if already in canonical_records
            const existing = mem.readRecord(recId);
            if (!existing) {
              const layer: LayerName =
                item.type === 'USER_PREFERENCE' || item.type === 'DIRECTIVE'
                  ? 'semantic'
                  : item.type === 'VERIFIED_FACT'
                  ? 'semantic'
                  : item.type === 'CONVERSATION_CONTEXT'
                  ? 'episodic'
                  : 'semantic';
              const crAt = normalizeLegacyMigrationTs(item.createdAt);
              mem.ingestRecord(recId, layer, item.content, 'migration_unified_memory', crAt, 'verified', null);

              if (item.key) {
                mem.upsertBelief(
                  item.key,
                  item.content,
                  recId,
                  typeof item.confidence === 'number' ? item.confidence : 1.0,
                  'Migrated from legacy unified_memory.json',
                  { validFrom: crAt, txFrom: crAt, trustState: 'verified' }
                );
              }
              migratedUnified++;
            }
          }
        } catch (err) {
          console.warn('[UnifiedMemoryService] Notice migrating unified_memory.json:', err);
        }
      }

      // 2. Migrate long_term_memory.json
      const ltmPath = path.join(baseDir, 'long_term_memory.json');
      if (fs.existsSync(ltmPath)) {
        try {
          const ltmData = JSON.parse(fs.readFileSync(ltmPath, 'utf8'));
          const items = Array.isArray(ltmData) ? ltmData : [];
          for (const item of items) {
            if (!item.id || !item.content) continue;
            const recId = `LTM-${item.id}`;
            const existing = mem.readRecord(recId);
            if (!existing) {
              const layer: LayerName = 'semantic';
              const crAt = normalizeLegacyMigrationTs(item.createdAt);
              mem.ingestRecord(recId, layer, item.content, 'migration_long_term_memory', crAt, 'verified', null);

              if (item.key) {
                mem.upsertBelief(
                  item.key,
                  item.content,
                  recId,
                  typeof item.confidence === 'number' ? item.confidence : 0.95,
                  'Migrated from legacy long_term_memory.json',
                  { validFrom: crAt, txFrom: crAt, trustState: 'verified' }
                );
              }
              migratedLongTerm++;
            }
          }
        } catch (err) {
          console.warn('[UnifiedMemoryService] Notice migrating long_term_memory.json:', err);
        }
      }

      // 3. Migrate knowledge_base.json
      const kbPath = path.join(baseDir, 'knowledge_base.json');
      if (fs.existsSync(kbPath)) {
        try {
          const kbData = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
          const items = Array.isArray(kbData.items) ? kbData.items : [];
          for (const item of items) {
            const statement = item.statement || item.content;
            if (!item.id || !statement) continue;
            const recId = `KB-${item.id}`;
            const existing = mem.readRecord(recId);
            if (!existing) {
              const layer: LayerName =
                item.category === 'concept'
                  ? 'semantic'
                  : item.category === 'procedure'
                  ? 'procedural'
                  : item.category === 'experience'
                  ? 'episodic'
                  : 'semantic';
              const crAt = normalizeLegacyMigrationTs(item.createdAt);
              mem.ingestRecord(recId, layer, statement, 'migration_knowledge_base', crAt, 'verified', null);

              if (item.key) {
                mem.upsertBelief(
                  item.key,
                  statement,
                  recId,
                  typeof item.confidence === 'number' ? item.confidence : 1.0,
                  'Migrated from legacy knowledge_base.json',
                  { validFrom: crAt, txFrom: crAt, trustState: 'verified' }
                );
              }

              // Extract entity relationships
              if (item.subject && item.predicate && item.object) {
                mem.addEdge({
                  sourceId: String(item.subject),
                  targetId: String(item.object),
                  relation: String(item.predicate),
                  weight: 1.0,
                  evidenceRecordId: recId,
                  createdAt: crAt
                });
                migratedEdges++;
              }
              migratedKnowledgeBase++;
            }
          }
        } catch (err) {
          console.warn('[UnifiedMemoryService] Notice migrating knowledge_base.json:', err);
        }
      }

      // 4. Migrate working_memory.json
      const wmPath = path.join(baseDir, 'working_memory.json');
      if (fs.existsSync(wmPath)) {
        try {
          const wm = JSON.parse(fs.readFileSync(wmPath, 'utf8'));
          mem.setWorkingContext('working_memory', wm);
          migratedWorkingContext++;
        } catch (err) {
          console.warn('[UnifiedMemoryService] Notice migrating working_memory.json:', err);
        }
      }

      const totalMigrated = migratedUnified + migratedLongTerm + migratedKnowledgeBase;

      const receipt = recordActionReceipt({
        actionType: 'memory_write',
        actor: 'migration_daemon',
        capabilityUsed: 'unified_memory.migrateLegacyMemoryFiles',
        riskLevel: 'low',
        reversible: false,
        rawInput: { migratedUnified, migratedLongTerm, migratedKnowledgeBase, migratedEdges, migratedWorkingContext },
        summary: `Migrated ${totalMigrated} legacy memories and ${migratedEdges} edges into Century Memory`,
        outcome: 'executed',
        changedTarget: '.sovereign_state/century_memory.db',
        provenance: 'Unified Memory Migration'
      });

      return {
        migratedUnified,
        migratedLongTerm,
        migratedKnowledgeBase,
        migratedEdges,
        migratedWorkingContext,
        totalMigrated,
        receiptId: receipt.id
      };
    });
  }
}

// ----------------------------------------------------------------------------
// Singleton Accessor
// ----------------------------------------------------------------------------

let serviceInstance: UnifiedMemoryService | null = null;

export function getUnifiedMemoryService(customBaseDir?: string): UnifiedMemoryService {
  if (customBaseDir) {
    return new UnifiedMemoryService(customBaseDir);
  }
  if (!serviceInstance) {
    serviceInstance = new UnifiedMemoryService();
  }
  return serviceInstance;
}

// Global facade functions for direct ergonomic import across codebase
export function remember(input: RememberInput): RememberResult {
  return getUnifiedMemoryService().remember(input);
}

export function understand(entityOrRecordId: string): UnderstandResult {
  return getUnifiedMemoryService().understand(entityOrRecordId);
}

export function reconcile(
  topic: string,
  conclusion: string,
  evidenceRecordId: string,
  options?: ReconcileOptions
): ReconcileResult {
  return getUnifiedMemoryService().reconcile(topic, conclusion, evidenceRecordId, options);
}

export function retrieve(query: string, options?: HybridSearchOptions): HybridSearchResultItem[] {
  return getUnifiedMemoryService().retrieve(query, options);
}

export function setWorkingMemory(scopeKey: string, payload: unknown, ttlMs?: number): WorkingContextEntry {
  return getUnifiedMemoryService().setWorkingContext(scopeKey, payload, ttlMs);
}

export function getWorkingMemory<T = unknown>(scopeKey: string): T | null {
  return getUnifiedMemoryService().getWorkingContext<T>(scopeKey);
}

export function deleteWorkingMemory(scopeKey: string): boolean {
  return getUnifiedMemoryService().deleteWorkingContext(scopeKey);
}

export interface LosslessConsolidationReport {
  executedAt: string;
  sourcesScanned: {
    unifiedMemory: number;
    longTermMemory: number;
    knowledgeBase: number;
  };
  recordsIngested: number;
  recordsAlreadyPresent: number;
  exactDuplicateClusters: number;
  preservedAliasesCount: number;
  duplicateLinksCreated: number;
  topicLinksCreated: number;
  divergentTopicPairsDetected: number;
  originalCharsScanned: number;
  retainedCharsTotal: number;
  informationLossChars: number;
  integrityVerified: boolean;
  receiptId?: string;
}

function fingerprintNormalizedContent(text: string): string {
  const normalized = String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function normalizeTopicKey(key?: string): string {
  return String(key || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '_');
}

export function runLosslessMemoryConsolidation(options: {
  customBaseDir?: string;
  recordReceipt?: boolean;
} = {}): LosslessConsolidationReport {
  const baseDir = options.customBaseDir
    ? path.resolve(options.customBaseDir)
    : path.resolve(process.cwd(), '.sovereign_state');

  interface StagedEntry {
    recordId: string;
    sourceFile: 'unified_memory.json' | 'long_term_memory.json' | 'knowledge_base.json';
    layer: LayerName;
    rawContent: string;
    topicKey: string;
    createdAt: string;
    contentHash: string;
    trustState: 'unverified' | 'provisional' | 'verified';
    confidence: number;
  }

  const staged: StagedEntry[] = [];
  const sourcesScanned = { unifiedMemory: 0, longTermMemory: 0, knowledgeBase: 0 };

  // 1. Read unified_memory.json (non-destructive)
  const uPath = path.join(baseDir, 'unified_memory.json');
  if (fs.existsSync(uPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(uPath, 'utf8'));
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      for (const item of items) {
        if (!item?.id || typeof item?.content !== 'string' || !item.content.trim()) continue;
        sourcesScanned.unifiedMemory += 1;
        const layer: LayerName = item.type === 'CONVERSATION_CONTEXT' ? 'episodic' : 'semantic';
        staged.push({
          recordId: `UMEM-${item.id}`,
          sourceFile: 'unified_memory.json',
          layer,
          rawContent: item.content,
          topicKey: normalizeTopicKey(item.key),
          createdAt: normalizeLegacyMigrationTs(item.createdAt),
          contentHash: fingerprintNormalizedContent(item.content),
          trustState: item.verified ? 'verified' : 'provisional',
          confidence: typeof item.confidence === 'number' ? item.confidence : 0.85
        });
      }
    } catch (err) {
      console.warn('[LosslessConsolidation] Could not read unified_memory.json:', err);
    }
  }

  // 2. Read long_term_memory.json (non-destructive)
  const ltmPath = path.join(baseDir, 'long_term_memory.json');
  if (fs.existsSync(ltmPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(ltmPath, 'utf8'));
      const items = Array.isArray(parsed) ? parsed : [];
      for (const item of items) {
        if (!item?.id || typeof item?.content !== 'string' || !item.content.trim()) continue;
        sourcesScanned.longTermMemory += 1;
        staged.push({
          recordId: `LTM-${item.id}`,
          sourceFile: 'long_term_memory.json',
          layer: 'semantic',
          rawContent: item.content,
          topicKey: normalizeTopicKey(item.key),
          createdAt: normalizeLegacyMigrationTs(item.createdAt),
          contentHash: fingerprintNormalizedContent(item.content),
          trustState: 'verified',
          confidence: typeof item.confidence === 'number' ? item.confidence : 0.92
        });
      }
    } catch (err) {
      console.warn('[LosslessConsolidation] Could not read long_term_memory.json:', err);
    }
  }

  // 3. Read knowledge_base.json (non-destructive)
  const kbPath = path.join(baseDir, 'knowledge_base.json');
  if (fs.existsSync(kbPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
      const items = Array.isArray(parsed?.items) ? parsed.items : [];
      for (const item of items) {
        const rawText = typeof item?.statement === 'string' ? item.statement : item?.content;
        if (!item?.id || typeof rawText !== 'string' || !rawText.trim()) continue;
        sourcesScanned.knowledgeBase += 1;
        const layer: LayerName =
          item.category === 'procedure'
            ? 'procedural'
            : item.category === 'experience'
            ? 'episodic'
            : 'semantic';
        staged.push({
          recordId: `KB-${item.id}`,
          sourceFile: 'knowledge_base.json',
          layer,
          rawContent: rawText,
          topicKey: normalizeTopicKey(item.key || item.subject),
          createdAt: normalizeLegacyMigrationTs(item.createdAt),
          contentHash: fingerprintNormalizedContent(rawText),
          trustState: 'verified',
          confidence: typeof item.confidence === 'number' ? item.confidence : 0.9
        });
      }
    } catch (err) {
      console.warn('[LosslessConsolidation] Could not read knowledge_base.json:', err);
    }
  }

  let recordsIngested = 0;
  let recordsAlreadyPresent = 0;
  let duplicateLinksCreated = 0;
  let topicLinksCreated = 0;
  let divergentTopicPairsDetected = 0;
  let exactDuplicateClusters = 0;
  let preservedAliasesCount = 0;
  let originalCharsScanned = 0;
  let retainedCharsTotal = 0;

  const result = withCenturyMemory(options.customBaseDir, (mem) => {
    const hasEdge = (sourceId: string, targetId: string, relation: string): boolean => {
      const edges = mem.getEdges(sourceId, 'source');
      return edges.some((e) => e.targetId === targetId && e.relation === relation);
    };

    // Pass A: Ingest EVERY source record verbatim (zero truncation, zero deletion)
    for (const entry of staged) {
      originalCharsScanned += entry.rawContent.length;
      const existing = mem.readRecord(entry.recordId);
      if (!existing) {
        mem.ingestRecord(
          entry.recordId,
          entry.layer,
          entry.rawContent,
          `consolidation:${entry.sourceFile}`,
          entry.createdAt,
          entry.trustState,
          entry.topicKey || null
        );
        recordsIngested += 1;
      } else {
        recordsAlreadyPresent += 1;
      }
      const verifiedRec = mem.readRecord(entry.recordId);
      if (verifiedRec && typeof verifiedRec.content === 'string') {
        retainedCharsTotal += verifiedRec.content.length;
      }
    }

    // Pass B: Group EXACT content duplicates via SHA-256 while preserving every alias record
    const byHash = new Map<string, StagedEntry[]>();
    for (const entry of staged) {
      const list = byHash.get(entry.contentHash) || [];
      list.push(entry);
      byHash.set(entry.contentHash, list);
    }
    for (const group of byHash.values()) {
      if (group.length < 2) continue;
      exactDuplicateClusters += 1;
      const canonical = group[0];
      for (let i = 1; i < group.length; i++) {
        const alias = group[i];
        preservedAliasesCount += 1;
        if (!hasEdge(alias.recordId, canonical.recordId, 'same_content_as')) {
          mem.addEdge({
            sourceId: alias.recordId,
            targetId: canonical.recordId,
            relation: 'same_content_as',
            weight: 1.0,
            evidenceRecordId: alias.recordId,
            createdAt: alias.createdAt
          });
          duplicateLinksCreated += 1;
        }
      }
    }

    // Pass C: Cross-link records sharing a topic key — preserving divergent claims side-by-side
    const byTopic = new Map<string, StagedEntry[]>();
    for (const entry of staged) {
      if (!entry.topicKey) continue;
      const list = byTopic.get(entry.topicKey) || [];
      list.push(entry);
      byTopic.set(entry.topicKey, list);
    }
    for (const group of byTopic.values()) {
      if (group.length < 2) continue;
      const anchor = group[0];
      for (let i = 1; i < group.length; i++) {
        const other = group[i];
        if (other.contentHash === anchor.contentHash) {
          if (!hasEdge(other.recordId, anchor.recordId, 'shares_topic_with')) {
            mem.addEdge({
              sourceId: other.recordId,
              targetId: anchor.recordId,
              relation: 'shares_topic_with',
              weight: 0.9,
              evidenceRecordId: other.recordId,
              createdAt: other.createdAt
            });
            topicLinksCreated += 1;
          }
        } else {
          divergentTopicPairsDetected += 1;
          if (!hasEdge(other.recordId, anchor.recordId, 'divergent_claim_same_topic')) {
            mem.addEdge({
              sourceId: other.recordId,
              targetId: anchor.recordId,
              relation: 'divergent_claim_same_topic',
              weight: 1.0,
              evidenceRecordId: other.recordId,
              createdAt: other.createdAt
            });
            topicLinksCreated += 1;
          }
        }
      }
    }

    const informationLossChars = Math.max(0, originalCharsScanned - retainedCharsTotal);
    return {
      informationLossChars,
      integrityVerified: informationLossChars === 0
    };
  });

  let receiptId: string | undefined;
  if (options.recordReceipt !== false) {
    try {
      const receipt = recordActionReceipt({
        actionType: 'memory_write',
        actor: 'unified_memory_service',
        capabilityUsed: 'unified_memory.consolidateLosslessly',
        riskLevel: 'low',
        reversible: true,
        rawInput: {
          sourcesScanned,
          recordsIngested,
          exactDuplicateClusters,
          divergentTopicPairsDetected
        },
        summary: `Lossless consolidation: ${recordsIngested} ingested, ${exactDuplicateClusters} exact duplicate cluster(s) linked (${preservedAliasesCount} alias(es) preserved), ${divergentTopicPairsDetected} divergent topic pair(s) cross-linked, ${result.informationLossChars} chars lost.`,
        outcome: 'executed',
        changedTarget: options.customBaseDir
          ? path.join(path.resolve(options.customBaseDir), 'century_memory.db')
          : '.sovereign_state/century_memory.db',
        provenance: 'Lossless Memory Consolidation',
        receiptCategory: 'internal_diagnostic',
        customBaseDir: options.customBaseDir
      });
      receiptId = receipt.id;
    } catch {
      // non-fatal
    }
  }

  return {
    executedAt: new Date().toISOString(),
    sourcesScanned,
    recordsIngested,
    recordsAlreadyPresent,
    exactDuplicateClusters,
    preservedAliasesCount,
    duplicateLinksCreated,
    topicLinksCreated,
    divergentTopicPairsDetected,
    originalCharsScanned,
    retainedCharsTotal,
    informationLossChars: result.informationLossChars,
    integrityVerified: result.integrityVerified,
    ...(receiptId ? { receiptId } : {})
  };
}

export function listWorkingMemory(prefix?: string): WorkingContextEntry[] {
  return getUnifiedMemoryService().listWorkingContexts(prefix);
}

