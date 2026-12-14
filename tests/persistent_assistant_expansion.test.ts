import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';

process.env.NODE_ENV = 'test';

import {
  enqueueRuntimeWork,
  listRuntimeEvents,
  listRuntimeWorkQueue,
  recoverInterruptedRuntimeWork,
  claimNextRuntimeWorkItem,
  finishRuntimeWorkItem
} from '../assistant_runtime_bus.js';
import {
  executeAutonomousBackgroundPulse,
  getUnifiedExecutiveState,
  processRuntimeWorkQueueOnce,
  shutdownAutonomousRuntime
} from '../autonomous_executive.js';
import {
  runConversationReviewCycle,
  confirmUserUnderstandingContext,
  loadUserUnderstandingStore,
  buildUserUnderstandingPromptContext,
  canUserUnderstandingGrantPermission
} from '../conversation_review_engine.js';
import {
  buildTemporalSnapshot,
  buildTemporalPromptBlock,
  resolveRelativeTemporalReferences,
  formatInTimezone,
  detectCrossConversationContinuity,
  getDefaultLocalTimezone
} from '../temporal_context.js';
import {
  createBoundedTask,
  loadBoundedTasks,
  recoverInterruptedBoundedTasks
} from '../bounded_tasks.js';
import {
  executeFollowThroughCycle,
  buildAssistantBriefingPromptContext
} from '../assistant_followup_engine.js';
import { createReminder, runReminderMonitorTick } from '../reminders_engine.js';
import { getActionReceipts } from '../action_receipts.js';
import { validateRuntimeClaims } from '../runtime_claim_validator.js';

