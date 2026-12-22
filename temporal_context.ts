import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { listExperientialJournal, listHistoricalJournal, getWorkingWindow } from './open_memory_store.js';
import { getActionReceipts } from './action_receipts.js';
import { listReminders } from './reminders_engine.js';
import { loadBoundedTasks } from './bounded_tasks.js';
import { loadUserUnderstandingStore } from './conversation_review_engine.js';

export interface RoutinePreferences {
  quietHoursEnabled: boolean;
  quietHoursStartHour: number; // 0-23
  quietHoursEndHour: number; // 0-23
  morningBriefHour: number; // 0-23
  morningBriefMinute: number; // 0-59
  replyVerbosity: 'terse' | 'balanced' | 'detailed';
}

export interface UserTemporalProfile {
  timezone: string;
  utcOffsetMinutes?: number;
  routinePreferences?: RoutinePreferences;
  updatedAt: string;
  source: string;
}

export const DEFAULT_ROUTINE_PREFERENCES: RoutinePreferences = {
  quietHoursEnabled: false,
  quietHoursStartHour: 22,
  quietHoursEndHour: 7,
  morningBriefHour: 6,
  morningBriefMinute: 0,
  replyVerbosity: 'balanced'
};

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeRoutinePreferences(
  input?: Partial<RoutinePreferences> | null,
  base: RoutinePreferences = DEFAULT_ROUTINE_PREFERENCES
): RoutinePreferences {
  const rawVerb = String(input?.replyVerbosity ?? base.replyVerbosity).toLowerCase();
  const replyVerbosity: RoutinePreferences['replyVerbosity'] =
    rawVerb === 'terse' || rawVerb === 'detailed' ? rawVerb : 'balanced';
  return {
    quietHoursEnabled:
      typeof input?.quietHoursEnabled === 'boolean' ? input.quietHoursEnabled : base.quietHoursEnabled,
    quietHoursStartHour: clampInt(input?.quietHoursStartHour, 0, 23, base.quietHoursStartHour),
    quietHoursEndHour: clampInt(input?.quietHoursEndHour, 0, 23, base.quietHoursEndHour),
    morningBriefHour: clampInt(input?.morningBriefHour, 0, 23, base.morningBriefHour),
    morningBriefMinute: clampInt(input?.morningBriefMinute, 0, 59, base.morningBriefMinute),
    replyVerbosity
  };
}

export interface LocalDateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
  weekdayIndex: number; // 0=Sun..6=Sat
}

export type DayPhase = 'early_morning' | 'morning' | 'afternoon' | 'evening' | 'night';

export interface ChronologicalEvent {
  timestamp: string;
  localFormatted?: string;
  epochMs: number;
  elapsedMs: number;
  elapsedLabel: string;
  phase: 'previous' | 'upcoming' | 'overdue';
  source:
    | 'conversation'
    | 'history'
    | 'action'
    | 'reminder'
    | 'email_in'
    | 'email_out'
    | 'sms_in'
    | 'sms_out'
    | 'logistics_plan'
    | 'commitment'
    | 'proposal';
  summary: string;
}

export interface TaskDurationInfo {
  id: string;
  objective: string;
  status: string;
  startedAt: string;
  updatedAt: string;
  elapsedMs: number;
  elapsedLabel: string;
}

export interface ResolvedTemporalReference {
  phrase: string;
  direction: 'past' | 'present' | 'future';
  resolvedIso: string;
  resolvedLocal: string;
  deltaDays: number;
  deltaLabel: string;
}

export interface ConversationContinuityMatch {
  sessionId: string;
  sessionTitle: string;
  matchedTerms: string[];
  overlapScore: number;
  lastUpdatedIso: string;
  elapsedSinceLastMessageLabel: string;
  latestExcerpt: string;
}

export interface UnansweredInboundContext {
  messageId: string;
  channel: 'email' | 'sms';
  participant: string;
  participantName?: string;
  subject?: string;
  preview: string;
  receivedAt: string;
  waitingMs: number;
  waitingLabel: string;
  linkedPlanTitle?: string;
  linkedCommitmentTitle?: string;
}

export interface SituationalItemSummary {
  kind: 'reminder' | 'logistics_plan' | 'commitment' | 'proposal';
  id: string;
  title: string;
  atIso?: string;
  atLocal?: string;
  deltaLabel: string;
  urgency: 'critical' | 'attention' | 'normal';
}

export interface SituationalDecisionContext {
  evaluatedAtIso: string;
  timezone: string;
  utcOffsetMinutes?: number;
  dayPhase: DayPhase;
  localHour: number;
  unansweredInbound: UnansweredInboundContext[];
  overdueItems: SituationalItemSummary[];
  imminentItems: SituationalItemSummary[];
  stalledCommitments: SituationalItemSummary[];
  pendingProposalsCount: number;
  situationalSummary: string;
}

export type TemporalGapKind =
  | 'first_contact'
  | 'continuous'
  | 'short_break'
  | 'same_day_gap'
  | 'overnight'
  | 'multi_day_gap'
  | 'extended_absence';

export interface PassageOfTimeContext {
  weekdayName: string;
  isWeekend: boolean;
  calendarDateLocal: string;
  partOfMonth: 'early_month' | 'mid_month' | 'late_month';
  gapKind: TemporalGapKind;
  gapInterpretation: string;
  temporalShiftDetected: boolean;
  lastTurnCalendarDateLocal: string | null;
  agedThreads: Array<{
    id: string;
    status: string;
    objective: string;
    elapsedLabel: string;
  }>;
}

export interface TemporalSnapshot {
  nowIso: string;
  nowEpochMs: number;
  timezone: string;
  utcOffsetMinutes?: number;
  dayPhase: DayPhase;
  nowLocalFormatted: string;
  uptimeSec: number;
  uptimeFormatted: string;
  totalTurnsRecorded: number;
  lastTurnTimestamp: string | null;
  elapsedSinceLastTurnMs: number | null;
  elapsedSinceLastTurnLabel: string | null;
  recentEvents: ChronologicalEvent[];
  upcomingReminders: ChronologicalEvent[];
  taskDurations: TaskDurationInfo[];
  resolvedReferences?: ResolvedTemporalReference[];
  continuationMatches?: ConversationContinuityMatch[];
  situationalContext?: SituationalDecisionContext;
  passageOfTime?: PassageOfTimeContext;
}

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');

function resolveTemporalProfilePath(customBaseDir?: string): { baseDir: string; filePath: string } {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  return {
    baseDir,
    filePath: path.join(baseDir, 'temporal_profile.json')
  };
}

export function saveUserTemporalProfile(
  input: {
    timezone?: string;
    utcOffsetMinutes?: number;
    routinePreferences?: Partial<RoutinePreferences>;
    source?: string;
  },
  customBaseDir?: string
): UserTemporalProfile | null {
  const tz = typeof input.timezone === 'string' && input.timezone.trim() ? input.timezone.trim() : '';
  const hasOffset = typeof input.utcOffsetMinutes === 'number' && Number.isFinite(input.utcOffsetMinutes);
  const hasRoutine = Boolean(input.routinePreferences && typeof input.routinePreferences === 'object');
  if (!tz && !hasOffset && !hasRoutine) return null;

  const existing = loadUserTemporalProfile(customBaseDir);
  const nextProfile: UserTemporalProfile = {
    timezone: tz || existing?.timezone || getDefaultLocalTimezone(),
    utcOffsetMinutes: hasOffset ? input.utcOffsetMinutes : existing?.utcOffsetMinutes,
    routinePreferences: normalizeRoutinePreferences(
      input.routinePreferences,
      existing?.routinePreferences || DEFAULT_ROUTINE_PREFERENCES
    ),
    updatedAt: new Date().toISOString(),
    source: input.source || 'runtime'
  };

  const { baseDir, filePath } = resolveTemporalProfilePath(customBaseDir);
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(nextProfile, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return nextProfile;
}

export function loadUserTemporalProfile(customBaseDir?: string): UserTemporalProfile | null {
  const { filePath } = resolveTemporalProfilePath(customBaseDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed.timezone === 'string' && parsed.timezone.trim()) {
      return {
        ...(parsed as UserTemporalProfile),
        routinePreferences: normalizeRoutinePreferences(parsed.routinePreferences, DEFAULT_ROUTINE_PREFERENCES)
      };
    }
  } catch {
    // ignore corrupt profile
  }
  return null;
}

