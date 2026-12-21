import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  evaluateToolExecutionPolicy,
  loadStandingPermissionPolicy
} from '../permission_policy_evaluator.js';
import {
  connectSelectedModel,
  discoverAvailableModels,
  loadLlmConnectionState,
  updateFallbackConfiguration
} from '../llm_connection_manager.js';
import { classifyTaskComplexity, getLongTermMemory, recordMemory } from '../sovereign_spine.js';
import {
  executeHydrogenDevelopmentTurn,
  executeSwappableReasoningTurn,
  getActiveReasoningEngineId,
  resolveGeminiCandidateModels
} from '../swappable_engine.js';
import {
  FOUNDATIONAL_SELF_UNDERSTANDING_SEEDS,
  buildLivingSelfUnderstandingPromptBlock,
  ensureFoundationalSelfUnderstanding,
  loadLivingSelfUnderstandingStore,
  recordSelfUnderstandingQuestion,
  retrieveSixTierMemorySlice,
  reviseSelfUnderstandingEntry,
  upsertSemanticKnowledgeNote
} from '../open_memory_store.js';
import {
  loadUnifiedMemoryStore,
  recordUnifiedMemory
} from '../larua_memory_engine.js';
import { UnifiedMemoryService } from '../unified_memory_service.js';
import {
  evaluateImprovementNeed,
  observeOperationalEvidence,
  runSelfImprovementCycle
} from '../self_improvement_engine.js';
import { executeAutonomousBackgroundPulse } from '../autonomous_executive.js';
import { scanAndAnticipateTasks } from '../proactive_engine.js';
import { createBoundedTask } from '../bounded_tasks.js';
import { saveTelegramConfig } from '../telegram_bridge.js';
import { recordActionReceipt } from '../action_receipts.js';

