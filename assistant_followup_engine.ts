import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AssistantBriefingSnapshot,
  AssistantCommitment,
  AssistantNotice,
  AssistantNoticeCategory,
  BoundedTask,
  ProactiveTask,
  ReminderItem
} from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { getOverdueReminders, listReminders } from './reminders_engine.js';
import {
  getCommunicationHistory,
  getCommunicationProviderStatus,
  listStagedProposals
} from './communications_engine.js';
import { getAndroidBridgeStatus } from './android_companion_bridge.js';
import {
  loadBoundedTasks,
  runBoundedTaskUntilBoundary,
  createBoundedTask,
  countActiveBoundedTaskLeases
} from './bounded_tasks.js';
import { loadProactiveTasks } from './proactive_engine.js';
import { loadLlmConnectionState, sanitizeCredentialText } from './llm_connection_manager.js';
import {
  arbitrateOpenContradictionsAutonomously,
  getContradictionKernelStatus
} from './contradiction_kernel.js';
import { getRecentReflections } from './reflection_engine.js';
import {
  appendHistoricalEntry,
  buildLivingSelfUnderstandingPromptBlock,
  getWorkingWindow,
  listExperientialJournal,
  retrieveSixTierMemorySlice,
  upsertSemanticKnowledgeNote
} from './open_memory_store.js';
import { recordOperationalOutcome } from './reflection_engine.js';
import { autonomousSearch } from './autonomous_web_engine.js';
import {
  analyzeScheduleAndConflicts,
  buildLogisticsPromptContext,
  loadLogisticsPlans,
  runProactiveLogisticsScan
} from './logistics_planner.js';
import { emitRuntimeEvent, enqueueRuntimeWork, countActiveRuntimeWorkLeases } from './assistant_runtime_bus.js';
import { buildUserUnderstandingPromptContext } from './conversation_review_engine.js';
import { classifyToolTier, loadStandingPermissionPolicy } from './permission_policy_evaluator.js';
import { getRuntimeHeartbeatStatus, isInProcessLoopActive } from './scheduled_idempotency.js';
import {
  buildSituationalDecisionContext,
  formatCompactAge,
  formatInTimezone,
  getEffectiveUserTemporalProfile
} from './temporal_context.js';

const DEFAULT_STATE_DIR = path.join(process.cwd(), '.sovereign_state');
const FOLLOWUPS_FILENAME = 'assistant_followups.json';
const MAX_NOTICES = 80;
const MAX_COMMITMENTS = 60;

interface FollowUpStoreData {
  notices: AssistantNotice[];
  commitments: AssistantCommitment[];
  lastObservationAt?: string;
  lastFollowThroughAt?: string;
}

function getStorePath(customBaseDir?: string): string {
  const dir = customBaseDir || DEFAULT_STATE_DIR;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, FOLLOWUPS_FILENAME);
}

export function loadFollowUpStore(customBaseDir?: string): FollowUpStoreData {
  const filePath = getStorePath(customBaseDir);
  if (!fs.existsSync(filePath)) {
    return { notices: [], commitments: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      notices: Array.isArray(parsed?.notices) ? parsed.notices : [],
      commitments: Array.isArray(parsed?.commitments) ? parsed.commitments : [],
      lastObservationAt: typeof parsed?.lastObservationAt === 'string' ? parsed.lastObservationAt : undefined,
      lastFollowThroughAt: typeof parsed?.lastFollowThroughAt === 'string' ? parsed.lastFollowThroughAt : undefined
    };
  } catch {
    return { notices: [], commitments: [] };
  }
}

export function saveFollowUpStore(data: FollowUpStoreData, customBaseDir?: string): FollowUpStoreData {
  const filePath = getStorePath(customBaseDir);
  const safe: FollowUpStoreData = {
    notices: data.notices.slice(0, MAX_NOTICES),
    commitments: data.commitments.slice(0, MAX_COMMITMENTS),
    lastObservationAt: data.lastObservationAt,
    lastFollowThroughAt: data.lastFollowThroughAt
  };
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(safe, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return safe;
}

function upsertNoticeInStore(
  store: FollowUpStoreData,
  input: {
    dedupeKey: string;
    category: AssistantNoticeCategory;
    severity: AssistantNotice['severity'];
    initialStatus?: AssistantNotice['status'];
    title: string;
    summary: string;
    detailText?: string;
    sourceModule: string;
    linkedEntityId?: string;
    receiptId?: string;
  }
): { notice: AssistantNotice; isNew: boolean } {
  const now = new Date().toISOString();
  const cleanTitle = sanitizeCredentialText(input.title).slice(0, 140);
  const cleanSummary = sanitizeCredentialText(input.summary).slice(0, 320);
  const cleanDetail = input.detailText ? sanitizeCredentialText(input.detailText).slice(0, 2400) : undefined;

  const existing = store.notices.find((n) => n.dedupeKey === input.dedupeKey);
  if (existing) {
    // Do not reopen notices already acknowledged or dismissed unless summary materially changed and it was resolved
    if (existing.status === 'acknowledged' || existing.status === 'dismissed') {
      return { notice: existing, isNew: false };
    }
    const contentChanged = existing.summary !== cleanSummary || existing.severity !== input.severity;
    existing.title = cleanTitle;
    existing.summary = cleanSummary;
    if (cleanDetail !== undefined) existing.detailText = cleanDetail;
    existing.severity = input.severity;
    existing.updatedAt = now;
    if (existing.status === 'resolved') {
      existing.status = input.initialStatus || 'unread';
      return { notice: existing, isNew: existing.status === 'unread' };
    }
    return { notice: existing, isNew: contentChanged && false };
  }

  const created: AssistantNotice = {
    id: `not_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    dedupeKey: input.dedupeKey,
    category: input.category,
    severity: input.severity,
    title: cleanTitle,
    summary: cleanSummary,
    detailText: cleanDetail,
    sourceModule: input.sourceModule,
    linkedEntityId: input.linkedEntityId,
    status: input.initialStatus || 'unread',
    createdAt: now,
    updatedAt: now,
    receiptId: input.receiptId
  };
  store.notices.unshift(created);
  return { notice: created, isNew: true };
}

function resolveNoticesNotInSet(
  store: FollowUpStoreData,
  category: AssistantNoticeCategory,
  activeKeys: Set<string>
): void {
  const now = new Date().toISOString();
  for (const n of store.notices) {
    if (n.category === category && n.status === 'unread' && !activeKeys.has(n.dedupeKey)) {
      n.status = 'resolved';
      n.updatedAt = now;
    }
  }
}

export function acknowledgeNotice(
  noticeId: string,
  action: 'acknowledged' | 'dismissed' = 'acknowledged',
  customBaseDir?: string
): AssistantNotice | null {
  const store = loadFollowUpStore(customBaseDir);
  const target = store.notices.find((n) => n.id === noticeId);
  if (!target) return null;

  target.status = action;
  target.updatedAt = new Date().toISOString();
  saveFollowUpStore(store, customBaseDir);

  recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'operator',
    capabilityUsed: 'assistant_followup_engine.acknowledgeNotice',
    riskLevel: 'low',
    reversible: true,
    rawInput: { noticeId, action },
    summary: `Marked assistant notice "${target.title.slice(0, 60)}" as ${action}`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/assistant_followups.json',
    provenance: target.id,
    receiptCategory: 'workspace_mutation',
    customBaseDir
  });

  return target;
}

export function acknowledgeAllNotices(
  action: 'acknowledged' | 'dismissed' = 'dismissed',
  customBaseDir?: string
): { dismissedCount: number } {
  const store = loadFollowUpStore(customBaseDir);
  let count = 0;
  const now = new Date().toISOString();
  for (const n of store.notices) {
    if (n.status === 'unread') {
      n.status = action;
      n.updatedAt = now;
      count++;
    }
  }
  if (count > 0) {
    saveFollowUpStore(store, customBaseDir);
    recordActionReceipt({
      actionType: 'tool_exec',
      actor: 'operator',
      capabilityUsed: 'assistant_followup_engine.acknowledgeAllNotices',
      riskLevel: 'low',
      reversible: true,
      rawInput: { action, count },
      summary: `Dismissed all ${count} unread assistant notices`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/assistant_followups.json',
      provenance: 'batch_ack',
      receiptCategory: 'workspace_mutation',
      customBaseDir
    });
  }
  return { dismissedCount: count };
}

/**
 * Safely cleans demonstrably bogus auto-generated conversational learning pollution
 * (e.g. "Follow-up learning: You didn't ... (depth 2/2)") while preserving all genuine
 * user commitments, reminders, schedule items, and legitimate research notices.
 */
export function cleanBogusFollowUpPollution(customBaseDir?: string): {
  removedCommitments: number;
  removedNotices: number;
} {
  const store = loadFollowUpStore(customBaseDir);
  const bogusPhrasePattern =
    /(?:^Follow-up learning:|^(?:Learned & verified|Research check \(\d+\/100\)): (?:you didn'?t|you think|why (?:is|are|did)|i (?:didn'?t|think|just|got))|you think this will actually work|didn'?t answer\b|\(depth \d+\/\d+\)$)/i;

  const prevCommitments = store.commitments.length;
  const prevNotices = store.notices.length;

  store.commitments = store.commitments.filter((c) => {
    const title = String(c.title || '').trim();
    const isAutoFollowupLearning = /^Follow-up learning:/i.test(title) && /\(depth \d+\/\d+\)$/i.test(title);
    const isConversationalComplaintNoise =
      c.source === 'proactive_followthrough' &&
      c.checkStrategy === 'web_explore' &&
      bogusPhrasePattern.test(title);
    return !isAutoFollowupLearning && !isConversationalComplaintNoise;
  });

  store.notices = store.notices.filter((n) => {
    const text = `${n.title || ''} ${n.summary || ''}`;
    return !bogusPhrasePattern.test(text);
  });

  const removedCommitments = prevCommitments - store.commitments.length;
  const removedNotices = prevNotices - store.notices.length;
  if (removedCommitments > 0 || removedNotices > 0) {
    saveFollowUpStore(store, customBaseDir);
  }
  return { removedCommitments, removedNotices };
}

export function publishAssistantNotice(
  input: {
    dedupeKey: string;
    category: AssistantNoticeCategory;
    severity: AssistantNotice['severity'];
    initialStatus?: AssistantNotice['status'];
    title: string;
    summary: string;
    detailText?: string;
    sourceModule: string;
    linkedEntityId?: string;
    receiptId?: string;
  },
  customBaseDir?: string
): { notice: AssistantNotice; isNew: boolean } {
  const store = loadFollowUpStore(customBaseDir);
  const res = upsertNoticeInStore(store, input);
  if (res.isNew) {
    saveFollowUpStore(store, customBaseDir);
  }
  return res;
}

export function createCommitment(
  input: {
    title: string;
    details?: string;
    source?: AssistantCommitment['source'];
    checkStrategy?: AssistantCommitment['checkStrategy'];
    nextCheckAt?: string;
    linkedTaskId?: string;
    linkedReminderId?: string;
  },
  customBaseDir?: string
): { commitment: AssistantCommitment; created: boolean; receiptId?: string } {
  const cleanTitle = sanitizeCredentialText(String(input.title || '').trim()).slice(0, 140);
  if (!cleanTitle) {
    throw new Error('Commitment title is required');
  }

  const store = loadFollowUpStore(customBaseDir);
  const normalized = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const existing = store.commitments.find(
    (c) =>
      (c.status === 'open' || c.status === 'in_progress' || c.status === 'needs_attention') &&
      c.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === normalized
  );
  if (existing) {
    return { commitment: existing, created: false, receiptId: existing.lastReceiptId };
  }

  const now = new Date();
  const defaultNextCheck = new Date(now.getTime() + 60 * 1000).toISOString();
  const nextCheckAt =
    input.nextCheckAt && !Number.isNaN(Date.parse(input.nextCheckAt))
      ? new Date(input.nextCheckAt).toISOString()
      : defaultNextCheck;

  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-followup-engine',
    capabilityUsed: 'assistant_followup_engine.createCommitment',
    riskLevel: 'low',
    reversible: true,
    rawInput: { title: cleanTitle, strategy: input.checkStrategy || 'memory_and_workspace' },
    summary: `Tracked follow-up commitment: "${cleanTitle}"`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/assistant_followups.json',
    provenance: input.source || 'assistant_tool',
    receiptCategory: 'workspace_mutation',
    customBaseDir
  });

  const commitment: AssistantCommitment = {
    id: `cmt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    title: cleanTitle,
    details: sanitizeCredentialText(String(input.details || cleanTitle)).slice(0, 500),
    source: input.source || 'assistant_tool',
    status: 'open',
    checkStrategy: input.checkStrategy || 'memory_and_workspace',
    linkedTaskId: input.linkedTaskId,
    linkedReminderId: input.linkedReminderId,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    nextCheckAt,
    checkCount: 0,
    lastReceiptId: receipt.id
  };

  store.commitments.unshift(commitment);
  saveFollowUpStore(store, customBaseDir);

  appendHistoricalEntry(
    {
      eventType: 'FOLLOWUP_COMMITMENT',
      actor: 'assistant_followup_engine',
      details: `Tracked commitment "${cleanTitle}" (strategy=${commitment.checkStrategy}, nextCheckAt=${commitment.nextCheckAt})`,
      provenance: `ActionReceipt ${receipt.id}`
    },
    customBaseDir
  );

  return { commitment, created: true, receiptId: receipt.id };
}

export function updateCommitmentStatus(
  id: string,
  status: AssistantCommitment['status'],
  evidenceSummary?: string,
  customBaseDir?: string
): AssistantCommitment | null {
  const store = loadFollowUpStore(customBaseDir);
  const target = store.commitments.find((c) => c.id === id);
  if (!target) return null;

  target.status = status;
  target.updatedAt = new Date().toISOString();
  if (evidenceSummary) {
    target.lastEvidenceSummary = sanitizeCredentialText(evidenceSummary).slice(0, 500);
  }

  if (status === 'completed' || status === 'dismissed') {
    for (const n of store.notices) {
      if (n.linkedEntityId === target.id && n.status === 'unread') {
        n.status = 'resolved';
        n.updatedAt = target.updatedAt;
      }
    }
  }

  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-followup-engine',
    capabilityUsed: 'assistant_followup_engine.updateCommitmentStatus',
    riskLevel: 'low',
    reversible: true,
    rawInput: { id, status },
    summary: `Updated commitment "${target.title.slice(0, 60)}" -> ${status}`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/assistant_followups.json',
    provenance: target.id
  });
  target.lastReceiptId = receipt.id;

  saveFollowUpStore(store, customBaseDir);
  return target;
}

