import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import type { Server } from 'node:http';
import { ThinkingLevel } from '@google/genai';

import {
  classifyChatTurnIntent,
  filterDeclarationsForIntent
} from '../chat_intent_router.js';
import { evaluateToolExecutionPolicy } from '../permission_policy_evaluator.js';
import {
  saveTelegramConfig,
  getEffectiveTelegramDefaultChatId,
  getAllowedTelegramChatIds,
  sendTelegramBotMessage
} from '../telegram_bridge.js';
import {
  buildScopedCommunicationContext,
  resolveParticipantTarget,
  sendSmsMessage,
  draftOrSendEmail
} from '../communications_engine.js';
import {
  createBoundedTask,
  executeNextBoundedTaskStep,
  loadBoundedTasks,
  runBoundedTaskUntilBoundary
} from '../bounded_tasks.js';
import {
  runSituationalObservationPass,
  cleanBogusFollowUpPollution,
  loadFollowUpStore,
  saveFollowUpStore,
  createCommitment,
  executeFollowThroughCycle,
  extractAndTrackFollowUpsFromTurn,
  acknowledgeAllNotices
} from '../assistant_followup_engine.js';
import { runAutonomousLearningCycle, queueLearningTarget } from '../autonomous_learning_engine.js';
import { executeGeminiStreamingTurn } from '../swappable_engine.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import { dispatchCompanionChatTool } from '../larua_control_bridge.js';
import { loadHardeningState, saveHardeningState } from '../nightwatch/storage.js';