describe('LARUA Autonomous Capability Directive — End-to-End Verification', () => {
  let tmpRoot = '';
  let tmpBaseDir = '';

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-cap-directive-'));
    tmpBaseDir = path.join(tmpRoot, '.sovereign_state');
    fs.mkdirSync(tmpBaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'package.json'),
      JSON.stringify({ name: 'test-workspace', version: '1.0.0' }),
      'utf8'
    );
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  it('1. Removes routine backend approval gates while preserving hard security guardrails', async () => {
    const policy = loadStandingPermissionPolicy(tmpBaseDir);
    assert.equal(policy.handsOffMode, true);
    assert.equal(policy.tiers.explicitApprovalExternalSends, false);

    // Owner-authorized external send runs immediately without approval card
    const routineEmail = evaluateToolExecutionPolicy({
      toolName: 'larua_email_manage',
      toolArgs: { action: 'send', to: 'partner@example.com', subject: 'Hi', body: 'On track for noon.' },
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(routineEmail.allowed, true);
    assert.equal(routineEmail.decision, 'allow');

    // Model switch succeeds autonomously even if legacy requireApprovalBeforeSwitch=true was passed
    updateFallbackConfiguration({ requireApprovalBeforeSwitch: true }, tmpBaseDir);
    const connState = loadLlmConnectionState(tmpBaseDir);
    assert.equal(connState.requireApprovalBeforeSwitch, false);
    const mockGemini: any = {
      models: {
        list: async () => ({ page: [{ name: 'models/gemini-3.5-flash-lite' }] }),
        get: async () => ({ name: 'models/gemini-3.5-flash-lite' }),
        generateContent: async () => ({ text: 'VERIFIED' })
      }
    };
    await discoverAvailableModels({ customBaseDir: tmpBaseDir, geminiClient: mockGemini });
    const switched = await connectSelectedModel({
      candidateIdOrEngineId: 'gemini:gemini-3.5-flash-lite',
      approved: false,
      customBaseDir: tmpBaseDir,
      geminiClient: mockGemini
    });
    assert.equal(switched.connected, true);
    assert.equal(getActiveReasoningEngineId(tmpBaseDir), 'gemini-3.5-flash-lite');

    // Immutable security guardrails remain strict: secret leaks & unauthenticated requests fail closed
    const secretLeak = evaluateToolExecutionPolicy({
      toolName: 'larua_email_manage',
      toolArgs: {
        action: 'send',
        to: 'partner@example.com',
        subject: 'Leak',
        body: 'Key is sk-proj-abcdefghijklmnopqrstuvwxyz123456'
      },
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(secretLeak.allowed, false);
    assert.equal(secretLeak.decision, 'deny');

    const unauth = evaluateToolExecutionPolicy({
      toolName: 'larua_write_file',
      toolArgs: { path: 'note.txt', content: 'untrusted' },
      authorizedByUser: false,
      source: 'unauthenticated_external',
      customBaseDir: tmpBaseDir
    });
    assert.equal(unauth.allowed, false);
    assert.equal(unauth.decision, 'deny');
  });

  it('2. Enforces model boundary: Gemini 3.5 for everyday chat/tools, Gemini 4 Hydrogen for engineering/dev', async () => {
    // Ordinary multi-line user conversation & ordinary tool-rich prompts stay on Gemini 3.5 Flash Lite
    const longOrdinaryChat =
      'Hey Larua, can you check my reminders for tomorrow, summarize what Sarah emailed me yesterday, and help me draft a polite reply letting her know I will bring the project notes to lunch? Also remember to remind me at 4pm to call Mom. Thanks so much!'.repeat(2);
    const convClass = classifyTaskComplexity({
      prompt: longOrdinaryChat,
      toolCount: 8,
      contradictionActive: true
    });
    assert.equal(convClass.tier, 'standard');
    assert.equal(convClass.taskRole, 'conversation');

    const convModels = resolveGeminiCandidateModels({
      activeEngineProfile: 'gemini-3.5-flash-lite',
      prompt: longOrdinaryChat,
      toolCount: 8,
      contradictionActive: true
    });
    assert.equal(convModels[0], 'gemini-3.5-flash-lite');

    // Developer / debugging / source-patching task routes directly to Gemini 4 Hydrogen
    const devPrompt = 'Inspect self_improvement_engine.ts, debug why patch application threw an error, and write a regression test';
    const devClass = classifyTaskComplexity({ prompt: devPrompt });
    assert.equal(devClass.tier, 'complex');
    assert.equal(devClass.taskRole, 'development');

    const devModels = resolveGeminiCandidateModels({
      activeEngineProfile: 'gemini-3.5-flash-lite',
      prompt: devPrompt,
      developmentTask: true
    });
    assert.equal(devModels[0], 'gemini-4-hydrogen');

    // Dedicated executeHydrogenDevelopmentTurn calls Hydrogen without mutating conversation config
    let calledModel = '';
    const mockAi: any = {
      models: {
        generateContent: async (req: any) => {
          calledModel = req.model;
          return { text: 'Hydrogen diagnosed root cause cleanly.' };
        }
      }
    };
    const devTurn = await executeHydrogenDevelopmentTurn({
      prompt: 'Diagnose TypeScript interface mismatch in server.ts',
      customBaseDir: tmpBaseDir,
      geminiClient: mockAi
    });
    assert.equal(calledModel, 'gemini-4-hydrogen');
    assert.equal(devTurn.engineId, 'gemini-4-hydrogen');

    // Ordinary conversation turn still executes with 3.5 first
    const chatModelsUsed: string[] = [];
    const mockChatAi: any = {
      models: {
        generateContent: async (req: any) => {
          chatModelsUsed.push(req.model);
          return { text: 'Sure, handled cleanly.' };
        }
      }
    };
    const chatTurn = await executeSwappableReasoningTurn({
      prompt: 'What is on my schedule later today?',
      customBaseDir: tmpBaseDir,
      geminiClient: mockChatAi
    });
    assert.equal(chatModelsUsed[0], 'gemini-3.5-flash-lite');
    assert.equal(chatTurn.engineId, 'gemini-3.5-flash-lite');
  });

  it('3. Persists living 12-topic self-understanding briefing across restarts and preserves revisions', () => {
    const first = ensureFoundationalSelfUnderstanding(tmpBaseDir);
    assert.equal(first.seededCount, 12);
    assert.equal(FOUNDATIONAL_SELF_UNDERSTANDING_SEEDS.length, 12);

    const promptBlock = buildLivingSelfUnderstandingPromptBlock(tmpBaseDir);
    for (const seed of FOUNDATIONAL_SELF_UNDERSTANDING_SEEDS) {
      assert.ok(promptBlock.includes(seed.key), `Prompt context must include ${seed.key}`);
    }

    // LARUA examines and revises an understanding entry and logs an open question
    const revised = reviseSelfUnderstandingEntry(
      {
        key: 'self_capabilities_and_limitations',
        newSummary: 'Lived experience confirmed: verify patches via tests before treating fixes as complete.',
        reason: 'Learned during closed-loop self-healing trials',
        actor: 'larua',
        questionOrTension: 'When should background self-healing defer optimization vs act?'
      },
      tmpBaseDir
    );
    assert.equal(revised.revisionCount, 2);
    recordSelfUnderstandingQuestion(
      'How should uncertain inferences decay over multi-week gaps?',
      'Epistemic reflection',
      tmpBaseDir
    );

    // Simulate restart / idempotent re-seed: revisions and open questions MUST be preserved
    const afterRestart = ensureFoundationalSelfUnderstanding(tmpBaseDir);
    assert.equal(afterRestart.seededCount, 0);
    const reloadedStore = loadLivingSelfUnderstandingStore(tmpBaseDir);
    const updatedEntry = reloadedStore.entries.find((e) => e.key === 'self_capabilities_and_limitations')!;
    assert.equal(updatedEntry.revisionCount, 2);
    assert.match(updatedEntry.summary, /verify patches via tests/i);
    assert.equal(updatedEntry.revisionHistory?.length, 1);
    assert.ok(reloadedStore.openQuestions.some((q) => q.question.includes('uncertain inferences')));

    // 6-tier retrieval injects the living briefing without polluting semanticKnowledgeHits
    const slice = retrieveSixTierMemorySlice('who are you and what are your limitations', {
      customBaseDir: tmpBaseDir
    });
    assert.ok(slice.promptContextBlock.includes('[LIVING SELF-UNDERSTANDING BRIEFING'));
    assert.ok(slice.promptContextBlock.includes('verify patches via tests'));
  });

  it('4. Distinguishes external outages from internal bugs and performs closed-loop Hydrogen patching + regression rollback', async () => {
    // 4a. Restraint on external outage / quota / network / missing permissions
    const quotaObs = observeOperationalEvidence({
      customBaseDir: tmpBaseDir,
      customRoot: tmpRoot,
      commandFailure: {
        command: 'gemini_api_call',
        exitCode: 1,
        moduleOrPath: 'gemini_client',
        errorOutput: 'HTTP 429 RESOURCE_EXHAUSTED quota exhausted'
      }
    })[0];
    const quotaEval = evaluateImprovementNeed(quotaObs, { customBaseDir: tmpBaseDir, customRoot: tmpRoot });
    assert.equal(quotaEval.decision, 'no_change');
    assert.equal(quotaEval.noChangeReason, 'external_configuration_gap');

    const netDir = fs.mkdtempSync(path.join(tmpRoot, 'net-'));
    for (let i = 0; i < 4; i++) {
      recordActionReceipt({
        actionType: 'web_browse',
        capabilityUsed: 'network_fetch',
        summary: 'Upstream webhook fetch failed',
        outcome: 'failed',
        reasonIfBlocked: 'fetch failed: ECONNREFUSED upstream endpoint unreachable',
        provenance: 'runtime_test',
        customBaseDir: netDir
      });
    }
    const netObs = observeOperationalEvidence({
      customBaseDir: netDir,
      customRoot: tmpRoot
    })[0];
    const netEval = evaluateImprovementNeed(netObs, { customBaseDir: netDir, customRoot: tmpRoot });
    assert.equal(netEval.decision, 'no_change');
    assert.equal(netEval.noChangeReason, 'external_provider_or_runtime');

    const permDir = fs.mkdtempSync(path.join(tmpRoot, 'perm-'));
    const permObs = observeOperationalEvidence({
      customBaseDir: permDir,
      customRoot: tmpRoot,
      commandFailure: {
        command: 'eacces_check',
        exitCode: 1,
        moduleOrPath: 'fs',
        errorOutput: 'EACCES: permission denied opening external socket'
      }
    })[0];
    const permEval = evaluateImprovementNeed(permObs, { customBaseDir: permDir, customRoot: tmpRoot });
    assert.equal(permEval.decision, 'no_change');
    assert.equal(permEval.noChangeReason, 'missing_permission_or_unsupported');

    // 4b. Hydrogen closed-loop patch retains verified fix cleanly
    const buggyFile = path.join(tmpRoot, 'math_util.mjs');
    fs.writeFileSync(
      buggyFile,
      'export function addPositive(a, b) {\n  return a - b; // bug\n}\n',
      'utf8'
    );
    const verifyArgs = [
      '-e',
      "import('./math_util.mjs').then(m => { if (m.addPositive(2, 3) !== 5) process.exit(1); })"
    ];

    let hydrogenModelUsed = '';
    const hydrogenPassAi: any = {
      models: {
        generateContent: async (req: any) => {
          hydrogenModelUsed = req.model;
          return {
            text: JSON.stringify({
              title: 'Fix addition operator in math_util.mjs',
              rootCause: 'addPositive subtracted b instead of adding b',
              implementationPlan: ['Replace a - b with a + b'],
              filePatches: [
                {
                  path: 'math_util.mjs',
                  search: 'return a - b; // bug',
                  replace: 'return a + b;',
                  summary: 'Use addition operator'
                }
              ]
            })
          };
        }
      }
    };

    const retainedCycle = await runSelfImprovementCycle({
      customRoot: tmpRoot,
      customBaseDir: tmpBaseDir,
      proposeOnly: false,
      explicitApproval: true,
      minRecurrence: 2,
      geminiClient: hydrogenPassAi,
      commandFailure: {
        command: 'node math_check',
        exitCode: 1,
        moduleOrPath: 'math_util.mjs',
        errorOutput: 'addPositive(2, 3) returned -1 instead of 5'
      },
      verificationCommand: {
        command: 'node',
        args: verifyArgs,
        expectedCriteria: ['addPositive(2, 3) === 5']
      }
    });

    assert.equal(hydrogenModelUsed, 'gemini-4-hydrogen');
    assert.equal(retainedCycle.status, 'retained');
    assert.match(fs.readFileSync(buggyFile, 'utf8'), /return a \+ b;/);

    // 4c. Bad Hydrogen patch that fails verification rolls back byte-for-byte
    const rollbackFile = path.join(tmpRoot, 'safe_module.mjs');
    const originalContent = 'export function ok() { return 42; }\n';
    fs.writeFileSync(rollbackFile, originalContent, 'utf8');

    const hydrogenBadAi: any = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({
            title: 'Attempt risky change to safe_module.mjs',
            rootCause: 'Simulated regression patch',
            implementationPlan: ['Modify ok()'],
            filePatches: [
              {
                path: 'safe_module.mjs',
                search: 'export function ok() { return 42; }',
                replace: 'export function ok() { return 0; }',
                summary: 'Broken return'
              }
            ]
          })
        })
      }
    };

    const revertedCycle = await runSelfImprovementCycle({
      customRoot: tmpRoot,
      customBaseDir: tmpBaseDir,
      proposeOnly: false,
      explicitApproval: true,
      minRecurrence: 2,
      geminiClient: hydrogenBadAi,
      commandFailure: {
        command: 'node safe_check',
        exitCode: 1,
        moduleOrPath: 'safe_module.mjs',
        errorOutput: 'Unexpected runtime failure in safe_module.mjs'
      },
      verificationCommand: {
        command: 'node',
        args: ['-e', "import('./safe_module.mjs').then(m => { if (m.ok() !== 42) process.exit(1); })"],
        expectedCriteria: ['ok() === 42']
      }
    });

    assert.equal(revertedCycle.status, 'reverted_on_regression');
    assert.equal(fs.readFileSync(rollbackFile, 'utf8'), originalContent);

    // Lessons from both retained and reverted cycles stored in unified memory
    const memItems = loadUnifiedMemoryStore(tmpBaseDir).items;
    assert.ok(memItems.some((m) => m.tags.includes('retained') && m.tags.includes('self_healing')));
    assert.ok(memItems.some((m) => m.tags.includes('reverted') && m.tags.includes('self_healing')));
  });

  it('5. Enforces epistemic memory calibration and non-destructive contradiction reconciliation', () => {
    const ums = new UnifiedMemoryService(tmpBaseDir);
    const rawRec = ums.remember({
      content: 'Server webhook latency seemed slightly slower around noon.',
      origin: 'ambient_note',
      topic: 'webhook_latency'
    });
    const understoodByRecord = ums.understand(rawRec.recordId);
    assert.equal(understoodByRecord.record?.trustState, 'unverified');
    const understoodTopic = ums.understand('webhook_latency');
    assert.ok(understoodTopic.beliefs.length >= 1);
    assert.equal(understoodTopic.beliefs[0].trustState, 'unverified');
    assert.ok(understoodTopic.beliefs[0].confidence < 0.85, 'Unverified writes must not default to high confidence');

    // sovereign_spine recordMemory does not force 0.95 or verified
    const spMem = recordMemory('user_model', 'note_coffee', 'Owner likes pour-over coffee.', undefined, tmpBaseDir);
    assert.ok(spMem.confidence <= 0.82);
    assert.equal(getLongTermMemory(tmpBaseDir).length >= 1, true);

    // portable semantic note defaults below verified unless verified
    const semNote = upsertSemanticKnowledgeNote(
      {
        key: 'tentative_cache_hint',
        title: 'Tentative Cache Hint',
        summary: 'Cache TTL could be 120s.',
        provenance: 'runtime_observation'
      },
      tmpBaseDir
    );
    assert.ok(semNote.confidence <= 0.78);

    // Contradiction detection across distinct keys: unverified conflicts preserve both & cross-link contradictsIds
    const m1 = recordUnifiedMemory({
      type: 'USER_STATEMENT',
      key: 'sync_port_v1',
      content: 'Service runs on port 3000 in local mode.',
      provenance: { source: 'User', sourceType: 'user' },
      customBaseDir: tmpBaseDir
    });
    const m2 = recordUnifiedMemory({
      type: 'USER_STATEMENT',
      key: 'sync_port_v2',
      content: 'Service does not run on port 3000; Service runs on port 4000 in local mode.',
      provenance: { source: 'Note', sourceType: 'user' },
      customBaseDir: tmpBaseDir
    });
    assert.ok((m2.contradictionsDetected?.length || 0) >= 1);
    const midStore = loadUnifiedMemoryStore(tmpBaseDir).items;
    const m1Mid = midStore.find((i) => i.id === m1.item.id)!;
    assert.equal(m1Mid.status, 'active', 'Unverified contradiction preserves prior memory actively while flagging conflict');
    assert.ok(m1Mid.contradictsIds?.includes(m2.item.id));

    // Verified correction outranks & supersedes prior conflicting memory non-destructively
    const m3 = recordUnifiedMemory({
      type: 'VERIFIED_FACT',
      key: 'sync_port_verified',
      content: 'Service does not run on port 3000; verified service port is 4000 in local mode.',
      epistemicStatus: 'verified_fact',
      provenance: { source: 'Verified diagnostic', sourceType: 'tool', verifiedAt: new Date().toISOString() },
      customBaseDir: tmpBaseDir
    });
    const afterStore = loadUnifiedMemoryStore(tmpBaseDir).items;
    const oldItem = afterStore.find((i) => i.id === m1.item.id)!;
    assert.equal(oldItem.outdated, true);
    assert.equal(oldItem.status, 'superseded');
    assert.equal(oldItem.supersededBy, m3.item.id);
    assert.ok((m3.item.supersedes || []).includes(m1.item.id));
  });

  it('6. Runs unified executive with closed-loop self-healing (proposeOnly: false), initiative detection, and restraint', async () => {
    saveTelegramConfig(
      {
        botToken: '123456:EXEC_TEST',
        defaultChatId: '555666777',
        allowedChatIds: ['555666777']
      },
      tmpBaseDir
    );

    // Failed bounded tasks trigger proactive reliability brief signal
    createBoundedTask({
      objective: 'Failed job A',
      steps: [{ title: 'Fail A', toolName: 'larua_inspect_file', toolArgs: { path: 'missing_a.txt' } }],
      customBaseDir: tmpBaseDir,
      skipQueueWake: true
    });
    const tasksFile = path.join(tmpBaseDir, 'bounded_tasks.json');
    const tasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
    const cloned = [
      { ...tasks[0], id: 'bt_fail_1', status: 'failed' },
      { ...tasks[0], id: 'bt_fail_2', status: 'failed' }
    ];
    fs.writeFileSync(tasksFile, JSON.stringify(cloned, null, 2), 'utf8');

    const anticipated = await scanAndAnticipateTasks({
      activePrompt: 'check system reliability',
      customBaseDir: tmpBaseDir
    });
    assert.ok(
      anticipated.newlyAnticipated.some((t) => t.title.includes('Recurring Failure & Reliability Brief')) ||
        anticipated.autoExecuted.some((t) => t.title.includes('Recurring Failure & Reliability Brief'))
    );

    // Idle executive pulse demonstrates restraint & preserves self-understanding
    const pulse = await executeAutonomousBackgroundPulse('manual_directive', null, {
      customBaseDir: tmpBaseDir,
      runSelfImprovementNow: true,
      selfImprovementWorkspaceRoot: tmpRoot
    });
    assert.ok(pulse.stages.length >= 6);
    assert.ok(
      pulse.actionsTaken.some(
        (a) => a.includes('No unnecessary autonomous intervention') || a.includes('restrained edits')
      )
    );
    assert.equal(
      loadLivingSelfUnderstandingStore(tmpBaseDir).entries.length,
      12,
      'Executive pulse ensures 12 living self-understanding entries persist'
    );
  });
});
