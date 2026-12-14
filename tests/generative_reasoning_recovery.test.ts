import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ThinkingLevel } from '@google/genai';

process.env.NODE_ENV = 'test';

import {
  classifyProviderError,
  getLastGeminiProviderStatus,
  isGeminiQuotaExhausted,
  recordGeminiProviderStatus,
  recordGeminiQuotaError,
  resetGeminiQuotaGuard
} from '../gemini_quota_guard.js';
import {
  executeGeminiStreamingTurn,
  executeSwappableReasoningTurn,
  listReasoningEngines,
  resolveGeminiCandidateModels
} from '../swappable_engine.js';
import {
  connectSelectedModel,
  discoverAvailableModels,
  evaluateModelCandidate,
  loadLlmConnectionState,
  runConnectionHealthCheck
} from '../llm_connection_manager.js';
import {
  ensureSixTierOpenMemoryStore,
  getWorkingWindow,
  updateWorkingWindow,
  upsertSemanticKnowledgeNote
} from '../open_memory_store.js';
import {
  createCommitment,
  getAssistantBriefingSnapshot
} from '../assistant_followup_engine.js';
import { createReminder, deleteReminder, listReminders } from '../reminders_engine.js';
import { dispatchCompanionChatTool } from '../larua_control_bridge.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';

function makeStream(chunks: any[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const ch of chunks) {
        yield ch;
      }
    }
  };
}

