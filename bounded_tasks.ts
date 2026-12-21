import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  ActionReceipt,
  AuthorizationScope,
  BoundedTask,
  BoundedTaskStep,
  TaskExecutionLifecycleState,
  TaskLedgerNextAction
} from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { dispatchCompanionChatTool, ALLOWED_CHAT_AUTONOMY_TOOLS } from './larua_control_bridge.js';
import { autonomousSearch } from './autonomous_web_engine.js';
import { updateWorkingMemory } from './persistent_knowledge_base.js';
import { recordOperationalOutcome } from './reflection_engine.js';
import { emitRuntimeEvent, enqueueRuntimeWork } from './assistant_runtime_bus.js';
import {
  classifyToolTier,
  evaluateToolExecutionPolicy,
  isDestructiveWorkspaceMutation,
  loadStandingPermissionPolicy
} from './permission_policy_evaluator.js';
import { isInProcessLoopActive } from './scheduled_idempotency.js';
import { executeSwappableReasoningTurn } from './swappable_engine.js';
import { upsertSemanticKnowledgeNote } from './open_memory_store.js';
import { recordUnifiedMemory } from './larua_memory_engine.js';
import { sanitizeCredentialText } from './llm_connection_manager.js';

const DEFAULT_TASK_LEASE_MS = 120_000;
const DEFAULT_MAX_RETRIES_PER_STEP = 3;
const DEFAULT_MAX_STEP_RUNTIME_MS = 60_000;

const STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');

function resolveStatePaths(customBaseDir?: string): { baseDir: string; tasksFile: string } {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : STATE_DIR;
  return {
    baseDir,
    tasksFile: path.join(baseDir, 'bounded_tasks.json')
  };
}

