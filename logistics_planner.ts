import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  ActionReceipt,
  LogisticsCategory,
  LogisticsChecklistItem,
  LogisticsConflict,
  LogisticsParticipant,
  LogisticsPhase,
  LogisticsPlan,
  LogisticsPlanStatus,
  LogisticsReadinessBrief,
  ReminderItem
} from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { createReminder, listReminders } from './reminders_engine.js';
import {
  draftOrSendEmail,
  findContacts,
  getCommunicationHistory,
  listStagedProposals,
  normalizeEmailAddress,
  normalizePhoneNumber,
  sendSmsMessage,
  stageProactiveOutboundProposal
} from './communications_engine.js';
import { searchMemories } from './larua_memory_engine.js';
import { evaluateAssistantActionJudgment } from './assistant_judgment.js';
import { sanitizeCredentialText } from './llm_connection_manager.js';
import {
  formatCompactAge,
  formatInTimezone,
  getEffectiveUserTemporalProfile
} from './temporal_context.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const PLANS_FILE_NAME = 'logistics_plans.json';
const MAX_PLANS = 120;

interface LogisticsStoreData {
  plans: LogisticsPlan[];
  lastScanAt?: string;
  updatedAt: string;
}

function getPlansFilePath(customBaseDir?: string): string {
  const dir = customBaseDir || DEFAULT_STATE_DIR;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, PLANS_FILE_NAME);
}

function safeWriteJsonSync(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
}

