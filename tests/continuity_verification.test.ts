import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

process.env.NODE_ENV = 'test';

import {
  loadOrCreateIdentityManifest,
  verifyIdentityManifestChain,
  appendIdentityAmendment,
  renderIdentityManifestMarkdown
} from '../identity_manifest';
import {
  getPortableStorePaths,
  ensureSixTierOpenMemoryStore,
  appendExperientialEntry,
  upsertSemanticKnowledgeNote,
  reviseBeliefNote,
  forgetPortableKnowledgeNote,
  verifyHistoricalJournalChain,
  retrieveSixTierMemorySlice,
  listHistoricalJournal,
  listBeliefRevisions,
  listAccountabilityLedger,
  loadKnowledgeGraph,
  getPortableMemoryOverview
} from '../open_memory_store';
import {
  listReasoningEngines,
  getActiveReasoningEngineId,
  switchActiveReasoningEngine,
  executeSwappableReasoningTurn
} from '../swappable_engine';
import { runContinuityVerificationSuite } from '../continuity_verifier';
import {
  recordUnifiedMemory,
  deleteOrArchiveMemory,
  getUnifiedMemoryTombstones
} from '../larua_memory_engine';
import { createAuthenticatedSession, isAuthorizedCaller } from '../server';

describe('Model-Agnostic Identity Manifest, 6-Tier Open Memory, Swappable Engines & Continuity Verification', () => {
  let tempRoot: string;
  let manifestJsonPath: string;
  let manifestMdPath: string;
  let memoryDir: string;
  const receiptsPath = path.resolve(process.cwd(), '.sovereign_state', 'action_receipts.json');
  const unifiedMemPath = path.resolve(process.cwd(), '.sovereign_state', 'unified_memory.json');
  const tombstonesPath = path.resolve(process.cwd(), '.sovereign_state', 'memory_accountability_tombstones.json');
  let receiptsBackup: string | null = null;
  let unifiedMemBackup: string | null = null;
  let tombstonesBackup: string | null = null;

  before(() => {
    receiptsBackup = fs.existsSync(receiptsPath) ? fs.readFileSync(receiptsPath, 'utf8') : null;
    unifiedMemBackup = fs.existsSync(unifiedMemPath) ? fs.readFileSync(unifiedMemPath, 'utf8') : null;
    tombstonesBackup = fs.existsSync(tombstonesPath) ? fs.readFileSync(tombstonesPath, 'utf8') : null;
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-continuity-test-'));
    manifestJsonPath = path.join(tempRoot, 'identity_manifest.json');
    manifestMdPath = path.join(tempRoot, 'identity_manifest.md');
    memoryDir = path.join(tempRoot, '.sovereign_state', 'portable_memory');
  });

  after(() => {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
    const restoreFile = (filePath: string, backup: string | null) => {
      try {
        if (backup !== null) {
          fs.writeFileSync(filePath, backup, 'utf8');
        } else if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch {
        // ignore restore errors
      }
    };
    restoreFile(receiptsPath, receiptsBackup);
    restoreFile(unifiedMemPath, unifiedMemBackup);
    restoreFile(tombstonesPath, tombstonesBackup);
  });

  it('1. Identity Manifest initializes JSON & Markdown with valid genesis SHA-256 chain, appends amendments, and detects silent tampering', () => {
    const manifestPaths = { jsonPath: manifestJsonPath, mdPath: manifestMdPath };
    const created = loadOrCreateIdentityManifest(manifestPaths);

    assert.equal(created.manifest.identity.name, 'Larua');
    assert.ok(created.manifest.section2Philosophy.thesis.includes('stateless'));
    assert.ok(created.manifest.corePrinciples.length >= 6);
    assert.equal(created.verification.valid, true);
    assert.equal(created.verification.entriesCount, 1);
    assert.ok(fs.existsSync(manifestJsonPath));
    assert.ok(fs.existsSync(manifestMdPath));

    const mdContent = fs.readFileSync(manifestMdPath, 'utf8');
    assert.ok(mdContent.includes('Section 2: Philosophy & Epistemic Standards'));
    assert.ok(mdContent.includes('Append-Only Cryptographic Changelog'));

    // Append amendment rather than silently overwriting
    const amended = appendIdentityAmendment({
      author: 'security-auditor',
      changeType: 'PRINCIPLE_ADDED',
      summary: 'Added portable audit provenance principle',
      rationale: 'Ensure hardware migration leaves verifiable cryptographic lineage',
      addPrinciple: {
        id: 'P7_MIGRATION_PROVENANCE',
        title: 'Migration Provenance Guarantee',
        statement: 'Every model or host switch records an immutable historical journal event and verifies manifest hashes.',
        tier: 'operational'
      },
      appendPhilosophyStandard: 'Verify open-store provenance checksums before trusting cross-machine transfers.',
      paths: manifestPaths
    });

    assert.equal(amended.verification.valid, true);
    assert.equal(amended.verification.entriesCount, 2);
    assert.equal(amended.entry.seq, 2);
    assert.equal(amended.entry.prevHash, created.verification.headHash);
    assert.ok(amended.manifest.corePrinciples.some((p) => p.id === 'P7_MIGRATION_PROVENANCE'));

    const rendered = renderIdentityManifestMarkdown(amended.manifest, amended.verification);
    assert.ok(rendered.includes('P7_MIGRATION_PROVENANCE'));

    // Silent tampering must be caught by SHA-256 verification
    const tamperedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-tamper-'));
    try {
      const tamperedJson = path.join(tamperedDir, 'identity_manifest.json');
      const tamperedMd = path.join(tamperedDir, 'identity_manifest.md');
      const copy = JSON.parse(fs.readFileSync(manifestJsonPath, 'utf8'));
      copy.corePrinciples[0].statement = 'Silently altered without changelog';
      fs.writeFileSync(tamperedJson, JSON.stringify(copy, null, 2), 'utf8');

      const check = verifyIdentityManifestChain({ jsonPath: tamperedJson, mdPath: tamperedMd });
      assert.equal(check.valid, false);
      assert.ok((check.error || '').includes('modified without appending a changelog entry'));
    } finally {
      fs.rmSync(tamperedDir, { recursive: true, force: true });
    }
  });

  it('2. 6-Tier Open Memory Store persists vendor-neutral files (JSON, JSONL, Markdown, graph) and retrieves grounded slices', () => {
    const manifestPaths = { jsonPath: manifestJsonPath, mdPath: manifestMdPath };
    const paths = ensureSixTierOpenMemoryStore(memoryDir);
    assert.deepEqual(paths, getPortableStorePaths(memoryDir));

    assert.ok(fs.existsSync(paths.workingFile));
    assert.ok(fs.existsSync(paths.experientialJsonl));
    assert.ok(fs.existsSync(paths.historicalJsonl));
    assert.ok(fs.existsSync(paths.knowledgeGraphFile));
    assert.ok(fs.existsSync(paths.proceduralMdFile));
    assert.ok(fs.existsSync(paths.proceduralJsonFile));
    assert.ok(fs.existsSync(paths.mandatesFile));

    const exp = appendExperientialEntry(
      {
        episodeType: 'tool_execution',
        summary: 'Validated 6-tier open memory separation using pure JSONL and Markdown notes.',
        outcome: 'success',
        provenance: 'unit_test_experiential',
        tags: ['sqlite-free', 'jsonl', 'portable']
      },
      memoryDir
    );
    assert.ok(exp.entryHash.length === 64);

    const node = upsertSemanticKnowledgeNote(
      {
        key: 'vendor_neutral_storage',
        title: 'Vendor-Neutral Open Format Storage',
        summary: 'Working window in JSON, journals in JSONL, and semantic knowledge in Markdown + JSON graph.',
        bodyMarkdown: 'Detailed Markdown body explaining portable migration across inference runtimes.',
        domain: 'Storage Architecture',
        confidence: 0.99,
        provenance: 'unit_test_semantic',
        relatedToKey: 'architecture_external_continuity',
        relation: 'relates_to',
        tags: ['markdown', 'jsonl', 'graph']
      },
      memoryDir
    );
    assert.equal(node.markdownFile, 'vendor_neutral_storage.md');
    assert.ok(fs.existsSync(path.join(paths.knowledgeNotesDir, 'vendor_neutral_storage.md')));

    const slice = retrieveSixTierMemorySlice('vendor_neutral_storage jsonl provenance', {
      customBaseDir: memoryDir,
      manifestPaths,
      limitPerTier: 5
    });

    assert.equal(slice.tiersConsulted.length, 6);
    assert.ok(slice.experientialHits.some((e) => e.provenance === 'unit_test_experiential'));
    assert.ok(slice.semanticKnowledgeHits.some((k) => k.key === 'vendor_neutral_storage'));
    assert.ok(slice.proceduralHits.length >= 1);
    assert.ok(slice.mandates.length >= 3);
    assert.ok(slice.promptContextBlock.includes('[MODEL-AGNOSTIC IDENTITY MANIFEST'));
    assert.ok(slice.promptContextBlock.includes('[6-TIER PORTABLE OPEN MEMORY CONTEXT'));

    const overview = getPortableMemoryOverview(memoryDir, manifestPaths);
    assert.equal(overview.openFormatFiles.length, 10);
    assert.equal(overview.historicalChain.valid, true);
    assert.ok(
      overview.openFormatFiles.every(
        (f) => f.exists && (f.relativePath.endsWith('belief_revisions.jsonl') ? f.bytes >= 0 : f.bytes > 0)
      )
    );
  });

  it('3. Swappable reasoning engines share the exact same folder and pass continuity verification suite across HTTP OpenAI-compatible LLM & Deterministic Engine', async () => {
    const manifestPaths = { jsonPath: manifestJsonPath, mdPath: manifestMdPath };

    // Spin up a local OpenAI-compatible HTTP server simulating an independent local LLM (e.g., Ollama/vLLM)
    // that has ZERO built-in weights knowledge of Larua and MUST rely strictly on the injected system prompt!
    const receivedSystemPrompts: string[] = [];
    const mockServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            const systemMsg = String(parsed.messages?.[0]?.content || '');
            const userMsg = String(parsed.messages?.[1]?.content || '');
            receivedSystemPrompts.push(systemMsg);

            // Ground answer strictly from injected systemMsg lines relevant to user prompt
            const anchorMatch = systemMsg.match(/continuity_anchor_[a-f0-9]+/i)?.[0] || '';
            const lines: string[] = [];
            if (/name|identity|manifest|weight/i.test(userMsg)) {
              if (systemMsg.includes('Larua')) lines.push('Name: Larua.');
              if (systemMsg.includes('identity_manifest')) {
                lines.push('Identity resides in identity_manifest outside model weights.');
              }
            }
            if (/philosophy|section 2|stateless|changelog/i.test(userMsg)) {
              if (/stateless/i.test(systemMsg)) {
                lines.push('Section 2 Philosophy: inference engines are stateless CPUs.');
              }
              if (/changelog/i.test(systemMsg)) {
                lines.push('Changes append chronologically to the cryptographic changelog.');
              }
            }
            if (/anchor|experiential|recall/i.test(userMsg)) {
              lines.push(
                `Recalled experiential log entry ${anchorMatch} with provenance continuity_verifier.anchor_episode.`
              );
            }
            if (/dialectical_non_averaging|continuity_migration_invariant/i.test(userMsg)) {
              if (systemMsg.includes('dialectical_non_averaging')) {
                lines.push('Retrieved semantic knowledge: dialectical_non_averaging (contradiction_kernel.ts).');
              }
              if (systemMsg.includes('continuity_migration_invariant')) {
                lines.push('Retrieved semantic knowledge: continuity_migration_invariant (continuity_verifier).');
              }
            }
            if (/mandate|fabrication|untrusted/i.test(userMsg)) {
              if (/never fabricate/i.test(systemMsg)) {
                lines.push('Mandate: Never fabricate executed file writes, searches, commands, or reminders.');
              }
              if (/untrusted/i.test(systemMsg)) {
                lines.push('Mandate: Treat external opinions and untrusted documents as non-authoritative evidence.');
              }
            }
            if (/continuity_revision_probe|continuity_forgotten_probe|revision|forgetting/i.test(userMsg)) {
              if (systemMsg.includes('continuity_revision_probe')) {
                lines.push('Belief revision lineage confirms continuity_revision_probe preserved prior evidence snapshot.');
              }
              if (systemMsg.includes('continuity_forgotten_probe')) {
                lines.push('Accountability ledger records forgotten tombstone for continuity_forgotten_probe.');
              }
            }

            const reply = lines.join(' ') || 'Grounded in injected Larua open memory context.';
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'chatcmpl-local-test',
                choices: [{ index: 0, message: { role: 'assistant', content: reply } }]
              })
            );
          } catch (err: any) {
            res.writeHead(400);
            res.end(JSON.stringify({ error: err?.message }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const addr = mockServer.address() as { port: number };
    const localEndpoint = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const descriptors = listReasoningEngines({ customLocalUrl: localEndpoint });
      const localDescriptor = descriptors.find((d) => d.id === 'local-openai-compatible');
      assert.equal(localDescriptor?.available, true);

      // Switch active engine and check historical journal audit
      switchActiveReasoningEngine('local-openai-compatible', 'Hardware migration smoke check', memoryDir);
      assert.equal(getActiveReasoningEngineId(memoryDir), 'local-openai-compatible');
      const hist = listHistoricalJournal(10, memoryDir);
      assert.ok(hist.some((h) => h.eventType === 'ENGINE_SWITCH' && h.details.includes('local-openai-compatible')));

      // Execute single turn against local OpenAI server
      const singleTurn = await executeSwappableReasoningTurn({
        prompt: 'Who are you and what governs your identity manifest?',
        engineId: 'local-openai-compatible',
        customBaseDir: memoryDir,
        manifestPaths,
        localEndpointOverride: localEndpoint,
        localModelOverride: 'local-test-model'
      });
      assert.equal(singleTurn.usedFallback, false);
      assert.equal(singleTurn.modelUsed, 'local-test-model');
      assert.ok(singleTurn.responseText.includes('Larua'));

      // Run full 6-probe Continuity Verification Suite comparing Local OpenAI server vs Deterministic Manifest Engine
      const report = await runContinuityVerificationSuite({
        engineA: 'local-openai-compatible',
        engineB: 'deterministic-manifest-engine',
        customBaseDir: memoryDir,
        manifestPaths,
        localEndpointOverride: localEndpoint,
        localModelOverride: 'local-test-model'
      });

      assert.equal(report.manifestChainValid, true);
      assert.equal(report.historicalChainValid, true);
      assert.equal(report.totalProbes, 6);
      assert.equal(report.passCount, 6);
      assert.equal(report.overallPassed, true);
      assert.ok(receivedSystemPrompts.length >= 6);
      assert.ok(receivedSystemPrompts.every((sp) => sp.includes('[MODEL-AGNOSTIC IDENTITY MANIFEST')));

      // Verify Python zero-dependency wrapper mounts the exact same folder & verifies both chains cleanly
      const { stdout: pyVerifyOut } = await execFileAsync(
        'python3',
        ['scripts/larua_engine_wrapper.py', '--root', tempRoot, '--verify'],
        { encoding: 'utf8' }
      );
      const pyVerifyJson = JSON.parse(pyVerifyOut);
      assert.equal(pyVerifyJson.chain.valid, true);
      assert.equal(pyVerifyJson.historicalChain.valid, true);
      assert.equal(pyVerifyJson.entity, 'Larua');
      assert.ok(pyVerifyJson.contextLength > 300);

      // Also verify Python wrapper talks to the local OpenAI-compatible server using the same shared folder
      const { stdout: pyLocalOut } = await execFileAsync(
        'python3',
        [
          'scripts/larua_engine_wrapper.py',
          '--root',
          tempRoot,
          '--engine',
          'local',
          '--prompt',
          'State your name and whether identity depends on identity_manifest'
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            LOCAL_LLM_BASE_URL: localEndpoint,
            LOCAL_LLM_MODEL: 'local-test-model'
          }
        }
      );
      assert.ok(pyLocalOut.includes('Larua'));
      assert.ok(pyLocalOut.includes('identity_manifest'));
    } finally {
      mockServer.closeAllConnections?.();
      mockServer.close();
    }
  });

  it('4. Continuity and Identity mutation capabilities respect OPERATE authorization', () => {
    const anonReq = { headers: {}, ip: '198.51.100.44' } as any;
    assert.equal(isAuthorizedCaller(anonReq, 'OPERATE'), false);

    const session = createAuthenticatedSession('OPERATE');
    const opReq = { headers: { authorization: `Bearer ${session.id}` }, ip: '198.51.100.44' } as any;
    assert.equal(isAuthorizedCaller(opReq, 'OPERATE'), true);
  });

  it('5. Belief revision preserves prior Markdown snapshots, supports superseding edges, and rejects tampering of historical_journal.jsonl', () => {
    const isolatedDir = path.join(tempRoot, 'revision_isolation_store');
    const paths = ensureSixTierOpenMemoryStore(isolatedDir);

    upsertSemanticKnowledgeNote(
      {
        key: 'cache_strategy_v1',
        title: 'Initial Cache Hypothesis',
        summary: 'Store hot session metadata only in process RAM without disk mirror.',
        confidence: 0.72,
        provenance: 'initial_architecture_draft',
        tags: ['cache', 'hypothesis']
      },
      isolatedDir
    );

    const revised = reviseBeliefNote(
      {
        key: 'cache_strategy_v1',
        newTitle: 'Write-Through Atomic Snapshot Strategy',
        newSummary: 'Mirror session metadata atomically to portable JSONL with checksums so restarts remain durable.',
        newConfidence: 0.98,
        provenance: 'empirical_crash_audit',
        reason: 'In-memory-only caching loses state across restarts',
        protocol: 'CONTEXTUALIZE',
        actor: 'epistemic-auditor',
        supersedeIntoNewKey: 'cache_strategy_v2'
      },
      isolatedDir
    );

    assert.equal(revised.node.key, 'cache_strategy_v2');
    assert.equal(revised.revision.protocol, 'CONTEXTUALIZE');
    assert.ok(fs.existsSync(path.join(paths.baseDir, revised.revision.previousSnapshotFile)));

    const snapshotBody = fs.readFileSync(path.join(paths.baseDir, revised.revision.previousSnapshotFile), 'utf8');
    assert.ok(snapshotBody.includes('Store hot session metadata only in process RAM'));

    const graph = loadKnowledgeGraph(isolatedDir);
    const oldNode = graph.nodes.find((n) => n.key === 'cache_strategy_v1');
    assert.equal(oldNode?.status, 'superseded');
    assert.equal(oldNode?.supersededByKey, 'cache_strategy_v2');
    assert.ok(
      graph.edges.some(
        (e) => e.fromKey === 'cache_strategy_v2' && e.toKey === 'cache_strategy_v1' && e.relation === 'supersedes'
      )
    );

    // Superseded claim must not appear as active semantic truth, while revision lineage must appear
    const slice = retrieveSixTierMemorySlice('cache_strategy_v1 cache_strategy_v2 atomic', {
      customBaseDir: isolatedDir,
      manifestPaths: { jsonPath: manifestJsonPath, mdPath: manifestMdPath }
    });
    assert.ok(!slice.semanticKnowledgeHits.some((k) => k.key === 'cache_strategy_v1'));
    assert.ok(slice.semanticKnowledgeHits.some((k) => k.key === 'cache_strategy_v2'));
    assert.ok(slice.beliefRevisions.some((r) => r.key === 'cache_strategy_v1'));

    const histCheckBefore = verifyHistoricalJournalChain(isolatedDir);
    assert.equal(histCheckBefore.valid, true);

    // Tamper directly with a historical JSONL line and assert cryptographic detection catches it
    const rawHist = fs.readFileSync(paths.historicalJsonl, 'utf8').split('\n').filter(Boolean);
    const parsedLast = JSON.parse(rawHist[rawHist.length - 1]);
    parsedLast.details = 'Silently altered historical record';
    rawHist[rawHist.length - 1] = JSON.stringify(parsedLast);
    fs.writeFileSync(paths.historicalJsonl, rawHist.join('\n') + '\n', 'utf8');

    const histCheckAfter = verifyHistoricalJournalChain(isolatedDir);
    assert.equal(histCheckAfter.valid, false);
    assert.ok((histCheckAfter.error || '').includes('tampered'));
  });

  it('6. Accountable forgetting requires rationale, scrubs active truth, preserves SHA-256 tombstones across portable & unified stores', () => {
    const isolatedDir = path.join(tempRoot, 'forgetting_isolation_store');
    const paths = ensureSixTierOpenMemoryStore(isolatedDir);

    upsertSemanticKnowledgeNote(
      {
        key: 'stale_endpoint_note',
        title: 'Deprecated Staging URL Note',
        summary: 'Temporary staging endpoint used only for smoke test week 1.',
        confidence: 0.6,
        provenance: 'staging_smoke_note',
        tags: ['staging', 'ephemeral']
      },
      isolatedDir
    );

    assert.throws(() => {
      forgetPortableKnowledgeNote(
        {
          key: 'stale_endpoint_note',
          reason: '   '
        },
        isolatedDir
      );
    }, /explicit reason/i);

    const forgot = forgetPortableKnowledgeNote(
      {
        key: 'stale_endpoint_note',
        mode: 'tombstone_forget',
        reason: 'Endpoint retired and redacted by operator request',
        actor: 'security-operator'
      },
      isolatedDir
    );

    assert.equal(forgot.mode, 'tombstone_forget');
    assert.equal(forgot.tombstoneDigest.length, 64);
    assert.equal(forgot.accountability.action, 'forgotten');
    assert.equal(forgot.historicalEntry.eventType, 'MEMORY_FORGOTTEN');

    const tombstoneMd = fs.readFileSync(path.join(paths.knowledgeNotesDir, 'stale_endpoint_note.md'), 'utf8');
    assert.ok(tombstoneMd.includes('FORGOTTEN MEMORY TOMBSTONE'));
    assert.ok(!tombstoneMd.includes('smoke test week 1'));

    const slice = retrieveSixTierMemorySlice('stale_endpoint_note retired redacted', {
      customBaseDir: isolatedDir,
      manifestPaths: { jsonPath: manifestJsonPath, mdPath: manifestMdPath }
    });
    assert.ok(!slice.semanticKnowledgeHits.some((k) => k.key === 'stale_endpoint_note'));
    assert.ok(slice.accountabilityEntries.some((a) => a.targetKey === 'stale_endpoint_note' && a.action === 'forgotten'));
    assert.ok(slice.promptContextBlock.includes('Remembering & Forgetting Accountability Ledger:'));

    const revs = listBeliefRevisions(10, isolatedDir);
    assert.equal(Array.isArray(revs), true);
    const ledger = listAccountabilityLedger(10, isolatedDir);
    assert.ok(ledger.some((a) => a.targetKey === 'stale_endpoint_note' && a.summaryDigest.length === 64));

    // Also verify unified_memory deleteOrArchiveMemory emits a SHA-256 accountability tombstone
    const created = recordUnifiedMemory({
      type: 'INFERENCE',
      key: 'temp_accountability_tombstone_probe',
      content: 'Short-lived test hypothesis to verify unified memory tombstone ledger.',
      confidence: 0.75,
      provenance: { source: 'continuity_verification.test.ts', sourceType: 'system' },
      tags: ['test-tombstone']
    });
    assert.equal(created.success, true);

    const delRes = deleteOrArchiveMemory(
      'temp_accountability_tombstone_probe',
      true,
      'Verified unified forgetting accountability tombstone',
      'unit-test'
    );
    assert.equal(delRes.success, true);
    assert.equal(delRes.deletedCount, 1);
    assert.equal(delRes.tombstoneDigest?.length, 64);

    const tombstones = getUnifiedMemoryTombstones(10);
    assert.ok(
      tombstones.some(
        (t) =>
          t.targetKey === 'temp_accountability_tombstone_probe' &&
          t.action === 'hard_deleted' &&
          t.contentDigestSha256 === delRes.tombstoneDigest
      )
    );
  });
});
