import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ActionReceipt, ReminderItem } from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';

const STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const REMINDERS_FILE = path.join(STATE_DIR, 'reminders.json');

function ensureStateDir(): void {
  if (!fs.existsSync(STATE_DIR)) {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  }
}

function safeWriteJsonSync(filePath: string, data: unknown): void {
  ensureStateDir();
  const tempPath = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function loadAllReminders(): ReminderItem[] {
  ensureStateDir();
  if (!fs.existsSync(REMINDERS_FILE)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(REMINDERS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveAllReminders(items: ReminderItem[]): void {
  safeWriteJsonSync(REMINDERS_FILE, items);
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
    .replace(/^to\s+/i, '')
    .replace(/[.!?]+$/, '')
    .trim();
  return cleaned || 'Scheduled reminder';
}

export interface ParsedReminderRequest {
  title: string;
  dueAt: string;
  timezone: string;
  matchedPattern: string;
}

/**
 * Parses bounded natural-language reminder requests such as:
 * - "Remind me in 20 minutes to check the oven."
 * - "Remind me tomorrow at 9 to call the doctor."
 * - "Remind me next week to review the document."
 * - "Remind me at 4:30 pm to deploy staging."
 */
export function parseNaturalLanguageReminder(
  text: string,
  timezone = 'UTC',
  nowMs = Date.now(),
  utcOffsetMinutes?: number
): ParsedReminderRequest | null {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!/\bremind\s+me\b/i.test(trimmed)) return null;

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

  // Helper using utcOffsetMinutes (JS getTimezoneOffset convention: UTC - local, e.g., PST = 480)
  const effectiveOffsetMs =
    typeof utcOffsetMinutes === 'number' && Number.isFinite(utcOffsetMinutes)
      ? utcOffsetMinutes * 60_000
      : 0;

  const computeTargetUtcForLocalDay = (daysAhead: number, hour: number, minute: number): string => {
    const shifted = new Date(nowMs - effectiveOffsetMs);
    shifted.setUTCDate(shifted.getUTCDate() + daysAhead);
    shifted.setUTCHours(hour, minute, 0, 0);
    return new Date(shifted.getTime() + effectiveOffsetMs).toISOString();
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
      matchedPattern: 'tomorrow_clock'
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
      matchedPattern: 'next_week'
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

  return null;
}

export interface CreateReminderInput {
  title: string;
  dueAt: string;
  timezone?: string;
  sourceText?: string;
}

export function createReminder(input: CreateReminderInput): {
  reminder: ReminderItem;
  receipt: ActionReceipt;
} {
  const parsedDue = Date.parse(input.dueAt);
  if (Number.isNaN(parsedDue)) {
    throw new Error('Invalid dueAt timestamp for reminder');
  }

  const all = loadAllReminders();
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
  saveAllReminders(updated);
  return { reminder, receipt };
}

export function listReminders(): ReminderItem[] {
  return loadAllReminders().sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
}

export function updateReminderStatus(
  id: string,
  status: ReminderItem['status']
): ReminderItem | null {
  const all = loadAllReminders();
  const idx = all.findIndex((r) => r.id === id);
  if (idx === -1) return null;

  const now = new Date().toISOString();
  all[idx] = {
    ...all[idx],
    status,
    updatedAt: now,
    completedAt: status === 'completed' ? now : all[idx].completedAt
  };
  saveAllReminders(all);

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
  }
): ReminderItem | null {
  const all = loadAllReminders();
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
  saveAllReminders(all);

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

export function snoozeReminder(id: string, snoozeMinutes = 15): ReminderItem | null {
  const all = loadAllReminders();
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
  saveAllReminders(all);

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
  triggeredGraceMs = 5 * 60 * 1000
): Array<ReminderItem & { overdueMinutes: number }> {
  const all = loadAllReminders();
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

export function deleteReminder(id: string): boolean {
  const all = loadAllReminders();
  const target = all.find((r) => r.id === id);
  if (!target) return false;
  const filtered = all.filter((r) => r.id !== id);
  saveAllReminders(filtered);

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
export function runReminderMonitorTick(nowMs = Date.now()): {
  checkedCount: number;
  newlyTriggered: ReminderItem[];
  receipts: ActionReceipt[];
} {
  const all = loadAllReminders();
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
    }
  }

  if (changed) {
    saveAllReminders(all);
  }

  return {
    checkedCount: all.length,
    newlyTriggered,
    receipts
  };
}