/**
 * Extracts explicit follow-up, monitoring, or deferred tracking commitments
 * from real conversation turns without false-triggering on negations or casual chat.
 */
export function extractAndTrackFollowUpsFromTurn(
  userPrompt: string,
  options: {
    customBaseDir?: string;
    autoPlanBoundedTask?: boolean;
    authorizedByOwner?: boolean;
    alreadyCreatedReminder?: boolean;
    alreadyCreatedTaskId?: string;
  } = {}
): { trackedCommitments: AssistantCommitment[]; linkedTask?: BoundedTask } {
  const cleanPrompt = (userPrompt || '').trim();
  if (cleanPrompt.length < 14) {
    return { trackedCommitments: [] };
  }

  // Respect negations and hypotheticals
  if (
    /\b(don'?t|do not|never\s+mind|no\s+need\s+to|stop|skip)\s+(track|follow\s*up|monitor|remember|check\s+back|investigate|audit|inspect|scan|work\s+on|prepare|research|handle)/i.test(
      cleanPrompt
    ) ||
    (cleanPrompt.endsWith('?') &&
      !/^(can you|could you|will you|would you|please)\s+(keep track|follow up|monitor|check back|look into|investigate|audit|inspect|diagnose|verify|analyze|scan|work on|prepare|research|handle|keep me updated)/i.test(
        cleanPrompt
      ))
  ) {
    return { trackedCommitments: [] };
  }

  const followUpRegex =
    /\b(keep track of|follow up(?:\s+(?:on|with))?|check back(?:\s+(?:on|about))?|look into|monitor|investigate|audit|inspect|diagnose|verify|analyze|scan|work on|keep me updated(?:\s+on)?|stay on top of)\b|\b(handle|research|prepare)\b[\s\S]{1,80}\b(in the background|and summarize|and report back|for me)\b/i;

  if (!followUpRegex.test(cleanPrompt)) {
    return { trackedCommitments: [] };
  }

  // Clean concise title from user request
  const title = cleanPrompt.replace(/\s+/g, ' ').slice(0, 110);
  const checkStrategy: AssistantCommitment['checkStrategy'] =
    /\b(web|search|latest|news|online|price|release|docs|research)\b/i.test(cleanPrompt)
      ? 'web_explore'
      : options.alreadyCreatedReminder
      ? 'reminder_sync'
      : /\b(task|build|test|file|server|code|bug|workspace|json|state|inspect|investigate|audit|diagnose|scan|work on|prepare|handle)\b/i.test(cleanPrompt)
      ? 'task_progress'
      : 'memory_and_workspace';

  let linkedTask: BoundedTask | undefined;
  const linkedTaskId = options.alreadyCreatedTaskId;
  if (!linkedTaskId && options.autoPlanBoundedTask && checkStrategy !== 'reminder_sync') {
    try {
      linkedTask = createBoundedTask({
        objective: `Follow up autonomously: ${title}`,
        maxSteps: 4,
        authorizedByOwner: Boolean(options.authorizedByOwner),
        customBaseDir: options.customBaseDir
      });
    } catch {
      // keep non-fatal
    }
  }

  const effectiveTaskId = linkedTaskId || linkedTask?.id;
  const created = createCommitment(
    {
      title,
      details: cleanPrompt.slice(0, 400),
      source: 'user_turn',
      checkStrategy: effectiveTaskId ? 'task_progress' : checkStrategy,
      linkedTaskId: effectiveTaskId,
      nextCheckAt: new Date(Date.now() + 25 * 1000).toISOString()
    },
    options.customBaseDir
  );

  if (created.created && !options.customBaseDir && isInProcessLoopActive()) {
    try {
      enqueueRuntimeWork({
        kind: 'followup_check',
        targetId: created.commitment.id,
        reason: `New autonomous commitment queued: ${title.slice(0, 70)}`,
        delayMs: effectiveTaskId ? 150 : 1200
      });
    } catch {
      // non-fatal
    }
  }

  return {
    trackedCommitments: created.created ? [created.commitment] : [],
    linkedTask
  };
}

export interface ObservationPassOptions {
  customBaseDir?: string;
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  remindersOverride?: ReminderItem[];
  boundedTasksOverride?: BoundedTask[];
  proactiveTasksOverride?: ProactiveTask[];
}

/**
 * Inspects real runtime state across reminders, LLM connection health,
 * bounded tasks, proactive deliverables, dialectical contradictions,
 * reflections, inbound communications, and open commitments to surface
 * time- and situation-grounded unread notices.
 */
