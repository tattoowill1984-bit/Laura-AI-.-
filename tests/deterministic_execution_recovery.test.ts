import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.NODE_ENV = 'test';

import {
  resetGeminiQuotaGuard,
  recordGeminiQuotaError
} from '../gemini_quota_guard.js';
import {
  callOpenAiCompatibleEngine
} from '../swappable_engine.js';
import { ensureSixTierOpenMemoryStore } from '../open_memory_store.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import {
  createBoundedTask,
  deleteBoundedTask,
  loadBoundedTasks
} from '../bounded_tasks.js';
import { extractAndTrackFollowUpsFromTurn } from '../assistant_followup_engine.js';
import { executeAutonomousBackgroundPulse } from '../autonomous_executive.js';
import {
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  dispatchCompanionChatTool
} from '../larua_control_bridge.js';

describe('Deterministic Execution During Provider Outages & Tier 3/4 Tool Bridges', () => {
  let tmpBaseDir = '';
  let savedLocalUrl: string | undefined;
  let savedLocalModel: string | undefined;
  const createdTaskIdsToClean: string[] = [];

  beforeEach(() => {
    resetGeminiQuotaGuard();
    savedLocalUrl = process.env.LOCAL_LLM_BASE_URL;
    savedLocalModel = process.env.LOCAL_LLM_MODEL;
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-det-exec-'));
    ensureSixTierOpenMemoryStore(tmpBaseDir);
  });

  afterEach(() => {
    resetGeminiQuotaGuard();
    if (savedLocalUrl === undefined) delete process.env.LOCAL_LLM_BASE_URL;
    else process.env.LOCAL_LLM_BASE_URL = savedLocalUrl;
    if (savedLocalModel === undefined) delete process.env.LOCAL_LLM_MODEL;
    else process.env.LOCAL_LLM_MODEL = savedLocalModel;

    while (createdTaskIdsToClean.length > 0) {
      const id = createdTaskIdsToClean.pop()!;
      try {
        deleteBoundedTask(id);
      } catch {}
    }
    try {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Tier 4 executes "list directory ." and "check health" with real JSON & ActionReceipt during HTTP 429', async () => {
    recordGeminiQuotaError(Object.assign(new Error('HTTP 429 RESOURCE_EXHAUSTED'), { status: 429 }));

    const observedEvents: any[] = [];
    const dirResp = await synthesizeSovereignIntelligenceResponse('list directory .', {
      onToolExecuted: (ev) => observedEvents.push(ev),
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });

    assert.match(dirResp, /Executed deterministically \(Tier 4 Bridge\):.*larua_list_directory/);
    assert.match(dirResp, /ActionReceipt:/);
    assert.match(dirResp, /package\.json/);
    assert.equal(observedEvents.length, 1);
    assert.equal(observedEvents[0].toolName, 'larua_list_directory');
    assert.equal(observedEvents[0].result.success, true);
    assert.ok(observedEvents[0].receipt.id);

    const healthResp = await synthesizeSovereignIntelligenceResponse('check health', {
      onToolExecuted: (ev) => observedEvents.push(ev),
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });

    assert.match(healthResp, /Executed deterministically \(Tier 4 Bridge\):.*larua_get_health/);
    assert.match(healthResp, /ActionReceipt:/);
    assert.match(healthResp, /"status":\s*"operational"/);
    assert.equal(observedEvents.length, 2);
    assert.equal(observedEvents[1].toolName, 'larua_get_health');
    assert.equal(observedEvents[1].result.success, true);
  });

  it('2. Tier 4 inspects workspace files and blocks disallowed shell commands cleanly with failed receipt', async () => {
    const fileResp = await synthesizeSovereignIntelligenceResponse('inspect package.json', {
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.match(fileResp, /Executed deterministically \(Tier 4 Bridge\):.*larua_inspect_file/);
    assert.match(fileResp, /ActionReceipt:/);
    assert.match(fileResp, /"path":\s*"package\.json"/);

    const badCmdResp = await synthesizeSovereignIntelligenceResponse('run command: rm -rf /', {
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.match(badCmdResp, /Deterministic execution halted \(Tier 4 Bridge\):.*larua_run_command/);
    assert.match(badCmdResp, /DISALLOWED_COMMAND/);
  });

  it('3. Tier 4 creates & auto-runs initial step of bounded task via "investigate ..." leaving steps for pulse', async () => {
    const observed: any[] = [];
    const resp = await synthesizeSovereignIntelligenceResponse(
      'investigate package.json',
      {
        onToolExecuted: (ev) => observed.push(ev),
        diagnosticContext: { customBaseDir: tmpBaseDir }
      }
    );

    assert.match(resp, /Executed deterministically \(Tier 4 Bridge\):.*larua_create_bounded_task/);
    assert.match(resp, /ActionReceipt:/);
    const taskId = observed[0]?.result?.data?.id;
    assert.ok(taskId, 'Should create and return bounded task ID');
    createdTaskIdsToClean.push(taskId);

    const stored = loadBoundedTasks(tmpBaseDir).find((t) => t.id === taskId);
    assert.ok(stored, 'Bounded task must be persisted in bounded_tasks.json');
    assert.equal(stored!.stepsExecuted, 1, 'Initial safe step should execute immediately');
    assert.ok(
      stored!.steps.some((s) => s.toolName === 'larua_inspect_file' && s.requiresApproval === false),
      'Target workspace file step should be auto-planned with requiresApproval: false'
    );
    assert.equal(stored!.status, 'pending', 'Remaining safe steps stay pending for 20s executive pulse');

    const runResp = await synthesizeSovereignIntelligenceResponse(`run bounded task ${taskId}`, {
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.match(runResp, /Executed deterministically \(Tier 4 Bridge\):.*larua_run_bounded_task/);
    const reloaded = loadBoundedTasks(tmpBaseDir).find((t) => t.id === taskId);
    assert.equal(reloaded?.status, 'completed');
  });

  it('4. Tier 3 OpenAI-compatible engine executes live tool_calls loop and returns synthesized final answer', async () => {
    let round = 0;
    const seenPayloads: any[] = [];
    const server = http.createServer(async (req, res) => {
      if (req.url === '/v1/chat/completions' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const parsed = JSON.parse(body);
        seenPayloads.push(parsed);
        round++;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (round === 1) {
          assert.ok(Array.isArray(parsed.tools) && parsed.tools.length >= 20, 'Tier 3 must receive tool declarations');
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_oai_1',
                        type: 'function',
                        function: {
                          name: 'larua_get_health',
                          arguments: '{}'
                        }
                      }
                    ]
                  }
                }
              ]
            })
          );
          return;
        }

        const toolMsg = parsed.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_oai_1');
        assert.ok(toolMsg, 'Second OpenAI round must include role="tool" execution output');
        const toolPayload = JSON.parse(toolMsg.content);
        assert.equal(toolPayload.success, true);
        assert.equal(toolPayload.data.status, 'operational');

        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'Verified operational health via Tier 3 tool execution.'
                }
              }
            ]
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address() as { port: number };
    const endpoint = `http://127.0.0.1:${addr.port}/v1`;

    try {
      const openAiTools = [
        ...CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
        ...COMPANION_CHAT_TOOL_DECLARATIONS
      ].map((d: any) => ({
        type: 'function' as const,
        function: { name: d.name, description: d.description, parameters: { type: 'object', properties: {} } }
      }));

      const res = await callOpenAiCompatibleEngine('Check runtime health', 'Test system', {
        localEndpointOverride: endpoint,
        localModelOverride: 'local-tool-model',
        tools: openAiTools,
        executeTool: (call) => dispatchCompanionChatTool(call.name, call.args, { source: 'test_tier3' })
      });

      assert.ok(res);
      assert.equal(res!.text, 'Verified operational health via Tier 3 tool execution.');
      assert.deepEqual(res!.toolsUsed, ['larua_get_health']);
      assert.equal(round, 2);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('5. Widened followUpRegex & AUTO_APPROVED_TOOLS queue non-destructive tasks without stalling on requiresApproval', () => {
    const tracked = extractAndTrackFollowUpsFromTurn(
      'Please inspect server.ts and verify startup config',
      { customBaseDir: tmpBaseDir, autoPlanBoundedTask: true }
    );
    assert.equal(tracked.trackedCommitments.length, 1);
    assert.ok(tracked.linkedTask?.id, 'Direct inspect/verify prompt should auto-plan a linked BoundedTask');
    createdTaskIdsToClean.push(tracked.linkedTask!.id);
    assert.ok(tracked.linkedTask!.steps.every((s) => s.requiresApproval === false));

    const customTask = createBoundedTask({
      objective: 'Mixed auto and gated test',
      maxSteps: 3,
      steps: [
        { title: 'Safe health read', toolName: 'larua_get_health' },
        { title: 'Destructive delete remains gated', toolName: 'larua_delete_file', toolArgs: { path: 'x.txt' } }
      ]
    });
    createdTaskIdsToClean.push(customTask.id);
    assert.equal(customTask.steps[0].requiresApproval, false);
    assert.equal(customTask.steps[1].requiresApproval, true);
  });

  it('6. Autonomous pulse Stage 5 runs scanAndAnticipateTasks and advances pending safe bounded task without an LLM', async () => {
    const pendingTask = createBoundedTask({
      objective: 'Audit workspace diagnostics readiness',
      maxSteps: 2,
      customBaseDir: tmpBaseDir,
      steps: [
        { title: 'Check health', toolName: 'larua_get_health' },
        { title: 'Check diagnostics', toolName: 'larua_get_diagnostics' }
      ]
    });

    const cycle = await executeAutonomousBackgroundPulse('autonomous_background_pulse', null, {
      customBaseDir: tmpBaseDir
    });
    assert.ok(cycle.proactiveTasksCount >= 1, 'Pulse should execute pending bounded/proactive work without Gemini');
    const updatedTask = loadBoundedTasks(tmpBaseDir).find((t) => t.id === pendingTask.id);
    assert.ok(updatedTask && updatedTask.stepsExecuted >= 1, 'Executive pulse should advance bounded task step');
  });
});
