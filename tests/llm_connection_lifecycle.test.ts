import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';

process.env.NODE_ENV = 'test';

import {
  discoverAvailableModels,
  evaluateModelCandidate,
  verifyModelCandidate,
  connectSelectedModel,
  runConnectionHealthCheck,
  updateFallbackConfiguration,
  loadLlmConnectionState,
  sanitizeCredentialText
} from '../llm_connection_manager.js';
import {
  ensureSixTierOpenMemoryStore,
  upsertSemanticKnowledgeNote,
  listHistoricalJournal
} from '../open_memory_store.js';
import { executeSwappableReasoningTurn, getActiveReasoningEngineId } from '../swappable_engine.js';

describe('LLM Connection Lifecycle (Discover, Evaluate, Verify, Approve & Connect, Health Monitor)', () => {
  let tmpBaseDir = '';
  let mockServer: http.Server;
  let mockBaseUrl = '';
  let serverFailTools = false;

  before(async () => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-llm-conn-'));
    ensureSixTierOpenMemoryStore(tmpBaseDir);
    upsertSemanticKnowledgeNote(
      {
        key: 'invariant-anchor',
        title: 'Machine Continuity Anchor',
        summary: 'Memory and permissions stay mounted regardless of connected LLM.',
        provenance: 'unit-test'
      },
      tmpBaseDir
    );

    mockServer = http.createServer((req, res) => {
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'test-local-qwen-7b', object: 'model' }]
          })
        );
        return;
      }

      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          if (Array.isArray(parsed.tools) && serverFailTools) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'tools parameter unsupported' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-test',
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: Array.isArray(parsed.tools)
                      ? 'Tool schema accepted cleanly.'
                      : 'OK_VERIFIED from local Qwen server.'
                  }
                }
              ]
            })
          );
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => {
        const addr = mockServer.address() as any;
        mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
        resolve();
      });
    });
  });

  after(async () => {
    if (mockServer && mockServer.listening) {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('1. Discover finds live local endpoint models and built-in engines without switching active engine', async () => {
    const beforeEngine = getActiveReasoningEngineId(tmpBaseDir);
    const disc = await discoverAvailableModels({
      customBaseDir: tmpBaseDir,
      probeLocalEndpoints: [mockBaseUrl],
      skipDefaultLoopbackScan: true
    });

    assert.ok(disc.candidates.length >= 2);
    const localCand = disc.candidates.find((c) => c.modelName === 'test-local-qwen-7b');
    assert.ok(localCand, 'Should discover live local model from /v1/models');
    assert.equal(localCand.discoverySource, 'live_endpoint_scan');
    assert.equal(localCand.costTier, 'zero_cost_local');
    assert.equal(localCand.endpointDisplay, mockBaseUrl);

    // Discovery must NEVER auto-switch active engine
    assert.equal(getActiveReasoningEngineId(tmpBaseDir), beforeEngine);
  });

  it('2. Evaluate checks compatibility, credentials, capabilities, and cost tier', () => {
    const localEval = evaluateModelCandidate(`local:${mockBaseUrl}::test-local-qwen-7b`, {
      customBaseDir: tmpBaseDir
    });
    assert.equal(localEval.compatible, true);
    assert.equal(localEval.available, true);
    assert.equal(localEval.credentialsSatisfied, true);
    assert.equal(localEval.costTier, 'zero_cost_local');
  });

  it('3. Connect defaults to autonomous switching and enforces approval when requireApprovalBeforeSwitch=true', async () => {
    const initialPolicy = loadLlmConnectionState(tmpBaseDir);
    assert.equal(initialPolicy.requireApprovalBeforeSwitch, false);

    updateFallbackConfiguration({ requireApprovalBeforeSwitch: true }, tmpBaseDir);
    const beforeEngine = getActiveReasoningEngineId(tmpBaseDir);
    const unapproved = await connectSelectedModel({
      candidateIdOrEngineId: `local:${mockBaseUrl}::test-local-qwen-7b`,
      approved: false,
      customBaseDir: tmpBaseDir
    });

    assert.equal(unapproved.connected, false);
    assert.equal(unapproved.requiresApproval, true);
    assert.ok(unapproved.approvalSummary?.message.includes('Explicit approval required'));
    assert.equal(getActiveReasoningEngineId(tmpBaseDir), beforeEngine);
    updateFallbackConfiguration({ requireApprovalBeforeSwitch: false }, tmpBaseDir);
  });

  it('4. Verify checks connection, reasoning, and tool compatibility before allowing Connect', async () => {
    serverFailTools = true;
    const failedVerify = await verifyModelCandidate(`local:${mockBaseUrl}::test-local-qwen-7b`, {
      customBaseDir: tmpBaseDir
    });
    assert.equal(failedVerify.connectionOk, true);
    assert.equal(failedVerify.reasoningOk, true);
    assert.equal(failedVerify.toolsOk, false);
    assert.equal(failedVerify.verified, false);

    // Connect should refuse because tools compatibility failed
    const blockedConnect = await connectSelectedModel({
      candidateIdOrEngineId: `local:${mockBaseUrl}::test-local-qwen-7b`,
      approved: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(blockedConnect.connected, false);
    assert.ok(blockedConnect.error);

    // Fix tools support and verify again -> succeeds
    serverFailTools = false;
    const passedVerify = await verifyModelCandidate(`local:${mockBaseUrl}::test-local-qwen-7b`, {
      customBaseDir: tmpBaseDir
    });
    assert.equal(passedVerify.verified, true);
    assert.equal(passedVerify.connectionOk, true);
    assert.equal(passedVerify.reasoningOk, true);
    assert.equal(passedVerify.toolsOk, true);
  });

  it('5. Approved Connect preserves machine invariants (manifest, memory, permissions, tools) across LLM swap', async () => {
    const result = await connectSelectedModel({
      candidateIdOrEngineId: `local:${mockBaseUrl}::test-local-qwen-7b`,
      approved: true,
      reason: 'Approved verified switch to local Qwen endpoint',
      customBaseDir: tmpBaseDir
    });

    assert.equal(result.connected, true);
    assert.equal(result.activeEngineId, 'local-openai-compatible');
    assert.equal(result.activeModelName, 'test-local-qwen-7b');
    assert.ok(result.machineInvariantCheck);
    assert.equal(result.machineInvariantCheck.preserved, true);
    assert.equal(
      result.machineInvariantCheck.manifestHeadBefore,
      result.machineInvariantCheck.manifestHeadAfter
    );
    assert.equal(
      result.machineInvariantCheck.memoryNotesBefore,
      result.machineInvariantCheck.memoryNotesAfter
    );
    assert.equal(
      result.machineInvariantCheck.toolCountBefore,
      result.machineInvariantCheck.toolCountAfter
    );

    // Execute reasoning turn using newly connected model without changing memory machine
    const turn = await executeSwappableReasoningTurn({
      prompt: 'Check machine continuity anchor',
      customBaseDir: tmpBaseDir
    });
    assert.equal(turn.engineId, 'local-openai-compatible');
    assert.ok(turn.responseText.includes('OK_VERIFIED'));
    assert.ok(turn.retrieval.semanticKnowledgeHits.some((k) => k.key === 'invariant-anchor'));
  });

  it('6. Configurable fallback providers update fallback order cleanly', () => {
    const updated = updateFallbackConfiguration(
      {
        fallbackOrder: ['local-openai-compatible', 'gemini-3.5-flash-lite', 'deterministic-manifest-engine'],
        autoFallbackEnabled: true,
        requireApprovalBeforeSwitch: true
      },
      tmpBaseDir
    );
    assert.deepEqual(updated.fallbackOrder, [
      'local-openai-compatible',
      'gemini-3.5-flash-lite',
      'deterministic-manifest-engine'
    ]);
  });

  it('7. Health monitor detects model disconnection transition when connected endpoint goes offline', async () => {
    const healthy = await runConnectionHealthCheck({ customBaseDir: tmpBaseDir });
    assert.equal(healthy.health['local-openai-compatible']?.status, 'connected');
    assert.equal(healthy.newlyDisconnected.length, 0);

    // Simulate sudden provider disconnection
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));

    const afterDrop = await runConnectionHealthCheck({ customBaseDir: tmpBaseDir });
    assert.equal(afterDrop.health['local-openai-compatible']?.status, 'disconnected');
    assert.equal(afterDrop.health['local-openai-compatible']?.disconnectionDetected, true);
    assert.ok(afterDrop.newlyDisconnected.some((d) => d.engineId === 'local-openai-compatible'));

    const journal = listHistoricalJournal(20, tmpBaseDir);
    assert.ok(journal.some((j) => j.eventType === 'MODEL_DISCONNECTION_DETECTED'));
  });

  it('8. Credential sanitizer masks secrets and never stores API keys in state', async () => {
    const scrubbed = sanitizeCredentialText(
      'Failed with key AIzaSyFakeKeyValue1234567890abcd and sk-projFakeOpenAiKey99887766 and Bearer AQ.FakeToken12345678'
    );
    assert.equal(scrubbed.includes('AIzaSy'), false);
    assert.equal(scrubbed.includes('sk-proj'), false);
    assert.equal(scrubbed.includes('AQ.Fake'), false);

    const prevLocalModel = process.env.LOCAL_LLM_MODEL;
    process.env.LOCAL_LLM_MODEL = 'AQ.FakeLeakToken1234567890abcdef';
    try {
      await runConnectionHealthCheck({ customBaseDir: tmpBaseDir });
      const stateAfter = loadLlmConnectionState(tmpBaseDir);
      const serializedState = JSON.stringify(stateAfter);
      assert.equal(/AIza|sk-proj|AQ\./.test(serializedState), false);
      assert.notEqual(
        stateAfter.health['local-openai-compatible']?.modelName,
        'AQ.FakeLeakToken1234567890abcdef'
      );
    } finally {
      if (prevLocalModel === undefined) delete process.env.LOCAL_LLM_MODEL;
      else process.env.LOCAL_LLM_MODEL = prevLocalModel;
    }
  });
});
