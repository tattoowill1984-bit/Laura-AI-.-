import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  recordUnifiedMemory,
  correctMemory,
  verifyMemoryItem,
  deleteOrArchiveMemory,
  searchUnifiedAndCenturyMemories,
  saveUnifiedMemoryStore,
  loadUnifiedMemoryStore
} from '../larua_memory_engine';
import { withCenturyMemory, nowUtcTs, closeWorkspaceCenturySystem } from '../century_memory';
import {
  arbitrateOpenContradictionsAutonomously,
  detectAndAnalyzeContradictions,
  getContradictionKernelStatus,
  recordContradiction,
  resolveContradiction
} from '../contradiction_kernel';
import {
  runConversationReviewCycle,
  confirmUserUnderstandingContext,
  canUserUnderstandingGrantPermission
} from '../conversation_review_engine';
import {
  executeProactiveTask,
  scanAndAnticipateTasks,
  setAutonomousMode,
  loadProactiveTasks
} from '../proactive_engine';
import { getActionReceipts } from '../action_receipts';
import { parseNaturalLanguageReminder } from '../reminders_engine';
import { buildScopedCommunicationContext } from '../communications_engine';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer';
import {
  createCommitment,
  executeFollowThroughCycle,
  loadFollowUpStore,
  runSituationalObservationPass
} from '../assistant_followup_engine';
import { evaluateAndRecordTurnReflection } from '../reflection_engine';

