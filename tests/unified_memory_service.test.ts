import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  CenturyMemorySystem,
  KeyVault,
  withCenturyMemory,
  closeWorkspaceCenturySystem
} from '../century_memory.js';
import {
  UnifiedMemoryService,
  getUnifiedMemoryService,
  remember,
  understand,
  reconcile,
  retrieve,
  setWorkingMemory,
  getWorkingMemory,
  deleteWorkingMemory
} from '../unified_memory_service.js';

describe('Unified Memory Service & Century Memory Expansion', () => {
  const tmpDir = path.resolve(process.cwd(), '.sovereign_state', `test_ums_${crypto.randomBytes(4).toString('hex')}`);

  before(() => {
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    closeWorkspaceCenturySystem();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('1. CenturyMemorySystem: manages graph edges (addEdge, getEdges, removeEdge, listAllEdges)', () => {
    const vault = new KeyVault(':memory:');
    const century = new CenturyMemorySystem({ dbPath: ':memory:', vault });

    // Ingest evidence record
    century.ingestRecord('rec_test_1', 'semantic', 'Evidence content', 'test', '2026-12-04T12:00:00Z');

    // Add edges
    const edge1 = century.addEdge({
      sourceId: 'entity_larua',
      targetId: 'entity_will',
      relation: 'assists',
      weight: 1.0,
      evidenceRecordId: 'rec_test_1',
      createdAt: '2026-12-04T12:00:00Z'
    });

    assert.ok(edge1.edgeId);
    assert.equal(edge1.sourceId, 'entity_larua');
    assert.equal(edge1.targetId, 'entity_will');
    assert.equal(edge1.relation, 'assists');

    const edge2 = century.addEdge({
      sourceId: 'entity_will',
      targetId: 'topic_ai',
      relation: 'interests',
      weight: 0.8,
      createdAt: '2026-12-04T12:01:00Z'
    });

    // Query edges
    const laruaEdges = century.getEdges('entity_larua', 'source');
    assert.equal(laruaEdges.length, 1);
    assert.equal(laruaEdges[0].targetId, 'entity_will');

    const willEdgesBoth = century.getEdges('entity_will', 'both');
    assert.equal(willEdgesBoth.length, 2);

    const all = century.listAllEdges();
    assert.equal(all.length, 2);

    // Remove edge
    const removed = century.removeEdge(edge1.edgeId);
    assert.equal(removed, true);
    assert.equal(century.getEdges('entity_larua').length, 0);

    century.close();
    vault.close();
  });

  it('2. CenturyMemorySystem: fast working memory context with TTL expiration', async () => {
    const vault = new KeyVault(':memory:');
    const century = new CenturyMemorySystem({ dbPath: ':memory:', vault });

    // Set working context without TTL
    century.setWorkingContext('active_task', { goal: 'assist Will with reminders', step: 1 });
    const stored = century.getWorkingContext<{ goal: string; step: number }>('active_task');
    assert.ok(stored);
    assert.equal(stored?.goal, 'assist Will with reminders');

    // Set working context with 50ms TTL
    century.setWorkingContext('ephemeral_note', { scratch: 'temp data' }, 50);
    const immediate = century.getWorkingContext<{ scratch: string }>('ephemeral_note');
    assert.equal(immediate?.scratch, 'temp data');

    // Wait 70ms for TTL expiration
    await new Promise((r) => setTimeout(r, 70));
    const expired = century.getWorkingContext('ephemeral_note');
    assert.equal(expired, null);

    // Delete
    const deleted = century.deleteWorkingContext('active_task');
    assert.equal(deleted, true);
    assert.equal(century.getWorkingContext('active_task'), null);

    century.close();
    vault.close();
  });

  it('3. CenturyMemorySystem: hybrid search with FTS5 lexical + vector + layer weighting', () => {
    const vault = new KeyVault(':memory:');
    const century = new CenturyMemorySystem({ dbPath: ':memory:', vault });

    // Ingest diverse records across layers
    century.ingestRecord(
      'rec_procedural',
      'procedural',
      'Will prefers autonomous proactive reminders without constant confirmation requests.',
      'user_mandate',
      '2026-12-04T10:00:00Z'
    );
    century.ingestRecord(
      'rec_semantic',
      'semantic',
      'Telegram integration enables real-time mobile notifications and remote task dispatch.',
      'technical_fact',
      '2026-12-04T11:00:00Z'
    );
    century.ingestRecord(
      'rec_episodic',
      'episodic',
      'Yesterday Will felt frustrated by unnecessary approval steps for sending reminders.',
      'conversation_reflection',
      '2026-12-03T18:00:00Z'
    );

    // Hybrid search for "proactive reminders"
    const results = century.searchHybrid('proactive reminders', { k: 3 });
    assert.ok(results.length >= 1);
    assert.equal(results[0].recordId, 'rec_procedural');
    assert.ok(results[0].hybridScore > 0);
    assert.ok(results[0].lexicalScore > 0);

    // Hybrid search for "Telegram"
    const tgResults = century.searchHybrid('Telegram mobile notifications', { k: 2 });
    assert.ok(tgResults.length >= 1);
    assert.equal(tgResults[0].recordId, 'rec_semantic');

    century.close();
    vault.close();
  });

  it('4. UnifiedMemoryService: authoritative remember, understand, reconcile, and retrieve', () => {
    const ums = new UnifiedMemoryService(tmpDir);

    // 1. Remember
    const remResult = ums.remember({
      content: 'Will requested full autonomous assistant operation without bottlenecks.',
      layer: 'foundational',
      origin: 'user_mandate',
      topic: 'autonomy_preference',
      confidence: 1.0,
      links: [
        { targetId: 'user_will', relation: 'owner_preference', weight: 1.0 }
      ]
    });

    assert.ok(remResult.recordId);
    assert.ok(remResult.beliefId);
    assert.equal(remResult.layer, 'semantic');
    assert.equal(remResult.edgesCreated, 1);
    assert.ok(remResult.receiptId);

    // 2. Understand
    const understanding = ums.understand(remResult.recordId);
    assert.equal(understanding.id, remResult.recordId);
    assert.ok(understanding.record);
    assert.equal(understanding.edges.length, 1);
    assert.equal(understanding.edges[0].targetId, 'user_will');

    // 3. Reconcile
    const recResult = ums.reconcile(
      'autonomy_preference',
      'Will prefers complete autonomous execution for all safe tasks and reminders.',
      remResult.recordId,
      { confidence: 1.0 }
    );

    assert.ok(recResult.beliefId);
    assert.equal(recResult.supersededId, remResult.beliefId);

    // 4. Retrieve
    const retrieved = ums.retrieve('autonomous execution', { k: 5 });
    assert.ok(retrieved.length >= 1);
    assert.ok(retrieved.some((r) => r.recordId === remResult.recordId));

    // 5. Working memory helpers
    ums.setWorkingContext('test_scope', { active: true });
    assert.deepEqual(ums.getWorkingContext('test_scope'), { active: true });
    assert.equal(ums.deleteWorkingContext('test_scope'), true);
  });

  it('5. UnifiedMemoryService: one-time migration from legacy files seeds into century_memory.db', () => {
    // Seed mock legacy files in tmpDir
    fs.writeFileSync(
      path.join(tmpDir, 'unified_memory.json'),
      JSON.stringify({
        version: '2.0.0',
        items: [
          {
            id: 'legacy_u1',
            type: 'VERIFIED_FACT',
            key: 'legacy_fact_key',
            content: 'Legacy fact from unified memory store.',
            confidence: 0.95,
            createdAt: '2026-12-04T10:00:00Z'
          }
        ]
      })
    );

    fs.writeFileSync(
      path.join(tmpDir, 'long_term_memory.json'),
      JSON.stringify([
        {
          id: 'legacy_ltm1',
          category: 'core_fact',
          key: 'legacy_ltm_key',
          content: 'Legacy long term memory content.',
          confidence: 0.9,
          createdAt: '2026-12-04T10:00:00Z'
        }
      ])
    );

    fs.writeFileSync(
      path.join(tmpDir, 'knowledge_base.json'),
      JSON.stringify({
        version: '2.0.0',
        items: [
          {
            id: 'legacy_kb1',
            category: 'fact',
            key: 'legacy_kb_key',
            statement: 'Larua assists Will autonomously.',
            subject: 'Larua',
            predicate: 'assists',
            object: 'Will',
            createdAt: '2026-12-04T10:00:00Z'
          }
        ]
      })
    );

    const ums = new UnifiedMemoryService(tmpDir);
    const summary = ums.migrateLegacyMemoryFiles();

    assert.equal(summary.migratedUnified, 1);
    assert.equal(summary.migratedLongTerm, 1);
    assert.equal(summary.migratedKnowledgeBase, 1);
    assert.equal(summary.migratedEdges, 1);
    assert.equal(summary.totalMigrated, 3);
    assert.ok(summary.receiptId);

    // Second migration should be idempotent (0 newly migrated)
    const secondSummary = ums.migrateLegacyMemoryFiles();
    assert.equal(secondSummary.migratedUnified, 0);
    assert.equal(secondSummary.migratedLongTerm, 0);
    assert.equal(secondSummary.migratedKnowledgeBase, 0);
  });

  it('6. UnifiedMemoryService: normalizes millisecond ISO timestamps during remember() and legacy migration', () => {
    const msTmpDir = path.resolve(
      process.cwd(),
      '.sovereign_state',
      `test_ums_ms_${crypto.randomBytes(4).toString('hex')}`
    );
    fs.mkdirSync(msTmpDir, { recursive: true });
    try {
      fs.writeFileSync(
        path.join(msTmpDir, 'unified_memory.json'),
        JSON.stringify({
          version: '2.0.0',
          items: [
            {
              id: 'ms_u1',
              type: 'VERIFIED_FACT',
              key: 'ms_fact_key',
              content: 'Unified memory item with millisecond timestamp.',
              createdAt: '2026-12-07T13:34:26.106Z'
            }
          ]
        })
      );
      fs.writeFileSync(
        path.join(msTmpDir, 'long_term_memory.json'),
        JSON.stringify([
          {
            id: 'ms_ltm1',
            key: 'ms_ltm_key',
            content: 'Long-term memory item with millisecond timestamp.',
            createdAt: '2026-12-07T13:34:26.106Z'
          }
        ])
      );
      fs.writeFileSync(
        path.join(msTmpDir, 'knowledge_base.json'),
        JSON.stringify({
          version: '2.0.0',
          items: [
            {
              id: 'ms_kb1',
              category: 'fact',
              key: 'ms_kb_key',
              statement: 'Knowledge base item with millisecond timestamp.',
              createdAt: '2026-12-07T13:34:26.147Z'
            }
          ]
        })
      );

      const ums = new UnifiedMemoryService(msTmpDir);
      const summary = ums.migrateLegacyMemoryFiles();
      assert.equal(summary.migratedUnified, 1);
      assert.equal(summary.migratedLongTerm, 1);
      assert.equal(summary.migratedKnowledgeBase, 1);
      assert.equal(summary.totalMigrated, 3);

      const rem = ums.remember({
        content: 'Direct remember call with millisecond ISO timestamp.',
        createdAt: '2026-12-07T13:34:26.987Z'
      });
      assert.equal(rem.createdAt, '2026-12-07T13:34:26Z');
    } finally {
      closeWorkspaceCenturySystem();
      fs.rmSync(msTmpDir, { recursive: true, force: true });
    }
  });
});

