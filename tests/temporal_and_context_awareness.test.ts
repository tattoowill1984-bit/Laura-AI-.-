import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import {
  saveUserTemporalProfile,
  getEffectiveUserTemporalProfile,
  getLocalDateParts,
  resolveRelativeTemporalReferences,
  buildSituationalDecisionContext,
  buildTemporalSnapshot,
  buildTemporalPromptBlock
} from '../temporal_context.js';
import {
  loadCommunicationsStore,
  saveCommunicationsStore,
  listStagedProposals,
  extractInboundActionTiming,
  runProactiveInboundTriage
} from '../communications_engine.js';
import type { CommunicationMessageRecord } from '../src/types.js';
import { createReminder, listReminders, parseNaturalLanguageReminder } from '../reminders_engine.js';
import { createLogisticsPlan, runProactiveLogisticsScan } from '../logistics_planner.js';
import { runSituationalObservationPass } from '../assistant_followup_engine.js';
import {
  loadUnifiedMemoryStore,
  saveUnifiedMemoryStore,
  recordUnifiedMemory,
  searchMemories,
  getMemoryPromptContext
} from '../larua_memory_engine.js';
import { appendExperientialEntry, retrieveSixTierMemorySlice, upsertSemanticKnowledgeNote } from '../open_memory_store.js';

