import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import { Server } from 'node:http';

import {
  loadUnifiedMemoryStore,
  saveUnifiedMemoryStore,
  recordUnifiedMemory,
  searchMemories,
  correctMemory,
  verifyMemoryItem,
  deleteOrArchiveMemory,
  pruneMemoryVault,
  exportMemoryVault,
  importMemoryVault,
  sanitizeMemoryContent,
  computeJaccardSimilarity,
  getMemoryPromptContext,
  autoConsolidateTurnMemories
} from '../larua_memory_engine.js';

describe('Larua AI — Production Epistemic Memory Engine Verification Suite', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;

  const stateDir = path.resolve(process.cwd(), '.sovereign_state');
  const trackedFiles = ['unified_memory.json', 'long_term_memory.json', 'memory_accountability_tombstones.json'];
  const fileBackups = new Map<string, string | null>();

  before(async () => {
    for (const f of trackedFiles) {
      const p = path.join(stateDir, f);
      fileBackups.set(p, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
    }

    // Spin up an ephemeral Express server with the memory routes to verify HTTP endpoints
    const app = express();
    app.use(express.json());

    // Mount memory endpoints matching server.ts
    app.get('/api/memory', (req, res) => {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const typeStr = typeof req.query.type === 'string' ? req.query.type : undefined;
      const statusStr = typeof req.query.status === 'string' ? (req.query.status as any) : 'active';
      const results = searchMemories({
        query: q,
        types: typeStr ? (typeStr.split(',') as any) : undefined,
        status: statusStr
      });
      res.json({ success: true, count: results.length, results });
    });

    app.post('/api/memory', (req, res) => {
      try {
        const { type, key, content, confidence, provenance, tags, pinned } = req.body;
        if (!key || !content) return res.status(400).json({ success: false, error: 'key and content required' });
        const outcome = recordUnifiedMemory({
          type: type || 'USER_STATEMENT',
          key,
          content,
          confidence,
          provenance: provenance || { source: 'HTTP Test', sourceType: 'user' },
          tags,
          pinned
        });
        res.json(outcome);
      } catch (err: any) {
        res.status(400).json({ success: false, error: err.message });
      }
    });

    app.put('/api/memory/:id', (req, res) => {
      const { id } = req.params;
      const { content, reason, author } = req.body;
      const outcome = correctMemory(id, content, reason, author);
      if (!outcome.success) return res.status(404).json(outcome);
      res.json(outcome);
    });

    app.delete('/api/memory/:id', (req, res) => {
      const { id } = req.params;
      const outcome = deleteOrArchiveMemory(id, req.query.hard === 'true');
      res.json(outcome);
    });

    app.get('/api/memory/export', (req, res) => {
      const format = req.query.format === 'markdown' ? 'markdown' : 'json';
      const exported = exportMemoryVault(format);
      res.send(exported);
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as any;
        port = addr.port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(() => {
    if (server) server.close();
    for (const [p, backup] of fileBackups.entries()) {
      try {
        if (backup !== null) {
          fs.writeFileSync(p, backup, 'utf8');
        } else if (fs.existsSync(p)) {
          fs.unlinkSync(p);
        }
      } catch {}
    }
  });

  // ==========================================
  // SUITE 1: EPISTEMIC PROVENANCE & RECORDING
  // ==========================================
  describe('1. Epistemic Provenance & Memory Classification', () => {
    it('records and classifies a USER_STATEMENT with calibrated confidence', () => {
      const outcome = recordUnifiedMemory({
        type: 'USER_STATEMENT',
        key: 'user_preferred_theme',
        content: 'I prefer dark mode and clean typography with no floating pills.',
        confidence: 0.95,
        provenance: {
          source: 'User explicit setting in chat',
          sourceType: 'user'
        },
        tags: ['ui', 'theme', 'user_pref'],
        pinned: true
      });

      assert.equal(outcome.success, true);
      assert.equal(outcome.item.type, 'USER_STATEMENT');
      assert.equal(outcome.item.confidence, 0.95);
      assert.equal(outcome.item.pinned, true);
      assert.equal(outcome.item.provenance.sourceType, 'user');
    });

    it('records a VERIFIED_FACT with strictly enforced 1.0 confidence', () => {
      const outcome = recordUnifiedMemory({
        type: 'VERIFIED_FACT',
        key: 'node_runtime_version',
        content: 'Larua server runs on Node.js v22 with ES modules and tsx.',
        confidence: 0.8, // should be upgraded to 1.0 because it is a VERIFIED_FACT
        provenance: {
          source: 'CLI command: node -v',
          sourceType: 'tool',
          verifiedAt: new Date().toISOString(),
          verifiedBy: 'system_probe'
        },
        tags: ['runtime', 'environment']
      });

      assert.equal(outcome.success, true);
      assert.equal(outcome.item.type, 'VERIFIED_FACT');
      assert.equal(outcome.item.confidence, 1.0);
    });

    it('records a PROJECT_DECISION and UNFINISHED_TASK', () => {
      const dec = recordUnifiedMemory({
        type: 'PROJECT_DECISION',
        key: 'memory_architecture_decision',
        content: 'All memory persistence must be local, zero-subscription, with atomic JSON writes.',
        provenance: { source: 'Architectural Spec', sourceType: 'file' }
      });
      assert.equal(dec.item.type, 'PROJECT_DECISION');

      const task = recordUnifiedMemory({
        type: 'UNFINISHED_TASK',
        key: 'todo_export_validation',
        content: 'Ensure Markdown memory export formats all provenance metadata cleanly.',
        provenance: { source: 'Turn commitment', sourceType: 'inference' }
      });
      assert.equal(task.item.type, 'UNFINISHED_TASK');
    });

    it('caps confidence on UNCERTAIN claims (< 0.6)', () => {
      const uncertain = recordUnifiedMemory({
        type: 'UNCERTAIN',
        key: 'hypothetical_user_location',
        content: 'User might be in Pacific Time based on request timestamps.',
        confidence: 0.95, // should be capped below 0.6
        provenance: { source: 'Timestamp heuristic', sourceType: 'inference' }
      });

      assert.equal(uncertain.item.type, 'UNCERTAIN');
      assert.ok(uncertain.item.confidence < 0.6);
    });
  });

  // ==========================================
  // SUITE 2: SEARCH & RELEVANCE RANKING
  // ==========================================
  describe('2. Searchable Retrieval and Relevance Ranking', () => {
    it('retrieves relevant memories by keyword with BM25 lexical ranking', () => {
      const results = searchMemories({ query: 'typography dark mode' });
      assert.ok(results.length > 0);
      assert.equal(results[0].item.key, 'user_preferred_theme');
      assert.ok(results[0].relevanceScore >= 60);
      assert.ok(results[0].matchedTokens.length > 0);
    });

    it('applies exact phrase match bonus', () => {
      const exactResults = searchMemories({ query: 'dark mode and clean typography' });
      assert.ok(exactResults.length > 0);
      assert.ok(exactResults[0].matchExplanation.includes('Exact phrase match'));
      assert.ok(exactResults[0].relevanceScore >= 80);
    });

    it('ranks USER_STATEMENT and PROJECT_DECISION above unverified INFERENCES', () => {
      recordUnifiedMemory({
        type: 'INFERENCE',
        key: 'inference_about_theme',
        content: 'User possibly likes high contrast colors for typography.',
        confidence: 0.65,
        provenance: { source: 'Heuristic', sourceType: 'inference' }
      });

      const results = searchMemories({ query: 'typography' });
      assert.ok(results.length >= 2);
      // USER_STATEMENT should rank ahead of INFERENCE
      const userStmtIndex = results.findIndex(r => r.item.type === 'USER_STATEMENT');
      const infIndex = results.findIndex(r => r.item.type === 'INFERENCE');
      assert.ok(userStmtIndex < infIndex, 'User statement must rank higher than inference');
    });

    it('filters strictly by type and status', () => {
      const factsOnly = searchMemories({ types: ['VERIFIED_FACT'] });
      for (const r of factsOnly) {
        assert.equal(r.item.type, 'VERIFIED_FACT');
      }
    });
  });

  // ==========================================
  // SUITE 3: DEDUPLICATION & EPISTEMIC SAFETY
  // ==========================================
  describe('3. Deduplication & Epistemic Safety Constraints', () => {
    it('updates existing item and increments version on exact key match', () => {
      const nowTs = Date.now();
      const testKey = 'test_version_' + nowTs;
      const initial = recordUnifiedMemory({
        type: 'USER_STATEMENT',
        key: testKey,
        content: `Original statement v1 ${nowTs}`,
        provenance: { source: 'Test', sourceType: 'user' }
      });
      assert.equal(initial.item.version, 1);

      const update = recordUnifiedMemory({
        type: 'USER_STATEMENT',
        key: testKey,
        content: `Updated statement v2 ${nowTs}`,
        provenance: { source: 'Test', sourceType: 'user' }
      });

      assert.equal(update.action, 'updated');
      assert.equal(update.item.version, 2);
      assert.equal(update.item.content, `Updated statement v2 ${nowTs}`);
    });

    it('prevents unverified INFERENCE from overwriting VERIFIED_FACT or USER_STATEMENT', () => {
      assert.throws(() => {
        recordUnifiedMemory({
          type: 'INFERENCE',
          key: 'user_preferred_theme',
          content: 'User actually prefers light mode pastel colors.',
          provenance: { source: 'Speculative model guess', sourceType: 'inference' }
        });
      }, /Epistemic safety/);
    });

    it('detects near-identical duplicate and consolidates instead of duplicating', () => {
      const storeBefore = loadUnifiedMemoryStore();
      const countBefore = storeBefore.items.length;

      const outcome = recordUnifiedMemory({
        type: 'USER_STATEMENT',
        key: 'duplicate_statement_key',
        content: 'I prefer dark mode and clean typography with no floating pills.', // matches existing item
        provenance: { source: 'Repeated user remark', sourceType: 'user' }
      });

      assert.equal(outcome.action, 'consolidated');
      assert.equal(outcome.item.key, 'user_preferred_theme');

      const storeAfter = loadUnifiedMemoryStore();
      assert.equal(storeAfter.items.length, countBefore, 'Duplicate item should not increase count');
    });
  });

  // ==========================================
  // SUITE 4: CORRECTION & REVISION HISTORY
  // ==========================================
  describe('4. Correction Handling with Provenance Audit Trail', () => {
    it('records correction with author and reason in revision history', () => {
      const outcome = correctMemory(
        'user_preferred_theme',
        'I prefer dark mode with high contrast and monospace code blocks.',
        'User clarified monospace code preference',
        'User'
      );

      assert.equal(outcome.success, true);
      assert.ok(outcome.item);
      assert.equal(outcome.item.content, 'I prefer dark mode with high contrast and monospace code blocks.');
      assert.ok(outcome.item.history && outcome.item.history.length > 0);

      const lastRevision = outcome.item.history[outcome.item.history.length - 1];
      assert.equal(lastRevision.action, 'corrected');
      assert.equal(lastRevision.note, 'User clarified monospace code preference');
      assert.equal(lastRevision.author, 'User');
    });

    it('promotes corrected inference to USER_STATEMENT with 100% confidence', () => {
      const infKey = 'inferred_db_' + Date.now();
      const inf = recordUnifiedMemory({
        type: 'INFERENCE',
        key: infKey,
        content: 'Assistant guesses user wants MongoDB.',
        provenance: { source: 'Heuristic', sourceType: 'inference' }
      });

      const corrected = correctMemory(
        infKey,
        'We use local JSON state files in .sovereign_state, not MongoDB.',
        'User explicit correction',
        'User'
      );

      assert.equal(corrected.success, true);
      assert.equal(corrected.item?.type, 'USER_STATEMENT');
      assert.equal(corrected.item?.confidence, 1.0);
    });

    it('promotes item to VERIFIED_FACT via verifyMemoryItem', () => {
      const verifyKey = 'item_to_verify_' + Date.now();
      const rec = recordUnifiedMemory({
        type: 'INFERENCE',
        key: verifyKey,
        content: `Tentative observation for verification test at ${Date.now()}.`,
        provenance: { source: 'Heuristic', sourceType: 'inference' }
      });

      const res = verifyMemoryItem(
        rec.item.key,
        'Lead Engineer',
        'Inspected workspace storage files'
      );

      assert.equal(res.success, true);
      assert.equal(res.item?.type, 'VERIFIED_FACT');
      assert.equal(res.item?.confidence, 1.0);
      assert.equal(res.item?.provenance.verifiedBy, 'Lead Engineer');
    });
  });

  // ==========================================
  // SUITE 5: RETENTION PRUNING & PROTECTION
  // ==========================================
  describe('5. Retention Policies & Permanent Memory Protection', () => {
    it('prunes unpinned low-confidence inferences while preserving core facts', () => {
      // Add a low confidence unpinned inference with older date
      const lowInf = recordUnifiedMemory({
        type: 'INFERENCE',
        key: 'temporary_stale_inference',
        content: 'Transient observation of ephemeral event.',
        confidence: 0.35,
        pinned: false,
        provenance: { source: 'Transient cycle', sourceType: 'inference' }
      });
      // Force old timestamp
      lowInf.item.updatedAt = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();

      const result = pruneMemoryVault({ maxInferenceAgeDays: 7, minConfidenceThreshold: 0.45 });
      assert.ok(result.prunedCount >= 1);

      // Verify VERIFIED_FACT and USER_STATEMENT are untouched
      const checkFact = searchMemories({ query: 'Node.js v22' });
      assert.ok(checkFact.length > 0);

      const checkPref = searchMemories({ query: 'monospace code blocks' });
      assert.ok(checkPref.length > 0);
    });
  });

  // ==========================================
  // SUITE 6: PRIVACY & SENSITIVE DATA SCRUBBING
  // ==========================================
  describe('6. Privacy & Sensitive Data Scrubbing', () => {
    it('scrubs API keys, passwords, and bearer tokens from memory content', () => {
      const rawText = 'My secret API key is AIzaSyD4e5f6g7h8i9j0k1l2m3n4o5p6q7r8 and password: "SuperSecretPassword123"';
      const scrubbed = sanitizeMemoryContent(rawText);

      assert.ok(!scrubbed.includes('AIzaSyD4e5f6g7h8i9j0k1l2m3n4o5p6q7r8'));
      assert.ok(!scrubbed.includes('SuperSecretPassword123'));
      assert.ok(scrubbed.includes('[REDACTED_SECRET]'));
    });
  });

  // ==========================================
  // SUITE 7: EXPORT & IMPORT
  // ==========================================
  describe('7. Memory Vault Export & Import', () => {
    it('exports clean structured JSON and Markdown formats', () => {
      const jsonExport = exportMemoryVault('json');
      const parsed = JSON.parse(jsonExport);
      assert.equal(parsed.version, '2.0.0');
      assert.ok(Array.isArray(parsed.items));
      assert.ok(parsed.items.length > 0);

      const mdExport = exportMemoryVault('markdown');
      assert.ok(mdExport.includes('# Larua AI — Persistent Epistemic Memory Vault'));
      assert.ok(mdExport.includes('Verified Facts'));
      assert.ok(mdExport.includes('User Statements'));
    });

    it('imports memory items safely in merge mode', () => {
      const sampleImport = [
        {
          type: 'PROJECT_DECISION',
          key: 'imported_decision_key',
          content: 'Imported test architecture decision.',
          confidence: 1.0,
          provenance: { source: 'Import file', sourceType: 'file' },
          tags: ['imported']
        }
      ];

      const res = importMemoryVault(sampleImport, 'merge');
      assert.equal(res.success, true);
      assert.equal(res.importedCount, 1);

      const verify = searchMemories({ query: 'Imported test architecture decision' });
      assert.ok(verify.length > 0);
    });
  });

  // ==========================================
  // SUITE 8: CONVERSATION PROMPT INJECTION & AUTO-CONSOLIDATION
  // ==========================================
  describe('8. Chat Prompt Memory Context & Auto-Consolidation', () => {
    it('formulates structured memory prompt context adhering to epistemic distinctions', () => {
      const context = getMemoryPromptContext('What framework are we using for this project?');
      assert.ok(context.includes('[Larua Persistent Memory Vault'));
      assert.ok(context.includes('PROJECT DECISION'));
      assert.ok(context.includes('Node.js/Express with Vite/React'));
      assert.ok(context.includes('Never contradict a USER STATEMENT'));
    });

    it('auto-consolidates explicit user statements and pending tasks from turn text', () => {
      const userText = 'Remember that our target deployment port is 3000.';
      const modelReply = 'Understood. TODO: Verify port 3000 binding in server.ts.';

      autoConsolidateTurnMemories(userText, modelReply);

      const foundUser = searchMemories({ query: 'target deployment port is 3000' });
      assert.ok(foundUser.length > 0);
      assert.equal(foundUser[0].item.type, 'USER_STATEMENT');

      const foundTask = searchMemories({ query: 'Verify port 3000 binding' });
      assert.ok(foundTask.length > 0);
      assert.equal(foundTask[0].item.type, 'UNFINISHED_TASK');
    });
  });

  // ==========================================
  // SUITE 9: HTTP REST API VERIFICATION
  // ==========================================
  describe('9. HTTP API Endpoints (/api/memory)', () => {
    it('GET /api/memory returns filtered search results', async () => {
      const res = await fetch(`${baseUrl}/api/memory?q=Express`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.ok(Array.isArray(data.results));
      assert.ok(data.results.length > 0);
    });

    it('POST /api/memory records a new memory item', async () => {
      const httpKey = 'http_test_pref_' + Date.now();
      const res = await fetch(`${baseUrl}/api/memory`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'USER_STATEMENT',
          key: httpKey,
          content: 'User prefers dark theme with indigo accents.',
          tags: ['http_test']
        })
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.item.key, httpKey);

      // PUT correction on that key
      const putRes = await fetch(`${baseUrl}/api/memory/${httpKey}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: 'User prefers dark theme with purple and emerald accents.',
          reason: 'User preference updated in profile dialog',
          author: 'TestUser'
        })
      });
      assert.equal(putRes.status, 200);
      const putData = await putRes.json();
      assert.equal(putData.success, true);
      assert.equal(putData.item.content, 'User prefers dark theme with purple and emerald accents.');

      // DELETE on that key
      const delRes = await fetch(`${baseUrl}/api/memory/${httpKey}`, {
        method: 'DELETE'
      });
      assert.equal(delRes.status, 200);
      const delData = await delRes.json();
      assert.equal(delData.success, true);
      assert.equal(delData.deletedCount, 1);
    });
  });
});