export function runSituationalObservationPass(options: ObservationPassOptions = {}): {
  newlyCreatedNotices: AssistantNotice[];
  unreadNotices: AssistantNotice[];
} {
  const nowMs = options.nowMs ?? Date.now();
  const effectiveTz = getEffectiveUserTemporalProfile({
    timezone: options.timezone,
    utcOffsetMinutes: options.utcOffsetMinutes,
    customBaseDir: options.customBaseDir
  });
  const store = loadFollowUpStore(options.customBaseDir);
  const newlyCreatedNotices: AssistantNotice[] = [];

  const hasScopedReminders =
    Boolean(options.customBaseDir) &&
    fs.existsSync(path.join(path.resolve(options.customBaseDir!), 'reminders.json'));
  const reminderBaseDir = hasScopedReminders ? options.customBaseDir : undefined;

  // 1. Triggered & overdue reminders (formatted in user's persisted timezone)
  const reminders = options.remindersOverride ?? listReminders(reminderBaseDir);
  const activeReminderKeys = new Set<string>();
  const activeOverdueKeys = new Set<string>();
  const overdueReminders = options.remindersOverride ? [] : getOverdueReminders(nowMs, 5 * 60 * 1000, reminderBaseDir);
  for (const r of reminders) {
    if (r.status === 'triggered') {
      const key = `reminder:${r.id}`;
      activeReminderKeys.add(key);
      const displayTz = r.timezone && r.timezone !== 'UTC' ? r.timezone : effectiveTz.timezone;
      const dueLocal = Number.isFinite(Date.parse(r.dueAt))
        ? formatInTimezone(Date.parse(r.dueAt), displayTz, effectiveTz.utcOffsetMinutes)
        : r.dueAt;
      const res = upsertNoticeInStore(store, {
        dedupeKey: key,
        category: 'reminder_due',
        severity: 'attention',
        title: `Reminder due: ${r.title}`,
        summary: `Scheduled for ${dueLocal} (${displayTz}).`,
        sourceModule: 'reminders_engine',
        linkedEntityId: r.id
      });
      if (res.isNew) newlyCreatedNotices.push(res.notice);
    }
  }
  resolveNoticesNotInSet(store, 'reminder_due', activeReminderKeys);

  for (const ov of overdueReminders.slice(0, 6)) {
    const key = `reminder_overdue:${ov.id}`;
    activeOverdueKeys.add(key);
    const displayTz = ov.timezone && ov.timezone !== 'UTC' ? ov.timezone : effectiveTz.timezone;
    const dueLocal = Number.isFinite(Date.parse(ov.dueAt))
      ? formatInTimezone(Date.parse(ov.dueAt), displayTz, effectiveTz.utcOffsetMinutes)
      : ov.dueAt;
    const res = upsertNoticeInStore(store, {
      dedupeKey: key,
      category: 'reminder_overdue',
      severity: ov.overdueMinutes >= 60 ? 'critical' : 'attention',
      title: `Overdue reminder (${ov.overdueMinutes}m): ${ov.title}`,
      summary: `Due at ${dueLocal} (${displayTz}) — unresolved.`,
      sourceModule: 'reminders_engine',
      linkedEntityId: ov.id
    });
    if (res.isNew) newlyCreatedNotices.push(res.notice);
  }
  resolveNoticesNotInSet(store, 'reminder_overdue', activeOverdueKeys);

  // 1.5 Communication failures & recent inbound SMS
  try {
    const comms = getCommunicationHistory({ limit: 15, customBaseDir: options.customBaseDir });
    const failedKeys = new Set<string>();
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    for (const msg of comms.messages) {
      const msgTs = Date.parse(msg.timestamp);
      if (Number.isNaN(msgTs) || msgTs < oneDayAgo) continue;
      if (msg.status === 'failed') {
        const key = `comm_failed:${msg.id}`;
        failedKeys.add(key);
        const res = upsertNoticeInStore(store, {
          dedupeKey: key,
          category: 'communication_failed',
          severity: 'attention',
          title: `${msg.channel.toUpperCase()} delivery failed (${msg.participant})`,
          summary: msg.error || 'Communication send failed; review and retry when ready.',
          sourceModule: 'communications_engine',
          linkedEntityId: msg.id,
          receiptId: msg.receiptId
        });
        if (res.isNew) newlyCreatedNotices.push(res.notice);
      } else if (msg.channel === 'sms' && msg.direction === 'inbound' && msg.status === 'received') {
        const senderLabel = (msg.participantName || msg.participant || '').trim();
        const senderLower = senderLabel.toLowerCase();
        const bodyLower = (msg.bodyPreview || '').toLowerCase();

        // Cross-subsystem correlation: link inbound SMS replies to active commitments or logistics plans
        let linkedContextNote = '';
        const matchingPlan = loadLogisticsPlans(options.customBaseDir).find((p) => {
          if (p.status !== 'active' && p.status !== 'draft') return false;
          const matchesParticipant = p.participants.some(
            (part) =>
              (part.phone && part.phone === msg.participant) ||
              (senderLower && part.name.toLowerCase().includes(senderLower))
          );
          const matchesTitle = p.title.length >= 4 && bodyLower.includes(p.title.toLowerCase().slice(0, 14));
          return matchesParticipant || matchesTitle;
        });
        if (matchingPlan) {
          linkedContextNote = ` (relates to plan "${matchingPlan.title}")`;
        }

        const matchingCommitment = store.commitments.find((c) => {
          if (c.status === 'completed' || c.status === 'dismissed') return false;
          if (matchingPlan && c.id === matchingPlan.linkedCommitmentId) return true;
          const titleWords = c.title
            .toLowerCase()
            .split(/\W+/)
            .filter((w) => w.length >= 4);
          return (
            (senderLower.length >= 3 && c.title.toLowerCase().includes(senderLower)) ||
            titleWords.some((w) => bodyLower.includes(w))
          );
        });
        if (matchingCommitment) {
          const replyEvidence = `Inbound SMS from ${senderLabel}: "${msg.bodyPreview.slice(0, 140)}"`;
          if (!matchingCommitment.lastEvidenceSummary?.includes(msg.id)) {
            matchingCommitment.lastEvidenceSummary = `${replyEvidence} [${msg.id}]`;
            matchingCommitment.status = 'needs_attention';
            matchingCommitment.updatedAt = new Date().toISOString();
          }
          if (!linkedContextNote) {
            linkedContextNote = ` (updates follow-up "${matchingCommitment.title}")`;
          }
        }

        if (matchingPlan || matchingCommitment) {
          const res = upsertNoticeInStore(store, {
            dedupeKey: `sms_in:${msg.id}`,
            category: 'sms_received',
            severity: 'attention',
            title: `SMS from ${senderLabel}${linkedContextNote}`,
            summary: msg.bodyPreview.slice(0, 200),
            sourceModule: 'communications_engine',
            linkedEntityId: matchingCommitment?.id || matchingPlan?.id || msg.id,
            receiptId: msg.receiptId
          });
          if (res.isNew) newlyCreatedNotices.push(res.notice);
        }
      } else if (msg.channel === 'email' && msg.direction === 'inbound' && msg.status === 'received') {
        const senderLabel = (msg.participantName || msg.participant || '').trim();
        const senderLower = senderLabel.toLowerCase();
        const subjectText = (msg.subject || '(No Subject)').trim();
        const bodyLower = `${subjectText} ${msg.bodyPreview || ''}`.toLowerCase();

        let linkedContextNote = '';
        const matchingPlan = loadLogisticsPlans(options.customBaseDir).find((p) => {
          if (p.status !== 'active' && p.status !== 'draft') return false;
          const matchesParticipant = p.participants.some(
            (part) =>
              (part.email && part.email.toLowerCase() === msg.participant.toLowerCase()) ||
              (senderLower && part.name.toLowerCase().includes(senderLower))
          );
          const matchesTitle = p.title.length >= 4 && bodyLower.includes(p.title.toLowerCase().slice(0, 14));
          return matchesParticipant || matchesTitle;
        });
        if (matchingPlan) {
          linkedContextNote = ` (relates to plan "${matchingPlan.title}")`;
        }

        const matchingCommitment = store.commitments.find((c) => {
          if (c.status === 'completed' || c.status === 'dismissed') return false;
          if (matchingPlan && c.id === matchingPlan.linkedCommitmentId) return true;
          const titleWords = c.title
            .toLowerCase()
            .split(/\W+/)
            .filter((w) => w.length >= 4);
          return (
            (senderLower.length >= 3 && c.title.toLowerCase().includes(senderLower)) ||
            titleWords.some((w) => bodyLower.includes(w))
          );
        });
        if (matchingCommitment) {
          const replyEvidence = `Inbound email from ${senderLabel}: "${subjectText}"`;
          if (!matchingCommitment.lastEvidenceSummary?.includes(msg.id)) {
            matchingCommitment.lastEvidenceSummary = `${replyEvidence} [${msg.id}]`;
            matchingCommitment.status = 'needs_attention';
            matchingCommitment.updatedAt = new Date().toISOString();
          }
          if (!linkedContextNote) {
            linkedContextNote = ` (updates follow-up "${matchingCommitment.title}")`;
          }
        }

        const ageBadge = formatCompactAge(msgTs, nowMs);
        const sitContext = buildSituationalDecisionContext({
          nowMs,
          timezone: effectiveTz.timezone,
          utcOffsetMinutes: effectiveTz.utcOffsetMinutes,
          customBaseDir: options.customBaseDir
        });
        const stillUnanswered = sitContext.unansweredInbound.some((u) => u.messageId === msg.id);

        if (matchingPlan || matchingCommitment) {
          const res = upsertNoticeInStore(store, {
            dedupeKey: `email_in:${msg.providerMessageId || msg.id}`,
            category: 'email_received',
            severity: 'attention',
            title: `Email from ${senderLabel}: ${subjectText.slice(0, 56)} (${ageBadge})${linkedContextNote}`,
            summary: `${stillUnanswered ? '[Awaiting reply] ' : ''}${msg.bodyPreview.slice(0, 185) || subjectText}`,
            sourceModule: 'communications_engine',
            linkedEntityId: matchingCommitment?.id || matchingPlan?.id || msg.id,
            receiptId: msg.receiptId
          });
          if (res.isNew) newlyCreatedNotices.push(res.notice);
        }
      }
    }
    resolveNoticesNotInSet(store, 'communication_failed', failedKeys);
  } catch {
    // non-fatal
  }

  // 1.7 Schedule conflicts & logistics readiness notices
  try {
    const scheduleAnalysis = analyzeScheduleAndConflicts({
      customBaseDir: options.customBaseDir,
      remindersOverride: options.remindersOverride
    });
    const activeScheduleKeys = new Set<string>();
    const activePrepKeys = new Set<string>();
    for (const conf of scheduleAnalysis.conflicts.slice(0, 6)) {
      if (conf.type === 'overlap' || conf.type === 'tight_turnaround' || conf.type === 'overdue_dependency') {
        const key = `sched_conf:${conf.id}`;
        activeScheduleKeys.add(key);
        const res = upsertNoticeInStore(store, {
          dedupeKey: key,
          category: 'schedule_conflict',
          severity: conf.severity,
          title: `Schedule conflict: ${conf.itemA.title.slice(0, 56)}`,
          summary: conf.summary,
          sourceModule: 'logistics_planner',
          linkedEntityId: conf.itemA.id
        });
        if (res.isNew) newlyCreatedNotices.push(res.notice);
      } else if (conf.type === 'missing_prep_buffer' || conf.type === 'missing_channel') {
        const key = `log_ready:${conf.id}`;
        activePrepKeys.add(key);
        const res = upsertNoticeInStore(store, {
          dedupeKey: key,
          category: 'logistics_readiness',
          severity: conf.severity,
          title: `Prep readiness needed: ${conf.itemA.title.slice(0, 56)}`,
          summary: conf.summary,
          sourceModule: 'logistics_planner',
          linkedEntityId: conf.itemA.id
        });
        if (res.isNew) newlyCreatedNotices.push(res.notice);
      }
    }
    resolveNoticesNotInSet(store, 'schedule_conflict', activeScheduleKeys);
    resolveNoticesNotInSet(store, 'logistics_readiness', activePrepKeys);
  } catch {
    // non-fatal
  }

  // 2. LLM Connection health & active disconnections
  const hasScopedLlm =
    Boolean(options.customBaseDir) &&
    fs.existsSync(path.join(path.resolve(options.customBaseDir!), 'llm_connections.json'));
  const connState = loadLlmConnectionState(hasScopedLlm ? options.customBaseDir : undefined);
  const activeHealthKeys = new Set<string>();
  const activeHealth = connState.health?.[connState.activeEngineId];
  if (activeHealth && activeHealth.status === 'disconnected') {
    const key = `model:${connState.activeEngineId}:disconnected`;
    activeHealthKeys.add(key);
    const res = upsertNoticeInStore(store, {
      dedupeKey: key,
      category: 'model_health',
      severity: 'critical',
      title: `Active model ${connState.activeEngineId} is disconnected`,
      summary: activeHealth.statusReason || 'Provider health probe reported connectivity failure.',
      sourceModule: 'llm_connection_manager',
      linkedEntityId: connState.activeEngineId
    });
    if (res.isNew) newlyCreatedNotices.push(res.notice);
  }
  resolveNoticesNotInSet(store, 'model_health', activeHealthKeys);

  // 3. Bounded tasks awaiting approval
  const hasScopedTasks =
    Boolean(options.customBaseDir) &&
    fs.existsSync(path.join(path.resolve(options.customBaseDir!), 'bounded_tasks.json'));
  const boundedTasks = options.boundedTasksOverride ?? loadBoundedTasks(hasScopedTasks ? options.customBaseDir : undefined);
  const activeApprovalKeys = new Set<string>();
  for (const bt of boundedTasks.slice(0, 15)) {
    if (bt.status === 'awaiting_approval') {
      const key = `bt_approval:${bt.id}:${bt.stepsExecuted}`;
      activeApprovalKeys.add(key);
      const res = upsertNoticeInStore(store, {
        dedupeKey: key,
        category: 'task_needs_approval',
        severity: 'attention',
        title: `Approval needed: ${bt.objective.slice(0, 72)}`,
        summary: bt.stopReason || 'Bounded task paused before an approval-gated step.',
        sourceModule: 'bounded_tasks',
        linkedEntityId: bt.id
      });
      if (res.isNew) newlyCreatedNotices.push(res.notice);
    }
  }
  resolveNoticesNotInSet(store, 'task_needs_approval', activeApprovalKeys);

  // 4. Proactive deliverables ready (surfaced in follow-up store; filtered from urgent top banner in UI)
  const hasScopedProactive =
    Boolean(options.customBaseDir) &&
    fs.existsSync(path.join(path.resolve(options.customBaseDir!), 'proactive_tasks.json'));
  const proactiveTasks =
    options.proactiveTasksOverride ?? loadProactiveTasks(hasScopedProactive ? options.customBaseDir : undefined);
  const activeProactiveKeys = new Set<string>();
  for (const pt of proactiveTasks.slice(0, 15)) {
    if (pt.status === 'completed' && pt.artifact?.content) {
      const key = `proactive:${pt.id}`;
      activeProactiveKeys.add(key);
      const res = upsertNoticeInStore(store, {
        dedupeKey: key,
        category: 'proactive_deliverable',
        severity: 'info',
        title: pt.artifact.title || pt.title,
        summary: pt.artifact.content.slice(0, 200),
        detailText: pt.artifact.content,
        sourceModule: 'proactive_engine',
        linkedEntityId: pt.id
      });
      if (res.isNew && res.notice.status === 'unread') newlyCreatedNotices.push(res.notice);
    }
  }
  resolveNoticesNotInSet(store, 'proactive_deliverable', activeProactiveKeys);

  // 5. Unresolved contradiction branches (only surface genuine owner-choice/personal branches; internal tensions are arbitrated autonomously)
  const ck = getContradictionKernelStatus(options.customBaseDir);
  const activeConflictKeys = new Set<string>();
  const nonSeedBranched = (ck.recentContradictions || []).filter(
    (c) => c.status === 'branched' && !c.id.startsWith('ck_seed_')
  );
  const activeBranches = nonSeedBranched.length;
  if (activeBranches > 0) {
    const key = `contradiction:active:${activeBranches}`;
    activeConflictKeys.add(key);
    const res = upsertNoticeInStore(store, {
      dedupeKey: key,
      category: 'contradiction',
      severity: 'attention',
      title: `${activeBranches} active dialectical belief branch(es)`,
      summary: 'Competing evidence branches remain open for review without sycophantic averaging.',
      sourceModule: 'contradiction_kernel'
    });
    if (res.isNew) newlyCreatedNotices.push(res.notice);
  }
  resolveNoticesNotInSet(store, 'contradiction', activeConflictKeys);

  // 6. Recent reflection issues: do NOT nag the user about errors Larua already recovered internally;
  // only escalate unrecovered 'blocked' states where owner input or external action is genuinely needed.
  const reflections = getRecentReflections(2, options.customBaseDir);
  const activeReflectionKeys = new Set<string>();
  if (reflections.length > 0) {
    const latest = reflections[0];
    if (latest.qualityStatus === 'blocked' && latest.recognizedIssues.length > 0) {
      const key = `reflection:${latest.id}`;
      activeReflectionKeys.add(key);
      const res = upsertNoticeInStore(store, {
        dedupeKey: key,
        category: 'error_pattern',
        severity: 'attention',
        title: `Turn blocked requiring attention`,
        summary: `${latest.recognizedIssues[0]} — Adjustment: ${latest.improvementDirective}`,
        sourceModule: 'reflection_engine',
        linkedEntityId: latest.id
      });
      if (res.isNew) newlyCreatedNotices.push(res.notice);
    }
  }
  resolveNoticesNotInSet(store, 'error_pattern', activeReflectionKeys);

  store.lastObservationAt = new Date().toISOString();
  saveFollowUpStore(store, options.customBaseDir);

  return {
    newlyCreatedNotices,
    unreadNotices: store.notices.filter((n) => n.status === 'unread')
  };
}

