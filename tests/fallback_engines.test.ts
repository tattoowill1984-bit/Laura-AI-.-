import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  routePromptStrategy,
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
  callOpenAiCompatibleEngine,
  listReasoningEngines
} from '../swappable_engine.js';
import { sanitizeMemoryContent } from '../larua_memory_engine.js';
import { scrubSensitiveData } from '../autonomous_web_engine.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import { runFoundationalInference } from '../foundational_llm.js';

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

  it('1. Sovereign Spine routes all domains to active gemini-4-hydrogen and rejects retired models', () => {
    assert.equal(PRIMARY_CLOUD_MODEL, 'gemini-4-hydrogen');
    assert.equal(FALLBACK_CLOUD_MODEL, 'gemini-3.5-flash-lite');

    for (const [prompt, hasAtt] of [
      ['Inspect this image attachment', true],
      ['Search for the latest benchmarks today', false],
      ['Check system health and memory diagnostics', false],
      ['Analyze a complex distributed systems trade-off', false]
    ] as const) {
      const strat = routePromptStrategy(prompt, hasAtt);
      assert.equal(strat.primaryModel, 'gemini-4-hydrogen');
    }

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

  it('4. Swappable Engine cascades Tier 1 & Tier 2 failure -> Tier 3 local OpenAI-compatible HTTP endpoint', async () => {
    let receivedMessages: any[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        receivedMessages = parsed.messages || [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Synthesized from Tier 3 local OpenAI-compatible model.' } }]
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const localUrl = `http://127.0.0.1:${addr.port}/v1`;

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
        localEndpointOverride: localUrl,
        localModelOverride: 'local-test-cpu',
        history: [{ role: 'user', content: 'We are testing seamless multi-tier Continuity.' }]
      });

      assert.equal(res.engineId, 'local-openai-compatible');
      assert.equal(res.usedFallback, true);
      assert.ok(res.fallbackChain?.includes('local-openai-compatible'));
      assert.equal(res.responseText, 'Synthesized from Tier 3 local OpenAI-compatible model.');
      assert.ok(receivedMessages.some((m) => m.role === 'system'));
      assert.ok(receivedMessages.some((m) => String(m.content).includes('Continuity')));

      // Direct helper check too
      const directOpenAi = await callOpenAiCompatibleEngine('Ping', 'System', {
        localEndpointOverride: localUrl,
        localModelOverride: 'local-test-cpu'
      });
      assert.equal(directOpenAi?.modelUsed, 'local-test-cpu');
    } finally {
      server.close();
    }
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

    const foundational = await runFoundationalInference('Verify logical consistency', {
      mode: 'reasoning',
      maxTokens: 8
    });
    assert.ok(foundational.generatedText.length > 0);
    assert.ok(foundational.forwardSteps.length > 0);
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

  it('9. Local API key (LOCAL_LLM_API_KEY) authenticates server-side Bearer header and stays strictly secret/redacted', async () => {
    const prevBase = process.env.LOCAL_LLM_BASE_URL;
    const prevLocalKey = process.env.LOCAL_LLM_API_KEY;
    const secretLocalKey = 'local_sk_test_secret_9f8e7d6c5b4a';

    let seenAuthHeader = '';
    const server = http.createServer((req, res) => {
      seenAuthHeader = String(req.headers.authorization || '');
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Authenticated local inference succeeded.' } }]
          })
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      process.env.LOCAL_LLM_BASE_URL = `http://testuser:superpass@127.0.0.1:${addr.port}/v1`;
      process.env.LOCAL_LLM_API_KEY = secretLocalKey;

      const engines = listReasoningEngines();
      const localDescriptor = engines.find((e) => e.id === 'local-openai-compatible');
      assert.ok(localDescriptor);
      assert.equal(localDescriptor.available, true);
      assert.ok(!JSON.stringify(localDescriptor).includes(secretLocalKey));
      assert.ok(!JSON.stringify(localDescriptor).includes('superpass'));

      const cleanUrl = `http://127.0.0.1:${addr.port}/v1`;
      const result = await callOpenAiCompatibleEngine('Hello local model', 'System prompt', {
        localEndpointOverride: cleanUrl,
        localModelOverride: 'local-secure-model'
      });
      assert.equal(result?.text, 'Authenticated local inference succeeded.');
      assert.equal(seenAuthHeader, `Bearer ${secretLocalKey}`);

      // Verify secret scrubbing in memory and web engines for both pattern and runtime local keys
      const leakedSample = `Bearer ${secretLocalKey} larua_admin_0123456789abcdef0123456789abcdef LOCAL_LLM_API_KEY=${secretLocalKey}`;
      const scrubbedMem = sanitizeMemoryContent(leakedSample);
      const scrubbedWeb = scrubSensitiveData(leakedSample).scrubbedText;
      assert.ok(!scrubbedMem.includes(secretLocalKey));
      assert.ok(!scrubbedMem.includes('larua_admin_0123456789abcdef'));
      assert.ok(!scrubbedWeb.includes(secretLocalKey));
      assert.ok(!scrubbedWeb.includes('larua_admin_0123456789abcdef'));
    } finally {
      server.close();
      if (prevBase === undefined) delete process.env.LOCAL_LLM_BASE_URL;
      else process.env.LOCAL_LLM_BASE_URL = prevBase;
      if (prevLocalKey === undefined) delete process.env.LOCAL_LLM_API_KEY;
      else process.env.LOCAL_LLM_API_KEY = prevLocalKey;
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

  it('11. Credential-like LOCAL_LLM_MODEL is masked in listReasoningEngines and never sent upstream', async () => {
    const prevModel = process.env.LOCAL_LLM_MODEL;
    const prevBase = process.env.LOCAL_LLM_BASE_URL;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const fakeToken = 'AQ.FakeTestTokenValueShouldNeverLeakInEngines123456';

    let sentModel = '';
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        sentModel = JSON.parse(body || '{}').model || '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      process.env.LOCAL_LLM_MODEL = fakeToken;
      process.env.LOCAL_LLM_BASE_URL = `http://127.0.0.1:${addr.port}/v1`;
      process.env.OPENAI_API_KEY = '';

      const engines = listReasoningEngines();
      const serialized = JSON.stringify(engines);
      assert.ok(!serialized.includes(fakeToken), 'listReasoningEngines must mask credential-like model names');
      const localEngine = engines.find((e) => e.id === 'local-openai-compatible');
      assert.equal(localEngine?.modelName, 'llama3.2');

      const res = await callOpenAiCompatibleEngine('Ping', 'Sys');
      assert.equal(res?.modelUsed, 'llama3.2');
      assert.equal(sentModel, 'llama3.2');
    } finally {
      server.close();
      if (prevModel === undefined) delete process.env.LOCAL_LLM_MODEL;
      else process.env.LOCAL_LLM_MODEL = prevModel;
      if (prevBase === undefined) delete process.env.LOCAL_LLM_BASE_URL;
      else process.env.LOCAL_LLM_BASE_URL = prevBase;
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
    }
  });
});
