import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ThinkingLevel } from '@google/genai';
import {
  routePromptStrategy,
  classifyTaskComplexity,
  getNASFitnessScores,
  getNASTopModel,
  updateNASModelScore,
  PRIMARY_CLOUD_MODEL,
  FALLBACK_CLOUD_MODEL
} from '../sovereign_spine.js';
import {
  isQuotaError,
  isGeminiQuotaExhausted,
  recordGeminiQuotaError,
  resetGeminiQuotaGuard
} from '../gemini_quota_guard.js';
import {
  executeSwappableReasoningTurn,
  executeGeminiStreamingTurn,
  resolveGeminiCandidateModels,
  listReasoningEngines
} from '../swappable_engine.js';
import {
  loadLlmConnectionState,
  saveLlmConnectionState,
  sanitizeCredentialText
} from '../llm_connection_manager.js';
import { sanitizeMemoryContent } from '../larua_memory_engine.js';
import { scrubSensitiveData } from '../autonomous_web_engine.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';

describe('Restored 4-Tier Engine & Fallback Cascade Suite', () => {
  let tempDir: string;

  beforeEach(() => {
    resetGeminiQuotaGuard();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-fallback-test-'));
  });

  afterEach(() => {
    resetGeminiQuotaGuard();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Sovereign Spine routes standard tasks to gemini-3.5-flash-lite and escalates complex reasoning to gemini-4-hydrogen', () => {
    assert.equal(PRIMARY_CLOUD_MODEL, 'gemini-3.5-flash-lite');
    assert.equal(FALLBACK_CLOUD_MODEL, 'gemini-4-hydrogen');

    for (const [prompt, hasAtt] of [
      ['Inspect this image attachment', true],
      ['Search for the latest benchmarks today', false],
      ['Check system health and memory diagnostics', false],
      ['Send me a quick reminder for 5pm', false]
    ] as const) {
      const strat = routePromptStrategy(prompt, hasAtt);
      assert.equal(strat.primaryModel, 'gemini-3.5-flash-lite');
    }

    const complexStrat = routePromptStrategy('Analyze a complex distributed systems trade-off', false);
    assert.equal(complexStrat.primaryModel, 'gemini-4-hydrogen');

    updateNASModelScore('gemini-3.8-flash', 120, true);
    const scores = getNASFitnessScores();
    assert.equal(scores['gemini-3.8-flash'], undefined);
    assert.equal(scores['gemini-flash-latest'], undefined);

    const top = getNASTopModel();
    assert.ok(top === 'gemini-4-hydrogen' || top === 'gemini-3.5-flash-lite');
  });

  it('2. Gemini Quota Guard distinguishes non-mutating detection from cooldown activation', () => {
    assert.equal(isGeminiQuotaExhausted(), false);
    assert.equal(isQuotaError(new Error('429 RESOURCE_EXHAUSTED quota exceeded')), true);
    assert.equal(isQuotaError(new Error('network ECONNRESET')), false);

    // Detection alone must NOT trigger global cooldown (allows Tier 2 flash-lite attempt)
    assert.equal(isGeminiQuotaExhausted(), false);

    const tripped = recordGeminiQuotaError(new Error('429 RESOURCE_EXHAUSTED retryDelay: 120s'));
    assert.equal(tripped, true);
    assert.equal(isGeminiQuotaExhausted(), true);

    resetGeminiQuotaGuard();
    assert.equal(isGeminiQuotaExhausted(), false);
  });

  it('3. Swappable Engine cascades Tier 1 (gemini-4-hydrogen) -> Tier 2 (gemini-3.5-flash-lite) with history preserved', async () => {
    const calledModels: string[] = [];
    let sawHistory = false;

    const mockClient: any = {
      models: {
        generateContent: async (req: any) => {
          calledModels.push(req.model);
          if (Array.isArray(req.contents) && req.contents.some((c: any) => c.role === 'model')) {
            sawHistory = true;
          }
          if (req.model === 'gemini-4-hydrogen') {
            throw new Error('429 RESOURCE_EXHAUSTED: primary quota busy');
          }
          return { text: 'Verified fallback answer from Flash-Lite.' };
        }
      }
    };

    const res = await executeSwappableReasoningTurn({
      prompt: 'Confirm active model cascade.',
      engineId: 'gemini-4-hydrogen',
      customBaseDir: tempDir,
      geminiClient: mockClient,
      history: [
        { role: 'user', content: 'Remember my project code name is Atlas.' },
        { role: 'model', content: 'Noted: Atlas.' }
      ]
    });

    assert.deepEqual(calledModels, ['gemini-4-hydrogen', 'gemini-3.5-flash-lite']);
    assert.equal(sawHistory, true);
    assert.equal(res.modelUsed, 'gemini-3.5-flash-lite');
    assert.equal(res.usedFallback, true);
    assert.deepEqual(res.fallbackChain, ['gemini-4-hydrogen', 'gemini-3.5-flash-lite']);
    assert.equal(res.responseText, 'Verified fallback answer from Flash-Lite.');
  });

  it('4. Swappable Engine cascades Tier 1 & Tier 2 failure cleanly through fallbackChain to Deterministic Manifest Core', async () => {
    const failingGemini: any = {
      models: {
        generateContent: async () => {
          throw new Error('429 RESOURCE_EXHAUSTED');
        }
      }
    };

    const res = await executeSwappableReasoningTurn({
      prompt: 'What is our continuity goal?',
      engineId: 'gemini-4-hydrogen',
      customBaseDir: tempDir,
      geminiClient: failingGemini,
      history: [{ role: 'user', content: 'We are testing seamless multi-tier Continuity.' }]
    });

    assert.equal(res.usedFallback, true);
    assert.ok(res.fallbackChain?.includes('gemini-3.5-flash-lite'));
    assert.ok(res.fallbackChain?.includes('deterministic-manifest-engine'));
    assert.equal(res.failureCategory, 'quota_exhausted');
    assert.ok(res.responseText.length > 0);
  });

  it('5. Swappable Engine cascades cleanly to Tier 4 Deterministic Manifest Core when all external engines fail', async () => {
    const failingGemini: any = {
      models: {
        generateContent: async () => {
          throw new Error('503 service unavailable');
        }
      }
    };

    const res = await executeSwappableReasoningTurn({
      prompt: 'Summarize our identity manifest.',
      engineId: 'gemini-4-hydrogen',
      customBaseDir: tempDir,
      geminiClient: failingGemini
    });

    assert.equal(res.usedFallback, true);
    assert.ok(res.fallbackChain?.includes('deterministic-manifest-engine'));
    assert.ok(res.responseText.length > 0);
  });

  it('6. Built-in Sovereign Synthesizer never leaks API-key nags while staying honest and history-aware', async () => {
    const prompts = [
      'hi',
      'how are you?',
      'what can you do?',
      'who are you?',
      'Compare strict zero-compromise arbitration versus blind model averaging',
      'Explain quantum decoherence thresholds in 2035 unverified papers'
    ];

    for (const p of prompts) {
      const out = await synthesizeSovereignIntelligenceResponse(p, {
        diagnosticContext: { customBaseDir: tempDir }
      });
      const lower = out.toLowerCase();
      assert.ok(!lower.includes('without any api keys'), `Leaked API key phrase on "${p}"`);
      assert.ok(!lower.includes('external ai model key'), `Leaked API key phrase on "${p}"`);
      assert.ok(!lower.includes('connect a gemini key'), `Leaked API key phrase on "${p}"`);
      assert.ok(!lower.includes('external llm api key'), `Leaked API key phrase on "${p}"`);
      assert.ok(!lower.includes('external multimodal api key'), `Leaked API key phrase on "${p}"`);
    }

    const recap = await synthesizeSovereignIntelligenceResponse('What did I just ask?', {
      history: [
        { role: 'user', content: 'Let us verify our fallback engine plan.' },
        { role: 'model', content: 'Ready to verify.' }
      ],
      diagnosticContext: { customBaseDir: tempDir }
    });
    assert.ok(recap.includes('fallback engine plan'));

    const binaryNotice = await synthesizeSovereignIntelligenceResponse('Inspect this file', {
      attachments: [{ name: 'diagram.png', mimeType: 'image/png', data: 'AQID', size: 2048 }],
      diagnosticContext: { customBaseDir: tempDir }
    });
    assert.ok(!binaryNotice.toLowerCase().includes('api key'));
    assert.ok(binaryNotice.includes('diagram.png'));
    assert.ok(binaryNotice.includes('Visual Limitation'));
  });

  it('7. Built-in Synthesizer answers identity, teaching, check-ins, updates, and memory recall naturally without internal directive leaks', async () => {
    for (const namePrompt of ["What's your name?", 'Do you have a name?', 'Who are you?']) {
      const reply = await synthesizeSovereignIntelligenceResponse(namePrompt, {
        diagnosticContext: { customBaseDir: tempDir }
      });
      assert.ok(reply.includes('Larua'), `Expected Larua in response to "${namePrompt}"`);
      assert.ok(!reply.includes("don't have verified local notes"), `Should not give dead-end reply to "${namePrompt}"`);
    }

    const helpReply = await synthesizeSovereignIntelligenceResponse('What can you help me with? Or teach me?', {
      diagnosticContext: { customBaseDir: tempDir }
    });
    const lowerHelp = helpReply.toLowerCase();
    assert.ok(lowerHelp.includes('explain') || lowerHelp.includes('teach'));
    assert.ok(!lowerHelp.includes('sole decision-maker'));
    assert.ok(!lowerHelp.includes('executive_sovereignty_mandate'));
    assert.ok(!lowerHelp.includes('resilience_policy'));

    const betterReply = await synthesizeSovereignIntelligenceResponse('Better?', {
      history: [
        { role: 'user', content: 'Let us test the response speed now.' },
        { role: 'model', content: 'Ready.' }
      ],
      diagnosticContext: { customBaseDir: tempDir }
    });
    assert.ok(betterReply.length > 10);
    assert.ok(betterReply.includes('test the response speed'));

    const updateReply = await synthesizeSovereignIntelligenceResponse('I tried reinstalling the fallback engine', {
      diagnosticContext: { customBaseDir: tempDir }
    });
    assert.ok(!updateReply.toLowerCase().includes('resilience_policy'));
    assert.ok(!updateReply.toLowerCase().includes('executive_sovereignty_mandate'));
    assert.ok(updateReply.toLowerCase().includes('thanks for the update'));

    const memoryReply = await synthesizeSovereignIntelligenceResponse('What do you remember about me?', {
      diagnosticContext: { customBaseDir: tempDir }
    });
    assert.ok(
      memoryReply.includes('saved') ||
        memoryReply.includes('Century') ||
        memoryReply.includes('Remember that'),
      `Expected memory recall response, got: ${memoryReply}`
    );
  });

  it('8. Audit regressions: identity-verification honesty, no bogus question-capture, and no memory-hijack on open questions', async () => {
    const howKnowsMe = await synthesizeSovereignIntelligenceResponse("Ut how do you actually know it's me?", {
      diagnosticContext: { customBaseDir: tempDir }
    });
    const lowerKnows = howKnowsMe.toLowerCase();
    assert.ok(lowerKnows.includes('local memory') || lowerKnows.includes('password') || lowerKnows.includes('biometrics'));
    assert.ok(!lowerKnows.includes('sole decision-maker'));
    assert.ok(!lowerKnows.includes('google search grounding'));

    const openPhysicsPrompt =
      "Okay, what's your best guess at creating and maintaining an actual real working wormhole? Math version only!";
    const openReply = await synthesizeSovereignIntelligenceResponse(openPhysicsPrompt, {
      diagnosticContext: { customBaseDir: tempDir }
    });
    const lowerOpen = openReply.toLowerCase();
    assert.ok(!lowerOpen.includes('here is what i have on record'));
    assert.ok(!lowerOpen.includes('updated statement v2'));
    assert.ok(lowerOpen.includes('local memory and tool core') || lowerOpen.includes('generative language model'));
  });

  it('9. Server API keys stay strictly secret/redacted across engine descriptors, memory, and web scrubbing', async () => {
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const secretGeminiKey = 'AIzaSyFakeTestGeminiKeyValue1234567890abcd';
    const secretSk = 'sk-proj-test_secret_9f8e7d6c5b4a';

    try {
      process.env.GEMINI_API_KEY = secretGeminiKey;

      const engines = listReasoningEngines();
      const primaryDescriptor = engines.find((e) => e.id === 'gemini-4-hydrogen');
      assert.ok(primaryDescriptor);
      assert.equal(primaryDescriptor.available, true);
      assert.ok(!JSON.stringify(engines).includes(secretGeminiKey));

      const leakedSample = `Bearer ${secretSk} larua_admin_0123456789abcdef0123456789abcdef GEMINI_API_KEY=${secretGeminiKey}`;
      const scrubbedMem = sanitizeMemoryContent(leakedSample);
      const scrubbedWeb = scrubSensitiveData(leakedSample).scrubbedText;
      const scrubbedCred = sanitizeCredentialText(leakedSample);
      assert.ok(!scrubbedMem.includes(secretSk));
      assert.ok(!scrubbedMem.includes('larua_admin_0123456789abcdef'));
      assert.ok(!scrubbedWeb.includes(secretSk));
      assert.ok(!scrubbedWeb.includes('larua_admin_0123456789abcdef'));
      assert.ok(!scrubbedCred.includes(secretGeminiKey));
    } finally {
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  });

  it('10. Attachment handling synthesizes text and binary uploads cleanly even with empty prompt', async () => {
    const textContent = Buffer.from('alpha=1\nbeta=2\n', 'utf8').toString('base64');
    const textReply = await synthesizeSovereignIntelligenceResponse('', {
      attachments: [{ name: 'config.txt', mimeType: 'text/plain', data: textContent, size: 15 }],
      diagnosticContext: { customBaseDir: tempDir }
    });
    assert.ok(textReply.includes('config.txt'));
    assert.ok(textReply.includes('alpha=1'));

    const binaryReply = await synthesizeSovereignIntelligenceResponse('', {
      attachments: [{ name: 'scan.pdf', mimeType: 'application/pdf', data: 'JVBERi0xLjQ=', size: 4096 }],
      diagnosticContext: { customBaseDir: tempDir }
    });
    assert.ok(binaryReply.includes('scan.pdf'));
  });

  it('11. Credential-like model names are masked in LLM connection state and sanitized from engine descriptors', () => {
    const fakeToken = 'AQ.FakeTestTokenValueShouldNeverLeakInEngines123456';
    const state = loadLlmConnectionState(tempDir);
    state.activeEngineId = 'gemini-4-hydrogen';
    state.activeModelName = fakeToken;
    const saved = saveLlmConnectionState(state, tempDir);
    assert.equal(saved.activeModelName, 'gemini-4-hydrogen');
    assert.equal(JSON.stringify(loadLlmConnectionState(tempDir)).includes(fakeToken), false);

    const engines = listReasoningEngines();
    assert.equal(JSON.stringify(engines).includes(fakeToken), false);
  });

  it('12. Automatically routes standard tasks to Gemini 3.5 and escalates to Hydrogen on complex reasoning or unreliable 3.5 execution', async () => {
    // 1. Standard conversational prompt uses Gemini 3.5 first with Hydrogen right behind as fallback
    const stdComplexity = classifyTaskComplexity({ prompt: 'Remind me to buy milk at 5pm' });
    assert.equal(stdComplexity.tier, 'standard');
    assert.equal(stdComplexity.recommendedEngine, 'gemini-3.5-flash-lite');

    const stdCandidates = resolveGeminiCandidateModels({
      activeEngineProfile: 'gemini-3.5-flash-lite',
      activeModelName: 'gemini-3.5-flash-lite',
      fallbackOrder: ['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'deterministic-manifest-engine'],
      autoFallbackEnabled: true,
      prompt: 'Remind me to buy milk at 5pm'
    });
    assert.equal(stdCandidates[0], 'gemini-3.5-flash-lite');
    assert.equal(stdCandidates[1], 'gemini-4-hydrogen');

    // 2. Complex architectural / code / debugging prompt escalates directly to Hydrogen
    const complexComplexity = classifyTaskComplexity({
      prompt: 'Architect a distributed consensus deadlock recovery protocol and refactor our concurrency lock manager'
    });
    assert.equal(complexComplexity.tier, 'complex');
    assert.equal(complexComplexity.recommendedEngine, 'gemini-4-hydrogen');

    const complexCandidates = resolveGeminiCandidateModels({
      activeEngineProfile: 'gemini-3.5-flash-lite',
      activeModelName: 'gemini-3.5-flash-lite',
      fallbackOrder: ['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'deterministic-manifest-engine'],
      autoFallbackEnabled: true,
      prompt: 'Architect a distributed consensus deadlock recovery protocol and refactor our concurrency lock manager'
    });
    assert.equal(complexCandidates[0], 'gemini-4-hydrogen');
    assert.equal(complexCandidates[1], 'gemini-3.5-flash-lite');

    // 3. When Gemini 3.5 fails on an action-tool call, do NOT strip tools; escalate with full tools to Hydrogen
    const called: Array<{ model: string; hasTools: boolean }> = [];
    const mockAi: any = {
      models: {
        generateContentStream: async (req: any) => {
          const hasTools = Array.isArray(req.config?.tools) && req.config.tools.length > 0;
          called.push({ model: req.model, hasTools });
          if (req.model === 'gemini-3.5-flash-lite') {
            throw new Error('Malformed function call from lightweight model');
          }
          return (async function* () {
            yield { text: 'Executed reliably with Hydrogen and tools intact.' };
          })();
        }
      }
    };

    const res = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: stdCandidates,
      baseContents: [{ role: 'user', parts: [{ text: 'Send me a Telegram update' }] }],
      systemInstruction: 'Test',
      temperature: 0.7,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [{ functionDeclarations: [{ name: 'larua_telegram_send', description: 'Send Telegram message' }] }],
      executeTool: async () => ({ success: true })
    });

    assert.equal(res.streamedSuccessfully, true);
    assert.equal(res.successfulEngine, 'gemini-4-hydrogen');
    assert.deepEqual(called, [
      { model: 'gemini-3.5-flash-lite', hasTools: true },
      { model: 'gemini-4-hydrogen', hasTools: true }
    ]);
  });
});
