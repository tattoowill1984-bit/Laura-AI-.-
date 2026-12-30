import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  TIER_DECAY_DEFAULTS,
  arbitrateSupersession,
  buildDualTimestamps,
  evaluateMemoryDecay,
  formatTemporalAnnotation,
  inferEventTimeFromText,
  memoryWeight
} from '../server/core/memoryDecay.js';
import {
  appendExperientialEntry,
  appendHistoricalEntry,
  ensureSixTierOpenMemoryStore,
  retrieveSixTierMemorySlice,
  upsertSemanticKnowledgeNote,
  verifyHistoricalJournalChain
} from '../open_memory_store.js';
import { recordUnifiedMemory, searchMemories } from '../larua_memory_engine.js';
import { buildTemporalPromptBlock, resolveRelativeTemporalReferences } from '../temporal_context.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Dual-timestamp & 6-tier exponential half-life memory decay', () => {
  it('matches exact tier defaults, floors, anchor clocks, and invariant pinning', () => {
    const now = new Date('2026-12-29T00:00:00Z');
    const twelveHoursAgo = '2026-12-28T12:00:00Z';
    const oneYearAgo = '2025-12-29T00:00:00Z';
    const tenYearsAgo = '2016-12-29T00:00:00Z';

    // Exact defaults match spec
    assert.equal(TIER_DECAY_DEFAULTS[1].halfLifeHours, 0.5);
    assert.equal(TIER_DECAY_DEFAULTS[1].floor, 0.0);
    assert.equal(TIER_DECAY_DEFAULTS[2].halfLifeHours, 12.0);
    assert.equal(TIER_DECAY_DEFAULTS[3].halfLifeHours, 168.0);
    assert.equal(TIER_DECAY_DEFAULTS[4].halfLifeHours, 1440.0);
    assert.equal(TIER_DECAY_DEFAULTS[4].floor, 0.05);
    assert.equal(TIER_DECAY_DEFAULTS[5].halfLifeHours, 8760.0);
    assert.equal(TIER_DECAY_DEFAULTS[5].floor, 0.2);
    assert.equal(TIER_DECAY_DEFAULTS[6].halfLifeHours, Number.POSITIVE_INFINITY);
    assert.equal(TIER_DECAY_DEFAULTS[6].floor, 1.0);

    // T2: 12h old at half_life=12h, floor=0 => weight = 0.5
    const w2 = memoryWeight(
      { tier: 2, event_time: twelveHoursAgo, ingestion_time: now.toISOString() },
      now
    );
    assert.ok(Math.abs(w2 - 0.5) < 0.001, `Expected T2 weight ~0.5, got ${w2}`);

    // T1 uses ingestion_time (not event_time)
    const w1 = memoryWeight(
      { tier: 1, event_time: tenYearsAgo, ingestion_time: now.toISOString() },
      now
    );
    assert.ok(Math.abs(w1 - 1.0) < 0.001, `Expected T1 anchored to ingestion_time (~1.0), got ${w1}`);

    // T3 clamps event_time by ingestion_time so late-written scratchpad never looks fresher
    const w3Clamped = evaluateMemoryDecay(
      { tier: 3, event_time: '2026-12-28T23:59:00Z', ingestion_time: '2026-12-22T00:00:00Z' },
      now
    );
    assert.ok(w3Clamped.ageHours >= 167, `Expected T3 clamped to older ingestion_time, got ${w3Clamped.ageHours}h`);
    assert.ok(w3Clamped.weight < 0.52 && w3Clamped.weight > 0.48, `Expected T3 weight ~0.5, got ${w3Clamped.weight}`);

    // T4 reinforcement via log1p(retrieval_count) keeps actively used memory warmer
    const w4Cold = memoryWeight({ tier: 4, event_time: oneYearAgo, ingestion_time: now.toISOString(), retrieval_count: 0 }, now);
    const w4Warm = memoryWeight({ tier: 4, event_time: oneYearAgo, ingestion_time: now.toISOString(), retrieval_count: 25 }, now);
    assert.ok(w4Warm > w4Cold, `Expected reinforced T4 (${w4Warm}) > cold T4 (${w4Cold})`);

    // T5 keeps floor = 0.20 even after a decade
    const w5Old = memoryWeight({ tier: 5, event_time: tenYearsAgo, ingestion_time: now.toISOString() }, now);
    assert.ok(w5Old >= 0.2 && w5Old < 0.22, `Expected T5 old anchor near floor 0.20, got ${w5Old}`);

    // T6 and pin_mode=invariant always return 1.0
    assert.equal(memoryWeight({ tier: 6, event_time: tenYearsAgo, ingestion_time: tenYearsAgo }, now), 1.0);
    assert.equal(
      memoryWeight({ tier: 2, pin_mode: 'invariant', event_time: tenYearsAgo, ingestion_time: tenYearsAgo }, now),
      1.0
    );
  });

  it('catches Failure Mode 1: parses retrospective relative/historical times instead of flattening to now', () => {
    const nowMs = Date.parse('2026-12-28T23:58:00Z');

    const nosebleed = inferEventTimeFromText('User mentioned lingering dizziness 6 hours ago after a nosebleed', nowMs);
    assert.ok(nosebleed);
    const dual6h = buildDualTimestamps({
      text: 'User mentioned lingering dizziness 6 hours ago after a nosebleed',
      nowMs
    });
    assert.equal(dual6h.ingestion_time, '2026-12-28T23:58:00.000Z');
    assert.equal(dual6h.event_time, '2026-12-28T17:58:00.000Z');
    assert.ok(Math.abs(dual6h.skewHours - 6.0) < 0.01);
    assert.equal(dual6h.isRetrospective, true);

    const story1997 = buildDualTimestamps({
      text: 'That flood happened back in 1997 before we moved',
      nowMs
    });
    assert.ok(story1997.event_time.startsWith('1997-'));
    assert.ok(story1997.skewHours > 250_000);
    assert.equal(story1997.isRetrospective, true);

    // Late-ingested T2 record uses event_time (~6h old -> weight ~0.71), NOT ingestion_time (1.0)
    const wLate = memoryWeight(
      { tier: 2, event_time: dual6h.event_time, ingestion_time: dual6h.ingestion_time },
      nowMs
    );
    assert.ok(wLate > 0.68 && wLate < 0.74, `Expected ~0.707 for 6h-old T2 record, got ${wLate}`);

    const label = formatTemporalAnnotation(
      { tier: 2, event_time: dual6h.event_time, ingestion_time: dual6h.ingestion_time },
      nowMs
    );
    assert.match(label, /retrospective lag/i);
    assert.match(label, /w=0\.71/);

    // temporal_context resolveRelativeTemporalReferences handles historical years & earlier today
    const refs = resolveRelativeTemporalReferences('back in 1997 and earlier today', nowMs, 'UTC');
    assert.ok(refs.some((r) => /1997/.test(r.phrase)));
    assert.ok(refs.some((r) => /earlier today/i.test(r.phrase)));
  });

  it('catches Failure Mode 2: newer verified event_time wins over stale high-similarity fact', () => {
    const arbitrated = arbitrateSupersession([
      {
        id: 'old_t4',
        key: 'user_status_dizziness',
        tier: 4,
        similarity: 0.99,
        weight: 0.8,
        score: 0.99 * 0.8,
        event_time: '2026-12-20T10:00:00Z',
        ingestion_time: '2026-12-20T10:00:00Z',
        authorityRank: 2,
        isMutableState: true,
        verified: true,
        payload: 'old dizzy'
      },
      {
        id: 'fresh_t2',
        supersessionKey: 'user_status_dizziness',
        tier: 2,
        similarity: 0.6,
        weight: 0.95,
        score: 0.6 * 0.95,
        event_time: '2026-12-28T23:00:00Z',
        ingestion_time: '2026-12-28T23:01:00Z',
        authorityRank: 2,
        isMutableState: true,
        verified: true,
        payload: 'feels recovered'
      }
    ]);

    assert.equal(arbitrated[0].id, 'fresh_t2');
    assert.equal(arbitrated[0].supersededByNewerEvent, false);
    const oldEntry = arbitrated.find((x) => x.id === 'old_t4')!;
    assert.equal(oldEntry.supersededByNewerEvent, true);
    assert.equal(oldEntry.supersededById, 'fresh_t2');
    assert.ok(oldEntry.finalScore < arbitrated[0].finalScore);
  });

  it('catches Failure Mode 3: source=backfill preserves existing ingestion_time on re-index', () => {
    const originalIngest = '2026-10-01T12:00:00.000Z';
    const reindexNow = Date.parse('2026-12-28T23:58:00.000Z');
    const dual = buildDualTimestamps({
      text: 'Imported architecture decision',
      existingEventTime: '2026-09-15T08:00:00.000Z',
      existingIngestionTime: originalIngest,
      source: 'backfill',
      nowMs: reindexNow
    });
    assert.equal(dual.backfillPreservedIngest, true);
    assert.equal(dual.ingestion_time, originalIngest);
    assert.equal(dual.event_time, '2026-09-15T08:00:00.000Z');

    // Unified memory vault respects backfill preservation end-to-end
    const dir = makeTempDir('larua-mem-backfill-');
    try {
      const created = recordUnifiedMemory({
        type: 'PROJECT_DECISION',
        key: 'db_engine',
        content: 'Use SQLite WAL mode for local state',
        provenance: { source: 'test', sourceType: 'system', context: 'init' },
        event_time: '2026-09-15T08:00:00.000Z',
        ingestion_time: originalIngest,
        customBaseDir: dir,
        syncCentury: false
      });
      assert.equal(created.item.ingestion_time, originalIngest);

      const reindexed = recordUnifiedMemory({
        type: 'PROJECT_DECISION',
        key: 'db_engine',
        content: 'Use SQLite WAL mode for local state',
        provenance: { source: 'reindex_job', sourceType: 'system', context: 'backfill' },
        source: 'backfill',
        nowMs: reindexNow,
        customBaseDir: dir,
        syncCentury: false
      });
      assert.equal(reindexed.item.ingestion_time, originalIngest);
      assert.equal(reindexed.item.updatedAt, originalIngest);

      const hits = searchMemories({ query: 'SQLite', customBaseDir: dir, includeCentury: false });
      assert.ok(hits.length >= 1);
      assert.equal(typeof hits[0].item.decayWeight, 'number');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('integrates dual timestamps, hash-chain verification, and decay annotations into 6-tier open memory store', () => {
    const dir = makeTempDir('larua-6tier-decay-');
    try {
      ensureSixTierOpenMemoryStore(dir);
      const nowMs = Date.parse('2026-12-28T23:58:00.000Z');

      const exp = appendExperientialEntry(
        {
          episodeType: 'conversation',
          summary: 'User mentioned lingering dizziness 6 hours ago after a nosebleed',
          outcome: 'observed',
          provenance: 'chat_turn',
          tags: ['health'],
          supersessionKey: 'dizziness_status',
          nowMs
        },
        dir
      );
      assert.ok(exp.skewHours && exp.skewHours >= 5.9);

      appendHistoricalEntry(
        {
          eventType: 'SYSTEM_MILESTONE',
          actor: 'owner',
          details: 'Migrated memory notes back in 2024',
          provenance: 'audit',
          nowMs
        },
        dir
      );

      // Mixed legacy genesis row + new dual-timestamp row must verify cleanly
      const chainCheck = verifyHistoricalJournalChain(dir);
      assert.equal(chainCheck.valid, true, chainCheck.error);

      upsertSemanticKnowledgeNote(
        {
          key: 'dizziness_status',
          title: 'Older dizziness note',
          summary: 'Earlier dizziness note from last week',
          provenance: 'notes',
          event_time: '2026-12-20T00:00:00Z',
          ingestion_time: '2026-12-20T00:00:00Z',
          nowMs
        },
        dir
      );

      const slice = retrieveSixTierMemorySlice('dizziness', { customBaseDir: dir, nowMs });
      assert.ok(slice.temporalMetadata);
      assert.ok(slice.temporalMetadata!.retrospectiveCount >= 1);
      assert.ok(slice.temporalMetadata!.supersededCount >= 1);
      assert.match(slice.promptContextBlock, /retrospective lag/i);
      assert.match(slice.promptContextBlock, /INVARIANT w=1\.00/);
      assert.match(slice.promptContextBlock, /t1\/2=12h/);

      const tempBlock = buildTemporalPromptBlock({
        nowMs,
        timezone: 'UTC',
        prompt: 'That happened 6 hours ago',
        customBaseDir: dir
      });
      assert.match(tempBlock, /Memory Time Discipline/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
