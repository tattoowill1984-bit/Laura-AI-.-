import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AssistantBriefingSnapshot,
  AssistantSuggestedDelegation,
  ActionReceipt,
  AuthorizationScope,
  OutboundApprovalProposal
} from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { evaluateToolExecutionPolicy } from './permission_policy_evaluator.js';
import { listReminders, getOverdueReminders, parseNaturalLanguageReminder, createReminder } from './reminders_engine.js';
import {
  loadLogisticsPlans,
  analyzeScheduleAndConflicts,
  createLogisticsPlan,
  runProactiveLogisticsScan,
  buildLogisticsReadinessBrief
} from './logistics_planner.js';
import { loadBoundedTasks, createBoundedTask, runBoundedTaskUntilBoundary } from './bounded_tasks.js';
import {
  getCommunicationProviderStatus,
  getCommunicationHistory,
  findContacts,
  listOrSearchEmails,
  listStagedProposals,
  runProactiveInboundTriage,
  syncGmailInboxBackground,
  buildScopedCommunicationContext,
  draftOrSendEmail,
  sendSmsMessage
} from './communications_engine.js';
import { getAndroidBridgeStatus } from './android_companion_bridge.js';
import { searchMemories, recordUnifiedMemory, searchUnifiedAndCenturyMemories } from './larua_memory_engine.js';
import { remember } from './unified_memory_service.js';
import { loadFollowUpStore, createCommitment } from './assistant_followup_engine.js';
import { getEffectiveUserTemporalProfile } from './temporal_context.js';

export type CoordinatedWorkflowType =
  | 'auto'
  | 'daily_briefing'
  | 'triage_communications'
  | 'resolve_schedule'
  | 'synthesize_deliverable'
  | 'coordinate_goal';

export interface CoordinatedGoalInput {
  workflow?: CoordinatedWorkflowType;
  goal?: string;
  targetAt?: string;
  timezone?: string;
  utcOffsetMinutes?: number;
  participants?: string[];
  channel?: 'auto' | 'email' | 'sms';
  rememberFact?: string;
  recipient?: string;
  messageSubject?: string;
  messageBody?: string;
  createBoundedTaskIfComplex?: boolean;
}

export interface CoordinatedActionItem {
  label: string;
  category: 'reminder' | 'logistics' | 'memory' | 'email' | 'sms' | 'task' | 'followup' | 'web';
  detail?: string;
  receiptId?: string;
}

export interface SynthesizedDeliverable {
  title: string;
  format: 'brief' | 'reply_package' | 'project_plan' | 'research_memo';
  executiveSummary: string;
  sections: Array<{ heading: string; content: string }>;
  readyToUseDraft: string;
  workspaceRefs: Array<{ path: string; matchedTerms: string[]; excerpt: string }>;
  memoryRefs: Array<{ key: string; content: string }>;
  nextActions: string[];
  generatedAt: string;
}

export interface CoordinatedGoalResult {
  success: boolean;
  workflow: Exclude<CoordinatedWorkflowType, 'auto'>;
  summary: string;
  coordinatedActions: CoordinatedActionItem[];
  briefing: AssistantBriefingSnapshot;
  createdReminder?: any;
  createdPlan?: any;
  logisticsBrief?: any;
  emailMatches?: Array<{ id?: string; threadId?: string; subject?: string; from?: string; snippet?: string; date?: string }>;
  recentSms?: Array<{ id: string; direction: string; to: string; from?: string; bodyPreview: string; status: string; timestamp: string }>;
  contactsResolved?: Array<{ id: string; name: string; email?: string; phone?: string }>;
  memoriesFound?: Array<{ key: string; content: string }>;
  savedMemory?: { key: string; content: string } | null;
  createdCommitment?: any;
  boundedTask?: any;
  deliverable?: SynthesizedDeliverable;
  pendingOutboundProposal?: OutboundApprovalProposal;
  notes: string[];
  receiptId: string;
}