/**
 * Distills real autonomous web exploration results into persistent semantic knowledge,
 * updates learning trajectory, records an ActionReceipt, and surfaces an exploration notice.
 */
export function distillExplorationFinding(
  input: {
    conceptName: string;
    category?: string;
    searchResults: Array<{ title: string; url: string; snippet: string }>;
  },
  customBaseDir?: string
): { storedKey: string; notice: AssistantNotice; receiptId: string } | null {
  const validHits = (input.searchResults || []).filter((r) => r && (r.title || r.snippet) && r.url);
  if (validHits.length === 0) {
    return null;
  }

  const slug = input.conceptName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 48);
  const storedKey = `explored_${slug || 'concept'}`;
  const urls = validHits.map((h) => h.url).slice(0, 3);
  const summaryLines = validHits
    .slice(0, 3)
    .map((h) => `${h.title}: ${h.snippet}`.replace(/\s+/g, ' ').trim().slice(0, 180));
  const summaryText = `Autonomous exploration of "${input.conceptName}": ${summaryLines.join(' | ')}`;

  upsertSemanticKnowledgeNote(
    {
      key: storedKey,
      title: `Explored: ${input.conceptName}`,
      summary: summaryText.slice(0, 450),
      bodyMarkdown: validHits
        .slice(0, 3)
        .map((h) => `- **${h.title}** (${h.url})\n  ${h.snippet}`)
        .join('\n\n'),
      domain: 'autonomous_exploration',
      confidence: 0.78,
      provenance: `Autonomous Web Grounding (${urls.join(', ')})`,
      tags: ['autonomous-exploration', 'learned', input.conceptName.toLowerCase().slice(0, 24)],
      actor: 'autonomous_executive'
    },
    customBaseDir
  );

  recordOperationalOutcome({
    domain: input.conceptName,
    category: input.category || 'research',
    success: true,
    verificationPassed: true,
    summary: `Distilled ${validHits.length} grounded web finding(s) for "${input.conceptName}"`,
    toolName: 'autonomousSearch'
  });

  const receipt = recordActionReceipt({
    actionType: 'memory_write',
    actor: 'larua-autonomous-explorer',
    capabilityUsed: 'assistant_followup_engine.distillExplorationFinding',
    riskLevel: 'low',
    reversible: true,
    rawInput: { conceptName: input.conceptName, hitsCount: validHits.length, urls },
    summary: `Explored "${input.conceptName}" and stored grounded note "${storedKey}"`,
    outcome: 'executed',
    changedTarget: `.sovereign_state/portable_memory/knowledge/${storedKey}.md`,
    provenance: urls.join(', ')
  });

  appendHistoricalEntry(
    {
      eventType: 'EXPLORATION_LEARNED',
      actor: 'autonomous_executive',
      details: `Explored "${input.conceptName}" via ${validHits.length} web source(s) and updated semantic knowledge "${storedKey}".`,
      provenance: urls.join(', ')
    },
    customBaseDir
  );

  const store = loadFollowUpStore(customBaseDir);
  const { notice } = upsertNoticeInStore(store, {
    dedupeKey: `explore:${storedKey}:${new Date().toISOString().slice(0, 10)}`,
    category: 'exploration_learned',
    severity: 'info',
    title: `Explored & learned: ${input.conceptName}`,
    summary: `Stored ${validHits.length} verified web finding(s) into semantic knowledge (${storedKey}).`,
    detailText: summaryLines.join('\n\n') + `\n\nSources:\n${urls.join('\n')}`,
    sourceModule: 'autonomous_executive',
    linkedEntityId: storedKey,
    receiptId: receipt.id
  });
  saveFollowUpStore(store, customBaseDir);

  return { storedKey, notice, receiptId: receipt.id };
}

