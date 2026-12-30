import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ThinkingLevel } from '@google/genai';
import {
  classifyTaskComplexity,
  routePromptStrategy,
  FAST_INTELLIGENCE_CLOUD_MODEL,
  FALLBACK_CLOUD_MODEL,
  PRIMARY_CLOUD_MODEL
} from '../sovereign_spine.js';
import {
  isGemini4Family,
  normalizeGeminiThinkingLevel,
  resolveGeminiCandidateModels,
  executeGeminiStreamingTurn,
  executeSwappableReasoningTurn,
  listReasoningEngines
} from '../swappable_engine.js';
import {
  discoverAvailableModels,
  verifyModelCandidate
} from '../llm_connection_manager.js';
import {
  recognizeConversationalIntent,
  runConversationalWorkflow
} from '../server/agentic/conversationalOrchestrator.js';
import { resetGeminiQuotaGuard } from '../gemini_quota_guard.js';

describe('Cutting-Edge Coding & Fast Agentic Intelligence Integration', () => {
  let tmpDir: string;

  beforeEach(() => {
    resetGeminiQuotaGuard();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-coding-intel-'));
  });

  afterEach(() => {
    resetGeminiQuotaGuard();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Routes everyday coding & agentic workflows to Gemini Helium and deep architecture to Gemini 4 Hydrogen', () => {
    assert.equal(FAST_INTELLIGENCE_CLOUD_MODEL, 'gemini-helium');
    assert.equal(FALLBACK_CLOUD_MODEL, 'gemini-4-hydrogen');
    assert.equal(PRIMARY_CLOUD_MODEL, 'gemini-3.5-flash-lite');

    const everyday = classifyTaskComplexity({
      prompt: 'Write a TypeScript debounce function with generic argument preservation'
    });
    assert.equal(everyday.workflowProfile, 'everyday_coding');
    assert.equal(everyday.recommendedEngine, 'gemini-helium');
    assert.equal(everyday.recommendedThinkingLevel, 'LOW');

    const everydayCandidates = resolveGeminiCandidateModels({
      activeEngineProfile: 'gemini-3.5-flash-lite',
      activeModelName: 'gemini-3.5-flash-lite',
      prompt: 'Write a TypeScript debounce function with generic argument preservation'
    });
    assert.equal(everydayCandidates[0], 'gemini-helium');

    const strategy = routePromptStrategy('Write a Python script to parse JSON logs');
    assert.equal(strategy.primaryModel, 'gemini-helium');
    assert.equal(strategy.name, 'Fast Everyday Coding');

    const deep = classifyTaskComplexity({
      prompt: 'Architect a distributed consensus deadlock recovery protocol with race condition proofs'
    });
    assert.equal(deep.workflowProfile, 'deep_engineering');
    assert.equal(deep.recommendedEngine, 'gemini-4-hydrogen');
    assert.equal(deep.recommendedThinkingLevel, 'HIGH');
  });

  it('2. Protects Gemini 4 & Helium parameter contracts (no deprecated temperature, MINIMAL clamped to LOW on gemini-4-*)', async () => {
    assert.equal(isGemini4Family('gemini-helium'), true);
    assert.equal(isGemini4Family('gemini-4-hydrogen'), true);
    assert.equal(isGemini4Family('gemini-3.5-flash-lite'), false);

    assert.equal(
      normalizeGeminiThinkingLevel('gemini-4-hydrogen', ThinkingLevel.MINIMAL),
      ThinkingLevel.LOW
    );
    assert.equal(
      normalizeGeminiThinkingLevel('gemini-helium', ThinkingLevel.MINIMAL),
      ThinkingLevel.MINIMAL
    );

    const capturedConfigs: Array<{ model: string; config: any }> = [];
    const mockAi: any = {
      models: {
        generateContentStream: async (req: any) => {
          capturedConfigs.push({ model: req.model, config: req.config });
          return (async function* () {
            yield { text: 'const debounce = <T extends (...a: any[]) => void>(fn: T) => fn;' };
          })();
        }
      }
    };

    const res = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: ['gemini-helium'],
      baseContents: [{ role: 'user', parts: [{ text: 'Write a quick debounce helper' }] }],
      systemInstruction: 'Fast coding assistant',
      temperature: 0.7,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [],
      executeTool: async () => ({ success: true })
    });

    assert.equal(res.streamedSuccessfully, true);
    assert.equal(res.successfulEngine, 'gemini-helium');
    assert.equal(capturedConfigs.length, 1);
    assert.equal('temperature' in capturedConfigs[0].config, false);
    assert.deepEqual(capturedConfigs[0].config.thinkingConfig, { thinkingLevel: ThinkingLevel.LOW });
  });

  it('3. Prefers modern Interactions API streaming & falls back seamlessly to generateContent when needed', async () => {
    const interactionCalls: any[] = [];
    const mockInteractionsAi: any = {
      interactions: {
        create: async (params: any) => {
          interactionCalls.push(params);
          if (params.stream) {
            return (async function* () {
              yield {
                event_type: 'step.delta',
                index: 0,
                delta: { type: 'text', text: 'Fast Interactions ' }
              };
              yield {
                event_type: 'step.delta',
                index: 1,
                delta: { type: 'text', text: 'response ready.' }
              };
            })();
          }
          return {
            output_text: 'Non-streaming Interactions answer from Gemini Helium.'
          };
        }
      },
      models: {
        generateContentStream: async () => {
          throw new Error('Should not hit legacy generateContentStream when Interactions succeeds');
        },
        generateContent: async () => {
          throw new Error('Should not hit legacy generateContent when Interactions succeeds');
        }
      }
    };

    const streamedChunks: string[] = [];
    const streamRes = await executeGeminiStreamingTurn({
      ai: mockInteractionsAi,
      candidateModels: ['gemini-helium'],
      baseContents: [{ role: 'user', parts: [{ text: 'Write a TypeScript type guard' }] }],
      systemInstruction: 'Be concise',
      temperature: 0.25,
      thinkingLevel: ThinkingLevel.LOW,
      isSearchInquiry: false,
      tools: [],
      onText: (t) => {
        streamedChunks.push(t);
      },
      executeTool: async () => ({ success: true })
    });

    assert.equal(streamRes.streamedSuccessfully, true);
    assert.equal(streamRes.accumulatedResponseText, 'Fast Interactions response ready.');
    assert.deepEqual(streamedChunks, ['Fast Interactions ', 'response ready.']);
    assert.equal(interactionCalls[0].model, 'gemini-helium');
    assert.equal(interactionCalls[0].store, false);
    assert.equal(interactionCalls[0].generation_config?.thinking_level, 'low');

    // Verify graceful fallback if interactions.create throws transient non-quota error
    const fallbackMockAi: any = {
      interactions: {
        create: async () => {
          throw new Error('Interactions endpoint temporarily unavailable');
        }
      },
      models: {
        generateContent: async (req: any) => ({
          text: `Recovered via ${req.model}`
        })
      }
    };

    const turnRes = await executeSwappableReasoningTurn({
      prompt: 'Write a Python list comprehension example',
      engineId: 'gemini-helium',
      customBaseDir: tmpDir,
      geminiClient: fallbackMockAi
    });
    assert.equal(turnRes.modelUsed, 'gemini-helium');
    assert.equal(turnRes.responseText, 'Recovered via gemini-helium');
  });

  it('4. Discovers and verifies gemini-helium and fast-routes conversational everyday coding without delegation bloat', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyFakeHeliumIntegrationTestKey12345';
    const mockAi: any = {
      models: {
        list: async () => ({
          page: [
            { name: 'models/gemini-3.5-flash-lite' },
            { name: 'models/gemini-helium' },
            { name: 'models/gemini-4-hydrogen' }
          ]
        }),
        generateContent: async (req: any) => ({
          text: req.contents.includes('VERIFIED') ? 'VERIFIED' : 'OK'
        })
      }
    };

    const engines = listReasoningEngines();
    assert.ok(engines.some((e) => e.id === 'gemini-helium'));

    const disc = await discoverAvailableModels({ customBaseDir: tmpDir, geminiClient: mockAi });
    assert.ok(disc.candidates.some((c) => c.modelName === 'gemini-helium'));

    const verified = await verifyModelCandidate('gemini:gemini-helium', {
      customBaseDir: tmpDir,
      geminiClient: mockAi
    });
    assert.equal(verified.verified, true);
    assert.equal(verified.modelName, 'gemini-helium');

    const intent = recognizeConversationalIntent({
      prompt: 'Write a TypeScript helper function to retry a fetch request with exponential backoff'
    });
    assert.equal(intent.kind, 'everyday_coding');
    assert.equal(intent.shouldDelegate, false);

    const workflow = await runConversationalWorkflow({
      prompt: 'Write a TypeScript helper function to retry a fetch request with exponential backoff',
      customBaseDir: tmpDir
    });
    assert.equal(workflow.intent.kind, 'everyday_coding');
    assert.equal(workflow.delegationExecuted, false);
    assert.ok(workflow.matchedSkillIds.includes('skill_everyday_coding'));
    assert.ok(workflow.systemPromptBlock.includes('FAST CODING EXECUTION'));
  });
});