export function buildUnifiedCoordinatorBriefing(options: {
  customBaseDir?: string;
  googleAccessToken?: string;
  nowMs?: number;
} = {}): AssistantBriefingSnapshot {
  const nowMs = options.nowMs ?? Date.now();
  const customBaseDir = options.customBaseDir;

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

  const allPlans = loadLogisticsPlans(customBaseDir);
  const activePlans = allPlans
    .filter((p) => p.status === 'active' || p.status === 'draft')
    .sort((a, b) => {
      const aMs = a.targetAt ? Date.parse(a.targetAt) : Number.MAX_SAFE_INTEGER;
      const bMs = b.targetAt ? Date.parse(b.targetAt) : Number.MAX_SAFE_INTEGER;
      return aMs - bMs;
    });

  const scheduleAnalysis = analyzeScheduleAndConflicts({
    customBaseDir,
    nowMs
  });

  const allTasks = loadBoundedTasks(customBaseDir);
  const activeTasks = allTasks.filter(
    (t) =>
      t.status === 'pending' ||
      t.status === 'running' ||
      t.status === 'awaiting_approval' ||
      t.status === 'paused'
  );

  const commStatus = getCommunicationProviderStatus(customBaseDir);
  const androidStatus = getAndroidBridgeStatus(customBaseDir);
  const recentSmsHistory = getCommunicationHistory({
    channel: 'sms',
    limit: 12,
    customBaseDir
  });
  const recentEmailHistory = getCommunicationHistory({
    channel: 'email',
    limit: 12,
    customBaseDir
  });
  const recentInboundSms = recentSmsHistory.messages
    .filter((l) => l.direction === 'inbound')
    .slice(0, 4)
    .map((l) => ({
      id: l.id,
      from: l.participantName || l.participant,
      preview: l.bodyPreview,
      timestamp: l.timestamp
    }));
  const recentFailedCommsCount = [...recentSmsHistory.messages, ...recentEmailHistory.messages].filter(
    (l) => l.status === 'failed'
  ).length;

  const gmailConnected = Boolean(options.googleAccessToken && options.googleAccessToken.trim()) || commStatus.gasRelay.configured;

  // Synthesize concrete, state-driven delegations the user can hand off to Larua in one click
  const suggestedDelegations: AssistantSuggestedDelegation[] = [];

  if (triggeredReminders.length > 0 || overdueReminders.length > 0) {
    const count = Math.max(triggeredReminders.length, overdueReminders.length);
    const firstTitle = (triggeredReminders[0] || overdueReminders[0])?.title || 'due reminder';
    suggestedDelegations.push({
      id: 'del_overdue_reminders',
      label: `Handle ${count} due reminder${count > 1 ? 's' : ''}`,
      description: `Next due: "${firstTitle}". Let Larua review context, update plans, or reschedule.`,
      kind: 'schedule',
      urgency: 'critical',
      actionType: 'chat_prompt',
      prompt: `Review my due/overdue reminders starting with "${firstTitle}", check related plans or contacts, and help me resolve or reschedule them.`
    });
  }

  if (scheduleAnalysis.conflicts.length > 0) {
    suggestedDelegations.push({
      id: 'del_schedule_conflicts',
      label: `Resolve ${scheduleAnalysis.conflicts.length} schedule/readiness gap${scheduleAnalysis.conflicts.length > 1 ? 's' : ''}`,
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
      label: `Triage ${recentInboundSms.length} recent inbound text${recentInboundSms.length > 1 ? 's' : ''}`,
      description: `Latest from ${recentInboundSms[0].from}: "${recentInboundSms[0].preview.slice(0, 72)}"`,
      kind: 'communications',
      urgency: 'attention',
      actionType: 'coordinate',
      workflow: 'triage_communications',
      prompt: 'Triage my recent inbound texts and email threads, and note anything I should follow up on.'
    });
  }

  const awaitingApprovalTasks = activeTasks.filter((t) => t.status === 'awaiting_approval');
  if (awaitingApprovalTasks.length > 0) {
    suggestedDelegations.push({
      id: 'del_task_approval',
      label: `Review paused task: ${awaitingApprovalTasks[0].objective.slice(0, 46)}`,
      description: awaitingApprovalTasks[0].stopReason || 'Waiting on approval boundary to finish remaining steps.',
      kind: 'task',
      urgency: 'critical',
      actionType: 'chat_prompt',
      prompt: `Walk me through bounded task ${awaitingApprovalTasks[0].id} ("${awaitingApprovalTasks[0].objective}") and what needs approval to finish.`
    });
  } else if (activeTasks.length > 0) {
    suggestedDelegations.push({
      id: 'del_advance_tasks',
      label: `Advance ${activeTasks.length} active task${activeTasks.length > 1 ? 's' : ''}`,
      description: `Run safe steps and update linked follow-up commitments.`,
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
      label: 'Connect Gmail to include inbox in briefings',
      description: 'Sign in with Google so Larua can check threads alongside reminders, plans, and texts.',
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
  if (activeTasks.length > 0) parts.push(`${activeTasks.length} active task(s)`);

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
    pendingBoundedTasksCount: activeTasks.filter(
      (t) => t.status === 'pending' || t.status === 'running' || t.status === 'awaiting_approval'
    ).length,
    pendingRemindersCount: pendingReminders.length,
    overdueRemindersCount: overdueReminders.length,
    upcomingReminders,
    activeLogisticsPlansCount: activePlans.length,
    scheduleConflictsCount: scheduleAnalysis.conflicts.length,
    activeLogisticsPlans: activePlans.slice(0, 5).map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      targetAt: p.targetAt,
      readinessScore: p.readinessScore,
      pendingItemsCount: p.items.filter((i) => i.status !== 'completed').length,
      conflictsCount: p.conflicts.length
    })),
    scheduleConflicts: scheduleAnalysis.conflicts.slice(0, 5).map((c) => ({
      id: c.id,
      type: c.type,
      severity: c.severity,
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
    summaryLine: parts.length > 0 ? parts.join(' • ') : 'All caught up — no pending notices or overdue follow-ups.'
  };
}

function inferWorkflowFromInput(input: CoordinatedGoalInput): Exclude<CoordinatedWorkflowType, 'auto'> {
  if (input.workflow && input.workflow !== 'auto') {
    return input.workflow;
  }
  const goal = (input.goal || '').toLowerCase();
  if (/\b(briefing|catch\s+me\s+up|daily\s+(?:brief|summary|run|overview)|morning\s+brief|everything\s+on\s+my\s+plate|status\s+across)\b/i.test(goal)) {
    return 'daily_briefing';
  }
  if (/\b(triage|check\s+(?:all\s+)?(?:my\s+)?(?:messages|comms|inbox|emails?\s+and\s+texts?)|unread\s+messages?)\b/i.test(goal)) {
    return 'triage_communications';
  }
  if (/\b(resolve\s+(?:schedule|conflicts?)|auto[- ]?prep|scan\s+(?:schedule|logistics)|buffer\s+conflicts?)\b/i.test(goal)) {
    return 'resolve_schedule';
  }
  if (/\b(deliverable|package|cross[- ]?reference|synthesize|memo|executive\s+brief|project\s+report|ready[- ]?to[- ]?use)\b/i.test(goal)) {
    return 'synthesize_deliverable';
  }
  return goal.trim() ? 'coordinate_goal' : 'daily_briefing';
}

const WORKSPACE_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.sovereign_state',
  '.aistudio',
  'android_companion'
]);
const WORKSPACE_TEXT_EXTS = new Set(['.md', '.txt', '.ts', '.tsx', '.js', '.mjs', '.json']);
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'about', 'your', 'have',
  'will', 'need', 'make', 'draft', 'write', 'create', 'build', 'please', 'cross', 'reference',
  'package', 'deliverable', 'notes', 'project', 'workspace', 'files', 'memo', 'brief', 'report'
]);

