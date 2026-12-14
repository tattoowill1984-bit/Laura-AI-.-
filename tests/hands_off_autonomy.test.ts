import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.NODE_ENV = 'test';

import {
  evaluateToolExecutionPolicy,
  isDestructiveWorkspaceMutation,
  loadStandingPermissionPolicy
} from '../permission_policy_evaluator.js';
import {
  createBoundedTask,
  runBoundedTaskUntilBoundary
} from '../bounded_tasks.js';
import {
  clearModelCooldown,
  getModelCooldownRemainingSec,
  isModelInCooldown,
  recordModelFailureCooldown,
  resetGeminiQuotaGuard
} from '../gemini_quota_guard.js';
import {
  executeGeminiStreamingTurn,
  executeSwappableReasoningTurn,
  normalizeLegacyEngineId,
  resolveGeminiCandidateModels
} from '../swappable_engine.js';
import { loadLlmConnectionState } from '../llm_connection_manager.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import {
  pollTelegramUpdates,
  processTelegramWebhookUpdate,
  saveTelegramConfig
} from '../telegram_bridge.js';
import {
  getCommunicationProviderStatus,
  sendSmsMessage
} from '../communications_engine.js';
import {
  completePairing,
  generatePairingSession
} from '../android_companion_bridge.js';
import {
  createCommitment,
  executeFollowThroughCycle,
  extractAndTrackFollowUpsFromTurn,
  loadFollowUpStore
} from '../assistant_followup_engine.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