export function getEffectiveUserTemporalProfile(
  options: { timezone?: string; utcOffsetMinutes?: number; customBaseDir?: string } = {}
): { timezone: string; utcOffsetMinutes?: number; routinePreferences: RoutinePreferences } {
  const stored = loadUserTemporalProfile(options.customBaseDir);
  const explicitTz = typeof options.timezone === 'string' && options.timezone.trim() ? options.timezone.trim() : '';
  const tz =
    explicitTz && explicitTz !== 'UTC'
      ? explicitTz
      : stored?.timezone && stored.timezone !== 'UTC'
      ? stored.timezone
      : explicitTz || stored?.timezone || getDefaultLocalTimezone();
  const offset =
    typeof options.utcOffsetMinutes === 'number' && Number.isFinite(options.utcOffsetMinutes)
      ? options.utcOffsetMinutes
      : stored?.utcOffsetMinutes;
  const routinePreferences = normalizeRoutinePreferences(stored?.routinePreferences, DEFAULT_ROUTINE_PREFERENCES);
  return { timezone: tz, utcOffsetMinutes: offset, routinePreferences };
}

export function isWithinQuietHours(
  nowMs: number,
  options: { timezone?: string; utcOffsetMinutes?: number; customBaseDir?: string; prefs?: RoutinePreferences } = {}
): boolean {
  const eff = getEffectiveUserTemporalProfile(options);
  const prefs = options.prefs || eff.routinePreferences;
  if (!prefs.quietHoursEnabled) return false;
  const start = prefs.quietHoursStartHour;
  const end = prefs.quietHoursEndHour;
  if (start === end) return false;

  const localHour = getLocalDateParts(nowMs, eff.timezone, eff.utcOffsetMinutes).hour;
  if (start < end) {
    return localHour >= start && localHour < end;
  }
  // Overnight wrap (e.g. 22 -> 07)
  return localHour >= start || localHour < end;
}

export function getDefaultLocalTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return tz && tz.trim() ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