function extractSearchTerms(query: string): string[] {
  const words = query
    .toLowerCase()
    .replace(/[^a-z0-9_\-\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return Array.from(new Set(words)).slice(0, 8);
}

function redactInlineSecrets(raw: string): string {
  return raw
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_\-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAIza[0-9A-Za-z_\-]{20,}\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/\b\d{8,12}:[A-Za-z0-9_\-]{25,}\b/g, '[REDACTED_BOT_TOKEN]');
}

function scanWorkspaceForRelevantNotes(
  query: string,
  customRoot?: string,
  maxMatches = 5
): Array<{ path: string; matchedTerms: string[]; excerpt: string }> {
  const terms = extractSearchTerms(query);
  if (terms.length === 0) return [];
  const rootDir = customRoot ? path.resolve(customRoot) : process.cwd();
  if (!fs.existsSync(rootDir)) return [];

  const scored: Array<{ path: string; score: number; matchedTerms: string[]; excerpt: string }> = [];
  let filesScanned = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > 3 || filesScanned >= 120) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (filesScanned >= 120) break;
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!WORKSPACE_SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
          walk(fullPath, depth + 1);
        }
        continue;
      }
      const lower = ent.name.toLowerCase();
      if (lower === '.env' || (lower.startsWith('.env.') && !lower.endsWith('.example'))) continue;
      if (/\.(?:pem|key|p12|pfx|db|sqlite)$/.test(lower)) continue;
      if (!WORKSPACE_TEXT_EXTS.has(path.extname(lower))) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > 160_000) continue;
      filesScanned += 1;
      let content = '';
      try {
        content = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      const hay = `${relPath.toLowerCase()}\n${content.toLowerCase()}`;
      const matchedTerms = terms.filter((t) => hay.includes(t));
      if (matchedTerms.length === 0) continue;

      const firstTerm = matchedTerms[0];
      const idx = content.toLowerCase().indexOf(firstTerm);
      const start = Math.max(0, idx - 60);
      const rawExcerpt = content.slice(start, start + 240).replace(/\s+/g, ' ').trim();
      const score =
        matchedTerms.length * 2 +
        (lower.endsWith('.md') || lower.endsWith('.txt') ? 2 : 0) +
        (terms.some((t) => relPath.toLowerCase().includes(t)) ? 3 : 0);

      scored.push({
        path: relPath,
        score,
        matchedTerms,
        excerpt: redactInlineSecrets(rawExcerpt)
      });
    }
  };

  walk(rootDir, 0);
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, maxMatches)
    .map(({ path: p, matchedTerms, excerpt }) => ({ path: p, matchedTerms, excerpt }));
}