describe('Larua AI — Time & Situational Context Awareness Suite', () => {
  const tempDirs: string[] = [];
  const stateDir = path.resolve(process.cwd(), '.sovereign_state');
  const memFiles = ['unified_memory.json', 'long_term_memory.json', 'action_receipts.json'];
  const backups = new Map<string, string | null>();

  function makeTempDir(prefix = 'larua-temporal-test-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function seedCommsMessage(
    msg: Omit<CommunicationMessageRecord, 'provider' | 'updatedAt'> &
      Partial<Pick<CommunicationMessageRecord, 'provider' | 'updatedAt'>>,
    dir: string
  ): void {
    const store = loadCommunicationsStore(dir);
    store.messages.unshift({
      ...msg,
      provider: msg.provider || (msg.channel === 'email' ? 'gmail_api' : 'android_bridge'),
      updatedAt: msg.updatedAt || msg.timestamp
    });
    saveCommunicationsStore(store, dir);
  }

  before(() => {
    for (const f of memFiles) {
      const p = path.join(stateDir, f);
      backups.set(p, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
    }
  });

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    for (const [p, raw] of backups.entries()) {
      if (raw === null) {
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      } else {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, raw, 'utf8');
      }
    }
  });

  it('resolves local calendar dates & clock times in user timezone without Cloud Run UTC off-by-one drift', () => {
    // 2026-12-03T06:30:00Z is Dec 2 at 10:30 PM PST (Wednesday) in America/Los_Angeles,
    // even though in UTC it is already Dec 3 (Thursday)!
    const anchorMs = Date.parse('2026-12-03T06:30:00.000Z');
    const parts = getLocalDateParts(anchorMs, 'America/Los_Angeles');
    assert.equal(parts.year, 2026);
    assert.equal(parts.month, 12);
    assert.equal(parts.day, 2);
    assert.equal(parts.hour, 22);
    assert.equal(parts.weekdayIndex, 3); // Wednesday

    const refs = resolveRelativeTemporalReferences(
      'Check yesterday, tomorrow, and this Friday.',
      anchorMs,
      'America/Los_Angeles'
    );
    const tomorrowRef = refs.find((r) => r.phrase === 'tomorrow');
    assert.ok(tomorrowRef, 'Should resolve tomorrow');
    assert.match(tomorrowRef!.resolvedLocal, /Dec 3, 2026/);

    const fridayRef = refs.find((r) => /friday/i.test(r.phrase));
    assert.ok(fridayRef, 'Should resolve this Friday');
    assert.match(fridayRef!.resolvedLocal, /Dec 4, 2026/);

    // Reminder parsing in America/Los_Angeles (PST = UTC-8)
    const tomorrowRem = parseNaturalLanguageReminder(
      'Remind me tomorrow at 2:30 pm to call Alice',
      'America/Los_Angeles',
      anchorMs
    );
    assert.ok(tomorrowRem);
    // Dec 3 2:30 PM PST = Dec 3 22:30 UTC
    assert.equal(tomorrowRem!.dueAt, '2026-12-03T22:30:00.000Z');

    const explicitRem = parseNaturalLanguageReminder(
      'Remind me on Dec 5 at 4:00 pm to verify deployment',
      'America/Los_Angeles',
      anchorMs
    );
    assert.ok(explicitRem);
    assert.equal(explicitRem!.matchedPattern, 'explicit_calendar_date');
    // Dec 5 4:00 PM PST = Dec 6 00:00 UTC
    assert.equal(explicitRem!.dueAt, '2026-12-06T00:00:00.000Z');
  });

  it('persists user timezone profile and propagates it into background triage & logistics scans', async () => {
    const dir = makeTempDir();
    saveUserTemporalProfile({ timezone: 'America/Los_Angeles', utcOffsetMinutes: 480, source: 'test' }, dir);

    const effective = getEffectiveUserTemporalProfile({ customBaseDir: dir });
    assert.equal(effective.timezone, 'America/Los_Angeles');
    assert.equal(effective.utcOffsetMinutes, 480);

    const targetIso = '2026-12-03T22:00:00.000Z'; // 2:00 PM PST
    const nowMs = Date.parse('2026-12-03T18:00:00.000Z'); // 10:00 AM PST
    await createLogisticsPlan(
      {
        title: 'Vet Visit',
        objective: 'Bring Luna to vet clinic',
        targetAt: targetIso,
        timezone: 'UTC', // deliberately unset/UTC on plan to verify persisted profile fallback
        participants: ['Dr. Rivera'],
        autoProvisionReminders: false,
        autoCreateFollowup: false
      },
      dir
    );

    const scan = await runProactiveLogisticsScan({
      customBaseDir: dir,
      nowMs,
      autoProvisionMissingPrep: true,
      autoExecuteLaruaSteps: true
    });

    assert.equal(scan.newlyProvisionedReminders.length, 1);
    assert.equal(scan.newlyProvisionedReminders[0].timezone, 'America/Los_Angeles');
  });

  it('anchors inbound timing to arrival time, ignores elapsed past requests, deduplicates replied threads, and gates stale messages', async () => {
    const dir = makeTempDir();
    saveUserTemporalProfile({ timezone: 'America/Los_Angeles', utcOffsetMinutes: 480 }, dir);

    const nowMs = Date.parse('2026-12-05T18:00:00.000Z'); // Dec 5 10:00 AM PST

    // Direct unit check on extractInboundActionTiming anchored to arrival time 3 days earlier
    const elapsedTiming = extractInboundActionTiming(
      'Can we meet tomorrow at 2pm to review?',
      Date.parse('2026-12-02T17:00:00.000Z'), // arrived Dec 2 -> "tomorrow" was Dec 3!
      'America/Los_Angeles',
      480,
      nowMs
    );
    assert.ok(elapsedTiming);
    assert.equal(elapsedTiming!.isPastRelativeToNow, true);
    assert.equal(elapsedTiming!.dueAt, '2026-12-03T22:00:00.000Z'); // Dec 3 2:00 PM PST

    // 1. Inbound email from 3 days ago asking for "tomorrow at 2pm" (already in the past + stale >72h)
    seedCommsMessage(
      {
        id: 'msg_elapsed_old',
        channel: 'email',
        direction: 'inbound',
        participant: 'oldcontact@example.com',
        participantName: 'Old Contact',
        subject: 'Quick sync',
        bodyPreview: 'Can we meet tomorrow at 2pm to go over slides?',
        status: 'received',
        timestamp: '2026-12-02T17:00:00.000Z',
        threadId: 'thread_old_1'
      },
      dir
    );

    // 2. Fresh inbound email from 3h ago that the user ALREADY replied to 1h ago
    seedCommsMessage(
      {
        id: 'msg_replied_in',
        channel: 'email',
        direction: 'inbound',
        participant: 'bob@example.com',
        participantName: 'Bob',
        subject: 'Lunch tomorrow?',
        bodyPreview: 'Want to meet tomorrow at 1pm for lunch?',
        status: 'received',
        timestamp: '2026-12-05T15:00:00.000Z',
        threadId: 'thread_bob_lunch'
      },
      dir
    );
    seedCommsMessage(
      {
        id: 'msg_replied_out',
        channel: 'email',
        direction: 'outbound',
        participant: 'bob@example.com',
        participantName: 'Bob',
        subject: 'Re: Lunch tomorrow?',
        bodyPreview: 'Yes, 1pm works great!',
        status: 'sent',
        timestamp: '2026-12-05T17:00:00.000Z',
        threadId: 'thread_bob_lunch'
      },
      dir
    );

    // 3. Fresh UNANSWERED SMS from 2h ago requesting tomorrow at 2:30 PM PST
    seedCommsMessage(
      {
        id: 'msg_fresh_sms',
        channel: 'sms',
        direction: 'inbound',
        participant: '+15551234567',
        participantName: 'Alice',
        bodyPreview: 'Can we meet tomorrow at 2:30 pm to drop off the forms?',
        status: 'received',
        timestamp: '2026-12-05T16:00:00.000Z'
      },
      dir
    );

    const triage = await runProactiveInboundTriage({
      customBaseDir: dir,
      nowMs
    });

    assert.equal(triage.triagedCount, 3);
    // Only Alice's fresh unanswered SMS should create a reminder & staged reply draft
    assert.equal(triage.createdReminders.length, 1);
    assert.match(triage.createdReminders[0].title, /Alice/);
    // Dec 6 2:30 PM PST = Dec 6 22:30 UTC
    assert.equal(triage.createdReminders[0].dueAt, '2026-12-06T22:30:00.000Z');

    const reminders = listReminders(dir);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].timezone, 'America/Los_Angeles');

    const proposals = listStagedProposals(dir);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].exactParams.to, '+15551234567');
    assert.match(proposals[0].reasonSummary || '', /2h ago/);
    assert.match(proposals[0].exactParams.body, /PST|Dec 6/i);
  });

  it('correlates unanswered inbound threads, overdue reminders, and active plans in SituationalDecisionContext & ObservationPass', async () => {
    const dir = makeTempDir();
    saveUserTemporalProfile({ timezone: 'America/Los_Angeles', utcOffsetMinutes: 480 }, dir);
    const nowMs = Date.parse('2026-12-05T20:00:00.000Z'); // Dec 5 12:00 PM PST (afternoon)

    createReminder({
      title: 'Submit tax receipt',
      dueAt: '2026-12-05T18:00:00.000Z', // 2h overdue
      timezone: 'America/Los_Angeles',
      customBaseDir: dir
    });

    await createLogisticsPlan(
      {
        title: 'Clinic Followup',
        objective: 'Confirm vaccination paperwork with Dr. Patel',
        targetAt: '2026-12-06T00:00:00.000Z', // in 4h
        timezone: 'America/Los_Angeles',
        participants: ['Dr. Patel'],
        autoProvisionReminders: false,
        autoCreateFollowup: false
      },
      dir
    );

    seedCommsMessage(
      {
        id: 'sms_patel_1',
        channel: 'sms',
        direction: 'inbound',
        participant: '+15559990000',
        participantName: 'Dr. Patel',
        bodyPreview: 'Please confirm your Clinic Followup arrival time.',
        status: 'received',
        timestamp: '2026-12-05T17:00:00.000Z' // waiting 3h
      },
      dir
    );

    const sit = buildSituationalDecisionContext({ nowMs, customBaseDir: dir });
    assert.equal(sit.dayPhase, 'afternoon');
    assert.equal(sit.localHour, 12);
    assert.equal(sit.overdueItems.length, 1);
    assert.equal(sit.imminentItems.length, 1);
    assert.equal(sit.unansweredInbound.length, 1);
    assert.equal(sit.unansweredInbound[0].waitingLabel, '3h');
    assert.equal(sit.unansweredInbound[0].linkedPlanTitle, 'Clinic Followup');

    const snap = buildTemporalSnapshot({ nowMs, customBaseDir: dir });
    assert.ok(snap.recentEvents.some((e) => e.source === 'sms_in'));
    const promptBlock = buildTemporalPromptBlock({ nowMs, customBaseDir: dir });
    assert.match(promptBlock, /Unanswered Inbound Threads/);
    assert.match(promptBlock, /3h/);
    assert.match(promptBlock, /Overdue \/ Elapsed Deadlines/);

    const obs = runSituationalObservationPass({ nowMs, customBaseDir: dir });
    const overdueNotice = obs.unreadNotices.find((n) => n.category === 'reminder_overdue');
    assert.ok(overdueNotice);
    assert.match(overdueNotice!.summary, /America\/Los_Angeles/);
  });

  it('weights memory retrieval by recency, filters by time window, and labels ages clearly in prompts', () => {
    const nowMs = Date.parse('2026-12-05T18:00:00.000Z');
    const oldIso = '2026-10-01T12:00:00.000Z'; // > 60 days old
    const freshIso = '2026-12-05T17:50:00.000Z'; // 10 minutes old
    const memDir = makeTempDir('larua-mem-recency-');

    const store = loadUnifiedMemoryStore(memDir);
    store.items = [
      {
        id: 'mem_old_1',
        type: 'USER_STATEMENT',
        key: 'old_clinic_preference',
        content: 'My favorite vet clinic contact is Downtown Vet on 3rd Street.',
        confidence: 0.95,
        provenance: { source: 'Old chat', sourceType: 'user' },
        tags: ['clinic'],
        version: 1,
        status: 'active',
        pinned: false,
        createdAt: oldIso,
        updatedAt: oldIso,
        accessCount: 1
      },
      {
        id: 'mem_fresh_1',
        type: 'USER_STATEMENT',
        key: 'new_clinic_preference',
        content: 'My updated vet clinic contact is Westside Paws Clinic on 9th Ave.',
        confidence: 0.95,
        provenance: { source: 'Recent chat', sourceType: 'user' },
        tags: ['clinic'],
        version: 1,
        status: 'active',
        pinned: false,
        createdAt: freshIso,
        updatedAt: freshIso,
        accessCount: 1
      }
    ];
    saveUnifiedMemoryStore(store, memDir);

    const hits = searchMemories({
      query: 'recent vet clinic contact',
      status: 'active',
      nowMs,
      customBaseDir: memDir,
      includeCentury: false
    });
    assert.equal(hits.length, 2);
    assert.equal(hits[0].item.key, 'new_clinic_preference');
    assert.ok(hits[0].relevanceScore > hits[1].relevanceScore);

    const recentOnly = searchMemories({
      query: 'vet clinic contact',
      sinceMs: nowMs - 24 * 3_600_000,
      nowMs,
      customBaseDir: memDir,
      includeCentury: false
    });
    assert.equal(recentOnly.length, 1);
    assert.equal(recentOnly[0].item.key, 'new_clinic_preference');

    const memCtx = getMemoryPromptContext('vet clinic contact', 6, nowMs, memDir);
    assert.match(memCtx, /Updated 10m ago/);
    assert.match(memCtx, /AGING>30d/);

    // Verify 6-tier open memory prompt includes relative age badges in isolated dir
    const sixDir = makeTempDir('larua-6tier-age-');
    appendExperientialEntry(
      {
        episodeType: 'conversation',
        summary: 'User updated clinic details',
        outcome: 'success',
        provenance: 'test',
        tags: ['clinic']
      },
      sixDir
    );
    upsertSemanticKnowledgeNote(
      {
        key: 'clinic_note',
        title: 'Clinic Note',
        summary: 'Westside Paws opens at 8am',
        bodyMarkdown: 'Opens 8am.',
        domain: 'assistant',
        confidence: 0.95,
        provenance: 'user',
        tags: ['clinic']
      },
      sixDir
    );
    const slice = retrieveSixTierMemorySlice('clinic', { customBaseDir: sixDir, nowMs: Date.now() + 5000 });
    assert.match(slice.promptContextBlock, /\|\s*Updated\s+\d+[smhd]\s+ago/);
  });
});