describe('LARUA Generative Reasoning Availability & Fallback Recovery', () => {
  let tmpBaseDir = '';
  let savedGeminiKey: string | undefined;
  let savedOpenAiKey: string | undefined;
  let savedLocalUrl: string | undefined;

  beforeEach(() => {
    resetGeminiQuotaGuard();
    savedGeminiKey = process.env.GEMINI_API_KEY;
    savedOpenAiKey = process.env.OPENAI_API_KEY;
    savedLocalUrl = process.env.LOCAL_LLM_BASE_URL;
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-gen-recovery-'));
    ensureSixTierOpenMemoryStore(tmpBaseDir);
  });

  afterEach(() => {
    resetGeminiQuotaGuard();
    if (savedGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGeminiKey;
    if (savedOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedOpenAiKey;
    if (savedLocalUrl === undefined) delete process.env.LOCAL_LLM_BASE_URL;
    else process.env.LOCAL_LLM_BASE_URL = savedLocalUrl;
    try {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Successful Gemini multi-turn generation preserves thoughtSignature and sends tool results with role="user"', async () => {
    const capturedRequests: any[] = [];
    let callNum = 0;

    const mockAi: any = {
      models: {
        generateContentStream: async (req: any) => {
          callNum++;
          capturedRequests.push(JSON.parse(JSON.stringify(req)));
          if (callNum === 1) {
            return makeStream([
              {
                candidates: [
                  {
                    content: {
                      role: 'model',
                      parts: [
                        {
                          thought: true,
                          text: 'Checking tool diagnostics...',
                          thoughtSignature: 'sig_thought_abc123'
                        },
                        {
                          functionCall: {
                            id: 'call_diag_1',
                            name: 'larua_get_diagnostics',
                            args: {}
                          },
                          thoughtSignature: 'sig_fc_xyz789'
                        }
                      ]
                    }
                  }
                ],
                functionCalls: [{ id: 'call_diag_1', name: 'larua_get_diagnostics', args: {} }],
                text: ''
              }
            ]);
          }

          // Second cycle verifies zero role='tool' and preserved thoughtSignatures
          const secondReqContents = req.contents || [];
          assert.equal(
            secondReqContents.some((c: any) => c.role === 'tool'),
            false,
            'Gemini requests must NEVER send invalid role="tool"'
          );
          const modelTurn = secondReqContents.find((c: any) => c.role === 'model');
          assert.ok(modelTurn, 'Must include prior model functionCall turn');
          assert.ok(
            modelTurn.parts.some((p: any) => p.thoughtSignature === 'sig_fc_xyz789'),
            'Must preserve raw Part.thoughtSignature across tool-call turns'
          );
          const userToolTurn = secondReqContents[secondReqContents.length - 1];
          assert.equal(userToolTurn.role, 'user');
          assert.equal(userToolTurn.parts[0].functionResponse.id, 'call_diag_1');
          assert.equal(userToolTurn.parts[0].functionResponse.name, 'larua_get_diagnostics');

          return makeStream([{ text: 'Diagnostics verified cleanly via Gemini multi-turn tool loop.' }]);
        }
      }
    };

    const baseContents = [{ role: 'user', parts: [{ text: 'Check system diagnostics' }] }];
    const result = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
      baseContents,
      systemInstruction: 'Test system',
      temperature: 0.2,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [{ functionDeclarations: [{ name: 'larua_get_diagnostics' }] }],
      executeTool: async (fc) => dispatchCompanionChatTool(fc.name, fc.args, { geminiClient: mockAi })
    });

    assert.equal(result.streamedSuccessfully, true);
    assert.equal(result.successfulEngine, 'gemini-4-hydrogen');
    assert.equal(result.accumulatedResponseText, 'Diagnostics verified cleanly via Gemini multi-turn tool loop.');
    assert.equal(callNum, 2);
    // Original baseContents must remain unmutated
    assert.equal(baseContents.length, 1);
  });

  it('2. Gemini quota exhaustion (HTTP 429) classifies as quota_exhausted and skips false-positive non-status digits', async () => {
    // Regression check: error message containing "429" inside an ID should NOT trigger quota, while HTTP 429 does
    const nonQuota = classifyProviderError(new Error('Request req-429001 failed with ECONNRESET'), 'Google Gemini');
    assert.equal(nonQuota.category, 'disconnected');

    const quotaErr = classifyProviderError(
      new Error('{"error":{"code":429,"message":"You exceeded your current quota. retryDelay: 45s","status":"RESOURCE_EXHAUSTED"}}'),
      'Google Gemini',
      'gemini-4-hydrogen'
    );
    assert.equal(quotaErr.category, 'quota_exhausted');
    assert.equal(quotaErr.httpStatus, 429);
    assert.equal(quotaErr.retryAfterSec, 45);

    const mockAi: any = {
      models: {
        generateContentStream: async () => {
          const e: any = new Error('HTTP 429 RESOURCE_EXHAUSTED: free_tier_requests quota exceeded, retry in 35s');
          e.status = 429;
          throw e;
        }
      }
    };

    const result = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
      baseContents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      systemInstruction: 'Test',
      temperature: 0.2,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [],
      executeTool: async () => ({ success: true })
    });

    assert.equal(result.streamedSuccessfully, false);
    assert.equal(result.failures.length, 2);
    assert.ok(result.failures.every((f) => f.category === 'quota_exhausted'));
    assert.equal(isGeminiQuotaExhausted(), true);
  });

  it('3. Provider disconnection (ECONNREFUSED) classifies as disconnected without erasing saved connection config', async () => {
    const connServer = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-local-model' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    });
    await new Promise<void>((r) => connServer.listen(0, '127.0.0.1', () => r()));
    const addr = connServer.address() as { port: number };
    const localUrl = `http://127.0.0.1:${addr.port}/v1`;

    await discoverAvailableModels({ customBaseDir: tmpBaseDir, probeLocalEndpoints: [localUrl], skipDefaultLoopbackScan: true });
    const connected = await connectSelectedModel({
      candidateIdOrEngineId: `local:${localUrl}::mock-local-model`,
      approved: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(connected.connected, true);

    // Shut down server cleanly to simulate sudden disconnection
    await new Promise<void>((r) => connServer.close(() => r()));

    const hc = await runConnectionHealthCheck({ customBaseDir: tmpBaseDir });
    assert.equal(hc.health['local-openai-compatible']?.status, 'disconnected');

    // Saved connection configuration MUST NOT be erased on temporary/sudden disconnection
    const preservedState = loadLlmConnectionState(tmpBaseDir);
    assert.equal(preservedState.activeEngineId, 'local-openai-compatible');
    assert.equal(preservedState.activeModelName, 'mock-local-model');
    assert.equal(preservedState.activeLocalEndpoint, localUrl);

    const netErr = classifyProviderError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { code: 'ECONNREFUSED' }), 'Local / OpenAI-Compatible');
    assert.equal(netErr.category, 'disconnected');
  });

  it('4. Authentication failure (HTTP 401/403) classifies as auth_failure and does NOT engage quota cooldown', async () => {
    let calls = 0;
    const mockAi: any = {
      models: {
        generateContentStream: async () => {
          calls++;
          const e: any = new Error('{"error":{"code":403,"message":"API_KEY_INVALID: API key not valid","status":"PERMISSION_DENIED"}}');
          e.status = 403;
          throw e;
        }
      }
    };

    const result = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
      baseContents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      systemInstruction: 'Test',
      temperature: 0.2,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [],
      executeTool: async () => ({ success: true })
    });

    assert.equal(result.streamedSuccessfully, false);
    assert.equal(calls, 1, 'Should halt same-key Gemini cascade immediately on auth_failure');
    assert.equal(result.failures[0].category, 'auth_failure');
    assert.equal(result.failures[0].httpStatus, 403);
    assert.equal(isGeminiQuotaExhausted(), false, 'Auth error must never trigger quota cooldown');
  });

  it('5. Generation timeout (TimeoutError/AbortError) classifies cleanly as timeout and cascades using clean contents', async () => {
    const sawContentsLength: number[] = [];
    const mockAi: any = {
      models: {
        generateContentStream: async (req: any) => {
          sawContentsLength.push(req.contents.length);
          if (req.model === 'gemini-4-hydrogen') {
            const abortErr: any = new Error('The operation was aborted due to timeout');
            abortErr.name = 'TimeoutError';
            throw abortErr;
          }
          return makeStream([{ text: 'Recovered via fallback after timeout.' }]);
        }
      }
    };

    const result = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
      baseContents: [{ role: 'user', parts: [{ text: 'Analyze system' }] }],
      systemInstruction: 'Test',
      temperature: 0.2,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [{ functionDeclarations: [{ name: 'larua_get_health' }] }],
      executeTool: async () => ({ success: true })
    });

    assert.equal(result.streamedSuccessfully, true);
    assert.equal(result.successfulEngine, 'gemini-3.5-flash-lite');
    assert.ok(result.failures.some((f) => f.category === 'timeout'));
    assert.ok(sawContentsLength.every((len) => len === 1));
  });

  it('6. Provider recovery after temporary failure clears degraded status and resumes generation', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyFakeRecoveryKeyForMockUnitTestOnly12345';
    let shouldFailOutage = true;
    const mockAi: any = {
      models: {
        get: async ({ model }: any) => ({ name: `models/${model}` }),
        generateContentStream: async () => {
          if (shouldFailOutage) {
            const err: any = new Error('HTTP 503 UNAVAILABLE: Temporary high demand');
            err.status = 503;
            throw err;
          }
          return makeStream([{ text: 'Gemini recovered cleanly after 503 outage.' }]);
        }
      }
    };

    const failTurn = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: ['gemini-4-hydrogen'],
      baseContents: [{ role: 'user', parts: [{ text: 'Ping' }] }],
      systemInstruction: 'Test',
      temperature: 0.2,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [],
      executeTool: async () => ({ success: true })
    });
    assert.equal(failTurn.streamedSuccessfully, false);
    assert.equal(failTurn.failures[0].category, 'temporary_outage');
    assert.equal(getLastGeminiProviderStatus()?.ok, false);

    // Provider recovers -> health check clears stale failure & next turn succeeds
    shouldFailOutage = false;
    const hc = await runConnectionHealthCheck({ customBaseDir: tmpBaseDir, geminiClient: mockAi });
    assert.equal(hc.health['gemini-4-hydrogen']?.status, 'connected');

    const recoveredTurn = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: ['gemini-4-hydrogen'],
      baseContents: [{ role: 'user', parts: [{ text: 'Ping again' }] }],
      systemInstruction: 'Test',
      temperature: 0.2,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [],
      executeTool: async () => ({ success: true })
    });
    assert.equal(recoveredTurn.streamedSuccessfully, true);
    assert.equal(getLastGeminiProviderStatus()?.ok, true);
  });

  it('7. Fallback activation cascades to backup Gemini or Local OpenAI-compatible and respects autoFallbackEnabled=false', async () => {
    // 7a. Primary fails 429 -> backup local HTTP server succeeds
    const localServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Local HTTP fallback succeeded.' } }] }));
    });
    await new Promise<void>((r) => localServer.listen(0, '127.0.0.1', () => r()));
    const addr = localServer.address() as { port: number };
    const localUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const failingGemini: any = {
        models: {
          generateContent: async () => {
            throw new Error('429 RESOURCE_EXHAUSTED');
          }
        }
      };
      const turn = await executeSwappableReasoningTurn({
        prompt: 'Fallback check',
        engineId: 'gemini-4-hydrogen',
        customBaseDir: tmpBaseDir,
        geminiClient: failingGemini,
        localEndpointOverride: localUrl,
        localModelOverride: 'local-fallback-qwen'
      });
      assert.equal(turn.engineId, 'local-openai-compatible');
      assert.equal(turn.usedFallback, true);
      assert.equal(turn.responseText, 'Local HTTP fallback succeeded.');

      // 7b. When autoFallbackEnabled is false, resolveGeminiCandidateModels must NOT append fallback models
      const strictCandidates = resolveGeminiCandidateModels({
        activeEngineProfile: 'gemini-4-hydrogen',
        activeModelName: 'gemini-3.5-flash-lite',
        fallbackOrder: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
        autoFallbackEnabled: false
      });
      assert.deepEqual(strictCandidates, ['gemini-3.5-flash-lite']);
    } finally {
      await new Promise<void>((r) => localServer.close(() => r()));
    }
  });

  it('8. Correct provider registration surfaces discovered models in listReasoningEngines and larua_get_diagnostics', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyFakeRegistrationKeyForMockUnitTest12345';
    const mockAi: any = {
      models: {
        list: async () => ({
          page: [{ name: 'models/gemini-3.5-flash-lite' }, { name: 'models/gemini-4-hydrogen' }]
        })
      }
    };

    const disc = await discoverAvailableModels({
      customBaseDir: tmpBaseDir,
      geminiClient: mockAi,
      skipDefaultLoopbackScan: true
    });
    assert.ok(disc.candidates.some((c) => c.modelName === 'gemini-3.5-flash-lite'));

    const evalReport = evaluateModelCandidate('gemini:gemini-3.5-flash-lite', { customBaseDir: tmpBaseDir });
    assert.equal(evalReport.compatible, true);
    assert.equal(evalReport.credentialsSatisfied, true);

    recordGeminiProviderStatus(true, 'gemini-3.5-flash-lite');
    const engines = listReasoningEngines();
    assert.ok(engines.some((e) => e.id === 'gemini-4-hydrogen' && e.available));

    const diagTool = await dispatchCompanionChatTool('larua_get_diagnostics', {});
    assert.equal(diagTool.success, true);
    assert.ok(diagTool.data.llmRuntime, 'larua_get_diagnostics must expose live llmRuntime status');
    assert.equal(diagTool.data.llmRuntime.lastGeminiProviderStatus?.model, 'gemini-3.5-flash-lite');
  });

  it('9. Runtime accesses verified custom connected modelName across resolveGeminiCandidateModels and executeSwappableReasoningTurn', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyFakeConnectRuntimeKeyMockUnitTest12345';
    const calledModels: string[] = [];
    const mockAi: any = {
      models: {
        list: async () => ({ page: [{ name: 'models/gemini-3.5-flash-lite' }] }),
        generateContent: async (req: any) => {
          calledModels.push(req.model);
          return {
            text: req.contents.includes('VERIFIED') ? 'VERIFIED' : `Served by ${req.model}`,
            functionCalls: req.config?.tools ? [{ name: 'larua_ping_tool', args: { echo: 'ready' } }] : undefined
          };
        }
      }
    };

    await discoverAvailableModels({ customBaseDir: tmpBaseDir, geminiClient: mockAi, skipDefaultLoopbackScan: true });
    const conn = await connectSelectedModel({
      candidateIdOrEngineId: 'gemini:gemini-3.5-flash-lite',
      approved: true,
      customBaseDir: tmpBaseDir,
      geminiClient: mockAi
    });
    assert.equal(conn.connected, true);
    assert.equal(conn.activeModelName, 'gemini-3.5-flash-lite');

    // Runtime candidate resolution must put connected model FIRST
    const candidates = resolveGeminiCandidateModels({
      activeEngineProfile: conn.activeEngineId,
      activeModelName: conn.activeModelName,
      autoFallbackEnabled: true
    });
    assert.equal(candidates[0], 'gemini-3.5-flash-lite');

    const turn = await executeSwappableReasoningTurn({
      prompt: 'Confirm connected custom Gemini model is used at runtime',
      customBaseDir: tmpBaseDir,
      geminiClient: mockAi
    });
    assert.equal(turn.modelUsed, 'gemini-3.5-flash-lite');
    assert.ok(calledModels.includes('gemini-3.5-flash-lite'));
  });

  it('10. Memory, active goals, commitments, and reminders remain intact during provider failure', async () => {
    upsertSemanticKnowledgeNote(
      {
        key: 'continuity-goal-anchor',
        title: 'Project Continuity Anchor',
        summary: 'Zero data loss across external LLM outages.',
        provenance: 'unit-test'
      },
      tmpBaseDir
    );
    updateWorkingWindow({ activeGoal: 'Preserve continuity during Gemini outage' }, tmpBaseDir);
    createCommitment(
      {
        title: 'Follow up on continuity verification',
        details: 'Follow up on continuity verification across outage',
        source: 'user_turn',
        checkStrategy: 'memory_and_workspace',
        nextCheckAt: new Date(Date.now() + 3600_000).toISOString()
      },
      tmpBaseDir
    );

    const failingAi: any = {
      models: {
        generateContent: async () => {
          throw new Error('503 service unavailable');
        }
      }
    };

    const turn = await executeSwappableReasoningTurn({
      prompt: 'What is our continuity outage plan?',
      engineId: 'gemini-4-hydrogen',
      customBaseDir: tmpBaseDir,
      geminiClient: failingAi
    });

    assert.equal(turn.usedFallback, true);
    assert.equal(turn.failureCategory, 'temporary_outage');
    assert.ok(turn.responseText.includes('Zero data loss across external LLM outages'));

    const ww = getWorkingWindow(tmpBaseDir);
    assert.equal(ww.activeGoal, 'Preserve continuity during Gemini outage');
    const briefing = getAssistantBriefingSnapshot(tmpBaseDir);
    assert.ok(briefing.openCommitments.some((c) => c.title === 'Follow up on continuity verification'));

    // Deterministic catch-up & reminders still operate without an LLM
    const catchup = await synthesizeSovereignIntelligenceResponse('Where did we leave off?', {
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.ok(catchup.includes('Preserve continuity during Gemini outage'));
    assert.ok(catchup.includes('Follow up on continuity verification'));
  });

  it('11. Recovery after explicitly approved model switch preserves invariants and resumes generation', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyFakeSwitchRecoveryKeyMockUnitTest12345';
    const localServer = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'healthy-local-qwen' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Resumed seamlessly on healthy-local-qwen.' } }] }));
    });
    await new Promise<void>((r) => localServer.listen(0, '127.0.0.1', () => r()));
    const addr = localServer.address() as { port: number };
    const localUrl = `http://127.0.0.1:${addr.port}/v1`;

    try {
      // Simulate active Gemini suffering quota exhaustion
      recordGeminiQuotaError(new Error('429 RESOURCE_EXHAUSTED'));
      assert.equal(isGeminiQuotaExhausted(), true);

      // Discover and explicitly approve switch to healthy local model
      await discoverAvailableModels({ customBaseDir: tmpBaseDir, probeLocalEndpoints: [localUrl], skipDefaultLoopbackScan: true });
      const switched = await connectSelectedModel({
        candidateIdOrEngineId: `local:${localUrl}::healthy-local-qwen`,
        approved: true,
        customBaseDir: tmpBaseDir
      });
      assert.equal(switched.connected, true);
      assert.equal(switched.machineInvariantCheck?.preserved, true);

      const resumedTurn = await executeSwappableReasoningTurn({
        prompt: 'Continue working after model switch',
        customBaseDir: tmpBaseDir
      });
      assert.equal(resumedTurn.engineId, 'local-openai-compatible');
      assert.equal(resumedTurn.usedFallback, false);
      assert.ok(resumedTurn.responseText.includes('Resumed seamlessly on healthy-local-qwen'));
    } finally {
      await new Promise<void>((r) => localServer.close(() => r()));
    }
  });

  it('12. Context-aware fallback distinguishes failure causes instead of repeating a misleading static disconnected message', async () => {
    const quotaReply = await synthesizeSovereignIntelligenceResponse('Explain distributed consensus', {
      diagnosticContext: {
        requestedEngine: 'gemini-4-hydrogen',
        activeModelName: 'gemini-4-hydrogen',
        customBaseDir: tmpBaseDir,
        failures: [
          {
            category: 'quota_exhausted',
            httpStatus: 429,
            provider: 'Google Gemini',
            model: 'gemini-4-hydrogen',
            summary: 'HTTP 429 RESOURCE_EXHAUSTED: RPM quota limit reached',
            retryable: true,
            retryAfterSec: 40
          }
        ]
      }
    });
    assert.ok(quotaReply.includes('Provider quota exhausted'));
    assert.ok(quotaReply.includes('HTTP 429'));
    assert.equal(quotaReply.includes('without an active generative language model connected'), false);

    const authReply = await synthesizeSovereignIntelligenceResponse('Explain distributed consensus', {
      diagnosticContext: {
        requestedEngine: 'gemini-4-hydrogen',
        customBaseDir: tmpBaseDir,
        failures: [
          {
            category: 'auth_failure',
            httpStatus: 401,
            provider: 'Local LLM Endpoint',
            summary: 'HTTP 401 Unauthorized',
            retryable: false
          }
        ]
      }
    });
    assert.ok(authReply.includes('Provider authentication failure'));
    assert.equal(authReply.includes('quota exhausted'), false);

    const timeoutReply = await synthesizeSovereignIntelligenceResponse('Explain distributed consensus', {
      diagnosticContext: {
        requestedEngine: 'gemini-4-hydrogen',
        customBaseDir: tmpBaseDir,
        failures: [
          {
            category: 'timeout',
            provider: 'Google Gemini',
            model: 'gemini-4-hydrogen',
            summary: 'Timed out after 40000ms',
            retryable: true
          }
        ]
      }
    });
    assert.ok(timeoutReply.includes('Generation timeout'));

    const outageReply = await synthesizeSovereignIntelligenceResponse('Explain distributed consensus', {
      diagnosticContext: {
        requestedEngine: 'gemini-4-hydrogen',
        customBaseDir: tmpBaseDir,
        failures: [
          {
            category: 'temporary_outage',
            httpStatus: 503,
            provider: 'Google Gemini',
            model: 'gemini-4-hydrogen',
            summary: 'HTTP 503 high demand',
            retryable: true
          }
        ]
      }
    });
    assert.ok(outageReply.includes('Temporary provider outage'));

    const deterministicReply = await synthesizeSovereignIntelligenceResponse('Explain distributed consensus', {
      diagnosticContext: {
        requestedEngine: 'deterministic-manifest-engine',
        activeModelName: 'deterministic-manifest-v1',
        customBaseDir: tmpBaseDir,
        failures: []
      }
    });
    assert.ok(deterministicReply.includes('Local deterministic operation'));
    assert.ok(deterministicReply.includes('deterministic-manifest-engine'));

    // Also confirm reminder creation works deterministically during outage
    const rem = createReminder({
      title: 'Test continuity outage reminder',
      dueAt: new Date(Date.now() + 600_000).toISOString(),
      timezone: 'UTC'
    });
    assert.ok(listReminders().some((r) => r.id === rem.reminder.id));
    deleteReminder(rem.reminder.id);
  });

  it('13. Cascades past HTTP 503 high-demand on gemini-4-hydrogen and gemini-3.5-flash-lite to live gemini-3.5-flash', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyFakeHighDemandCascadeTestKey123456';

    const candidates = resolveGeminiCandidateModels({
      activeEngineProfile: 'gemini-4-hydrogen',
      activeModelName: 'gemini-4-hydrogen',
      fallbackOrder: ['gemini-3.5-flash-lite', 'local-openai-compatible', 'deterministic-manifest-engine'],
      autoFallbackEnabled: true,
      discoveredModels: ['gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-2.5-flash']
    });
    assert.equal(candidates[0], 'gemini-4-hydrogen');
    assert.equal(candidates[1], 'gemini-3.5-flash-lite');
    assert.ok(candidates.includes('gemini-3.5-flash'));
    assert.ok(candidates.includes('gemini-3.5-flash-lite'));
    assert.ok(candidates.includes('gemini-3.6-flash'));
    assert.equal(candidates.includes('gemini-2.5-flash'), false);

    const streamingAttempts: string[] = [];
    const mockStreamingAi: any = {
      models: {
        generateContentStream: async (req: any) => {
          streamingAttempts.push(req.model);
          if (req.model === 'gemini-4-hydrogen' || req.model === 'gemini-3.5-flash-lite') {
            const err: any = new Error('{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}');
            err.status = 503;
            throw err;
          }
          return makeStream([{ text: 'Streaming recovered via gemini-3.5-flash.' }]);
        }
      }
    };

    const streamResult = await executeGeminiStreamingTurn({
      ai: mockStreamingAi,
      candidateModels: candidates,
      baseContents: [{ role: 'user', parts: [{ text: 'Whats up' }] }],
      systemInstruction: 'Test',
      temperature: 0.7,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [],
      executeTool: async () => ({ success: true })
    });

    assert.equal(streamResult.streamedSuccessfully, true);
    assert.equal(streamResult.successfulEngine, 'gemini-3.5-flash');
    assert.deepEqual(streamingAttempts, ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.5-flash']);

    resetGeminiQuotaGuard();
    const swappableAttempts: string[] = [];
    const mockSwappableAi: any = {
      models: {
        generateContent: async (req: any) => {
          swappableAttempts.push(req.model);
          if (req.model === 'gemini-4-hydrogen' || req.model === 'gemini-3.5-flash-lite') {
            const err: any = new Error('HTTP 503 UNAVAILABLE: high demand');
            err.status = 503;
            throw err;
          }
          return { text: 'Swappable turn recovered on gemini-3.5-flash.' };
        }
      }
    };

    const swappableTurn = await executeSwappableReasoningTurn({
      prompt: 'Explain current health status',
      engineId: 'gemini-4-hydrogen',
      customBaseDir: tmpBaseDir,
      geminiClient: mockSwappableAi
    });

    assert.equal(swappableTurn.usedFallback, true);
    assert.equal(swappableTurn.modelUsed, 'gemini-3.5-flash');
    assert.ok(swappableTurn.responseText.includes('Swappable turn recovered on gemini-3.5-flash.'));
    assert.deepEqual(swappableAttempts, ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.5-flash']);
  });
});

