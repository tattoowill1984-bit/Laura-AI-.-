import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listStagedProposals,
  recordInboundSms,
  resolveStagedProposal,
  runProactiveInboundTriage,
  upsertContact
} from '../communications_engine.js';
import {
  createLogisticsPlan,
  getLogisticsPlanById,
  runProactiveLogisticsScan
} from '../logistics_planner.js';
import { listReminders } from '../reminders_engine.js';
import { createBoundedTask } from '../bounded_tasks.js';
import { executeCoordinatedGoal } from '../assistant_coordinator.js';

describe('Proactive Autonomy Execution (Prep Steps, Inbound Triage & Staged Drafts)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-proactive-auto-'));

  after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  it('1. Auto-executes Larua-owned logistics preparation steps and stages participant outreach drafts without auto-sending', async () => {
    upsertContact(
      {
        name: 'Alex Morgan',
        email: 'alex.morgan@example.com'
      },
      tmpDir
    );

    const futureTarget = new Date(Date.now() + 10 * 3_600_000).toISOString();
    const { plan } = await createLogisticsPlan(
      {
        title: 'Partner Sync with Alex',
        category: 'meeting_prep',
        participants: ['Alex Morgan'],
        targetAt: futureTarget,
        autoProvisionReminders: false,
        autoCreateFollowup: false
      },
      tmpDir
    );

    const initialScore = plan.readinessScore;

    const scan = await runProactiveLogisticsScan({
      customBaseDir: tmpDir,
      autoProvisionMissingPrep: true,
      autoExecuteLaruaSteps: true
    });

    assert.ok(scan.completedItemsCount >= 1, 'Expected at least 1 Larua-owned prep step completed');
    assert.ok(scan.stagedProposalsCount >= 1, 'Expected participant coordination email draft staged');

    const refreshed = getLogisticsPlanById(plan.id, tmpDir);
    assert.ok(refreshed);
    const prepItem = refreshed.items.find((i) => i.owner === 'larua' && i.phase === 'preparation');
    assert.equal(prepItem?.status, 'completed');
    assert.match(prepItem?.notes || '', /Auto-prepared context brief/i);
    assert.ok(refreshed.readinessScore > initialScore, 'Expected readinessScore to increase automatically');

    const pending = listStagedProposals(tmpDir);
    const planProp = pending.find((p) => p.linkedPlanId === plan.id);
    assert.ok(planProp, 'Expected staged proposal linked to logistics plan');
    assert.equal(planProp.status, 'pending_approval');
    assert.equal(planProp.channel, 'email');
    assert.equal(planProp.exactParams.to, 'alex.morgan@example.com');
  });

  it('2. Triages inbound SMS/emails, ignores noreply/OTP noise, extracts concrete reminders, and stages idempotent reply drafts', async () => {
    const commsPath = path.join(tmpDir, 'communications.json');
    const existingStore = fs.existsSync(commsPath)
      ? JSON.parse(fs.readFileSync(commsPath, 'utf8'))
      : { messages: [], contacts: [] };
    existingStore.messages.unshift({
      id: 'comm_otp_test_1',
      channel: 'email',
      direction: 'inbound',
      participant: 'noreply@accounts.example.com',
      participantName: 'Security',
      subject: 'Your verification code is 481920',
      bodyPreview: 'Use security code 481920 to complete verification. Do not reply.',
      status: 'received',
      executionPath: 'direct_gmail_api',
      timestamp: new Date().toISOString()
    });
    fs.writeFileSync(commsPath, JSON.stringify(existingStore, null, 2), 'utf8');

    recordInboundSms(
      {
        from: '+15552345678',
        to: '+15550001111',
        body: 'Hey, can we confirm the supply pickup tomorrow at 2:30 PM? Let me know if that works.',
        messageSid: 'SM_TRIAGE_TEST_1'
      },
      tmpDir
    );

    const firstPass = await runProactiveInboundTriage({
      customBaseDir: tmpDir,
      timezone: 'UTC'
    });

    assert.ok(firstPass.triagedCount >= 2);
    assert.ok(
      firstPass.stagedProposals.every((p) => !p.exactParams.to.includes('noreply')),
      'Automated noreply OTP emails must not generate staged reply drafts'
    );

    const smsDraft = firstPass.stagedProposals.find((p) => p.channel === 'sms' && p.exactParams.to === '+15552345678');
    assert.ok(smsDraft, 'Expected SMS reply draft staged for inbound question');
    assert.equal(smsDraft.status, 'pending_approval');

    assert.ok(firstPass.createdReminders.length >= 1, 'Expected reminder extracted from inbound time request');
    const reminders = listReminders(tmpDir);
    assert.ok(reminders.some((r) => r.id === firstPass.createdReminders[0].id));

    // Second pass must not duplicate reminders or staged proposals
    const secondPass = await runProactiveInboundTriage({
      customBaseDir: tmpDir,
      timezone: 'UTC'
    });
    assert.equal(secondPass.triagedCount, 0);
    assert.equal(secondPass.createdReminders.length, 0);
    assert.equal(secondPass.stagedProposals.length, 0);

    // Resolving via dismiss moves proposal out of pending queue cleanly
    const dismissed = await resolveStagedProposal(smsDraft.id, {
      action: 'dismiss',
      customBaseDir: tmpDir
    });
    assert.equal(dismissed.success, true);
    assert.equal(dismissed.proposal?.status, 'cancelled');
    assert.ok(!listStagedProposals(tmpDir).some((p) => p.id === smsDraft.id));
  });

  it('3. BoundedTask plans comms & follow-up steps and Coordinator surfaces pendingProposals', async () => {
    const bt = createBoundedTask({
      objective: 'Check my Gmail inbox and review open follow-up commitments for Alex',
      maxSteps: 5,
      customBaseDir: tmpDir
    });
    assert.ok(bt.steps.some((s) => s.toolName === 'larua_email_manage'));
    assert.ok(bt.steps.some((s) => s.toolName === 'larua_manage_followup'));

    const coord = await executeCoordinatedGoal(
      { workflow: 'daily_briefing', timezone: 'UTC' },
      { customBaseDir: tmpDir, authorizedByUser: true }
    );
    assert.equal(coord.success, true);
    assert.ok(Array.isArray(coord.briefing.pendingProposals));
    assert.ok(coord.briefing.pendingProposals.length >= 1);
  });
});
