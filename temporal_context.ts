import fs from 'node:fs';
import path from 'node:path';
import { listExperientialJournal, listHistoricalJournal, getWorkingWindow } from './open_memory_store.js';
import { getActionReceipts } from './action_receipts.js';
import { listReminders } from './reminders_engine.js';
import { loadBoundedTasks } from './bounded_tasks.js';
import { loadUserUnderstandingStore } from './conversation_review_engine.js';

export interface ChronologicalEvent {
  timestamp: string;
  epochMs: number;
  elapsedMs: number;
  elapsedLabel: string;
  phase: 'previous' | 'upcoming' | 'overdue';
  source: 'conversation' | 'history' | 'action' | 'reminder';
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

export interface TemporalSnapshot {
  nowIso: string;
  nowEpochMs: number;
  timezone: string;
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

export function formatInTimezone(nowMs: number, timezone: string, utcOffsetMinutes?: number): string {
  const d = new Date(nowMs);
  if (timezone && timezone !== 'UTC') {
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

function formatDateOnlyInTimezone(targetMs: number, timezone: string, utcOffsetMinutes?: number): string {
  const d = new Date(targetMs);
  if (timezone && timezone !== 'UTC') {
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

/**
 * Resolves relative temporal expressions ("yesterday", "tomorrow", "last week",
 * "next week", "3 days ago", "in 2 hours", "next Tuesday") relative to nowMs & timezone.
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
    pushRef('yesterday', nowMs - 86_400_000, 'past');
  }
  if (/\btoday\b/i.test(text)) {
    pushRef('today', nowMs, 'present');
  }
  if (/\btomorrow\b/i.test(text)) {
    pushRef('tomorrow', nowMs + 86_400_000, 'future');
  }
  if (/\blast\s+week\b/i.test(text)) {
    pushRef('last week', nowMs - 7 * 86_400_000, 'past');
  }
  if (/\bnext\s+week\b/i.test(text)) {
    pushRef('next week', nowMs + 7 * 86_400_000, 'future');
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
    const currentDay = new Date(nowMs).getDay();
    let dayDiff = targetDay - currentDay;
    if (qualifier === 'next') {
      if (dayDiff <= 0) dayDiff += 7;
    } else if (qualifier === 'last') {
      if (dayDiff >= 0) dayDiff -= 7;
    } else {
      if (dayDiff < 0) dayDiff += 7;
    }
    pushRef(
      wdMatch[0],
      nowMs + dayDiff * 86_400_000,
      dayDiff < 0 ? 'past' : dayDiff === 0 ? 'present' : 'future'
    );
  }

  return results.slice(0, 6);
}

const CONTINUITY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'what', 'when', 'where', 'which', 'have', 'from', 'about', 'into', 'your', 'larua', 'please', 'could', 'would', 'should', 'still', 'back', 'continue', 'earlier', 'before', 'today', 'yesterday', 'tomorrow'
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

  // Also check unfinished discussions captured by ConversationReviewEngine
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

export function buildTemporalSnapshot(options: {
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  eventLimit?: number;
  customBaseDir?: string;
  prompt?: string;
  activeSessionId?: string;
} = {}): TemporalSnapshot {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const timezone = (options.timezone && options.timezone.trim()) || getDefaultLocalTimezone();
  const eventLimit = Math.max(3, Math.min(20, options.eventLimit || 8));
  const uptimeSec = Math.round(process.uptime());

  const workingWindow = getWorkingWindow(options.customBaseDir);
  const expEntries = listExperientialJournal(20, options.customBaseDir);
  const histEntries = listHistoricalJournal(15, options.customBaseDir);
  const receipts = getActionReceipts(12);
  const reminders = listReminders(options.customBaseDir);
  const boundedTasks = loadBoundedTasks(options.customBaseDir);

  const events: ChronologicalEvent[] = [];

  for (const e of expEntries) {
    const epochMs = Date.parse(e.timestamp);
    if (!Number.isFinite(epochMs)) continue;
    const elapsedMs = Math.max(0, nowMs - epochMs);
    events.push({
      timestamp: e.timestamp,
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
      epochMs,
      elapsedMs,
      elapsedLabel: `${formatElapsedDuration(elapsedMs)} ago`,
      phase: 'previous',
      source: 'action',
      summary: `${r.capabilityUsed} (${r.outcome}): ${r.summary.slice(0, 110)}`
    });
  }

  const seen = new Set<string>();
  const recentEvents = events
    .filter((ev) => {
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
    .slice(0, 5);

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
    ? resolveRelativeTemporalReferences(options.prompt, nowMs, timezone, options.utcOffsetMinutes)
    : undefined;
  const continuationMatches = options.prompt
    ? detectCrossConversationContinuity(options.prompt, {
        nowMs,
        customBaseDir: options.customBaseDir,
        activeSessionId: options.activeSessionId
      })
    : undefined;

  return {
    nowIso: new Date(nowMs).toISOString(),
    nowEpochMs: nowMs,
    timezone,
    nowLocalFormatted: formatInTimezone(nowMs, timezone, options.utcOffsetMinutes),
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
    ...(continuationMatches && continuationMatches.length > 0 ? { continuationMatches } : {})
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
  const lines: string[] = [
    '[TEMPORAL ORIENTATION — NOW vs. PREVIOUS SEQUENCE]',
    `- Current Time (NOW): ${snap.nowLocalFormatted} (Timezone: ${snap.timezone}, ISO: ${snap.nowIso})`,
    `- Process Uptime: ${snap.uptimeFormatted} (${snap.uptimeSec}s) | Recorded Turns: ${snap.totalTurnsRecorded}`,
    snap.elapsedSinceLastTurnLabel
      ? `- Elapsed Since Previous Conversation Turn: ${snap.elapsedSinceLastTurnLabel} (at ${snap.lastTurnTimestamp})`
      : '- Elapsed Since Previous Conversation Turn: First recorded turn in current journal'
  ];

  if (options.currentActionSummary) {
    lines.push(`- Happening NOW (This Turn): ${options.currentActionSummary}`);
  }

  if (snap.resolvedReferences && snap.resolvedReferences.length > 0) {
    lines.push('- Resolved Relative Dates/Times in Prompt:');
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
    for (const ev of snap.recentEvents.slice(-5)) {
      lines.push(`  • [${ev.elapsedLabel}] (${ev.source}) ${ev.summary}`);
    }
  }

  if (snap.upcomingReminders.length > 0) {
    lines.push('- Scheduled / Due Reminders:');
    for (const rem of snap.upcomingReminders) {
      lines.push(`  • [${rem.elapsedLabel}] ${rem.summary}`);
    }
  }

  lines.push('[END TEMPORAL ORIENTATION]');
  return lines.join('\n');
}