export async function executeCoordinatedGoal(
  input: CoordinatedGoalInput = {},
  context: {
    customBaseDir?: string;
    customRoot?: string;
    googleAccessToken?: string;
    authorizedByUser?: boolean;
    autoSend?: boolean;
    authorizedScope?: AuthorizationScope;
    confirmedFinancialCommitment?: boolean;
    source?: string;
    history?: Array<{ role: string; content: string }>;
  } = {}
): Promise<CoordinatedGoalResult> {
  const customBaseDir = context.customBaseDir;
  const workflow = inferWorkflowFromInput(input);
  const effectiveTz = getEffectiveUserTemporalProfile({
    timezone: input.timezone,
    utcOffsetMinutes: input.utcOffsetMinutes,
    customBaseDir
  });
  const timezone = effectiveTz.timezone;
  const utcOffsetMinutes = effectiveTz.utcOffsetMinutes;
  const goal = (input.goal || '').trim();
  const coordinatedActions: CoordinatedActionItem[] = [];
  const notes: string[] = [];

  let createdReminder: any;
  let createdPlan: any;
  let logisticsBrief: any;
  let emailMatches: CoordinatedGoalResult['emailMatches'];
  let recentSms: CoordinatedGoalResult['recentSms'];
  let contactsResolved: CoordinatedGoalResult['contactsResolved'];
  let memoriesFound: CoordinatedGoalResult['memoriesFound'];
  let savedMemory: CoordinatedGoalResult['savedMemory'] = null;
  let createdCommitment: any;
  let boundedTask: any;
  let pendingOutboundProposal: OutboundApprovalProposal | undefined;

  // 1. Optional Memory Capture + Contextual Memory Recall
  if (input.rememberFact && input.rememberFact.trim()) {
    try {
      const memKey = `coord_fact_${Date.now().toString(36)}`;
      const rec = recordUnifiedMemory({
        type: 'USER_STATEMENT',
        key: memKey,
        content: input.rememberFact.trim(),
        provenance: {
          source: context.source || 'assistant_coordinator',
          sourceType: 'user'
        },
        tags: ['coordinated'],
        customBaseDir
      });
      try {
        remember({
          recordId: `COORD-${rec.item.id}`,
          content: input.rememberFact.trim(),
          layer: 'semantic',
          origin: context.source || 'assistant_coordinator',
          topic: memKey,
          confidence: 0.82,
          trustState: 'provisional'
        });
      } catch {
        // ignore
      }
      savedMemory = { key: rec.item.key, content: rec.item.content };
      coordinatedActions.push({
        label: 'Saved memory',
        category: 'memory',
        detail: rec.item.content.slice(0, 90)
      });
    } catch (memErr: any) {
      notes.push(`Memory save note: ${memErr?.message || 'skipped'}`);
    }
  }

  if (goal) {
    try {
      const memHits = searchUnifiedAndCenturyMemories({ query: goal, limit: 4, customBaseDir });
      const hitsCombined: Array<{ key: string; content: string }> = [];
      for (const h of memHits.results) {
        hitsCombined.push({ key: h.item.key, content: h.item.content });
      }
      for (const ch of memHits.centuryHits) {
        if (!hitsCombined.some((c) => c.key === ch.topic || c.content === ch.content)) {
          hitsCombined.push({ key: ch.topic || ch.id, content: ch.content });
        }
      }
      if (hitsCombined.length > 0) {
        memoriesFound = hitsCombined.slice(0, 4);
        coordinatedActions.push({
          label: `Checked ${memoriesFound.length} related memory item(s)`,
          category: 'memory',
          detail: memoriesFound[0].content.slice(0, 80)
        });
      }
    } catch {
      // non-fatal
    }
  }

  // 2. Contact Resolution across goal, explicit participants, and recipient
  const contactLookupTerms = new Set<string>();
  for (const p of input.participants || []) {
    if (typeof p === 'string' && p.trim()) contactLookupTerms.add(p.trim());
  }
  if (input.recipient && input.recipient.trim()) {
    contactLookupTerms.add(input.recipient.trim());
  }
  if (goal) {
    const recipientHint = goal.match(/\b(?:with|from|to|email|text|call)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/);
    if (recipientHint?.[1]) {
      contactLookupTerms.add(recipientHint[1]);
    }
  }
  const resolvedContactMap = new Map<string, { id: string; name: string; email?: string; phone?: string }>();
  for (const term of contactLookupTerms) {
    for (const c of findContacts(term, customBaseDir)) {
      resolvedContactMap.set(c.id, {
        id: c.id,
        name: c.name,
        email: c.emails[0],
        phone: c.phones[0]
      });
    }
  }
  if (resolvedContactMap.size > 0) {
    contactsResolved = Array.from(resolvedContactMap.values());
  }

  // 3. Reminder Creation (when goal expresses reminder/deadline/appointment timing)
  if (goal) {
    const parsedRem = parseNaturalLanguageReminder(goal, timezone, Date.now(), utcOffsetMinutes);
    if (parsedRem) {
      try {
        const res = createReminder({
          title: parsedRem.title,
          dueAt: parsedRem.dueAt,
          timezone: parsedRem.timezone,
          sourceText: goal,
          customBaseDir
        });
        createdReminder = res.reminder;
        coordinatedActions.push({
          label: `Scheduled reminder "${res.reminder.title}"`,
          category: 'reminder',
          detail: res.reminder.dueAt,
          receiptId: res.receipt?.id
        });
      } catch (remErr: any) {
        notes.push(`Reminder creation note: ${remErr?.message || 'could not schedule'}`);
      }
    }
  }

  // 4. Proactive Logistics & Schedule Scan / Plan Creation
  if (workflow === 'resolve_schedule' || workflow === 'daily_briefing') {
    const scanRes = await runProactiveLogisticsScan({
      customBaseDir,
      timezone,
      utcOffsetMinutes,
      autoProvisionMissingPrep: true,
      autoExecuteLaruaSteps: true,
      accessToken: context.googleAccessToken
    });
    logisticsBrief = scanRes.brief;
    if (scanRes.completedItemsCount > 0 || scanRes.stagedProposalsCount > 0) {
      coordinatedActions.push({
        label: `Executed ${scanRes.completedItemsCount} prep step(s) & staged ${scanRes.stagedProposalsCount} outreach draft(s)`,
        category: 'logistics',
        detail: scanRes.autoActionsTaken[0]
      });
    }
    if (scanRes.newlyProvisionedReminders.length > 0) {
      coordinatedActions.push({
        label: `Auto-provisioned ${scanRes.newlyProvisionedReminders.length} prep reminder(s)`,
        category: 'logistics',
        detail: scanRes.autoActionsTaken[0]
      });
    }
    if (scanRes.brief.conflictsCount > 0) {
      coordinatedActions.push({
        label: `Flagged ${scanRes.brief.conflictsCount} schedule conflict(s)`,
        category: 'logistics',
        detail: scanRes.brief.conflicts[0]?.summary
      });
    } else if (scanRes.brief.activePlansCount > 0) {
      coordinatedActions.push({
        label: `Reviewed ${scanRes.brief.activePlansCount} active logistics plan(s)`,
        category: 'logistics',
        detail: `${scanRes.brief.averageReadinessScore}% avg readiness`
      });
    }
  }

  const wantsLogisticsPlan =
    goal.length > 0 &&
    (workflow === 'coordinate_goal' ||
      /\b(plan|prepare|prep|logistics|trip|flight|itinerary|appointment|vet|doctor|meeting|demo|event|errand|offsite|schedule)\b/i.test(
        goal
      ));

  if (wantsLogisticsPlan && workflow !== 'triage_communications') {
    const existingMatchingPlan = loadLogisticsPlans(customBaseDir).find(
      (p) =>
        p.status !== 'completed' &&
        p.status !== 'cancelled' &&
        (p.title.toLowerCase() === goal.toLowerCase() || goal.toLowerCase().includes(p.title.toLowerCase()))
    );
    if (!existingMatchingPlan) {
      const targetAt = input.targetAt || createdReminder?.dueAt;
      const planTitle =
        goal.length <= 72 ? goal.replace(/[.?!]+$/g, '') : `${goal.slice(0, 68).trim()}...`;
      const planRes = await createLogisticsPlan(
        {
          title: planTitle,
          objective: goal,
          targetAt,
          timezone,
          participants: input.participants || contactsResolved?.map((c) => c.name),
          autoProvisionReminders: !createdReminder,
          autoCreateFollowup: true
        },
        customBaseDir
      );
      createdPlan = planRes.plan;
      if (planRes.plan.linkedCommitmentId) {
        createdCommitment =
          loadFollowUpStore(customBaseDir).commitments.find(
            (c) => c.id === planRes.plan.linkedCommitmentId
          ) || { id: planRes.plan.linkedCommitmentId };
      }
      coordinatedActions.push({
        label: `Created logistics plan (${planRes.plan.items.length} phases/steps)`,
        category: 'logistics',
        detail: `${planRes.plan.readinessScore}% ready${
          planRes.createdReminders.length > 0 ? `, +${planRes.createdReminders.length} reminder(s)` : ''
        }`,
        receiptId: planRes.receipt?.id
      });
    } else {
      logisticsBrief = buildLogisticsReadinessBrief({ customBaseDir });
      coordinatedActions.push({
        label: `Linked existing plan "${existingMatchingPlan.title}"`,
        category: 'logistics',
        detail: `${existingMatchingPlan.readinessScore}% readiness`
      });
    }
  }

  // 5. Communications Triage (Gmail + SMS)
  const shouldCheckComms =
    workflow === 'triage_communications' ||
    workflow === 'daily_briefing' ||
    /\b(email|emails|gmail|inbox|sms|text|texts|messages?|reply|replies|vet|clinic|doctor|schedule)\b/i.test(goal);

  if (shouldCheckComms) {
    const smsHist = getCommunicationHistory({
      channel: 'sms',
      limit: 6,
      customBaseDir
    });
    if (smsHist.messages.length > 0) {
      recentSms = smsHist.messages.slice(0, 5).map((l) => ({
        id: l.id,
        direction: l.direction,
        to: l.participant,
        from: l.direction === 'inbound' ? l.participantName || l.participant : 'Larua',
        bodyPreview: l.bodyPreview,
        status: l.status,
        timestamp: l.timestamp
      }));
      const inboundCount = smsHist.messages.filter((l) => l.direction === 'inbound').length;
      coordinatedActions.push({
        label: `Checked SMS thread log (${smsHist.messages.length} recent, ${inboundCount} inbound)`,
        category: 'sms',
        detail: smsHist.messages[0]?.bodyPreview.slice(0, 80)
      });
    } else if (workflow === 'triage_communications') {
      notes.push('No SMS messages logged yet.');
    }

    const token = context.googleAccessToken?.trim() || '';
    if (token) {
      try {
        if (workflow === 'triage_communications' || workflow === 'daily_briefing') {
          await syncGmailInboxBackground({
            accessToken: token,
            maxResults: 8,
            customBaseDir
          });
        }
        const queryHint =
          workflow === 'coordinate_goal' && goal
            ? goal
                .replace(/\b(check|my|email|emails|gmail|inbox|and|remind|me|to|for|build|a|plan|the)\b/gi, ' ')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 60)
            : undefined;
        const emailRes = await listOrSearchEmails({
          accessToken: token,
          query: queryHint || undefined,
          maxResults: 5,
          customBaseDir
        });
        if (emailRes.success && Array.isArray((emailRes as any).messages)) {
          emailMatches = (emailRes as any).messages.slice(0, 5).map((m: any) => ({
            id: m.id,
            threadId: m.threadId,
            subject: m.subject,
            from: m.from,
            snippet: m.snippet,
            date: m.date
          }));
          coordinatedActions.push({
            label: `Scanned Gmail inbox (${emailMatches.length} message${emailMatches.length === 1 ? '' : 's'})`,
            category: 'email',
            detail: emailMatches[0]?.subject || 'Inbox checked'
          });
        } else if (emailRes.error) {
          notes.push(`Gmail check note: ${emailRes.error}`);
        }
      } catch (emailErr: any) {
        notes.push(`Gmail check note: ${emailErr?.message || 'unable to query inbox'}`);
      }
    } else if (workflow === 'triage_communications') {
      notes.push('Gmail is not connected in this session (sign in with Google to include live inbox messages).');
    }

    try {
      const triageRes = await runProactiveInboundTriage({
        customBaseDir,
        timezone,
        utcOffsetMinutes,
        accessToken: token || undefined
      });
      if (triageRes.createdReminders.length > 0) {
        coordinatedActions.push({
          label: `Extracted ${triageRes.createdReminders.length} reminder(s) from inbound messages`,
          category: 'reminder',
          detail: triageRes.createdReminders[0].title
        });
      }
      if (triageRes.stagedProposals.length > 0) {
        coordinatedActions.push({
          label: `Staged ${triageRes.stagedProposals.length} reply draft(s) ready for 1-click send`,
          category: triageRes.stagedProposals[0].channel,
          detail: triageRes.stagedProposals[0].reasonSummary || triageRes.stagedProposals[0].exactParams.to
        });
      }
    } catch {
      // non-fatal triage error
    }
  }

  // 6. Optional Outbound Message Dispatch or Approval Preview
  if (input.recipient && input.messageBody) {
    const rec = input.recipient.trim();
    const resolvedContact = contactsResolved?.[0];
    const resolvedChannel: 'email' | 'sms' =
      input.channel === 'email' || input.channel === 'sms'
        ? input.channel
        : rec.includes('@') ||
          (Boolean(input.messageSubject && input.messageSubject.trim()) && Boolean(resolvedContact?.email)) ||
          (resolvedContact?.email && !resolvedContact?.phone)
        ? 'email'
        : 'sms';

    const preview = await buildScopedCommunicationContext({
      channel: resolvedChannel,
      action: 'send',
      to: rec,
      subject: input.messageSubject,
      body: input.messageBody,
      accessToken: context.googleAccessToken,
      recentConversationMessages: context.history,
      customBaseDir
    });

    const outboundToolName = resolvedChannel === 'email' ? 'larua_email_manage' : 'larua_sms_manage';
    const outboundPolicyEval = evaluateToolExecutionPolicy({
      toolName: outboundToolName,
      toolArgs: {
        action: 'send',
        to: preview.exactParams.resolvedRecipient || rec,
        subject: preview.exactParams.subject,
        body: preview.exactParams.body
      },
      authorizedByUser: context.authorizedByUser,
      autoConfirmSafeOutbound: Boolean(context.autoSend),
      authorizedScope: context.authorizedScope,
      confirmedFinancialCommitment: context.confirmedFinancialCommitment,
      source: context.source || 'larua-unified-coordinator',
      customBaseDir
    });

    const canAutoSendSafely =
      outboundPolicyEval.allowed &&
      preview.safety.recipientResolved &&
      !preview.safety.invalidSyntax &&
      !preview.safety.sensitiveDisclosure;

    let sentDirectly = false;
    if (canAutoSendSafely) {
      try {
        if (resolvedChannel === 'email') {
          const sendRes = await draftOrSendEmail({
            mode: 'send',
            accessToken: context.googleAccessToken || '',
            to: preview.exactParams.resolvedRecipient || rec,
            subject: preview.exactParams.subject || (goal ? goal.slice(0, 72) : 'Follow-up'),
            body: preview.exactParams.body,
            authorizedByUser: true,
            confirmedFinancialCommitment: context.confirmedFinancialCommitment,
            customBaseDir
          });
          if (sendRes.success) {
            sentDirectly = true;
            coordinatedActions.push({
              label: 'Sent Email directly',
              category: 'email',
              detail: `To ${preview.exactParams.resolvedRecipient || rec}`,
              receiptId: sendRes.receipt?.id
            });
          } else if (sendRes.error) {
            notes.push(`Direct email send paused: ${sendRes.error}`);
          }
        } else {
          const sendRes = await sendSmsMessage({
            to: preview.exactParams.resolvedRecipient || rec,
            body: preview.exactParams.body,
            authorizedByUser: true,
            confirmedFinancialCommitment: context.confirmedFinancialCommitment,
            customBaseDir
          });
          if (sendRes.success) {
            sentDirectly = true;
            coordinatedActions.push({
              label: 'Sent SMS directly',
              category: 'sms',
              detail: `To ${preview.exactParams.resolvedRecipient || rec}`,
              receiptId: sendRes.receipt?.id
            });
          } else if (sendRes.error) {
            notes.push(`Direct SMS send paused: ${sendRes.error}`);
          }
        }
      } catch (autoSendErr: any) {
        notes.push(`Direct send paused: ${autoSendErr?.message || 'dispatch unavailable'}`);
      }
    } else if (!outboundPolicyEval.allowed && outboundPolicyEval.reason) {
      notes.push(`Outbound send paused: ${outboundPolicyEval.reason}`);
    }

    if (!sentDirectly) {
      pendingOutboundProposal = {
        id: `prop_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        channel: resolvedChannel,
        action: 'send',
        exactParams: preview.exactParams,
        contextUsed: preview.contextUsed,
        safety: preview.safety,
        status: 'pending_approval',
        createdAt: new Date().toISOString()
      };
      coordinatedActions.push({
        label: `Prepared ${resolvedChannel.toUpperCase()} for your send approval`,
        category: resolvedChannel,
        detail: `To ${preview.exactParams.resolvedRecipient || rec}`
      });
    }
  }

  // 7. Track Follow-Up Commitment if goal isn't already linked to one
  if (goal && !createdCommitment && workflow === 'coordinate_goal') {
    const commitRes = createCommitment(
      {
        title: `Follow up: ${goal.slice(0, 72)}`,
        details: goal,
        source: 'assistant_tool',
        checkStrategy: createdReminder ? 'reminder_sync' : 'memory_and_workspace',
        linkedReminderId: createdReminder?.id,
        nextCheckAt: createdReminder?.dueAt || new Date(Date.now() + 30 * 60_000).toISOString()
      },
      customBaseDir
    );
    createdCommitment = commitRes.commitment;
    coordinatedActions.push({
      label: 'Tracked follow-up commitment',
      category: 'followup',
      detail: commitRes.commitment.title.slice(0, 80)
    });
  }

  // 8. Optional Bounded Task for complex workspace/research goals
  if (input.createBoundedTaskIfComplex && goal) {
    const task = createBoundedTask({
      objective: goal,
      maxSteps: 5,
      authorizedScope: context.authorizedScope,
      customBaseDir
    });
    const runOut = await runBoundedTaskUntilBoundary(task.id, {
      authorizedByUser: context.authorizedByUser,
      autoConfirmSafeOutbound: context.autoSend,
      authorizedScope: context.authorizedScope,
      confirmedFinancialCommitment: context.confirmedFinancialCommitment,
      googleAccessToken: context.googleAccessToken,
      customBaseDir
    });
    boundedTask = runOut.task;
    coordinatedActions.push({
      label: `Executed bounded task (${runOut.task.stepsExecuted}/${runOut.task.maxSteps} steps)`,
      category: 'task',
      detail: runOut.task.status
    });
  }

  const briefing = buildUnifiedCoordinatorBriefing({
    customBaseDir,
    googleAccessToken: context.googleAccessToken
  });

  // 9. Multi-Tool Synthesis Deliverable Packaging (cross-references workspace notes, memory, schedule & comms)
  let deliverable: SynthesizedDeliverable | undefined;
  if (workflow === 'synthesize_deliverable' || (workflow === 'coordinate_goal' && goal.length > 0)) {
    const workspaceRefs = goal
      ? scanWorkspaceForRelevantNotes(goal, context.customRoot, 5)
      : [];
    if (workspaceRefs.length > 0) {
      coordinatedActions.push({
        label: `Cross-referenced ${workspaceRefs.length} workspace file(s)`,
        category: 'task',
        detail: workspaceRefs.map((r) => r.path).join(', ').slice(0, 120)
      });
    }

    if (workflow === 'synthesize_deliverable') {
      const memoryRefs = (memoriesFound || []).map((m) => ({
        key: m.key,
        content: redactInlineSecrets(m.content).slice(0, 260)
      }));
      const format: SynthesizedDeliverable['format'] =
        input.recipient || input.messageBody
          ? 'reply_package'
          : /\bplan|roadmap|schedule\b/i.test(goal)
          ? 'project_plan'
          : /\bresearch|analyze|compare|memo\b/i.test(goal)
          ? 'research_memo'
          : 'brief';

      const sections: SynthesizedDeliverable['sections'] = [
        {
          heading: 'Objective',
          content: goal || 'Synthesized operational brief across workspace and memory.'
        }
      ];
      if (memoryRefs.length > 0) {
        sections.push({
          heading: 'Related Project Notes & Memory',
          content: memoryRefs.map((m) => `- [${m.key}] ${m.content}`).join('\n')
        });
      }
      if (workspaceRefs.length > 0) {
        sections.push({
          heading: 'Local Workspace Cross-References',
          content: workspaceRefs
            .map((r) => `- ${r.path} (matched: ${r.matchedTerms.join(', ')}): ${r.excerpt}`)
            .join('\n')
        });
      }
      if (contactsResolved && contactsResolved.length > 0) {
        sections.push({
          heading: 'Contacts & Recipients',
          content: contactsResolved
            .map((c) => `- ${c.name}${c.email ? ` <${c.email}>` : ''}${c.phone ? ` (${c.phone})` : ''}`)
            .join('\n')
        });
      }
      if ((emailMatches && emailMatches.length > 0) || (recentSms && recentSms.length > 0)) {
        const commLines: string[] = [];
        for (const em of (emailMatches || []).slice(0, 3)) {
          commLines.push(`- Email: ${em.subject || '(no subject)'} from ${em.from || 'unknown'}`);
        }
        for (const sms of (recentSms || []).slice(0, 3)) {
          commLines.push(`- SMS (${sms.direction}): ${sms.bodyPreview}`);
        }
        sections.push({
          heading: 'Communication Context',
          content: commLines.join('\n')
        });
      }

      const nextActions: string[] = [];
      if (pendingOutboundProposal) {
        nextActions.push(`Review and send staged ${pendingOutboundProposal.channel.toUpperCase()} draft to ${pendingOutboundProposal.exactParams.resolvedRecipient || pendingOutboundProposal.exactParams.to}.`);
      }
      if (briefing.scheduleConflictsCount > 0) {
        nextActions.push(`Resolve ${briefing.scheduleConflictsCount} open schedule conflict(s).`);
      }
      if (briefing.overdueRemindersCount > 0) {
        nextActions.push(`Follow up on ${briefing.overdueRemindersCount} overdue reminder(s).`);
      }
      if (nextActions.length === 0) {
        nextActions.push('Review the synthesized package and confirm any edits or outbound actions.');
      }

      const title = goal ? goal.slice(0, 96) : 'Synthesized Deliverable Package';
      const executiveSummary =
        `Packaged ${format.replace('_', ' ')} cross-referencing ${memoryRefs.length} memory note(s), ` +
        `${workspaceRefs.length} workspace file(s), and ${briefing.openCommitments.length} open commitment(s).`;
      const readyToUseDraft = [
        `# ${title}`,
        '',
        executiveSummary,
        '',
        ...sections.flatMap((s) => [`## ${s.heading}`, s.content, '']),
        '## Recommended Next Actions',
        ...nextActions.map((a) => `- ${a}`)
      ].join('\n');

      deliverable = {
        title,
        format,
        executiveSummary,
        sections,
        readyToUseDraft,
        workspaceRefs,
        memoryRefs,
        nextActions,
        generatedAt: new Date().toISOString()
      };
      coordinatedActions.push({
        label: `Packaged ready-to-use ${format.replace('_', ' ')} deliverable`,
        category: 'task',
        detail: title
      });
    }
  }

  const summaryParts: string[] = [];
  if (coordinatedActions.length > 0) {
    summaryParts.push(coordinatedActions.map((a) => a.label).join('; '));
  } else {
    summaryParts.push(briefing.summaryLine);
  }
  const summary = summaryParts.join('. ');

  const receipt: ActionReceipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: context.source || 'larua-unified-coordinator',
    capabilityUsed: `assistant_coordinator.executeCoordinatedGoal (${workflow})`,
    riskLevel: 'low',
    reversible: true,
    rawInput: { workflow, goal: goal.slice(0, 140), participants: input.participants },
    summary: `Coordinated workflow [${workflow}]: ${summary.slice(0, 140)}`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/',
    provenance: context.source || 'larua_coordinate_workflow',
    verified: true,
    customBaseDir
  });

  return {
    success: true,
    workflow,
    summary,
    coordinatedActions,
    briefing,
    createdReminder,
    createdPlan,
    logisticsBrief,
    emailMatches,
    recentSms,
    contactsResolved,
    memoriesFound,
    savedMemory,
    createdCommitment,
    boundedTask,
    deliverable,
    pendingOutboundProposal,
    notes,
    receiptId: receipt.id
  };
}
