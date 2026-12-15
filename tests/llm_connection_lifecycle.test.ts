import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  saveLlmConnectionState,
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
  let prevGeminiKey: string | undefined;
  let clientFailTools = false;
  let clientDisconnect = false;

  const mockGeminiClient: any = {
    models: {
      list: async () => ({
        page: [
          { name: 'models/gemini-4-hydrogen' },
          { name: 'models/gemini-3.5-flash-lite' }
        ]
      }),
      get: async () => {
        if (clientDisconnect) {
          const err: any = new Error('ECONNREFUSED upstream unreachable');
          err.code = 'ECONNREFUSED';
          throw err;
        }
        return { name: 'models/gemini-3.5-flash-lite' };
      },
      generateContent: async (req: any) => {
        if (Array.isArray(req?.config?.tools) && clientFailTools) {
          throw new Error('Tool declaration unsupported in probe');
        }
        if (Array.isArray(req?.config?.tools)) {
          return {
            text: '',
            functionCalls: [{ name: 'larua_ping_tool', args: { echo: 'ready' } }]
          };
        }
        return { text: 'OK_VERIFIED from Gemini provider.' };
      }
    }
  };

  before(() => {
    prevGeminiKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSyFakeTestKeyForLlmLifecycleCheck123456';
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
  });

  after(() => {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('1. Discover finds live Gemini models and built-in deterministic engine without switching active engine', async () => {
    const beforeEngine = getActiveReasoningEngineId(tmpBaseDir);
    const disc = await discoverAvailableModels({
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });

    assert.ok(disc.candidates.length >= 2);
    const flashLiteCand = disc.candidates.find((c) => c.modelName === 'gemini-3.5-flash-lite');
    assert.ok(flashLiteCand, 'Should discover gemini-3.5-flash-lite');
    assert.equal(flashLiteCand.discoverySource, 'live_api_list');
    assert.equal(flashLiteCand.costTier, 'free_tier_cloud');

    const detCand = disc.candidates.find((c) => c.engineId === 'deterministic-manifest-engine');
    assert.ok(detCand, 'Should always include built-in deterministic core');
    assert.equal(detCand.costTier, 'zero_cost_local');

    // Discovery must NEVER auto-switch active engine
    assert.equal(getActiveReasoningEngineId(tmpBaseDir), beforeEngine);
  });

  it('2. Evaluate checks compatibility, credentials, capabilities, and cost tier', () => {
    const flashEval = evaluateModelCandidate('gemini:gemini-3.5-flash-lite', {
      customBaseDir: tmpBaseDir
    });
    assert.equal(flashEval.compatible, true);
    assert.equal(flashEval.available, true);
    assert.equal(flashEval.credentialsSatisfied, true);
    assert.equal(flashEval.costTier, 'free_tier_cloud');
  });

  it('3. Connect defaults to autonomous switching and enforces approval when requireApprovalBeforeSwitch=true', async () => {
    const initialPolicy = loadLlmConnectionState(tmpBaseDir);
    assert.equal(initialPolicy.requireApprovalBeforeSwitch, false);

    updateFallbackConfiguration({ requireApprovalBeforeSwitch: true }, tmpBaseDir);
    const beforeEngine = getActiveReasoningEngineId(tmpBaseDir);
    const unapproved = await connectSelectedModel({
      candidateIdOrEngineId: 'gemini:gemini-3.5-flash-lite',
      approved: false,
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });

    assert.equal(unapproved.connected, false);
    assert.equal(unapproved.requiresApproval, true);
    assert.ok(unapproved.approvalSummary?.message.includes('Explicit approval required'));
    assert.equal(getActiveReasoningEngineId(tmpBaseDir), beforeEngine);
    updateFallbackConfiguration({ requireApprovalBeforeSwitch: false }, tmpBaseDir);
  });

  it('4. Verify checks connection, reasoning, and tool compatibility before allowing Connect', async () => {
    clientFailTools = true;
    const failedVerify = await verifyModelCandidate('gemini:gemini-3.5-flash-lite', {
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });
    assert.equal(failedVerify.connectionOk, true);
    assert.equal(failedVerify.reasoningOk, true);
    assert.equal(failedVerify.toolsOk, false);
    assert.equal(failedVerify.verified, false);

    // Connect should refuse because tools compatibility failed
    const blockedConnect = await connectSelectedModel({
      candidateIdOrEngineId: 'gemini:gemini-3.5-flash-lite',
      approved: true,
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });
    assert.equal(blockedConnect.connected, false);
    assert.ok(blockedConnect.error);

    // Fix tools support and verify again -> succeeds
    clientFailTools = false;
    const passedVerify = await verifyModelCandidate('gemini:gemini-3.5-flash-lite', {
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });
    assert.equal(passedVerify.verified, true);
    assert.equal(passedVerify.connectionOk, true);
    assert.equal(passedVerify.reasoningOk, true);
    assert.equal(passedVerify.toolsOk, true);
  });

  it('5. Approved Connect preserves machine invariants (manifest, memory, permissions, tools) across LLM swap', async () => {
    const result = await connectSelectedModel({
      candidateIdOrEngineId: 'gemini:gemini-3.5-flash-lite',
      approved: true,
      reason: 'Approved verified switch to Gemini 3.5 Flash Lite',
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });

    assert.equal(result.connected, true);
    assert.equal(result.activeEngineId, 'gemini-3.5-flash-lite');
    assert.equal(result.activeModelName, 'gemini-3.5-flash-lite');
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
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });
    assert.equal(turn.engineId, 'gemini-3.5-flash-lite');
    assert.ok(turn.responseText.includes('OK_VERIFIED'));
    assert.ok(turn.retrieval.semanticKnowledgeHits.some((k) => k.key === 'invariant-anchor'));
  });

  it('6. Configurable fallback providers update fallback order cleanly', () => {
    const updated = updateFallbackConfiguration(
      {
        fallbackOrder: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'deterministic-manifest-engine'],
        autoFallbackEnabled: true,
        requireApprovalBeforeSwitch: true
      },
      tmpBaseDir
    );
    assert.deepEqual(updated.fallbackOrder, [
      'gemini-4-hydrogen',
      'gemini-3.5-flash-lite',
      'deterministic-manifest-engine'
    ]);
  });

  it('7. Health monitor detects model disconnection transition when connected provider goes unreachable', async () => {
    clientDisconnect = false;
    const healthy = await runConnectionHealthCheck({
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });
    assert.equal(healthy.health['gemini-3.5-flash-lite']?.status, 'connected');
    assert.equal(healthy.newlyDisconnected.length, 0);

    // Simulate sudden provider disconnection
    clientDisconnect = true;
    const afterDrop = await runConnectionHealthCheck({
      customBaseDir: tmpBaseDir,
      geminiClient: mockGeminiClient
    });
    assert.equal(afterDrop.health['gemini-3.5-flash-lite']?.status, 'disconnected');
    assert.equal(afterDrop.health['gemini-3.5-flash-lite']?.disconnectionDetected, true);
    assert.ok(afterDrop.newlyDisconnected.some((d) => d.engineId === 'gemini-3.5-flash-lite'));

    const journal = listHistoricalJournal(20, tmpBaseDir);
    assert.ok(journal.some((j) => j.eventType === 'MODEL_DISCONNECTION_DETECTED'));
  });

  it('8. Credential sanitizer masks secrets and never stores credential-like values in state', () => {
    const scrubbed = sanitizeCredentialText(
      'Failed with key AIzaSyFakeKeyValue1234567890abcd and sk-projFakeOpenAiKey99887766 and Bearer AQ.FakeToken12345678'
    );
    assert.equal(scrubbed.includes('AIzaSy'), false);
    assert.equal(scrubbed.includes('sk-proj'), false);
    assert.equal(scrubbed.includes('AQ.Fake'), false);

    const state = loadLlmConnectionState(tmpBaseDir);
    state.activeModelName = 'AQ.FakeLeakToken1234567890abcdef';
    saveLlmConnectionState(state, tmpBaseDir);

    const stateAfter = loadLlmConnectionState(tmpBaseDir);
    const serializedState = JSON.stringify(stateAfter);
    assert.equal(/AIza|sk-proj|AQ\./.test(serializedState), false);
    assert.notEqual(stateAfter.activeModelName, 'AQ.FakeLeakToken1234567890abcdef');
  });
});
