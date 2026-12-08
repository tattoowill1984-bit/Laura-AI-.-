import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAutonomousLearningPromptContext,
  deleteLearnedRule,
  extractAndLearnFromInteraction,
  loadAutonomousLearningState,
  queueLearningTarget,
  runAutonomousLearningCycle,
  selectNextLearningTarget,
  stopOrDeleteLearningTarget,
  toggleAutonomousLearning,
  triggerFollowupLearningCycle
} from '../autonomous_learning_engine.js';
import {
  AUTONOMOUS_LEARNING_TOOL_DECLARATIONS,
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  dispatchCompanionChatTool
} from '../larua_control_bridge.js';
import {
  listHistoricalJournal,
  loadKnowledgeGraph,
  retrieveSixTierMemorySlice
} from '../open_memory_store.js';
import { loadFollowUpStore } from '../assistant_followup_engine.js';
import { UnifiedMemoryService } from '../unified_memory_service.js';
import { detectAndAnalyzeContradictions } from '../contradiction_kernel.js';

function createTempStateDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Test 1: Full 8-stage autonomous learning pipeline verifies in node:vm, consolidates memory, and issues receipt & notice', async () => {
  const baseDir = createTempStateDir('larua-learn-full-');
  try {
    const cycle = await runAutonomousLearningCycle({
      topic: 'Event loop microtask ordering',
      questionOrHypothesis: 'Promises/microtasks flush before macrotask timers in Node.js',
      verificationCode: `
        const order = [];
        Promise.resolve().then(() => order.push('microtask'));
        order.push('sync');
        assert(order[0] === 'sync', 'sync step executes first');
        console.log('verified sync + microtask ordering');
        order.join('>');
      `,
      urlsToInspect: ['https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick'],
      customBaseDir: baseDir,
      searchFn: async (query) => ({
        success: true,
        source: 'mock_search',
        summary: `Verified findings for ${query}`,
        results: [
          {
            title: 'Node.js Event Loop Guide',
            url: 'https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick',
            domain: 'nodejs.org',
            snippet: 'Microtasks run immediately after the current operation completes before next event loop phase.'
          },
          {
            title: 'WHATWG HTML Microtask Queue Spec',
            url: 'https://html.spec.whatwg.org/multipage/webappapis.html#microtask-queue',
            domain: 'html.spec.whatwg.org',
            snippet: 'A microtask checkpoint drains all queued microtasks before returning to task queue.'
          }
        ]
      }),
      browseFn: async (url) => ({
        url,
        title: 'Node.js Event Loop Reference',
        contentType: 'text/html',
        contentLength: 1024,
        headings: ['Event Loop', 'Microtasks'],
        keyPoints: ['Microtask queue drains before setTimeout timers'],
        extractedText: 'process.nextTick and resolved Promises drain between event loop phases.',
        links: [],
        readingTimeMinutes: 1,
        privacyScrubbedCount: 0,
        fromCache: false,
        latencyMs: 12
      }),
      criticFn: async () => ({
        provider: 'mock-critic',
        externalResponse: 'Evidence aligns with specification; both Node.js docs and WHATWG microtask rules corroborate.',
        unresolvedQuestions: []
      })
    });

    assert.ok(cycle, 'Learning cycle should return a completed record');
    assert.equal(cycle.stages.length, 8, 'All 8 stages must be recorded');
    assert.deepEqual(
      cycle.stages.map((s) => s.stage),
      [
        'learning_target',
        'bounded_plan',
        'evidence_collection',
        'test_or_comparison',
        'independent_evaluation',
        'memory_consolidation',
        'receipt_and_report',
        'followup_or_stop'
      ]
    );
    assert.equal(cycle.testResult.passed, true);
    assert.match(cycle.testResult.sandboxStdout || '', /verified sync \+ microtask ordering/);
    assert.equal(cycle.evaluation.shouldConsolidate, true);
    assert.ok(cycle.evaluation.independentScore >= 70);
    assert.equal(cycle.consolidation.consolidated, true);
    assert.ok(cycle.consolidation.portableNoteKey);
    assert.ok(cycle.report.receiptId.startsWith('rcpt_'));
    assert.ok(cycle.report.noticeId && cycle.report.noticeId.length > 0);

    // Verify portable semantic note + history persisted in isolated baseDir
    const portableDir = path.join(baseDir, 'portable_memory');
    const graph = loadKnowledgeGraph(portableDir);
    assert.ok(
      graph.nodes.some((n) => n.key === cycle.consolidation.portableNoteKey),
      'Portable semantic knowledge note must be consolidated'
    );
    const hist = listHistoricalJournal(20, portableDir);
    assert.ok(hist.length >= 1, 'Historical revision ledger should record learning entry');

    // Verify six-tier retrieval sees the learned semantic note
    const memSlice = retrieveSixTierMemorySlice('microtask ordering', {
      customBaseDir: portableDir,
      limitPerTier: 5
    });
    assert.ok(
      memSlice.semanticKnowledgeHits.some((n) => n.key === cycle.consolidation.portableNoteKey),
      'Six-tier semantic retrieval should include consolidated learning note'
    );

    // Verify UnifiedMemoryService search finds the learned fact in isolated Century SQLite store
    const ums = new UnifiedMemoryService(baseDir);
    const hits = ums.retrieve('microtask ordering', { k: 5 });
    assert.ok(hits.length >= 1, 'UnifiedMemoryService should retain consolidated semantic note');

    // Verify AssistantNotice published
    const followups = loadFollowUpStore(baseDir);
    assert.ok(
      followups.notices.some((n) => n.id === cycle.report.noticeId && n.category === 'autonomous_learning_report')
    );

    // Verify state stats updated
    const state = loadAutonomousLearningState(baseDir);
    assert.equal(state.totalCyclesRun, 1);
    assert.equal(state.totalConsolidated, 1);
    assert.equal(state.cycles.length, 1);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Test 2: Autonomous unprompted target selection prioritizes open contradiction branches and respects topic cooldowns', async () => {
  const baseDir = createTempStateDir('larua-learn-autopick-');
  try {
    const nowMs = Date.now();
    await detectAndAnalyzeContradictions({
      prompt: 'SQLite WAL durability benchmark claims',
      memories: [
        { key: 'wal_mode', content: 'WAL synchronous=NORMAL guarantees crash recovery across power loss.', confidence: 0.9 }
      ],
      observation: 'Wait, that conflicts: SQLite docs state synchronous=NORMAL can roll back recent commits on power loss unlike FULL.',
      customBaseDir: baseDir
    });

    const firstTarget = selectNextLearningTarget({ customBaseDir: baseDir, nowMs });
    assert.ok(firstTarget, 'Should autonomously pick open contradiction branch without user prompt');
    assert.equal(firstTarget.source, 'contradiction_branch');

    // Run cycle (auto-picking) with mock corroboration so topic goes on cooldown
    const cycle = await runAutonomousLearningCycle({
      customBaseDir: baseDir,
      nowMs,
      searchFn: async () => ({
        success: true,
        source: 'mock_search',
        summary: 'SQLite synchronous=NORMAL vs FULL behavior documented',
        results: [
          {
            title: 'SQLite Pragma Synchronous Documentation',
            url: 'https://www.sqlite.org/pragma.html#pragma_synchronous',
            domain: 'sqlite.org',
            snippet: 'With synchronous=NORMAL in WAL mode, power loss before checkpoint can roll back the last committed transactions.'
          },
          {
            title: 'SQLite WAL Mode Guarantees',
            url: 'https://www.sqlite.org/wal.html',
            domain: 'sqlite.org',
            snippet: 'synchronous=FULL syncs WAL on every transaction commit for strict power-loss durability.'
          }
        ]
      })
    });
    assert.ok(cycle);
    assert.equal(cycle.source, 'contradiction_branch');

    // Immediately selecting again should respect cooldown on that conflict topic and return null
    const duringCooldown = selectNextLearningTarget({ customBaseDir: baseDir, nowMs: nowMs + 60_000 });
    assert.equal(duringCooldown, null, 'Cooldown should suppress immediately re-picking the same topic');

    // Also confirm toggleAutonomousLearning updates persistence cleanly
    const toggled = toggleAutonomousLearning({ cooldownMinutesPerTopic: 15 }, baseDir);
    assert.equal(toggled.cooldownMinutesPerTopic, 15);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Test 3: Failing sandbox verification blocks memory consolidation and schedules bounded follow-up up to maxDepth', async () => {
  const baseDir = createTempStateDir('larua-learn-gate-');
  try {
    const nowMs = Date.now();
    // Pass depth=1, maxDepth=2 with failing sandbox assertion
    const pass1 = await runAutonomousLearningCycle({
      topic: 'Floating point associative equality',
      questionOrHypothesis: 'All IEEE-754 sums are strictly associative',
      verificationCode: `assert(0.1 + 0.2 === 0.3, 'IEEE-754 rounding mismatch');`,
      depth: 1,
      maxDepth: 2,
      allowWeb: false,
      customBaseDir: baseDir,
      nowMs
    });

    assert.ok(pass1);
    assert.equal(pass1.testResult.passed, false);
    assert.equal(pass1.evaluation.shouldConsolidate, false, 'Failing test must block consolidation');
    assert.equal(pass1.consolidation.consolidated, false);
    assert.equal(pass1.evaluation.recommendedNextAction, 'follow_up');
    assert.equal(pass1.status, 'followup_scheduled');
    assert.ok(pass1.followup?.nextTargetId);
    assert.ok(pass1.followup?.nextCommitmentId);

    // Ensure no portable note was created on unverified failure
    const graph = loadKnowledgeGraph(path.join(baseDir, 'portable_memory'));
    assert.equal(
      graph.nodes.some((n) => n.key === 'learned_floating_point_associative_equality'),
      false,
      'Unverified claim must never overwrite semantic memory'
    );

    // Follow-up commitment persisted
    const followups = loadFollowUpStore(baseDir);
    assert.ok(followups.commitments.some((c) => c.id === pass1.followup?.nextCommitmentId));

    // Trigger follow-up at depth 2 (= maxDepth); if still weak/no web evidence, it must stop cleanly instead of looping
    const pass2 = await triggerFollowupLearningCycle(pass1.id, {
      allowWeb: false,
      customBaseDir: baseDir,
      nowMs: nowMs + 10_000
    });
    assert.ok(pass2);
    assert.equal(pass2.depth, 2);
    assert.equal(pass2.followup?.decision, 'stop');
    assert.equal(pass2.status, 'stopped');
    assert.equal(pass2.followup?.nextTargetId, undefined, 'Must not schedule depth beyond maxDepth');
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Test 4: Tool declarations preserve existing arrays and larua_autonomous_learning dispatches cleanly', async () => {
  const baseDir = createTempStateDir('larua-learn-bridge-');
  try {
    // Critical existing test invariants
    assert.equal(CHAT_AUTONOMOUS_TOOL_DECLARATIONS.length, 13);
    assert.equal(COMPANION_CHAT_TOOL_DECLARATIONS.length, 9);
    assert.ok(
      AUTONOMOUS_LEARNING_TOOL_DECLARATIONS.some((t) => t.name === 'larua_autonomous_learning')
    );

    const toggleRes = await dispatchCompanionChatTool(
      'larua_autonomous_learning',
      { action: 'toggle_autonomy', enabled: true, autoLearnInBackground: false, maxDepth: 3 },
      { customBaseDir: baseDir }
    );
    assert.equal(toggleRes.success, true);
    assert.equal(toggleRes.data.autoLearnInBackground, false);
    assert.equal(toggleRes.data.maxDepthDefault, 3);

    const qRes = await dispatchCompanionChatTool(
      'larua_autonomous_learning',
      {
        action: 'queue_target',
        topic: 'Zero-copy structured clone semantics',
        questionOrHypothesis: 'ArrayBuffer transfers detach source buffer cleanly',
        maxDepth: 2
      },
      { customBaseDir: baseDir }
    );
    assert.equal(qRes.success, true);
    const targetId = qRes.data.target.id;
    assert.ok(targetId);

    const listRes = await dispatchCompanionChatTool(
      'larua_autonomous_learning',
      { action: 'list_cycles' },
      { customBaseDir: baseDir }
    );
    assert.equal(listRes.success, true);
    assert.equal(listRes.data.targets.length, 1);

    // Stop target via both engine helper and dispatcher
    const stopRes = await dispatchCompanionChatTool(
      'larua_autonomous_learning',
      { action: 'stop_target', targetId },
      { customBaseDir: baseDir }
    );
    assert.equal(stopRes.success, true);
    assert.equal(stopRes.data.stopped, true);

    const directDeleted = stopOrDeleteLearningTarget(targetId, 'delete', baseDir);
    assert.equal(directDeleted, true);
    assert.equal(loadAutonomousLearningState(baseDir).targets.length, 0);

    // Prompt context formatter
    queueLearningTarget({ topic: 'Prompt context verification' }, baseDir);
    const ctx = buildAutonomousLearningPromptContext(baseDir);
    assert.match(ctx, /Prompt context verification/);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Test 5: Interaction learning extracts concrete rules from user corrections & tool failures, ignores benign questions, and injects rules into prompt context', () => {
  const baseDir = createTempStateDir('larua-learn-interact-');
  try {
    // 1. Benign informational question must NOT pollute learned behavioral rules
    const benign = extractAndLearnFromInteraction({
      prompt: 'Why is my name is failing to load?',
      responseText: 'Checking your config now.',
      customBaseDir: baseDir
    });
    assert.equal(benign.rulesLearned.length, 0);

    // 2. Direct user correction -> immediate rule extraction + background target + prompt injection
    const corr = extractAndLearnFromInteraction({
      prompt: "That's not what I meant. Stop asking me to open tabs or write verification code.",
      responseText: 'Understood, I will handle that directly without manual steps.',
      customBaseDir: baseDir
    });
    assert.ok(corr.rulesLearned.length >= 1, 'User correction must produce persistent behavioral rule');
    assert.ok(corr.queuedTarget, 'Unresolved user correction should queue high-priority follow-up');
    assert.equal(corr.queuedTarget?.source, 'user_correction');

    // 3. Tool / discrepancy failure -> operational rule stored
    const failLearn = extractAndLearnFromInteraction({
      prompt: 'Check my deployment status',
      responseText: 'Attempted status lookup.',
      blockedOrUnavailable: ['Tool larua_web_search failed: network timeout'],
      claimDiscrepancies: ['email_send: No external send occurred in this turn'],
      customBaseDir: baseDir
    });
    assert.ok(failLearn.rulesLearned.length >= 2);

    // Verify prompt context injects active learned behavioral rules automatically
    const promptCtx = buildAutonomousLearningPromptContext(baseDir);
    assert.match(promptCtx, /ACTIVE LEARNED LESSONS/);
    assert.match(promptCtx, /Act autonomously end-to-end/);
    assert.match(promptCtx, /executed tool receipt/i);

    // Verify selectNextLearningTarget prioritizes user correction cleanly
    const next = selectNextLearningTarget({ customBaseDir: baseDir });
    assert.ok(next);
    assert.equal(next.source, 'user_correction');

    // Verify rule deletion works cleanly
    const firstRuleId = corr.rulesLearned[0].id;
    assert.equal(deleteLearnedRule(firstRuleId, baseDir), true);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Test 6: Autonomous cycle without human verificationCode synthesizes clean conclusion & behavioral rule rather than raw snippet dumps', async () => {
  const baseDir = createTempStateDir('larua-learn-synth-');
  try {
    const cycle = await runAutonomousLearningCycle({
      topic: 'PostgreSQL advisory lock semantics',
      questionOrHypothesis: 'Session-level advisory locks persist until unlock or disconnect.',
      customBaseDir: baseDir,
      searchFn: async () => ({
        success: true,
        source: 'mock_search',
        summary: 'PostgreSQL docs on advisory locks',
        results: [
          {
            title: 'PostgreSQL Explicit Locking Docs',
            url: 'https://www.postgresql.org/docs/current/explicit-locking.html',
            domain: 'postgresql.org',
            snippet: 'Session-level advisory locks must be explicitly released by the session or are released on disconnect.'
          },
          {
            title: 'Transaction Advisory Locks Guide',
            url: 'https://wiki.postgresql.org/wiki/Lock_Monitoring',
            domain: 'wiki.postgresql.org',
            snippet: 'Transaction-level advisory locks automatically release at transaction end without manual unlock.'
          }
        ]
      })
    });

    assert.ok(cycle);
    assert.equal(cycle.evaluation?.shouldConsolidate, true);
    assert.ok(cycle.consolidation?.synthesizedConclusion);
    assert.equal(cycle.consolidation?.synthesizedConclusion?.includes('||'), false, 'Must synthesize clean conclusion instead of raw || join');
    assert.ok(cycle.consolidation?.learnedRule, 'Multi-source verified research should yield an operational rule');

    const st = loadAutonomousLearningState(baseDir);
    assert.ok(st.learnedRules.some((r) => r.cycleId === cycle.id));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});