export function formatElapsedDuration(deltaMs: number): string {
  const absMs = Math.max(0, Math.round(Math.abs(deltaMs)));
  if (absMs < 1000) return `${absMs}ms`;
  const totalSec = Math.floor(absMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin > 0 ? `${totalHours}h ${remMin}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatCompactAge(epochOrIso: number | string, nowMs = Date.now()): string {
  const ms = typeof epochOrIso === 'number' ? epochOrIso : Date.parse(epochOrIso);
  if (!Number.isFinite(ms)) return 'unknown time';
  const delta = nowMs - ms;
  if (Math.abs(delta) < 1000) return 'just now';
  if (delta >= 0) return `${formatElapsedDuration(delta)} ago`;
  return `in ${formatElapsedDuration(Math.abs(delta))}`;
}

export function isValidIanaTimezone(timezone?: string): boolean {
  if (!timezone || !timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts exact calendar + wall-clock components for epochMs in the user's
 * IANA timezone (or utcOffsetMinutes if timezone is unavailable/custom).
 * Avoids host process timezone leaks on Cloud Run (which runs in UTC).
 */
export function getLocalDateParts(
  epochMs: number,
  timezone?: string,
  utcOffsetMinutes?: number
): LocalDateParts {
  if (typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes)) {
    const offsetMs = utcOffsetMinutes * 60_000;
    const shifted = new Date(epochMs - offsetMs);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      weekdayIndex: shifted.getUTCDay()
    };
  }

  const tz = timezone && timezone.trim() ? timezone.trim() : '';
  if (tz && isValidIanaTimezone(tz)) {
    try {
      const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      });
      const parts = fmt.formatToParts(new Date(epochMs));
      const map: Record<string, string> = {};
      for (const p of parts) {
        map[p.type] = p.value;
      }
      const weekdayShort = (map.weekday || '').toLowerCase();
      const wdMap: Record<string, number> = {
        sun: 0,
        mon: 1,
        tue: 2,
        wed: 3,
        thu: 4,
        fri: 5,
        sat: 6
      };
      let hour = parseInt(map.hour || '0', 10);
      if (hour === 24) hour = 0;
      return {
        year: parseInt(map.year || '1970', 10),
        month: parseInt(map.month || '1', 10),
        day: parseInt(map.day || '1', 10),
        hour,
        minute: parseInt(map.minute || '0', 10),
        second: parseInt(map.second || '0', 10),
        weekdayIndex: wdMap[weekdayShort.slice(0, 3)] ?? new Date(epochMs).getUTCDay()
      };
    } catch {
      // fallback below
    }
  }

  const d = new Date(epochMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    weekdayIndex: d.getUTCDay()
  };
}

/**
 * Resolves a local calendar date (year, month 1..12, day 1..31, hour, minute)
 * in the target timezone or utcOffsetMinutes back to exact UTC epoch milliseconds.
 */
export function resolveLocalCalendarToUtcMs(
  target: { year: number; month: number; day: number; hour: number; minute: number; second?: number },
  timezone?: string,
  utcOffsetMinutes?: number
): number {
  const sec = target.second ?? 0;
  const approxUtc = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, sec);

  if (typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes)) {
    return approxUtc + utcOffsetMinutes * 60_000;
  }

  if (timezone && timezone !== 'UTC' && isValidIanaTimezone(timezone)) {
    // Two-pass fixed-point iteration resolves DST transitions cleanly
    let guess = approxUtc;
    for (let i = 0; i < 3; i++) {
      const p = getLocalDateParts(guess, timezone);
      const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
      const diff = approxUtc - localAsUtc;
      if (diff === 0) break;
      guess += diff;
    }
    return guess;
  }

  return approxUtc;
}

export function resolveLocalDayOffsetToUtcMs(
  anchorMs: number,
  daysAhead: number,
  hour: number,
  minute: number,
  timezone?: string,
  utcOffsetMinutes?: number
): number {
  const anchorParts = getLocalDateParts(anchorMs, timezone, utcOffsetMinutes);
  const shiftedDate = new Date(Date.UTC(anchorParts.year, anchorParts.month - 1, anchorParts.day + daysAhead));
  return resolveLocalCalendarToUtcMs(
    {
      year: shiftedDate.getUTCFullYear(),
      month: shiftedDate.getUTCMonth() + 1,
      day: shiftedDate.getUTCDate(),
      hour,
      minute,
      second: 0
    },
    timezone,
    utcOffsetMinutes
  );
}

export function getDayPhaseFromHour(localHour: number): DayPhase {
  if (localHour >= 5 && localHour < 8) return 'early_morning';
  if (localHour >= 8 && localHour < 12) return 'morning';
  if (localHour >= 12 && localHour < 17) return 'afternoon';
  if (localHour >= 17 && localHour < 21) return 'evening';
  return 'night';
}

export function formatInTimezone(nowMs: number, timezone: string, utcOffsetMinutes?: number): string {
  const d = new Date(nowMs);
  if (timezone && timezone !== 'UTC' && isValidIanaTimezone(timezone)) {
    try {
      return d.toLocaleString('en-US', {
        timeZone: timezone,
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'short'
      });
    } catch {
      // Fall through to offset or UTC
    }
  }
  if (typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes)) {
    const shifted = new Date(nowMs - utcOffsetMinutes * 60_000);
    const sign = utcOffsetMinutes <= 0 ? '+' : '-';
    const absMin = Math.abs(utcOffsetMinutes);
    const hh = String(Math.floor(absMin / 60)).padStart(2, '0');
    const mm = String(absMin % 60).padStart(2, '0');
    return `${shifted.toISOString().replace('T', ' ').slice(0, 19)} UTC${sign}${hh}:${mm}`;
  }
  return d.toLocaleString('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short'
  });
}

export function formatDateOnlyInTimezone(targetMs: number, timezone: string, utcOffsetMinutes?: number): string {
  const d = new Date(targetMs);
  if (timezone && timezone !== 'UTC' && isValidIanaTimezone(timezone)) {
    try {
      return d.toLocaleDateString('en-US', {
        timeZone: timezone,
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
    } catch {
      // fallback
    }
  }
  if (typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes)) {
    const shifted = new Date(targetMs - utcOffsetMinutes * 60_000);
    return shifted.toISOString().slice(0, 10);
  }
  return d.toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const MONTH_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12
};

/**
 * Parses an explicit calendar date (e.g., "Dec 5", "December 5th", "12/5", "2026-12-05")
 * anchored to referenceMs in the target timezone.
 */
export function parseExplicitCalendarDate(
  text: string,
  referenceMs = Date.now(),
  timezone = getDefaultLocalTimezone(),
  utcOffsetMinutes?: number
): { year: number; month: number; day: number; phrase: string } | null {
  if (!text) return null;
  const refParts = getLocalDateParts(referenceMs, timezone, utcOffsetMinutes);

  // ISO YYYY-MM-DD
  const isoMatch = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10);
    const d = parseInt(isoMatch[3], 10);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return { year: y, month: m, day: d, phrase: isoMatch[0] };
    }
  }

  // Month name + day: "Dec 5", "December 14th"
  const monthNameMatch = text.match(
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\b/i
  );
  if (monthNameMatch) {
    const m = MONTH_MAP[monthNameMatch[1].toLowerCase()];
    const d = parseInt(monthNameMatch[2], 10);
    let y = monthNameMatch[3] ? parseInt(monthNameMatch[3], 10) : refParts.year;
    if (m && d >= 1 && d <= 31) {
      if (!monthNameMatch[3]) {
        // Roll to next year only if > 6 months in the past
        const candidateUtc = Date.UTC(y, m - 1, d);
        const refUtc = Date.UTC(refParts.year, refParts.month - 1, refParts.day);
        if (candidateUtc < refUtc - 180 * 86_400_000) {
          y += 1;
        }
      }
      return { year: y, month: m, day: d, phrase: monthNameMatch[0] };
    }
  }

  // Numeric M/D[/YYYY]
  const slashMatch = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (slashMatch) {
    const m = parseInt(slashMatch[1], 10);
    const d = parseInt(slashMatch[2], 10);
    let y = refParts.year;
    if (slashMatch[3]) {
      const rawY = parseInt(slashMatch[3], 10);
      y = rawY < 100 ? 2000 + rawY : rawY;
    }
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      if (!slashMatch[3]) {
        const candidateUtc = Date.UTC(y, m - 1, d);
        const refUtc = Date.UTC(refParts.year, refParts.month - 1, refParts.day);
        if (candidateUtc < refUtc - 180 * 86_400_000) {
          y += 1;
        }
      }
      return { year: y, month: m, day: d, phrase: slashMatch[0] };
    }
  }

  return null;
}

/**
 * Resolves relative and explicit temporal expressions ("yesterday", "tomorrow",
 * "last week", "next week", "3 days ago", "in 2 hours", "next Tuesday", "Dec 5")
 * strictly in the user's local timezone rather than host server timezone.
 */
export function resolveRelativeTemporalReferences(
  text: string,
  nowMs = Date.now(),
  timezone = getDefaultLocalTimezone(),
  utcOffsetMinutes?: number
): ResolvedTemporalReference[] {
  if (!text || typeof text !== 'string') return [];
  const results: ResolvedTemporalReference[] = [];
  const seenPhrases = new Set<string>();
  const nowParts = getLocalDateParts(nowMs, timezone, utcOffsetMinutes);

  const pushRef = (phrase: string, targetMs: number, direction: ResolvedTemporalReference['direction']) => {
    const norm = phrase.toLowerCase().trim();
    if (seenPhrases.has(norm)) return;
    seenPhrases.add(norm);
    const deltaMs = targetMs - nowMs;
    const deltaDays = Math.round(deltaMs / 86_400_000);
    results.push({
      phrase: phrase.trim(),
      direction,
      resolvedIso: new Date(targetMs).toISOString(),
      resolvedLocal: formatDateOnlyInTimezone(targetMs, timezone, utcOffsetMinutes),
      deltaDays,
      deltaLabel:
        direction === 'present'
          ? 'today'
          : direction === 'past'
          ? `${formatElapsedDuration(Math.abs(deltaMs))} ago`
          : `in ${formatElapsedDuration(Math.abs(deltaMs))}`
    });
  };

  if (/\byesterday\b/i.test(text)) {
    const targetMs = resolveLocalDayOffsetToUtcMs(
      nowMs,
      -1,
      nowParts.hour,
      nowParts.minute,
      timezone,
      utcOffsetMinutes
    );
    pushRef('yesterday', targetMs, 'past');
  }
  if (/\btoday\b|\btonight\b|\bthis\s+(?:morning|afternoon|evening)\b/i.test(text)) {
    pushRef('today', nowMs, 'present');
  }
  if (/\btomorrow\b/i.test(text)) {
    const targetMs = resolveLocalDayOffsetToUtcMs(
      nowMs,
      1,
      nowParts.hour,
      nowParts.minute,
      timezone,
      utcOffsetMinutes
    );
    pushRef('tomorrow', targetMs, 'future');
  }
  if (/\blast\s+week\b/i.test(text)) {
    const targetMs = resolveLocalDayOffsetToUtcMs(
      nowMs,
      -7,
      nowParts.hour,
      nowParts.minute,
      timezone,
      utcOffsetMinutes
    );
    pushRef('last week', targetMs, 'past');
  }
  if (/\bnext\s+week\b/i.test(text)) {
    const targetMs = resolveLocalDayOffsetToUtcMs(
      nowMs,
      7,
      nowParts.hour,
      nowParts.minute,
      timezone,
      utcOffsetMinutes
    );
    pushRef('next week', targetMs, 'future');
  }
  if (/\blast\s+month\b/i.test(text)) {
    pushRef('last month', nowMs - 30 * 86_400_000, 'past');
  }
  if (/\bnext\s+month\b/i.test(text)) {
    pushRef('next month', nowMs + 30 * 86_400_000, 'future');
  }

  const agoRegex = /\b(\d+)\s+(minutes?|mins?|hours?|hrs?|days?|weeks?)\s+ago\b/gi;
  let agoMatch: RegExpExecArray | null;
  while ((agoMatch = agoRegex.exec(text)) !== null) {
    const qty = Math.max(1, parseInt(agoMatch[1], 10));
    const unit = agoMatch[2].toLowerCase();
    const mult = unit.startsWith('min')
      ? 60_000
      : unit.startsWith('h')
      ? 3_600_000
      : unit.startsWith('d')
      ? 86_400_000
      : 7 * 86_400_000;
    pushRef(agoMatch[0], nowMs - qty * mult, 'past');
  }

  const inFutureRegex = /\bin\s+(\d+)\s+(minutes?|mins?|hours?|hrs?|days?|weeks?)\b/gi;
  let futureMatch: RegExpExecArray | null;
  while ((futureMatch = inFutureRegex.exec(text)) !== null) {
    const qty = Math.max(1, parseInt(futureMatch[1], 10));
    const unit = futureMatch[2].toLowerCase();
    const mult = unit.startsWith('min')
      ? 60_000
      : unit.startsWith('h')
      ? 3_600_000
      : unit.startsWith('d')
      ? 86_400_000
      : 7 * 86_400_000;
    pushRef(futureMatch[0], nowMs + qty * mult, 'future');
  }

  const weekdayRegex = /\b(next|last|this)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi;
  let wdMatch: RegExpExecArray | null;
  while ((wdMatch = weekdayRegex.exec(text)) !== null) {
    const qualifier = wdMatch[1].toLowerCase();
    const targetDay = WEEKDAY_NAMES.indexOf(wdMatch[2].toLowerCase());
    if (targetDay === -1) continue;
    const currentDay = nowParts.weekdayIndex;
    let dayDiff = targetDay - currentDay;
    if (qualifier === 'next') {
      if (dayDiff <= 0) dayDiff += 7;
    } else if (qualifier === 'last') {
      if (dayDiff >= 0) dayDiff -= 7;
    } else {
      if (dayDiff < 0) dayDiff += 7;
    }
    const targetMs = resolveLocalDayOffsetToUtcMs(
      nowMs,
      dayDiff,
      nowParts.hour,
      nowParts.minute,
      timezone,
      utcOffsetMinutes
    );
    pushRef(
      wdMatch[0],
      targetMs,
      dayDiff < 0 ? 'past' : dayDiff === 0 ? 'present' : 'future'
    );
  }

  const explicitDate = parseExplicitCalendarDate(text, nowMs, timezone, utcOffsetMinutes);
  if (explicitDate) {
    const targetMs = resolveLocalCalendarToUtcMs(
      {
        year: explicitDate.year,
        month: explicitDate.month,
        day: explicitDate.day,
        hour: 9,
        minute: 0
      },
      timezone,
      utcOffsetMinutes
    );
    const sameCalendarDay =
      explicitDate.year === nowParts.year &&
      explicitDate.month === nowParts.month &&
      explicitDate.day === nowParts.day;
    pushRef(
      explicitDate.phrase,
      targetMs,
      sameCalendarDay ? 'present' : targetMs < nowMs ? 'past' : 'future'
    );
  }

  return results.slice(0, 6);
}

const CONTINUITY_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'what',
  'when',
  'where',
  'which',
  'have',
  'from',
  'about',
  'into',
  'your',
  'larua',
  'please',
  'could',
  'would',
  'should',
  'still',
  'back',
  'continue',
  'earlier',
  'before',
  'today',
  'yesterday',
  'tomorrow'
]);

function extractMeaningfulTerms(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s_-]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !CONTINUITY_STOPWORDS.has(w))
    )
  );
}

/**
 * Detects whether the current prompt appears to continue an earlier conversation
 * session or unfinished discussion stored on disk.
 */
export function detectCrossConversationContinuity(
  prompt: string,
  options: {
    nowMs?: number;
    customBaseDir?: string;
    activeSessionId?: string;
    sessionsOverride?: Array<{
      id: string;
      title?: string;
      updatedAt?: number;
      messages: Array<{ role: string; content: string }>;
    }>;
  } = {}
): ConversationContinuityMatch[] {
  const cleanPrompt = (prompt || '').trim();
  if (cleanPrompt.length < 6) return [];

  const nowMs = options.nowMs ?? Date.now();
  const promptTerms = extractMeaningfulTerms(cleanPrompt);
  const explicitContinuationCue =
    /\b(continue|pick up where|earlier discussion|last time|previously|as we discussed|back to our|follow up on|resuming)\b/i.test(
      cleanPrompt
    );

  if (promptTerms.length === 0 && !explicitContinuationCue) {
    return [];
  }

  let sessions = options.sessionsOverride;
  if (!sessions) {
    const baseDir = options.customBaseDir
      ? path.resolve(options.customBaseDir)
      : path.resolve(process.cwd(), '.sovereign_state');
    const sessionsFile = path.join(baseDir, 'chat_sessions.json');
    if (fs.existsSync(sessionsFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
        if (Array.isArray(parsed)) {
          sessions = parsed;
        }
      } catch {
        sessions = [];
      }
    } else {
      sessions = [];
    }
  }

  const matches: ConversationContinuityMatch[] = [];
  for (const s of sessions || []) {
    if (!s || (options.activeSessionId && s.id === options.activeSessionId)) continue;
    if (!Array.isArray(s.messages) || s.messages.length === 0) continue;

    const combinedSessionText = [
      s.title || '',
      ...s.messages.slice(-8).map((m) => String(m?.content || ''))
    ].join(' ');
    const sessionTerms = new Set(extractMeaningfulTerms(combinedSessionText));
    const matchedTerms = promptTerms.filter((t) => sessionTerms.has(t));

    if (matchedTerms.length === 0 && !explicitContinuationCue) continue;

    const overlapScore =
      promptTerms.length > 0 ? matchedTerms.length / Math.max(1, promptTerms.length) : 0.3;
    if (matchedTerms.length < 2 && overlapScore < 0.34 && !explicitContinuationCue) continue;

    const updatedMs = typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) ? s.updatedAt : nowMs;
    const lastUserOrModel = [...s.messages].reverse().find((m) => typeof m?.content === 'string' && m.content.trim());

    matches.push({
      sessionId: s.id,
      sessionTitle: s.title || 'Previous Conversation',
      matchedTerms: matchedTerms.slice(0, 6),
      overlapScore: Math.round(overlapScore * 100) / 100,
      lastUpdatedIso: new Date(updatedMs).toISOString(),
      elapsedSinceLastMessageLabel: `${formatElapsedDuration(Math.max(0, nowMs - updatedMs))} ago`,
      latestExcerpt: (lastUserOrModel?.content || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    });
  }

  try {
    const understanding = loadUserUnderstandingStore(options.customBaseDir);
    for (const obs of understanding.observations
      .filter((o) => o.kind === 'unfinished_discussion')
      .slice(-6)) {
      if (matches.some((m) => m.sessionId === obs.sourceSessionId)) continue;
      const obsTerms = new Set(extractMeaningfulTerms(obs.valueSummary));
      const matchedTerms = promptTerms.filter((t) => obsTerms.has(t));
      if (matchedTerms.length >= 1) {
        const obsMs = Date.parse(obs.timestamp);
        matches.push({
          sessionId: obs.sourceSessionId,
          sessionTitle: obs.sourceSessionTitle || 'Unfinished Topic',
          matchedTerms: matchedTerms.slice(0, 6),
          overlapScore: Math.round((matchedTerms.length / Math.max(1, promptTerms.length)) * 100) / 100,
          lastUpdatedIso: obs.timestamp,
          elapsedSinceLastMessageLabel: Number.isFinite(obsMs)
            ? `${formatElapsedDuration(Math.max(0, nowMs - obsMs))} ago`
            : 'recent',
          latestExcerpt: obs.valueSummary.slice(0, 140)
        });
      }
    }
  } catch {
    // non-fatal
  }

  return matches
    .sort((a, b) => b.overlapScore - a.overlapScore)
    .slice(0, 3);
}

interface RawCommsRecord {
  id: string;
  channel: 'email' | 'sms';
  direction: 'inbound' | 'outbound';
  participant: string;
  participantName?: string;
  subject?: string;
  bodyPreview?: string;
  status: string;
  timestamp: string;
  threadId?: string;
}

interface RawCommsStore {
  messages: RawCommsRecord[];
  stagedProposals: Array<{
    id: string;
    channel: 'email' | 'sms';
    status: string;
    reasonSummary?: string;
    createdAt?: string;
  }>;
}

interface RawLogisticsPlan {
  id: string;
  title: string;
  status: string;
  targetAt?: string;
  readinessScore: number;
  participants?: Array<{ name: string; email?: string; phone?: string }>;
  updatedAt?: string;
  createdAt?: string;
}

interface RawFollowUpStore {
  commitments: Array<{
    id: string;
    title: string;
    status: string;
    nextCheckAt: string;
    updatedAt: string;
    createdAt: string;
  }>;
}

function readJsonFileSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function normalizeParticipantKey(raw: string): string {
  const s = (raw || '').trim().toLowerCase();
  const angle = s.match(/<([^>]+)>/);
  const cleaned = (angle ? angle[1] : s).trim();
  const digits = cleaned.replace(/\D/g, '');
  if (!cleaned.includes('@') && digits.length >= 7) {
    return digits.slice(-10);
  }
  return cleaned;
}

function isAutomatedSenderOrSubject(msg: RawCommsRecord): boolean {
  const from = `${msg.participantName || ''} ${msg.participant || ''}`.toLowerCase();
  const text = `${msg.subject || ''} ${msg.bodyPreview || ''}`.toLowerCase();
  return (
    /(no-?reply|noreply|do-not-reply|mailer-daemon|notifications?@|automated)/i.test(from) ||
    /\b(unsubscribe|verification code|one-time passcode|otp|2fa code|security alert)\b/i.test(text)
  );
}

/**
 * Evaluates current situational context by correlating time-of-day, reminders,
 * active plans, follow-up commitments, and inbound vs outbound communications
 * without requiring callers to know internal store schemas.
 */
export function buildSituationalDecisionContext(options: {
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  customBaseDir?: string;
} = {}): SituationalDecisionContext {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const effective = getEffectiveUserTemporalProfile({
    timezone: options.timezone,
    utcOffsetMinutes: options.utcOffsetMinutes,
    customBaseDir: options.customBaseDir
  });
  const timezone = effective.timezone;
  const utcOffsetMinutes = effective.utcOffsetMinutes;
  const localParts = getLocalDateParts(nowMs, timezone, utcOffsetMinutes);
  const dayPhase = getDayPhaseFromHour(localParts.hour);

  const baseDir = options.customBaseDir ? path.resolve(options.customBaseDir) : DEFAULT_STATE_DIR;
  const reminders = listReminders(options.customBaseDir);
  const commsStore = readJsonFileSafe<RawCommsStore>(path.join(baseDir, 'communications.json'));
  const plansRaw = readJsonFileSafe<RawLogisticsPlan[] | { plans?: RawLogisticsPlan[] }>(
    path.join(baseDir, 'logistics_plans.json')
  );
  const plans: RawLogisticsPlan[] = Array.isArray(plansRaw)
    ? plansRaw
    : Array.isArray(plansRaw?.plans)
    ? plansRaw.plans
    : [];
  const followUps = readJsonFileSafe<RawFollowUpStore>(path.join(baseDir, 'assistant_followups.json'));

  const allMsgs = Array.isArray(commsStore?.messages) ? commsStore!.messages : [];
  const outboundMsgs = allMsgs.filter(
    (m) => m.direction === 'outbound' && (m.status === 'sent' || m.status === 'delivered')
  );
  const activePlans = plans.filter((p) => p.status === 'active' || p.status === 'draft');
  const openCommitments = (followUps?.commitments || []).filter(
    (c) => c.status === 'open' || c.status === 'in_progress' || c.status === 'needs_attention'
  );

  // Detect unanswered human inbound communications (within last 7 days)
  const unansweredInbound: UnansweredInboundContext[] = [];
  const seenThreads = new Set<string>();
  const sortedInbound = [...allMsgs]
    .filter((m) => m.direction === 'inbound' && m.status === 'received')
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

  for (const msg of sortedInbound) {
    const msgMs = Date.parse(msg.timestamp);
    if (!Number.isFinite(msgMs)) continue;
    const ageMs = nowMs - msgMs;
    if (ageMs < -60_000 || ageMs > 7 * 86_400_000) continue;
    if (isAutomatedSenderOrSubject(msg)) continue;

    const senderKey = normalizeParticipantKey(msg.participant);
    const threadKey = msg.threadId ? `t:${msg.threadId}` : `p:${msg.channel}:${senderKey}`;
    if (seenThreads.has(threadKey)) continue;
    seenThreads.add(threadKey);

    const hasSubsequentReply = outboundMsgs.some((out) => {
      const outMs = Date.parse(out.timestamp);
      if (!Number.isFinite(outMs) || outMs <= msgMs) return false;
      if (msg.threadId && out.threadId && out.threadId === msg.threadId) return true;
      return out.channel === msg.channel && senderKey.length > 0 && normalizeParticipantKey(out.participant) === senderKey;
    });
    if (hasSubsequentReply) continue;

    const senderLower = (msg.participantName || msg.participant || '').toLowerCase();
    const bodyLower = `${msg.subject || ''} ${msg.bodyPreview || ''}`.toLowerCase();
    const matchedPlan = activePlans.find((p) => {
      const pHit = (p.participants || []).some(
        (pt) =>
          (pt.email && normalizeParticipantKey(pt.email) === senderKey) ||
          (pt.phone && normalizeParticipantKey(pt.phone) === senderKey) ||
          (senderLower.length >= 3 && pt.name.toLowerCase().includes(senderLower))
      );
      const tHit = p.title.length >= 4 && bodyLower.includes(p.title.toLowerCase().slice(0, 14));
      return pHit || tHit;
    });

    const matchedCommitment = openCommitments.find(
      (c) =>
        (senderLower.length >= 3 && c.title.toLowerCase().includes(senderLower)) ||
        (matchedPlan && c.title.toLowerCase().includes(matchedPlan.title.toLowerCase().slice(0, 14)))
    );

    unansweredInbound.push({
      messageId: msg.id,
      channel: msg.channel,
      participant: msg.participant,
      participantName: msg.participantName,
      subject: msg.subject,
      preview: (msg.bodyPreview || msg.subject || '').slice(0, 140),
      receivedAt: msg.timestamp,
      waitingMs: Math.max(0, ageMs),
      waitingLabel: formatElapsedDuration(Math.max(0, ageMs)),
      linkedPlanTitle: matchedPlan?.title,
      linkedCommitmentTitle: matchedCommitment?.title
    });
  }

  const overdueItems: SituationalItemSummary[] = [];
  const imminentItems: SituationalItemSummary[] = [];

  for (const r of reminders) {
    if (r.status !== 'pending' && r.status !== 'triggered') continue;
    const dueMs = Date.parse(r.dueAt);
    if (!Number.isFinite(dueMs)) continue;
    const deltaMs = dueMs - nowMs;
    if (deltaMs <= 0) {
      overdueItems.push({
        kind: 'reminder',
        id: r.id,
        title: r.title,
        atIso: r.dueAt,
        atLocal: formatInTimezone(dueMs, timezone, utcOffsetMinutes),
        deltaLabel: `overdue by ${formatElapsedDuration(Math.abs(deltaMs))}`,
        urgency: Math.abs(deltaMs) >= 3_600_000 ? 'critical' : 'attention'
      });
    } else if (deltaMs <= 24 * 3_600_000) {
      imminentItems.push({
        kind: 'reminder',
        id: r.id,
        title: r.title,
        atIso: r.dueAt,
        atLocal: formatInTimezone(dueMs, timezone, utcOffsetMinutes),
        deltaLabel: `in ${formatElapsedDuration(deltaMs)}`,
        urgency: deltaMs <= 2 * 3_600_000 ? 'attention' : 'normal'
      });
    }
  }

  for (const p of activePlans) {
    if (!p.targetAt) continue;
    const targetMs = Date.parse(p.targetAt);
    if (!Number.isFinite(targetMs)) continue;
    const deltaMs = targetMs - nowMs;
    if (deltaMs < 0 && Math.abs(deltaMs) <= 48 * 3_600_000) {
      overdueItems.push({
        kind: 'logistics_plan',
        id: p.id,
        title: `${p.title} (${p.readinessScore}% ready)`,
        atIso: p.targetAt,
        atLocal: formatInTimezone(targetMs, timezone, utcOffsetMinutes),
        deltaLabel: `scheduled ${formatElapsedDuration(Math.abs(deltaMs))} ago`,
        urgency: 'attention'
      });
    } else if (deltaMs >= 0 && deltaMs <= 48 * 3_600_000) {
      imminentItems.push({
        kind: 'logistics_plan',
        id: p.id,
        title: `${p.title} (${p.readinessScore}% ready)`,
        atIso: p.targetAt,
        atLocal: formatInTimezone(targetMs, timezone, utcOffsetMinutes),
        deltaLabel: `in ${formatElapsedDuration(deltaMs)}`,
        urgency: p.readinessScore < 60 && deltaMs <= 12 * 3_600_000 ? 'critical' : 'attention'
      });
    }
  }

  const stalledCommitments: SituationalItemSummary[] = [];
  for (const c of openCommitments) {
    const updatedMs = Date.parse(c.updatedAt);
    const nextCheckMs = Date.parse(c.nextCheckAt);
    const overdueFollowup = Number.isFinite(nextCheckMs) && nowMs - nextCheckMs > 15 * 60_000;
    const staleOpen = Number.isFinite(updatedMs) && nowMs - updatedMs > 6 * 3_600_000;
    if (overdueFollowup || staleOpen || c.status === 'needs_attention') {
      const refMs = Number.isFinite(nextCheckMs) ? nextCheckMs : updatedMs;
      stalledCommitments.push({
        kind: 'commitment',
        id: c.id,
        title: c.title,
        atIso: c.nextCheckAt || c.updatedAt,
        deltaLabel: Number.isFinite(refMs) ? formatCompactAge(refMs, nowMs) : 'pending',
        urgency: c.status === 'needs_attention' ? 'attention' : 'normal'
      });
    }
  }

  const pendingProposalsCount = (commsStore?.stagedProposals || []).filter((p) => p.status === 'pending').length;

  const summaryBits: string[] = [`Local time phase: ${dayPhase.replace('_', ' ')}`];
  if (overdueItems.length > 0) summaryBits.push(`${overdueItems.length} overdue item(s)`);
  if (imminentItems.length > 0) summaryBits.push(`${imminentItems.length} imminent item(s) within 24-48h`);
  if (unansweredInbound.length > 0) summaryBits.push(`${unansweredInbound.length} unanswered inbound thread(s)`);
  if (stalledCommitments.length > 0) summaryBits.push(`${stalledCommitments.length} open commitment(s) needing follow-up`);
  if (pendingProposalsCount > 0) summaryBits.push(`${pendingProposalsCount} draft(s) awaiting approval`);

  return {
    evaluatedAtIso: new Date(nowMs).toISOString(),
    timezone,
    utcOffsetMinutes,
    dayPhase,
    localHour: localParts.hour,
    unansweredInbound: unansweredInbound.slice(0, 6),
    overdueItems: overdueItems.slice(0, 8),
    imminentItems: imminentItems.slice(0, 8),
    stalledCommitments: stalledCommitments.slice(0, 6),
    pendingProposalsCount,
    situationalSummary: summaryBits.join(' • ')
  };
}

export function buildTemporalSnapshot(options: {
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  eventLimit?: number;
  customBaseDir?: string;
  prompt?: string;
  activeSessionId?: string;
  includeSituationalContext?: boolean;
} = {}): TemporalSnapshot {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const effective = getEffectiveUserTemporalProfile({
    timezone: options.timezone,
    utcOffsetMinutes: options.utcOffsetMinutes,
    customBaseDir: options.customBaseDir
  });
  const timezone = effective.timezone;
  const utcOffsetMinutes = effective.utcOffsetMinutes;
  const localParts = getLocalDateParts(nowMs, timezone, utcOffsetMinutes);
  const dayPhase = getDayPhaseFromHour(localParts.hour);
  const eventLimit = Math.max(3, Math.min(24, options.eventLimit || 10));
  const uptimeSec = Math.round(process.uptime());

  const workingWindow = getWorkingWindow(options.customBaseDir);
  const expEntries = listExperientialJournal(20, options.customBaseDir);
  const histEntries = listHistoricalJournal(15, options.customBaseDir);
  const receipts = getActionReceipts(12);
  const reminders = listReminders(options.customBaseDir);
  const boundedTasks = loadBoundedTasks(options.customBaseDir);

  const baseDir = options.customBaseDir ? path.resolve(options.customBaseDir) : DEFAULT_STATE_DIR;
  const commsStore = readJsonFileSafe<RawCommsStore>(path.join(baseDir, 'communications.json'));
  const plansRaw = readJsonFileSafe<RawLogisticsPlan[] | { plans?: RawLogisticsPlan[] }>(
    path.join(baseDir, 'logistics_plans.json')
  );
  const plans: RawLogisticsPlan[] = Array.isArray(plansRaw)
    ? plansRaw
    : Array.isArray(plansRaw?.plans)
    ? plansRaw.plans
    : [];

  const events: ChronologicalEvent[] = [];

  for (const e of expEntries) {
    const epochMs = Date.parse(e.timestamp);
    if (!Number.isFinite(epochMs)) continue;
    const elapsedMs = Math.max(0, nowMs - epochMs);
    events.push({
      timestamp: e.timestamp,
      localFormatted: formatInTimezone(epochMs, timezone, utcOffsetMinutes),
      epochMs,
      elapsedMs,
      elapsedLabel: `${formatElapsedDuration(elapsedMs)} ago`,
      phase: 'previous',
      source: e.episodeType === 'conversation' ? 'conversation' : 'history',
      summary: e.summary.slice(0, 140)
    });
  }

  for (const h of histEntries) {
    const epochMs = Date.parse(h.timestamp);
    if (!Number.isFinite(epochMs)) continue;
    const elapsedMs = Math.max(0, nowMs - epochMs);
    events.push({
      timestamp: h.timestamp,
      localFormatted: formatInTimezone(epochMs, timezone, utcOffsetMinutes),
      epochMs,
      elapsedMs,
      elapsedLabel: `${formatElapsedDuration(elapsedMs)} ago`,
      phase: 'previous',
      source: 'history',
      summary: `[${h.eventType}] ${h.details.slice(0, 120)}`
    });
  }

  for (const r of receipts) {
    const epochMs = Date.parse(r.timestamp);
    if (!Number.isFinite(epochMs)) continue;
    const elapsedMs = Math.max(0, nowMs - epochMs);
    events.push({
      timestamp: r.timestamp,
      localFormatted: formatInTimezone(epochMs, timezone, utcOffsetMinutes),
      epochMs,
      elapsedMs,
      elapsedLabel: `${formatElapsedDuration(elapsedMs)} ago`,
      phase: 'previous',
      source: 'action',
      summary: `${r.capabilityUsed} (${r.outcome}): ${r.summary.slice(0, 110)}`
    });
  }

  if (Array.isArray(commsStore?.messages)) {
    for (const msg of commsStore!.messages.slice(0, 20)) {
      const epochMs = Date.parse(msg.timestamp);
      if (!Number.isFinite(epochMs)) continue;
      const elapsedMs = Math.max(0, nowMs - epochMs);
      const who = (msg.participantName || msg.participant || 'contact').trim();
      const source: ChronologicalEvent['source'] =
        msg.channel === 'email'
          ? msg.direction === 'inbound'
            ? 'email_in'
            : 'email_out'
          : msg.direction === 'inbound'
          ? 'sms_in'
          : 'sms_out';
      events.push({
        timestamp: msg.timestamp,
        localFormatted: formatInTimezone(epochMs, timezone, utcOffsetMinutes),
        epochMs,
        elapsedMs,
        elapsedLabel: `${formatElapsedDuration(elapsedMs)} ago`,
        phase: 'previous',
        source,
        summary: `${msg.direction === 'inbound' ? 'From' : 'To'} ${who}: ${(msg.subject || msg.bodyPreview || '').slice(0, 100)}`
      });
    }
  }

  for (const p of plans.filter((pl) => pl.status === 'active' || pl.status === 'draft')) {
    if (!p.targetAt) continue;
    const targetMs = Date.parse(p.targetAt);
    if (!Number.isFinite(targetMs)) continue;
    const deltaMs = targetMs - nowMs;
    const isPast = deltaMs <= 0;
    events.push({
      timestamp: p.targetAt,
      localFormatted: formatInTimezone(targetMs, timezone, utcOffsetMinutes),
      epochMs: targetMs,
      elapsedMs: Math.abs(deltaMs),
      elapsedLabel: isPast
        ? `due ${formatElapsedDuration(Math.abs(deltaMs))} ago`
        : `in ${formatElapsedDuration(deltaMs)}`,
      phase: isPast ? 'overdue' : 'upcoming',
      source: 'logistics_plan',
      summary: `Plan "${p.title}" (${p.readinessScore}% ready)`
    });
  }

  const seen = new Set<string>();
  const recentEvents = events
    .filter((ev) => {
      if (ev.phase !== 'previous' || ev.epochMs > nowMs) return false;
      const k = `${ev.timestamp}|${ev.summary}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.epochMs - b.epochMs)
    .slice(-eventLimit);

  const lastConversation = [...expEntries]
    .filter((e) => e.episodeType === 'conversation')
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
  const lastTurnTimestamp = lastConversation?.timestamp || null;
  const lastTurnEpoch = lastTurnTimestamp ? Date.parse(lastTurnTimestamp) : NaN;
  const elapsedSinceLastTurnMs = Number.isFinite(lastTurnEpoch) ? Math.max(0, nowMs - lastTurnEpoch) : null;
  const elapsedSinceLastTurnLabel =
    elapsedSinceLastTurnMs !== null ? `${formatElapsedDuration(elapsedSinceLastTurnMs)} ago` : null;

  const upcomingReminders: ChronologicalEvent[] = reminders
    .filter((rem) => rem.status === 'pending' || rem.status === 'triggered')
    .map((rem) => {
      const dueMs = Date.parse(rem.dueAt);
      const deltaMs = dueMs - nowMs;
      const isPast = deltaMs <= 0;
      return {
        timestamp: rem.dueAt,
        localFormatted: formatInTimezone(dueMs, timezone, utcOffsetMinutes),
        epochMs: dueMs,
        elapsedMs: Math.abs(deltaMs),
        elapsedLabel: isPast
          ? `due ${formatElapsedDuration(Math.abs(deltaMs))} ago`
          : `in ${formatElapsedDuration(deltaMs)}`,
        phase: isPast ? ('overdue' as const) : ('upcoming' as const),
        source: 'reminder' as const,
        summary: rem.title
      };
    })
    .sort((a, b) => a.epochMs - b.epochMs)
    .slice(0, 6);

  const taskDurations: TaskDurationInfo[] = boundedTasks.slice(0, 6).map((t) => {
    const startMs = Date.parse(t.createdAt);
    const endMs =
      t.status === 'completed' || t.status === 'failed' || t.status === 'stopped'
        ? Date.parse(t.updatedAt)
        : nowMs;
    const elapsedMs =
      Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
    return {
      id: t.id,
      objective: t.objective.slice(0, 72),
      status: t.status,
      startedAt: t.createdAt,
      updatedAt: t.updatedAt,
      elapsedMs,
      elapsedLabel: formatElapsedDuration(elapsedMs)
    };
  });

  const resolvedReferences = options.prompt
    ? resolveRelativeTemporalReferences(options.prompt, nowMs, timezone, utcOffsetMinutes)
    : undefined;
  const continuationMatches = options.prompt
    ? detectCrossConversationContinuity(options.prompt, {
        nowMs,
        customBaseDir: options.customBaseDir,
        activeSessionId: options.activeSessionId
      })
    : undefined;

  const situationalContext =
    options.includeSituationalContext !== false
      ? buildSituationalDecisionContext({
          nowMs,
          timezone,
          utcOffsetMinutes,
          customBaseDir: options.customBaseDir
        })
      : undefined;

  const passageOfTime = computePassageOfTimeContext({
    nowMs,
    timezone,
    utcOffsetMinutes,
    lastTurnTimestamp,
    elapsedSinceLastTurnMs,
    taskDurations
  });

  return {
    nowIso: new Date(nowMs).toISOString(),
    nowEpochMs: nowMs,
    timezone,
    utcOffsetMinutes,
    dayPhase,
    nowLocalFormatted: formatInTimezone(nowMs, timezone, utcOffsetMinutes),
    uptimeSec,
    uptimeFormatted: formatElapsedDuration(uptimeSec * 1000),
    totalTurnsRecorded: workingWindow.turnCount || 0,
    lastTurnTimestamp,
    elapsedSinceLastTurnMs,
    elapsedSinceLastTurnLabel,
    recentEvents,
    upcomingReminders,
    taskDurations,
    ...(resolvedReferences && resolvedReferences.length > 0 ? { resolvedReferences } : {}),
    ...(continuationMatches && continuationMatches.length > 0 ? { continuationMatches } : {}),
    ...(situationalContext ? { situationalContext } : {}),
    passageOfTime
  };
}