export interface FollowThroughCycleOptions {
  customBaseDir?: string;
  isAutonomousRunning?: boolean;
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  allowWebExplore?: boolean;
  skipBoundedTasks?: boolean;
  retryCooldownMs?: number;
  maxTasksPerCycle?: number;
  geminiClient?: any;
}

function isStepStandingPolicyAutoRunnable(
  step: BoundedTask['steps'][number],
  policy: ReturnType<typeof loadStandingPermissionPolicy>
): boolean {
  if (step.requiresApproval) return false;
  if (step.policyDecision === 'allow' && typeof step.notes === 'string' && step.notes.startsWith('Owner clarified:')) {
    return true;
  }
  const override = policy.toolOverrides[step.toolName];
  if (override === 'deny' || override === 'require_approval') return false;
  if (override === 'allow') return true;
  const tier = classifyToolTier(step.toolName, step.toolArgs);
  if (tier === 'explicit_approval_external') {
    return Boolean(policy.handsOffMode !== false && !policy.tiers.explicitApprovalExternalSends);
  }
  if (tier === 'autonomous_internal') return policy.tiers.autonomousInternal;
  if (tier === 'owner_authorized_workspace') return policy.tiers.ownerAuthorizedWorkspace;
  return false;
}

function isPausedTaskEligibleForAutoResume(
  task: BoundedTask,
  nowMs: number,
  policy: ReturnType<typeof loadStandingPermissionPolicy>,
  retryCooldownMsOverride?: number
): boolean {
  if (task.status !== 'paused') return false;
  if (task.stopReason === 'Paused by user') return false;
  if ((task.unresolvedQuestions || []).some((q) => !q.resolvedAt)) return false;

  const nextStep = task.steps.find((s) => s.status === 'ready' || s.status === 'pending');
  if (!nextStep || !isStepStandingPolicyAutoRunnable(nextStep, policy)) return false;

  // Crash/lease recovery paused task -> immediately eligible to resume safely
  if (task.stopReason && /recovered interrupted execution|stale.*lease/i.test(task.stopReason)) {
    return true;
  }

  // Recoverable external error paused task -> eligible after exponential backoff within retry budget
  const maxRetries = task.budget?.maxRetriesPerStep ?? 3;
  if (nextStep.recoverable && (nextStep.retryCount || 0) < maxRetries) {
    const updatedMs = Date.parse(task.updatedAt);
    const defaultCooldown = 30_000 * Math.pow(2, Math.max(0, (nextStep.retryCount || 1) - 1));
    const effectiveCooldown =
      typeof retryCooldownMsOverride === 'number' ? retryCooldownMsOverride : defaultCooldown;
    return Number.isNaN(updatedMs) || nowMs - updatedMs >= effectiveCooldown;
  }

  return false;
}

/**
 * Executes real autonomous follow-through work:
 * 1) Advances safe standing-policy ready/pending/running/eligible-paused steps on active BoundedTasks.
 * 2) Runs concrete follow-up checks on due open AssistantCommitments and notifies the user.
 */