describe('LARUA Hands-Off Autonomy, Routing, Multimodal & Comms Realignment', () => {
  let tmpRoot = '';
  let tmpBaseDir = '';
  const origEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-realign-'));
    tmpBaseDir = path.join(tmpRoot, '.sovereign_state');
    fs.mkdirSync(tmpBaseDir, { recursive: true });
    resetGeminiQuotaGuard();
    clearModelCooldown();

    for (const key of [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'LOCAL_LLM_BASE_URL',
      'LOCAL_LLM_MODEL',
      'LOCAL_LLM_API_KEY',
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_DEFAULT_CHAT_ID',
      'TELEGRAM_ALLOWED_CHAT_IDS',
      'LARUA_PREFER_TELEGRAM',
      'LARUA_GAS_RELAY_URL',
      'LARUA_GAS_RELAY_SECRET',
      'LARUA_OWNER_PHONE_NUMBER'
    ]) {
      origEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    resetGeminiQuotaGuard();
    clearModelCooldown();
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  });

  it('auto-approves routine workspace/internal actions in hands-off mode while gating destructive deletions and unconfirmed external sends', () => {
    const policy = loadStandingPermissionPolicy(tmpBaseDir);
    assert.equal(policy.handsOffMode, true);
    assert.equal(policy.tiers.autonomousInternal, true);
    assert.equal(policy.tiers.ownerAuthorizedWorkspace, true);
    assert.equal(policy.tiers.explicitApprovalExternalSends, true);

    for (const toolName of [
      'larua_search_memory',
      'larua_inspect_file',
      'larua_list_directory',
      'larua_create_reminder',
      'larua_plan_logistics',
      'larua_get_diagnostics',
      'larua_write_file'
    ]) {
      const res = evaluateToolExecutionPolicy({
        toolName,
        toolArgs: toolName === 'larua_write_file' ? { path: 'notes/demo.txt', content: 'hi' } : {},
        authorizedByUser: false,
        customBaseDir: tmpBaseDir
      });
      assert.equal(res.decision, 'allow', `${toolName} should be allowed without confirmation`);
    }

    assert.equal(isDestructiveWorkspaceMutation('larua_delete_file'), true);
    assert.equal(isDestructiveWorkspaceMutation('larua_run_command', { command: 'rm -rf ./tmp' }), true);
    assert.equal(isDestructiveWorkspaceMutation('larua_write_file', { path: 'a.txt' }), false);

    // Unconfirmed external send must still require explicit approval
    const emailUnconfirmed = evaluateToolExecutionPolicy({
      toolName: 'larua_email_manage',
      toolArgs: { action: 'send', to: 'alex@example.com', subject: 'Hello', body: 'Status update' },
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(emailUnconfirmed.decision, 'require_approval');

    // Secret disclosure in outbound email/SMS must be denied by immutable guardrail
    const secretSend = evaluateToolExecutionPolicy({
      toolName: 'larua_email_manage',
      toolArgs: {
        action: 'send',
        to: 'alex@example.com',
        subject: 'Keys',
        body: 'Here is AIzaSyDummySecretValueForTesting123456',
        confirmedExactParams: true
      },
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(secretSend.decision, 'deny');

    // Planned non-destructive task auto-approves its routine inspection/planning steps
    const plannedTask = createBoundedTask({
      objective: 'Inspect workspace package.json and organize project plan notes',
      maxSteps: 4,
      customBaseDir: tmpBaseDir,
      skipQueueWake: true
    });
    assert.ok(plannedTask.steps.length >= 2);
    assert.equal(plannedTask.steps.every((s) => s.requiresApproval === false), true);
    assert.equal(plannedTask.lifecycleState, 'authorized');
  });

  it('tracks TaskExecutionLifecycleState cleanly and never fabricates executed receipts on failed steps', async () => {
    fs.writeFileSync(path.join(tmpRoot, 'notes.md'), '# Sovereign Plan\nAll systems go.\n', 'utf8');

    const okTask = createBoundedTask({
      objective: 'Read notes.md and write outcome summary',
      maxSteps: 3,
      steps: [
        { title: 'Inspect notes.md', toolName: 'larua_inspect_file', toolArgs: { path: 'notes.md' } },
        { title: 'Write deliverable note', toolName: 'larua_write_file', toolArgs: { path: 'out.md', content: 'Verified notes.' } },
        { title: 'Synthesize task outcome', toolName: 'larua_synthesize_task', toolArgs: { objective: 'Read notes.md' } }
      ],
      customBaseDir: tmpBaseDir,
      skipQueueWake: true
    });

    assert.equal(okTask.lifecycleState, 'authorized');
    const okRun = await runBoundedTaskUntilBoundary(okTask.id, {
      authorizedByUser: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(okRun.task.status, 'completed');
    assert.equal(okRun.task.lifecycleState, 'completed');
    assert.equal(okRun.task.steps.every((s) => s.lifecycleState === 'completed'), true);
    assert.equal(okRun.receipts.every((r) => r.outcome === 'executed'), true);
    assert.equal(fs.readFileSync(path.join(tmpRoot, 'out.md'), 'utf8'), 'Verified notes.');

    // Missing file step must fail cleanly and record a 'failed' receipt (never 'executed')
    const failTask = createBoundedTask({
      objective: 'Inspect missing file',
      maxSteps: 2,
      steps: [
        { title: 'Inspect nonexistent.txt', toolName: 'larua_inspect_file', toolArgs: { path: 'nonexistent.txt' } },
        { title: 'Synthesize outcome', toolName: 'larua_synthesize_task', toolArgs: { objective: 'Inspect' } }
      ],
      customBaseDir: tmpBaseDir,
      skipQueueWake: true
    });

    const failRun = await runBoundedTaskUntilBoundary(failTask.id, {
      authorizedByUser: false,
      customBaseDir: tmpBaseDir
    });
    assert.equal(failRun.task.status, 'failed');
    assert.equal(failRun.task.lifecycleState, 'failed');
    assert.equal(failRun.task.steps[0].lifecycleState, 'failed');
    assert.equal(failRun.receipts.length, 1);
    assert.equal(failRun.receipts[0].outcome, 'failed');
  });

  it('routes Gemini via gemini-3.5-flash-lite, migrates 3.1 configs, honors per-model cooldowns, and keeps Tier 4 honest on images', async () => {
    assert.equal(normalizeLegacyEngineId('gemini-3.1-flash-lite'), 'gemini-3.5-flash-lite');

    const candidates = resolveGeminiCandidateModels({
      activeEngineProfile: 'gemini-3.5-flash-lite',
      requestedEngineId: 'gemini-3.1-flash-lite',
      fallbackOrder: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as any
    });
    assert.ok(candidates.includes('gemini-3.5-flash-lite'));
    assert.equal(candidates.includes('gemini-3.1-flash-lite'), false);

    // Persisted legacy config file must migrate transparently on load
    fs.writeFileSync(
      path.join(tmpBaseDir, 'llm_connections.json'),
      JSON.stringify({
        activeEngineId: 'gemini-3.1-flash-lite',
        activeModelName: 'gemini-3.1-flash-lite',
        activeCandidateId: 'cloud:gemini-3.1-flash-lite',
        fallbackOrder: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite', 'deterministic-manifest-engine'],
        autoFallbackEnabled: true
      }),
      'utf8'
    );
    const loadedConn = loadLlmConnectionState(tmpBaseDir);
    assert.equal(loadedConn.activeEngineId, 'gemini-3.5-flash-lite');
    assert.equal(loadedConn.activeModelName, 'gemini-3.5-flash-lite');
    assert.ok(loadedConn.fallbackOrder.includes('gemini-3.5-flash-lite'));
    assert.equal(loadedConn.fallbackOrder.includes('gemini-3.1-flash-lite' as any), false);

    // Per-model cooldown skips cooled model without blocking healthy fallback model
    recordModelFailureCooldown('gemini-4-hydrogen', {
      category: 'temporary_outage',
      httpStatus: 503,
      provider: 'Google Gemini',
      model: 'gemini-4-hydrogen',
      summary: 'High demand 503',
      retryable: true
    });
    assert.equal(isModelInCooldown('gemini-4-hydrogen'), true);
    assert.ok(getModelCooldownRemainingSec('gemini-4-hydrogen') > 0);
    assert.equal(isModelInCooldown('gemini-3.5-flash-lite'), false);

    const attemptedModels: string[] = [];
    const mockAi: any = {
      models: {
        generateContentStream: async ({ model }: { model: string }) => {
          attemptedModels.push(model);
          return (async function* () {
            yield { text: 'Served by healthy fallback flash-lite.' };
          })();
        }
      }
    };

    const streamRes = await executeGeminiStreamingTurn({
      ai: mockAi,
      candidateModels: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'],
      baseContents: [{ role: 'user', parts: [{ text: 'Ping' }] }],
      systemInstruction: 'Be helpful.',
      temperature: 0.2,
      thinkingLevel: 'LOW' as any,
      isSearchInquiry: false,
      tools: [],
      executeTool: async () => ({ success: true, data: {} })
    });
    assert.equal(streamRes.streamedSuccessfully, true);
    assert.equal(streamRes.successfulEngine, 'gemini-3.5-flash-lite');
    assert.deepEqual(attemptedModels, ['gemini-3.5-flash-lite']);

    clearModelCooldown('gemini-4-hydrogen');
    assert.equal(isModelInCooldown('gemini-4-hydrogen'), false);

    // Tier 4 offline synthesis must explicitly declare Visual Limitation for PNG images
    const offlineImageReply = await synthesizeSovereignIntelligenceResponse('Describe this image', {
      attachments: [
        {
          name: 'pixel.png',
          mimeType: 'image/png',
          data: TINY_PNG_BASE64,
          size: Buffer.from(TINY_PNG_BASE64, 'base64').length
        }
      ],
      diagnosticContext: { customBaseDir: tmpBaseDir }
    });
    assert.match(offlineImageReply, /Visual Limitation:/i);
    assert.match(offlineImageReply, /cannot inspect image pixels directly/i);
  });

  it('forwards image attachments to both Gemini inlineData and local OpenAI-compatible image_url endpoints', async () => {
    let capturedGeminiContents: any = null;
    const mockGeminiClient: any = {
      models: {
        generateContent: async (req: any) => {
          capturedGeminiContents = req.contents;
          return { text: 'Observed 1x1 PNG image via inlineData.' };
        }
      }
    };

    const gemTurn = await executeSwappableReasoningTurn({
      prompt: 'What is in this screenshot?',
      engineId: 'gemini-4-hydrogen',
      geminiClient: mockGeminiClient,
      customBaseDir: tmpBaseDir,
      attachments: [
        {
          name: 'shot.png',
          mimeType: 'image/png',
          data: `data:image/png;base64,${TINY_PNG_BASE64}`
        }
      ]
    });
    assert.equal(gemTurn.engineId, 'gemini-4-hydrogen');
    assert.match(gemTurn.responseText, /inlineData/);
    assert.ok(Array.isArray(capturedGeminiContents));
    const userMsgParts = capturedGeminiContents[capturedGeminiContents.length - 1].parts;
    const inlinePart = userMsgParts.find((p: any) => p.inlineData);
    assert.equal(inlinePart?.inlineData?.mimeType, 'image/png');
    assert.equal(inlinePart?.inlineData?.data, TINY_PNG_BASE64);

    // Also verify real HTTP OpenAI-compatible image_url forwarding
    let receivedOpenAiBody: any = null;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        receivedOpenAiBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Local vision model saw image_url.' } }]
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address() as any;
      const localTurn = await executeSwappableReasoningTurn({
        prompt: 'Inspect local image',
        engineId: 'local-openai-compatible',
        localEndpointOverride: `http://127.0.0.1:${addr.port}/v1`,
        localModelOverride: 'llava-v1.6',
        customBaseDir: tmpBaseDir,
        allowFallback: false,
        attachments: [
          {
            name: 'shot.png',
            mimeType: 'image/png',
            data: TINY_PNG_BASE64
          }
        ]
      });
      assert.equal(localTurn.engineId, 'local-openai-compatible');
      assert.match(localTurn.responseText, /image_url/);
      const lastMsg = receivedOpenAiBody.messages[receivedOpenAiBody.messages.length - 1];
      assert.ok(Array.isArray(lastMsg.content));
      assert.equal(lastMsg.content[1].type, 'image_url');
      assert.equal(lastMsg.content[1].image_url.url, `data:image/png;base64,${TINY_PNG_BASE64}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('downloads Telegram inbound photos and image documents via polling & webhooks while rejecting path traversal', async () => {
    saveTelegramConfig(
      {
        botToken: '123456:ABC-DEF-telegram-test-token',
        defaultChatId: '555111222',
        allowedChatIds: ['555111222']
      },
      tmpBaseDir
    );

    const pngBytes = Buffer.from(TINY_PNG_BASE64, 'base64');
    const mockFetch: typeof fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes('/getUpdates')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              {
                update_id: 101,
                message: {
                  message_id: 11,
                  chat: { id: 555111222 },
                  from: { id: 555111222, first_name: 'Owner' },
                  date: 1730000000,
                  caption: 'Check this photo',
                  photo: [
                    { file_id: 'small_id', file_size: 40 },
                    { file_id: 'large_id', file_size: 80 }
                  ]
                }
              },
              {
                update_id: 102,
                message: {
                  message_id: 12,
                  chat: { id: 555111222 },
                  from: { id: 555111222, first_name: 'Owner' },
                  date: 1730000001,
                  photo: [{ file_id: 'traversal_id', file_size: 50 }]
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/getFile') && url.includes('file_id=large_id')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { file_id: 'large_id', file_path: 'photos/file_42.png', file_size: pngBytes.length }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/getFile') && url.includes('file_id=traversal_id')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { file_id: 'traversal_id', file_path: '../../etc/passwd.png', file_size: 20 }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/getFile') && url.includes('file_id=doc_img_id')) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { file_id: 'doc_img_id', file_path: 'documents/diagram.png', file_size: pngBytes.length }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/file/bot') && (url.includes('photos/file_42.png') || url.includes('documents/diagram.png'))) {
        return new Response(pngBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Content-Length': String(pngBytes.length) }
        });
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const polled = await pollTelegramUpdates({
      fetchImpl: mockFetch,
      customBaseDir: tmpBaseDir
    });
    assert.equal(polled.ok, true);
    assert.equal(polled.received.length, 2);

    // Update 101: picked largest photo + caption
    assert.equal(polled.received[0].text, 'Check this photo');
    assert.equal(polled.received[0].attachments?.length, 1);
    assert.equal(polled.received[0].attachments?.[0].mimeType, 'image/png');
    assert.equal(polled.received[0].attachments?.[0].data, TINY_PNG_BASE64);

    // Update 102: traversal path rejected safely without downloading external file
    assert.equal(polled.received[1].attachments, undefined);
    assert.match(polled.received[1].text, /downloading it failed/i);

    // Webhook: image document without text
    const webhookRes = await processTelegramWebhookUpdate(
      {
        update_id: 103,
        message: {
          message_id: 13,
          chat: { id: 555111222 },
          from: { id: 555111222, first_name: 'Owner' },
          date: 1730000002,
          document: {
            file_id: 'doc_img_id',
            file_name: 'diagram.png',
            mime_type: 'image/png'
          }
        }
      },
      { fetchImpl: mockFetch, customBaseDir: tmpBaseDir }
    );
    assert.equal(webhookRes.accepted, true);
    assert.equal(webhookRes.inbound?.attachments?.length, 1);
    assert.equal(webhookRes.inbound?.attachments?.[0].name, 'diagram.png');
    assert.equal(webhookRes.inbound?.attachments?.[0].data, TINY_PNG_BASE64);
  });

  it('removes Twilio completely and routes messaging strictly through Android Companion or Telegram/GAS', async () => {
    const unconfiguredStatus = getCommunicationProviderStatus(tmpBaseDir);
    assert.equal(unconfiguredStatus.sms.provider, 'none');
    assert.equal(unconfiguredStatus.sms.configured, false);
    assert.equal('hasAccountSid' in (unconfiguredStatus.sms as any), false);
    assert.equal('fromNumberMasked' in (unconfiguredStatus.sms as any), false);

    const failSms = await sendSmsMessage({
      to: '+15550001234',
      body: 'Hello test',
      authorizedByUser: true,
      explicitUserRequest: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(failSms.success, false);
    assert.equal(failSms.errorCode, 'UNCONFIGURED_SMS_PROVIDER');

    // Pair an Android phone and verify routing transitions to android_companion cleanly
    const pairing = generatePairingSession({ name: 'Pixel Phone', phoneNumber: '+15559990001' }, tmpBaseDir);
    completePairing(
      { pin: pairing.pin, deviceName: 'Pixel Phone', phoneNumber: '+15559990001' },
      tmpBaseDir
    );

    const pairedStatus = getCommunicationProviderStatus(tmpBaseDir);
    assert.equal(pairedStatus.sms.provider, 'android_companion');
    assert.equal(pairedStatus.sms.configured, true);
    assert.equal(pairedStatus.sms.androidPairedCount, 1);

    const queuedSms = await sendSmsMessage({
      to: '+15550001234',
      body: 'On my way now',
      authorizedByUser: true,
      explicitUserRequest: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(queuedSms.success, true);
    assert.equal(queuedSms.executionPath, 'android_companion');
    assert.equal(queuedSms.status, 'queued');
    assert.equal(queuedSms.deliveryVerified, false);
  });

  it('deduplicates follow-up commitment notices across repeated follow-through cycles', async () => {
    const pastIso = new Date(Date.now() - 120_000).toISOString();
    const { commitment } = createCommitment(
      {
        title: 'Monitor API outage recovery',
        details: 'Check status cleanly without flooding notices',
        checkStrategy: 'memory_and_workspace',
        nextCheckAt: pastIso
      },
      tmpBaseDir
    );

    await executeFollowThroughCycle({
      customBaseDir: tmpBaseDir,
      isAutonomousRunning: true,
      skipBoundedTasks: true
    });

    // Simulate nextCheckAt elapsing again for a repeated check on the active commitment
    const storeAfterFirst = loadFollowUpStore(tmpBaseDir);
    const tracked = storeAfterFirst.commitments.find((c) => c.id === commitment.id)!;
    tracked.nextCheckAt = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(path.join(tmpBaseDir, 'assistant_followups.json'), JSON.stringify(storeAfterFirst, null, 2), 'utf8');

    const secondPass = await executeFollowThroughCycle({
      customBaseDir: tmpBaseDir,
      isAutonomousRunning: true,
      skipBoundedTasks: true
    });

    const finalStore = loadFollowUpStore(tmpBaseDir);
    const commitmentNotices = finalStore.notices.filter((n) => n.linkedEntityId === commitment.id);
    assert.equal(commitmentNotices.length, 1);
    assert.equal(secondPass.newlyCreatedNotices.filter((n) => n.linkedEntityId === commitment.id).length, 0);
  });

  it('casual conversation turns do not auto-plan bounded tasks or spawn approval-gated background steps', () => {
    // Ordinary conversational turn with autoPlanBoundedTask: false (default for chat turns)
    const chatTurn = extractAndTrackFollowUpsFromTurn(
      'Can you check my schedule and remind me to call Georgie later today?',
      { customBaseDir: tmpBaseDir, autoPlanBoundedTask: false }
    );
    assert.equal(chatTurn.linkedTask, undefined, 'Casual chat turn must never auto-plan a linked BoundedTask');
    
    // An explicit task command with autoPlanBoundedTask: true plans a task cleanly
    const explicitTask = extractAndTrackFollowUpsFromTurn(
      'Start a background task to inspect server logs and verify database connections',
      { customBaseDir: tmpBaseDir, autoPlanBoundedTask: true }
    );
    assert.ok(explicitTask.linkedTask?.id, 'Explicit background task command should plan a linked BoundedTask');
  });

  it('casual multi-clause messages do not get intercepted by unified coordinator workflow', async () => {
    // A casual multi-clause request should NOT be intercepted into larua_coordinate_workflow
    const response = await synthesizeSovereignIntelligenceResponse(
      'Hey Larua, can you check on my email and remind me to pick up groceries?',
      {
        authorizedByUser: true,
        diagnosticContext: { customBaseDir: tmpBaseDir }
      }
    );
    // Should NOT say "Coordinated (coordinate goal)"
    assert.equal(
      response.includes('Coordinated (coordinate goal)'),
      false,
      'Casual conversation should not be intercepted by coordinate_goal workflow'
    );
  });
});