function loadStore(customBaseDir?: string): LogisticsStoreData {
  const filePath = getPlansFilePath(customBaseDir);
  if (!fs.existsSync(filePath)) {
    return { plans: [], updatedAt: new Date().toISOString() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      plans: Array.isArray(parsed?.plans) ? parsed.plans : [],
      lastScanAt: typeof parsed?.lastScanAt === 'string' ? parsed.lastScanAt : undefined,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  } catch {
    return { plans: [], updatedAt: new Date().toISOString() };
  }
}

function saveStore(store: LogisticsStoreData, customBaseDir?: string): void {
  const payload: LogisticsStoreData = {
    plans: store.plans.slice(0, MAX_PLANS),
    lastScanAt: store.lastScanAt,
    updatedAt: new Date().toISOString()
  };
  safeWriteJsonSync(getPlansFilePath(customBaseDir), payload);
}

export function loadLogisticsPlans(customBaseDir?: string): LogisticsPlan[] {
  return loadStore(customBaseDir).plans;
}

export function getLogisticsPlanById(id: string, customBaseDir?: string): LogisticsPlan | null {
  return loadStore(customBaseDir).plans.find((p) => p.id === id) || null;
}

export function classifyLogisticsCategory(text: string): LogisticsCategory {
  const lower = (text || '').toLowerCase();
  if (/\b(flight|hotel|airport|travel|trip|itinerary|packing|train|drive|route|visa|passport)\b/.test(lower)) {
    return 'travel_or_itinerary';
  }
  if (/\b(meeting|sync|interview|demo|presentation|briefing|agenda|call|standup|review)\b/.test(lower)) {
    return 'meeting_prep';
  }
  if (/\b(event|party|dinner|wedding|conference|workshop|venue|guests|catering|offsite)\b/.test(lower)) {
    return 'event_coordination';
  }
  if (/\b(launch|deploy|release|migration|shipment|delivery|rollout|sprint|milestone)\b/.test(lower)) {
    return 'project_delivery';
  }
  if (/\b(appointment|doctor|groceries|pickup|drop[- ]?off|errand|repair|bank)\b/.test(lower)) {
    return 'personal_errand';
  }
  return 'general_logistics';
}

export function resolveLogisticsParticipants(
  rawParticipants: string[] | undefined,
  customBaseDir?: string
): LogisticsParticipant[] {
  if (!Array.isArray(rawParticipants) || rawParticipants.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const resolved: LogisticsParticipant[] = [];

  for (const rawEntry of rawParticipants) {
    const clean = String(rawEntry || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const directEmail = normalizeEmailAddress(clean);
    const directPhone = normalizePhoneNumber(clean);
    const matches = findContacts(clean, customBaseDir);
    const matchedContact = matches[0];

    const email = directEmail || matchedContact?.emails?.[0];
    const phone = directPhone || matchedContact?.phones?.[0];
    const channelStatus: LogisticsParticipant['channelStatus'] =
      email && phone
        ? 'email_and_sms'
        : email
        ? 'email_only'
        : phone
        ? 'sms_only'
        : 'missing_contact';

    resolved.push({
      id: `part_${crypto.randomBytes(3).toString('hex')}`,
      name: matchedContact?.name || clean,
      contactId: matchedContact?.id,
      email,
      phone,
      channelStatus
    });
  }

  return resolved;
}

function buildDefaultChecklistForCategory(
  category: LogisticsCategory,
  title: string,
  targetAt?: string,
  participants: LogisticsParticipant[] = []
): LogisticsChecklistItem[] {
  const targetMs = targetAt && !Number.isNaN(Date.parse(targetAt)) ? Date.parse(targetAt) : undefined;
  const makeItem = (
    idx: number,
    itemTitle: string,
    phase: LogisticsPhase,
    leadMinutesBeforeTarget: number,
    owner: LogisticsChecklistItem['owner'] = 'larua',
    dependsOnIds?: string[]
  ): LogisticsChecklistItem => ({
    id: `li_${idx}_${crypto.randomBytes(3).toString('hex')}`,
    title: itemTitle,
    phase,
    status: 'pending',
    leadMinutesBeforeTarget,
    scheduledAt: targetMs ? new Date(targetMs - leadMinutesBeforeTarget * 60_000).toISOString() : undefined,
    dependsOnIds,
    owner
  });

  const hasParticipants = participants.length > 0;
  const participantSummary = participants.map((p) => p.name).slice(0, 3).join(', ');

  if (category === 'travel_or_itinerary') {
    const i1 = makeItem(1, `Confirm reservations, bookings & route timing for ${title}`, 'preparation', 24 * 60, 'user');
    const i2 = makeItem(2, 'Prepare packing checklist, IDs, chargers & offline documents', 'preparation', 12 * 60, 'user', [i1.id]);
    const i3 = makeItem(
      3,
      hasParticipants ? `Confirm itinerary & arrival timing with ${participantSummary}` : 'Verify buffer windows and departure transit',
      'coordination',
      4 * 60,
      'larua',
      [i1.id]
    );
    const i4 = makeItem(4, `Execute departure & transit for ${title}`, 'execution', 60, 'user', [i2.id, i3.id]);
    const i5 = makeItem(5, 'Post-trip reconciliation, receipts & follow-up notes', 'followup', -120, 'larua', [i4.id]);
    return [i1, i2, i3, i4, i5];
  }

  if (category === 'meeting_prep') {
    const i1 = makeItem(1, `Draft concise agenda & gather reference context for ${title}`, 'preparation', 180, 'larua');
    const i2 = makeItem(
      2,
      hasParticipants
        ? `Confirm time, link/location & agenda with ${participantSummary}`
        : 'Confirm room/meeting link and review prep notes',
      'coordination',
      90,
      'larua',
      [i1.id]
    );
    const i3 = makeItem(3, `Pre-meeting readiness check (15m buffer) for ${title}`, 'execution', 15, 'user', [i2.id]);
    const i4 = makeItem(4, 'Capture action items & schedule follow-ups', 'followup', -30, 'larua', [i3.id]);
    return [i1, i2, i3, i4];
  }

  if (category === 'event_coordination') {
    const i1 = makeItem(1, `Lock time, venue/link, supplies & schedule buffer for ${title}`, 'preparation', 24 * 60, 'user');
    const i2 = makeItem(
      2,
      hasParticipants
        ? `Send coordination briefing & confirmations to ${participantSummary}`
        : 'Verify key attendee/vendor confirmations',
      'coordination',
      6 * 60,
      'larua',
      [i1.id]
    );
    const i3 = makeItem(3, `Final setup & day-of readiness check for ${title}`, 'execution', 60, 'user', [i2.id]);
    const i4 = makeItem(4, 'Send thank-you / wrap-up summary & close open tasks', 'followup', -60, 'larua', [i3.id]);
    return [i1, i2, i3, i4];
  }

  if (category === 'project_delivery') {
    const i1 = makeItem(1, `Verify prerequisites, dependencies & rollback plan for ${title}`, 'preparation', 8 * 60, 'larua');
    const i2 = makeItem(
      2,
      hasParticipants
        ? `Align stakeholders (${participantSummary}) on cutover window`
        : 'Confirm execution window & stakeholder readiness',
      'coordination',
      180,
      'larua',
      [i1.id]
    );
    const i3 = makeItem(3, `Execute delivery & run post-change verification for ${title}`, 'execution', 30, 'larua', [i2.id]);
    const i4 = makeItem(4, 'Confirm stability & record completion receipt', 'followup', -45, 'larua', [i3.id]);
    return [i1, i2, i3, i4];
  }

  const i1 = makeItem(1, `Verify details, requirements & timing for ${title}`, 'preparation', 120, 'larua');
  const i2 = makeItem(
    2,
    hasParticipants ? `Coordinate confirmations with ${participantSummary}` : 'Check schedule buffer & conflicting commitments',
    'coordination',
    60,
    'larua',
    [i1.id]
  );
  const i3 = makeItem(3, `Complete primary execution: ${title}`, 'execution', 15, 'user', [i2.id]);
  const i4 = makeItem(4, 'Verify completion & log follow-up summary', 'followup', -30, 'larua', [i3.id]);
  return [i1, i2, i3, i4];
}

export function computeReadinessScore(plan: Pick<LogisticsPlan, 'items' | 'conflicts' | 'participants' | 'status' | 'targetAt'>): number {
  if (plan.status === 'completed') return 100;
  if (plan.status === 'cancelled') return 0;

  const totalItems = plan.items.length;
  const completedItems = plan.items.filter((i) => i.status === 'completed').length;
  const blockedItems = plan.items.filter((i) => i.status === 'blocked').length;

  let score = totalItems > 0 ? Math.round((completedItems / totalItems) * 65) + 25 : 40;

  const criticalConflicts = plan.conflicts.filter((c) => c.severity === 'critical').length;
  const attentionConflicts = plan.conflicts.filter((c) => c.severity === 'attention').length;
  score -= criticalConflicts * 22;
  score -= attentionConflicts * 10;
  score -= blockedItems * 12;

  const missingChannels = plan.participants.filter((p) => p.channelStatus === 'missing_contact').length;
  if (missingChannels > 0) {
    score -= Math.min(18, missingChannels * 8);
  }

  if (plan.targetAt && !Number.isNaN(Date.parse(plan.targetAt))) {
    const hoursUntil = (Date.parse(plan.targetAt) - Date.now()) / 3_600_000;
    if (hoursUntil <= 4 && completedItems === 0 && totalItems > 0) {
      score -= 15;
    }
  }

  return Math.max(0, Math.min(100, score));
}

export interface AnalyzeConflictsOptions {
  targetAt?: string;
  targetTitle?: string;
  excludePlanId?: string;
  horizonHours?: number;
  bufferMinutes?: number;
  nowMs?: number;
  customBaseDir?: string;
  remindersOverride?: ReminderItem[];
  plansOverride?: LogisticsPlan[];
}

export function analyzeScheduleAndConflicts(options: AnalyzeConflictsOptions = {}): {
  conflicts: LogisticsConflict[];
  upcomingWindowItems: LogisticsReadinessBrief['upcomingWindowItems'];
} {
  const nowMs = options.nowMs ?? Date.now();
  const horizonMs = (options.horizonHours ?? 72) * 3_600_000;
  const bufferMinutes = Math.max(10, Math.min(options.bufferMinutes ?? 60, 240));

  const plans = (options.plansOverride ?? loadLogisticsPlans(options.customBaseDir)).filter(
    (p) => p.status === 'active' || p.status === 'draft'
  );
  const reminders = (options.remindersOverride ?? listReminders(options.customBaseDir)).filter(
    (r) => r.status === 'pending' || r.status === 'triggered'
  );

  type TimelineEvent = {
    kind: 'reminder' | 'logistics_plan';
    id: string;
    title: string;
    at: string;
    atMs: number;
    readinessScore?: number;
    hasPrepCoverage: boolean;
  };

  const timeline: TimelineEvent[] = [];

  for (const r of reminders) {
    const ms = Date.parse(r.dueAt);
    if (Number.isNaN(ms)) continue;
    if (ms >= nowMs - 6 * 3_600_000 && ms <= nowMs + horizonMs) {
      const coveredByPlan = plans.some(
        (p) => p.linkedReminderIds.includes(r.id) || (p.targetAt && Math.abs(Date.parse(p.targetAt) - ms) <= 30 * 60_000)
      );
      timeline.push({
        kind: 'reminder',
        id: r.id,
        title: r.title,
        at: r.dueAt,
        atMs: ms,
        hasPrepCoverage: coveredByPlan
      });
    }
  }

  for (const p of plans) {
    if (p.id === options.excludePlanId) continue;
    if (!p.targetAt) continue;
    const ms = Date.parse(p.targetAt);
    if (Number.isNaN(ms)) continue;
    if (ms >= nowMs - 6 * 3_600_000 && ms <= nowMs + horizonMs) {
      const hasPrepItems = p.items.some((i) => i.phase === 'preparation' || i.phase === 'coordination');
      timeline.push({
        kind: 'logistics_plan',
        id: p.id,
        title: p.title,
        at: p.targetAt,
        atMs: ms,
        readinessScore: p.readinessScore,
        hasPrepCoverage: hasPrepItems
      });
    }
  }

  if (options.targetAt && !Number.isNaN(Date.parse(options.targetAt))) {
    timeline.push({
      kind: 'logistics_plan',
      id: options.excludePlanId || 'candidate_target',
      title: options.targetTitle || 'Proposed plan',
      at: new Date(Date.parse(options.targetAt)).toISOString(),
      atMs: Date.parse(options.targetAt),
      hasPrepCoverage: true
    });
  }

  timeline.sort((a, b) => a.atMs - b.atMs);

  const conflicts: LogisticsConflict[] = [];
  const seenPairs = new Set<string>();

  for (let i = 0; i < timeline.length; i++) {
    const a = timeline[i];
    for (let j = i + 1; j < timeline.length; j++) {
      const b = timeline[j];
      // Skip comparing a plan against its own linked reminders
      if (a.kind === 'logistics_plan' && b.kind === 'reminder') {
        const plan = plans.find((p) => p.id === a.id);
        if (plan?.linkedReminderIds.includes(b.id)) continue;
      }
      if (b.kind === 'logistics_plan' && a.kind === 'reminder') {
        const plan = plans.find((p) => p.id === b.id);
        if (plan?.linkedReminderIds.includes(a.id)) continue;
      }

      const gapMin = Math.round((b.atMs - a.atMs) / 60_000);
      if (gapMin >= bufferMinutes) break;

      const pairKey = [a.id, b.id].sort().join('::');
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const isOverlap = gapMin <= 15;
      conflicts.push({
        id: `conf_${crypto.createHash('sha1').update(pairKey).digest('hex').slice(0, 8)}`,
        severity: isOverlap ? 'critical' : 'attention',
        type: isOverlap ? 'overlap' : 'tight_turnaround',
        summary: isOverlap
          ? `Direct schedule overlap (${gapMin}m gap): "${a.title}" and "${b.title}"`
          : `Tight turnaround (${gapMin}m < ${bufferMinutes}m buffer): "${a.title}" -> "${b.title}"`,
        itemA: { kind: a.kind, id: a.id, title: a.title, at: a.at },
        itemB: { kind: b.kind, id: b.id, title: b.title, at: b.at },
        gapMinutes: gapMin
      });
    }
  }

  // Flag overdue reminders as dependency risks
  for (const r of reminders) {
    const dueMs = Date.parse(r.dueAt);
    if (!Number.isNaN(dueMs) && dueMs < nowMs - 5 * 60_000) {
      conflicts.push({
        id: `conf_ov_${r.id}`,
        severity: nowMs - dueMs > 60 * 60_000 ? 'critical' : 'attention',
        type: 'overdue_dependency',
        summary: `Overdue reminder may block schedule: "${r.title}" (due ${new Date(r.dueAt).toLocaleString()})`,
        itemA: { kind: 'reminder', id: r.id, title: r.title, at: r.dueAt }
      });
    }
  }

  // Flag upcoming non-prep events within 48h that have no logistics plan backing them
  for (const ev of timeline) {
    if (
      ev.kind === 'reminder' &&
      !ev.hasPrepCoverage &&
      ev.atMs > nowMs &&
      ev.atMs - nowMs <= 48 * 3_600_000 &&
      !/^prep\b|^logistics\b/i.test(ev.title)
    ) {
      conflicts.push({
        id: `conf_prep_${ev.id}`,
        severity: ev.atMs - nowMs <= 6 * 3_600_000 ? 'critical' : 'attention',
        type: 'missing_prep_buffer',
        summary: `Upcoming item within 48h has no logistics prep plan: "${ev.title}"`,
        itemA: { kind: 'reminder', id: ev.id, title: ev.title, at: ev.at }
      });
    }
  }

  const upcomingWindowItems: LogisticsReadinessBrief['upcomingWindowItems'] = timeline
    .filter((ev) => ev.atMs >= nowMs - 30 * 60_000)
    .map((ev) => ({
      kind: ev.kind,
      id: ev.id,
      title: ev.title,
      at: ev.at,
      hoursUntil: Math.round(((ev.atMs - nowMs) / 3_600_000) * 10) / 10,
      readinessScore: ev.readinessScore,
      hasPrepCoverage: ev.hasPrepCoverage
    }));

  return { conflicts, upcomingWindowItems };
}

function planSpecificConflicts(
  plan: Pick<LogisticsPlan, 'id' | 'title' | 'targetAt' | 'bufferMinutes' | 'participants' | 'linkedReminderIds'>,
  customBaseDir?: string,
  remindersOverride?: ReminderItem[]
): LogisticsConflict[] {
  const conflicts: LogisticsConflict[] = [];

  if (plan.targetAt && !Number.isNaN(Date.parse(plan.targetAt))) {
    const analysis = analyzeScheduleAndConflicts({
      targetAt: plan.targetAt,
      targetTitle: plan.title,
      excludePlanId: plan.id,
      bufferMinutes: plan.bufferMinutes,
      customBaseDir,
      remindersOverride
    });
    for (const c of analysis.conflicts) {
      if (
        c.itemA.id === plan.id ||
        c.itemB?.id === plan.id ||
        c.itemA.id === 'candidate_target' ||
        c.itemB?.id === 'candidate_target'
      ) {
        if (c.itemB && plan.linkedReminderIds.includes(c.itemB.id)) continue;
        if (plan.linkedReminderIds.includes(c.itemA.id)) continue;
        conflicts.push(c);
      }
    }
  }

  for (const p of plan.participants) {
    if (p.channelStatus === 'missing_contact') {
      conflicts.push({
        id: `conf_ch_${p.id}`,
        severity: 'attention',
        type: 'missing_channel',
        summary: `Participant "${p.name}" has no saved email or phone number for automated coordination.`,
        itemA: {
          kind: 'logistics_plan',
          id: plan.id,
          title: plan.title,
          at: plan.targetAt || new Date().toISOString()
        }
      });
    }
  }

  return conflicts;
}

export interface CreateLogisticsPlanInput {
  title: string;
  objective?: string;
  category?: LogisticsCategory;
  targetAt?: string;
  timezone?: string;
  location?: string;
  bufferMinutes?: number;
  participants?: string[];
  items?: Array<{
    title: string;
    phase?: LogisticsPhase;
    leadMinutesBeforeTarget?: number;
    owner?: 'larua' | 'user' | 'participant';
  }>;
  notes?: string;
  autoProvisionReminders?: boolean;
  autoCreateFollowup?: boolean;
  skipSideEffects?: boolean;
}

export async function createLogisticsPlan(
  input: CreateLogisticsPlanInput,
  customBaseDir?: string
): Promise<{
  plan: LogisticsPlan;
  createdReminders: ReminderItem[];
  receipt: ActionReceipt;
}> {
  const cleanTitle = sanitizeCredentialText(String(input.title || '')).trim();
  if (!cleanTitle) {
    throw new Error('Logistics plan title is required');
  }

  const cleanObjective = sanitizeCredentialText(String(input.objective || cleanTitle)).trim();
  const timezone = typeof input.timezone === 'string' && input.timezone.trim() ? input.timezone.trim() : 'UTC';
  const bufferMinutes = Math.max(10, Math.min(Number(input.bufferMinutes) || 60, 240));
  const category = input.category || classifyLogisticsCategory(`${cleanTitle} ${cleanObjective}`);

  let normalizedTargetAt: string | undefined;
  if (typeof input.targetAt === 'string' && input.targetAt.trim()) {
    const parsed = Date.parse(input.targetAt);
    if (Number.isNaN(parsed)) {
      throw new Error(`Invalid targetAt timestamp: "${input.targetAt}"`);
    }
    normalizedTargetAt = new Date(parsed).toISOString();
  }

  const participants = resolveLogisticsParticipants(input.participants, customBaseDir);
  const planId = `lp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const items: LogisticsChecklistItem[] =
    Array.isArray(input.items) && input.items.length > 0
      ? input.items.slice(0, 20).map((it, idx) => {
          const lead = typeof it.leadMinutesBeforeTarget === 'number' ? it.leadMinutesBeforeTarget : Math.max(15, (input.items!.length - idx) * 60);
          return {
            id: `li_${idx + 1}_${crypto.randomBytes(3).toString('hex')}`,
            title: sanitizeCredentialText(String(it.title || `Logistics step ${idx + 1}`)).trim(),
            phase: it.phase || (idx === 0 ? 'preparation' : idx === input.items!.length - 1 ? 'followup' : 'coordination'),
            status: 'pending',
            leadMinutesBeforeTarget: lead,
            scheduledAt: normalizedTargetAt
              ? new Date(Date.parse(normalizedTargetAt) - lead * 60_000).toISOString()
              : undefined,
            owner: it.owner || 'larua'
          };
        })
      : buildDefaultChecklistForCategory(category, cleanTitle, normalizedTargetAt, participants);

  const createdReminders: ReminderItem[] = [];
  const linkedReminderIds: string[] = [];
  const shouldProvisionReminders = input.autoProvisionReminders !== false && !input.skipSideEffects;

  if (shouldProvisionReminders && normalizedTargetAt) {
    const targetMs = Date.parse(normalizedTargetAt);
    const nowMs = Date.now();
    // 1. Target time reminder (if in future)
    if (targetMs > nowMs + 60_000) {
      const targetRem = createReminder({
        title: `${cleanTitle}${input.location ? ` @ ${input.location}` : ''}`,
        dueAt: normalizedTargetAt,
        timezone,
        sourceText: `Logistics target (${planId})`,
        customBaseDir
      });
      createdReminders.push(targetRem.reminder);
      linkedReminderIds.push(targetRem.reminder.id);
    }

    // 2. Proactive preparation lead reminder (e.g. earliest preparation step or bufferMinutes before)
    const prepLeadMs = Math.max(bufferMinutes, 60) * 60_000;
    const prepAtMs = targetMs - prepLeadMs;
    if (prepAtMs > nowMs + 60_000) {
      const prepRem = createReminder({
        title: `Prep [${cleanTitle}]: readiness & coordination check`,
        dueAt: new Date(prepAtMs).toISOString(),
        timezone,
        sourceText: `Logistics preparation (${planId})`,
        customBaseDir
      });
      createdReminders.push(prepRem.reminder);
      linkedReminderIds.push(prepRem.reminder.id);
    }
  }

  let linkedCommitmentId: string | undefined;
  if (input.autoCreateFollowup !== false && !input.skipSideEffects) {
    try {
      const { createCommitment } = await import('./assistant_followup_engine.js');
      const followRes = createCommitment(
        {
          title: `Logistics follow-through: ${cleanTitle}`,
          details: `Track preparation, coordination, and readiness for "${cleanTitle}" (${category})${normalizedTargetAt ? ` scheduled ${normalizedTargetAt}` : ''}.`,
          source: 'assistant_tool',
          checkStrategy: normalizedTargetAt ? 'reminder_sync' : 'general_checkin',
          linkedReminderId: linkedReminderIds[0],
          nextCheckAt: normalizedTargetAt
            ? new Date(Math.max(Date.now() + 60_000, Date.parse(normalizedTargetAt) - bufferMinutes * 60_000)).toISOString()
            : new Date(Date.now() + 30 * 60_000).toISOString()
        },
        customBaseDir
      );
      linkedCommitmentId = followRes.commitment.id;
    } catch {
      // keep plan creation resilient
    }
  }

  const nowIso = new Date().toISOString();
  const draftPlan: LogisticsPlan = {
    id: planId,
    title: cleanTitle,
    objective: cleanObjective,
    category,
    status: 'active',
    targetAt: normalizedTargetAt,
    timezone,
    location: typeof input.location === 'string' && input.location.trim() ? sanitizeCredentialText(input.location.trim()) : undefined,
    bufferMinutes,
    readinessScore: 0,
    participants,
    items,
    conflicts: [],
    linkedReminderIds,
    linkedCommitmentId,
    notes: typeof input.notes === 'string' ? sanitizeCredentialText(input.notes).slice(0, 600) : undefined,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  draftPlan.conflicts = planSpecificConflicts(draftPlan, customBaseDir);
  draftPlan.readinessScore = computeReadinessScore(draftPlan);

  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-logistics-planner',
    capabilityUsed: 'logistics_planner.createLogisticsPlan',
    riskLevel: 'low',
    reversible: true,
    rawInput: {
      title: cleanTitle,
      category,
      targetAt: normalizedTargetAt,
      participantsCount: participants.length,
      itemsCount: items.length,
      createdRemindersCount: createdReminders.length
    },
    summary: `Created logistics plan "${cleanTitle}" (${items.length} steps, ${createdReminders.length} reminder(s), readiness ${draftPlan.readinessScore}%)`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/logistics_plans.json',
    provenance: planId
  });
  draftPlan.lastReceiptId = receipt.id;

  const store = loadStore(customBaseDir);
  store.plans.unshift(draftPlan);
  saveStore(store, customBaseDir);

  return { plan: draftPlan, createdReminders, receipt };
}

export function updateLogisticsPlan(
  planId: string,
  patch: {
    title?: string;
    objective?: string;
    status?: LogisticsPlanStatus;
    targetAt?: string;
    timezone?: string;
    location?: string;
    notes?: string;
    toggleItemId?: string;
    completeItemIds?: string[];
  },
  customBaseDir?: string
): LogisticsPlan | null {
  const store = loadStore(customBaseDir);
  const idx = store.plans.findIndex((p) => p.id === planId);
  if (idx === -1) return null;

  const plan = { ...store.plans[idx], items: store.plans[idx].items.map((i) => ({ ...i })) };
  const nowIso = new Date().toISOString();

  if (typeof patch.title === 'string' && patch.title.trim()) {
    plan.title = sanitizeCredentialText(patch.title.trim());
  }
  if (typeof patch.objective === 'string' && patch.objective.trim()) {
    plan.objective = sanitizeCredentialText(patch.objective.trim());
  }
  if (typeof patch.location === 'string') {
    plan.location = patch.location.trim() ? sanitizeCredentialText(patch.location.trim()) : undefined;
  }
  if (typeof patch.notes === 'string') {
    plan.notes = sanitizeCredentialText(patch.notes).slice(0, 600);
  }
  if (typeof patch.timezone === 'string' && patch.timezone.trim()) {
    plan.timezone = patch.timezone.trim();
  }
  if (typeof patch.targetAt === 'string' && patch.targetAt.trim()) {
    const ms = Date.parse(patch.targetAt);
    if (Number.isNaN(ms)) {
      throw new Error(`Invalid targetAt timestamp: "${patch.targetAt}"`);
    }
    plan.targetAt = new Date(ms).toISOString();
    for (const item of plan.items) {
      if (typeof item.leadMinutesBeforeTarget === 'number') {
        item.scheduledAt = new Date(ms - item.leadMinutesBeforeTarget * 60_000).toISOString();
      }
    }
  }

  if (patch.toggleItemId) {
    const item = plan.items.find((i) => i.id === patch.toggleItemId);
    if (item) {
      if (item.status === 'completed') {
        item.status = 'pending';
        item.completedAt = undefined;
      } else {
        item.status = 'completed';
        item.completedAt = nowIso;
      }
    }
  }

  if (Array.isArray(patch.completeItemIds) && patch.completeItemIds.length > 0) {
    const idSet = new Set(patch.completeItemIds.map(String));
    for (const item of plan.items) {
      if (idSet.has(item.id)) {
        item.status = 'completed';
        item.completedAt = item.completedAt || nowIso;
      }
    }
  }

  if (patch.status && ['draft', 'active', 'completed', 'cancelled'].includes(patch.status)) {
    plan.status = patch.status;
    if (patch.status === 'completed') {
      plan.completedAt = plan.completedAt || nowIso;
    }
  } else if (plan.items.length > 0 && plan.items.every((i) => i.status === 'completed')) {
    plan.status = 'completed';
    plan.completedAt = plan.completedAt || nowIso;
  }

  plan.conflicts = planSpecificConflicts(plan, customBaseDir);
  plan.readinessScore = computeReadinessScore(plan);
  plan.updatedAt = nowIso;

  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-logistics-planner',
    capabilityUsed: 'logistics_planner.updateLogisticsPlan',
    riskLevel: 'low',
    reversible: true,
    rawInput: { planId, patchKeys: Object.keys(patch) },
    summary: `Updated logistics plan "${plan.title}" (status=${plan.status}, readiness=${plan.readinessScore}%)`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/logistics_plans.json',
    provenance: planId
  });
  plan.lastReceiptId = receipt.id;

  store.plans[idx] = plan;
  saveStore(store, customBaseDir);
  return plan;
}

export function deleteLogisticsPlan(planId: string, customBaseDir?: string): boolean {
  const store = loadStore(customBaseDir);
  const target = store.plans.find((p) => p.id === planId);
  if (!target) return false;
  store.plans = store.plans.filter((p) => p.id !== planId);
  saveStore(store, customBaseDir);

  recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-logistics-planner',
    capabilityUsed: 'logistics_planner.deleteLogisticsPlan',
    riskLevel: 'low',
    reversible: false,
    rawInput: { planId },
    summary: `Removed logistics plan "${target.title}"`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/logistics_plans.json',
    provenance: planId
  });

  return true;
}

export interface CoordinateLogisticsOptions {
  completeItemIds?: string[];
  addItems?: Array<{
    title: string;
    phase?: LogisticsPhase;
    leadMinutesBeforeTarget?: number;
  }>;
  addParticipants?: string[];
  targetAt?: string;
  timezone?: string;
  notifyParticipants?: boolean;
  notificationMessage?: string;
  channel?: 'auto' | 'sms' | 'email';
  googleAccessToken?: string;
  authorizedByUser?: boolean;
  provisionMissingReminders?: boolean;
}

export async function coordinateLogisticsPlan(
  planId: string,
  options: CoordinateLogisticsOptions = {},
  customBaseDir?: string
): Promise<{
  plan: LogisticsPlan;
  newlyProvisionedReminders: ReminderItem[];
  notificationsAttempted: Array<{
    participant: string;
    channel: 'sms' | 'email' | 'none';
    status: string;
    deliveryState?: string;
    executionPath?: string;
    providerMessageId?: string;
    recoverable?: boolean;
    error?: string;
  }>;
  receipt: ActionReceipt;
}> {
  const store = loadStore(customBaseDir);
  const idx = store.plans.findIndex((p) => p.id === planId);
  if (idx === -1) {
    throw new Error(`Logistics plan not found: ${planId}`);
  }

  const plan: LogisticsPlan = {
    ...store.plans[idx],
    items: store.plans[idx].items.map((i) => ({ ...i })),
    participants: store.plans[idx].participants.map((p) => ({ ...p })),
    linkedReminderIds: [...store.plans[idx].linkedReminderIds]
  };
  const nowIso = new Date().toISOString();

  if (typeof options.targetAt === 'string' && options.targetAt.trim()) {
    const ms = Date.parse(options.targetAt);
    if (Number.isNaN(ms)) throw new Error(`Invalid targetAt: "${options.targetAt}"`);
    plan.targetAt = new Date(ms).toISOString();
    for (const item of plan.items) {
      if (typeof item.leadMinutesBeforeTarget === 'number') {
        item.scheduledAt = new Date(ms - item.leadMinutesBeforeTarget * 60_000).toISOString();
      }
    }
  }
  if (typeof options.timezone === 'string' && options.timezone.trim()) {
    plan.timezone = options.timezone.trim();
  }

  if (Array.isArray(options.addParticipants) && options.addParticipants.length > 0) {
    const newParts = resolveLogisticsParticipants(options.addParticipants, customBaseDir);
    for (const np of newParts) {
      if (!plan.participants.some((existing) => existing.name.toLowerCase() === np.name.toLowerCase())) {
        plan.participants.push(np);
      }
    }
  } else {
    // Refresh existing contact channel resolution
    plan.participants = plan.participants.map((p) => {
      const refreshed = resolveLogisticsParticipants([p.email || p.phone || p.name], customBaseDir)[0];
      return refreshed
        ? { ...p, contactId: refreshed.contactId || p.contactId, email: p.email || refreshed.email, phone: p.phone || refreshed.phone, channelStatus: (p.email || refreshed.email) && (p.phone || refreshed.phone) ? 'email_and_sms' : (p.email || refreshed.email) ? 'email_only' : (p.phone || refreshed.phone) ? 'sms_only' : 'missing_contact' }
        : p;
    });
  }

  if (Array.isArray(options.addItems) && options.addItems.length > 0) {
    const targetMs = plan.targetAt && !Number.isNaN(Date.parse(plan.targetAt)) ? Date.parse(plan.targetAt) : undefined;
    for (const itemInput of options.addItems) {
      const cleanItemTitle = sanitizeCredentialText(String(itemInput.title || '')).trim();
      if (!cleanItemTitle) continue;
      const lead = typeof itemInput.leadMinutesBeforeTarget === 'number' ? itemInput.leadMinutesBeforeTarget : 60;
      plan.items.push({
        id: `li_${plan.items.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
        title: cleanItemTitle,
        phase: itemInput.phase || 'coordination',
        status: 'pending',
        leadMinutesBeforeTarget: lead,
        scheduledAt: targetMs ? new Date(targetMs - lead * 60_000).toISOString() : undefined,
        owner: 'larua'
      });
    }
  }

  if (Array.isArray(options.completeItemIds) && options.completeItemIds.length > 0) {
    const completeSet = new Set(options.completeItemIds.map(String));
    for (const item of plan.items) {
      if (completeSet.has(item.id)) {
        item.status = 'completed';
        item.completedAt = item.completedAt || nowIso;
      }
    }
  }

  // Provision missing target/prep reminders cleanly without duplicating
  const newlyProvisionedReminders: ReminderItem[] = [];
  if (options.provisionMissingReminders !== false && plan.targetAt && plan.status === 'active') {
    const existingReminders = listReminders(customBaseDir);
    const targetMs = Date.parse(plan.targetAt);
    const nowMs = Date.now();
    const hasTargetReminder = existingReminders.some(
      (r) =>
        plan.linkedReminderIds.includes(r.id) &&
        Math.abs(Date.parse(r.dueAt) - targetMs) < 10 * 60_000 &&
        r.status !== 'dismissed'
    );
    if (!hasTargetReminder && targetMs > nowMs + 60_000) {
      const created = createReminder({
        title: `${plan.title}${plan.location ? ` @ ${plan.location}` : ''}`,
        dueAt: plan.targetAt,
        timezone: plan.timezone,
        sourceText: `Logistics coordination (${plan.id})`,
        customBaseDir
      });
      newlyProvisionedReminders.push(created.reminder);
      plan.linkedReminderIds.push(created.reminder.id);
    }

    const prepAtMs = targetMs - Math.max(plan.bufferMinutes, 60) * 60_000;
    const hasPrepReminder = existingReminders.some(
      (r) =>
        (plan.linkedReminderIds.includes(r.id) || r.title.startsWith(`Prep [${plan.title}]`)) &&
        r.title.toLowerCase().includes('prep') &&
        r.status !== 'dismissed'
    );
    if (!hasPrepReminder && prepAtMs > nowMs + 60_000) {
      const prep = createReminder({
        title: `Prep [${plan.title}]: readiness & coordination check`,
        dueAt: new Date(prepAtMs).toISOString(),
        timezone: plan.timezone,
        sourceText: `Logistics preparation (${plan.id})`,
        customBaseDir
      });
      newlyProvisionedReminders.push(prep.reminder);
      plan.linkedReminderIds.push(prep.reminder.id);
    }
  }

  // Judgment-gated outbound participant coordination if requested
  const notificationsAttempted: Array<{
    participant: string;
    channel: 'sms' | 'email' | 'none';
    status: string;
    deliveryState?: string;
    executionPath?: string;
    providerMessageId?: string;
    recoverable?: boolean;
    error?: string;
  }> = [];

  if (options.notifyParticipants && plan.participants.length > 0) {
    const bodyText =
      (options.notificationMessage || '').trim() ||
      `Logistics update for "${plan.title}"${plan.targetAt ? ` scheduled for ${new Date(plan.targetAt).toLocaleString()} (${plan.timezone})` : ''}${plan.location ? ` at ${plan.location}` : ''}.`;

    for (const part of plan.participants) {
      const preferred = options.channel || 'auto';
      const canEmail = Boolean(part.email && options.googleAccessToken);
      const canSms = Boolean(part.phone);
      const selectedChannel: 'sms' | 'email' | 'none' =
        preferred === 'email'
          ? part.email
            ? 'email'
            : 'none'
          : preferred === 'sms'
          ? part.phone
            ? 'sms'
            : 'none'
          : canEmail
          ? 'email'
          : canSms
          ? 'sms'
          : part.email
          ? 'email'
          : 'none';

      if (selectedChannel === 'none') {
        notificationsAttempted.push({
          participant: part.name,
          channel: 'none',
          status: 'skipped',
          error: 'No email address or phone number resolved for participant.'
        });
        continue;
      }

      const judgment = evaluateAssistantActionJudgment({
        actionType: selectedChannel === 'email' ? 'email_send' : 'sms_send',
        channel: selectedChannel,
        targetRecipient: selectedChannel === 'email' ? part.email : part.phone,
        recipientResolved: true,
        subject: `Logistics coordination: ${plan.title}`,
        content: bodyText,
        explicitUserRequest: true,
        authorizedByUser: options.authorizedByUser ?? true,
        customBaseDir
      });

      if (judgment.verdict !== 'act_now') {
        notificationsAttempted.push({
          participant: part.name,
          channel: selectedChannel,
          status: judgment.verdict,
          error: judgment.reason
        });
        continue;
      }

      const idempotencyKey = `lp_${crypto
        .createHash('sha256')
        .update(`${plan.id}:${part.id}:${selectedChannel}:${bodyText}`)
        .digest('hex')
        .slice(0, 20)}`;

      if (selectedChannel === 'sms' && part.phone) {
        const res = await sendSmsMessage({
          to: part.phone,
          body: bodyText,
          idempotencyKey,
          authorizedByUser: options.authorizedByUser,
          customBaseDir
        });
        if (res.success) part.notifiedAt = nowIso;
        notificationsAttempted.push({
          participant: part.name,
          channel: 'sms',
          status: res.success ? res.deliveryState || 'provider_accepted' : 'failed',
          deliveryState: res.deliveryState,
          executionPath: res.executionPath,
          providerMessageId: res.providerMessageId,
          recoverable: res.recoverable,
          error: res.error
        });
      } else if (selectedChannel === 'email' && part.email) {
        const res = await draftOrSendEmail({
          mode: 'send',
          accessToken: options.googleAccessToken || '',
          to: part.email,
          subject: `Coordination: ${plan.title}`,
          body: bodyText,
          idempotencyKey,
          authorizedByUser: options.authorizedByUser,
          customBaseDir
        });
        if (res.success) part.notifiedAt = nowIso;
        notificationsAttempted.push({
          participant: part.name,
          channel: 'email',
          status: res.success ? res.deliveryState || 'provider_accepted' : 'failed',
          deliveryState: res.deliveryState,
          executionPath: res.executionPath,
          providerMessageId: res.providerMessageId,
          recoverable: res.recoverable,
          error: res.error
        });
      }
    }
  }

  // Mark items as ready when dependencies are met, or completed if all finished
  const completedIds = new Set(plan.items.filter((i) => i.status === 'completed').map((i) => i.id));
  for (const item of plan.items) {
    if (item.status === 'pending') {
      const depsOk = !item.dependsOnIds || item.dependsOnIds.every((depId) => completedIds.has(depId));
      if (depsOk && item.phase === 'preparation') {
        item.status = 'ready';
      }
    }
  }

  if (plan.items.length > 0 && plan.items.every((i) => i.status === 'completed')) {
    plan.status = 'completed';
    plan.completedAt = plan.completedAt || nowIso;
    if (plan.linkedCommitmentId) {
      try {
        const { updateCommitmentStatus } = await import('./assistant_followup_engine.js');
        updateCommitmentStatus(
          plan.linkedCommitmentId,
          'completed',
          `All ${plan.items.length} logistics checklist items completed for "${plan.title}".`,
          customBaseDir
        );
      } catch {
        // non-fatal
      }
    }
  }

  plan.conflicts = planSpecificConflicts(plan, customBaseDir);
  plan.readinessScore = computeReadinessScore(plan);
  plan.lastCoordinatedAt = nowIso;
  plan.updatedAt = nowIso;

  const hasOutboundNotification = notificationsAttempted.some((n) =>
    ['sent', 'provider_accepted', 'queued', 'delivered', 'request_accepted'].includes(n.status)
  );
  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-logistics-coordinator',
    capabilityUsed: 'logistics_planner.coordinateLogisticsPlan',
    riskLevel: hasOutboundNotification ? 'medium' : 'low',
    reversible: !hasOutboundNotification,
    rawInput: {
      planId,
      completeItemIds: options.completeItemIds,
      provisionedReminders: newlyProvisionedReminders.length,
      notificationsAttempted: notificationsAttempted.length
    },
    summary: `Coordinated logistics plan "${plan.title}" (readiness=${plan.readinessScore}%, reminders+${newlyProvisionedReminders.length}, conflicts=${plan.conflicts.length})`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/logistics_plans.json',
    provenance: planId
  });
  plan.lastReceiptId = receipt.id;

  store.plans[idx] = plan;
  saveStore(store, customBaseDir);

  return {
    plan,
    newlyProvisionedReminders,
    notificationsAttempted,
    receipt
  };
}