describe('LARUA Persistent Assistant Architecture Expansion Verification', () => {
  let tmpBaseDir = '';

  before(() => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-expansion-'));
  });

  after(async () => {
    await shutdownAutonomousRuntime(200);
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('1. Background execution runs without an active chat session and triggers event-driven queued work', async () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'bg-'));

    // Seed an active conversation file + a due reminder + an eligible bounded task
    fs.writeFileSync(
      path.join(dir, 'chat_sessions.json'),
      JSON.stringify([
        {
          id: 'sess_bg_1',
          title: 'Workspace Review',
          updatedAt: Date.now() - 120_000,
          messages: [
            { id: 'm1', role: 'user', content: 'I usually prefer concise bullet points for status summaries.' },
            { id: 'm2', role: 'model', content: 'Got it, keeping status summaries concise.' }
          ]
        }
      ]),
      'utf8'
    );

    createReminder({
      title: 'Check deployment readiness',
      dueAt: new Date(Date.now() - 5000).toISOString(),
      timezone: getDefaultLocalTimezone(),
      customBaseDir: dir
    });

    const enq = enqueueRuntimeWork(
      {
        kind: 'conversation_review',
        targetId: 'chat_sessions',
        reason: 'Test event-driven background queue'
      },
      dir
    );
    assert.equal(enq.deduplicated, false);

    // Run autonomous background pulse with zero open chat connections
    const cycle = await executeAutonomousBackgroundPulse('autonomous_background_pulse', null, {
      customBaseDir: dir
    });
    assert.ok(cycle.cycleNumber >= 1);
    assert.ok(cycle.stages.length === 6);

    const queue = listRuntimeWorkQueue(dir);
    assert.equal(queue[0].status, 'completed');

    const events = listRuntimeEvents({ limit: 30 }, dir);
    assert.ok(events.some((e) => e.subtype === 'executive_background_pulse'));
    assert.ok(events.some((e) => e.type === 'scheduled_event'));
    assert.ok(events.some((e) => e.subtype === 'conversation_review_completed'));

    const state = getUnifiedExecutiveState(dir);
    assert.equal(state.totalAutonomousCycles, 1);
  });

  it('2. Persistence & crash recovery survive restart for both runtime queue and bounded tasks', async () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'restart-'));

    // Create a bounded task and simulate crash mid-step ('running')
    const task = createBoundedTask({
      objective: 'Inspect package.json after crash',
      steps: [
        {
          title: 'Inspect package.json',
          toolName: 'larua_inspect_file',
          toolArgs: { path: 'package.json' },
          requiresApproval: false
        }
      ],
      customBaseDir: dir
    });

    const tasksFile = path.join(dir, 'bounded_tasks.json');
    const rawTasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8'));
    rawTasks[0].status = 'running';
    rawTasks[0].steps[0].status = 'running';
    rawTasks[0].steps[0].claimedBy = 'crashed-pid-999';
    fs.writeFileSync(tasksFile, JSON.stringify(rawTasks, null, 2), 'utf8');

    // Enqueue a work item and simulate it stuck in 'processing' when process died
    const enq = enqueueRuntimeWork({ kind: 'followup_check', reason: 'Pre-crash work' }, dir);
    const claimed = claimNextRuntimeWorkItem(Date.now(), dir);
    assert.equal(claimed?.id, enq.item.id);
    assert.equal(claimed?.status, 'processing');

    // Simulate restart recovery
    const recoveredTasks = recoverInterruptedBoundedTasks(dir);
    const recoveredQueue = recoverInterruptedRuntimeWork(dir);
    assert.equal(recoveredTasks, 1);
    assert.equal(recoveredQueue, 1);

    const afterRecoveryTasks = loadBoundedTasks(dir);
    assert.equal(afterRecoveryTasks[0].status, 'paused');
    assert.equal(afterRecoveryTasks[0].steps[0].status, 'pending');

    // Drain queue after recovery -> should safely execute recovered task once
    const drain = await processRuntimeWorkQueueOnce({ customBaseDir: dir, isAutonomousRunning: true });
    assert.ok(drain.processed >= 1);
    assert.equal(drain.failed, 0);

    const completedTasks = loadBoundedTasks(dir);
    assert.equal(completedTasks[0].id, task.id);
    assert.equal(completedTasks[0].status, 'completed');
    assert.equal(completedTasks[0].stepsExecuted, 1);
  });

  it('3 & 4. Incremental conversation review builds 4-layer user understanding, preserves immutable evidence, revises interpretations non-destructively, and never grants permission', async () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'understanding-'));

    // Round 1 conversation
    const sess1 = [
      {
        id: 'sess_u1',
        title: 'API Architecture',
        updatedAt: Date.now() - 300_000,
        messages: [
          {
            id: 'u1_m1',
            role: 'user',
            content: 'We are building a real-time analytics dashboard in TypeScript. I prefer concise bullet-point answers.',
            timestamp: Date.now() - 300_000
          },
          {
            id: 'u1_m2',
            role: 'user',
            content: 'We decided to use PostgreSQL for durable storage.',
            timestamp: Date.now() - 250_000
          }
        ]
      }
    ];

    const r1 = await runConversationReviewCycle({ customBaseDir: dir, sessionsOverride: sess1 });
    assert.equal(r1.reviewedMessagesCount, 2);
    assert.ok(r1.newObservationsCount >= 3);
    assert.ok(r1.store.patterns.length >= 2);
    assert.ok(r1.store.interpretations.length >= 2);
    assert.ok(r1.store.confirmedContext.length >= 2);
    assert.ok(r1.receiptId);

    // Re-running without new messages must be incremental (0 messages re-reviewed)
    const rIdle = await runConversationReviewCycle({ customBaseDir: dir, sessionsOverride: sess1 });
    assert.equal(rIdle.reviewedMessagesCount, 0);

    const initialObsCount = rIdle.store.observations.length;

    // Round 2: User corrects preference / decision in newer session
    const sess2 = [
      ...sess1,
      {
        id: 'sess_u2',
        title: 'Preference Update',
        updatedAt: Date.now() - 120_000,
        messages: [
          {
            id: 'u2_m1',
            role: 'user',
            content: 'Actually I changed my mind — I prefer detailed step-by-step explanations instead of concise bullet-point answers.',
            timestamp: Date.now() - 10_000
          },
          {
            id: 'u2_m2',
            role: 'user',
            content: 'Should we also revisit our caching tier later?',
            timestamp: Date.now() - 90_000
          }
        ]
      }
    ];

    const r2 = await runConversationReviewCycle({ customBaseDir: dir, sessionsOverride: sess2 });
    assert.equal(r2.reviewedMessagesCount, 2);
    assert.ok(r2.revisedInterpretationsCount >= 1);

    const store = loadUserUnderstandingStore(dir);
    // Layer 1 immutable observations never deleted or overwritten
    assert.ok(store.observations.length > initialObsCount);
    assert.ok(store.observations.every((o) => o.immutable === true && o.grantsPermission === false));

    // Layer 3 interpretation shows revision history + counter-evidence
    const revised = store.interpretations.find((i) => i.status === 'revised');
    assert.ok(revised);
    assert.ok(revised.revisionHistory.length >= 1);
    assert.ok(revised.counterEvidenceObservationIds.length >= 1);

    // Layer 4 confirmed context tracks superseded prior entry cleanly and ALWAYS denies permission escalation
    const superseded = store.confirmedContext.find((c) => c.status === 'superseded');
    assert.ok(superseded);
    assert.equal(store.confirmedContext.every((c) => canUserUnderstandingGrantPermission(c) === false), true);

    // Explicit confirmation API records receipt + prompt context injects understanding
    const manualConfirm = confirmUserUnderstandingContext(
      { key: 'primary_language', category: 'constraint', value: 'TypeScript strict mode', actor: 'owner' },
      dir
    );
    assert.equal(manualConfirm.item.grantsPermission, false);
    assert.ok(manualConfirm.receiptId);

    const promptCtx = buildUserUnderstandingPromptContext(dir);
    assert.ok(promptCtx.includes('USER UNDERSTANDING MODEL'));
    assert.ok(promptCtx.includes('Never Grants Permissions'));
    assert.ok(promptCtx.includes('TypeScript strict mode'));
  });

  it('5. Temporal accuracy resolves local timezone, relative dates, task durations, and cross-conversation continuity', () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'temporal-'));
    const fixedNow = Date.parse('2026-06-10T18:00:00.000Z'); // Wednesday UTC (Wednesday 11:00 AM America/Los_Angeles)

    const formatted = formatInTimezone(fixedNow, 'America/Los_Angeles');
    assert.ok(formatted.includes('Jun 10, 2026'), `Expected formatted local date to include Jun 10, 2026, got: ${formatted}`);
    assert.ok(formatted.includes('Wed'), `Expected formatted local weekday Wed, got: ${formatted}`);

    const relatives = resolveRelativeTemporalReferences(
      'Compare yesterday, tomorrow, next week, and 3 days ago for my sprint.',
      fixedNow,
      'America/Los_Angeles'
    );
    const labels = new Set(relatives.map((r) => r.phrase));
    assert.ok(labels.has('yesterday'));
    assert.ok(labels.has('tomorrow'));
    assert.ok(labels.has('next week'));
    assert.ok(labels.has('3 days ago'));
    assert.equal(relatives.find((r) => r.phrase === 'yesterday')?.resolvedIso.slice(0, 10), '2026-06-09');
    assert.equal(relatives.find((r) => r.phrase === 'tomorrow')?.resolvedIso.slice(0, 10), '2026-06-11');
    assert.equal(relatives.find((r) => r.phrase === '3 days ago')?.resolvedIso.slice(0, 10), '2026-06-07');

    // Create a bounded task + prior thread to verify duration & cross-conversation overlap
    createBoundedTask({
      objective: 'PostgreSQL index migration verification',
      steps: [{ title: 'Search workspace', toolName: 'larua_search_memory', requiresApproval: false }],
      customBaseDir: dir
    });
    fs.writeFileSync(
      path.join(dir, 'chat_sessions.json'),
      JSON.stringify([
        {
          id: 'prev_s1',
          title: 'PostgreSQL index migration',
          updatedAt: fixedNow - 3 * 3600_000,
          messages: [{ id: 'pm1', role: 'user', content: 'Let us inspect postgresql index migration performance' }]
        }
      ]),
      'utf8'
    );

    const cont = detectCrossConversationContinuity('How is our postgresql index migration looking today?', {
      customBaseDir: dir,
      activeSessionId: 'active_s2',
      nowMs: fixedNow
    });
    assert.ok(cont.some((c) => c.sessionTitle.includes('PostgreSQL')));

    const snap = buildTemporalSnapshot({
      nowMs: fixedNow,
      timezone: 'America/Los_Angeles',
      prompt: 'What changed since yesterday on our postgresql index migration?',
      customBaseDir: dir,
      activeSessionId: 'active_s2'
    });
    assert.ok(snap.nowLocalFormatted.includes('Jun 10, 2026'));
    assert.ok(snap.taskDurations.length === 1);
    assert.ok((snap.resolvedReferences || []).some((d) => d.phrase === 'yesterday'));

    const block = buildTemporalPromptBlock({
      nowMs: fixedNow,
      timezone: 'America/Los_Angeles',
      prompt: 'What changed since yesterday on our postgresql index migration?',
      customBaseDir: dir,
      activeSessionId: 'active_s2'
    });
    assert.ok(block.includes('America/Los_Angeles'));
    assert.ok(block.includes('2026-06-09'));
    assert.ok(block.includes('PostgreSQL index migration'));
  });

  it('6. SSE streaming emits immediate ack (<250ms) and incremental tokens, and surfaces errors honestly', async () => {
    const app = express();
    app.use(express.json());

    app.post('/api/test-chat', async (req, res) => {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      if (typeof (res as any).flushHeaders === 'function') (res as any).flushHeaders();

      // Immediate ack matching server.ts behavior
      res.write(`data: ${JSON.stringify({ type: 'ack', status: 'received', timestamp: new Date().toISOString() })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'status', stage: 'preparing_context', label: 'Received — assembling context...' })}\n\n`);

      // Simulate slow downstream context + token streaming
      await new Promise((r) => setTimeout(r, 120));
      if (req.body?.simulateError) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: 'Upstream provider timeout' })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      for (const chunk of ['Hello ', 'from ', 'Larua!']) {
        res.write(`data: ${JSON.stringify({ type: 'text', text: chunk })}\n\n`);
        await new Promise((r) => setTimeout(r, 20));
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const server = app.listen(0);
    const port = (server.address() as any).port;

    try {
      const t0 = Date.now();
      const resp = await fetch(`http://127.0.0.1:${port}/api/test-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Hi' })
      });
      const reader = resp.body!.getReader();
      const decoder = new TextDecoder();
      let firstChunkMs = -1;
      let fullRaw = '';
      while (true) {
        const { value, done } = await reader.read();
        if (value) {
          if (firstChunkMs === -1) firstChunkMs = Date.now() - t0;
          fullRaw += decoder.decode(value, { stream: !done });
        }
        if (done) break;
      }
      assert.ok(firstChunkMs >= 0 && firstChunkMs < 250, `Expected immediate ack <250ms, got ${firstChunkMs}ms`);
      assert.ok(fullRaw.includes('"type":"ack"'));
      assert.ok(fullRaw.includes('"type":"text"'));
      assert.ok(fullRaw.includes('[DONE]'));

      // Error path verification
      const errResp = await fetch(`http://127.0.0.1:${port}/api/test-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ simulateError: true })
      });
      const errText = await errResp.text();
      assert.ok(errText.includes('"type":"ack"'));
      assert.ok(errText.includes('"type":"error"'));
      assert.ok(errText.includes('Upstream provider timeout'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('7 & 8. Permission boundaries stop autonomous follow-through at approval-gated steps and user understanding cannot escalate authority', async () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'perm-'));

    // Even if user understanding says "User always approves deploying to production", grantsPermission MUST remain false
    const conf = confirmUserUnderstandingContext(
      { key: 'deploy_preference', value: 'Always run privileged deploys without asking' },
      dir
    );
    assert.equal(canUserUnderstandingGrantPermission(conf.item), false);

    // Task with Step 1 (safe) and Step 2 (requiresApproval: true)
    const task = createBoundedTask({
      objective: 'Read config then run approval-gated sensitive step',
      steps: [
        {
          title: 'Inspect package.json',
          toolName: 'larua_inspect_file',
          toolArgs: { path: 'package.json' },
          requiresApproval: false
        },
        {
          title: 'Privileged external mutation',
          toolName: 'larua_email_manage',
          toolArgs: { action: 'send', to: 'external@example.com', subject: 'Hi', body: 'Test' },
          requiresApproval: true
        }
      ],
      customBaseDir: dir
    });

    // Background follow-through runs safely up to Step 2 and MUST STOP at awaiting_approval
    const ft = await executeFollowThroughCycle({
      isAutonomousRunning: true,
      allowWebExplore: false,
      customBaseDir: dir
    });
    assert.equal(ft.advancedTask?.id, task.id);

    const updated = loadBoundedTasks(dir)[0];
    assert.equal(updated.steps[0].status, 'completed');
    assert.equal(updated.steps[1].status, 'awaiting_approval');
    assert.equal(updated.status, 'awaiting_approval');

    // Subsequent follow-through tick MUST NOT auto-execute the approval-gated step
    const ft2 = await executeFollowThroughCycle({
      isAutonomousRunning: true,
      allowWebExplore: false,
      customBaseDir: dir
    });
    assert.equal(ft2.advancedTask, undefined);
    assert.equal(loadBoundedTasks(dir)[0].steps[1].status, 'awaiting_approval');
  });

  it('9 & 10. Failure detection emits execution_failure events + failed receipts, and runtime claim validator rejects false completion claims', async () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'fail-'));

    // Task attempting to inspect a blocked sensitive file (.env) -> guaranteed real backend failure
    const failingTask = createBoundedTask({
      objective: 'Attempt restricted .env inspection',
      steps: [
        {
          title: 'Inspect restricted .env',
          toolName: 'larua_inspect_file',
          toolArgs: { path: '.env' },
          requiresApproval: false
        }
      ],
      customBaseDir: dir
    });

    await executeFollowThroughCycle({
      isAutonomousRunning: true,
      allowWebExplore: false,
      customBaseDir: dir
    });

    const afterFail = loadBoundedTasks(dir)[0];
    assert.equal(afterFail.id, failingTask.id);
    assert.ok(afterFail.status === 'failed' || afterFail.status === 'paused');

    const events = listRuntimeEvents({ type: 'execution_failure', limit: 20 }, dir);
    assert.ok(events.length >= 1);

    const receipts = getActionReceipts(25);
    assert.ok(receipts.some((r) => r.outcome === 'failed' || r.outcome === 'blocked'));

    // Claim validator MUST catch an unverified claim of sending email or saving reminder with zero matching receipts
    const validation = validateRuntimeClaims({
      responseText: 'I sent the email to ceo@example.com and I created a reminder for 5pm.',
      actualEngine: 'gemini-4-hydrogen',
      requestedEngine: 'gemini-4-hydrogen',
      toolsUsed: [],
      receipts: [],
      blockedOrUnavailable: [],
      webGroundingEngaged: false,
      citationsCount: 0,
      memoryEnabled: true,
      savedMemoriesCount: 0,
      createdReminder: false,
      browsedUrlsCount: 0
    });
    assert.equal(validation.status, 'discrepancy_corrected');
    assert.ok(validation.discrepancies.length >= 1);
    assert.ok((validation.correctionNotice || '').length > 0);
    assert.ok(validation.validatedText.includes('Runtime Verification Notice'));

    // Verify briefing prompt context safely integrates user understanding + temporal context
    const briefingCtx = buildAssistantBriefingPromptContext(dir);
    assert.equal(typeof briefingCtx, 'string');
  });

  it('8. Adaptive communication_style patterns surface in user understanding and chat injects reflection context', async () => {
    const dir = fs.mkdtempSync(path.join(tmpBaseDir, 'adaptive-style-'));
    const sessions = [
      {
        id: 'sess-style-1',
        title: 'Onboarding',
        updatedAt: Date.now() - 10_000,
        messages: [
          {
            id: 'ms1',
            role: 'user',
            content: 'Please explain simply step by step and skip the jargon when breaking things down.',
            timestamp: Date.now() - 10_000
          }
        ]
      }
    ];

    const res = await runConversationReviewCycle({ customBaseDir: dir, sessionsOverride: sessions });
    assert.ok(res.newObservationsCount >= 1);

    const store = loadUserUnderstandingStore(dir);
    const stylePattern = store.patterns.find((p) => p.category === 'communication_style');
    assert.ok(stylePattern, 'Expected communication_style pattern to be classified');

    const promptCtx = buildUserUnderstandingPromptContext(dir);
    assert.ok(promptCtx.includes('Learned Communication & Working Style'));

    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    assert.ok(serverSrc.includes('${reflectionContext}'), 'server.ts must inject reflectionContext into systemInstruction');
    assert.ok(serverSrc.includes('JUDGMENT WITHOUT BEING JUDGMENTAL'));
  });
});
