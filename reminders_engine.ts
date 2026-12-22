import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ActionReceipt, ReminderItem } from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { emitRuntimeEvent } from './assistant_runtime_bus.js';
import {
  getLocalDateParts,
  parseExplicitCalendarDate,
  resolveLocalCalendarToUtcMs,
  resolveLocalDayOffsetToUtcMs
} from './temporal_context.js';

const STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');

export type ReminderTriggeredListener = (
  newlyTriggered: ReminderItem[],
  customBaseDir?: string
) => void | Promise<void>;

const reminderTriggeredListeners = new Set<ReminderTriggeredListener>();

export function registerReminderTriggeredListener(listener: ReminderTriggeredListener): () => void {
  reminderTriggeredListeners.add(listener);
  return () => {
    reminderTriggeredListeners.delete(listener);
  };
}

function resolveRemindersPaths(customBaseDir?: string): { baseDir: string; remindersFile: string } {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : STATE_DIR;
  return {
    baseDir,
    remindersFile: path.join(baseDir, 'reminders.json')
  };
}

function ensureStateDir(customBaseDir?: string): void {
  const { baseDir } = resolveRemindersPaths(customBaseDir);
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
}

function safeWriteJsonSync(filePath: string, data: unknown, customBaseDir?: string): void {
  ensureStateDir(customBaseDir);
  const tempPath = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function loadAllReminders(customBaseDir?: string): ReminderItem[] {
  ensureStateDir(customBaseDir);
  const { remindersFile } = resolveRemindersPaths(customBaseDir);
  if (!fs.existsSync(remindersFile)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(remindersFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveAllReminders(items: ReminderItem[], customBaseDir?: string): void {
  const { remindersFile } = resolveRemindersPaths(customBaseDir);
  safeWriteJsonSync(remindersFile, items, customBaseDir);
}

function parseClockTime(raw: string): { hour: number; minute: number } | null {
  const m = raw.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  const minute = m[2] ? parseInt(m[2], 10) : 0;
  const meridiem = m[3]?.toLowerCase();

  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;
  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  return { hour, minute };
}

function cleanReminderTitle(raw: string): string {
  const cleaned = raw
    .replace(/^(?:to|about|for|that)\s+/i, '')
    .replace(/[.!?]+$/, '')
    .trim();
  return (cleaned || 'Scheduled reminder').slice(0, 220);
}

export interface ParsedReminderRequest {
  title: string;
  dueAt: string;
  timezone: string;
  matchedPattern: string;
  inferredDefaultTime?: boolean;
}

const WEEKDAY_MAP: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6
};

/**
 * Parses natural-language reminder requests such as:
 * - "Remind me in 20 minutes to check the oven."
 * - "Remind me tomorrow at 9 to call the doctor."
 * - "Remind me next week to review the document."
 * - "Remind me at 4:30 pm to deploy staging."
 * - "Remind me tonight / this afternoon / on Friday to ..."
 * - "Larua remind me to make a vet appointment for my kittens. They need booster shots"
 */
export function parseNaturalLanguageReminder(
  text: string,
  timezone = 'UTC',
  nowMs = Date.now(),
  utcOffsetMinutes?: number
): ParsedReminderRequest | null {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const hasRemindMe = /\bremind\s+me\b/i.test(trimmed);
  const hasSetReminder = /\b(?:set|create|add|schedule|make)\s+(?:a\s+|an\s+)?reminder\b/i.test(trimmed);
  if (!hasRemindMe && !hasSetReminder) return null;

  // Guard against memory-recall questions like "Remind me what my API plan is?"
  if (
    hasRemindMe &&
    /\bremind\s+me\s+(?:what|who|where|when|why|how|which)\b/i.test(trimmed) &&
    !/\bremind\s+me\s+(?:in\s+\d+|tomorrow|next\s+week|tonight|this\s+(?:morning|afternoon|evening)|today|on\s+\w+|at\s+\d|to\s+)/i.test(
      trimmed
    )
  ) {
    return null;
  }

  // 1. Relative: "remind me in N seconds/minutes/hours/days (to ...)"
  const relMatch = trimmed.match(
    /remind\s+me\s+in\s+(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)(?:\s+to\s+(.+)|\s+(.+))?$/i
  );
  if (relMatch) {
    const qty = Math.max(1, parseInt(relMatch[1], 10));
    const unit = relMatch[2].toLowerCase();
    const rawTitle = relMatch[3] || relMatch[4] || 'Reminder';

    let multiplierMs = 60_000;
    if (unit.startsWith('sec')) multiplierMs = 1000;
    else if (unit.startsWith('min')) multiplierMs = 60_000;
    else if (unit.startsWith('h')) multiplierMs = 3_600_000;
    else if (unit.startsWith('d')) multiplierMs = 86_400_000;
    else if (unit.startsWith('w')) multiplierMs = 7 * 86_400_000;

    return {
      title: cleanReminderTitle(rawTitle),
      dueAt: new Date(nowMs + qty * multiplierMs).toISOString(),
      timezone,
      matchedPattern: 'relative_duration'
    };
  }

  const computeTargetUtcForLocalDay = (daysAhead: number, hour: number, minute: number): string => {
    const utcMs = resolveLocalDayOffsetToUtcMs(
      nowMs,
      daysAhead,
      hour,
      minute,
      timezone,
      utcOffsetMinutes
    );
    return new Date(utcMs).toISOString();
  };

  // 2. Tomorrow: "remind me tomorrow [at 9[:30] [am/pm]] (to ...)"
  const tomorrowMatch = trimmed.match(
    /remind\s+me\s+tomorrow(?:\s+at\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?))?(?:\s+to\s+(.+)|\s+(.+))?$/i
  );
  if (tomorrowMatch) {
    const clock = tomorrowMatch[1] ? parseClockTime(tomorrowMatch[1]) : { hour: 9, minute: 0 };
    const { hour, minute } = clock || { hour: 9, minute: 0 };
    const rawTitle = tomorrowMatch[2] || tomorrowMatch[3] || 'Tomorrow reminder';
    return {
      title: cleanReminderTitle(rawTitle),
      dueAt: computeTargetUtcForLocalDay(1, hour, minute),
      timezone,
      matchedPattern: 'tomorrow_clock',
      inferredDefaultTime: !tomorrowMatch[1]
    };
  }

  // 3. Next week: "remind me next week [at 9[:30] [am/pm]] (to ...)"
  const nextWeekMatch = trimmed.match(
    /remind\s+me\s+next\s+week(?:\s+at\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?))?(?:\s+to\s+(.+)|\s+(.+))?$/i
  );
  if (nextWeekMatch) {
    const clock = nextWeekMatch[1] ? parseClockTime(nextWeekMatch[1]) : { hour: 9, minute: 0 };
    const { hour, minute } = clock || { hour: 9, minute: 0 };
    const rawTitle = nextWeekMatch[2] || nextWeekMatch[3] || 'Next week reminder';
    return {
      title: cleanReminderTitle(rawTitle),
      dueAt: computeTargetUtcForLocalDay(7, hour, minute),
      timezone,
      matchedPattern: 'next_week',
      inferredDefaultTime: !nextWeekMatch[1]
    };
  }

  // 4. Today / explicit clock: "remind me [today] at 4:30 pm (to ...)"
  const atTimeMatch = trimmed.match(
    /remind\s+me(?:\s+today)?\s+at\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s+to\s+(.+)|\s+(.+))?$/i
  );
  if (atTimeMatch) {
    const clock = parseClockTime(atTimeMatch[1]);
    if (clock) {
      let targetIso = computeTargetUtcForLocalDay(0, clock.hour, clock.minute);
      if (Date.parse(targetIso) <= nowMs) {
        targetIso = computeTargetUtcForLocalDay(1, clock.hour, clock.minute);
      }
      const rawTitle = atTimeMatch[2] || atTimeMatch[3] || 'Scheduled reminder';
      return {
        title: cleanReminderTitle(rawTitle),
        dueAt: targetIso,
        timezone,
        matchedPattern: 'clock_time'
      };
    }
  }

  // 5. Time-of-day phrases: "tonight", "this evening", "this afternoon", "this morning", "later [today]", "today"
  const todMatch = trimmed.match(
    /(?:remind\s+me|(?:set|create|add|schedule)\s+(?:a\s+|an\s+)?reminder(?:\s+for)?)\s+(tonight|this\s+evening|this\s+afternoon|this\s+morning|later(?:\s+today)?|today)(?:\s+at\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?))?(?:\s+to\s+(.+)|\s+(.+))?$/i
  );
  if (todMatch) {
    const phrase = todMatch[1].toLowerCase().replace(/\s+/g, ' ').trim();
    const explicitClock = todMatch[2] ? parseClockTime(todMatch[2]) : null;
    const rawTitle = todMatch[3] || todMatch[4] || 'Scheduled reminder';
    let targetIso: string;

    if (explicitClock) {
      targetIso = computeTargetUtcForLocalDay(0, explicitClock.hour, explicitClock.minute);
      if (Date.parse(targetIso) <= nowMs) {
        targetIso = computeTargetUtcForLocalDay(1, explicitClock.hour, explicitClock.minute);
      }
    } else if (phrase === 'tonight' || phrase === 'this evening') {
      targetIso = computeTargetUtcForLocalDay(0, 19, 0);
      if (Date.parse(targetIso) <= nowMs) targetIso = computeTargetUtcForLocalDay(1, 19, 0);
    } else if (phrase === 'this afternoon') {
      targetIso = computeTargetUtcForLocalDay(0, 14, 0);
      if (Date.parse(targetIso) <= nowMs) targetIso = computeTargetUtcForLocalDay(1, 14, 0);
    } else if (phrase === 'this morning') {
      targetIso = computeTargetUtcForLocalDay(0, 9, 0);
      if (Date.parse(targetIso) <= nowMs) targetIso = computeTargetUtcForLocalDay(1, 9, 0);
    } else {
      targetIso = new Date(nowMs + 2 * 3_600_000).toISOString();
    }

    return {
      title: cleanReminderTitle(rawTitle),
      dueAt: targetIso,
      timezone,
      matchedPattern: 'time_of_day',
      inferredDefaultTime: !explicitClock
    };
  }

  // 6. Explicit calendar date phrases: "remind me on Dec 5 at 2pm to ..." or "on 12/5 at 3pm ..."
  const explicitDate = parseExplicitCalendarDate(trimmed, nowMs, timezone, utcOffsetMinutes);
  if (explicitDate) {
    const timeAfterDate = trimmed.match(/\bat\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b/i);
    const clock = timeAfterDate ? parseClockTime(timeAfterDate[1]) : { hour: 9, minute: 0 };
    const { hour, minute } = clock || { hour: 9, minute: 0 };
    const dueMs = resolveLocalCalendarToUtcMs(
      {
        year: explicitDate.year,
        month: explicitDate.month,
        day: explicitDate.day,
        hour,
        minute,
        second: 0
      },
      timezone,
      utcOffsetMinutes
    );
    const cleanedBody = cleanReminderTitle(
      trimmed
        .replace(/^(?:remind\s+me|(?:set|create|add|schedule|make)\s+(?:a\s+|an\s+)?reminder)\s*/i, '')
        .replace(explicitDate.phrase, '')
        .replace(/\bon\s+/i, '')
        .replace(/\bat\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/i, '')
        .trim()
    );
    return {
      title: cleanedBody || 'Scheduled reminder',
      dueAt: new Date(dueMs).toISOString(),
      timezone,
      matchedPattern: 'explicit_calendar_date',
      inferredDefaultTime: !timeAfterDate
    };
  }

  // 7. Weekday phrases: "remind me [on|this|next] Friday [at 2pm] to ..."
  const weekdayMatch = trimmed.match(
    /(?:remind\s+me|(?:set|create|add|schedule)\s+(?:a\s+|an\s+)?reminder)\s+(?:(?:on|this|next)\s+)?(sunday|sun|monday|mon|tuesday|tues?|wednesday|wed|thursday|thurs?|friday|fri|saturday|sat)\b(?:\s+at\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?))?(?:\s+to\s+(.+)|\s+(.+))?$/i
  );
  if (weekdayMatch) {
    const targetDow = WEEKDAY_MAP[weekdayMatch[1].toLowerCase()];
    if (typeof targetDow === 'number') {
      const localParts = getLocalDateParts(nowMs, timezone, utcOffsetMinutes);
      const currentDow = localParts.weekdayIndex;
      let daysAhead = (targetDow - currentDow + 7) % 7;
      const clock = weekdayMatch[2] ? parseClockTime(weekdayMatch[2]) : { hour: 9, minute: 0 };
      const { hour, minute } = clock || { hour: 9, minute: 0 };
      if (daysAhead === 0 && Date.parse(computeTargetUtcForLocalDay(0, hour, minute)) <= nowMs) {
        daysAhead = 7;
      }
      const rawTitle = weekdayMatch[3] || weekdayMatch[4] || 'Weekday reminder';
      return {
        title: cleanReminderTitle(rawTitle),
        dueAt: computeTargetUtcForLocalDay(daysAhead, hour, minute),
        timezone,
        matchedPattern: 'weekday_clock',
        inferredDefaultTime: !weekdayMatch[2]
      };
    }
  }

  // 8. Open-ended natural reminder without explicit clock time:
  // e.g. "Larua remind me to make a vet appointment for my kittens. They need booster shots"
  // or "Set a reminder to pay water bill"
  const openEndedMatch = trimmed.match(
    /(?:remind\s+me|(?:set|create|add|schedule|make)\s+(?:a\s+|an\s+)?reminder)\s*(?:to|about|for|that)?\s+([\s\S]+)$/i
  );
  if (openEndedMatch && openEndedMatch[1]) {
    const body = cleanReminderTitle(openEndedMatch[1]);
    if (body && body.length >= 2 && body.toLowerCase() !== 'scheduled reminder') {
      const localHour = getLocalDateParts(nowMs, timezone, utcOffsetMinutes).hour;
      let defaultDueIso: string;
      if (localHour < 9) {
        defaultDueIso = computeTargetUtcForLocalDay(0, 9, 0);
      } else if (localHour < 17) {
        defaultDueIso = new Date(nowMs + 2 * 3_600_000).toISOString();
      } else {
        defaultDueIso = computeTargetUtcForLocalDay(1, 9, 0);
      }

      return {
        title: body,
        dueAt: defaultDueIso,
        timezone,
        matchedPattern: 'open_ended_default',
        inferredDefaultTime: true
      };
    }
  }

  return null;
}

