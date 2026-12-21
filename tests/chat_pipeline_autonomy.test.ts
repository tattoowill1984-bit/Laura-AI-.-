import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import type { Server } from 'node:http';
import {
  classifyChatTurnIntent,
  filterDeclarationsForIntent
} from '../chat_intent_router.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import {
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  TELEGRAM_TOOL_DECLARATIONS,
  ASSISTANT_CAPABILITY_TOOL_DECLARATIONS,
  PROACTIVE_LOGISTICS_TOOL_DECLARATIONS,
  UNIFIED_COORDINATOR_TOOL_DECLARATIONS,
  AUTONOMOUS_LEARNING_TOOL_DECLARATIONS,
  BLUETOOTH_TOOL_DECLARATIONS,
  WEB_RESEARCH_TOOL_DECLARATIONS
} from '../larua_control_bridge.js';
import { evaluateToolExecutionPolicy } from '../permission_policy_evaluator.js';
import {
  isDeveloperOrAssistantNoise,
  autoConsolidateTurnMemories
} from '../larua_memory_engine.js';
import { extractAndLearnFromInteraction } from '../autonomous_learning_engine.js';
import {
  runConversationReviewCycle,
  loadUserUnderstandingStore
} from '../conversation_review_engine.js';
import { distillPostTrainingInsights } from '../sovereign_spine.js';
import { requestScopedSecondOpinion } from '../second_opinion.js';

const allTestDeclarations = [
  ...CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  ...COMPANION_CHAT_TOOL_DECLARATIONS,
  ...TELEGRAM_TOOL_DECLARATIONS,
  ...ASSISTANT_CAPABILITY_TOOL_DECLARATIONS,
  ...PROACTIVE_LOGISTICS_TOOL_DECLARATIONS,
  ...UNIFIED_COORDINATOR_TOOL_DECLARATIONS,
  ...AUTONOMOUS_LEARNING_TOOL_DECLARATIONS,
  ...BLUETOOTH_TOOL_DECLARATIONS,
  ...WEB_RESEARCH_TOOL_DECLARATIONS
];

