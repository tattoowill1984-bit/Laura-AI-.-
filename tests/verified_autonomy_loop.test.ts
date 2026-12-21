import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  enqueueRuntimeWork,
  claimNextRuntimeWorkItem,
  finishRuntimeWorkItem,
  listRuntimeWorkQueue,
  classifyWorkFailureStrategy
} from '../assistant_runtime_bus.js';
import { verifyToolOutcome } from '../runtime_claim_validator.js';
import {
  recordOperationalOutcome,
  loadOperationalOutcomes,
  summarizeToolOutcomePatterns,
  shouldAdjustToolApproach,
  buildReflectionPromptContext,
  buildSessionCatchUpBrief
} from '../reflection_engine.js';
import { observeOperationalEvidence } from '../self_improvement_engine.js';
import {
  classifyRequestErrorStatus,
  recordProviderRequest,
  getProviderLedgerSummary,
  evaluateProviderBudget,
  selectPriorityProviderOrder,
  getEnvironmentReadinessDiagnostics
} from '../llm_connection_manager.js';
import { computeAdaptivePulseIntervalMs } from '../autonomous_executive.js';
import { computePassageOfTimeContext, buildTemporalPromptBlock } from '../temporal_context.js';
import { runLosslessMemoryConsolidation } from '../unified_memory_service.js';
import { withCenturyMemory } from '../century_memory.js';
import { routePromptStrategy } from '../sovereign_spine.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

