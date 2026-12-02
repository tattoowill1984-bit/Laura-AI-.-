import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  analyzeScheduleAndConflicts,
  buildLogisticsReadinessBrief,
  classifyLogisticsCategory,
  coordinateLogisticsPlan,
  createLogisticsPlan,
  deleteLogisticsPlan,
  loadLogisticsPlans,
  runProactiveLogisticsScan,
  updateLogisticsPlan
} from '../logistics_planner.js';
import { createReminder, deleteReminder } from '../reminders_engine.js';
import { upsertContact } from '../communications_engine.js';
import {
  getAssistantBriefingSnapshot,
  runSituationalObservationPass
} from '../assistant_followup_engine.js';
import {
  createBoundedTask,
  deleteBoundedTask,
  runBoundedTaskUntilBoundary
} from '../bounded_tasks.js';
import {
  ASSISTANT_CAPABILITY_TOOL_DECLARATIONS,
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  PROACTIVE_LOGISTICS_TOOL_DECLARATIONS,
  dispatchCompanionChatTool
} from '../larua_control_bridge.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';

describe('Proactive Planning & Logistics Engine', () => {
  let tmpBaseDir = '';
  const createdReminderIds: string[] = [];
  const createdTaskIds: string[] = [];

  before(() => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-logistics-test-'));
  });

  after(() => {
    for (const rid of createdReminderIds) {
      try {
        deleteReminder(rid, tmpBaseDir);
      } catch {}
    }
    for (const tid of createdTaskIds) {
      try {
        deleteBoundedTask(tid, tmpBaseDir);
      } catch {}
    }
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('1. Classifies logistics domains and detects direct overlaps, tight turnarounds, and missing prep coverage', () => {
    assert.equal(classifyLogisticsCategory('Book Seattle flight and hotel itinerary'), 'travel_or_itinerary');
    assert.equal(classifyLogisticsCategory('Prepare Friday client demo agenda'), 'meeting_prep');
    assert.equal(classifyLogisticsCategory('Coordinate Q4 release rollout and deployment'), 'project_delivery');

    const nowMs = Date.now();
    const targetA = new Date(nowMs + 5 * 3_600_000).toISOString();
    const targetB = new Date(nowMs + 5 * 3_600_000 + 25 * 60_000).toISOString();
    const overdueAt = new Date(nowMs - 90 * 60_000).toISOString();

    const analysis = analyzeScheduleAndConflicts({
      nowMs,
      bufferMinutes: 60,
      customBaseDir: tmpBaseDir,
      remindersOverride: [
        {
          id: 'rem_a',
          title: 'Board Sync',
          dueAt: targetA,
          timezone: 'UTC',
          status: 'pending',
          createdAt: new Date(nowMs).toISOString()
        },
        {
          id: 'rem_b',
          title: 'Vendor Call',
          dueAt: targetB,
          timezone: 'UTC',
          status: 'pending',
          createdAt: new Date(nowMs).toISOString()
        },
        {
          id: 'rem_ov',
          title: 'Submit expense report',
          dueAt: overdueAt,
          timezone: 'UTC',
          status: 'pending',
          createdAt: new Date(nowMs - 120 * 60_000).toISOString()
        }
      ],
      plansOverride: []
    });

    assert.ok(analysis.conflicts.some((c) => c.type === 'tight_turnaround'));
    assert.ok(analysis.conflicts.some((c) => c.type === 'overdue_dependency'));
    assert.ok(analysis.conflicts.some((c) => c.type === 'missing_prep_buffer'));
    assert.ok(analysis.upcomingWindowItems.length >= 2);
  });

  it('2. Creates persistent multi-phase logistics plans, resolves contacts, provisions reminders, and tracks commitments', async () => {
    upsertContact(
      {
        name: 'Alex Morgan',
        email: 'alex@example.com',
        phone: '+15551234567',
        relationship: 'Client lead'
      },
      tmpBaseDir
    );

    const targetAt = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const created = await createLogisticsPlan(
      {
        title: 'Friday Client Demo',
        objective: 'Prepare and coordinate Friday client demo with Alex Morgan',
        targetAt,
        timezone: 'UTC',
        location: 'Conference Room B / Meet',
        participants: ['Alex Morgan', 'Unknown Guest'],
        autoProvisionReminders: true,
        autoCreateFollowup: true
      },
      tmpBaseDir
    );

    for (const r of created.createdReminders) {
      createdReminderIds.push(r.id);
    }

    assert.ok(created.plan.id.startsWith('lp_'));
    assert.equal(created.plan.category, 'meeting_prep');
    assert.equal(created.plan.items.length, 4);
    assert.equal(created.createdReminders.length, 2);
    assert.ok(created.plan.linkedCommitmentId);
    assert.ok(created.receipt.id.startsWith('rcpt_'));

    const alex = created.plan.participants.find((p) => p.name === 'Alex Morgan');
    const unknown = created.plan.participants.find((p) => p.name === 'Unknown Guest');
    assert.equal(alex?.channelStatus, 'email_and_sms');
    assert.equal(unknown?.channelStatus, 'missing_contact');
    assert.ok(created.plan.conflicts.some((c) => c.type === 'missing_channel'));

    const loaded = loadLogisticsPlans(tmpBaseDir);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].id, created.plan.id);

    const briefing = getAssistantBriefingSnapshot(tmpBaseDir);
    assert.ok(briefing.openCommitments.some((c) => c.id === created.plan.linkedCommitmentId));
  });

  it('3. Coordinates checklist execution, updates readiness score, auto-completes commitment, and avoids fake comms', async () => {
    const plan = loadLogisticsPlans(tmpBaseDir)[0];
    assert.ok(plan);

    // Coordinate partial completion + attempt SMS notification (no Twilio credentials configured -> honest failure)
    const partial = await coordinateLogisticsPlan(
      plan.id,
      {
        completeItemIds: [plan.items[0].id],
        addItems: [{ title: 'Confirm projector adapter', phase: 'preparation' }],
        notifyParticipants: true,
        channel: 'sms',
        authorizedByUser: true
      },
      tmpBaseDir
    );
    for (const r of partial.newlyProvisionedReminders) {
      createdReminderIds.push(r.id);
    }
    assert.equal(partial.plan.items.length, 5);
    assert.equal(partial.plan.items[0].status, 'completed');
    assert.ok(partial.plan.readinessScore > 0);
    assert.equal(partial.notificationsAttempted.length, 2);

    // Complete all remaining checklist items -> auto-completes plan & linked follow-up commitment
    const remainingIds = partial.plan.items.map((i) => i.id);
    const finished = await coordinateLogisticsPlan(
      plan.id,
      { completeItemIds: remainingIds, authorizedByUser: true },
      tmpBaseDir
    );
    assert.equal(finished.plan.status, 'completed');
    assert.equal(finished.plan.readinessScore, 100);
    assert.ok(finished.plan.completedAt);

    const briefing = getAssistantBriefingSnapshot(tmpBaseDir);
    assert.equal(
      briefing.openCommitments.some((c) => c.id === plan.linkedCommitmentId),
      false
    );

    const toggled = updateLogisticsPlan(plan.id, { toggleItemId: remainingIds[0], status: 'active' }, tmpBaseDir);
    assert.equal(toggled?.status, 'active');
    assert.equal(deleteLogisticsPlan(plan.id, tmpBaseDir), true);
  });

  it('4. Proactive logistics scan auto-provisions missing prep reminders and observation pass surfaces notices', async () => {
    const upcomingTarget = new Date(Date.now() + 8 * 3_600_000).toISOString();
    const noRemPlan = await createLogisticsPlan(
      {
        title: 'Airport Departure Check',
        targetAt: upcomingTarget,
        autoProvisionReminders: false,
        autoCreateFollowup: false
      },
      tmpBaseDir
    );

    const scan = await runProactiveLogisticsScan({
      customBaseDir: tmpBaseDir,
      autoProvisionMissingPrep: true
    });
    for (const r of scan.newlyProvisionedReminders) {
      createdReminderIds.push(r.id);
    }
    assert.equal(scan.newlyProvisionedReminders.length, 1);
    assert.ok(scan.autoActionsTaken[0].includes('Airport Departure Check'));

    // Observation pass surfaces schedule_conflict for tight reminders
    const t1 = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const t2 = new Date(Date.now() + 3 * 3_600_000 + 10 * 60_000).toISOString();
    const obs = runSituationalObservationPass({
      customBaseDir: tmpBaseDir,
      remindersOverride: [
        { id: 'r_o1', title: 'Design Review', dueAt: t1, timezone: 'UTC', status: 'pending', createdAt: t1 },
        { id: 'r_o2', title: 'Hiring Sync', dueAt: t2, timezone: 'UTC', status: 'pending', createdAt: t2 }
      ]
    });
    assert.ok(obs.newlyCreatedNotices.some((n) => n.category === 'schedule_conflict'));

    const brief = buildLogisticsReadinessBrief({ customBaseDir: tmpBaseDir });
    assert.ok(brief.activePlansCount >= 1);
    deleteLogisticsPlan(noRemPlan.plan.id, tmpBaseDir);
  });

  it('5. Tool bridge, BoundedTasks logistics planner, and Tier 4 deterministic routing work end-to-end', async () => {
    // Preserve legacy declaration array lengths while adding PROACTIVE_LOGISTICS_TOOL_DECLARATIONS
    assert.equal(COMPANION_CHAT_TOOL_DECLARATIONS.length, 9);
    assert.equal(CHAT_AUTONOMOUS_TOOL_DECLARATIONS.length, 13);
    assert.equal(ASSISTANT_CAPABILITY_TOOL_DECLARATIONS.length, 4);
    assert.equal(PROACTIVE_LOGISTICS_TOOL_DECLARATIONS.length, 2);

    const rem = createReminder({
      title: 'Team Standup Conflict Test',
      dueAt: new Date(Date.now() + 18 * 3_600_000).toISOString(),
      timezone: 'UTC',
      customBaseDir: tmpBaseDir
    });
    createdReminderIds.push(rem.reminder.id);

    // Tool dispatch directly via customRoot
    const toolCreate = await dispatchCompanionChatTool(
      'larua_plan_logistics',
      {
        title: 'Sprint Release Coordination',
        targetAt: new Date(Date.now() + 30 * 3_600_000).toISOString(),
        autoProvisionReminders: false,
        autoCreateFollowup: false
      },
      { customRoot: tmpBaseDir, authorizedByUser: true }
    );
    assert.equal(toolCreate.success, true);
    const createdPlanId = toolCreate.data.plan.id;

    const toolList = await dispatchCompanionChatTool(
      'larua_manage_logistics',
      { action: 'list' },
      { customRoot: tmpBaseDir }
    );
    assert.equal(toolList.success, true);
    assert.ok(toolList.data.plans.some((p: any) => p.id === createdPlanId));

    await dispatchCompanionChatTool(
      'larua_manage_logistics',
      { action: 'delete', planId: createdPlanId },
      { customRoot: tmpBaseDir }
    );

    // BoundedTask auto-plans logistics steps when objective requests planning/coordination
    const bt = createBoundedTask({
      objective: 'Plan and coordinate Tuesday product launch',
      maxSteps: 5,
      customBaseDir: tmpBaseDir
    });
    createdTaskIds.push(bt.id);
    assert.ok(bt.steps.some((s) => s.toolName === 'larua_plan_logistics'));
    const runOut = await runBoundedTaskUntilBoundary(bt.id, {
      authorizedByUser: true,
      customBaseDir: tmpBaseDir
    });
    assert.equal(runOut.task.status, 'completed');
    const createdByTask = runOut.task.steps.find((s) => s.toolName === 'larua_plan_logistics')?.output;
    if (createdByTask?.plan?.id) {
      deleteLogisticsPlan(createdByTask.plan.id, tmpBaseDir);
    }

    // Tier 4 deterministic routing triggers real logistics tools
    const executedTools: string[] = [];
    const conflictResp = await synthesizeSovereignIntelligenceResponse(
      'Hey Larua, can you check schedule conflicts?',
      {
        authorizedByUser: true,
        onToolExecuted: (ev) => executedTools.push(ev.toolName),
        diagnosticContext: { customBaseDir: tmpBaseDir }
      }
    );
    assert.match(conflictResp, /larua_manage_logistics/);
    assert.ok(executedTools.includes('larua_manage_logistics'));

    const planResp = await synthesizeSovereignIntelligenceResponse(
      'Please plan logistics for Q1 Board Offsite',
      {
        authorizedByUser: true,
        onToolExecuted: (ev) => executedTools.push(ev.toolName),
        diagnosticContext: { customBaseDir: tmpBaseDir }
      }
    );
    assert.match(planResp, /larua_plan_logistics/);
    assert.ok(executedTools.includes('larua_plan_logistics'));
    // Clean up plan created by Tier 4 (writes to default .sovereign_state)
    const defaultPlans = loadLogisticsPlans();
    for (const p of defaultPlans) {
      if (p.title === 'Q1 Board Offsite') {
        deleteLogisticsPlan(p.id);
      }
    }
  });
});