const CALENDAR_WEEKDAY_LABELS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday'
] as const;

const CALENDAR_MONTH_LABELS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
] as const;

export function computePassageOfTimeContext(input: {
  nowMs: number;
  timezone: string;
  utcOffsetMinutes?: number;
  lastTurnTimestamp: string | null;
  elapsedSinceLastTurnMs: number | null;
  taskDurations?: TaskDurationInfo[];
}): PassageOfTimeContext {
  const nowParts = getLocalDateParts(input.nowMs, input.timezone, input.utcOffsetMinutes);
  const weekdayName = CALENDAR_WEEKDAY_LABELS[nowParts.weekdayIndex] || 'Day';
  const isWeekend = nowParts.weekdayIndex === 0 || nowParts.weekdayIndex === 6;
  const calendarDateLocal = `${CALENDAR_MONTH_LABELS[nowParts.month - 1] || nowParts.month} ${nowParts.day}, ${nowParts.year}`;
  const partOfMonth: PassageOfTimeContext['partOfMonth'] =
    nowParts.day <= 10 ? 'early_month' : nowParts.day <= 20 ? 'mid_month' : 'late_month';

  let lastTurnCalendarDateLocal: string | null = null;
  let temporalShiftDetected = false;
  if (input.lastTurnTimestamp) {
    const lastMs = Date.parse(input.lastTurnTimestamp);
    if (Number.isFinite(lastMs)) {
      const lastParts = getLocalDateParts(lastMs, input.timezone, input.utcOffsetMinutes);
      lastTurnCalendarDateLocal = `${CALENDAR_MONTH_LABELS[lastParts.month - 1] || lastParts.month} ${lastParts.day}, ${lastParts.year}`;
      temporalShiftDetected =
        lastParts.year !== nowParts.year ||
        lastParts.month !== nowParts.month ||
        lastParts.day !== nowParts.day;
    }
  }

  let gapKind: TemporalGapKind = 'first_contact';
  let gapInterpretation = 'First recorded turn; establish current context directly.';
  const elapsed = input.elapsedSinceLastTurnMs;
  if (elapsed !== null && Number.isFinite(elapsed)) {
    const minutes = elapsed / 60_000;
    const hours = elapsed / 3_600_000;
    const days = elapsed / 86_400_000;
    if (minutes < 10 && !temporalShiftDetected) {
      gapKind = 'continuous';
      gapInterpretation = 'Active continuous exchange; carry immediate thread context directly.';
    } else if (minutes < 90 && !temporalShiftDetected) {
      gapKind = 'short_break';
      gapInterpretation = 'Brief pause within the same window; no heavy re-orientation needed.';
    } else if (!temporalShiftDetected && hours < 16) {
      gapKind = 'same_day_gap';
      gapInterpretation = 'Later in the same day; verify whether earlier time-sensitive steps already happened.';
    } else if (days < 1.5) {
      gapKind = 'overnight';
      gapInterpretation =
        'Calendar day changed since the last turn; treat prior "today/tonight" statements as yesterday, not now.';
    } else if (days < 7) {
      gapKind = 'multi_day_gap';
      gapInterpretation =
        'Several days have passed; re-check deadlines, external replies, and stale assumptions before acting.';
    } else {
      gapKind = 'extended_absence';
      gapInterpretation =
        'Extended gap (>7 days); re-anchor on what actually changed since the last exchange rather than assuming old state is fresh.';
    }
  }

  const agedThreads = (input.taskDurations || [])
    .filter((t) => {
      const active = t.status === 'pending' || t.status === 'running' || t.status === 'paused' || t.status === 'awaiting_approval';
      return active && t.elapsedMs >= 24 * 3_600_000;
    })
    .slice(0, 4)
    .map((t) => ({
      id: t.id,
      status: t.status,
      objective: t.objective,
      elapsedLabel: t.elapsedLabel
    }));

  return {
    weekdayName,
    isWeekend,
    calendarDateLocal,
    partOfMonth,
    gapKind,
    gapInterpretation,
    temporalShiftDetected,
    lastTurnCalendarDateLocal,
    agedThreads
  };
}