export interface CreateReminderInput {
  title: string;
  dueAt: string;
  timezone?: string;
  sourceText?: string;
  customBaseDir?: string;
}

export function createReminder(input: CreateReminderInput): {
  reminder: ReminderItem;
  receipt: ActionReceipt;
} {
  const parsedDue = Date.parse(input.dueAt);
  if (Number.isNaN(parsedDue)) {
    throw new Error('Invalid dueAt timestamp for reminder');
  }

  const all = loadAllReminders(input.customBaseDir);
  const receipt = recordActionReceipt({
    actionType: 'reminder_create',
    actor: 'larua-reminders',
    capabilityUsed: 'reminders_engine.createReminder',
    riskLevel: 'low',
    reversible: true,
    rawInput: { title: input.title, dueAt: input.dueAt, timezone: input.timezone || 'UTC' },
    summary: `Created durable reminder "${input.title}" due at ${new Date(parsedDue).toISOString()}`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/reminders.json',
    provenance: input.sourceText ? 'Natural-language user request' : 'Direct reminder creation'
  });

  const reminder: ReminderItem = {
    id: `rem_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    title: cleanReminderTitle(input.title),
    dueAt: new Date(parsedDue).toISOString(),
    timezone: input.timezone || 'UTC',
    status: 'pending',
    sourceText: input.sourceText,
    createdAt: new Date().toISOString(),
    receiptId: receipt.id
  };

  const updated = [reminder, ...all].slice(0, 200);
  saveAllReminders(updated, input.customBaseDir);

  emitRuntimeEvent(
    {
      type: 'scheduled_event',
      subtype: 'reminder_created',
      source: 'reminders_engine',
      provenance: input.sourceText ? 'Natural-language user request' : 'Direct reminder creation',
      executionStatus: 'pending',
      authorization: { scope: 'OPERATE', authorizedByUser: true },
      summary: `Scheduled reminder "${reminder.title}" for ${reminder.dueAt} (${reminder.timezone})`,
      receiptId: receipt.id,
      payload: { reminderId: reminder.id, dueAt: reminder.dueAt }
    },
    input.customBaseDir
  );

  return { reminder, receipt };
}

export function listReminders(customBaseDir?: string): ReminderItem[] {
  return loadAllReminders(customBaseDir).sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
}

export function updateReminderStatus(
  id: string,
  status: ReminderItem['status'],
  customBaseDir?: string
): ReminderItem | null {
  const all = loadAllReminders(customBaseDir);
  const idx = all.findIndex((r) => r.id === id);
  if (idx === -1) return null;

  const now = new Date().toISOString();
  all[idx] = {
    ...all[idx],
    status,
    updatedAt: now,
    completedAt: status === 'completed' ? now : all[idx].completedAt
  };
  saveAllReminders(all, customBaseDir);

  recordActionReceipt({
    actionType: 'reminder_update',
    actor: 'larua-reminders',
    capabilityUsed: 'reminders_engine.updateReminderStatus',
    riskLevel: 'low',
    reversible: true,
    rawInput: { id, status },
    summary: `Updated reminder "${all[idx].title}" status to ${status}`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/reminders.json',
    provenance: 'User reminder management'
  });

  return all[idx];
}

export function updateReminder(
  id: string,
  patch: {
    title?: string;
    dueAt?: string;
    timezone?: string;
    status?: ReminderItem['status'];
  },
  customBaseDir?: string
): ReminderItem | null {
  const all = loadAllReminders(customBaseDir);
  const idx = all.findIndex((r) => r.id === id);
  if (idx === -1) return null;

  const current = all[idx];
  const nextTitle =
    typeof patch.title === 'string' && patch.title.trim()
      ? cleanReminderTitle(patch.title)
      : current.title;

  let nextDueAt = current.dueAt;
  if (typeof patch.dueAt === 'string' && patch.dueAt.trim()) {
    const parsedDue = Date.parse(patch.dueAt);
    if (Number.isNaN(parsedDue)) {
      throw new Error('Invalid dueAt timestamp for reminder update');
    }
    nextDueAt = new Date(parsedDue).toISOString();
  }

  const now = new Date().toISOString();
  const nextStatus =
    patch.status && ['pending', 'triggered', 'completed', 'dismissed'].includes(patch.status)
      ? patch.status
      : typeof patch.dueAt === 'string' && Date.parse(nextDueAt) > Date.now()
      ? 'pending'
      : current.status;

  all[idx] = {
    ...current,
    title: nextTitle,
    dueAt: nextDueAt,
    timezone: typeof patch.timezone === 'string' && patch.timezone.trim() ? patch.timezone.trim() : current.timezone,
    status: nextStatus,
    updatedAt: now,
    completedAt: nextStatus === 'completed' ? current.completedAt || now : current.completedAt
  };
  saveAllReminders(all, customBaseDir);

  recordActionReceipt({
    actionType: 'reminder_update',
    actor: 'larua-reminders',
    capabilityUsed: 'reminders_engine.updateReminder',
    riskLevel: 'low',
    reversible: true,
    rawInput: { id, ...patch },
    summary: `Modified reminder "${all[idx].title}" (due ${all[idx].dueAt}, status=${all[idx].status})`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/reminders.json',
    provenance: 'Reminder edit or reschedule'
  });

  return all[idx];
}

export function snoozeReminder(id: string, snoozeMinutes = 15, customBaseDir?: string): ReminderItem | null {
  const all = loadAllReminders(customBaseDir);
  const idx = all.findIndex((r) => r.id === id);
  if (idx === -1) return null;

  const clampedMin = Math.max(1, Math.min(Number(snoozeMinutes) || 15, 7 * 24 * 60));
  const newDueIso = new Date(Date.now() + clampedMin * 60_000).toISOString();
  const now = new Date().toISOString();

  all[idx] = {
    ...all[idx],
    dueAt: newDueIso,
    status: 'pending',
    snoozedUntil: newDueIso,
    snoozeCount: (all[idx].snoozeCount || 0) + 1,
    updatedAt: now
  };
  saveAllReminders(all, customBaseDir);

  recordActionReceipt({
    actionType: 'reminder_update',
    actor: 'larua-reminders',
    capabilityUsed: 'reminders_engine.snoozeReminder',
    riskLevel: 'low',
    reversible: true,
    rawInput: { id, snoozeMinutes: clampedMin, newDueIso },
    summary: `Snoozed reminder "${all[idx].title}" for ${clampedMin} minute(s) until ${newDueIso}`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/reminders.json',
    provenance: 'Reminder snooze/reschedule'
  });

  return all[idx];
}

export function getOverdueReminders(
  nowMs = Date.now(),
  triggeredGraceMs = 5 * 60 * 1000,
  customBaseDir?: string
): Array<ReminderItem & { overdueMinutes: number }> {
  const all = loadAllReminders(customBaseDir);
  const overdue: Array<ReminderItem & { overdueMinutes: number }> = [];

  for (const r of all) {
    if (r.status === 'completed' || r.status === 'dismissed') continue;
    const dueMs = Date.parse(r.dueAt);
    if (Number.isNaN(dueMs)) continue;
    if (r.status === 'pending' && dueMs < nowMs) {
      overdue.push({
        ...r,
        overdueMinutes: Math.max(1, Math.round((nowMs - dueMs) / 60_000))
      });
    } else if (r.status === 'triggered' && nowMs - dueMs >= triggeredGraceMs) {
      overdue.push({
        ...r,
        overdueMinutes: Math.max(1, Math.round((nowMs - dueMs) / 60_000))
      });
    }
  }

  return overdue.sort((a, b) => b.overdueMinutes - a.overdueMinutes);
}

export function deleteReminder(id: string, customBaseDir?: string): boolean {
  const all = loadAllReminders(customBaseDir);
  const target = all.find((r) => r.id === id);
  if (!target) return false;
  const filtered = all.filter((r) => r.id !== id);
  saveAllReminders(filtered, customBaseDir);

  recordActionReceipt({
    actionType: 'reminder_delete',
    actor: 'larua-reminders',
    capabilityUsed: 'reminders_engine.deleteReminder',
    riskLevel: 'low',
    reversible: false,
    rawInput: { id },
    summary: `Deleted reminder "${target.title}"`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/reminders.json',
    provenance: 'User reminder deletion'
  });
  return true;
}

/**
 * Monitor tick that inspects pending reminders and advances each due reminder
 * at most once ('pending' -> 'triggered') while recording an action receipt.
 */
export function runReminderMonitorTick(
  nowMs = Date.now(),
  customBaseDir?: string
): {
  checkedCount: number;
  newlyTriggered: ReminderItem[];
  receipts: ActionReceipt[];
} {
  const all = loadAllReminders(customBaseDir);
  let changed = false;
  const newlyTriggered: ReminderItem[] = [];
  const receipts: ActionReceipt[] = [];

  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    if (r.status === 'pending' && Date.parse(r.dueAt) <= nowMs) {
      const triggeredAt = new Date(nowMs).toISOString();
      const receipt = recordActionReceipt({
        actionType: 'reminder_trigger',
        actor: 'reminder-monitor',
        capabilityUsed: 'reminders_engine.runReminderMonitorTick',
        riskLevel: 'low',
        reversible: true,
        rawInput: { id: r.id, dueAt: r.dueAt, triggeredAt },
        summary: `Triggered due reminder "${r.title}" (scheduled for ${r.dueAt})`,
        outcome: 'executed',
        changedTarget: '.sovereign_state/reminders.json',
        provenance: 'Monitor tick evaluation'
      });
      all[i] = {
        ...r,
        status: 'triggered',
        triggeredAt,
        receiptId: receipt.id
      };
      newlyTriggered.push(all[i]);
      receipts.push(receipt);
      changed = true;

      emitRuntimeEvent(
        {
          type: 'scheduled_event',
          subtype: 'reminder_triggered',
          source: 'reminders_engine',
          provenance: 'Follow-through reminder clock',
          executionStatus: 'completed',
          summary: `Triggered due reminder "${r.title}" (due ${r.dueAt})`,
          receiptId: receipt.id,
          payload: { reminderId: r.id, triggeredAt }
        },
        customBaseDir
      );
    }
  }

  if (changed) {
    saveAllReminders(all, customBaseDir);
  }

  if (newlyTriggered.length > 0 && reminderTriggeredListeners.size > 0) {
    for (const listener of reminderTriggeredListeners) {
      try {
        void Promise.resolve(listener(newlyTriggered, customBaseDir)).catch(() => {});
      } catch {
        // never break reminder monitor tick on push dispatch errors
      }
    }
  }

  return {
    checkedCount: all.length,
    newlyTriggered,
    receipts
  };
}

export type QuickReminderAction =
  | { kind: 'complete' }
  | { kind: 'dismiss' }
  | { kind: 'snooze'; minutes: number; label: string };

/**
 * Parses short conversational replies to a reminder alert such as:
 * "done", "finished", "dismiss", "snooze", "snooze 2 hours", "snooze 30m", "push to tomorrow", "later".
 */
export function parseQuickReminderAction(rawText: string): QuickReminderAction | null {
  const cleaned = String(rawText || '')
    .trim()
    .toLowerCase()
    .replace(/[.!?,]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length > 48) return null;

  if (/^(done|complete|completed|finished|got it done|all done|mark done|checked off)$/.test(cleaned)) {
    return { kind: 'complete' };
  }

  if (/^(dismiss|cancel|skip|ignore|forget it)$/.test(cleaned)) {
    return { kind: 'dismiss' };
  }

  if (/^(push to tomorrow|tomorrow|snooze until tomorrow|move to tomorrow)$/.test(cleaned)) {
    return { kind: 'snooze', minutes: 24 * 60, label: 'tomorrow' };
  }

  if (/^(snooze|later|remind me later|not now)$/.test(cleaned)) {
    return { kind: 'snooze', minutes: 30, label: '30m' };
  }

  const snoozeMatch = cleaned.match(
    /^(?:snooze|remind me in|push|delay|later in)\s+(?:for\s+|in\s+)?(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/
  );
  if (snoozeMatch) {
    const qty = Math.max(1, parseInt(snoozeMatch[1], 10));
    const unit = snoozeMatch[2];
    const mult = unit.startsWith('d') ? 1440 : unit.startsWith('h') ? 60 : 1;
    const minutes = Math.max(1, Math.min(qty * mult, 7 * 24 * 60));
    const label = unit.startsWith('d') ? `${qty}d` : unit.startsWith('h') ? `${qty}h` : `${qty}m`;
    return { kind: 'snooze', minutes, label };
  }

  return null;
}

export function applyQuickReminderReplyAction(
  rawText: string,
  options?: { reminderId?: string; customBaseDir?: string }
): {
  matched: boolean;
  handled: boolean;
  action: QuickReminderAction | null;
  reminder: ReminderItem | null;
  message: string;
} {
  const action = parseQuickReminderAction(rawText);
  if (!action) {
    return { matched: false, handled: false, action: null, reminder: null, message: '' };
  }

  const all = loadAllReminders(options?.customBaseDir);
  let target: ReminderItem | undefined;
  if (options?.reminderId) {
    target = all.find((r) => r.id === options.reminderId);
  } else {
    target = all
      .filter((r) => r.status === 'triggered')
      .sort((a, b) => Date.parse(b.triggeredAt || b.dueAt) - Date.parse(a.triggeredAt || a.dueAt))[0];
    if (!target) {
      target = all
        .filter((r) => r.status === 'pending')
        .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0];
    }
  }

  if (!target) {
    return {
      matched: true,
      handled: false,
      action,
      reminder: null,
      message: 'No active reminder found to update.'
    };
  }

  if (action.kind === 'complete') {
    const updated = updateReminderStatus(target.id, 'completed', options?.customBaseDir);
    return {
      matched: true,
      handled: Boolean(updated),
      action,
      reminder: updated,
      message: updated ? `Marked "${updated.title}" as done.` : 'Could not update reminder.'
    };
  }

  if (action.kind === 'dismiss') {
    const updated = updateReminderStatus(target.id, 'dismissed', options?.customBaseDir);
    return {
      matched: true,
      handled: Boolean(updated),
      action,
      reminder: updated,
      message: updated ? `Dismissed "${updated.title}".` : 'Could not dismiss reminder.'
    };
  }

  const updated = snoozeReminder(target.id, action.minutes, options?.customBaseDir);
  return {
    matched: true,
    handled: Boolean(updated),
    action,
    reminder: updated,
    message: updated
      ? `Snoozed "${updated.title}" for ${action.label}.`
      : 'Could not snooze reminder.'
  };
}