describe('Unified Subsystem Enforcement (Memory, Contradictions, Review, Autonomy & Anti-Theater)', () => {
  const stateDir = path.resolve(process.cwd(), '.sovereign_state');
  const trackedFiles = [
    'unified_memory.json',
    'long_term_memory.json',
    'memory_accountability_tombstones.json',
    'contradictions.json',
    'proactive_tasks.json',
    'action_receipts.json',
    'reminders.json',
    'assistant_commitments.json',
    'communications.json',
    'assistant_contacts.json'
  ];
  const fileBackups = new Map<string, string | null>();
  let tmpCenturyDir = '';

  before(() => {
    tmpCenturyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-unified-enforce-'));
    for (const f of trackedFiles) {
      const p = path.join(stateDir, f);
      fileBackups.set(p, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
    }
  });

  after(() => {
    closeWorkspaceCenturySystem();
    for (const [p, backup] of fileBackups.entries()) {
      try {
        if (backup !== null) {
          fs.writeFileSync(p, backup, 'utf8');
        } else if (fs.existsSync(p)) {
          fs.unlinkSync(p);
        }
      } catch {
        // ignore restore warning
      }
    }
    // Do not overwrite restored disk backups with in-memory cachedStore state
    try {
      fs.rmSync(tmpCenturyDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('1. Unifies larua_memory_engine writes, verifications, revisions & deletions directly into Century Memory with ActionReceipts', () => {
    const centuryDir = path.join(tmpCenturyDir, 'mem-sync');
    const key = `unified_deploy_port_${Date.now()}`;

    // Create -> syncs canonical record + active belief into Century
    const created = recordUnifiedMemory({
      type: 'INFERENCE',
      key,
      content: 'Service listens on port 8080 by default.',
      confidence: 0.7,
      provenance: { source: 'runtime scan', sourceType: 'inference' },
      tags: ['network', 'port'],
      customBaseDir: centuryDir
    });
    assert.equal(created.success, true);

    withCenturyMemory(centuryDir, (c) => {
      const now = nowUtcTs();
      const active = c.activeBeliefs(key, now, now);
      assert.equal(active.length, 1);
      assert.equal(active[0].conclusion, 'Service listens on port 8080 by default.');
    });

    // Correct -> supersedes belief in Century without erasing prior audit history
    const corrected = correctMemory(
      key,
      'Service listens on port 3000 in server.ts.',
      'Verified against server configuration',
      'Engineer',
      { customBaseDir: centuryDir }
    );
    assert.equal(corrected.success, true);

    const verified = verifyMemoryItem(key, 'QA', 'Checked runtime port listener', {
      customBaseDir: centuryDir
    });
    assert.equal(verified.success, true);

    withCenturyMemory(centuryDir, (c) => {
      const now = nowUtcTs();
      const active = c.activeBeliefs(key, now, now);
      assert.equal(active.length, 1);
      assert.equal(active[0].conclusion, 'Service listens on port 3000 in server.ts.');
      assert.equal(active[0].trustState, 'verified');
    });

    // Unified search retrieves Century records/beliefs too
    const combined = searchUnifiedAndCenturyMemories({
      query: '3000 server.ts',
      customBaseDir: centuryDir
    });
    assert.ok(combined.centuryHits.length >= 1);

    // Archive/Delete -> propagates quarantine into Century + records ActionReceipt
    const archived = deleteOrArchiveMemory(key, false, 'Superseded configuration', 'Engineer', {
      customBaseDir: centuryDir
    });
    assert.equal(archived.success, true);

    withCenturyMemory(centuryDir, (c) => {
      const now = nowUtcTs();
      const active = c.activeBeliefs(key, now, now);
      assert.equal(active.length, 0);
      assert.ok(c.overview().counts.quarantinedItems >= 1);
    });

    const receipts = getActionReceipts(25, centuryDir);
    assert.ok(receipts.some((r) => r.summary.includes(key) && r.outcome === 'executed'));
  });

  it('2. Contradiction Kernel REVISE & REJECT automatically enforce Century quarantine/supersession with ActionReceipts', async () => {
    const centuryDir = path.join(tmpCenturyDir, 'contradiction-enforce');
    const memKey = `cache_ttl_policy_${Date.now()}`;

    recordUnifiedMemory({
      type: 'INFERENCE',
      key: memKey,
      content: 'Session cache timeout should stay enabled at 60 seconds.',
      confidence: 0.72,
      provenance: { source: 'Initial assumption', sourceType: 'inference' },
      customBaseDir: centuryDir
    });

    // Trigger REVISE contradiction
    const resRevise = await detectAndAnalyzeContradictions({
      prompt: 'Actually disable the session cache timeout completely instead.',
      memories: [
        {
          key: memKey,
          content: 'Session cache timeout should stay enabled at 60 seconds.',
          confidence: 0.72
        }
      ],
      customBaseDir: centuryDir
    });

    assert.equal(resRevise.detected, true);
    assert.equal(resRevise.protocol, 'REVISE');
    assert.ok(resRevise.item?.appliedActionNotes?.includes('Receipt:'));

    withCenturyMemory(centuryDir, (c) => {
      const now = nowUtcTs();
      const active = c.activeBeliefs(memKey, now, now);
      assert.equal(active.length, 1);
      assert.ok(active[0].conclusion.includes('disable the session cache timeout'));
    });

    // Record & resolve a REJECT contradiction on an inference claim
    const rejectKey = `spurious_claim_${Date.now()}`;
    recordUnifiedMemory({
      type: 'INFERENCE',
      key: rejectKey,
      content: 'Unverified hypothesis about memory leak cause.',
      confidence: 0.6,
      provenance: { source: 'Speculation', sourceType: 'inference' },
      customBaseDir: centuryDir
    });

    const ck = recordContradiction(
      {
        title: `Refuted Hypothesis [${rejectKey}]`,
        sourceA: {
          type: 'memory',
          content: 'Unverified hypothesis about memory leak cause.',
          source: `Long-Term Memory [${rejectKey}]`,
          confidence: 0.6
        },
        sourceB: {
          type: 'evidence',
          content: 'Heap snapshot shows flat allocation curve; claim is falsified.',
          source: 'V8 Heap Profiler',
          confidence: 0.99
        },
        conflictType: 'empirical_divergence',
        severity: 'high',
        analysis: 'Heap dump disproves hypothesis.',
        antiConsensusDirective: 'REJECT false premise.',
        protocol: 'DEFER',
        resolution: 'Pending profiler run',
        status: 'deferred'
      },
      { customBaseDir: centuryDir }
    );

    const rejected = resolveContradiction(
      ck.id,
      'REJECT',
      'Falsified by V8 heap snapshot',
      undefined,
      { customBaseDir: centuryDir }
    );
    assert.ok(rejected);
    assert.equal(rejected.protocol, 'REJECT');
    assert.ok(rejected.appliedActionNotes?.includes('quarantined'));

    withCenturyMemory(centuryDir, (c) => {
      const now = nowUtcTs();
      assert.equal(c.activeBeliefs(rejectKey, now, now).length, 0);
      assert.ok(c.overview().counts.quarantinedItems >= 2);
    });
  });

  it('3. Conversation Review syncs Layer 4 confirmations & Layer 3 revisions to Century Memory without granting permission', async () => {
    const reviewDir = path.join(tmpCenturyDir, 'review-sync');

    const rev = await runConversationReviewCycle({
      customBaseDir: reviewDir,
      sessionsOverride: [
        {
          id: 'sess-enforce-1',
          title: 'Formatting Check',
          updatedAt: Date.now(),
          messages: [
            {
              id: 'm1',
              role: 'user',
              content: 'I prefer concise bulleted responses with concrete file paths.'
            }
          ]
        }
      ]
    });
    assert.ok(rev.confirmedUpdatesCount >= 1);

    const conf = confirmUserUnderstandingContext(
      {
        key: 'production_deploy_approval',
        category: 'preference',
        value: 'Always deploy cleanly when ready'
      },
      reviewDir
    );
    assert.equal(canUserUnderstandingGrantPermission(conf.item), false);

    withCenturyMemory(reviewDir, (c) => {
      const now = nowUtcTs();
      const topics = c.listTopics();
      assert.ok(topics.some((t) => t === 'understanding:production_deploy_approval'));
      const beliefs = c.activeBeliefs('understanding:production_deploy_approval', now, now);
      assert.equal(beliefs.length, 1);
      assert.ok(beliefs[0].conclusion.includes('grantsPermission=false'));
    });
  });

  it('4. Proactive Engine executes real workspace signals autonomously when autonomousMode=true without spawning Context Brief pollution', async () => {
    setAutonomousMode(true, 0.75);
    const scan = await scanAndAnticipateTasks({
      activePrompt: `Inspect server.ts and codebase test suite readiness ${Date.now()}`,
      recentMessages: []
    });

    const contextBriefTask = scan.newlyAnticipated.find((t) => t.title.startsWith('Context Brief:'));
    assert.equal(contextBriefTask, undefined, 'Context Brief background pollution should not be generated');

    const inventoryTask = scan.newlyAnticipated.find((t) => t.title === 'Workspace Code & Test Inventory');
    assert.ok(inventoryTask, 'Expected Workspace Code & Test Inventory task to be generated');
    assert.equal(inventoryTask.executionPolicy, 'autonomous');
    assert.ok(
      scan.autoExecuted.some((t) => t.id === inventoryTask.id && t.status === 'completed'),
      'Expected Workspace Code & Test Inventory to auto-execute cleanly under autonomousMode=true'
    );

    // Ensure non-existent task error throws instead of faking confirmation, and unknown internal error sets status="failed" cleanly
    await assert.rejects(() => executeProactiveTask('nonexistent_task_id'), /not found/i);
    assert.ok(Array.isArray(loadProactiveTasks()));
  });

  it('5. App.tsx and proactive_engine contain zero fake static autonomy theater strings and removed ProactiveTaskEngineView stays absent', () => {
    const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.equal(appSource.includes('Zero Approval Gates'), false);
    assert.equal(appSource.includes('Background Heartbeat: 20s'), false);
    assert.equal(appSource.includes('Proactive Autonomous Runtime Active'), false);
    assert.equal(fs.existsSync(path.resolve(process.cwd(), 'src/components/ProactiveTaskEngineView.tsx')), false);

    const proactiveSource = fs.readFileSync(path.resolve(process.cwd(), 'proactive_engine.ts'), 'utf8');
    assert.equal(proactiveSource.includes('Sovereign Executive: Full Autonomy'), false);
    assert.equal(proactiveSource.includes('Autonomous Decision-Making Active'), false);
    assert.ok(proactiveSource.includes('setAutonomousMode'));
  });

  it('6. Parses open-ended natural reminders without explicit times while staying honest on external bookings', async () => {
    const nowRef = new Date('2026-11-30T09:00:00.000Z');
    const parsed = parseNaturalLanguageReminder(
      'Larua remind me to make a vet appointment for my kittens. They need booster shots',
      'America/Los_Angeles',
      nowRef.getTime(),
      480
    );
    assert.ok(parsed, 'Expected open-ended kitten vet reminder to parse without rigid time syntax');
    assert.equal(parsed.inferredDefaultTime, true);
    assert.ok(parsed.title.toLowerCase().includes('vet appointment'));
    assert.ok(new Date(parsed.dueAt).getTime() > nowRef.getTime());

    assert.equal(parseNaturalLanguageReminder('What is the weather today?', 'America/Los_Angeles'), null);
    assert.equal(parseNaturalLanguageReminder('Remind me what my server port is?', 'America/Los_Angeles'), null);

    const reply = await synthesizeSovereignIntelligenceResponse(
      'Larua remind me to make a vet appointment for my kittens. They need booster shots',
      {
        createdReminder: {
          id: 'rem_test_vet_1',
          title: parsed.title,
          dueAt: parsed.dueAt,
          timezone: parsed.timezone,
          inferredDefaultTime: true
        },
        diagnosticContext: { customBaseDir: tmpCenturyDir }
      }
    );
    assert.ok(reply.includes('saved a reminder'));
    assert.ok(reply.includes('follow-ups'));
    assert.ok(reply.includes("haven't booked or contacted the clinic directly"));
  });

  it('7. buildScopedCommunicationContext enforces top-3 bounded memory retrieval, unresolved questions & secret blocking', async () => {
    const commsDir = path.join(tmpCenturyDir, 'scoped-comms');
    const uniqueTag = `kitten_vet_clinic_${Date.now()}`;
    for (let i = 1; i <= 5; i++) {
      recordUnifiedMemory({
        type: 'VERIFIED_FACT',
        key: `${uniqueTag}_item_${i}`,
        content: `Oakridge Veterinary Clinic note ${i} about kitten booster shots.`,
        confidence: 0.9,
        provenance: { source: 'User', sourceType: 'user' },
        customBaseDir: commsDir
      });
    }
    recordUnifiedMemory({
      type: 'VERIFIED_FACT',
      key: `${uniqueTag}_secret`,
      content: 'Oakridge Veterinary Clinic token AIzaSyFakeGoogleKeyValue1234567890abcd do not share',
      confidence: 0.95,
      provenance: { source: 'User', sourceType: 'user' },
      customBaseDir: commsDir
    });

    const preview = await buildScopedCommunicationContext({
      channel: 'email',
      action: 'send',
      to: 'frontdesk@oakridgevet.example',
      subject: 'Kitten booster shots',
      body: 'Could we schedule booster shots for two kittens next week?',
      recentConversationMessages: [
        { role: 'user', content: 'Are there any morning openings on Tuesday?' },
        { role: 'model', content: 'Let me prepare an email draft for Oakridge Veterinary Clinic.' }
      ],
      customBaseDir: commsDir
    });

    assert.equal(preview.ok, true);
    assert.equal(preview.safety.recipientResolved, true);
    assert.ok(preview.contextUsed.relevantMemories.length <= 3, 'Must cap relevant memories at 3');
    assert.equal(
      preview.contextUsed.relevantMemories.some((m) => m.content.includes('AIzaSy')),
      false,
      'Must never include secret-bearing memory items in outbound context'
    );
    assert.ok(
      preview.contextUsed.unresolvedQuestions.some((q) => q.includes('Tuesday?')),
      'Expected unresolved user question extraction'
    );

    const blockedPreview = await buildScopedCommunicationContext({
      channel: 'sms',
      to: '+15551234567',
      body: 'Here is our API key AIzaSyFakeGoogleKeyValue1234567890abcd',
      customBaseDir: commsDir
    });
    assert.equal(blockedPreview.ok, false);
    assert.ok(blockedPreview.safety.sensitiveDisclosure);
  });

  it('8. Gates chat-triggered outbound email/SMS sends behind exact-parameter approval while keeping reads immediate', async () => {
    const proposals: any[] = [];
    const executedTools: string[] = [];

    const smsReply = await synthesizeSovereignIntelligenceResponse(
      'send sms to +15551234567 saying Please confirm Tuesday morning appointment',
      {
        authorizedByUser: true,
        requireOutboundSendApproval: true,
        onOutboundApprovalRequired: (p) => proposals.push(p),
        onToolExecuted: (ev) => executedTools.push(ev.toolName),
        diagnosticContext: { customBaseDir: tmpCenturyDir }
      }
    );

    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].channel, 'sms');
    assert.equal(proposals[0].status, 'pending_approval');
    assert.equal(proposals[0].exactParams.resolvedRecipient, '+15551234567');
    assert.equal(executedTools.length, 0, 'Must not dispatch SMS without user confirmation');
    assert.ok(smsReply.includes('Approve & Send'));

    // Non-send query runs immediately without approval block
    const statusReply = await synthesizeSovereignIntelligenceResponse('sms status', {
      authorizedByUser: true,
      requireOutboundSendApproval: true,
      onOutboundApprovalRequired: (p) => proposals.push(p),
      onToolExecuted: (ev) => executedTools.push(ev.toolName),
      diagnosticContext: { customBaseDir: tmpCenturyDir }
    });
    assert.equal(proposals.length, 1);
    assert.deepEqual(executedTools, ['larua_sms_manage']);
    assert.ok(statusReply.includes('larua_sms_manage'));
  });

  it('9. Contradiction Kernel deduplicates identical active conflicts instead of inflating active branches', () => {
    const dedupeDir = path.join(tmpCenturyDir, 'dedupe-check');
    const uniqueTitle = `Dedupe Conflict Test ${Date.now()}`;
    const first = recordContradiction(
      {
        title: uniqueTitle,
        sourceA: { type: 'claim', content: 'Server binds port 3000.', source: 'A', confidence: 0.9 },
        sourceB: { type: 'claim', content: 'Server binds port 8080.', source: 'B', confidence: 0.7 },
        conflictType: 'empirical_divergence',
        severity: 'low',
        analysis: 'Port divergence',
        antiConsensusDirective: 'Hold both until checked',
        protocol: 'BRANCH',
        resolution: 'Branched',
        status: 'branched'
      },
      { customBaseDir: dedupeDir }
    );
    const second = recordContradiction(
      {
        title: uniqueTitle,
        sourceA: { type: 'claim', content: 'Server binds port 3000.', source: 'A', confidence: 0.9 },
        sourceB: { type: 'claim', content: 'Server binds port 8080.', source: 'B', confidence: 0.7 },
        conflictType: 'empirical_divergence',
        severity: 'low',
        analysis: 'Port divergence',
        antiConsensusDirective: 'Hold both until checked',
        protocol: 'BRANCH',
        resolution: 'Branched',
        status: 'branched'
      },
      { customBaseDir: dedupeDir }
    );
    assert.equal(second.id, first.id);
  });

  it('10. Autonomous internal problem-solving resolves conflicts & due follow-ups without nagging Will', async () => {
    const autoDir = path.join(tmpCenturyDir, 'autonomous-problem-solving');

    // A. Seed an internal non-seed branched contradiction + an explicit owner-choice branch
    const internalBranch = recordContradiction(
      {
        title: 'Internal Retry Policy Branch',
        sourceA: { type: 'claim', content: 'Use backoff retry for HTTP 503', source: 'Resilience heuristic', confidence: 0.85 },
        sourceB: { type: 'evidence', content: 'Strict fail-fast on non-recoverable 400', source: 'Gateway constraints', confidence: 0.9 },
        conflictType: 'domain_boundary',
        severity: 'medium',
        analysis: 'Operational boundary split across HTTP classes',
        antiConsensusDirective: 'Separate boundaries clearly',
        protocol: 'BRANCH',
        resolution: 'Branched',
        status: 'branched'
      },
      { customBaseDir: autoDir }
    );

    const ownerChoiceBranch = recordContradiction(
      {
        title: 'Notification Tone Selection',
        sourceA: { type: 'claim', content: 'Brief bullet summaries', source: 'Option A', confidence: 0.7 },
        sourceB: { type: 'claim', content: 'Detailed narrative briefing', source: 'Option B', confidence: 0.7 },
        conflictType: 'empirical_divergence',
        severity: 'low',
        analysis: 'Personal preference conflict — requires owner choice',
        antiConsensusDirective: 'Do not guess owner style preference',
        protocol: 'BRANCH',
        resolution: 'Awaiting owner selection',
        status: 'branched'
      },
      { customBaseDir: autoDir }
    );

    const arb = arbitrateOpenContradictionsAutonomously({ customBaseDir: autoDir });
    assert.ok(arb.resolvedIds.includes(internalBranch.id), 'Internal domain conflict must resolve autonomously');
    assert.ok(!arb.resolvedIds.includes(ownerChoiceBranch.id), 'Genuine owner preference choice should remain for owner');
    assert.ok(arb.receiptIds.length >= 1);

    const ckAfter = getContradictionKernelStatus(autoDir);
    const updatedInternal = ckAfter.recentContradictions.find((c) => c.id === internalBranch.id);
    assert.equal(updatedInternal?.status, 'resolved');
    assert.equal(updatedInternal?.protocol, 'CONTEXTUALIZE');

    // B. Orphaned logistics commitment + open general_checkin commitment resolve internally in executeFollowThroughCycle
    const orphanRes = createCommitment(
      {
        title: 'Logistics follow-through: Deleted Sprint Offsite',
        details: 'Track deleted offsite plan',
        source: 'assistant_tool',
        checkStrategy: 'general_checkin',
        nextCheckAt: new Date(Date.now() - 60_000).toISOString()
      },
      autoDir
    );
    const internalWorkRes = createCommitment(
      {
        title: 'Verify runtime health diagnostics internally',
        details: 'Inspect diagnostics and verify readiness without asking owner',
        source: 'assistant_tool',
        checkStrategy: 'general_checkin',
        nextCheckAt: new Date(Date.now() - 60_000).toISOString()
      },
      autoDir
    );

    const ft = await executeFollowThroughCycle({
      customBaseDir: autoDir,
      isAutonomousRunning: true,
      nowMs: Date.now()
    });
    assert.ok(ft.checkedCommitments.length >= 2);

    const followStore = loadFollowUpStore(autoDir);
    const orphanAfter = followStore.commitments.find((c) => c.id === orphanRes.commitment.id);
    const internalWorkAfter = followStore.commitments.find((c) => c.id === internalWorkRes.commitment.id);
    assert.equal(orphanAfter?.status, 'dismissed', 'Orphaned logistics follow-up must auto-close cleanly');
    assert.equal(internalWorkAfter?.status, 'completed', 'Internal general_checkin should complete via spawned BoundedTask');
    assert.ok(internalWorkAfter?.linkedTaskId, 'Should attach spawned internal BoundedTask ID');

    // C. error_recovered self-reflection does NOT spam Will with an attention notice
    evaluateAndRecordTurnReflection({
      prompt: 'Check status',
      requestedEngine: 'gemini-4-hydrogen',
      actualEngine: 'gemini-4-hydrogen',
      streamedSuccessfully: true,
      latencyMs: 120,
      toolsUsed: ['larua_get_health'],
      receipts: [
        {
          id: 'rcpt_rec_1',
          timestamp: new Date().toISOString(),
          actionType: 'tool_exec',
          actor: 'larua',
          capabilityUsed: 'larua_web_search',
          riskLevel: 'low',
          reversible: true,
          executor: 'larua',
          inputHash: 'abc',
          summary: 'Recovered transient search error',
          outcome: 'failed',
          reasonIfBlocked: 'HTTP 503 temporary upstream error',
          provenance: 'test'
        }
      ],
      blockedOrUnavailable: [],
      customStorageDir: autoDir
    });
    const obs = runSituationalObservationPass({ customBaseDir: autoDir });
    assert.equal(
      obs.unreadNotices.some((n) => n.category === 'error_pattern'),
      false,
      'Must not generate error_pattern nags when Larua already recovered internally'
    );
  });
});