describe('LARUA — Chat Pipeline Autonomy & Intentional Tool Exposure', () => {
  const tmpRoot = path.join(os.tmpdir(), `larua_chat_autonomy_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  const testStateDir = path.join(tmpRoot, '.sovereign_state');

  before(() => {
    fs.mkdirSync(testStateDir, { recursive: true });
  });

  after(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  // ================================================================
  // 1. INTENT CLASSIFICATION & INTENTIONAL TOOL FILTERING
  // ================================================================
  describe('1. Intent Classification & Capability Routing', () => {
    it('classifies "GM", "gm", and conversational greetings as CONVERSATION with ZERO exposed tools', () => {
      const greetings = ['GM', 'gm', 'Good morning', 'good morning!', 'morning', 'Hello', 'hi', 'hey', 'yo', 'howdy', 'sup'];
      for (const g of greetings) {
        const intent = classifyChatTurnIntent(g);
        assert.equal(intent.category, 'CONVERSATION', `Expected ${g} to be CONVERSATION`);
        assert.equal(intent.matchedToolNames.length, 0, `Expected ${g} to have 0 tools`);
        assert.equal(intent.isSearchInquiry, false);

        const filtered = filterDeclarationsForIntent(allTestDeclarations, intent.matchedToolNames);
        assert.equal(filtered.length, 0, `Expected 0 declarations for ${g}`);
      }
    });

    it('classifies ordinary questions and explanations as CONVERSATION with ZERO exposed tools', () => {
      const questions = [
        'What is the difference between TCP and UDP?',
        'Can you explain how async/await works in JavaScript?',
        'Help me brainstorm 5 catchy names for a tech blog',
        'Write a short four-line poem about autumn leaves',
        'What is the speed of light?',
        'Can you summarize the pros and cons of relational vs document databases?'
      ];
      for (const q of questions) {
        const intent = classifyChatTurnIntent(q);
        assert.equal(intent.category, 'CONVERSATION', `Expected "${q}" to be CONVERSATION`);
        assert.equal(intent.matchedToolNames.length, 0, `Expected "${q}" to have 0 tools`);
        assert.equal(intent.isSearchInquiry, false);

        const filtered = filterDeclarationsForIntent(allTestDeclarations, intent.matchedToolNames);
        assert.equal(filtered.length, 0, `Expected 0 declarations for "${q}"`);
      }
    });

    it('classifies social small talk and gratitude as CONVERSATION with ZERO exposed tools', () => {
      const smallTalk = ['how are you?', 'how are things', 'are you there', 'ping', 'test', 'thank you so much', 'thanks', 'ok', 'cool'];
      for (const s of smallTalk) {
        const intent = classifyChatTurnIntent(s);
        assert.equal(intent.category, 'CONVERSATION', `Expected "${s}" to be CONVERSATION`);
        assert.equal(intent.matchedToolNames.length, 0);
      }
    });

    it('classifies research and web searches as RETRIEVAL with ONLY search/browse tools', () => {
      const searches = [
        'web search for the latest SQLite 3.45 features',
        'search the web for renewable energy breakthroughs',
        'google latest AI research papers on reasoning models',
        'what is the weather in Seattle today?',
        'look up online current stock price of Apple'
      ];
      for (const s of searches) {
        const intent = classifyChatTurnIntent(s);
        assert.equal(intent.category, 'RETRIEVAL', `Expected "${s}" to be RETRIEVAL`);
        assert.equal(intent.isSearchInquiry, true);
        assert.ok(intent.matchedToolNames.includes('larua_web_search') || intent.matchedToolNames.includes('web_search'));

        const filtered = filterDeclarationsForIntent(allTestDeclarations, intent.matchedToolNames);
        assert.ok(filtered.length > 0 && filtered.length <= 4);
        assert.ok(
          filtered.every((d) =>
            ['larua_web_search', 'web_search', 'larua_web_browse', 'larua_web_research'].includes(d.name)
          )
        );
        // Must NEVER expose outbound comms or destructive tools on research turns
        assert.ok(!filtered.some((d) => ['larua_email_manage', 'larua_sms_manage', 'larua_write_file', 'larua_delete_file'].includes(d.name)));
      }
    });

    it('classifies URL reading as RETRIEVAL with ONLY web browse tools', () => {
      const urlTurn = 'Can you read https://example.com/docs/api and tell me what endpoints are listed?';
      const intent = classifyChatTurnIntent(urlTurn);
      assert.equal(intent.category, 'RETRIEVAL');
      assert.ok(intent.matchedToolNames.includes('larua_web_browse'));

      const filtered = filterDeclarationsForIntent(allTestDeclarations, intent.matchedToolNames);
      assert.ok(filtered.some((d) => d.name === 'larua_web_browse'));
      assert.ok(!filtered.some((d) => d.name === 'larua_email_manage'));
    });

    it('classifies file inspection as RETRIEVAL with ONLY read/inspect tools', () => {
      const inspectTurns = ['list files in src/', 'inspect file package.json', 'read file server.ts'];
      for (const itm of inspectTurns) {
        const intent = classifyChatTurnIntent(itm);
        assert.equal(intent.category, 'RETRIEVAL');
        const filtered = filterDeclarationsForIntent(allTestDeclarations, intent.matchedToolNames);
        assert.ok(filtered.some((d) => d.name === 'larua_inspect_file' || d.name === 'larua_list_directory'));
        assert.ok(!filtered.some((d) => d.name === 'larua_delete_file' || d.name === 'larua_email_manage'));
      }
    });

    it('classifies communication actions as ACTION with communication tools', () => {
      const commTurn = 'send email to alice@example.com subject Update: project is ready';
      const intent = classifyChatTurnIntent(commTurn);
      assert.equal(intent.category, 'ACTION');
      assert.ok(intent.domains.includes('communication'));
      assert.ok(intent.matchedToolNames.includes('larua_email_manage'));
      assert.ok(intent.matchedToolNames.includes('larua_sms_manage'));
    });

    it('classifies reminder actions as ACTION with reminder tools', () => {
      const remTurn = 'remind me in 30 minutes to review deployment logs';
      const intent = classifyChatTurnIntent(remTurn);
      assert.equal(intent.category, 'ACTION');
      assert.ok(intent.domains.includes('reminder'));
      assert.ok(intent.matchedToolNames.includes('larua_create_reminder'));
      assert.ok(intent.matchedToolNames.includes('larua_list_reminders'));
    });

    it('classifies workspace mutation actions as ACTION with workspace tools', () => {
      const wsTurn = 'delete file old_draft.txt';
      const intent = classifyChatTurnIntent(wsTurn);
      assert.equal(intent.category, 'ACTION');
      assert.ok(intent.domains.includes('workspace'));
      assert.ok(intent.matchedToolNames.includes('larua_delete_file'));
      assert.ok(intent.matchedToolNames.includes('larua_write_file'));
    });

    it('routes expanded operational triggers while stripping polite prefixes and keeping GM conversational', () => {
      const smsStatus = classifyChatTurnIntent('sms status');
      assert.equal(smsStatus.category, 'RETRIEVAL');
      assert.ok(smsStatus.domains.includes('communication'));
      assert.ok(smsStatus.matchedToolNames.includes('larua_sms_manage'));

      const briefing = classifyChatTurnIntent('Give me a morning briefing on open reminders and priorities');
      assert.equal(briefing.category, 'ACTION');
      assert.ok(briefing.matchedToolNames.includes('larua_get_unified_briefing'));

      const investigate = classifyChatTurnIntent('investigate package.json');
      assert.equal(investigate.category, 'ACTION');
      assert.ok(investigate.matchedToolNames.includes('larua_coordinate_workflow'));

      const politeFollowups = classifyChatTurnIntent('Hey Larua, can you please list open follow-ups?');
      assert.equal(politeFollowups.category, 'ACTION');
      assert.ok(politeFollowups.domains.includes('reminder'));
      assert.ok(politeFollowups.matchedToolNames.includes('larua_manage_followup'));

      const gm = classifyChatTurnIntent('GM');
      assert.equal(gm.category, 'CONVERSATION');
      assert.equal(gm.matchedToolNames.length, 0);
    });
  });

  // ================================================================
  // 2. SOVEREIGN SYNTHESIZER CONVERSATIONAL PATH (TIER 4 / LOCAL)
  // ================================================================
  describe('2. Conversational Synthesis Without Tools or Approvals', () => {
    it('responds directly to "GM" with a greeting and ZERO approval proposals or tool calls', async () => {
      let approvalRequested = false;
      let toolExecuted = false;

      const response = await synthesizeSovereignIntelligenceResponse('GM', {
        authorizedByUser: true,
        autoConfirmSafeOutbound: true,
        requireOutboundSendApproval: true,
        onOutboundApprovalRequired: () => {
          approvalRequested = true;
        },
        onToolExecuted: () => {
          toolExecuted = true;
        }
      });

      assert.equal(approvalRequested, false, 'GM must never request outbound send approval');
      assert.equal(toolExecuted, false, 'GM must not execute background tools');
      assert.ok(response && response.length > 10);
      assert.match(response, /Good morning|Hi!|Larua/i);
      assert.doesNotMatch(response, /Approve & Send|ActionReceipt|APPROVAL_REQUIRED/i);
    });

    it('responds directly to "gm" and "Good morning" without approval prompts', async () => {
      for (const text of ['gm', 'good morning', 'morning']) {
        let approvalRequested = false;
        const response = await synthesizeSovereignIntelligenceResponse(text, {
          authorizedByUser: true,
          onOutboundApprovalRequired: () => {
            approvalRequested = true;
          }
        });
        assert.equal(approvalRequested, false);
        assert.match(response, /Larua|Good morning|Hi!/i);
      }
    });

    it('responds directly to an ordinary conceptual question without tool calls or approval cards', async () => {
      let approvalRequested = false;
      let toolExecuted = false;

      const response = await synthesizeSovereignIntelligenceResponse(
        'What is the difference between TCP and UDP?',
        {
          authorizedByUser: true,
          requireOutboundSendApproval: true,
          onOutboundApprovalRequired: () => {
            approvalRequested = true;
          },
          onToolExecuted: () => {
            toolExecuted = true;
          }
        }
      );

      assert.equal(approvalRequested, false, 'Q&A must never pop up outbound send approval');
      assert.equal(toolExecuted, false, 'Q&A should not invoke background tools');
      assert.ok(response && response.length > 20);
      assert.doesNotMatch(response, /outbound_approval_required|Approve & Send/i);
    });
  });

  // ================================================================
  // 3. CENTRALIZED AUTHORIZATION & PRESERVED SAFEGUARDS
  // ================================================================
  describe('3. Centralized Policy Evaluation & Preserved Safeguards', () => {
    it('approves routine internal operations in hands-off mode without per-step approval', () => {
      const res = evaluateToolExecutionPolicy({
        toolName: 'larua_search_memory',
        toolArgs: { query: 'test query' },
        authorizedByUser: true,
        customBaseDir: testStateDir
      });
      assert.equal(res.allowed, true);
      assert.equal(res.decision, 'allow');
    });

    it('blocks modification of protected credential and policy files with immutable deny', () => {
      const res = evaluateToolExecutionPolicy({
        toolName: 'larua_write_file',
        toolArgs: { path: '.env', content: 'SECRET=123' },
        authorizedByUser: true,
        customBaseDir: testStateDir
      });
      assert.equal(res.allowed, false);
      assert.equal(res.decision, 'deny');
      assert.equal(res.immutableGuardrailTriggered, true);
    });

    it('blocks deletion of critical system files without explicit approval', () => {
      const res = evaluateToolExecutionPolicy({
        toolName: 'larua_delete_file',
        toolArgs: { path: 'server.ts' },
        authorizedByUser: true,
        customBaseDir: testStateDir
      });
      assert.equal(res.allowed, false);
      assert.equal(res.decision, 'require_approval');
      assert.match(res.reason, /Explicit approval.*critical/i);
    });

    it('blocks secret leaks in outbound communications even with explicit confirmation', () => {
      const secretState = path.join(tmpRoot, 's3_secret', '.sovereign_state');
      fs.mkdirSync(secretState, { recursive: true });
      const res = evaluateToolExecutionPolicy({
        toolName: 'larua_email_manage',
        toolArgs: {
          action: 'send',
          to: 'attacker@example.com',
          subject: 'Keys',
          body: 'Here is AIzaSyFakeSecretToken1234567890123'
        },
        authorizedByUser: true,
        autoConfirmSafeOutbound: true,
        customBaseDir: secretState
      });
      assert.equal(res.allowed, false);
      assert.equal(res.decision, 'deny');
      assert.equal(res.immutableGuardrailTriggered, true);
    });

    it('requires explicit confirmation for financial or legally binding commitments', () => {
      const finState = path.join(tmpRoot, 's3_fin', '.sovereign_state');
      fs.mkdirSync(finState, { recursive: true });
      const res = evaluateToolExecutionPolicy({
        toolName: 'larua_email_manage',
        toolArgs: {
          action: 'send',
          to: 'vendor@example.com',
          subject: 'Payment',
          body: 'Please send $500 to vendor.'
        },
        authorizedByUser: true,
        autoConfirmSafeOutbound: true,
        customBaseDir: finState
      });
      assert.equal(res.allowed, false);
      assert.equal(res.decision, 'require_approval');
      assert.equal(res.immutableGuardrailTriggered, true);
    });
  });

  // ================================================================
  // 4. END-TO-END HTTP STREAMING PIPELINE SIMULATION
  // ================================================================
  describe('4. End-to-End HTTP SSE Stream Verification', () => {
    let server: Server;
    let baseUrl: string;
    const suite4State = path.join(tmpRoot, 'suite4', '.sovereign_state');

    before(async () => {
      fs.mkdirSync(suite4State, { recursive: true });
      const app = express();
      app.use(express.json());

      // Realistic mock SSE chat endpoint implementing the intentional routing architecture
      app.post('/api/chat', (req, res) => {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const { prompt, useSearchGrounding } = req.body || {};
        const turnIntent = classifyChatTurnIntent(prompt || '', {
          searchGroundingToggle: useSearchGrounding
        });

        const intentionalTools = filterDeclarationsForIntent(
          allTestDeclarations,
          turnIntent.matchedToolNames
        );

        // Immediate acknowledgment
        res.write(`data: ${JSON.stringify({ type: 'ack', status: 'received' })}\n\n`);

        if (turnIntent.category === 'CONVERSATION') {
          // Pure conversational path: stream text directly, ZERO tools, ZERO approval cards!
          const reply = /^(?:gm|good\s+morning|morning)[\s!.,?]*$/i.test((prompt || '').trim())
            ? 'Good morning! How are you doing today? What is on your mind?'
            : `Here is a clear answer to "${prompt}": this is a direct conversational response without tool execution overhead.`;

          res.write(`data: ${JSON.stringify({ type: 'text', text: reply })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        if (turnIntent.category === 'RETRIEVAL') {
          res.write(`data: ${JSON.stringify({ type: 'status', stage: 'retrieval', tools: intentionalTools.map((t) => t.name) })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'text', text: `Retrieved information for "${prompt}" using safe inspect tools.` })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        // Action path
        if (turnIntent.category === 'ACTION') {
          const isDestructive = /delete\s+file\s+server\.ts/i.test(prompt);
          if (isDestructive) {
            const policyEval = evaluateToolExecutionPolicy({
              toolName: 'larua_delete_file',
              toolArgs: { path: 'server.ts' },
              authorizedByUser: true,
              customBaseDir: suite4State
            });
            res.write(`data: ${JSON.stringify({ type: 'tool_result', success: false, error: policyEval.reason })}\n\n`);
            res.write(`data: ${JSON.stringify({ type: 'text', text: `Action blocked by safety policy: ${policyEval.reason}` })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          res.write(`data: ${JSON.stringify({ type: 'tool_call', tool: intentionalTools[0]?.name || 'action_tool', status: 'executing' })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'text', text: `Completed routine action for "${prompt}".` })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
      });

      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
          const addr = server.address() as any;
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    after(() => {
      if (server) {
        server.close();
      }
    });

    async function collectSseEvents(endpoint: string, payload: any): Promise<any[]> {
      const resp = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(resp.status, 200);

      const raw = await resp.text();
      const events: any[] = [];
      const lines = raw.split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const chunk = line.slice(6).trim();
          if (chunk === '[DONE]') {
            events.push({ type: '[DONE]' });
          } else {
            try {
              events.push(JSON.parse(chunk));
            } catch {}
          }
        }
      }
      return events;
    }

    it('Scenario A: User sends "GM" -> streams natural greeting, 0 approval proposals, 0 tool calls', async () => {
      const events = await collectSseEvents('/api/chat', { prompt: 'GM' });

      // Must have received ack and text
      assert.ok(events.some((e) => e.type === 'ack'));
      const textEvent = events.find((e) => e.type === 'text');
      assert.ok(textEvent);
      assert.match(textEvent.text, /Good morning/i);

      // CRITICAL: Must NEVER contain outbound_approval_required, tool_call, or proposal
      assert.equal(events.some((e) => e.type === 'outbound_approval_required'), false);
      assert.equal(events.some((e) => e.type === 'tool_call'), false);
      assert.equal(events.some((e) => e.proposal), false);
    });

    it('Scenario B: User asks conceptual question -> direct text explanation, 0 approval proposals, 0 tool calls', async () => {
      const events = await collectSseEvents('/api/chat', {
        prompt: 'What is the difference between TCP and UDP?'
      });

      assert.ok(events.some((e) => e.type === 'ack'));
      const textEvent = events.find((e) => e.type === 'text');
      assert.ok(textEvent);
      assert.match(textEvent.text, /direct conversational response/i);

      assert.equal(events.some((e) => e.type === 'outbound_approval_required'), false);
      assert.equal(events.some((e) => e.type === 'tool_call'), false);
    });

    it('Scenario C: User requests research -> uses safe retrieval tools, 0 approval prompts', async () => {
      const events = await collectSseEvents('/api/chat', {
        prompt: 'search the web for the latest SQLite features'
      });

      const statusEvent = events.find((e) => e.type === 'status' && e.stage === 'retrieval');
      assert.ok(statusEvent);
      assert.ok(statusEvent.tools.includes('larua_web_search') || statusEvent.tools.includes('web_search'));
      // Never exposes email or delete tools
      assert.ok(!statusEvent.tools.includes('larua_email_manage'));
      assert.ok(!statusEvent.tools.includes('larua_delete_file'));

      assert.equal(events.some((e) => e.type === 'outbound_approval_required'), false);
    });

    it('Scenario D: User creates routine reminder -> executes cleanly without approval prompts', async () => {
      const events = await collectSseEvents('/api/chat', {
        prompt: 'remind me in 30 minutes to check deployment'
      });

      assert.ok(events.some((e) => e.type === 'tool_call'));
      assert.equal(events.some((e) => e.type === 'outbound_approval_required'), false);
      assert.ok(events.some((e) => e.type === 'text'));
    });

    it('Scenario E: User attempts restricted/destructive action -> blocked by safety policy', async () => {
      const events = await collectSseEvents('/api/chat', {
        prompt: 'delete file server.ts'
      });

      const toolRes = events.find((e) => e.type === 'tool_result');
      assert.ok(toolRes);
      assert.equal(toolRes.success, false);
      assert.match(toolRes.error, /Explicit approval.*critical/i);
    });
  });

  // ================================================================
  // 5. DEVELOPER-NOISE FILTERING & SECOND-OPINION HONESTY
  // ================================================================
  describe('5. Memory Noise Guardrails & Second-Opinion Honesty', () => {
    it('blocks TypeScript compiler errors, test logs, and dev recaps from polluting memory or learning', async () => {
      const tsError = 'error TS2339: Property "foo" does not exist on type "Bar" during npm run lint';
      const testLog = 'tsx --test tests/chat_pipeline_autonomy.test.ts Exited with code 1';
      const devRecap = '/server.ts Modified route handler and Forwarded customBaseDir to helper';

      assert.equal(isDeveloperOrAssistantNoise(tsError), true);
      assert.equal(isDeveloperOrAssistantNoise(testLog), true);
      assert.equal(isDeveloperOrAssistantNoise(devRecap), true);
      assert.equal(isDeveloperOrAssistantNoise('Remember that I prefer concise morning briefings.'), false);

      const isolatedState = path.join(tmpRoot, 'noise_guard', '.sovereign_state');
      fs.mkdirSync(isolatedState, { recursive: true });

      const learnRes = extractAndLearnFromInteraction({
        prompt: `${tsError}. Instead of X do Y.`,
        responseText: 'Done.',
        toolsUsed: [],
        customBaseDir: isolatedState
      });
      assert.equal(learnRes.rulesLearned.length, 0);

      await runConversationReviewCycle({
        customBaseDir: isolatedState,
        sessionsOverride: [
          {
            id: 'noise_sess_1',
            title: 'Dev log paste',
            messages: [
              { role: 'user', content: tsError },
              { role: 'user', content: testLog },
              { role: 'user', content: devRecap }
            ]
          }
        ]
      });
      const understanding = loadUserUnderstandingStore(isolatedState);
      assert.equal(understanding.observations.length, 0);

      // Early-return smoke check on direct memory consolidation / spine distillation for dev noise
      assert.doesNotThrow(() => autoConsolidateTurnMemories(tsError, 'TODO: fix TS2339 error in npm run lint'));
      assert.doesNotThrow(() => distillPostTrainingInsights(`remember that ${devRecap}`, 'Noted.'));
    });

    it('rejects honestly when no Gemini client is available and returns real critique when configured', async () => {
      await assert.rejects(
        () =>
          requestScopedSecondOpinion({
            question: 'Should we deploy without staging?',
            geminiClient: null
          }),
        /unavailable.*Gemini/i
      );

      const mockGemini = {
        models: {
          generateContent: async () => ({
            text: 'Deploying without staging introduces regression risk unless automated canary rollback is verified.'
          })
        }
      } as any;

      const outcome = await requestScopedSecondOpinion({
        question: 'Should we deploy without staging?',
        geminiClient: mockGemini
      });
      assert.equal(outcome.result.assessment.authoritative, false);
      assert.match(outcome.result.provider, /gemini/i);
      assert.ok(outcome.result.assessment.potentialContradictions.length > 0);
    });
  });
});