export function buildLogisticsReadinessBrief(
  options: { nowMs?: number; horizonHours?: number; customBaseDir?: string; remindersOverride?: ReminderItem[] } = {}
): LogisticsReadinessBrief {
  const nowMs = options.nowMs ?? Date.now();
  const plans = loadLogisticsPlans(options.customBaseDir);
  const activePlans = plans.filter((p) => p.status === 'active' || p.status === 'draft');
  const completedPlans = plans.filter((p) => p.status === 'completed');

  const analysis = analyzeScheduleAndConflicts({
    nowMs,
    horizonHours: options.horizonHours ?? 72,
    customBaseDir: options.customBaseDir,
    remindersOverride: options.remindersOverride,
    plansOverride: activePlans
  });

  const avgReadiness =
    activePlans.length > 0
      ? Math.round(activePlans.reduce((sum, p) => sum + p.readinessScore, 0) / activePlans.length)
      : 100;

  const plansNeedingAttention = activePlans
    .filter((p) => p.readinessScore < 80 || p.conflicts.length > 0)
    .map((p) => ({
      id: p.id,
      title: p.title,
      readinessScore: p.readinessScore,
      pendingItemsCount: p.items.filter((i) => i.status !== 'completed').length,
      targetAt: p.targetAt
    }));

  const parts: string[] = [];
  if (activePlans.length > 0) parts.push(`${activePlans.length} active plan(s) (avg readiness ${avgReadiness}%)`);
  if (analysis.upcomingWindowItems.length > 0) parts.push(`${analysis.upcomingWindowItems.length} upcoming item(s) in 72h`);
  if (analysis.conflicts.length > 0) parts.push(`${analysis.conflicts.length} schedule/readiness conflict(s)`);

  return {
    generatedAt: new Date(nowMs).toISOString(),
    activePlansCount: activePlans.length,
    completedPlansCount: completedPlans.length,
    upcomingEventsCount: analysis.upcomingWindowItems.length,
    conflictsCount: analysis.conflicts.length,
    averageReadinessScore: avgReadiness,
    conflicts: analysis.conflicts,
    upcomingWindowItems: analysis.upcomingWindowItems,
    plansNeedingAttention,
    summaryLine: parts.length > 0 ? parts.join(' • ') : 'Schedule clear — no active logistics conflicts.'
  };
}

