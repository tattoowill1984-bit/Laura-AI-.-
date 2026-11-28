import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.NODE_ENV = 'test';

import {
  acknowledgeNotice,
  buildAssistantBriefingPromptContext,
  createCommitment,
  distillExplorationFinding,
  executeFollowThroughCycle,
  extractAndTrackFollowUpsFromTurn,
  getAssistantBriefingSnapshot,
  loadFollowUpStore,
  runSituationalObservationPass,
  updateCommitmentStatus
} from '../assistant_followup_engine.js';
import {
  appendExperientialEntry,
  ensureSixTierOpenMemoryStore,
  listHistoricalJournal,
  retrieveSixTierMemorySlice,
  updateWorkingWindow,
  upsertSemanticKnowledgeNote
} from '../open_memory_store.js';
import { saveLlmConnectionState, loadLlmConnectionState } from '../llm_connection_manager.js';
import { dispatchCompanionChatTool } from '../larua_control_bridge.js';

describe('Assistant Continuity, Situational Awareness, Follow-Through & Exploration Learning', () => {
  let tmpBaseDir = '';

  before(() => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-continuity-followup-'));
    ensureSixTierOpenMemoryStore(tmpBaseDir);
  });

  after(() => {
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('1. Cross-session continuity preserves latest chronological experiential episodes even on generic catch-up queries', () => {
    appendExperientialEntry(
      {
        episodeType: 'conversation',
        summary: 'User: "Debug PostgreSQL schema migration rollback" -> Larua: "Identified lock timeout on users_idx"',
        outcome: 'success',
        provenance: 'POST /api/chat (gemini-4-hydrogen)',
        tags: ['chat-turn', 'database']
      },
      tmpBaseDir
    );
    updateWorkingWindow(
      {
        activeGoal: 'Debug PostgreSQL schema migration rollback',
        pushNote: 'Focus: database migration lock timeout'
      },
      tmpBaseDir
    );

    const slice = retrieveSixTierMemorySlice('Where did we leave off?', { customBaseDir: tmpBaseDir });
    assert.ok(
      slice.experientialHits.some((e) => e.summary.includes('PostgreSQL schema migration rollback')),
      'Latest chronological episode must surface on generic catch-up queries'
    );
    assert.equal(slice.workingWindow.activeGoal, 'Debug PostgreSQL schema migration rollback');
  });

  it('2. Follow-up extraction tracks genuine commitments and ignores negations/casual chat', () => {
    const ignoredNeg = extractAndTrackFollowUpsFromTurn(
      "Don't follow up on that, never mind.",
      { customBaseDir: tmpBaseDir, autoPlanBoundedTask: false }
    );
    assert.equal(ignoredNeg.trackedCommitments.length, 0);

    const ignoredCasual = extractAndTrackFollowUpsFromTurn('hello there!', {
      customBaseDir: tmpBaseDir,
      autoPlanBoundedTask: false
    });
    assert.equal(ignoredCasual.trackedCommitments.length, 0);

    const tracked = extractAndTrackFollowUpsFromTurn(
      'Keep track of the PostgreSQL migration rollback verification checklist',
      { customBaseDir: tmpBaseDir, autoPlanBoundedTask: false }
    );
    assert.equal(tracked.trackedCommitments.length, 1);
    assert.ok(tracked.trackedCommitments[0].lastReceiptId);

    const hist = listHistoricalJournal(10, tmpBaseDir);
    assert.ok(hist.some((h) => h.eventType === 'FOLLOWUP_COMMITMENT'));
  });

  it('3. Autonomous follow-through executes due commitment check, records evidence, surfaces notice, and respects acknowledgement', async () => {
    upsertSemanticKnowledgeNote(
      {
        key: 'pg_migration_notes',
        title: 'PostgreSQL migration rollback verification checklist',
        summary: 'Lock timeout on users_idx requires CONCURRENTLY index creation before rollback step.',
        provenance: 'session-1-analysis'
      },
      tmpBaseDir
    );

    const created = createCommitment(
      {
        title: 'Verify PostgreSQL migration rollback checklist',
        details: 'Check memory and confirm mitigation details for users_idx lock timeout',
        source: 'assistant_tool',
        checkStrategy: 'memory_and_workspace',
        nextCheckAt: new Date(Date.now() - 5000).toISOString()
      },
      tmpBaseDir
    );
    assert.equal(created.created, true);

    const ft = await executeFollowThroughCycle({
      customBaseDir: tmpBaseDir,
      isAutonomousRunning: false,
      skipBoundedTasks: true,
      nowMs: Date.now()
    });

    const checked = ft.checkedCommitments.find((c) => c.id === created.commitment.id);
    assert.ok(checked, 'Due commitment should be checked');
    assert.equal(checked.checkCount, 1);
    assert.ok(checked.lastEvidenceSummary?.includes('Found'));
    assert.ok(checked.lastReceiptId);

    const notice = ft.newlyCreatedNotices.find((n) => n.linkedEntityId === created.commitment.id);
    assert.ok(notice, 'Follow-through should surface a real unread AssistantNotice');
    assert.equal(notice.status, 'unread');

    // Acknowledge notice and confirm observation pass does not re-spam it
    const acked = acknowledgeNotice(notice.id, 'acknowledged', tmpBaseDir);
    assert.equal(acked?.status, 'acknowledged');

    const secondObs = runSituationalObservationPass({ customBaseDir: tmpBaseDir });
    assert.equal(
      secondObs.unreadNotices.some((n) => n.id === notice.id),
      false
    );

    // Complete commitment and confirm clean state
    const completed = updateCommitmentStatus(
      created.commitment.id,
      'completed',
      'Confirmed CONCURRENTLY fix documented',
      tmpBaseDir
    );
    assert.equal(completed?.status, 'completed');
  });

  it('4. Situational observation detects real triggered reminders, model disconnection, and proactive artifacts — and auto-resolves when cleared', () => {
    // Set active engine health as disconnected in isolated state
    const connState = loadLlmConnectionState(tmpBaseDir);
    connState.health[connState.activeEngineId] = {
      engineId: connState.activeEngineId,
      modelName: connState.activeModelName,
      status: 'disconnected',
      lastCheckedAt: new Date().toISOString(),
      consecutiveFailures: 2,
      disconnectionDetected: true,
      statusReason: 'Simulated outage for situational test'
    };
    saveLlmConnectionState(connState, tmpBaseDir);

    const obs1 = runSituationalObservationPass({
      customBaseDir: tmpBaseDir,
      remindersOverride: [
        {
          id: 'rem_test_1',
          title: 'Review production deploy',
          dueAt: new Date(Date.now() - 1000).toISOString(),
          timezone: 'UTC',
          status: 'triggered',
          createdAt: new Date().toISOString()
        }
      ],
      boundedTasksOverride: [],
      proactiveTasksOverride: [
        {
          id: 'pt_test_1',
          title: 'Nightly security hygiene audit',
          description: 'Checked src/ for client secrets',
          category: 'preventative_security',
          triggerContext: 'test',
          confidence: 0.95,
          estimatedComputeMs: 12,
          executionPolicy: 'autonomous',
          status: 'completed',
          createdAt: new Date().toISOString(),
          artifact: {
            type: 'report',
            title: 'Hygiene Report',
            content: '0 secrets exposed in src/'
          }
        }
      ]
    });

    assert.ok(obs1.unreadNotices.some((n) => n.category === 'reminder_due'));
    assert.ok(obs1.unreadNotices.some((n) => n.category === 'model_health' && n.severity === 'critical'));
    assert.ok(
      obs1.unreadNotices.some(
        (n) => n.category === 'proactive_deliverable' && n.detailText?.includes('0 secrets exposed')
      )
    );

    // Clear reminder & restore model health -> notices resolve automatically
    connState.health[connState.activeEngineId].status = 'connected';
    saveLlmConnectionState(connState, tmpBaseDir);

    const obs2 = runSituationalObservationPass({
      customBaseDir: tmpBaseDir,
      remindersOverride: [],
      boundedTasksOverride: [],
      proactiveTasksOverride: []
    });

    assert.equal(obs2.unreadNotices.some((n) => n.category === 'reminder_due'), false);
    assert.equal(obs2.unreadNotices.some((n) => n.category === 'model_health'), false);
  });

  it('5. Exploration distiller stores grounded web findings into semantic memory and historical journal', () => {
    const distilled = distillExplorationFinding(
      {
        conceptName: 'Distributed Lock Fencing Tokens',
        category: 'systems_concurrency',
        searchResults: [
          {
            title: 'How to do distributed locking',
            url: 'https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html',
            snippet: 'Fencing tokens increase monotonically on every lock grant so stale clients are rejected by storage.'
          }
        ]
      },
      tmpBaseDir
    );

    assert.ok(distilled);
    assert.equal(distilled.storedKey, 'explored_distributed_lock_fencing_tokens');
    assert.ok(distilled.receiptId);

    const slice = retrieveSixTierMemorySlice('fencing tokens distributed lock', { customBaseDir: tmpBaseDir });
    assert.ok(
      slice.semanticKnowledgeHits.some((n) => n.key === 'explored_distributed_lock_fencing_tokens')
    );

    const hist = listHistoricalJournal(10, tmpBaseDir);
    assert.ok(hist.some((h) => h.eventType === 'EXPLORATION_LEARNED'));

    const store = loadFollowUpStore(tmpBaseDir);
    assert.ok(store.notices.some((n) => n.category === 'exploration_learned'));
  });

  it('6. Situational prompt briefing and companion tool expose live cross-session continuity', async () => {
    const briefing = getAssistantBriefingSnapshot(tmpBaseDir);
    assert.ok(briefing.unreadNotices.length >= 1);

    const promptBlock = buildAssistantBriefingPromptContext(tmpBaseDir);
    assert.ok(promptBlock.includes('Active Thread Goal: Debug PostgreSQL schema migration rollback'));
    assert.ok(promptBlock.includes('Recent Cross-Session Continuity'));
    assert.ok(promptBlock.includes('larua_manage_followup'));

    const toolListRes = await dispatchCompanionChatTool('larua_manage_followup', {
      action: 'list_followups'
    });
    assert.equal(toolListRes.success, true);
    assert.ok(typeof toolListRes.data?.summaryLine === 'string');
  });
});
