import { listExperientialJournal, listHistoricalJournal, getWorkingWindow } from './open_memory_store.js';
import { getActionReceipts } from './action_receipts.js';
import { listReminders } from './reminders_engine.js';

export interface ChronologicalEvent {
  timestamp: string;
  epochMs: number;
  elapsedMs: number;
  elapsedLabel: string;
  phase: 'previous' | 'upcoming' | 'overdue';
  source: 'conversation' | 'history' | 'action' | 'reminder';
  summary: string;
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

function formatInTimezone(nowMs: number, timezone: string, utcOffsetMinutes?: number): string {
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

export function buildTemporalSnapshot(options: {
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  eventLimit?: number;
  customBaseDir?: string;
} = {}): TemporalSnapshot {
  const nowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();
  const timezone = (options.timezone && options.timezone.trim()) || 'UTC';
  const eventLimit = Math.max(3, Math.min(20, options.eventLimit || 8));
  const uptimeSec = Math.round(process.uptime());

  const workingWindow = getWorkingWindow(options.customBaseDir);
  const expEntries = listExperientialJournal(20, options.customBaseDir);
  const histEntries = listHistoricalJournal(15, options.customBaseDir);
  const receipts = getActionReceipts(12);
  const reminders = listReminders();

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

  // Deduplicate by timestamp+summary and order newest-last for chronological clarity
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
    upcomingReminders
  };
}

export function buildTemporalPromptBlock(options: {
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  currentActionSummary?: string;
} = {}): string {
  const snap = buildTemporalSnapshot(options);
  const lines: string[] = [
    '[TEMPORAL ORIENTATION — NOW vs. PREVIOUS SEQUENCE]',
    `- Current Time (NOW): ${snap.nowLocalFormatted} (ISO: ${snap.nowIso})`,
    `- Process Uptime: ${snap.uptimeFormatted} (${snap.uptimeSec}s) | Recorded Turns: ${snap.totalTurnsRecorded}`,
    snap.elapsedSinceLastTurnLabel
      ? `- Elapsed Since Previous Conversation Turn: ${snap.elapsedSinceLastTurnLabel} (at ${snap.lastTurnTimestamp})`
      : '- Elapsed Since Previous Conversation Turn: First recorded turn in current journal'
  ];

  if (options.currentActionSummary) {
    lines.push(`- Happening NOW (This Turn): ${options.currentActionSummary}`);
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
