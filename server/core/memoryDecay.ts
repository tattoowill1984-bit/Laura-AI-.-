// Layer 0 dual-timestamp & tier-specific exponential half-life memory decay engine.
// Zero external dependencies; uses pure UTC ISO timestamps and Math.log1p.
import {
  getDefaultLocalTimezone,
  getLocalDateParts,
  parseExplicitCalendarDate,
  resolveLocalCalendarToUtcMs,
  resolveLocalDayOffsetToUtcMs
} from './temporalMath.js';

export type MemoryTierNumber = 1 | 2 | 3 | 4 | 5 | 6;
export type MemoryPinMode = 'none' | 'invariant' | 'pinned';
export type MemoryAnchorClock = 'event' | 'ingest' | 'dual';
export type MemoryWriteSource = 'live' | 'backfill' | 'import' | 'sync' | string;

export interface TierDecayPolicy {
  tier: MemoryTierNumber;
  role: string;
  halfLifeHours: number; // Infinity for T6 invariant
  floor: number; // w_min in [0, 1]
  anchor: MemoryAnchorClock;
  reinforceHits: boolean;
}

export const TIER_DECAY_DEFAULTS: Record<MemoryTierNumber, TierDecayPolicy> = {
  1: {
    tier: 1,
    role: 'Turn / Working Buffer',
    halfLifeHours: 0.5,
    floor: 0.0,
    anchor: 'ingest',
    reinforceHits: false
  },
  2: {
    tier: 2,
    role: 'Episodic Session Log',
    halfLifeHours: 12.0,
    floor: 0.0,
    anchor: 'event',
    reinforceHits: false
  },
  3: {
    tier: 3,
    role: 'Rolling State / Scratchpad',
    halfLifeHours: 168.0, // 7 days
    floor: 0.0,
    anchor: 'event',
    reinforceHits: false
  },
  4: {
    tier: 4,
    role: 'Semantic / Project Memory',
    halfLifeHours: 1440.0, // 60 days
    floor: 0.05,
    anchor: 'dual',
    reinforceHits: true
  },
  5: {
    tier: 5,
    role: 'Long-Term / Century Archive',
    halfLifeHours: 8760.0, // 1 year
    floor: 0.2,
    anchor: 'event',
    reinforceHits: true
  },
  6: {
    tier: 6,
    role: 'Constitutional / Invariant Ledger',
    halfLifeHours: Number.POSITIVE_INFINITY,
    floor: 1.0,
    anchor: 'ingest',
    reinforceHits: false
  }
};

export interface TemporalMemoryRecord {
  id?: string;
  tier: MemoryTierNumber;
  content?: string;
  event_time?: string;
  ingestion_time?: string;
  half_life_hours?: number;
  pin_mode?: MemoryPinMode;
  authority?: string;
  retrieval_count?: number;
  source?: MemoryWriteSource;
  /** Optional override for T4 dual-key scoring: 'event' for facts (default), 'ingest' for update recency. */
  anchorOverride?: 'event' | 'ingest';
  /** Fallback legacy timestamp field when dual timestamps are absent. */
  timestamp?: string;
  updatedAt?: string;
}

export interface DualTimestampResult {
  event_time: string;
  ingestion_time: string;
  skewHours: number;
  isRetrospective: boolean;
  inferredFromText: boolean;
  inferredPhrase?: string;
  backfillPreservedIngest: boolean;
}

export interface DecayEvaluation {
  weight: number;
  effectiveHalfLifeHours: number;
  ageHours: number;
  skewHours: number;
  anchorClockUsed: 'event' | 'ingest';
  anchorTimeIso: string;
  floor: number;
  isInvariant: boolean;
  isRetrospective: boolean;
}

export interface SupersessionCandidate<T = unknown> {
  id: string;
  key?: string;
  supersessionKey?: string;
  tier: MemoryTierNumber;
  similarity: number;
  weight: number;
  score: number;
  event_time: string;
  ingestion_time: string;
  authorityRank?: number;
  isMutableState?: boolean;
  verified?: boolean;
  payload: T;
}