function arePlanDependenciesMet(plan: LogisticsPlan, item: LogisticsChecklistItem): boolean {
  if (!Array.isArray(item.dependsOnIds) || item.dependsOnIds.length === 0) {
    return true;
  }
  const byId = new Map(plan.items.map((entry) => [entry.id, entry]));
  return item.dependsOnIds.every((depId) => {
    const dep = byId.get(depId);
    return !dep || dep.status === 'completed';
  });
}

export async function runProactiveLogisticsScan(
  options: {
    nowMs?: number;
    timezone?: string;
    utcOffsetMinutes?: number;
    customBaseDir?: string;
    autoProvisionMissingPrep?: boolean;
    autoExecuteLaruaSteps?: boolean;
    accessToken?: string;
  } = {}
): Promise<{
  brief: LogisticsReadinessBrief;
  newlyProvisionedReminders: ReminderItem[];
  autoActionsTaken: string[];
  completedItemsCount: number;
  stagedProposalsCount: number;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const effectiveTz = getEffectiveUserTemporalProfile({
    timezone: options.timezone,
    utcOffsetMinutes: options.utcOffsetMinutes,
    customBaseDir: options.customBaseDir
  });
  const nowIso = new Date(nowMs).toISOString();
  const autoProvision = options.autoProvisionMissingPrep !== false;
  const autoExecuteLaruaSteps = options.autoExecuteLaruaSteps !== false;
  const store = loadStore(options.customBaseDir);
  const newlyProvisionedReminders: ReminderItem[] = [];
  const autoActionsTaken: string[] = [];
  let completedItemsCount = 0;
  let stagedProposalsCount = 0;
  let storeChanged = false;

  for (let i = 0; i < store.plans.length; i++) {
    const plan = store.plans[i];
    if (plan.status !== 'active') continue;

    // 1. Refresh contact resolution for any participants still flagged missing_contact
    if (Array.isArray(plan.participants) && plan.participants.length > 0) {
      for (const participant of plan.participants) {
        if (participant.channelStatus === 'missing_contact') {
          const matches = findContacts(participant.name, options.customBaseDir);
          const matched = matches[0];
          const email = matched?.emails?.[0];
          const phone = matched?.phones?.[0];
          if (email || phone) {
            participant.contactId = matched?.id || participant.contactId;
            participant.email = email || participant.email;
            participant.phone = phone || participant.phone;
            participant.channelStatus =
              participant.email && participant.phone
                ? 'email_and_sms'
                : participant.email
                ? 'email_only'
                : 'sms_only';
            plan.updatedAt = nowIso;
            storeChanged = true;
            autoActionsTaken.push(`Resolved contact channel for "${participant.name}" on plan "${plan.title}"`);
          }
        }
      }
    }

    // 2. Refresh conflict and readiness calculations on active plans
    const nextConflicts = planSpecificConflicts(plan, options.customBaseDir);
    const nextScore = computeReadinessScore({ ...plan, conflicts: nextConflicts });
    if (
      JSON.stringify(nextConflicts) !== JSON.stringify(plan.conflicts) ||
      nextScore !== plan.readinessScore
    ) {
      plan.conflicts = nextConflicts;
      plan.readinessScore = nextScore;
      plan.updatedAt = nowIso;
      storeChanged = true;
    }

    // 3. Auto-provision missing prep reminder if target event approaches within 48h
    if (autoProvision && plan.targetAt && !Number.isNaN(Date.parse(plan.targetAt))) {
      const targetMs = Date.parse(plan.targetAt);
      const hoursUntil = (targetMs - nowMs) / 3_600_000;
      if (hoursUntil > 0.25 && hoursUntil <= 48) {
        const existingReminders = listReminders(options.customBaseDir);
        const hasPrep = existingReminders.some(
          (r) =>
            (plan.linkedReminderIds.includes(r.id) || r.title.startsWith(`Prep [${plan.title}]`)) &&
            r.title.toLowerCase().includes('prep') &&
            r.status !== 'dismissed'
        );
        if (!hasPrep) {
          const prepLeadMs = Math.min(
            Math.max(plan.bufferMinutes, 60) * 60_000,
            Math.max(10 * 60_000, (targetMs - nowMs) / 2)
          );
          const prepDueIso = new Date(Math.max(nowMs + 5 * 60_000, targetMs - prepLeadMs)).toISOString();
          const remTimezone =
            plan.timezone && plan.timezone !== 'UTC' ? plan.timezone : effectiveTz.timezone;
          const created = createReminder({
            title: `Prep [${plan.title}]: proactive readiness check`,
            dueAt: prepDueIso,
            timezone: remTimezone,
            sourceText: `Proactive logistics scan (${plan.id})`,
            customBaseDir: options.customBaseDir
          });
          plan.linkedReminderIds.push(created.reminder.id);
          plan.updatedAt = nowIso;
          newlyProvisionedReminders.push(created.reminder);
          autoActionsTaken.push(`Provisioned missing prep reminder for upcoming plan "${plan.title}"`);
          storeChanged = true;
        }
      }
    }

    // 4. Autonomously execute eligible Larua-owned preparation & internal coordination items
    if (autoExecuteLaruaSteps) {
      let planItemsModified = false;
      const commsSnapshot = getCommunicationHistory({ limit: 15, customBaseDir: options.customBaseDir });

      for (const item of plan.items) {
        if (item.owner !== 'larua') continue;
        if (item.status !== 'pending' && item.status !== 'ready') continue;
        if (!arePlanDependenciesMet(plan, item)) continue;

        if (item.phase === 'preparation') {
          const memoryHits = searchMemories({
            query: `${plan.title} ${plan.objective}`,
            status: 'active',
            limit: 3,
            customBaseDir: options.customBaseDir
          });
          const queryTerms = [
            ...plan.participants.map((p) => p.name.toLowerCase()),
            ...plan.title
              .toLowerCase()
              .split(/\s+/)
              .filter((w) => w.length >= 4)
          ];
          const relatedComms = commsSnapshot.messages.filter((m) => {
            const hay = `${m.participant} ${m.participantName || ''} ${m.subject || ''} ${m.bodyPreview}`.toLowerCase();
            return queryTerms.some((term) => hay.includes(term));
          });
          const missingContacts = plan.participants.filter((p) => p.channelStatus === 'missing_contact').map((p) => p.name);
          const scheduleConflictsCount = plan.conflicts.filter((c) => c.type !== 'missing_channel').length;

          const briefParts: string[] = [
            `Auto-prepared context brief`,
            memoryHits.length > 0 ? `${memoryHits.length} memory ref(s)` : '0 prior memory refs',
            relatedComms.length > 0 ? `${relatedComms.length} related thread(s)` : '0 prior threads',
            missingContacts.length > 0 ? `missing contact info for ${missingContacts.join(', ')}` : 'contacts verified',
            scheduleConflictsCount > 0 ? `${scheduleConflictsCount} schedule warning(s)` : 'schedule buffer clear'
          ];
          const prepSummary = briefParts.join(' • ');

          item.status = 'completed';
          item.completedAt = nowIso;
          item.notes = sanitizeCredentialText(prepSummary).slice(0, 260);
          completedItemsCount += 1;
          planItemsModified = true;

          const briefMarker = '[Auto-Prepared Context Brief]';
          if (!plan.notes || !plan.notes.includes(briefMarker)) {
            const extraNote = `${briefMarker} ${prepSummary}${
              memoryHits[0]?.item?.content ? ` — Key context: ${memoryHits[0].item.content.slice(0, 120)}` : ''
            }`;
            plan.notes = sanitizeCredentialText(
              plan.notes ? `${plan.notes}\n${extraNote}` : extraNote
            ).slice(0, 600);
          }

          const receipt = recordActionReceipt({
            actionType: 'tool_exec',
            actor: 'larua-logistics-planner',
            capabilityUsed: 'logistics_planner.autoPreparePlanStep',
            riskLevel: 'low',
            reversible: true,
            rawInput: { planId: plan.id, itemId: item.id, itemTitle: item.title },
            summary: `Auto-prepared "${plan.title}" (${item.title}): ${prepSummary}`,
            outcome: 'executed',
            changedTarget: '.sovereign_state/logistics_plans.json',
            provenance: plan.id
          });
          plan.lastReceiptId = receipt.id;
          autoActionsTaken.push(`Auto-prepared "${plan.title}" (${item.title})`);
        } else if (item.phase === 'coordination') {
          const reachableParticipants = plan.participants.filter(
            (p) => p.channelStatus !== 'missing_contact' && (p.email || p.phone)
          );

          if (reachableParticipants.length === 0 && plan.participants.length === 0) {
            const scheduleConflicts = planSpecificConflicts(plan, options.customBaseDir);
            const noteText =
              scheduleConflicts.length === 0
                ? 'Verified schedule buffers clear with no conflicting commitments.'
                : `Flagged ${scheduleConflicts.length} schedule conflict(s) for user review (${scheduleConflicts[0].summary.slice(0, 110)}).`;
            item.notes = sanitizeCredentialText(noteText).slice(0, 260);
            if (scheduleConflicts.length === 0) {
              item.status = 'completed';
              item.completedAt = nowIso;
              completedItemsCount += 1;
              autoActionsTaken.push(`Auto-verified schedule coordination for "${plan.title}"`);
            } else {
              item.status = 'ready';
            }
            planItemsModified = true;
            const receipt = recordActionReceipt({
              actionType: 'tool_exec',
              actor: 'larua-logistics-planner',
              capabilityUsed: 'logistics_planner.autoVerifyCoordination',
              riskLevel: 'low',
              reversible: true,
              rawInput: { planId: plan.id, itemId: item.id, conflictsCount: scheduleConflicts.length },
              summary: `Checked coordination buffers for "${plan.title}": ${noteText}`,
              outcome: 'executed',
              changedTarget: '.sovereign_state/logistics_plans.json',
              provenance: plan.id
            });
            plan.lastReceiptId = receipt.id;
          } else if (reachableParticipants.length > 0) {
            const existingResolved = listStagedProposals(options.customBaseDir, true);
            let newlyStagedHere = 0;
            let allApprovedAndSent = true;

            for (const part of reachableParticipants.slice(0, 3)) {
              const dedupeKey = `plan_coord:${plan.id}:${part.id}`;
              const prior = existingResolved.find((p) => p.dedupeKey === dedupeKey);
              if (prior?.status === 'approved_sent') {
                continue;
              }
              allApprovedAndSent = false;
              if (prior?.status === 'pending_approval') {
                continue;
              }

              const preferredChannel: 'email' | 'sms' = part.email ? 'email' : 'sms';
              const targetRecipient = preferredChannel === 'email' ? part.email! : part.phone!;
              const outreachTz =
                plan.timezone && plan.timezone !== 'UTC' ? plan.timezone : effectiveTz.timezone;
              const whenLabel =
                plan.targetAt && Number.isFinite(Date.parse(plan.targetAt))
                  ? formatInTimezone(Date.parse(plan.targetAt), outreachTz, effectiveTz.utcOffsetMinutes)
                  : 'our upcoming schedule';
              const locSegment = plan.location ? ` at ${plan.location}` : '';
              const body =
                preferredChannel === 'email'
                  ? `Hi ${part.name},\n\nQuick check-in regarding "${plan.title}" scheduled for ${whenLabel}${locSegment}. Please let me know if this timing and plan still work on your end, or if anything needs adjusting.\n\nBest,`
                  : `Hi ${part.name}, checking in to confirm "${plan.title}" for ${whenLabel}${locSegment}. Still good on your end?`;

              const staged = await stageProactiveOutboundProposal({
                channel: preferredChannel,
                action: 'send',
                to: targetRecipient,
                subject: preferredChannel === 'email' ? `Coordination: ${plan.title}` : undefined,
                body,
                linkedPlanId: plan.id,
                reasonSummary: `Prepared ${preferredChannel.toUpperCase()} outreach for "${plan.title}" (${part.name})`,
                dedupeKey,
                accessToken: options.accessToken,
                customBaseDir: options.customBaseDir
              });
              if (staged.created) {
                newlyStagedHere += 1;
                stagedProposalsCount += 1;
              }
            }

            if (allApprovedAndSent) {
              item.status = 'completed';
              item.completedAt = nowIso;
              item.notes = 'All participant coordination outreach approved & sent.';
              completedItemsCount += 1;
              planItemsModified = true;
            } else if (newlyStagedHere > 0) {
              item.status = 'ready';
              item.notes = `Staged ${newlyStagedHere} ready-to-send coordination draft(s) for 1-click approval.`;
              planItemsModified = true;
              autoActionsTaken.push(
                `Prepared ${newlyStagedHere} coordination draft(s) for "${plan.title}" awaiting 1-click approval`
              );
            }
          }
        }
      }

      if (planItemsModified) {
        plan.conflicts = planSpecificConflicts(plan, options.customBaseDir);
        plan.readinessScore = computeReadinessScore(plan);
        if (plan.items.length > 0 && plan.items.every((it) => it.status === 'completed')) {
          plan.status = 'completed';
          plan.completedAt = plan.completedAt || nowIso;
        }
        plan.updatedAt = nowIso;
        storeChanged = true;
      }
    }
  }

  store.lastScanAt = nowIso;
  if (storeChanged || newlyProvisionedReminders.length > 0) {
    saveStore(store, options.customBaseDir);
  }

  const brief = buildLogisticsReadinessBrief({ nowMs, customBaseDir: options.customBaseDir });
  return {
    brief,
    newlyProvisionedReminders,
    autoActionsTaken,
    completedItemsCount,
    stagedProposalsCount
  };
}