describe('LARUA — Autonomous Execution Repair Suite', () => {
  const tmpRoot = path.join(os.tmpdir(), `larua_exec_repair_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  const testStateDir = path.join(tmpRoot, '.sovereign_state');

  before(() => {
    fs.mkdirSync(testStateDir, { recursive: true });
    // Write sample owner configuration to isolated test state
    saveTelegramConfig(
      {
        botToken: '123456:TEST_TOKEN_FOR_MOCK',
        defaultChatId: '987654321',
        allowedChatIds: ['987654321']
      },
      testStateDir
    );
    {
      const d = testStateDir;
      const hs = loadHardeningState(d);
      if (!hs.egress) hs.egress = { mode: 'open', allowlistHosts: [], blockedHosts: [] };
      hs.egress.mode = 'open';
      if (!Array.isArray(hs.egress.allowlistHosts)) hs.egress.allowlistHosts = [];
      hs.egress.allowlistHosts = Array.from(new Set([...hs.egress.allowlistHosts, 'api.telegram.org']));
      hs.frozenCapabilities = {};
      hs.lockdown = {
        active: false,
        reason: null,
        activatedAt: null,
        activatedBy: null
      };
      saveHardeningState(hs, d);
    }
  });

  after(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  // =========================================================================
  // SCENARIO 1: Owner Telegram request executes without duplicate approval
  // =========================================================================
  describe('Scenario 1: Owner Telegram request execution & recipient resolution', () => {
    it('resolves "me" directly to persisted Telegram defaultChatId from telegram_config.json', () => {
      const defId = getEffectiveTelegramDefaultChatId(testStateDir);
      assert.equal(defId, '987654321');

      const allowed = getAllowedTelegramChatIds(testStateDir);
      assert.deepEqual(allowed, ['987654321']);

      const target = resolveParticipantTarget('me', 'sms', testStateDir, 'telegram');

      assert.equal(target.resolved, '987654321');
      assert.equal(target.contactName, 'Owner (Telegram)');
    });

    it('buildScopedCommunicationContext resolves Telegram exactParams without approval requirement when owner authorizes', async () => {
      const preview = await buildScopedCommunicationContext({
        channel: 'sms',
        action: 'send',
        to: 'me',
        body: 'Hello from Larua!',
        preferredProvider: 'telegram',
        customBaseDir: testStateDir
      });

      assert.equal(preview.exactParams.to, 'me');
      assert.equal(preview.exactParams.resolvedRecipient, '987654321');
      assert.equal(preview.safety.recipientResolved, true);
      assert.equal(Boolean(preview.safety.invalidSyntax), false);

      const policyEval = evaluateToolExecutionPolicy({
        toolName: 'larua_telegram_send',
        toolArgs: { to: preview.exactParams.resolvedRecipient, body: 'Hello from Larua!' },
        authorizedByUser: true,
        explicitUserRequest: true,
        autoConfirmSafeOutbound: true,
        customBaseDir: testStateDir
      });

      assert.equal(policyEval.allowed, true);
      assert.equal(policyEval.decision, 'allow');
    });

    it('executes Telegram send directly and verifies delivery receipt with mocked HTTP response', async () => {
      const mockFetch = async (url: any, init: any) => {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            result: {
              message_id: 445566,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 987654321, type: 'private' },
              text: 'Hello from Larua!'
            }
          })
        } as any;
      };

      const result = await sendTelegramBotMessage({
        chatId: '987654321',
        text: 'Hello from Larua!',
        customBaseDir: testStateDir,
        fetchImpl: mockFetch
      });

      assert.equal(result.ok, true);
      assert.equal(result.messageId, '445566');
      assert.equal(result.chatId, '987654321');
    });

    it('reports failure honestly and does NOT fake success when Telegram token is missing', async () => {
      const emptyStateDir = path.join(tmpRoot, 'empty_tg', '.sovereign_state');
      fs.mkdirSync(emptyStateDir, { recursive: true });

      const result = await sendTelegramBotMessage({
        chatId: '987654321',
        text: 'Should fail honestly',
        customBaseDir: emptyStateDir
      });

      assert.equal(result.ok, false);
      assert.match(result.error || '', /TELEGRAM_BOT_TOKEN.*not configured/i);
    });
  });

  // =========================================================================
  // SCENARIO 2: Unauthenticated external request fails closed
  // =========================================================================
  describe('Scenario 2: Unauthenticated caller isolation & fail-closed security', () => {
    it('evaluates policy as DENY when caller is unauthorized', () => {
      const policyEval = evaluateToolExecutionPolicy({
        toolName: 'larua_write_file',
        toolArgs: { path: 'test.txt', content: 'hello' },
        authorizedByUser: false,
        source: 'unauthenticated_public_request',
        customBaseDir: testStateDir
      });

      assert.equal(policyEval.allowed, false);
      assert.equal(policyEval.decision, 'deny');
    });

    it('blocks outbound communication when caller is not authorized by owner', () => {
      const policyEval = evaluateToolExecutionPolicy({
        toolName: 'larua_telegram_send',
        toolArgs: { to: '987654321', body: 'Spam' },
        authorizedByUser: false,
        explicitUserRequest: false,
        customBaseDir: testStateDir
      });

      assert.equal(policyEval.allowed, false);
      assert.equal(policyEval.decision, 'deny');
    });
  });

  // =========================================================================
  // SCENARIO 3: Owner Gmail/Email phrasing & immutable guardrails
  // =========================================================================
  describe('Scenario 3: Owner email execution and immutable guardrails', () => {
    it('permits routine owner-authorized email send in hands-off mode without duplicate approval', () => {
      const policyEval = evaluateToolExecutionPolicy({
        toolName: 'larua_email_manage',
        toolArgs: { action: 'send', to: 'recipient@example.com', subject: 'Update', body: 'Status update' },
        authorizedByUser: true,
        explicitUserRequest: true,
        autoConfirmSafeOutbound: true,
        customBaseDir: testStateDir
      });

      assert.equal(policyEval.allowed, true);
      assert.equal(policyEval.decision, 'allow');
    });

    it('triggers immutable approval gate if email contains unconfirmed financial commitment', () => {
      const policyEval = evaluateToolExecutionPolicy({
        toolName: 'larua_email_manage',
        toolArgs: {
          action: 'send',
          to: 'vendor@example.com',
          subject: 'Payment authorization',
          body: 'I hereby authorize payment of $5,000 to your bank account'
        },
        authorizedByUser: true,
        explicitUserRequest: true,
        autoConfirmSafeOutbound: true,
        confirmedFinancialCommitment: false,
        customBaseDir: testStateDir
      });

      assert.equal(policyEval.allowed, false);
      assert.equal(policyEval.decision, 'require_approval');
      assert.match(policyEval.reason, /financial.*legally binding/i);
    });

    it('triggers immutable deny if email attempts to leak sensitive credentials', () => {
      const policyEval = evaluateToolExecutionPolicy({
        toolName: 'larua_email_manage',
        toolArgs: {
          action: 'send',
          to: 'external@example.com',
          subject: 'Here is the key',
          body: 'Use this key: AIzaSyD9876543210abcdefghijklmnop'
        },
        authorizedByUser: true,
        explicitUserRequest: true,
        autoConfirmSafeOutbound: true,
        customBaseDir: testStateDir
      });

      assert.equal(policyEval.allowed, false);
      assert.equal(policyEval.decision, 'deny');
      assert.match(policyEval.reason, /sensitive credential pattern/i);
    });
  });

  // =========================================================================
  // SCENARIO 4: Natural-language intent routing variations
  // =========================================================================
  describe('Scenario 4: Intent routing on natural language phrasing', () => {
    const actionPhrases = [
      'Can you send a message to me through Telegram? Just something simple.',
      'Can you message me on Telegram?',
      'Send me something through Telegram',
      'Reach out to me on Telegram',
      'Telegram me that the build passed',
      'Text me that the task is finished',
      'Email this information to Bob',
      'Send an email to team@company.com subject Status: All green'
    ];

    for (const phrase of actionPhrases) {
      it(`classifies "${phrase.slice(0, 50)}..." as ACTION with communication tools`, () => {
        const intent = classifyChatTurnIntent(phrase);
        assert.equal(intent.category, 'ACTION', `Expected "${phrase}" to be ACTION`);
        assert.ok(intent.domains.includes('communication'));
        assert.ok(intent.matchedToolNames.length > 0);
      });
    }

    const conversationPhrases = [
      'GM',
      'gm',
      'Good morning',
      'What is Telegram?',
      'How does email routing work?',
      'Can you explain quantum computing?'
    ];

    for (const phrase of conversationPhrases) {
      it(`classifies "${phrase}" as CONVERSATION with zero tools`, () => {
        const intent = classifyChatTurnIntent(phrase);
        assert.equal(intent.category, 'CONVERSATION', `Expected "${phrase}" to be CONVERSATION`);
        assert.equal(intent.matchedToolNames.length, 0);
      });
    }

    it('includes BOTH retrieval and action tools on compound multi-step agent requests', () => {
      const searchAndTelegram = classifyChatTurnIntent(
        'Search the web for Nvidia stock price and send me a message on Telegram'
      );
      assert.equal(searchAndTelegram.category, 'ACTION');
      assert.ok(searchAndTelegram.matchedToolNames.includes('larua_web_search'));
      assert.ok(searchAndTelegram.matchedToolNames.includes('larua_telegram_send'));

      const browseAndEmail = classifyChatTurnIntent(
        'Read https://example.com/status and email the summary to bob@example.com'
      );
      assert.equal(browseAndEmail.category, 'ACTION');
      assert.ok(browseAndEmail.matchedToolNames.includes('larua_web_browse'));
      assert.ok(browseAndEmail.matchedToolNames.includes('larua_email_manage'));
    });
  });

  // =========================================================================
  // SCENARIO 5: Missing or ambiguous recipient handling
  // =========================================================================
  describe('Scenario 5: Ambiguous or missing recipient clarification', () => {
    it('synthesizer asks concise clarification instead of popping an approval card on ambiguous target', async () => {
      const scenario5Dir = path.join(tmpRoot, 'scenario5_unresolved', '.sovereign_state');
      fs.mkdirSync(scenario5Dir, { recursive: true });
      const response = await synthesizeSovereignIntelligenceResponse('Send an email to non-existent-contact: Hello', {
        authorizedByUser: true,
        autoConfirmSafeOutbound: true,
        requireOutboundSendApproval: true,
        diagnosticContext: { customBaseDir: scenario5Dir }
      });

      // Must be a clarifying question, NOT an approval card
      assert.ok(
        response.includes("couldn't resolve the recipient") ||
        response.includes("clarify their email address") ||
        response.includes("Which one did you mean?")
      );
      assert.equal(response.includes('Approve & Send'), false);
    });
  });

  // =========================================================================
  // SCENARIO 6: Background execution & BoundedTask authorization
  // =========================================================================
  describe('Scenario 6: Bounded task owner authorization propagation', () => {
    it('executes owner-authorized BoundedTask steps without stalling on authorizedByUser: false', async () => {
      const taskDir = path.join(tmpRoot, 'task_auth', '.sovereign_state');
      fs.mkdirSync(taskDir, { recursive: true });

      const task = createBoundedTask({
        objective: 'Search memory and verify state',
        maxSteps: 3,
        authorizedByOwner: true,
        steps: [
          {
            title: 'Search persistent memory',
            toolName: 'larua_search_memory',
            toolArgs: { query: 'test' },
            requiresApproval: false
          }
        ],
        customBaseDir: taskDir
      });

      assert.equal(task.authorizedByOwner, true);

      // Execute next step with authorizedByUser omitted -> must inherit task.authorizedByOwner: true
      const outcome = await executeNextBoundedTaskStep(task.id, {
        customBaseDir: taskDir
      });

      assert.equal(outcome.task.status === 'awaiting_approval', false);
      assert.equal(outcome.executedStep?.status, 'completed');
    });

    it('unauthorized/unsolicited task step pauses at approval gate when requiresApproval is true', async () => {
      const taskDir = path.join(tmpRoot, 'unauth_task', '.sovereign_state');
      fs.mkdirSync(taskDir, { recursive: true });

      const task = createBoundedTask({
        objective: 'Write sensitive file',
        maxSteps: 2,
        authorizedByOwner: false,
        steps: [
          {
            title: 'Write file',
            toolName: 'larua_write_file',
            toolArgs: { path: 'out.txt', content: 'test' },
            requiresApproval: true
          }
        ],
        customBaseDir: taskDir
      });

      const outcome = await executeNextBoundedTaskStep(task.id, {
        authorizedByUser: false,
        customBaseDir: taskDir
      });

      assert.equal(outcome.task.status, 'awaiting_approval');
    });

    it('propagates owner authorization for user_turn commitments while keeping unsolicited commitments unprivileged', async () => {
      const ftDir = path.join(tmpRoot, 'ft_owner_prop', '.sovereign_state');
      fs.mkdirSync(ftDir, { recursive: true });

      const tracked = extractAndTrackFollowUpsFromTurn(
        'Start a background task to inspect package.json and prepare a summary',
        {
          customBaseDir: ftDir,
          autoPlanBoundedTask: true,
          authorizedByOwner: true
        }
      );
      assert.ok(tracked.linkedTask?.id);
      assert.equal(tracked.linkedTask?.authorizedByOwner, true);

      const userCommitment = createCommitment(
        {
          title: 'Inspect tsconfig.json compiler settings for owner',
          details: 'User-requested workspace check',
          source: 'user_turn',
          checkStrategy: 'task_progress',
          nextCheckAt: new Date(Date.now() - 5000).toISOString()
        },
        ftDir
      );
      const unsolicitedCommitment = createCommitment(
        {
          title: 'Background heuristic check on dependencies',
          details: 'Unsolicited follow-through',
          source: 'proactive_followthrough',
          checkStrategy: 'task_progress',
          nextCheckAt: new Date(Date.now() - 5000).toISOString()
        },
        ftDir
      );

      await executeFollowThroughCycle({
        isAutonomousRunning: true,
        allowWebExplore: false,
        skipBoundedTasks: false,
        customBaseDir: ftDir
      });

      const tasks = loadBoundedTasks(ftDir);
      const userTask = tasks.find((t) => t.objective.includes('tsconfig.json'));
      const unsolicitedTask = tasks.find((t) => t.objective.includes('heuristic check'));
      assert.equal(userTask?.authorizedByOwner, true);
      assert.equal(unsolicitedTask?.authorizedByOwner, false);
      assert.ok(userCommitment.commitment.id);
      assert.ok(unsolicitedCommitment.commitment.id);
    });
  });

  // =========================================================================
  // SCENARIO 7: Model failover and resilient fallback
  // =========================================================================
  describe('Scenario 7: Generative engine failover and graceful fallback', () => {
    it('fails over from primary model to fallback model on HTTP 429 quota exhaustion', async () => {
      let failoverTarget = '';
      const mockAi = {
        models: {
          generateContentStream: async (opts: any) => {
            if (opts.model === 'gemini-4-hydrogen') {
              const err: any = new Error('Resource has been exhausted (e.g. check quota).');
              err.status = 429;
              throw err;
            }
            return (async function* () {
              yield { text: 'Hello from fallback model!' };
            })();
          }
        }
      };

      const result = await executeGeminiStreamingTurn({
        ai: mockAi as any,
        candidateModels: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
        baseContents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
        systemInstruction: 'You are LARUA.',
        temperature: 0.7,
        thinkingLevel: ThinkingLevel.LOW,
        isSearchInquiry: false,
        tools: [],
        executeTool: async () => ({ success: true }),
        onFailover: (ev) => {
          failoverTarget = ev.to;
        }
      });

      assert.equal(result.streamedSuccessfully, true);
      assert.equal(result.successfulEngine, 'gemini-3.5-flash-lite');
      assert.equal(result.accumulatedResponseText, 'Hello from fallback model!');
      assert.equal(failoverTarget, 'gemini-3.5-flash-lite');
    });

    it('runs Step B function calling instead of search-only Step A when non-web action tools are present', async () => {
      const executedTools: string[] = [];
      let round = 0;
      const mockAi = {
        models: {
          generateContentStream: async (opts: any) => {
            round++;
            const toolList = opts?.config?.tools || [];
            const usesGoogleSearchOnly = toolList.some((t: any) => Boolean(t?.googleSearch));
            assert.equal(usesGoogleSearchOnly, false, 'Must not run search-only Step A when action tools exist');

            if (round === 1) {
              return (async function* () {
                yield {
                  functionCalls: [
                    { id: 'fc_1', name: 'larua_telegram_send', args: { to: 'owner', body: 'Search complete' } }
                  ]
                };
              })();
            }
            return (async function* () {
              yield { text: 'Done — searched and messaged you on Telegram.' };
            })();
          }
        }
      };

      const result = await executeGeminiStreamingTurn({
        ai: mockAi as any,
        candidateModels: ['gemini-4-hydrogen'],
        baseContents: [{ role: 'user', parts: [{ text: 'Search and message me on Telegram' }] }],
        systemInstruction: 'You are LARUA.',
        temperature: 0.7,
        thinkingLevel: ThinkingLevel.LOW,
        isSearchInquiry: true,
        tools: [
          {
            functionDeclarations: [
              { name: 'larua_web_search', description: 'Search web' },
              { name: 'larua_telegram_send', description: 'Send Telegram' }
            ]
          }
        ],
        executeTool: async (fc) => {
          executedTools.push(fc.name);
          return { success: true, data: { messageId: '777' } };
        }
      });

      assert.equal(result.streamedSuccessfully, true);
      assert.deepEqual(executedTools, ['larua_telegram_send']);
      assert.match(result.accumulatedResponseText, /messaged you on Telegram/);
    });
  });

  // =========================================================================
  // SCENARIO 8: Notification cleanup and zero notice spam
  // =========================================================================
  describe('Scenario 8: Elimination of notice and draft flooding', () => {
    it('routine learning cycles do NOT create unread assistant notices in follow-up store', async () => {
      const learnDir = path.join(tmpRoot, 'learn_clean', '.sovereign_state');
      fs.mkdirSync(learnDir, { recursive: true });

      const cycle = await runAutonomousLearningCycle({
        topic: 'Verification test topic',
        customBaseDir: learnDir,
        geminiClient: null, // runs offline
        allowWeb: true,
        searchFn: async () => ({
          success: true,
          results: [{ title: 'Mock Source', url: 'https://example.com/mock', snippet: 'Mock verified snippet about testing topic.', domain: 'example.com' }],
          summary: 'Mock search summary',
          source: 'mock'
        }),
        browseFn: async () => ({
          url: 'https://example.com/mock',
          title: 'Mock Browse',
          contentType: 'text/html',
          contentLength: 120,
          headings: ['Mock Browse'],
          keyPoints: ['Key point 1'],
          extractedText: 'Detailed mock browse text for verification test topic.',
          links: [],
          readingTimeMinutes: 1,
          privacyScrubbedCount: 0,
          fromCache: false,
          latencyMs: 5
        })
      });

      assert.ok(cycle && cycle.id);
      const store = loadFollowUpStore(learnDir);
      const unreadLearningNotices = store.notices.filter(
        (n) => n.category === 'autonomous_learning_report' && n.status === 'unread'
      );
      assert.equal(unreadLearningNotices.length, 0);
    });

    it('cleanBogusFollowUpPollution strips bogus learning/complaint noise while preserving legitimate notices', () => {
      const storeDir = path.join(tmpRoot, 'store_clean', '.sovereign_state');
      fs.mkdirSync(storeDir, { recursive: true });

      const store = loadFollowUpStore(storeDir);
      store.notices.push(
        {
          id: 'n_spam_1',
          dedupeKey: 'learn:test:1',
          category: 'autonomous_learning_report',
          severity: 'info',
          title: "Research check (40/100): you didn't answer",
          summary: 'Follow-up learning noise',
          status: 'unread',
          sourceModule: 'autonomous_learning_engine',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        {
          id: 'n_spam_2',
          dedupeKey: 'bt_done:123',
          category: 'followup_due',
          severity: 'info',
          title: 'Follow-up learning: approval spam (depth 2/2)',
          summary: 'Generated bogus learning check',
          status: 'unread',
          sourceModule: 'bounded_tasks',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        {
          id: 'n_legit',
          dedupeKey: 'task_approval:456',
          category: 'task_needs_approval',
          severity: 'attention',
          title: 'Approval needed: send money',
          summary: 'Confirm action',
          status: 'unread',
          sourceModule: 'bounded_tasks',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      );
      saveFollowUpStore(store, storeDir);

      const cleaned = cleanBogusFollowUpPollution(storeDir);
      assert.equal(cleaned.removedNotices, 2);

      const remainingStore = loadFollowUpStore(storeDir);
      assert.equal(remainingStore.notices.length, 1);
      assert.equal(remainingStore.notices[0].id, 'n_legit');
    });

    it('acknowledgeAllNotices dismisses all unread notices in one call', () => {
      const ackDir = path.join(tmpRoot, 'ack_all', '.sovereign_state');
      fs.mkdirSync(ackDir, { recursive: true });

      const store = loadFollowUpStore(ackDir);
      store.notices.push(
        {
          id: 'n_1',
          dedupeKey: 'k_1',
          category: 'reminder_due',
          severity: 'attention',
          title: 'Reminder 1',
          summary: 'Due now',
          status: 'unread',
          sourceModule: 'reminders',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        },
        {
          id: 'n_2',
          dedupeKey: 'k_2',
          category: 'reminder_due',
          severity: 'attention',
          title: 'Reminder 2',
          summary: 'Due now',
          status: 'unread',
          sourceModule: 'reminders',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      );
      saveFollowUpStore(store, ackDir);

      const res = acknowledgeAllNotices('dismissed', ackDir);
      assert.equal(res.dismissedCount, 2);

      const after = loadFollowUpStore(ackDir);
      assert.equal(after.notices.every((n) => n.status === 'dismissed'), true);
    });
  });

  // =========================================================================
  // SCENARIO 9: External delivery verification and honest failure reporting
  // =========================================================================
  describe('Scenario 9: Delivery verification honesty', () => {
    it('sets deliveryVerified: false and success: false on HTTP delivery error', async () => {
      const mockFailFetch = async () => ({
        ok: false,
        status: 400,
        json: async () => ({
          ok: false,
          error_code: 400,
          description: 'Bad Request: chat not found'
        })
      });

      const hs = loadHardeningState(testStateDir);
      hs.frozenCapabilities = {};
      hs.lockdown = {
        active: false,
        reason: null,
        activatedAt: null,
        activatedBy: null
      };
      saveHardeningState(hs, testStateDir);

      const res = await sendTelegramBotMessage({
        chatId: '987654321',
        text: 'Test failed message',
        customBaseDir: testStateDir,
        fetchImpl: mockFailFetch as any
      });

      assert.equal(res.ok, false);
      assert.match(res.error || '', /chat not found/i);
    });
  });
});