describe('Verified Autonomy Loop (Prioritization, Verification, Outcome Learning)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = makeTempDir('larua_val_');
  });

  afterEach(() => {
    cleanupDir(tempDir);
  });

  it('orders queued runtime work deterministically by priority, kind tier, retry state, and age', () => {
    const baseTime = Date.now();
    const queueFile = path.join(tempDir, 'runtime_queue.json');

    // Enqueue a mix via public API, then adjust timestamps/statuses deterministically
    const conv = enqueueRuntimeWork(
      {
        kind: 'conversation_review',
        targetId: 'conv_1',
        reason: 'Background review',
        delayMs: 0
      },
      tempDir
    ).item;
    const followup = enqueueRuntimeWork(
      {
        kind: 'followup_check',
        targetId: 'fup_1',
        reason: 'Follow-up check',
        delayMs: 0
      },
      tempDir
    ).item;
    const task = enqueueRuntimeWork(
      {
        kind: 'task_resume',
        targetId: 'task_1',
        reason: 'Resume paused task',
        delayMs: 0
      },
      tempDir
    ).item;
    const reminder = enqueueRuntimeWork(
      {
        kind: 'reminder_sync',
        targetId: 'rem_1',
        reason: 'Due reminder sync',
        delayMs: 0
      },
      tempDir
    ).item;
    const urgentConv = enqueueRuntimeWork(
      {
        kind: 'conversation_review',
        targetId: 'conv_urgent',
        reason: 'Explicitly urgent review',
        payload: { priority: 'urgent' },
        delayMs: 0
      },
      tempDir
    ).item;
    const retriedReminder = enqueueRuntimeWork(
      {
        kind: 'reminder_sync',
        targetId: 'rem_retry',
        reason: 'Previously retried reminder',
        delayMs: 0
      },
      tempDir
    ).item;
    const futureReminder = enqueueRuntimeWork(
      {
        kind: 'reminder_sync',
        targetId: 'rem_future',
        reason: 'Scheduled in the future',
        delayMs: 60_000
      },
      tempDir
    ).item;
    const completedItem = enqueueRuntimeWork(
      {
        kind: 'task_resume',
        targetId: 'task_done',
        reason: 'Already finished',
        delayMs: 0
      },
      tempDir
    ).item;
    const failedItem = enqueueRuntimeWork(
      {
        kind: 'task_resume',
        targetId: 'task_failed',
        reason: 'Terminal failure',
        delayMs: 0
      },
      tempDir
    ).item;

    // Mutate retry/status fields directly to verify non-resumption & anti-starvation
    const raw = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    for (const item of raw) {
      if (item.id === retriedReminder.id) {
        item.attempts = 1;
        item.nextRunAt = new Date(baseTime - 5000).toISOString();
      } else if (item.id === reminder.id) {
        item.nextRunAt = new Date(baseTime - 1000).toISOString();
      } else if (item.id === completedItem.id) {
        item.status = 'completed';
      } else if (item.id === failedItem.id) {
        item.status = 'failed';
      } else if (item.id === futureReminder.id) {
        item.nextRunAt = new Date(baseTime + 60_000).toISOString();
      } else if (item.id === conv.id || item.id === followup.id || item.id === task.id || item.id === urgentConv.id) {
        item.nextRunAt = new Date(baseTime - 1000).toISOString();
      }
    }
    fs.writeFileSync(queueFile, JSON.stringify(raw, null, 2), 'utf8');

    const claimedIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const next = claimNextRuntimeWorkItem(baseTime, tempDir);
      assert.ok(next, `Expected eligible work item #${i + 1}`);
      claimedIds.push(next.id);
      finishRuntimeWorkItem(next.id, { success: true }, tempDir);
    }

    // Should strictly follow: explicit urgent > fresh reminder > retried reminder > task_resume > followup > conversation_review
    assert.deepEqual(claimedIds, [
      urgentConv.id,
      reminder.id,
      retriedReminder.id,
      task.id,
      followup.id,
      conv.id
    ]);

    // Future, completed, and failed items must never be claimed
    const noneLeft = claimNextRuntimeWorkItem(baseTime, tempDir);
    assert.equal(noneLeft, null);

    const remaining = listRuntimeWorkQueue(tempDir);
    assert.equal(remaining.find((i) => i.id === completedItem.id)?.status, 'completed');
    assert.equal(remaining.find((i) => i.id === failedItem.id)?.status, 'failed');
    assert.equal(remaining.find((i) => i.id === futureReminder.id)?.status, 'queued');
  });

  it('verifies structured tool outcomes and blocks bare/empty success payloads', () => {
    // 1. Empty web search blocked
    const emptySearch = verifyToolOutcome({
      toolName: 'larua_web_search',
      success: true,
      data: { results: [] }
    });
    assert.equal(emptySearch.verified, false);
    assert.equal(emptySearch.status, 'unverified');
    assert.ok(emptySearch.missingEvidence && emptySearch.missingEvidence.length > 0);

    // 2. Sourced web search passes
    const validSearch = verifyToolOutcome({
      toolName: 'larua_web_search',
      success: true,
      data: {
        results: [{ title: 'Example', url: 'https://example.com/article', snippet: 'Verified text' }]
      }
    });
    assert.equal(validSearch.verified, true);
    assert.equal(validSearch.status, 'verified');

    // 3. Empty file inspection blocked
    const emptyFile = verifyToolOutcome({
      toolName: 'larua_inspect_file',
      success: true,
      data: { content: '   ' }
    });
    assert.equal(emptyFile.verified, false);
    assert.equal(emptyFile.status, 'unverified');

    // 4. Bare workspace write blocked; evidenced write passes
    const bareWrite = verifyToolOutcome({
      toolName: 'larua_write_file',
      success: true,
      data: {}
    });
    assert.equal(bareWrite.verified, false);
    assert.equal(bareWrite.status, 'unverified');

    const realWrite = verifyToolOutcome({
      toolName: 'larua_write_file',
      success: true,
      data: { path: 'notes/test.md', bytesWritten: 42, newSha256: 'abcdef1234567890' }
    });
    assert.equal(realWrite.verified, true);

    // 5. ID-less memory write blocked; valid action passes
    const bareMem = verifyToolOutcome({
      toolName: 'larua_record_memory',
      success: true,
      data: {}
    });
    assert.equal(bareMem.verified, false);

    const realMem = verifyToolOutcome({
      toolName: 'larua_record_memory',
      success: true,
      data: { success: true, action: 'created', entry: { id: 'mem_1', key: 'pref' } }
    });
    assert.equal(realMem.verified, true);

    // 6. Outbound email accepted marks verified WITH uncertainty about final recipient delivery
    const acceptedEmail = verifyToolOutcome({
      toolName: 'larua_email_manage',
      args: { action: 'send' },
      success: true,
      data: { messageId: 'gmail_123', status: 'provider_accepted' }
    });
    assert.equal(acceptedEmail.verified, true);
    assert.ok(acceptedEmail.uncertainty && /not yet confirmed/i.test(acceptedEmail.uncertainty));

    // 7. ID-less outbound SMS blocked
    const bareSms = verifyToolOutcome({
      toolName: 'larua_sms_manage',
      args: { action: 'send' },
      success: true,
      data: {}
    });
    assert.equal(bareSms.verified, false);

    // 8. Missing user OAuth classifies recovery as awaiting_user_direction
    const authFail = verifyToolOutcome({
      toolName: 'larua_email_manage',
      args: { action: 'list' },
      success: false,
      error: 'GMAIL_AUTH_REQUIRED: Please sign in with Google'
    });
    assert.equal(authFail.verified, false);
    assert.equal(authFail.recoveryStatus, 'awaiting_user_direction');
  });

  it('closes the outcome learning loop into live reflection context and self-improvement observation', () => {
    recordOperationalOutcome(
      {
        domain: 'research',
        category: 'tool_execution',
        success: true,
        verificationPassed: false,
        summary: 'Tool larua_web_search returned unverified output: empty results',
        toolName: 'larua_web_search',
        failedStep: 'larua_web_search',
        failureReason: 'Web search returned success without verifiable evidence (non-empty results array)',
        provenance: 'runtime_claim_validator',
        uncertainty: 'Search output could not be corroborated against live source URLs.',
        recoveryStatus: 'awaiting_repair'
      },
      tempDir
    );
    recordOperationalOutcome(
      {
        domain: 'general',
        category: 'tool_execution',
        success: false,
        verificationPassed: false,
        summary: 'Tool larua_email_manage failed: GMAIL_AUTH_REQUIRED',
        toolName: 'larua_email_manage',
        failedStep: 'larua_email_manage',
        failureReason: 'GMAIL_AUTH_REQUIRED: sign in required',
        provenance: 'chat_owner_turn',
        recoveryStatus: 'awaiting_user_direction'
      },
      tempDir
    );
    recordOperationalOutcome(
      {
        domain: 'general',
        category: 'tool_execution',
        success: true,
        verificationPassed: true,
        summary: 'Verified reminder creation',
        toolName: 'larua_create_reminder',
        recoveryStatus: 'none'
      },
      tempDir
    );

    const loaded = loadOperationalOutcomes(tempDir);
    assert.equal(loaded.length, 3);
    assert.equal(loaded[2].failedStep, 'larua_web_search');
    assert.equal(loaded[2].recoveryStatus, 'awaiting_repair');
    assert.equal(loaded[1].recoveryStatus, 'awaiting_user_direction');

    const patterns = summarizeToolOutcomePatterns({ customStorageDir: tempDir });
    assert.equal(patterns.length, 2);
    assert.equal(shouldAdjustToolApproach('larua_web_search', tempDir).adjust, true);
    assert.equal(shouldAdjustToolApproach('larua_create_reminder', tempDir).adjust, false);

    // buildReflectionPromptContext must surface operational outcome lessons even with 0 turn_reflections
    const promptCtx = buildReflectionPromptContext(4, tempDir);
    assert.match(promptCtx, /OPERATIONAL OUTCOME LESSONS/);
    assert.match(promptCtx, /larua_web_search/);
    assert.match(promptCtx, /Search output could not be corroborated/);
    assert.match(promptCtx, /Google OAuth session/);

    // self_improvement_engine observes the unverified outcome as a recurring_failure signal
    const observed = observeOperationalEvidence({ customBaseDir: tempDir });
    assert.ok(
      observed.some(
        (o) => o.affectedModules.includes('larua_web_search') && o.category === 'recurring_failure'
      ),
      'Expected self_improvement_engine to observe unverified larua_web_search outcome'
    );
  });

  it('tracks provider requests across sources, redacts secrets, and enforces live-vs-background priority lanes', () => {
    const nowMs = Date.now();
    const dailyErr = classifyRequestErrorStatus('HTTP 429: GenerateRequestsPerDayPerProject exceeded');
    assert.equal(dailyErr.status, 'daily_quota_locked');

    const authErr = classifyRequestErrorStatus('HTTP 401: Invalid key AIzaSySecretValue1234567890');
    assert.equal(authErr.status, 'auth_error');
    assert.ok(!authErr.errorMessage.includes('AIzaSySecretValue1234567890'));

    // Record healthy live chat + transient rate limit on flash-lite
    recordProviderRequest(
      {
        source: 'chat',
        providerId: 'gemini',
        modelName: 'gemini-3.5-flash-lite',
        status: 'ok',
        inputTokens: 400,
        outputTokens: 120,
        latencyMs: 320,
        timestamp: new Date(nowMs - 60_000).toISOString()
      },
      tempDir
    );
    recordProviderRequest(
      {
        source: 'learning',
        providerId: 'gemini',
        modelName: 'gemini-3.5-flash-lite',
        status: 'rate_limited',
        errorClass: 'RATE_LIMITED',
        errorMessage: '429 RPM exceeded',
        latencyMs: 120,
        timestamp: new Date(nowMs - 10_000).toISOString()
      },
      tempDir
    );
    // Daily quota lock on hydrogen
    recordProviderRequest(
      {
        source: 'task',
        providerId: 'gemini',
        modelName: 'gemini-4-hydrogen',
        status: 'daily_quota_locked',
        errorClass: 'DAILY_QUOTA_LOCKED',
        errorMessage: 'Daily limit hit',
        timestamp: new Date(nowMs - 10_000).toISOString()
      },
      tempDir
    );

    const summary = getProviderLedgerSummary({ nowMs, customBaseDir: tempDir });
    assert.equal(summary.totalRequests, 3);
    assert.equal(summary.totalInputTokens, 400);
    assert.equal(summary.totalOutputTokens, 120);
    assert.equal(summary.hasQuotaPressure, true);
    assert.equal(summary.hasDailyLock, true);

    // Priority lane: background yields on rate-limited flash-lite; live chat keeps flash-lite while skipping daily-locked hydrogen
    const bgBudget = evaluateProviderBudget({
      source: 'learning',
      providerId: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      nowMs,
      customBaseDir: tempDir
    });
    assert.equal(bgBudget.allowed, false);
    assert.equal(bgBudget.strategy, 'retry_later_quota');

    const chatBudget = evaluateProviderBudget({
      source: 'chat',
      providerId: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      nowMs,
      customBaseDir: tempDir
    });
    assert.equal(chatBudget.allowed, true);

    const routing = selectPriorityProviderOrder({ source: 'chat', nowMs, customBaseDir: tempDir });
    assert.deepEqual(routing.candidates, ['gemini-3.5-flash-lite', 'deterministic-manifest-engine']);
    assert.equal(routing.deferred.length, 1);
    assert.equal(routing.deferred[0].engineId, 'gemini-4-hydrogen');

    const envDiag = getEnvironmentReadinessDiagnostics();
    assert.equal(typeof envDiag.geminiConfigured, 'boolean');
    assert.ok(Array.isArray(envDiag.warnings));
  });

  it('backs off adaptively when idle or quota-locked and applies explicit failure strategies without spam retries', () => {
    // Adaptive backoff checks
    const active = computeAdaptivePulseIntervalMs({
      baseIntervalMs: 20_000,
      idleStreak: 4,
      hasActiveWork: true,
      hasQuotaPressure: false,
      hasDailyLock: false
    });
    assert.equal(active.mode, 'active');
    assert.equal(active.intervalMs, 20_000);

    const idle1 = computeAdaptivePulseIntervalMs({
      baseIntervalMs: 20_000,
      idleStreak: 1,
      hasActiveWork: false,
      hasQuotaPressure: false,
      hasDailyLock: false
    });
    const idle4 = computeAdaptivePulseIntervalMs({
      baseIntervalMs: 20_000,
      idleStreak: 4,
      hasActiveWork: false,
      hasQuotaPressure: false,
      hasDailyLock: false
    });
    assert.equal(idle1.mode, 'idle_backoff');
    assert.ok(idle4.intervalMs > idle1.intervalMs);

    const dailyLock = computeAdaptivePulseIntervalMs({
      baseIntervalMs: 20_000,
      idleStreak: 0,
      hasActiveWork: false,
      hasQuotaPressure: true,
      hasDailyLock: true
    });
    assert.equal(dailyLock.mode, 'quota_backoff');
    assert.ok(dailyLock.intervalMs >= 300_000);

    // Queue failure strategies
    assert.equal(classifyWorkFailureStrategy('HTTP 401 API_KEY_INVALID'), 'needs_credentials');
    assert.equal(classifyWorkFailureStrategy('HTTP 429 RESOURCE_EXHAUSTED'), 'retry_later_quota');
    assert.equal(classifyWorkFailureStrategy('APPROVAL_REQUIRED: financial commitment'), 'needs_user_decision');
    assert.equal(classifyWorkFailureStrategy('ECONNRESET transient socket drop'), 'retry_transient');

    const authItem = enqueueRuntimeWork(
      { kind: 'followup_check', targetId: 'auth_fail', reason: 'Sync email' },
      tempDir
    ).item;
    const claimedAuth = claimNextRuntimeWorkItem(Date.now(), tempDir);
    assert.equal(claimedAuth?.id, authItem.id);
    const finishedAuth = finishRuntimeWorkItem(
      authItem.id,
      { success: false, error: 'GMAIL_AUTH_REQUIRED: sign in', retryable: true },
      tempDir
    );
    assert.equal(finishedAuth?.status, 'failed');
    assert.equal(finishedAuth?.recoveryStrategy, 'needs_credentials');

    const quotaItem = enqueueRuntimeWork(
      { kind: 'task_resume', targetId: 'quota_fail', reason: 'Resume task' },
      tempDir
    ).item;
    const claimedQuota = claimNextRuntimeWorkItem(Date.now(), tempDir);
    assert.equal(claimedQuota?.id, quotaItem.id);
    const beforeMs = Date.now();
    const finishedQuota = finishRuntimeWorkItem(
      quotaItem.id,
      { success: false, error: 'HTTP 429 RESOURCE_EXHAUSTED', retryable: true },
      tempDir
    );
    assert.equal(finishedQuota?.status, 'queued');
    assert.equal(finishedQuota?.recoveryStrategy, 'retry_later_quota');
    assert.ok(Date.parse(finishedQuota!.nextRunAt) - beforeMs >= 4.5 * 60_000);
  });

  it('builds a citation-backed session catch-up brief strictly from immutable state rows', () => {
    const nowMs = Date.now();
    const emptyBrief = buildSessionCatchUpBrief({ nowMs, customStorageDir: tempDir });
    assert.equal(emptyBrief.hasNotableState, false);
    assert.equal(emptyBrief.citationsCount, 0);

    const req = recordProviderRequest(
      {
        source: 'chat',
        providerId: 'gemini',
        modelName: 'gemini-4-hydrogen',
        status: 'daily_quota_locked',
        errorMessage: 'Daily quota exhausted',
        timestamp: new Date(nowMs - 30_000).toISOString()
      },
      tempDir
    );
    const out = recordOperationalOutcome(
      {
        domain: 'research',
        category: 'tool_execution',
        success: true,
        verificationPassed: false,
        summary: 'Search lacked URLs',
        toolName: 'larua_web_search'
      },
      tempDir
    );
    const wrk = enqueueRuntimeWork(
      { kind: 'followup_check', targetId: 'brief_wrk', reason: 'Blocked sync' },
      tempDir
    ).item;
    finishRuntimeWorkItem(wrk.id, { success: false, error: 'TELEGRAM_NOT_CONFIGURED' }, tempDir);

    const brief = buildSessionCatchUpBrief({
      sinceIso: new Date(nowMs - 3_600_000).toISOString(),
      nowMs,
      customStorageDir: tempDir
    });
    assert.equal(brief.hasNotableState, true);
    assert.equal(brief.citationsCount, 3);
    assert.ok(brief.promptBlock.includes(req.id));
    assert.ok(brief.promptBlock.includes(out.id));
    assert.ok(brief.promptBlock.includes(wrk.id));
  });

  it('computes real-world calendar context, passage-of-time gap kinds, date shifts, and aged threads', () => {
    // Sunday Dec 20, 2026 11:30 AM PST (19:30 UTC)
    const sunMs = Date.parse('2026-12-20T19:30:00.000Z');
    const overnight = computePassageOfTimeContext({
      nowMs: sunMs,
      timezone: 'America/Los_Angeles',
      lastTurnTimestamp: '2026-12-19T22:00:00.000Z', // Saturday 2 PM PST
      elapsedSinceLastTurnMs: 21.5 * 3_600_000,
      taskDurations: [
        {
          id: 'task_stale_1',
          objective: 'Finish architecture review',
          status: 'paused',
          startedAt: '2026-12-17T19:30:00.000Z',
          updatedAt: '2026-12-18T19:30:00.000Z',
          elapsedMs: 72 * 3_600_000,
          elapsedLabel: '3d'
        }
      ]
    });
    assert.equal(overnight.weekdayName, 'Sunday');
    assert.equal(overnight.isWeekend, true);
    assert.equal(overnight.calendarDateLocal, 'December 20, 2026');
    assert.equal(overnight.partOfMonth, 'mid_month');
    assert.equal(overnight.temporalShiftDetected, true);
    assert.equal(overnight.gapKind, 'overnight');
    assert.equal(overnight.agedThreads.length, 1);
    assert.equal(overnight.agedThreads[0].id, 'task_stale_1');

    const absence = computePassageOfTimeContext({
      nowMs: sunMs,
      timezone: 'America/Los_Angeles',
      lastTurnTimestamp: '2026-12-01T19:30:00.000Z',
      elapsedSinceLastTurnMs: 19 * 86_400_000
    });
    assert.equal(absence.gapKind, 'extended_absence');

    const block = buildTemporalPromptBlock({ nowMs: sunMs, timezone: 'America/Los_Angeles', customBaseDir: tempDir });
    assert.match(block, /Real-World Calendar Context: Sunday, December 20, 2026/);
    assert.match(block, /Passage of Time:/);
  });

  it('consolidates fragmented memory stores losslessly with duplicate/divergent graph links and zero char loss', () => {
    fs.writeFileSync(
      path.join(tempDir, 'unified_memory.json'),
      JSON.stringify({
        items: [
          {
            id: 'u1',
            key: 'project_goal',
            type: 'PROJECT_DECISION',
            content: 'Build verified autonomy without routine approval gates.',
            createdAt: '2026-12-19T10:00:00Z',
            confidence: 0.95,
            verified: true
          }
        ]
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tempDir, 'long_term_memory.json'),
      JSON.stringify([
        {
          id: 'l1',
          key: 'project_goal',
          content: 'Build verified autonomy without routine approval gates.',
          createdAt: '2026-12-19T12:00:00Z',
          confidence: 0.98
        }
      ]),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tempDir, 'knowledge_base.json'),
      JSON.stringify({
        items: [
          {
            id: 'k1',
            key: 'project_goal',
            category: 'concept',
            statement: 'Prioritize live chat quota ahead of background learning.',
            createdAt: '2026-12-20T06:00:00Z',
            confidence: 0.95
          }
        ]
      }),
      'utf8'
    );

    const report1 = runLosslessMemoryConsolidation({ customBaseDir: tempDir, recordReceipt: false });
    assert.equal(report1.sourcesScanned.unifiedMemory, 1);
    assert.equal(report1.sourcesScanned.longTermMemory, 1);
    assert.equal(report1.sourcesScanned.knowledgeBase, 1);
    assert.equal(report1.recordsIngested, 3);
    assert.equal(report1.exactDuplicateClusters, 1);
    assert.equal(report1.preservedAliasesCount, 1);
    assert.equal(report1.divergentTopicPairsDetected, 1);
    assert.equal(report1.informationLossChars, 0);
    assert.equal(report1.integrityVerified, true);

    // Verify all 3 original records & cross-links exist verbatim in Century Memory
    withCenturyMemory(tempDir, (mem) => {
      assert.equal(
        mem.readRecord('UMEM-u1')?.content,
        'Build verified autonomy without routine approval gates.'
      );
      assert.equal(
        mem.readRecord('LTM-l1')?.content,
        'Build verified autonomy without routine approval gates.'
      );
      assert.equal(
        mem.readRecord('KB-k1')?.content,
        'Prioritize live chat quota ahead of background learning.'
      );
      const l1Edges = mem.getEdges('LTM-l1', 'source');
      assert.ok(l1Edges.some((e) => e.targetId === 'UMEM-u1' && e.relation === 'same_content_as'));
      const k1Edges = mem.getEdges('KB-k1', 'source');
      assert.ok(k1Edges.some((e) => e.targetId === 'UMEM-u1' && e.relation === 'divergent_claim_same_topic'));
    });

    // Idempotent re-run creates 0 duplicate ingests and 0 duplicate edges
    const report2 = runLosslessMemoryConsolidation({ customBaseDir: tempDir, recordReceipt: false });
    assert.equal(report2.recordsIngested, 0);
    assert.equal(report2.recordsAlreadyPresent, 3);
    assert.equal(report2.duplicateLinksCreated, 0);
    assert.equal(report2.topicLinksCreated, 0);
    assert.equal(report2.integrityVerified, true);
  });

  it('routes reverse-engineering/bottleneck and divergent/outside-the-box prompts to grounded reasoning frames', () => {
    const rev = routePromptStrategy('Help me reverse engineer why this queue keeps hitting a bottleneck');
    assert.equal(rev.name, 'First-Principles & Reverse Engineering');
    assert.equal(rev.temperature, 0.35);

    const div = routePromptStrategy('Give me an unconventional outside the box angle on this design');
    assert.equal(div.name, 'Divergent & Outside-the-Box Reasoning');
    assert.equal(div.temperature, 0.65);

    const norm = routePromptStrategy('Good morning, how are you?');
    assert.equal(norm.name, 'Personal Assistant Deliberation');
  });
});