export function buildTemporalPromptBlock(options: {
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  currentActionSummary?: string;
  prompt?: string;
  customBaseDir?: string;
  activeSessionId?: string;
} = {}): string {
  const snap = buildTemporalSnapshot(options);
  const sit = snap.situationalContext;
  const lines: string[] = [
    '[TEMPORAL ORIENTATION — NOW vs. PREVIOUS SEQUENCE]',
    `- Current Time (NOW): ${snap.nowLocalFormatted} (Phase: ${snap.dayPhase.replace('_', ' ')}, Timezone: ${snap.timezone}, ISO: ${snap.nowIso})`,
    `- Process Uptime: ${snap.uptimeFormatted} (${snap.uptimeSec}s) | Recorded Turns: ${snap.totalTurnsRecorded}`,
    snap.elapsedSinceLastTurnLabel
      ? `- Elapsed Since Previous Conversation Turn: ${snap.elapsedSinceLastTurnLabel} (at ${snap.lastTurnTimestamp})`
      : '- Elapsed Since Previous Conversation Turn: First recorded turn in current journal'
  ];

  if (snap.passageOfTime) {
    const pot = snap.passageOfTime;
    lines.push(
      `- Real-World Calendar Context: ${pot.weekdayName}, ${pot.calendarDateLocal} (${pot.isWeekend ? 'weekend' : 'weekday'}, ${pot.partOfMonth.replace('_', ' ')})`
    );
    lines.push(
      `- Passage of Time: [${pot.gapKind}]${pot.temporalShiftDetected && pot.lastTurnCalendarDateLocal ? ` (date shifted from ${pot.lastTurnCalendarDateLocal} -> ${pot.calendarDateLocal})` : ''} — ${pot.gapInterpretation}`
    );
    if (pot.agedThreads.length > 0) {
      lines.push('- Aged Open Threads (>24h):');
      for (const t of pot.agedThreads) {
        lines.push(`  • [${t.id}] (${t.status}, open ${t.elapsedLabel}) "${t.objective}"`);
      }
    }
  }

  if (options.currentActionSummary) {
    lines.push(`- Happening NOW (This Turn): ${options.currentActionSummary}`);
  }

  if (sit) {
    lines.push(`- Situational Pulse: ${sit.situationalSummary}`);
    if (sit.unansweredInbound.length > 0) {
      lines.push('- Unanswered Inbound Threads (Requiring Context/Attention):');
      for (const u of sit.unansweredInbound.slice(0, 4)) {
        const ctx = u.linkedPlanTitle
          ? ` | Linked Plan: "${u.linkedPlanTitle}"`
          : u.linkedCommitmentTitle
          ? ` | Linked Follow-Up: "${u.linkedCommitmentTitle}"`
          : '';
        lines.push(
          `  • [${u.channel.toUpperCase()} waiting ${u.waitingLabel}] ${u.participantName || u.participant}: "${u.preview.slice(0, 90)}"${ctx}`
        );
      }
    }
    if (sit.overdueItems.length > 0) {
      lines.push('- Overdue / Elapsed Deadlines:');
      for (const od of sit.overdueItems.slice(0, 4)) {
        lines.push(`  • [${od.kind}] "${od.title}" — ${od.deltaLabel} (${od.atLocal || od.atIso})`);
      }
    }
    if (sit.imminentItems.length > 0) {
      lines.push('- Imminent Schedule Window (< 48h):');
      for (const im of sit.imminentItems.slice(0, 4)) {
        lines.push(`  • [${im.kind}] "${im.title}" — ${im.deltaLabel} (${im.atLocal || im.atIso})`);
      }
    }
  }

  if (snap.resolvedReferences && snap.resolvedReferences.length > 0) {
    lines.push('- Resolved Dates/Times in Prompt:');
    for (const ref of snap.resolvedReferences) {
      lines.push(`  • "${ref.phrase}" (${ref.deltaLabel}) -> ${ref.resolvedLocal} (${ref.resolvedIso})`);
    }
  }

  if (snap.continuationMatches && snap.continuationMatches.length > 0) {
    lines.push('- Cross-Conversation Continuity Detected (Prior Thread Overlap):');
    for (const m of snap.continuationMatches) {
      lines.push(
        `  • Session "${m.sessionTitle}" (${m.elapsedSinceLastMessageLabel}, matched: ${m.matchedTerms.join(', ')}) — Last excerpt: "${m.latestExcerpt}"`
      );
    }
  }

  if (snap.taskDurations.length > 0) {
    lines.push('- Active & Recent Task Durations:');
    for (const td of snap.taskDurations.slice(0, 4)) {
      lines.push(`  • [${td.id}] (${td.status}, elapsed ${td.elapsedLabel}) "${td.objective}"`);
    }
  }

  if (snap.recentEvents.length > 0) {
    lines.push('- Previous Chronological Sequence (oldest -> most recent):');
    for (const ev of snap.recentEvents.slice(-6)) {
      lines.push(`  • [${ev.elapsedLabel}] (${ev.source}) ${ev.summary}`);
    }
  }

  if (snap.upcomingReminders.length > 0) {
    lines.push('- Scheduled / Due Reminders:');
    for (const rem of snap.upcomingReminders) {
      lines.push(`  • [${rem.elapsedLabel}] ${rem.summary} (${rem.localFormatted || rem.timestamp})`);
    }
  }

  lines.push('[END TEMPORAL ORIENTATION]');
  return lines.join('\n');
}