function ensureStateDir(customBaseDir?: string): void {
  const { baseDir } = resolveStatePaths(customBaseDir);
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

// In-process atomic claim lock to prevent duplicate concurrent execution of the same task step
const activeStepClaims = new Set<string>();

export function computeNextEligibleAction(task: BoundedTask): TaskLedgerNextAction {
  if (task.status === 'completed' || task.status === 'stopped' || task.status === 'failed') {
    return { kind: 'none', blockingReason: task.stopReason };
  }
  const openQuestion = (task.unresolvedQuestions || []).find((q) => !q.resolvedAt);
  if (openQuestion && task.status === 'blocked') {
    return {
      kind: 'await_answer',
      stepId: openQuestion.stepId,
      blockingReason: openQuestion.question
    };
  }
  const nextStep = task.steps.find(
    (s) => s.status === 'pending' || s.status === 'ready' || s.status === 'awaiting_approval' || s.status === 'blocked'
  );
  if (!nextStep) {
    return { kind: 'none', blockingReason: 'No remaining runnable steps' };
  }
  if (nextStep.status === 'awaiting_approval' || task.status === 'awaiting_approval') {
    return {
      kind: 'await_approval',
      stepId: nextStep.id,
      toolName: nextStep.toolName,
      title: nextStep.title,
      blockingReason: task.stopReason || `Approval required before running step ${nextStep.index}`
    };
  }
  if (nextStep.status === 'blocked') {
    return {
      kind: 'await_answer',
      stepId: nextStep.id,
      toolName: nextStep.toolName,
      title: nextStep.title,
      blockingReason: nextStep.error || nextStep.notes || task.stopReason
    };
  }
  if (nextStep.recoverable && (nextStep.retryCount || 0) > 0 && task.status === 'paused') {
    const cooldownMs = 30_000 * Math.pow(2, Math.max(0, (nextStep.retryCount || 1) - 1));
    const baseMs = Date.parse(task.updatedAt) || Date.now();
    return {
      kind: 'retry_backoff',
      stepId: nextStep.id,
      toolName: nextStep.toolName,
      title: nextStep.title,
      notBefore: new Date(baseMs + cooldownMs).toISOString(),
      blockingReason: nextStep.error
    };
  }
  return {
    kind: 'run_step',
    stepId: nextStep.id,
    toolName: nextStep.toolName,
    title: nextStep.title
  };
}

function deriveStepLifecycleState(step: BoundedTaskStep): TaskExecutionLifecycleState {
  if (step.status === 'running') return 'executing';
  if (step.status === 'completed') return 'completed';
  if (step.status === 'failed') return 'failed';
  if (step.status === 'awaiting_approval') return 'proposed';
  if (step.status === 'blocked') return 'awaiting_external_dependency';
  if (step.recoverable && (step.retryCount || 0) > 0) return 'deferred';
  return step.requiresApproval ? 'proposed' : 'authorized';
}

function deriveTaskLifecycleState(task: BoundedTask): TaskExecutionLifecycleState {
  if (task.status === 'running') return 'executing';
  if (task.status === 'completed') return 'completed';
  if (task.status === 'failed' || task.status === 'stopped') return 'failed';
  if (task.status === 'awaiting_approval') return 'proposed';
  if (task.status === 'blocked') return 'awaiting_external_dependency';
  if (task.status === 'paused') {
    const hasRetry = task.steps.some((s) => s.recoverable && (s.retryCount || 0) > 0);
    return hasRetry ? 'deferred' : 'proposed';
  }
  const nextStep = task.steps.find(
    (s) => s.status === 'ready' || s.status === 'pending' || s.status === 'awaiting_approval'
  );
  if (nextStep && nextStep.requiresApproval) return 'proposed';
  return 'authorized';
}

function ensureTaskLedgerFields(task: BoundedTask): BoundedTask {
  if (!task.budget) {
    task.budget = {
      maxSteps: task.maxSteps,
      maxRetriesPerStep: DEFAULT_MAX_RETRIES_PER_STEP,
      maxStepRuntimeMs: DEFAULT_MAX_STEP_RUNTIME_MS,
      leaseDurationMs: DEFAULT_TASK_LEASE_MS
    };
  }
  if (!Array.isArray(task.evidence)) task.evidence = [];
  if (!Array.isArray(task.unresolvedQuestions)) task.unresolvedQuestions = [];
  if (!Array.isArray(task.permissionsSnapshot)) task.permissionsSnapshot = [];
  if (!Array.isArray(task.failures)) task.failures = [];
  for (const s of task.steps) {
    s.lifecycleState = deriveStepLifecycleState(s);
  }
  task.lifecycleState = deriveTaskLifecycleState(task);
  task.nextEligibleAction = computeNextEligibleAction(task);
  return task;
}

export function loadBoundedTasks(customBaseDir?: string): BoundedTask[] {
  ensureStateDir(customBaseDir);
  const { tasksFile } = resolveStatePaths(customBaseDir);
  if (!fs.existsSync(tasksFile)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(tasksFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((t) => ensureTaskLedgerFields(t)) : [];
  } catch {
    return [];
  }
}

function saveBoundedTasks(tasks: BoundedTask[], customBaseDir?: string): void {
  const { tasksFile } = resolveStatePaths(customBaseDir);
  const normalized = tasks.slice(0, 150).map((t) => ensureTaskLedgerFields(t));
  safeWriteJsonSync(tasksFile, normalized, customBaseDir);
}

/**
 * Recovers any steps left in 'running' state after an unexpected process interruption.
 */
export function recoverInterruptedBoundedTasks(customBaseDir?: string): number {
  const tasks = loadBoundedTasks(customBaseDir);
  let recoveredCount = 0;
  const recoveredTaskIds: string[] = [];
  for (const task of tasks) {
    let taskModified = false;
    for (const step of task.steps) {
      if (step.status === 'running') {
        step.status = 'pending';
        step.claimedBy = undefined;
        step.claimedAt = undefined;
        step.leaseOwner = undefined;
        step.leaseToken = undefined;
        step.leaseExpiresAt = undefined;
        step.notes = 'Recovered interrupted step back to pending after restart';
        taskModified = true;
        recoveredCount++;
      }
    }
    if (taskModified && task.status === 'running') {
      task.status = 'paused';
      task.stopReason = 'Recovered interrupted execution — ready to resume safely';
      task.leaseRecoveryCount = (task.leaseRecoveryCount || 0) + 1;
      task.updatedAt = new Date().toISOString();
      recoveredTaskIds.push(task.id);
    }
  }
  if (recoveredCount > 0) {
    saveBoundedTasks(tasks, customBaseDir);
    emitRuntimeEvent(
      {
        type: 'recovery',
        subtype: 'bounded_task_recovery',
        source: 'bounded_tasks',
        provenance: 'Process startup interruption recovery',
        executionStatus: 'recovered',
        summary: `Recovered ${recoveredCount} interrupted task step(s) across ${recoveredTaskIds.length} task(s)`,
        payload: { recoveredCount, recoveredTaskIds }
      },
      customBaseDir
    );
    for (const tid of recoveredTaskIds) {
      enqueueRuntimeWork(
        {
          kind: 'task_resume',
          targetId: tid,
          reason: 'Resume interrupted bounded task safely after restart recovery'
        },
        customBaseDir
      );
    }
  }
  return recoveredCount;
}

/**
 * Periodically scans for expired step leases during live execution (independent of restarts or user requests).
 * Reclaims stale running steps back to 'ready' (or 'failed' if retry budget exhausted).
 */
export function recoverStaleBoundedTaskLeases(
  nowMs = Date.now(),
  customBaseDir?: string
): { recoveredCount: number; failedCount: number; recoveredTaskIds: string[] } {
  const tasks = loadBoundedTasks(customBaseDir);
  let recoveredCount = 0;
  let failedCount = 0;
  const recoveredTaskIds: string[] = [];
  const nowIso = new Date(nowMs).toISOString();

  for (const task of tasks) {
    ensureTaskLedgerFields(task);
    const maxRetries = task.budget?.maxRetriesPerStep ?? DEFAULT_MAX_RETRIES_PER_STEP;
    const defaultLeaseMs = task.budget?.leaseDurationMs ?? DEFAULT_TASK_LEASE_MS;
    let taskModified = false;

    for (const step of task.steps) {
      if (step.status !== 'running') continue;
      const leaseExpMs = step.leaseExpiresAt
        ? Date.parse(step.leaseExpiresAt)
        : step.claimedAt
        ? Date.parse(step.claimedAt) + defaultLeaseMs
        : 0;
      if (Number.isNaN(leaseExpMs) || leaseExpMs <= nowMs) {
        const nextRetryCount = (step.retryCount || 0) + 1;
        step.retryCount = nextRetryCount;
        const previousOwner = step.leaseOwner || step.claimedBy || 'unknown-worker';
        step.claimedBy = undefined;
        step.claimedAt = undefined;
        step.leaseOwner = undefined;
        step.leaseToken = undefined;
        step.leaseExpiresAt = undefined;

        if (nextRetryCount > maxRetries) {
          step.status = 'failed';
          step.error = `Step lease held by ${previousOwner} expired and exceeded maxRetries (${maxRetries}).`;
          step.recoverable = false;
          task.status = 'failed';
          task.stopReason = step.error;
          failedCount++;
        } else {
          step.status = 'ready';
          step.recoverable = true;
          step.notes = `Stale lease from ${previousOwner} expired; reclaimed to ready for re-claim.`;
          if (task.status === 'running') {
            task.status = 'ready';
            task.stopReason = undefined;
          }
          recoveredCount++;
        }

        task.failures!.push({
          id: `fail_${nowMs.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
          timestamp: nowIso,
          stepId: step.id,
          toolName: step.toolName,
          error: `Lease expired while held by ${previousOwner}`,
          errorCode: 'LEASE_EXPIRED',
          recoverable: nextRetryCount <= maxRetries,
          recoveryAction: nextRetryCount <= maxRetries ? 'reclaimed_to_ready' : 'marked_failed_budget_exhausted'
        });

        task.leaseRecoveryCount = (task.leaseRecoveryCount || 0) + 1;
        task.updatedAt = nowIso;
        taskModified = true;
      }
    }

    if (taskModified) {
      recoveredTaskIds.push(task.id);
    }
  }

  if (recoveredTaskIds.length > 0) {
    saveBoundedTasks(tasks, customBaseDir);
    const receipt = recordActionReceipt({
      actionType: 'tool_exec',
      actor: 'larua-lease-recovery',
      capabilityUsed: 'bounded_tasks.recoverStaleBoundedTaskLeases',
      riskLevel: 'low',
      reversible: true,
      rawInput: { recoveredCount, failedCount, recoveredTaskIds },
      summary: `Reclaimed ${recoveredCount} stale task step lease(s) (${failedCount} failed on budget)`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/bounded_tasks.json',
      provenance: 'Periodic stale-lease recovery'
    });
    emitRuntimeEvent(
      {
        type: 'recovery',
        subtype: 'stale_task_lease_recovery',
        source: 'bounded_tasks',
        provenance: 'Periodic stale-lease recovery',
        executionStatus: 'recovered',
        receiptId: receipt.id,
        summary: `Reclaimed ${recoveredCount} stale task lease(s) across ${recoveredTaskIds.length} task(s)`,
        payload: { recoveredCount, failedCount, recoveredTaskIds }
      },
      customBaseDir
    );
    for (const tid of recoveredTaskIds) {
      enqueueRuntimeWork(
        {
          kind: 'task_resume',
          targetId: tid,
          reason: 'Re-queued after stale task lease expiry'
        },
        customBaseDir
      );
    }
  }

  return { recoveredCount, failedCount, recoveredTaskIds };
}

export function countActiveBoundedTaskLeases(nowMs = Date.now(), customBaseDir?: string): number {
  const tasks = loadBoundedTasks(customBaseDir);
  let count = 0;
  for (const t of tasks) {
    for (const s of t.steps) {
      if (s.status !== 'running') continue;
      const exp = s.leaseExpiresAt ? Date.parse(s.leaseExpiresAt) : NaN;
      if (!Number.isFinite(exp) || exp > nowMs) {
        count++;
      }
    }
  }
  return count;
}

export function answerUnresolvedTaskQuestion(
  taskId: string,
  questionId: string,
  answer: string,
  customBaseDir?: string
): BoundedTask | null {
  const cleanAnswer = String(answer || '').trim();
  if (!cleanAnswer) return null;
  const tasks = loadBoundedTasks(customBaseDir);
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return null;
  ensureTaskLedgerFields(task);

  const q = task.unresolvedQuestions!.find((item) => item.id === questionId);
  if (!q) return null;
  const nowIso = new Date().toISOString();
  q.resolvedAt = nowIso;
  q.answer = cleanAnswer.slice(0, 500);

  if (q.stepId) {
    const step = task.steps.find((s) => s.id === q.stepId);
    if (step && (step.status === 'blocked' || step.status === 'awaiting_approval')) {
      const declined = /^(?:no|deny|reject|cancel|stop|abort|decline)\b/i.test(cleanAnswer);
      if (declined) {
        step.status = 'blocked';
        step.policyDecision = 'deny';
        step.policyReason = `Owner declined step via question response: ${q.answer}`;
        step.notes = `Owner declined: ${q.answer}`;
        task.status = 'blocked';
        task.stopReason = `Declined by owner at step ${step.index}`;
        const declineReceipt = recordActionReceipt({
          actionType: 'tool_exec',
          actor: 'owner',
          capabilityUsed: step.toolName,
          riskLevel: 'medium',
          reversible: true,
          rawInput: { taskId: task.id, stepId: step.id, answer: q.answer },
          summary: `Owner declined step ${step.index} (${step.toolName})`,
          outcome: 'blocked',
          reasonIfBlocked: step.policyReason,
          provenance: `Bounded task ${task.id} question response`,
          customBaseDir
        });
        task.receiptIds.push(declineReceipt.id);
      } else {
        step.status = 'ready';
        step.requiresApproval = false;
        step.policyDecision = 'allow';
        step.policyReason = 'Approved by owner via unresolved task question resolution.';
        step.notes = `Owner clarified: ${q.answer}`;
        const approvalReceipt = recordActionReceipt({
          actionType: 'tool_exec',
          actor: 'owner',
          capabilityUsed: step.toolName,
          riskLevel: 'medium',
          reversible: true,
          rawInput: { taskId: task.id, stepId: step.id, answer: q.answer },
          summary: `Owner approved/clarified step ${step.index} (${step.toolName})`,
          outcome: 'executed',
          provenance: `Bounded task ${task.id} question response`,
          customBaseDir
        });
        task.receiptIds.push(approvalReceipt.id);
      }
    }
  }

  const stillOpen = task.unresolvedQuestions!.some((item) => !item.resolvedAt);
  if (
    !stillOpen &&
    (task.status === 'blocked' || task.status === 'paused' || task.status === 'awaiting_approval') &&
    !task.steps.some((s) => s.status === 'blocked')
  ) {
    task.status = 'ready';
    task.stopReason = undefined;
  }
  task.updatedAt = nowIso;
  saveBoundedTasks(tasks, customBaseDir);
  return task;
}

function isAutoApprovedTool(toolName: string, toolArgs?: Record<string, any>, customBaseDir?: string): boolean {
  const tier = classifyToolTier(toolName, toolArgs);
  const policy = loadStandingPermissionPolicy(customBaseDir);
  const override = policy.toolOverrides[toolName];
  if (override === 'deny' || override === 'require_approval') {
    return false;
  }
  if (override === 'allow' && tier !== 'explicit_approval_external') {
    return true;
  }
  if (tier === 'autonomous_internal') {
    return policy.tiers.autonomousInternal !== false;
  }
  if (tier === 'owner_authorized_workspace') {
    if (isDestructiveWorkspaceMutation(toolName, toolArgs)) {
      return false;
    }
    return policy.handsOffMode !== false && policy.tiers.ownerAuthorizedWorkspace;
  }
  if (tier === 'explicit_approval_external') {
    return policy.handsOffMode !== false && !policy.tiers.explicitApprovalExternalSends;
  }
  return false;
}

const PLANNER_ALLOWED_TOOLS = new Set<string>([
  ...ALLOWED_CHAT_AUTONOMY_TOOLS,
  'web_search',
  'larua_web_browse',
  'larua_plan_logistics',
  'larua_manage_logistics',
  'larua_email_manage',
  'larua_sms_manage',
  'larua_list_reminders',
  'larua_manage_followup',
  'larua_second_opinion',
  'larua_synthesize_task'
]);

function summarizeStepOutputForSynthesis(output: any): string {
  if (output === undefined || output === null) return '';
  let raw = '';
  if (typeof output === 'string') {
    raw = output;
  } else if (Array.isArray(output)) {
    const items = output.slice(0, 4).map((item) => {
      if (item && typeof item === 'object') {
        const title = item.title || item.name || item.key || item.subject || item.id || '';
        const snippet = item.snippet || item.summary || item.content || item.url || '';
        return [title, snippet].filter(Boolean).join(': ');
      }
      return String(item);
    });
    raw = items.filter(Boolean).join(' | ');
  } else if (typeof output === 'object') {
    if (typeof output.summary === 'string' && output.summary.trim()) {
      raw = output.summary;
    } else if (Array.isArray(output.memories)) {
      raw = `${output.memories.length} memory match(es): ${output.memories
        .slice(0, 3)
        .map((m: any) => `${m.key || m.title || 'entry'}=${String(m.content || m.summary || '').slice(0, 90)}`)
        .join('; ')}`;
    } else if (Array.isArray(output.entries)) {
      raw = `${output.entries.length} directory entries: ${output.entries.slice(0, 8).map((e: any) => e.name || e).join(', ')}`;
    } else {
      raw = JSON.stringify(output);
    }
  } else {
    raw = String(output);
  }
  return sanitizeCredentialText(raw.replace(/\s+/g, ' ').trim()).slice(0, 450);
}

function buildDeterministicTaskSynthesis(task: BoundedTask, priorSteps: BoundedTaskStep[]): string {
  const usable = priorSteps.filter((s) => s.toolName !== 'larua_synthesize_task');
  if (usable.length === 0) {
    return `Completed bounded objective "${task.objective.slice(0, 120)}" cleanly.`;
  }
  const findings: string[] = [];
  for (const s of usable) {
    const snippet = summarizeStepOutputForSynthesis(s.output);
    if (snippet && snippet !== '{}' && snippet !== '[]') {
      findings.push(`${s.title}: ${snippet}`);
    } else {
      const ev = (task.evidence || []).find((e) => e.stepId === s.id);
      if (ev?.summary) {
        findings.push(`${s.title}: ${sanitizeCredentialText(ev.summary).slice(0, 220)}`);
      } else {
        findings.push(`${s.title} (completed)`);
      }
    }
  }
  return `Outcome for "${task.objective.slice(0, 100)}": ${findings.join(' • ')}`.slice(0, 1200);
}

function planStepsForObjective(objective: string, maxSteps: number, customBaseDir?: string): BoundedTaskStep[] {
  const cleanGoal = objective.trim();
  const lower = cleanGoal.toLowerCase();
  const steps: BoundedTaskStep[] = [];
  const domainCap = maxSteps >= 2 ? Math.max(1, maxSteps - 1) : 1;

  // Step 1: Inspect relevant memory & workspace context
  steps.push({
    id: `step_1_${crypto.randomBytes(3).toString('hex')}`,
    index: 1,
    title: 'Recall relevant persistent memories and epistemic context',
    toolName: 'larua_search_memory',
    toolArgs: { query: cleanGoal.slice(0, 100) },
    requiresApproval: !isAutoApprovedTool('larua_search_memory', undefined, customBaseDir),
    status: 'pending'
  });

  // Step 1b: Proactive logistics & schedule check when objective asks to plan, schedule, coordinate, prepare, or organize
  if (
    steps.length < domainCap &&
    /\b(plan|logistics|schedule|coordinate|prepare|organize|itinerary|agenda|launch|meeting|trip|event)\b/i.test(lower)
  ) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Check schedule & create structured logistics coordination plan',
      toolName: 'larua_plan_logistics',
      toolArgs: {
        title: cleanGoal.slice(0, 120),
        objective: cleanGoal,
        autoProvisionReminders: true,
        autoCreateFollowup: false
      },
      requiresApproval: !isAutoApprovedTool('larua_plan_logistics', undefined, customBaseDir),
      status: 'pending'
    });
    if (steps.length < domainCap) {
      steps.push({
        id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
        index: steps.length + 1,
        title: 'Inspect upcoming schedule reminders and buffer conflicts',
        toolName: 'larua_manage_logistics',
        toolArgs: { action: 'readiness_brief' },
        requiresApproval: !isAutoApprovedTool('larua_manage_logistics', { action: 'readiness_brief' }, customBaseDir),
        status: 'pending'
      });
    }
  }

  // Step 2: Public web grounding if objective asks to research/compare/verify/check current info or specifies a URL
  const urlMatch = cleanGoal.match(/(https?:\/\/[^\s\)\],]+)/i);
  const isInternalDiagnosticGoal =
    /\b(diagnostics?|health|internally|runtime|workspace|server|repo|memory)\b/i.test(lower) &&
    !/\b(web|online|internet|news|latest)\b/i.test(lower);
  if (urlMatch && steps.length < domainCap) {
    steps.push({
      id: `step_2_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Browse specified public webpage within SSRF boundaries',
      toolName: 'larua_web_browse',
      toolArgs: { url: urlMatch[1] },
      requiresApproval: !isAutoApprovedTool('larua_web_browse', undefined, customBaseDir),
      status: 'pending'
    });
  } else if (
    !isInternalDiagnosticGoal &&
    /\b(research|search|latest|news|compare|verify|find|look up|web)\b/i.test(lower) &&
    steps.length < domainCap
  ) {
    steps.push({
      id: `step_2_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Retrieve public web evidence within SSRF boundaries',
      toolName: 'web_search',
      toolArgs: { query: cleanGoal.slice(0, 120) },
      requiresApproval: !isAutoApprovedTool('web_search', undefined, customBaseDir),
      status: 'pending'
    });
  }

  // Step 2a: Local runtime diagnostics when objective asks for health/diagnostics
  if (/\b(diagnostics?|health)\b/i.test(lower) && steps.length < domainCap) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Inspect local runtime health and diagnostics',
      toolName: 'larua_get_diagnostics',
      toolArgs: {},
      requiresApproval: !isAutoApprovedTool('larua_get_diagnostics', undefined, customBaseDir),
      status: 'pending'
    });
  }

  // Step 2b/3: Explicit workspace file inspection if a file path is mentioned
  const fileTargetMatch = !urlMatch
    ? cleanGoal.match(/(?:^|\s)((?:\.?[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:json|jsonl|ts|tsx|js|jsx|md|txt|yml|yaml|sql|sh))(?:\s|$|[.,;:])/i)
    : null;
  if (fileTargetMatch && fileTargetMatch[1] && steps.length < domainCap) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: `Inspect target workspace file (${fileTargetMatch[1]})`,
      toolName: 'larua_inspect_file',
      toolArgs: { path: fileTargetMatch[1] },
      requiresApproval: !isAutoApprovedTool('larua_inspect_file', { path: fileTargetMatch[1] }, customBaseDir),
      status: 'pending'
    });
  }

  // Step 3: Workspace inspection if objective mentions code, files, tests, audit, state, or repo
  if (/code|file|repo|workspace|test|audit|server|bug|ts|tsx|json|state|inspect|diagnos/i.test(lower) && steps.length < domainCap) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Inspect workspace structure and relevant project files',
      toolName: 'larua_list_directory',
      toolArgs: { path: '.' },
      requiresApproval: !isAutoApprovedTool('larua_list_directory', { path: '.' }, customBaseDir),
      status: 'pending'
    });
  }

  // Optional Step: Approved command execution if objective asks for tests, lint/typecheck, build, or git inspection
  const cmdMatch =
    /\b(run\s+tests?|test\s+suite)\b/i.test(lower)
      ? 'test'
      : /\b(typecheck|lint)\b/i.test(lower)
      ? 'lint'
      : /\b(build\s+project|run\s+build)\b/i.test(lower)
      ? 'build'
      : /\bgit\s+diff\b/i.test(lower)
      ? 'git-diff'
      : /\bgit\s+status\b/i.test(lower)
      ? 'git-status'
      : null;
  if (cmdMatch && steps.length < domainCap) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: `Execute workspace command (${cmdMatch})`,
      toolName: 'larua_run_command',
      toolArgs: { command: cmdMatch },
      requiresApproval: !isAutoApprovedTool('larua_run_command', { command: cmdMatch }, customBaseDir),
      status: 'pending'
    });
  }

  // Optional Step: Explicit outbound email or SMS specified in objective, or general comms inspection
  const explicitEmailMatch = cleanGoal.match(
    /\b(send|draft)\s+(?:an?\s+)?email\s+to\s+([^\s,;]+)\s+subject\s+([^:]+)\s*:\s*([\s\S]+?)(?:\s+(?:and\s+then|then)\s+(?:record|save|log)\b[\s\S]*)?$/i
  );
  if (explicitEmailMatch && steps.length < domainCap) {
    const action = explicitEmailMatch[1].toLowerCase() === 'draft' ? 'draft' : 'send';
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: `${action === 'draft' ? 'Draft' : 'Send'} email to ${explicitEmailMatch[2].trim()}`,
      toolName: 'larua_email_manage',
      toolArgs: {
        action,
        to: explicitEmailMatch[2].trim(),
        subject: explicitEmailMatch[3].trim(),
        body: explicitEmailMatch[4].trim()
      },
      requiresApproval: !isAutoApprovedTool('larua_email_manage', { action }, customBaseDir),
      status: 'pending'
    });
  } else {
    const explicitSmsMatch = cleanGoal.match(
      /\b(?:send\s+(?:an?\s+)?(?:sms|text)|text)\s+(?:to\s+)?([^\s:]+)\s*:\s*([\s\S]+?)(?:\s+(?:and\s+then|then)\s+(?:record|save|log)\b[\s\S]*)?$/i
    );
    if (explicitSmsMatch && steps.length < domainCap) {
      steps.push({
        id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
        index: steps.length + 1,
        title: `Send SMS to ${explicitSmsMatch[1].trim()}`,
        toolName: 'larua_sms_manage',
        toolArgs: {
          action: 'send',
          to: explicitSmsMatch[1].trim(),
          body: explicitSmsMatch[2].trim()
        },
        requiresApproval: !isAutoApprovedTool('larua_sms_manage', { action: 'send' }, customBaseDir),
        status: 'pending'
      });
    } else {
      if (/\b(email|gmail|inbox|mail|reply|thread)\b/i.test(lower) && steps.length < domainCap) {
        steps.push({
          id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
          index: steps.length + 1,
          title: 'Inspect Gmail inbox / recent email threads for relevant context',
          toolName: 'larua_email_manage',
          toolArgs: { action: 'list', maxResults: 5 },
          requiresApproval: !isAutoApprovedTool('larua_email_manage', { action: 'list' }, customBaseDir),
          status: 'pending'
        });
      }
      if (/\b(sms|text|messages?|phone|contact|reach out)\b/i.test(lower) && steps.length < domainCap) {
        steps.push({
          id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
          index: steps.length + 1,
          title: 'Check contacts and SMS message history',
          toolName: 'larua_sms_manage',
          toolArgs: { action: 'history', limit: 6 },
          requiresApproval: !isAutoApprovedTool('larua_sms_manage', { action: 'history' }, customBaseDir),
          status: 'pending'
        });
      }
    }
  }

  // Optional Step: Inspect reminders & open follow-up commitments when mentioned
  if (/\b(remind|reminder|deadline|due|schedule|agenda)\b/i.test(lower) && steps.length < domainCap) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Check active and upcoming reminders',
      toolName: 'larua_list_reminders',
      toolArgs: {},
      requiresApproval: !isAutoApprovedTool('larua_list_reminders', undefined, customBaseDir),
      status: 'pending'
    });
  }
  if (/\b(follow[- ]?up|commitment|triage|briefing|catch up|on my plate)\b/i.test(lower) && steps.length < domainCap) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Inspect open follow-up commitments and unread notices',
      toolName: 'larua_manage_followup',
      toolArgs: { action: 'list_followups' },
      requiresApproval: !isAutoApprovedTool('larua_manage_followup', { action: 'list_followups' }, customBaseDir),
      status: 'pending'
    });
  }

  // Optional Step: Independent second-opinion check when requested
  if (/second opinion|review|critique|validate decision/i.test(lower) && steps.length < domainCap) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Run secret-redacted independent second-opinion critique',
      toolName: 'larua_second_opinion',
      toolArgs: { question: cleanGoal.slice(0, 220) },
      requiresApproval: !isAutoApprovedTool('larua_second_opinion', undefined, customBaseDir),
      status: 'pending'
    });
  }

  // Final Step: Real synthesis across prior step outputs stored into task.finalSummary & persistent memory
  if (steps.length < maxSteps && maxSteps >= 2) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Synthesize gathered findings into deliverable summary & persistent memory',
      toolName: 'larua_synthesize_task',
      toolArgs: { objective: cleanGoal.slice(0, 200) },
      requiresApproval: !isAutoApprovedTool('larua_synthesize_task', undefined, customBaseDir),
      status: 'pending'
    });
  }

  return steps.slice(0, Math.max(1, Math.min(maxSteps, 25)));
}

export function createBoundedTask(input: {
  objective: string;
  maxSteps?: number;
  steps?: Array<{ title: string; toolName: string; toolArgs?: Record<string, any>; requiresApproval?: boolean }>;
  authorizedScope?: AuthorizationScope;
  authorizedByOwner?: boolean;
  customBaseDir?: string;
  skipQueueWake?: boolean;
}): BoundedTask {
  const objective = String(input.objective || '').trim();
  if (!objective) {
    throw new Error('Task objective is required');
  }

  const normalizedObjective = objective.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const existingTasks = loadBoundedTasks(input.customBaseDir);
  const existingActive = existingTasks.find((t) => {
    const activeStatus =
      t.status === 'pending' ||
      t.status === 'ready' ||
      t.status === 'running' ||
      t.status === 'awaiting_approval' ||
      t.status === 'paused';
    if (!activeStatus) return false;
    const tNorm = String(t.objective || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return tNorm.length > 0 && tNorm === normalizedObjective;
  });
  if (existingActive) {
    return existingActive;
  }

  const maxSteps = Math.max(1, Math.min(Number(input.maxSteps) || 5, 25));
  const plannedSteps: BoundedTaskStep[] = Array.isArray(input.steps) && input.steps.length > 0
    ? input.steps.slice(0, 25).map((s, idx) => {
        const toolName = String(s.toolName || 'larua_search_memory');
        const requiresApproval =
          s.requiresApproval !== undefined
            ? Boolean(s.requiresApproval)
            : !isAutoApprovedTool(toolName, s.toolArgs, input.customBaseDir);
        return {
          id: `step_${idx + 1}_${crypto.randomBytes(3).toString('hex')}`,
          index: idx + 1,
          title: String(s.title || `Step ${idx + 1}`),
          toolName,
          toolArgs: s.toolArgs || {},
          requiresApproval,
          status: 'pending',
          lifecycleState: requiresApproval ? 'proposed' : 'authorized'
        };
      })
    : planStepsForObjective(objective, maxSteps, input.customBaseDir);

  const now = new Date().toISOString();
  const task: BoundedTask = ensureTaskLedgerFields({
    id: `bt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    objective,
    status: 'pending',
    maxSteps,
    stepsExecuted: 0,
    steps: plannedSteps,
    authorizedScope: input.authorizedScope,
    authorizedByOwner: Boolean(input.authorizedByOwner),
    receiptIds: [],
    budget: {
      maxSteps,
      maxRetriesPerStep: DEFAULT_MAX_RETRIES_PER_STEP,
      maxStepRuntimeMs: DEFAULT_MAX_STEP_RUNTIME_MS,
      leaseDurationMs: DEFAULT_TASK_LEASE_MS
    },
    evidence: [],
    unresolvedQuestions: [],
    permissionsSnapshot: [],
    failures: [],
    createdAt: now,
    updatedAt: now
  });

  saveBoundedTasks([task, ...existingTasks], input.customBaseDir);

  const createReceipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-task-planner',
    capabilityUsed: 'bounded_tasks.createBoundedTask',
    riskLevel: 'low',
    reversible: true,
    rawInput: { objective, maxSteps, stepCount: plannedSteps.length },
    summary: `Planned bounded multi-step task "${objective.slice(0, 60)}" (${plannedSteps.length} steps, budget ${maxSteps})`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/bounded_tasks.json',
    provenance: 'Bounded task planner',
    receiptCategory: 'workspace_mutation',
    customBaseDir: input.customBaseDir
  });

  emitRuntimeEvent(
    {
      type: 'task_lifecycle',
      subtype: 'task_created',
      source: 'bounded_tasks',
      provenance: 'Bounded task planner',
      executionStatus: 'pending',
      summary: `Created bounded task "${objective.slice(0, 80)}" (${plannedSteps.length} step(s))`,
      receiptId: createReceipt.id,
      payload: { taskId: task.id, maxSteps, stepCount: plannedSteps.length }
    },
    input.customBaseDir
  );

  // Immediately wake background runner when live in-process executive loop is active
  if (!input.customBaseDir && !input.skipQueueWake && isInProcessLoopActive()) {
    try {
      enqueueRuntimeWork({
        kind: 'task_resume',
        targetId: task.id,
        reason: `New background task queued: ${objective.slice(0, 80)}`,
        delayMs: 120
      });
    } catch {
      // non-fatal; periodic pulse still picks it up
    }
  }

  return task;
}

export async function createBoundedTaskWithAiPlanning(input: {
  objective: string;
  maxSteps?: number;
  steps?: Array<{ title: string; toolName: string; toolArgs?: Record<string, any>; requiresApproval?: boolean }>;
  authorizedScope?: AuthorizationScope;
  authorizedByOwner?: boolean;
  geminiClient?: any;
  customBaseDir?: string;
  skipQueueWake?: boolean;
}): Promise<BoundedTask> {
  const objective = String(input.objective || '').trim();
  if (!objective) {
    throw new Error('Task objective is required');
  }
  if (Array.isArray(input.steps) && input.steps.length > 0) {
    return createBoundedTask(input);
  }
  const maxSteps = Math.max(1, Math.min(Number(input.maxSteps) || 5, 25));

  if ((process.env.NODE_ENV !== 'test' || Boolean(input.geminiClient)) && maxSteps >= 2) {
    try {
      const plannerPrompt = [
        `Plan a concrete bounded background execution sequence (max ${Math.max(1, maxSteps - 1)} preparation step(s) before final synthesis) for this objective:`,
        `"${objective}"`,
        '',
        `Allowed toolNames: ${Array.from(PLANNER_ALLOWED_TOOLS).filter((t) => t !== 'larua_synthesize_task').join(', ')}.`,
        'Return ONLY a JSON array of objects: [{"title":"...","toolName":"...","toolArgs":{...}}].',
        'Use read/search/planning actions first; never include fabricated values.'
      ].join('\n');
      const turn = await executeSwappableReasoningTurn({
        prompt: plannerPrompt,
        geminiClient: input.geminiClient ?? null,
        customBaseDir: input.customBaseDir,
        allowFallback: true,
        systemInstructionOverride:
          'You are a strict JSON task planner for Larua AI. Output only a valid JSON array of tool steps with no markdown fences.'
      });

      const isRealModelOutput =
        turn.engineId !== 'deterministic-manifest-engine' &&
        !String(turn.modelUsed || '').includes('offline-manifest-fallback') &&
        !turn.responseText.trim().startsWith('[Fallback Notice');

      if (isRealModelOutput && turn.responseText.trim()) {
        const cleaned = turn.responseText
          .trim()
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/```\s*$/i, '')
          .trim();
        const jsonMatch = cleaned.match(/\[[\s\S]*\]/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const validSteps: Array<{ title: string; toolName: string; toolArgs?: Record<string, any> }> = [];
            for (const rawStep of parsed) {
              if (validSteps.length >= Math.max(1, maxSteps - 1)) break;
              const toolName = typeof rawStep?.toolName === 'string' ? rawStep.toolName.trim() : '';
              if (!PLANNER_ALLOWED_TOOLS.has(toolName) || toolName === 'larua_synthesize_task') continue;
              const title =
                typeof rawStep?.title === 'string' && rawStep.title.trim()
                  ? rawStep.title.trim().slice(0, 140)
                  : `Execute ${toolName}`;
              const toolArgs =
                rawStep?.toolArgs && typeof rawStep.toolArgs === 'object' && !Array.isArray(rawStep.toolArgs)
                  ? rawStep.toolArgs
                  : {};
              validSteps.push({ title, toolName, toolArgs });
            }
            if (validSteps.length > 0) {
              validSteps.push({
                title: 'Synthesize gathered findings into deliverable summary & persistent memory',
                toolName: 'larua_synthesize_task',
                toolArgs: { objective: objective.slice(0, 200) }
              });
              return createBoundedTask({
                objective,
                maxSteps,
                steps: validSteps,
                customBaseDir: input.customBaseDir,
                skipQueueWake: input.skipQueueWake
              });
            }
          }
        }
      }
    } catch {
      // Fall back cleanly to deterministic domain planning
    }
  }

  return createBoundedTask(input);
}

/**
 * Atomically claims the next ready/pending step under a disk lease & policy check and executes it.
 */
export async function executeNextBoundedTaskStep(
  taskId: string,
  options: {
    approveStepId?: string;
    workerId?: string;
    authorizedByUser?: boolean;
    autoConfirmSafeOutbound?: boolean;
    authorizedScope?: AuthorizationScope;
    confirmedFinancialCommitment?: boolean;
    googleAccessToken?: string;
    geminiClient?: any;
    leaseDurationMs?: number;
    customBaseDir?: string;
  } = {}
): Promise<{
  task: BoundedTask;
  executedStep?: BoundedTaskStep;
  receipt?: ActionReceipt;
  haltedReason?: string;
}> {
  const tasks = loadBoundedTasks(options.customBaseDir);
  const idx = tasks.findIndex((t) => t.id === taskId);
  if (idx === -1) {
    throw new Error('Bounded task not found');
  }

  const task = ensureTaskLedgerFields(tasks[idx]);
  if (task.status === 'stopped' || task.status === 'completed' || task.status === 'failed') {
    return { task, haltedReason: task.stopReason || `Task is already ${task.status}` };
  }
  if (task.status === 'paused') {
    return { task, haltedReason: 'Task is paused' };
  }
  if (task.stepsExecuted >= task.maxSteps) {
    task.status = 'completed';
    task.stopReason = `Step budget reached (${task.stepsExecuted}/${task.maxSteps})`;
    task.updatedAt = new Date().toISOString();
    saveBoundedTasks(tasks, options.customBaseDir);
    return { task, haltedReason: task.stopReason };
  }

  const nextStep = task.steps.find(
    (s) => s.status === 'ready' || s.status === 'pending' || s.status === 'awaiting_approval'
  );
  if (!nextStep) {
    const blockedStep = task.steps.find((s) => s.status === 'blocked');
    if (blockedStep) {
      task.status = 'blocked';
      task.stopReason = blockedStep.error || `Blocked at step ${blockedStep.index}`;
      task.updatedAt = new Date().toISOString();
      saveBoundedTasks(tasks, options.customBaseDir);
      return { task, haltedReason: task.stopReason };
    }
    task.status = 'completed';
    task.stopReason = 'All planned steps completed';
    task.updatedAt = new Date().toISOString();
    saveBoundedTasks(tasks, options.customBaseDir);
    return { task, haltedReason: task.stopReason };
  }

  const effectiveScope = options.authorizedScope ?? task.authorizedScope;
  const approvedViaQuestion =
    nextStep.policyDecision === 'allow' &&
    typeof nextStep.notes === 'string' &&
    nextStep.notes.startsWith('Owner clarified:');
  const explicitStepApproval = options.approveStepId === nextStep.id || approvedViaQuestion;
  const effectiveAuthorizedByUser =
    options.authorizedByUser !== undefined ? options.authorizedByUser : Boolean(task.authorizedByOwner);
  const policyEval = evaluateToolExecutionPolicy({
    toolName: nextStep.toolName,
    toolArgs: nextStep.toolArgs,
    authorizedByUser: effectiveAuthorizedByUser,
    explicitStepApproval,
    stepRequiresApprovalFlag: nextStep.requiresApproval,
    autoConfirmSafeOutbound: options.autoConfirmSafeOutbound,
    authorizedScope: effectiveScope,
    confirmedFinancialCommitment: options.confirmedFinancialCommitment,
    source: options.workerId || 'bounded_tasks',
    customBaseDir: options.customBaseDir
  });

  nextStep.policyDecision = policyEval.decision;
  nextStep.policyReason = policyEval.reason;
  task.permissionsSnapshot!.push({
    stepId: nextStep.id,
    toolName: nextStep.toolName,
    tier: policyEval.tier,
    decision: policyEval.decision,
    reason: policyEval.reason,
    evaluatedAt: policyEval.evaluatedAt
  });
  if (task.permissionsSnapshot!.length > 50) {
    task.permissionsSnapshot = task.permissionsSnapshot!.slice(-50);
  }

  if (!policyEval.allowed) {
    const nowIso = new Date().toISOString();
    if (policyEval.decision === 'deny') {
      nextStep.status = 'blocked';
      nextStep.error = policyEval.reason;
      task.status = 'blocked';
      task.stopReason = policyEval.reason;
    } else {
      nextStep.status = 'awaiting_approval';
      task.status = 'awaiting_approval';
      task.stopReason = `Approval required before running step ${nextStep.index}: ${nextStep.title}`;
    }
    if (
      policyEval.blockingQuestion &&
      !task.unresolvedQuestions!.some((q) => !q.resolvedAt && q.stepId === nextStep.id)
    ) {
      task.unresolvedQuestions!.push({
        id: `uq_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        question: policyEval.blockingQuestion,
        stepId: nextStep.id,
        createdAt: nowIso
      });
    }
    task.updatedAt = nowIso;
    saveBoundedTasks(tasks, options.customBaseDir);
    emitRuntimeEvent(
      {
        type: 'task_lifecycle',
        subtype: policyEval.decision === 'deny' ? 'task_policy_blocked' : 'task_awaiting_approval',
        source: 'bounded_tasks',
        provenance: `Bounded task ${task.id}`,
        executionStatus: 'blocked',
        authorization: {
          scope: 'OPERATE',
          authorizedByUser: Boolean(options.authorizedByUser),
          approvalRequired: policyEval.decision === 'require_approval'
        },
        summary: task.stopReason,
        payload: {
          taskId: task.id,
          stepId: nextStep.id,
          toolName: nextStep.toolName,
          policyDecision: policyEval.decision
        }
      },
      options.customBaseDir
    );
    return { task, haltedReason: task.stopReason };
  }

  const nowMs = Date.now();
  const hasLiveDiskLease =
    nextStep.status === 'running' &&
    (!nextStep.leaseExpiresAt || Date.parse(nextStep.leaseExpiresAt) > nowMs);

  const claimKey = `${options.customBaseDir || STATE_DIR}:${task.id}:${nextStep.id}`;
  if (activeStepClaims.has(claimKey) || hasLiveDiskLease) {
    throw new Error(`Step ${nextStep.index} is already claimed by an active worker`);
  }

  // Atomic ready -> running lease claim on disk
  const leaseDurationMs = Math.max(
    5_000,
    options.leaseDurationMs ?? task.budget?.leaseDurationMs ?? DEFAULT_TASK_LEASE_MS
  );
  const leaseOwner = options.workerId || `larua-bounded-runner:${process.pid}`;
  const leaseToken = `stpl_${crypto.randomBytes(6).toString('hex')}`;
  const nowIso = new Date(nowMs).toISOString();

  activeStepClaims.add(claimKey);
  try {
    nextStep.status = 'running';
    nextStep.claimedBy = leaseOwner;
    nextStep.claimedAt = nowIso;
    nextStep.leaseOwner = leaseOwner;
    nextStep.leaseToken = leaseToken;
    nextStep.leaseExpiresAt = new Date(nowMs + leaseDurationMs).toISOString();
    nextStep.lastHeartbeatAt = nowIso;
    task.status = 'running';
    task.stopReason = undefined;
    task.updatedAt = nowIso;
    saveBoundedTasks(tasks, options.customBaseDir);

    let stepSuccess = false;
    let stepResultSummary = '';
    let stepError: string | undefined;
    let stepErrorCode: string | undefined;
    let stepRecoverable: boolean | undefined;

    const maxStepRuntimeMs = Math.max(
      50,
      task.budget?.maxStepRuntimeMs ?? DEFAULT_MAX_STEP_RUNTIME_MS
    );

    const runStepWithBudget = async (): Promise<void> => {
      if (nextStep.toolName === 'web_search') {
        try {
          const searchRes = await autonomousSearch(
            String(nextStep.toolArgs?.query || task.objective),
            4,
            options.geminiClient || null
          );
          stepSuccess = Boolean(searchRes.success);
          const searchItems = Array.isArray(searchRes.results) ? searchRes.results : [];
          stepResultSummary = `Retrieved ${searchItems.length} public web results (${searchItems.map((r) => r.title).slice(0, 2).join('; ')})`;
          nextStep.output = searchItems;
          if (!stepSuccess && searchRes.error) {
            stepError = searchRes.error;
            stepRecoverable = true;
          }
        } catch (err: any) {
          stepSuccess = false;
          stepError = err?.message || 'Web search failed';
          stepRecoverable = true;
        }
      } else if (nextStep.toolName === 'larua_synthesize_task') {
        try {
          const priorCompleted = task.steps.filter(
            (s) => s.status === 'completed' && s.id !== nextStep.id
          );
          let synthesis = buildDeterministicTaskSynthesis(task, priorCompleted);

          if ((process.env.NODE_ENV !== 'test' || Boolean(options.geminiClient)) && priorCompleted.length > 0) {
            try {
              const stepBriefs = priorCompleted
                .map((s) => {
                  const out = summarizeStepOutputForSynthesis(s.output);
                  return `- Step ${s.index} (${s.toolName} — ${s.title}): ${out || 'completed'}`;
                })
                .join('\n');
              const turn = await executeSwappableReasoningTurn({
                prompt: [
                  `Synthesize a concise, factual final deliverable (2-5 sentences) for this completed background task:`,
                  `Objective: ${task.objective}`,
                  '',
                  'Gathered step results:',
                  stepBriefs,
                  '',
                  'Cite only concrete findings from the step results above.'
                ].join('\n'),
                geminiClient: options.geminiClient ?? null,
                customBaseDir: options.customBaseDir,
                allowFallback: true
              });
              const isRealModel =
                turn.engineId !== 'deterministic-manifest-engine' &&
                !String(turn.modelUsed || '').includes('offline-manifest-fallback') &&
                !turn.responseText.trim().startsWith('[Fallback Notice');
              if (isRealModel && turn.responseText.trim()) {
                synthesis = sanitizeCredentialText(turn.responseText.trim()).slice(0, 1200);
              }
            } catch {
              // keep deterministic evidence synthesis
            }
          }

          const noteKey = `task_outcome_${task.id}`;
          upsertSemanticKnowledgeNote(
            {
              key: noteKey,
              title: `Task deliverable: ${task.objective.slice(0, 80)}`,
              summary: synthesis.slice(0, 400),
              bodyMarkdown: `# ${task.objective}\n\n${synthesis}`,
              domain: 'background_task',
              confidence: 0.9,
              provenance: `bounded_task:${task.id}`,
              tags: ['bounded-task', 'deliverable'],
              actor: leaseOwner
            },
            options.customBaseDir
          );

          recordUnifiedMemory({
            type: 'PROJECT_DECISION',
            key: noteKey,
            content: synthesis,
            confidence: 0.9,
            provenance: {
              source: 'Bounded Task Synthesis',
              sourceType: 'tool',
              context: `Synthesized outcome for task ${task.id}`
            },
            tags: ['bounded_task', 'synthesis'],
            pinned: false,
            customBaseDir: options.customBaseDir
          });

          task.finalSummary = synthesis;
          nextStep.notes = synthesis.slice(0, 300);
          nextStep.output = {
            summary: synthesis,
            synthesizedSteps: priorCompleted.length,
            memoryKey: noteKey
          };
          stepSuccess = true;
          stepResultSummary = synthesis.slice(0, 200);
        } catch (synthErr: any) {
          stepSuccess = false;
          stepError = synthErr?.message || 'Task synthesis failed';
          stepRecoverable = false;
        }
      } else {
        const effectiveArgs: Record<string, any> = { ...(nextStep.toolArgs || {}) };
        const isOutboundCommStep =
          (nextStep.toolName === 'larua_email_manage' &&
            ['send', 'reply', 'draft'].includes(String(effectiveArgs.action || ''))) ||
          ((nextStep.toolName === 'larua_sms_manage' || nextStep.toolName === 'larua_telegram_manage') &&
            String(effectiveArgs.action || '') === 'send') ||
          nextStep.toolName === 'larua_telegram_send';
        if (isOutboundCommStep && !effectiveArgs.idempotencyKey) {
          effectiveArgs.idempotencyKey = `bt_${task.id}_${nextStep.id}`;
        }
        if ((explicitStepApproval || policyEval.allowed) && isOutboundCommStep) {
          effectiveArgs.confirmedExactParams = true;
        }

        const dispatch = await dispatchCompanionChatTool(nextStep.toolName, effectiveArgs, {
          authorizedByUser: options.authorizedByUser || explicitStepApproval,
          explicitStepApproval,
          autoConfirmSafeOutbound: options.autoConfirmSafeOutbound,
          authorizedScope: effectiveScope,
          confirmedFinancialCommitment: options.confirmedFinancialCommitment,
          source: leaseOwner,
          googleAccessToken: options.googleAccessToken,
          geminiClient: options.geminiClient,
          customBaseDir: options.customBaseDir,
          customRoot:
            options.customBaseDir && path.basename(path.resolve(options.customBaseDir)) === '.sovereign_state'
              ? path.dirname(path.resolve(options.customBaseDir))
              : undefined
        });
        stepSuccess = dispatch.success;
        if (dispatch.data !== undefined) {
          nextStep.output = dispatch.data;
        }
        if (dispatch.success) {
          stepResultSummary =
            typeof dispatch.data === 'string'
              ? dispatch.data.slice(0, 200)
              : JSON.stringify(dispatch.data ?? {}).slice(0, 200);
        } else {
          stepError = dispatch.error || 'Tool execution failed';
          stepErrorCode =
            typeof dispatch.data?.errorCode === 'string' ? dispatch.data.errorCode : undefined;
          if (typeof dispatch.data?.recoverable === 'boolean') {
            stepRecoverable = dispatch.data.recoverable;
          } else if (
            /\b(429|502|503|504|timeout|timed out|etimedout|econnreset|eai_again|rate[_ -]?limit|quota|temporar|fetch failed)\b/i.test(
              `${stepError} ${stepErrorCode || ''}`
            )
          ) {
            stepRecoverable = true;
          }
        }
      }
    };

    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        runStepWithBudget(),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error(`STEP_RUNTIME_BUDGET_EXCEEDED: Step exceeded ${maxStepRuntimeMs}ms limit`));
          }, maxStepRuntimeMs);
        })
      ]);
    } catch (budgetErr: any) {
      stepSuccess = false;
      stepError = budgetErr?.message || 'Step runtime budget exceeded';
      stepErrorCode = 'STEP_RUNTIME_BUDGET_EXCEEDED';
      stepRecoverable = true;
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }

    const attemptIso = new Date().toISOString();
    const receipt = recordActionReceipt({
      actionType:
        nextStep.toolName === 'web_search'
          ? 'web_search'
          : nextStep.toolName === 'larua_email_manage' &&
            ['send', 'reply'].includes(String(nextStep.toolArgs?.action || ''))
          ? 'email_send'
          : ((nextStep.toolName === 'larua_sms_manage' || nextStep.toolName === 'larua_telegram_manage') &&
              String(nextStep.toolArgs?.action || '') === 'send') ||
            nextStep.toolName === 'larua_telegram_send'
          ? 'sms_send'
          : 'tool_exec',
      actor: leaseOwner,
      capabilityUsed: nextStep.toolName,
      riskLevel: policyEval.riskLevel,
      reversible: true,
      rawInput: nextStep.toolArgs,
      summary: stepSuccess
        ? `Task step ${nextStep.index}: ${nextStep.title} -> ${stepResultSummary}`
        : `Task step ${nextStep.index} ${stepRecoverable ? 'paused (recoverable)' : 'failed'}: ${stepError}`,
      outcome: stepSuccess ? 'executed' : 'failed',
      reasonIfBlocked: stepError,
      provenance: `Bounded task ${task.id}`,
      verified: stepSuccess,
      customBaseDir: options.customBaseDir
    });

    nextStep.receiptId = receipt.id;
    nextStep.lastAttemptAt = attemptIso;
    if (!Array.isArray(nextStep.attempts)) nextStep.attempts = [];
    nextStep.attempts.push({
      attempt: nextStep.attempts.length + 1,
      timestamp: attemptIso,
      outcome: stepSuccess ? 'executed' : 'failed',
      ...(stepError ? { error: stepError } : {}),
      ...(stepRecoverable !== undefined ? { recoverable: stepRecoverable } : {}),
      receiptId: receipt.id
    });
    task.receiptIds.push(receipt.id);
    // Clear lease on step boundary
    nextStep.leaseOwner = undefined;
    nextStep.leaseToken = undefined;
    nextStep.leaseExpiresAt = undefined;

    const finishedIso = new Date().toISOString();

    if (stepSuccess) {
      nextStep.completedAt = finishedIso;
      nextStep.status = 'completed';
      nextStep.error = undefined;
      nextStep.errorCode = undefined;
      nextStep.recoverable = undefined;
      task.stepsExecuted += 1;

      task.evidence!.push({
        id: `ev_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        timestamp: finishedIso,
        stepId: nextStep.id,
        toolName: nextStep.toolName,
        summary: stepResultSummary || nextStep.title,
        receiptId: receipt.id,
        source: leaseOwner
      });
      if (task.evidence!.length > 50) {
        task.evidence = task.evidence!.slice(-50);
      }

      const nextRunnable = task.steps.find(
        (s) => s.status === 'pending' || s.status === 'ready' || s.status === 'awaiting_approval'
      );
      if (!nextRunnable) {
        task.status = 'completed';
        task.stopReason = task.finalSummary
          ? `Completed cleanly — ${task.finalSummary.slice(0, 240)}`
          : 'All planned steps completed cleanly';
      } else if (task.stepsExecuted >= task.maxSteps) {
        task.status = 'completed';
        task.stopReason = `Stopped cleanly at step budget (${task.stepsExecuted}/${task.maxSteps})`;
      } else {
        task.status = nextRunnable.status === 'ready' ? 'ready' : 'pending';
      }
    } else if (stepRecoverable && (nextStep.retryCount || 0) < (task.budget?.maxRetriesPerStep ?? DEFAULT_MAX_RETRIES_PER_STEP)) {
      nextStep.status = 'pending';
      nextStep.claimedBy = undefined;
      nextStep.claimedAt = undefined;
      nextStep.error = stepError;
      nextStep.errorCode = stepErrorCode;
      nextStep.recoverable = true;
      nextStep.retryCount = (nextStep.retryCount || 0) + 1;
      nextStep.notes = 'Paused on recoverable external service failure; ready to resume safely.';
      task.status = 'paused';
      task.stopReason = `Paused at step ${nextStep.index} (recoverable): ${stepError}`;
      task.failures!.push({
        id: `fail_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        timestamp: finishedIso,
        stepId: nextStep.id,
        toolName: nextStep.toolName,
        error: stepError || 'Recoverable step failure',
        errorCode: stepErrorCode,
        recoverable: true,
        recoveryAction: 'paused_with_retry_backoff'
      });
    } else {
      nextStep.completedAt = finishedIso;
      nextStep.status = 'failed';
      nextStep.error = stepError;
      nextStep.errorCode = stepErrorCode;
      nextStep.recoverable = false;
      task.status = 'failed';
      task.stopReason = `Stopped at step ${nextStep.index} due to tool failure: ${stepError}`;
      task.failures!.push({
        id: `fail_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        timestamp: finishedIso,
        stepId: nextStep.id,
        toolName: nextStep.toolName,
        error: stepError || 'Non-recoverable step failure',
        errorCode: stepErrorCode,
        recoverable: false,
        recoveryAction: 'halted_failed'
      });
    }

    task.updatedAt = finishedIso;
    saveBoundedTasks(tasks, options.customBaseDir);

    if (stepSuccess) {
      emitRuntimeEvent(
        {
          type: 'task_lifecycle',
          subtype: task.status === 'completed' ? 'task_completed' : 'step_completed',
          source: 'bounded_tasks',
          provenance: `Bounded task ${task.id}`,
          executionStatus: 'completed',
          authorization: { scope: 'OPERATE', authorizedByUser: Boolean(options.authorizedByUser) },
          summary: `Task ${task.id} step ${nextStep.index} [${nextStep.toolName}] succeeded (${task.stepsExecuted}/${task.maxSteps})`,
          receiptId: receipt.id,
          payload: { taskId: task.id, stepId: nextStep.id, taskStatus: task.status }
        },
        options.customBaseDir
      );
    } else {
      emitRuntimeEvent(
        {
          type: 'execution_failure',
          subtype: stepRecoverable ? 'step_paused_recoverable' : 'step_failed',
          source: 'bounded_tasks',
          provenance: `Bounded task ${task.id}`,
          executionStatus: 'failed',
          summary: `Task ${task.id} step ${nextStep.index} [${nextStep.toolName}] ${
            stepRecoverable ? 'paused (recoverable)' : 'failed'
          }: ${stepError || 'error'}`,
          receiptId: receipt.id,
          payload: {
            taskId: task.id,
            stepId: nextStep.id,
            recoverable: Boolean(stepRecoverable),
            retryCount: nextStep.retryCount || 0,
            errorCode: stepErrorCode
          }
        },
        options.customBaseDir
      );
    }

    if (!options.customBaseDir) {
      try {
        updateWorkingMemory({
          activeGoal: task.objective,
          subtasks: task.steps.map((s) => ({
            id: s.id,
            title: `${s.index}. ${s.title}`,
            status:
              s.status === 'completed'
                ? 'completed'
                : s.status === 'running'
                ? 'in_progress'
                : s.status === 'failed' || s.status === 'blocked'
                ? 'blocked'
                : 'pending'
          })),
          scratchpadNotes: [
            `Task ${task.id} status=${task.status}, stepsExecuted=${task.stepsExecuted}/${task.maxSteps}`,
            stepSuccess
              ? `Step ${nextStep.index} [${nextStep.toolName}] ok: ${stepResultSummary.slice(0, 120)}`
              : `Step ${nextStep.index} [${nextStep.toolName}] ${stepRecoverable ? 'paused' : 'failed'}: ${stepError || 'error'}`
          ]
        });
        recordOperationalOutcome({
          domain: 'bounded_task_execution',
          category: 'systems_concurrency',
          success: stepSuccess,
          verificationPassed: stepSuccess,
          summary: stepSuccess ? stepResultSummary : (stepError || nextStep.title),
          toolName: nextStep.toolName
        });
      } catch {
        // keep task completion resilient even if telemetry write fails
      }
    }

    return { task, executedStep: nextStep, receipt };
  } finally {
    activeStepClaims.delete(claimKey);
  }
}

export async function runBoundedTaskUntilBoundary(
  taskId: string,
  options: {
    authorizedByUser?: boolean;
    autoConfirmSafeOutbound?: boolean;
    authorizedScope?: AuthorizationScope;
    confirmedFinancialCommitment?: boolean;
    googleAccessToken?: string;
    geminiClient?: any;
    customBaseDir?: string;
    autoRetryRecoverable?: boolean;
    inlineRetryDelayMs?: number;
  } = {}
): Promise<{
  task: BoundedTask;
  receipts: ActionReceipt[];
}> {
  const receipts: ActionReceipt[] = [];
  let latest = loadBoundedTasks(options.customBaseDir).find((t) => t.id === taskId);
  if (!latest) throw new Error('Bounded task not found');

  const maxRetriesPerStep = latest.budget?.maxRetriesPerStep ?? DEFAULT_MAX_RETRIES_PER_STEP;
  const maxLoopIterations = latest.maxSteps * (maxRetriesPerStep + 1);
  const retryDelayMs = Math.max(0, Math.min(options.inlineRetryDelayMs ?? 40, 500));
  const autoRetryEnabled = options.autoRetryRecoverable !== false;

  for (let i = 0; i < maxLoopIterations; i++) {
    const res = await executeNextBoundedTaskStep(taskId, {
      authorizedByUser: options.authorizedByUser,
      autoConfirmSafeOutbound: options.autoConfirmSafeOutbound,
      authorizedScope: options.authorizedScope,
      confirmedFinancialCommitment: options.confirmedFinancialCommitment,
      googleAccessToken: options.googleAccessToken,
      geminiClient: options.geminiClient,
      customBaseDir: options.customBaseDir
    });
    if (res.receipt) receipts.push(res.receipt);
    latest = res.task;

    if (latest.status === 'paused') {
      const failedStep = res.executedStep;
      const errSignature = `${failedStep?.errorCode || ''} ${failedStep?.error || ''}`;
      const isUserCredentialBoundary = /AUTH_REQUIRED|GMAIL_AUTH|OAUTH|CREDENTIALS/i.test(errSignature);
      if (
        autoRetryEnabled &&
        failedStep?.recoverable &&
        !isUserCredentialBoundary &&
        (failedStep.retryCount || 0) <= maxRetriesPerStep
      ) {
        if (retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
        const resumed = controlBoundedTask(taskId, 'resume', options.customBaseDir);
        if (resumed) {
          latest = resumed;
          continue;
        }
      }
      break;
    }

    if (
      latest.status === 'completed' ||
      latest.status === 'failed' ||
      latest.status === 'stopped' ||
      latest.status === 'awaiting_approval' ||
      latest.status === 'blocked'
    ) {
      break;
    }
  }
  return { task: latest, receipts };
}

export function controlBoundedTask(
  taskId: string,
  action: 'pause' | 'resume' | 'stop',
  customBaseDir?: string
): BoundedTask | null {
  const tasks = loadBoundedTasks(customBaseDir);
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return null;

  if (action === 'pause' && (task.status === 'pending' || task.status === 'ready' || task.status === 'running')) {
    task.status = 'paused';
    task.stopReason = 'Paused by user';
  } else if (action === 'resume' && (task.status === 'paused' || task.status === 'awaiting_approval' || task.status === 'blocked')) {
    task.status = 'pending';
    task.stopReason = undefined;
  } else if (action === 'stop') {
    task.status = 'stopped';
    task.stopReason = 'Stopped by user';
  }
  task.updatedAt = new Date().toISOString();
  saveBoundedTasks(tasks, customBaseDir);
  return task;
}

export function deleteBoundedTask(taskId: string, customBaseDir?: string): boolean {
  const tasks = loadBoundedTasks(customBaseDir);
  const filtered = tasks.filter((t) => t.id !== taskId);
  if (filtered.length === tasks.length) return false;
  saveBoundedTasks(filtered, customBaseDir);
  return true;
}