export interface ArbitratedCandidate<T = unknown> extends SupersessionCandidate<T> {
  supersededByNewerEvent: boolean;
  supersededById?: string;
  finalScore: number;
}

/** Normalizes any valid ISO timestamp or epoch ms to canonical UTC ISO string. */
export function toUtcIso(input?: string | number | Date | null, fallbackMs = Date.now()): string {
  if (input instanceof Date) {
    return Number.isFinite(input.getTime()) ? input.toISOString() : new Date(fallbackMs).toISOString();
  }
  if (typeof input === 'number') {
    return Number.isFinite(input) ? new Date(input).toISOString() : new Date(fallbackMs).toISOString();
  }
  if (typeof input === 'string' && input.trim()) {
    const ms = Date.parse(input.trim());
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export function parseUtcMs(iso?: string | null): number {
  if (!iso || typeof iso !== 'string') return NaN;
  const normalized = iso.trim().replace(/Z$/i, '+00:00');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : NaN;
}

/** Formats duration succinctly for human & prompt readability. */
export function formatPassageLabel(hours: number): string {
  if (!Number.isFinite(hours)) return 'unknown';
  const absH = Math.max(0, hours);
  if (absH < 1 / 60) {
    return `${Math.round(absH * 3600)}s`;
  }
  if (absH < 1) {
    return `${Math.round(absH * 60)}m`;
  }
  if (absH < 48) {
    const h = Math.floor(absH);
    const m = Math.round((absH - h) * 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  const days = absH / 24;
  if (days < 60) {
    return `${Math.round(days)}d`;
  }
  if (days < 730) {
    return `${Math.round(days / 30.44)}mo`;
  }
  return `${Math.round(days / 365.25)}y`;
}

/**
 * Failure Mode 1 Guard (Retrospective Overwrite Prevention):
 * Parses relative past references ("6 hours ago", "earlier today", "last night",
 * "yesterday", "last year", "3 years ago", "in 1997", "back in 2018", explicit dates)
 * so event_time reflects when the thing actually happened rather than ingestion_time.
 */
export function inferEventTimeFromText(
  text?: string,
  nowMs = Date.now(),
  options: { timezone?: string; utcOffsetMinutes?: number } = {}
): { eventTimeIso: string; phrase: string; confidence: number } | null {
  if (!text || typeof text !== 'string') return null;
  const clean = text.trim();
  if (!clean) return null;

  const tz = options.timezone || getDefaultLocalTimezone();
  const offset = options.utcOffsetMinutes;
  const nowParts = getLocalDateParts(nowMs, tz, offset);

  // 1. Explicit "<N> <unit> ago" (minutes, hours, days, weeks, months, years)
  const agoMatch = clean.match(
    /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a|an)\s+(minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|yrs?)\s+ago\b/i
  );
  if (agoMatch) {
    const wordNums: Record<string, number> = {
      a: 1,
      an: 1,
      one: 1,
      two: 2,
      three: 3,
      four: 4,
      five: 5,
      six: 6,
      seven: 7,
      eight: 8,
      nine: 9,
      ten: 10
    };
    const rawQty = agoMatch[1].toLowerCase();
    const qty = wordNums[rawQty] ?? parseInt(rawQty, 10);
    const unit = agoMatch[2].toLowerCase();
    if (Number.isFinite(qty) && qty > 0) {
      let msBack = 0;
      if (unit.startsWith('min')) msBack = qty * 60_000;
      else if (unit.startsWith('h')) msBack = qty * 3_600_000;
      else if (unit.startsWith('d')) msBack = qty * 86_400_000;
      else if (unit.startsWith('w')) msBack = qty * 7 * 86_400_000;
      else if (unit.startsWith('mo')) msBack = qty * 30.4375 * 86_400_000;
      else if (unit.startsWith('y')) msBack = qty * 365.25 * 86_400_000;
      if (msBack > 0) {
        return {
          eventTimeIso: new Date(nowMs - msBack).toISOString(),
          phrase: agoMatch[0],
          confidence: 0.94
        };
      }
    }
  }

  // 2. Historical year anchor ("in 1997", "back in 2018", "circa 2004", "from 1995")
  const yearMatch = clean.match(/\b(?:in|back\s+in|circa|from|around|during)\s+((?:19|20)\d{2})\b/i);
  if (yearMatch) {
    const year = parseInt(yearMatch[1], 10);
    if (year >= 1900 && year <= nowParts.year) {
      const targetMs =
        year === nowParts.year
          ? Math.min(nowMs, resolveLocalCalendarToUtcMs({ year, month: 1, day: 1, hour: 12, minute: 0 }, tz, offset))
          : resolveLocalCalendarToUtcMs({ year, month: 6, day: 15, hour: 12, minute: 0 }, tz, offset);
      if (targetMs < nowMs) {
        return {
          eventTimeIso: new Date(targetMs).toISOString(),
          phrase: yearMatch[0],
          confidence: 0.88
        };
      }
    }
  }

  // 3. Explicit past calendar date ("2025-04-12", "Dec 5, 2024", "May 1st")
  const explicitDate = parseExplicitCalendarDate(clean, nowMs, tz, offset);
  if (explicitDate) {
    const targetMs = resolveLocalCalendarToUtcMs(
      { year: explicitDate.year, month: explicitDate.month, day: explicitDate.day, hour: 12, minute: 0 },
      tz,
      offset
    );
    if (targetMs < nowMs - 60_000) {
      return {
        eventTimeIso: new Date(targetMs).toISOString(),
        phrase: explicitDate.phrase,
        confidence: 0.9
      };
    }
  }

  // 4. Relative day / retrospective phrases
  const relativePhrases: Array<{ pattern: RegExp; msFn: () => number; confidence: number }> = [
    {
      pattern: /\blast\s+year\b/i,
      msFn: () =>
        resolveLocalCalendarToUtcMs(
          { year: nowParts.year - 1, month: nowParts.month, day: Math.min(nowParts.day, 28), hour: 12, minute: 0 },
          tz,
          offset
        ),
      confidence: 0.82
    },
    {
      pattern: /\blast\s+month\b/i,
      msFn: () => nowMs - 30 * 86_400_000,
      confidence: 0.82
    },
    {
      pattern: /\blast\s+week\b/i,
      msFn: () => resolveLocalDayOffsetToUtcMs(nowMs, -7, 12, 0, tz, offset),
      confidence: 0.84
    },
    {
      pattern: /\byesterday\b/i,
      msFn: () => resolveLocalDayOffsetToUtcMs(nowMs, -1, nowParts.hour, nowParts.minute, tz, offset),
      confidence: 0.9
    },
    {
      pattern: /\blast\s+night\b/i,
      msFn: () => resolveLocalDayOffsetToUtcMs(nowMs, -1, 21, 0, tz, offset),
      confidence: 0.86
    },
    {
      pattern: /\bthis\s+morning\b/i,
      msFn: () => {
        const morningMs = resolveLocalCalendarToUtcMs(
          { year: nowParts.year, month: nowParts.month, day: nowParts.day, hour: 8, minute: 30 },
          tz,
          offset
        );
        return Math.min(nowMs, morningMs);
      },
      confidence: 0.8
    },
    {
      pattern: /\bearlier\s+today\b|\bearlier\s+this\s+(?:afternoon|evening|morning)\b/i,
      msFn: () => nowMs - 4 * 3_600_000,
      confidence: 0.72
    },
    {
      pattern: /\bearlier\b/i,
      msFn: () => nowMs - 2 * 3_600_000,
      confidence: 0.62
    }
  ];

  for (const candidate of relativePhrases) {
    const m = clean.match(candidate.pattern);
    if (m) {
      const targetMs = candidate.msFn();
      if (Number.isFinite(targetMs) && targetMs < nowMs) {
        return {
          eventTimeIso: new Date(targetMs).toISOString(),
          phrase: m[0],
          confidence: candidate.confidence
        };
      }
    }
  }

  return null;
}

/**
 * Resolves dual UTC timestamps (`event_time` and `ingestion_time`) with:
 * - Failure Mode 1 guard: infers retrospective `event_time` from text when not explicitly supplied.
 * - Failure Mode 3 guard: preserves original `ingestion_time` on `source: 'backfill'` / `'import'` / `'sync'`.
 */
export function buildDualTimestamps(input: {
  text?: string;
  eventTime?: string;
  ingestionTime?: string;
  existingEventTime?: string;
  existingIngestionTime?: string;
  source?: MemoryWriteSource;
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
} = {}): DualTimestampResult {
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const srcLower = String(input.source || 'live').trim().toLowerCase();
  const isBackfillLike = srcLower === 'backfill' || srcLower === 'reindex' || srcLower === 're-index';

  let backfillPreservedIngest = false;
  let ingestionIso: string;
  if (input.ingestionTime && Number.isFinite(parseUtcMs(input.ingestionTime))) {
    ingestionIso = toUtcIso(input.ingestionTime, nowMs);
  } else if (isBackfillLike && input.existingIngestionTime && Number.isFinite(parseUtcMs(input.existingIngestionTime))) {
    ingestionIso = toUtcIso(input.existingIngestionTime, nowMs);
    backfillPreservedIngest = true;
  } else {
    ingestionIso = new Date(nowMs).toISOString();
  }

  let inferredFromText = false;
  let inferredPhrase: string | undefined;
  let eventIso: string;

  if (input.eventTime && Number.isFinite(parseUtcMs(input.eventTime))) {
    eventIso = toUtcIso(input.eventTime, nowMs);
  } else {
    const inferred = input.text
      ? inferEventTimeFromText(input.text, nowMs, {
          timezone: input.timezone,
          utcOffsetMinutes: input.utcOffsetMinutes
        })
      : null;
    if (inferred) {
      eventIso = inferred.eventTimeIso;
      inferredFromText = true;
      inferredPhrase = inferred.phrase;
    } else if (isBackfillLike && input.existingEventTime && Number.isFinite(parseUtcMs(input.existingEventTime))) {
      eventIso = toUtcIso(input.existingEventTime, nowMs);
    } else {
      eventIso = ingestionIso;
    }
  }

  const skewHours = Math.max(0, (parseUtcMs(ingestionIso) - parseUtcMs(eventIso)) / 3_600_000);
  return {
    event_time: eventIso,
    ingestion_time: ingestionIso,
    skewHours: Number(skewHours.toFixed(4)),
    isRetrospective: skewHours >= 1.0,
    inferredFromText,
    inferredPhrase,
    backfillPreservedIngest
  };
}

export function computeMemorySkewHours(rec: Pick<TemporalMemoryRecord, 'event_time' | 'ingestion_time' | 'timestamp'>): number {
  const ingestMs = parseUtcMs(rec.ingestion_time || rec.timestamp);
  const eventMs = parseUtcMs(rec.event_time || rec.timestamp || rec.ingestion_time);
  if (!Number.isFinite(ingestMs) || !Number.isFinite(eventMs)) return 0;
  return Number(((ingestMs - eventMs) / 3_600_000).toFixed(4));
}

function resolveAnchorTimestamp(
  rec: TemporalMemoryRecord,
  policy: TierDecayPolicy
): { anchorClockUsed: 'event' | 'ingest'; anchorTimeIso: string; anchorMs: number } {
  const eventRaw = rec.event_time || rec.timestamp || rec.updatedAt;
  const ingestRaw = rec.ingestion_time || rec.updatedAt || rec.timestamp;
  const eventMs = parseUtcMs(eventRaw);
  const ingestMs = parseUtcMs(ingestRaw);

  let mode: 'event' | 'ingest';
  if (policy.anchor === 'dual') {
    mode = rec.anchorOverride === 'ingest' ? 'ingest' : 'event';
  } else {
    mode = policy.anchor;
  }

  // T3: event_time clamped by ingestion_time so late-ingested scratch state never appears fresher than reality
  if (policy.tier === 3 && Number.isFinite(eventMs) && Number.isFinite(ingestMs)) {
    const clampedMs = Math.min(eventMs, ingestMs);
    return {
      anchorClockUsed: 'event',
      anchorTimeIso: new Date(clampedMs).toISOString(),
      anchorMs: clampedMs
    };
  }

  if (mode === 'event') {
    if (Number.isFinite(eventMs)) {
      return { anchorClockUsed: 'event', anchorTimeIso: new Date(eventMs).toISOString(), anchorMs: eventMs };
    }
    if (Number.isFinite(ingestMs)) {
      return { anchorClockUsed: 'ingest', anchorTimeIso: new Date(ingestMs).toISOString(), anchorMs: ingestMs };
    }
  } else {
    if (Number.isFinite(ingestMs)) {
      return { anchorClockUsed: 'ingest', anchorTimeIso: new Date(ingestMs).toISOString(), anchorMs: ingestMs };
    }
    if (Number.isFinite(eventMs)) {
      return { anchorClockUsed: 'event', anchorTimeIso: new Date(eventMs).toISOString(), anchorMs: eventMs };
    }
  }

  return { anchorClockUsed: mode, anchorTimeIso: '', anchorMs: NaN };
}

/**
 * Full decay evaluation implementing the exact 6-tier exponential half-life formula:
 * - T6 or `pin_mode === 'invariant'` always returns 1.0.
 * - T1–T3: floor = 0.0 (recency-driven; stale scratch state clears out).
 * - T4+: effectiveHalfLife = halfLife * (1 + 0.35 * log1p(retrieval_count)).
 * - T5: floor = 0.20 (long-term anchors remain retrievable without winning recency ties).
 */
export function evaluateMemoryDecay(rec: TemporalMemoryRecord, now: Date | number = Date.now()): DecayEvaluation {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const policy = TIER_DECAY_DEFAULTS[rec.tier] || TIER_DECAY_DEFAULTS[4];
  const skewHours = Math.max(0, computeMemorySkewHours(rec));
  const isRetrospective = skewHours >= 1.0;

  if (rec.tier === 6 || rec.pin_mode === 'invariant') {
    const anchorIso = toUtcIso(rec.ingestion_time || rec.event_time || rec.timestamp || rec.updatedAt, nowMs);
    return {
      weight: 1.0,
      effectiveHalfLifeHours: Number.POSITIVE_INFINITY,
      ageHours: 0,
      skewHours,
      anchorClockUsed: 'ingest',
      anchorTimeIso: anchorIso,
      floor: 1.0,
      isInvariant: true,
      isRetrospective
    };
  }

  const configuredHalfLife =
    typeof rec.half_life_hours === 'number' && rec.half_life_hours > 0
      ? rec.half_life_hours
      : policy.halfLifeHours;

  if (!Number.isFinite(configuredHalfLife)) {
    const anchorIso = toUtcIso(rec.event_time || rec.ingestion_time || rec.timestamp || rec.updatedAt, nowMs);
    return {
      weight: 1.0,
      effectiveHalfLifeHours: Number.POSITIVE_INFINITY,
      ageHours: 0,
      skewHours,
      anchorClockUsed: 'ingest',
      anchorTimeIso: anchorIso,
      floor: 1.0,
      isInvariant: true,
      isRetrospective
    };
  }

  const { anchorClockUsed, anchorTimeIso, anchorMs } = resolveAnchorTimestamp(rec, policy);
  const ageHours = Number.isFinite(anchorMs) ? Math.max(0, (nowMs - anchorMs) / 3_600_000) : 0;
  const hits = Math.max(0, Number(rec.retrieval_count || 0));
  const effectiveHalfLifeHours = policy.reinforceHits
    ? configuredHalfLife * (1.0 + 0.35 * Math.log1p(hits))
    : configuredHalfLife;

  const rawDecay = Math.pow(0.5, ageHours / effectiveHalfLifeHours);
  const floor = rec.pin_mode === 'pinned' ? Math.max(policy.floor, 0.35) : policy.floor;
  const weight = floor + (1.0 - floor) * rawDecay;

  return {
    weight: Number(weight.toFixed(6)),
    effectiveHalfLifeHours: Number(effectiveHalfLifeHours.toFixed(4)),
    ageHours: Number(ageHours.toFixed(4)),
    skewHours,
    anchorClockUsed,
    anchorTimeIso,
    floor,
    isInvariant: false,
    isRetrospective
  };
}

/** Convenience scalar wrapper matching `memory_weight(rec, now)`. */
export function memoryWeight(rec: TemporalMemoryRecord, now: Date | number = Date.now()): number {
  return evaluateMemoryDecay(rec, now).weight;
}

/**
 * Failure Mode 2 Guard (Stale-Fact Resurrection Prevention):
 * When multiple mutable records share a `supersessionKey` (or `key`), newer verified `event_time`
 * wins over older high-similarity records across tiers (e.g., fresh T2/T3 update beats stale T4/T5 chunk).
 */
export function arbitrateSupersession<T>(
  candidates: Array<SupersessionCandidate<T>>
): Array<ArbitratedCandidate<T>> {
  const winners = new Map<string, SupersessionCandidate<T>>();

  for (const c of candidates) {
    if (c.isMutableState === false) continue;
    const rawKey = (c.supersessionKey || c.key || '').trim().toLowerCase();
    if (!rawKey) continue;

    const existing = winners.get(rawKey);
    if (!existing) {
      winners.set(rawKey, c);
      continue;
    }

    const cEventMs = parseUtcMs(c.event_time) || parseUtcMs(c.ingestion_time) || 0;
    const eEventMs = parseUtcMs(existing.event_time) || parseUtcMs(existing.ingestion_time) || 0;

    const cVerified = c.verified ? 1 : 0;
    const eVerified = existing.verified ? 1 : 0;
    const cAuth = c.authorityRank ?? 1;
    const eAuth = existing.authorityRank ?? 1;

    // Newer verified event_time wins; if within 60s, prefer higher authority or lower tier (fresher operational state)
    let cWins = false;
    if (cEventMs > eEventMs + 60_000 && (cVerified >= eVerified || cAuth >= eAuth)) {
      cWins = true;
    } else if (Math.abs(cEventMs - eEventMs) <= 60_000) {
      if (cVerified > eVerified || cAuth > eAuth || c.tier < existing.tier) {
        cWins = true;
      }
    }
    if (cWins) {
      winners.set(rawKey, c);
    }
  }

  return candidates
    .map((c) => {
      const rawKey = (c.supersessionKey || c.key || '').trim().toLowerCase();
      const winner = rawKey && c.isMutableState !== false ? winners.get(rawKey) : undefined;
      const superseded = Boolean(winner && winner.id !== c.id);
      return {
        ...c,
        supersededByNewerEvent: superseded,
        ...(superseded && winner ? { supersededById: winner.id } : {}),
        finalScore: superseded ? Number((c.score * 0.15).toFixed(6)) : c.score
      };
    })
    .sort((a, b) => Number(a.supersededByNewerEvent) - Number(b.supersededByNewerEvent) || b.finalScore - a.finalScore);
}

/**
 * Formats a concise human-readable temporal annotation showing real-world age (`event_time`),
 * skew/lag when retrospective, and decay weight so the model never flattens history into "today".
 */
export function formatTemporalAnnotation(rec: TemporalMemoryRecord, now: Date | number = Date.now()): string {
  const ev = evaluateMemoryDecay(rec, now);
  if (ev.isInvariant) {
    return `INVARIANT w=1.00 | ${rec.event_time || rec.ingestion_time || 'locked'}`;
  }
  const ageLabel = `${formatPassageLabel(ev.ageHours)} ago`;
  const parts: string[] = [ageLabel, `w=${ev.weight.toFixed(2)}`];
  if (ev.isRetrospective) {
    const lagLabel = formatPassageLabel(ev.skewHours);
    parts.push(`retrospective lag ${lagLabel}`);
  }
  if (ev.floor > 0) {
    parts.push(`floor=${ev.floor.toFixed(2)}`);
  }
  if ((rec.retrieval_count || 0) > 0 && TIER_DECAY_DEFAULTS[rec.tier]?.reinforceHits) {
    parts.push(`hits=${rec.retrieval_count}`);
  }
  return parts.join(' | ');
}