export function buildLogisticsPromptContext(customBaseDir?: string): string {
  const nowMs = Date.now();
  const effectiveTz = getEffectiveUserTemporalProfile({ customBaseDir });
  const brief = buildLogisticsReadinessBrief({ customBaseDir, nowMs });
  const plans = loadLogisticsPlans(customBaseDir).filter((p) => p.status === 'active');

  if (plans.length === 0 && brief.conflictsCount === 0 && brief.upcomingEventsCount === 0) {
    return '- Logistics & Schedule Status: Schedule clear (0 active logistics plans, 0 conflicts).';
  }

  const lines: string[] = [
    `- Logistics & Schedule Readiness: ${brief.summaryLine}`
  ];
  for (const p of plans.slice(0, 4)) {
    const pendingCount = p.items.filter((i) => i.status !== 'completed').length;
    const planTz = p.timezone && p.timezone !== 'UTC' ? p.timezone : effectiveTz.timezone;
    const targetDesc =
      p.targetAt && Number.isFinite(Date.parse(p.targetAt))
        ? `, target ${formatCompactAge(p.targetAt, nowMs)} @ ${formatInTimezone(Date.parse(p.targetAt), planTz, effectiveTz.utcOffsetMinutes)}`
        : '';
    lines.push(
      `  * Plan [${p.id}] "${p.title}" (${p.category}, readiness=${p.readinessScore}%, ${pendingCount} open item(s)${targetDesc})`
    );
  }
  for (const c of brief.conflicts.slice(0, 3)) {
    lines.push(`  * Conflict [${c.severity}]: ${c.summary}`);
  }
  return lines.join('\n');
}