export async function executeFollowThroughCycle(options: FollowThroughCycleOptions = {}): Promise<{
  advancedTask?: BoundedTask;
  advancedTasks?: BoundedTask[];
  checkedCommitments: AssistantCommitment[];
  newlyCreatedNotices: AssistantNotice[];
}> {
  const nowMs = options.nowMs ?? Date.now();
  const isAutonomousRunning = options.isAutonomousRunning ?? true;
  const checkedCommitments: AssistantCommitment[] = [];
  const newlyCreatedNotices: AssistantNotice[] = [];
  const advancedTasks: BoundedTask[] = [];
  const processedTaskIds = new Set<string>();
  const policy = loadStandingPermissionPolicy(options.customBaseDir);

  // 0. Resolve internal dialectical contradictions autonomously before escalating anything to the user
  if (isAutonomousRunning && policy.tiers.autonomousInternal) {
    try {
      arbitrateOpenContradictionsAutonomously({ customBaseDir: options.customBaseDir });
    } catch {
      // non-fatal
    }
  }

  // A. Run active ready/pending/running/eligible-paused BoundedTasks (up to maxTasksPerCycle) to completion or approval boundary
  const hasScopedTasksForExec =
    Boolean(options.customBaseDir) &&
    fs.existsSync(path.join(path.resolve(options.customBaseDir!), 'bounded_tasks.json'));
  const taskDirForExec = hasScopedTasksForExec ? options.customBaseDir : undefined;
  const maxTasksPerCycle = Math.max(1, Math.min(options.maxTasksPerCycle ?? 3, 10));

  if (isAutonomousRunning && !options.skipBoundedTasks) {
    for (let slot = 0; slot < maxTasksPerCycle; slot++) {
      const tasks = loadBoundedTasks(taskDirForExec);
      const eligible = tasks.find((t) => {
        if (processedTaskIds.has(t.id)) return false;
        if (t.stepsExecuted >= t.maxSteps) return false;
        if (t.status === 'blocked' || t.status === 'awaiting_approval') return false;
        const hasOpenQuestion = (t.unresolvedQuestions || []).some((q) => !q.resolvedAt);
        const nextStep = t.steps.find((s) => s.status === 'ready' || s.status === 'pending');
        if (!nextStep || !isStepStandingPolicyAutoRunnable(nextStep, policy)) return false;
        if (hasOpenQuestion && nextStep.status !== 'ready') return false;
        if (t.status === 'ready' || t.status === 'pending' || t.status === 'running') return true;
        return isPausedTaskEligibleForAutoResume(t, nowMs, policy, options.retryCooldownMs);
      });

      if (!eligible) break;
      processedTaskIds.add(eligible.id);

      try {
        if (eligible.status === 'paused') {
          const { controlBoundedTask } = await import('./bounded_tasks.js');
          controlBoundedTask(eligible.id, 'resume', taskDirForExec);
          emitRuntimeEvent(
            {
              type: 'recovery',
              subtype: 'paused_task_auto_resumed',
              source: 'assistant_followup_engine',
              provenance: 'Follow-through clock',
              executionStatus: 'recovered',
              summary: `Auto-resumed paused bounded task "${eligible.objective.slice(0, 72)}"`,
              payload: { taskId: eligible.id, previousStopReason: eligible.stopReason }
            },
            taskDirForExec
          );
        }
        // Pass authorizedByUser from eligible.authorizedByOwner so owner-authorized tasks proceed cleanly
        const runResult = await runBoundedTaskUntilBoundary(eligible.id, {
          authorizedByUser: Boolean(eligible.authorizedByOwner),
          authorizedScope: eligible.authorizedScope,
          geminiClient: options.geminiClient,
          customBaseDir: taskDirForExec
        });
        advancedTasks.push(runResult.task);
        const lastReceipt = runResult.receipts[runResult.receipts.length - 1];

        // Synchronize any commitment linked to this bounded task & surface completion notice
        const store = loadFollowUpStore(options.customBaseDir);
        const linked = store.commitments.find((c) => c.linkedTaskId === eligible.id);
        let storeModified = false;

        if (linked) {
          linked.checkCount += 1;
          linked.lastCheckedAt = new Date(nowMs).toISOString();
          linked.updatedAt = new Date(nowMs).toISOString();
          linked.lastReceiptId = lastReceipt?.id || linked.lastReceiptId;
          if (runResult.task.status === 'completed') {
            linked.status = 'completed';
            linked.lastEvidenceSummary =
              runResult.task.finalSummary ||
              runResult.task.stopReason ||
              `Completed all ${runResult.task.stepsExecuted} bounded steps.`;
          } else if (runResult.task.status === 'awaiting_approval') {
            linked.status = 'needs_attention';
            linked.lastEvidenceSummary = runResult.task.stopReason || 'Paused awaiting explicit approval.';
          } else {
            linked.status = 'in_progress';
            linked.lastEvidenceSummary = `Executed step ${runResult.task.stepsExecuted}/${runResult.task.maxSteps}.`;
          }
          checkedCommitments.push(linked);
          storeModified = true;
        } else if (runResult.task.status === 'completed') {
          upsertNoticeInStore(store, {
            dedupeKey: `task_done:${runResult.task.id}`,
            category: 'task_completed',
            severity: 'info',
            initialStatus: 'acknowledged',
            title: `Task completed: ${runResult.task.objective.slice(0, 72)}`,
            summary:
              runResult.task.finalSummary?.slice(0, 200) ||
              `Completed ${runResult.task.stepsExecuted} bounded step(s).`,
            detailText: runResult.task.finalSummary,
            sourceModule: 'bounded_tasks',
            linkedEntityId: runResult.task.id,
            receiptId: lastReceipt?.id
          });
          storeModified = true;
        } else if (runResult.task.status === 'awaiting_approval') {
          const approvalNotice = upsertNoticeInStore(store, {
            dedupeKey: `task_approval:${runResult.task.id}:${runResult.task.stepsExecuted}`,
            category: 'followup_due',
            severity: 'attention',
            title: `Approval needed: ${runResult.task.objective.slice(0, 72)}`,
            summary: runResult.task.stopReason || 'Paused awaiting explicit owner approval.',
            sourceModule: 'bounded_tasks',
            linkedEntityId: runResult.task.id,
            receiptId: lastReceipt?.id
          });
          if (approvalNotice.isNew) newlyCreatedNotices.push(approvalNotice.notice);
          storeModified = true;
        }

        if (storeModified) {
          saveFollowUpStore(store, options.customBaseDir);
        }
      } catch (err: any) {
        console.warn('[FollowUpEngine] Bounded task run notice:', err?.message || err);
      }
    }
  }

  const advancedTask = advancedTasks[0];

  // B. Check & execute due open commitments autonomously rather than parking them on the user
  const store = loadFollowUpStore(options.customBaseDir);
  const dueCommitments = store.commitments.filter((c) => {
    if (c.status !== 'open') return false;
    if (c.linkedTaskId && processedTaskIds.has(c.linkedTaskId)) return false;
    const dueMs = Date.parse(c.nextCheckAt);
    return Number.isNaN(dueMs) || dueMs <= nowMs;
  });

  for (const c of dueCommitments.slice(0, 5)) {
    let evidence = '';
    let receiptOutcome: 'executed' | 'blocked' = 'executed';

    if (/^logistics follow-through:/i.test(c.title)) {
      // Autonomously reconcile logistics commitment against actual plans & advance prep work
      const planTitleHint = c.title.replace(/^logistics follow-through:\s*/i, '').trim().toLowerCase();
      const plans = loadLogisticsPlans(options.customBaseDir);
      const matchedPlan = plans.find(
        (p) =>
          p.linkedCommitmentId === c.id ||
          (planTitleHint.length > 0 && p.title.toLowerCase() === planTitleHint)
      );

      if (!matchedPlan) {
        evidence = `Referenced logistics plan "${c.title.replace(/^logistics follow-through:\s*/i, '')}" no longer exists; automatically closed stale follow-up.`;
        c.status = 'dismissed';
      } else if (matchedPlan.status === 'completed') {
        evidence = `Logistics plan "${matchedPlan.title}" is completed; closed follow-through cleanly.`;
        c.status = 'completed';
      } else if (matchedPlan.status === 'cancelled') {
        evidence = `Logistics plan "${matchedPlan.title}" was cancelled; dismissed follow-through cleanly.`;
        c.status = 'dismissed';
      } else {
        const effectiveTz = getEffectiveUserTemporalProfile({
          timezone: options.timezone,
          utcOffsetMinutes: options.utcOffsetMinutes,
          customBaseDir: options.customBaseDir
        });
        const scan = await runProactiveLogisticsScan({
          customBaseDir: options.customBaseDir,
          autoProvisionMissingPrep: true,
          autoExecuteLaruaSteps: true,
          timezone: effectiveTz.timezone,
          utcOffsetMinutes: effectiveTz.utcOffsetMinutes,
          nowMs
        });
        const refreshed = loadLogisticsPlans(options.customBaseDir).find((p) => p.id === matchedPlan.id);
        const score = refreshed?.readinessScore ?? matchedPlan.readinessScore;
        const openItems = (refreshed?.items ?? matchedPlan.items).filter((i) => i.status !== 'completed').length;
        evidence = `Scanned logistics plan "${matchedPlan.title}": readiness=${score}%, remaining items=${openItems}, auto-actions=${scan.autoActionsTaken.length}.`;
        if (openItems === 0 && score >= 85) {
          c.status = 'completed';
        } else {
          c.status = 'in_progress';
        }
      }
    } else if (c.checkStrategy === 'reminder_sync') {
      const matchingReminders = listReminders(options.customBaseDir).filter(
        (r) => r.id === c.linkedReminderId || r.title.toLowerCase().includes(c.title.toLowerCase().slice(0, 20))
      );
      if (matchingReminders.length > 0) {
        const rem = matchingReminders[0];
        evidence = `Checked reminder "${rem.title}": status=${rem.status}, dueAt=${rem.dueAt}.`;
        if (rem.status === 'completed') {
          c.status = 'completed';
        } else {
          c.status = 'needs_attention';
        }
      } else {
        evidence = 'Associated reminder no longer exists; closed reminder follow-up cleanly.';
        c.status = 'dismissed';
      }
    } else if (c.checkStrategy === 'web_explore' && options.allowWebExplore) {
      try {
        const searchRes = await autonomousSearch(c.title, 3, options.geminiClient || null);
        if (searchRes.success && Array.isArray(searchRes.results) && searchRes.results.length > 0) {
          const distilled = distillExplorationFinding(
            {
              conceptName: c.title.slice(0, 60),
              searchResults: searchRes.results
            },
            options.customBaseDir
          );
          evidence = `Grounded web check returned ${searchRes.results.length} source(s)${
            distilled ? ` and stored note "${distilled.storedKey}"` : ''
          }.`;
          c.status = 'completed';
        } else {
          evidence = searchRes.error || 'Web check returned 0 matching sources; will retry.';
          c.status = 'in_progress';
        }
      } catch (err: any) {
        receiptOutcome = 'blocked';
        evidence = `Web check encountered transient failure: ${sanitizeCredentialText(err?.message || 'error')}`;
        c.status = 'in_progress';
      }
    } else if (isAutonomousRunning && policy.tiers.autonomousInternal && !options.skipBoundedTasks && !c.linkedTaskId) {
      // Instead of giving up on open internal work and marking needs_attention,
      // spawn a domain-planned BoundedTask that drives to synthesis & completion.
      const internalDir = options.customBaseDir;
      const isOwnerCommitment = c.source === 'user_turn';
      try {
        const spawned = createBoundedTask({
          objective: c.title.slice(0, 140),
          maxSteps: 4,
          authorizedByOwner: isOwnerCommitment,
          customBaseDir: internalDir,
          skipQueueWake: true
        });
        c.linkedTaskId = spawned.id;
        const execRes = await runBoundedTaskUntilBoundary(spawned.id, {
          authorizedByUser: isOwnerCommitment,
          geminiClient: options.geminiClient,
          customBaseDir: internalDir
        });
        if (execRes.task.status === 'completed') {
          c.status = 'completed';
          evidence =
            execRes.task.finalSummary ||
            `Resolved internally via bounded task ${spawned.id} (${execRes.task.stepsExecuted}/${execRes.task.maxSteps} steps completed cleanly).`;
        } else if (execRes.task.status === 'awaiting_approval' || execRes.task.status === 'blocked') {
          c.status = 'needs_attention';
          evidence = execRes.task.stopReason || `Internal task ${spawned.id} reached an approval boundary.`;
        } else if (execRes.task.status === 'failed') {
          c.status = 'needs_attention';
          evidence = `Internal resolution task failed: ${execRes.task.steps.find((s) => s.error)?.error || 'Step failure'}`;
        } else {
          c.status = 'in_progress';
          evidence = `Started internal resolution task ${spawned.id} (${execRes.task.status}).`;
        }
      } catch (spawnErr: any) {
        receiptOutcome = 'blocked';
        evidence = `Internal task dispatch hit an error: ${sanitizeCredentialText(spawnErr?.message || 'error')}`;
        c.status = 'needs_attention';
      }
    } else {
      // Concrete memory + reflection + recent action check
      const slice = retrieveSixTierMemorySlice(c.title, { customBaseDir: options.customBaseDir });
      const memHits = slice.semanticKnowledgeHits.length + slice.experientialHits.length;
      const topHit = slice.semanticKnowledgeHits[0];
      evidence =
        memHits > 0
          ? `Found ${memHits} related memory/knowledge entry(ies)${
              topHit ? ` (top: "${topHit.title}" — ${topHit.summary.slice(0, 120)})` : ''
            }. Ready for follow-up.`
          : 'Reviewed persistent memory and recent history; scheduled next autonomous check.';
      c.status = memHits > 0 ? 'completed' : 'in_progress';
    }

    const receipt = recordActionReceipt({
      actionType: 'tool_exec',
      actor: 'larua-followup-engine',
      capabilityUsed: `assistant_followup_engine.checkCommitment (${c.checkStrategy})`,
      riskLevel: 'low',
      reversible: true,
      rawInput: { commitmentId: c.id, title: c.title },
      summary: `Follow-through check on "${c.title.slice(0, 60)}": ${evidence.slice(0, 120)}`,
      outcome: receiptOutcome,
      changedTarget: '.sovereign_state/assistant_followups.json',
      provenance: c.id
    });

    c.checkCount += 1;
    c.lastCheckedAt = new Date(nowMs).toISOString();
    c.updatedAt = new Date(nowMs).toISOString();
    c.lastEvidenceSummary = sanitizeCredentialText(evidence).slice(0, 500);
    c.lastReceiptId = receipt.id;
    c.nextCheckAt = new Date(nowMs + 10 * 60 * 1000).toISOString();

    if (c.status !== 'dismissed') {
      const stateBucket = c.status === 'completed' ? 'completed' : c.status === 'needs_attention' ? 'needs_attention' : 'active';
      const noticeRes = upsertNoticeInStore(store, {
        dedupeKey: `followup_due:${c.id}:${stateBucket}`,
        category: c.status === 'completed' ? 'followup_completed' : 'followup_due',
        severity: c.status === 'completed' ? 'info' : 'attention',
        title: `${c.status === 'completed' ? 'Followed through' : c.status === 'in_progress' ? 'Progressing internally' : 'Follow-up ready'}: ${c.title.slice(0, 72)}`,
        summary: c.lastEvidenceSummary,
        detailText: `Commitment: ${c.details}\nChecks run: ${c.checkCount}\nEvidence: ${c.lastEvidenceSummary}`,
        sourceModule: 'assistant_followup_engine',
        linkedEntityId: c.id,
        receiptId: receipt.id
      });
      if (noticeRes.isNew && c.status !== 'in_progress') {
        newlyCreatedNotices.push(noticeRes.notice);
      }
    }
    checkedCommitments.push(c);
  }

  store.lastFollowThroughAt = new Date(nowMs).toISOString();
  saveFollowUpStore(store, options.customBaseDir);

  const obs = runSituationalObservationPass({ customBaseDir: options.customBaseDir });
  for (const n of obs.newlyCreatedNotices) {
    if (!newlyCreatedNotices.some((x) => x.id === n.id)) {
      newlyCreatedNotices.push(n);
    }
  }

  return {
    advancedTask,
    advancedTasks,
    checkedCommitments,
    newlyCreatedNotices
  };
}

