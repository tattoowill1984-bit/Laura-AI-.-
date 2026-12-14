import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  buildUnifiedCoordinatorBriefing,
  executeCoordinatedGoal
} from '../assistant_coordinator.js';
import {
  getAssistantBriefingSnapshot,
  loadFollowUpStore,
  runSituationalObservationPass
} from '../assistant_followup_engine.js';
import {
  recordInboundSms,
  upsertContact
} from '../communications_engine.js';
import {
  UNIFIED_COORDINATOR_TOOL_DECLARATIONS,
  dispatchCompanionChatTool
} from '../larua_control_bridge.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';

describe('Unified Assistant Coordinator & Cross-Subsystem Cohesion', () => {
  let tempRoot: string;
  let tempStateDir: string;

  before(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-unified-coord-'));
    tempStateDir = path.join(tempRoot, '.sovereign_state');
    fs.mkdirSync(tempStateDir, { recursive: true });
  });

  after(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('registers unified coordinator tool declarations without altering legacy array lengths', () => {
    assert.equal(UNIFIED_COORDINATOR_TOOL_DECLARATIONS.length, 2);
    const names = UNIFIED_COORDINATOR_TOOL_DECLARATIONS.map((d) => d.name);
    assert.ok(names.includes('larua_get_unified_briefing'));
    assert.ok(names.includes('larua_coordinate_workflow'));
  });

  it('executes compound goals across logistics, reminders, contacts, and follow-ups in one pass while gating outbound send approval', async () => {
    upsertContact(
      {
        name: 'Oakridge Vet Clinic',
        phone: '+15551239999',
        email: 'care@oakridgevet.example',
        relationship: 'veterinarian'
      },
      tempStateDir
    );

    const futureTarget = new Date(Date.now() + 26 * 3600_000).toISOString();
    const res = await executeCoordinatedGoal(
      {
        workflow: 'coordinate_goal',
        goal: 'Remind me tomorrow at 9am to call Oakridge Vet Clinic and build a prep checklist for the kittens',
        targetAt: futureTarget,
        timezone: 'UTC',
        participants: ['Oakridge Vet Clinic'],
        recipient: 'Oakridge Vet Clinic',
        messageSubject: 'Kitten booster shot appointment',
        messageBody: 'Hi Oakridge Vet Clinic, do you have any openings this week for kitten booster shots?'
      },
      {
        customBaseDir: tempStateDir,
        authorizedByUser: true,
        source: 'unit_test_coordinator'
      }
    );

    assert.equal(res.success, true);
    assert.equal(res.workflow, 'coordinate_goal');
    assert.ok(res.receiptId.startsWith('rcpt_'));
    assert.ok(res.createdReminder, 'Should schedule natural-language reminder');
    assert.ok(res.createdPlan, 'Should create phased logistics plan');
    assert.ok(res.contactsResolved && res.contactsResolved.length >= 1, 'Should resolve Oakridge Vet Clinic contact');
    assert.equal(res.pendingOutboundProposal?.status, 'pending_approval');
    assert.equal(res.pendingOutboundProposal?.exactParams.resolvedRecipient, 'care@oakridgevet.example');
    assert.ok(res.coordinatedActions.length >= 3);
  });

  it('cross-correlates inbound SMS replies with active logistics plans and open commitments in situational observation', () => {
    const inbound = recordInboundSms(
      {
        from: '+15551239999',
        senderName: 'Oakridge Vet Clinic',
        body: 'We have an opening Thursday at 10am for the kittens!',
        provider: 'android_bridge',
        messageSid: 'and_in_vet_001'
      },
      tempStateDir
    );
    assert.ok(inbound.record.id);

    const obs = runSituationalObservationPass({ customBaseDir: tempStateDir });
    const smsNotice = obs.unreadNotices.find((n) => n.category === 'sms_received');
    assert.ok(smsNotice, 'Should surface inbound SMS notice');
    assert.ok(
      smsNotice.title.includes('relates to plan') || smsNotice.title.includes('updates follow-up'),
      `Expected cross-linked notice title, got: ${smsNotice.title}`
    );

    const store = loadFollowUpStore(tempStateDir);
    const updatedCommitment = store.commitments.find(
      (c) => c.lastEvidenceSummary && c.lastEvidenceSummary.includes('Inbound SMS from')
    );
    assert.ok(updatedCommitment, 'Should update matching commitment evidence with inbound SMS reply');
  });

  it('aggregates unified state and suggested delegations across getAssistantBriefingSnapshot and dispatchCompanionChatTool', async () => {
    const unified = buildUnifiedCoordinatorBriefing({ customBaseDir: tempStateDir });
    assert.ok(unified.activeLogisticsPlansCount && unified.activeLogisticsPlansCount >= 1);
    assert.ok(unified.channels);
    assert.ok(unified.channels.recentInboundSms.length >= 1);
    assert.ok(unified.suggestedDelegations && unified.suggestedDelegations.length >= 1);

    const snapshot = getAssistantBriefingSnapshot(tempStateDir);
    assert.equal(snapshot.activeLogisticsPlansCount, unified.activeLogisticsPlansCount);
    assert.ok(Array.isArray(snapshot.suggestedDelegations));

    const toolBriefing = await dispatchCompanionChatTool(
      'larua_get_unified_briefing',
      {},
      { customRoot: tempRoot, authorizedByUser: true }
    );
    assert.equal(toolBriefing.success, true);
    assert.ok(toolBriefing.data?.activeLogisticsPlansCount >= 1);
  });

  it('routes unified daily briefing through Tier 4 synthesis without disrupting single-tool routes', async () => {
    const observed: any[] = [];
    const briefReply = await synthesizeSovereignIntelligenceResponse(
      'Give me a morning briefing across everything on my plate',
      {
        authorizedByUser: true,
        onToolExecuted: (ev) => observed.push(ev),
        diagnosticContext: { customBaseDir: tempStateDir }
      }
    );
    assert.ok(!briefReply.includes('Coordinated (daily briefing)'), 'Briefing reply should use natural prose without debug labels');
    assert.ok(!briefReply.includes('ActionReceipt:'), 'Briefing reply should not leak ActionReceipt tags into user prose');
    assert.ok(briefReply.includes('pending') && briefReply.includes('active plan'), `Unexpected briefing reply: ${briefReply}`);
    assert.ok(observed.some((ev) => ev.toolName === 'larua_coordinate_workflow' && ev.receipt?.id));

    const conflictReply = await synthesizeSovereignIntelligenceResponse(
      'Hey Larua, can you check schedule conflicts?',
      {
        authorizedByUser: true,
        diagnosticContext: { customBaseDir: tempStateDir }
      }
    );
    assert.ok(conflictReply.includes('Executed deterministically (Tier 4 Bridge):'));
    assert.ok(conflictReply.includes('`larua_manage_logistics`'));
  });
});