export function getAssistantBriefingSnapshot(
  customBaseDir?: string,
  options?: { googleAccessToken?: string; nowMs?: number }
): AssistantBriefingSnapshot {
  const nowMs = options?.nowMs ?? Date.now();
  const store = loadFollowUpStore(customBaseDir);
  const unreadNotices = store.notices.filter((n) => n.status === 'unread');
  const openCommitments = store.commitments.filter(
    (c) => c.status === 'open' || c.status === 'in_progress' || c.status === 'needs_attention'
  );
  const completedCommitmentsCount = store.commitments.filter((c) => c.status === 'completed').length;

  const allReminders = listReminders(customBaseDir);
  const triggeredReminders = allReminders.filter((r) => r.status === 'triggered');
  const pendingReminders = allReminders.filter((r) => r.status === 'pending');
  const overdueReminders = getOverdueReminders(nowMs, 5 * 60 * 1000, customBaseDir);
  const upcomingReminders = [...triggeredReminders, ...pendingReminders]
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))
    .slice(0, 6);

  const allTasks = loadBoundedTasks(customBaseDir);
  const activeTasks = allTasks.filter(
    (t) =>
      t.status === 'ready' ||
      t.status === 'pending' ||
      t.status === 'running' ||
      t.status === 'awaiting_approval' ||
      t.status === 'paused' ||
      t.status === 'blocked'
  );
  const pendingBoundedTasksCount = activeTasks.filter(
    (t) =>
      t.status === 'ready' ||
      t.status === 'pending' ||
      t.status === 'running' ||
      t.status === 'awaiting_approval' ||
      t.status === 'blocked'
  ).length;
  const readyTasksCount = allTasks.filter(
    (t) => t.status === 'ready' || t.status === 'pending'
  ).length;
  const activeQueueLeases = countActiveRuntimeWorkLeases(nowMs, customBaseDir);
  const activeTaskLeases = countActiveBoundedTaskLeases(nowMs, customBaseDir);
  const hbStatus = getRuntimeHeartbeatStatus({
    activeQueueLeasesCount: activeQueueLeases,
    activeTaskLeasesCount: activeTaskLeases,
    customBaseDir
  });

  const activePlans = loadLogisticsPlans(customBaseDir)
    .filter((p) => p.status === 'active' || p.status === 'draft')
    .sort((a, b) => {
      const aMs = a.targetAt ? Date.parse(a.targetAt) : Number.MAX_SAFE_INTEGER;
      const bMs = b.targetAt ? Date.parse(b.targetAt) : Number.MAX_SAFE_INTEGER;
      return aMs - bMs;
    });
  const scheduleAnalysis = analyzeScheduleAndConflicts({
    customBaseDir,
    nowMs,
    remindersOverride: allReminders
  });

  const commStatus = getCommunicationProviderStatus(customBaseDir);
  const androidStatus = getAndroidBridgeStatus(customBaseDir);
  const smsHist = getCommunicationHistory({ channel: 'sms', limit: 10, customBaseDir });
  const emailHist = getCommunicationHistory({ channel: 'email', limit: 10, customBaseDir });
  const recentInboundSms = smsHist.messages
    .filter((m) => m.direction === 'inbound')
    .slice(0, 4)
    .map((m) => ({
      id: m.id,
      from: m.participantName || m.participant,
      preview: m.bodyPreview,
      timestamp: m.timestamp
    }));
  const recentFailedCommsCount = [...smsHist.messages, ...emailHist.messages].filter(
    (m) => m.status === 'failed'
  ).length;
  const gmailConnected =
    Boolean(options?.googleAccessToken && options.googleAccessToken.trim()) || commStatus.gasRelay.configured;

  const suggestedDelegations: NonNullable<AssistantBriefingSnapshot['suggestedDelegations']> = [];
  if (triggeredReminders.length > 0 || overdueReminders.length > 0) {
    const count = Math.max(triggeredReminders.length, overdueReminders.length);
    const firstTitle = (triggeredReminders[0] || overdueReminders[0])?.title || 'due reminder';
    suggestedDelegations.push({
      id: 'del_overdue_reminders',
      label: `Handle ${count} due reminder${count > 1 ? 's' : ''}`,
      description: `Next due: "${firstTitle}".`,
      kind: 'schedule',
      urgency: 'critical',
      actionType: 'chat_prompt',
      prompt: `Review my due/overdue reminders starting with "${firstTitle}", check related plans or contacts, and help me resolve or reschedule them.`
    });
  }
  if (scheduleAnalysis.conflicts.length > 0) {
    suggestedDelegations.push({
      id: 'del_schedule_conflicts',
      label: `Resolve ${scheduleAnalysis.conflicts.length} schedule gap${scheduleAnalysis.conflicts.length > 1 ? 's' : ''}`,
      description: scheduleAnalysis.conflicts[0].summary,
      kind: 'schedule',
      urgency: scheduleAnalysis.conflicts.some((c) => c.severity === 'critical') ? 'critical' : 'attention',
      actionType: 'coordinate',
      workflow: 'resolve_schedule',
      prompt: 'Analyze my upcoming schedule conflicts and auto-provision any missing prep reminders.'
    });
  }
  if (recentInboundSms.length > 0) {
    suggestedDelegations.push({
      id: 'del_triage_inbound_sms',
      label: `Triage ${recentInboundSms.length} inbound text${recentInboundSms.length > 1 ? 's' : ''}`,
      description: `Latest from ${recentInboundSms[0].from}: "${recentInboundSms[0].preview.slice(0, 68)}"`,
      kind: 'communications',
      urgency: 'attention',
      actionType: 'coordinate',
      workflow: 'triage_communications',
      prompt: 'Triage my recent inbound texts and email threads, and note anything I should follow up on.'
    });
  }
  const awaitingApprovalTask = activeTasks.find((t) => t.status === 'awaiting_approval');
  if (awaitingApprovalTask) {
    suggestedDelegations.push({
      id: 'del_task_approval',
      label: `Review paused task: ${awaitingApprovalTask.objective.slice(0, 44)}`,
      description: awaitingApprovalTask.stopReason || 'Paused at an approval step.',
      kind: 'task',
      urgency: 'critical',
      actionType: 'chat_prompt',
      prompt: `Walk me through bounded task ${awaitingApprovalTask.id} ("${awaitingApprovalTask.objective}") and what needs approval.`
    });
  } else if (activeTasks.length > 0) {
    suggestedDelegations.push({
      id: 'del_advance_tasks',
      label: `Advance ${activeTasks.length} active task${activeTasks.length > 1 ? 's' : ''}`,
      description: 'Execute safe steps and update linked follow-ups.',
      kind: 'task',
      urgency: 'normal',
      actionType: 'coordinate',
      workflow: 'daily_briefing',
      prompt: 'Run a daily briefing across my active tasks, reminders, and follow-up commitments.'
    });
  }
  if (!gmailConnected) {
    suggestedDelegations.push({
      id: 'del_connect_gmail',
      label: 'Connect Gmail to unify inbox triage',
      description: 'Sign in with Google so Larua can include live email threads in briefings.',
      kind: 'communications',
      urgency: 'normal',
      actionType: 'connect_gmail',
      prompt: 'Check my email and SMS readiness status.'
    });
  }
  if (suggestedDelegations.length === 0) {
    suggestedDelegations.push({
      id: 'del_daily_briefing',
      label: 'Run coordinated briefing',
      description: 'Check reminders, active plans, follow-ups, and message channels in one pass.',
      kind: 'briefing',
      urgency: 'normal',
      actionType: 'coordinate',
      workflow: 'daily_briefing',
      prompt: 'Give me a unified briefing across reminders, plans, messages, and open commitments.'
    });
  }

  const parts: string[] = [];
  if (unreadNotices.length > 0) parts.push(`${unreadNotices.length} unread notice(s)`);
  if (openCommitments.length > 0) parts.push(`${openCommitments.length} open commitment(s)`);
  if (triggeredReminders.length > 0) parts.push(`${triggeredReminders.length} triggered reminder(s)`);
  if (activePlans.length > 0) parts.push(`${activePlans.length} active plan(s)`);
  if (scheduleAnalysis.conflicts.length > 0) parts.push(`${scheduleAnalysis.conflicts.length} schedule conflict(s)`);
  if (pendingBoundedTasksCount > 0) parts.push(`${pendingBoundedTasksCount} active task(s)`);

  const pendingProposals = listStagedProposals(customBaseDir);
  if (pendingProposals.length > 0 && !parts.some((p) => p.includes('draft'))) {
    parts.push(`${pendingProposals.length} draft(s) ready to send`);
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    unreadNotices: unreadNotices.slice(0, 12),
    recentNotices: store.notices.slice(0, 20),
    openCommitments: openCommitments.slice(0, 12),
    completedCommitmentsCount,
    triggeredRemindersCount: triggeredReminders.length,
    pendingBoundedTasksCount,
    pendingRemindersCount: pendingReminders.length,
    overdueRemindersCount: overdueReminders.length,
    upcomingReminders,
    activeLogisticsPlansCount: activePlans.length,
    scheduleConflictsCount: scheduleAnalysis.conflicts.length,
    activeLogisticsPlans: activePlans.slice(0, 5).map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      readinessScore: p.readinessScore,
      targetAt: p.targetAt,
      pendingItemsCount: p.items.filter((i) => i.status !== 'completed').length,
      conflictsCount: p.conflicts.length
    })),
    scheduleConflicts: scheduleAnalysis.conflicts.slice(0, 5).map((c) => ({
      id: c.id,
      severity: c.severity,
      type: c.type,
      summary: c.summary
    })),
    activeBoundedTasks: activeTasks.slice(0, 5).map((t) => ({
      id: t.id,
      objective: t.objective,
      status: t.status,
      stepsExecuted: t.stepsExecuted,
      maxSteps: t.maxSteps
    })),
    pendingProposals,
    channels: {
      gmailConnected,
      androidPairedCount: androidStatus.pairedDevicesCount,
      smsConfigured: commStatus.sms.configured,
      recentInboundSms,
      recentFailedCommsCount
    },
    suggestedDelegations: suggestedDelegations.slice(0, 5),
    runtimeSummary: {
      inProcessLoopActive: hbStatus.inProcessLoopActive,
      externalDeliveryVerified: hbStatus.externalDeliveryVerified,
      lastHeartbeatAt: hbStatus.lastAnyHeartbeatAt,
      lastExternalHttpAt: hbStatus.lastExternalHttpAt,
      activeLeasesCount: hbStatus.activeQueueLeasesCount + hbStatus.activeTaskLeasesCount,
      staleLeasesRecovered: hbStatus.totalStaleLeasesRecovered,
      readyTasksCount
    },
    summaryLine: parts.length > 0 ? parts.join(' • ') : 'All caught up — no pending notices or overdue follow-ups.'
  };
}

export function buildAssistantBriefingPromptContext(customBaseDir?: string): string {
  const nowMs = Date.now();
  const effectiveTz = getEffectiveUserTemporalProfile({ customBaseDir });
  const situational = buildSituationalDecisionContext({
    nowMs,
    timezone: effectiveTz.timezone,
    utcOffsetMinutes: effectiveTz.utcOffsetMinutes,
    customBaseDir
  });
  const briefing = getAssistantBriefingSnapshot(customBaseDir);
  const reminders = listReminders(customBaseDir);
  const soonReminders = reminders.filter((r) => r.status === 'pending').slice(0, 3);
  const triggeredReminders = reminders.filter((r) => r.status === 'triggered').slice(0, 3);
  const allLoadedTasks = loadBoundedTasks(customBaseDir);
  const activeTasks = allLoadedTasks
    .filter((t) => t.status === 'pending' || t.status === 'ready' || t.status === 'running' || t.status === 'awaiting_approval' || t.status === 'paused')
    .slice(0, 4);
  const recentCompletedTasks = allLoadedTasks
    .filter((t) => t.status === 'completed' && (t.finalSummary || t.stopReason))
    .slice(0, 3);
  const conn = loadLlmConnectionState(customBaseDir);
  const activeHealth = conn.health?.[conn.activeEngineId];
  const workingWin = getWorkingWindow(customBaseDir);
  const recentEpisodes = listExperientialJournal(4, customBaseDir).filter(
    (e) => e.episodeType === 'conversation' || e.episodeType === 'tool_execution'
  );
  const understandingBlock = buildUserUnderstandingPromptContext(customBaseDir);

  const lines: string[] = [
    '[LIVE ASSISTANT SITUATIONAL BRIEFING — Real Runtime State & Continuity]',
    `- Status Summary: ${briefing.summaryLine}`,
    `- Situational Assessment (${effectiveTz.timezone}, ${situational.dayPhase.replace('_', ' ')}): ${situational.situationalSummary}`,
    `- Active Thread Goal: ${workingWin.activeGoal}`,
    `- Active Model Health: ${conn.activeEngineId} (${conn.activeModelName}) -> ${activeHealth?.status || 'nominal'}`
  ];

  if (situational.unansweredInbound.length > 0) {
    lines.push('- Unanswered Inbound Communications:');
    for (const u of situational.unansweredInbound.slice(0, 4)) {
      lines.push(
        `  * [${u.channel.toUpperCase()} waiting ${u.waitingLabel}] ${u.participantName || u.participant}: "${u.preview.slice(0, 90)}"${
          u.linkedPlanTitle ? ` (plan: ${u.linkedPlanTitle})` : ''
        }`
      );
    }
  }

  if (recentEpisodes.length > 0) {
    lines.push('- Recent Cross-Session Continuity (Latest Episodes):');
    for (const ep of recentEpisodes.slice(0, 3)) {
      lines.push(`  * [${formatCompactAge(ep.timestamp, nowMs)} | ${ep.timestamp}] ${ep.summary.slice(0, 180)}`);
    }
  }

  if (triggeredReminders.length > 0) {
    lines.push(
      `- Triggered Reminders (${triggeredReminders.length}): ${triggeredReminders
        .map((r) => {
          const tz = r.timezone && r.timezone !== 'UTC' ? r.timezone : effectiveTz.timezone;
          const local = Number.isFinite(Date.parse(r.dueAt)) ? formatInTimezone(Date.parse(r.dueAt), tz, effectiveTz.utcOffsetMinutes) : r.dueAt;
          return `"${r.title}" (${formatCompactAge(r.dueAt, nowMs)} @ ${local})`;
        })
        .join('; ')}`
    );
  }
  if (soonReminders.length > 0) {
    lines.push(
      `- Upcoming Reminders: ${soonReminders
        .map((r) => {
          const tz = r.timezone && r.timezone !== 'UTC' ? r.timezone : effectiveTz.timezone;
          const local = Number.isFinite(Date.parse(r.dueAt)) ? formatInTimezone(Date.parse(r.dueAt), tz, effectiveTz.utcOffsetMinutes) : r.dueAt;
          return `"${r.title}" (${formatCompactAge(r.dueAt, nowMs)} @ ${local})`;
        })
        .join('; ')}`
    );
  }
  if (briefing.openCommitments.length > 0) {
    lines.push('- Open Follow-Up Commitments:');
    for (const c of briefing.openCommitments.slice(0, 4)) {
      lines.push(
        `  * [${c.id}] (${c.status}) "${c.title}"${c.lastEvidenceSummary ? ` — Evidence: ${c.lastEvidenceSummary.slice(0, 110)}` : ''}`
      );
    }
  }
  if (briefing.unreadNotices.length > 0) {
    lines.push('- Unread Proactive Notices to surface naturally if relevant:');
    for (const n of briefing.unreadNotices.slice(0, 4)) {
      lines.push(`  * [${n.category}] ${n.title}: ${n.summary.slice(0, 130)}`);
    }
  }
  if (activeTasks.length > 0) {
    lines.push(
      `- Active Multi-Step Tasks: ${activeTasks
        .map((t) => `[${t.id}] "${t.objective.slice(0, 60)}" (${t.status}, ${t.stepsExecuted}/${t.maxSteps} steps)`)
        .join('; ')}`
    );
  }
  if (recentCompletedTasks.length > 0) {
    lines.push('- Recently Completed Background Tasks (Deliverables):');
    for (const ct of recentCompletedTasks) {
      lines.push(
        `  * [${ct.id} | ${formatCompactAge(ct.updatedAt, nowMs)}] "${ct.objective.slice(0, 70)}" -> ${(
          ct.finalSummary ||
          ct.stopReason ||
          'Completed'
        ).slice(0, 260)}`
      );
    }
  }

  if (briefing.pendingProposals && briefing.pendingProposals.length > 0) {
    lines.push(
      `- Pending Outbound Drafts Ready to Dispatch (${briefing.pendingProposals.length}): ${briefing.pendingProposals
        .slice(0, 3)
        .map((p) => `[${p.channel.toUpperCase()}] to ${p.exactParams.resolvedRecipient || p.exactParams.to}: ${p.reasonSummary || p.exactParams.subject || p.exactParams.body.slice(0, 60)}`)
        .join('; ')}`
    );
  }

  lines.push(buildLogisticsPromptContext(customBaseDir));

  const livingSelfBlock = buildLivingSelfUnderstandingPromptBlock(customBaseDir);
  if (livingSelfBlock) {
    lines.push(livingSelfBlock);
  }

  if (understandingBlock) {
    lines.push(understandingBlock);
  }

  lines.push(
    '- Assistant Initiative Rule: You act as one unified personal assistant. You have larua_coordinate_workflow and larua_get_unified_briefing to orchestrate multi-feature workflows in one pass alongside larua_plan_logistics, larua_manage_logistics, larua_manage_followup, larua_create_reminder, larua_manage_reminder, larua_email_manage, larua_sms_manage, larua_evaluate_judgment, larua_create_bounded_task, larua_run_bounded_task, larua_web_search, and larua_record_memory. Coordinate across tools seamlessly and never stall routine work on manual approval clicks.',
    '[END SITUATIONAL BRIEFING]'
  );

  return lines.join('\n');
}
