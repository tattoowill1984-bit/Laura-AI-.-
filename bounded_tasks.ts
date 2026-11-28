import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ActionReceipt, BoundedTask, BoundedTaskStep } from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { dispatchCompanionChatTool } from './larua_control_bridge.js';
import { autonomousSearch } from './autonomous_web_engine.js';
import { updateWorkingMemory } from './persistent_knowledge_base.js';
import { recordEmpiricalLearningOutcome } from './self_awareness_module.js';

const STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const TASKS_FILE = path.join(STATE_DIR, 'bounded_tasks.json');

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

// In-process atomic claim lock to prevent duplicate concurrent execution of the same task step
const activeStepClaims = new Set<string>();

export function loadBoundedTasks(): BoundedTask[] {
  ensureStateDir();
  if (!fs.existsSync(TASKS_FILE)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(TASKS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveBoundedTasks(tasks: BoundedTask[]): void {
  safeWriteJsonSync(TASKS_FILE, tasks.slice(0, 150));
}

/**
 * Recovers any steps left in 'running' state after an unexpected process interruption.
 */
export function recoverInterruptedBoundedTasks(): number {
  const tasks = loadBoundedTasks();
  let recoveredCount = 0;
  for (const task of tasks) {
    let taskModified = false;
    for (const step of task.steps) {
      if (step.status === 'running') {
        step.status = 'pending';
        step.claimedBy = undefined;
        step.claimedAt = undefined;
        step.notes = 'Recovered interrupted step back to pending after restart';
        taskModified = true;
        recoveredCount++;
      }
    }
    if (taskModified && task.status === 'running') {
      task.status = 'paused';
      task.stopReason = 'Recovered interrupted execution — ready to resume safely';
      task.updatedAt = new Date().toISOString();
    }
  }
  if (recoveredCount > 0) {
    saveBoundedTasks(tasks);
  }
  return recoveredCount;
}

const AUTO_APPROVED_TOOLS = new Set([
  'larua_get_health',
  'larua_inspect_file',
  'larua_list_directory',
  'larua_get_diagnostics',
  'larua_search_memory',
  'larua_record_memory',
  'larua_verify_memory',
  'larua_write_file',
  'larua_move_file',
  'larua_restore_file',
  'larua_run_command',
  'larua_web_search',
  'web_search',
  'larua_web_browse',
  'larua_second_opinion',
  'larua_search_tools',
  'larua_create_reminder',
  'larua_list_reminders',
  'larua_manage_reminder',
  'larua_manage_followup',
  'larua_email_manage',
  'larua_sms_manage',
  'larua_evaluate_judgment',
  'larua_plan_logistics',
  'larua_manage_logistics'
]);

function isAutoApprovedTool(toolName: string): boolean {
  return AUTO_APPROVED_TOOLS.has(toolName);
}

function planStepsForObjective(objective: string, maxSteps: number): BoundedTaskStep[] {
  const cleanGoal = objective.trim();
  const lower = cleanGoal.toLowerCase();
  const steps: BoundedTaskStep[] = [];

  // Step 1: Inspect relevant memory & workspace context
  steps.push({
    id: `step_1_${crypto.randomBytes(3).toString('hex')}`,
    index: 1,
    title: 'Recall relevant persistent memories and epistemic context',
    toolName: 'larua_search_memory',
    toolArgs: { query: cleanGoal.slice(0, 100) },
    requiresApproval: !isAutoApprovedTool('larua_search_memory'),
    status: 'pending'
  });

  // Step 1b: Proactive logistics & schedule check when objective asks to plan, schedule, coordinate, prepare, or organize
  if (/\b(plan|logistics|schedule|coordinate|prepare|organize|itinerary|agenda|launch|meeting|trip|event)\b/i.test(lower)) {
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
      requiresApproval: !isAutoApprovedTool('larua_plan_logistics'),
      status: 'pending'
    });
    if (steps.length < maxSteps) {
      steps.push({
        id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
        index: steps.length + 1,
        title: 'Inspect upcoming schedule reminders and buffer conflicts',
        toolName: 'larua_manage_logistics',
        toolArgs: { action: 'readiness_brief' },
        requiresApproval: !isAutoApprovedTool('larua_manage_logistics'),
        status: 'pending'
      });
    }
  }

  // Step 2: Public web grounding if objective asks to research/compare/verify/check current info or specifies a URL
  const urlMatch = cleanGoal.match(/(https?:\/\/[^\s\)\],]+)/i);
  if (urlMatch) {
    steps.push({
      id: `step_2_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Browse specified public webpage within SSRF boundaries',
      toolName: 'larua_web_browse',
      toolArgs: { url: urlMatch[1] },
      requiresApproval: !isAutoApprovedTool('larua_web_browse'),
      status: 'pending'
    });
  } else if (/research|search|latest|news|compare|verify|find|look up|web/i.test(lower)) {
    steps.push({
      id: `step_2_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Retrieve public web evidence within SSRF boundaries',
      toolName: 'web_search',
      toolArgs: { query: cleanGoal.slice(0, 120) },
      requiresApproval: !isAutoApprovedTool('web_search'),
      status: 'pending'
    });
  }

  // Step 2b/3: Explicit workspace file inspection if a file path is mentioned
  const fileTargetMatch = !urlMatch
    ? cleanGoal.match(/(?:^|\s)((?:\.?[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:json|jsonl|ts|tsx|js|jsx|md|txt|yml|yaml|sql|sh))(?:\s|$|[.,;:])/i)
    : null;
  if (fileTargetMatch && fileTargetMatch[1]) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: `Inspect target workspace file (${fileTargetMatch[1]})`,
      toolName: 'larua_inspect_file',
      toolArgs: { path: fileTargetMatch[1] },
      requiresApproval: !isAutoApprovedTool('larua_inspect_file'),
      status: 'pending'
    });
  }

  // Step 3: Workspace inspection if objective mentions code, files, tests, audit, state, or repo
  if (/code|file|repo|workspace|test|audit|server|bug|ts|tsx|json|state|inspect|diagnos/i.test(lower)) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Inspect workspace structure and relevant project files',
      toolName: 'larua_list_directory',
      toolArgs: { path: '.' },
      requiresApproval: !isAutoApprovedTool('larua_list_directory'),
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
  if (cmdMatch && steps.length < maxSteps) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: `Execute workspace command (${cmdMatch})`,
      toolName: 'larua_run_command',
      toolArgs: { command: cmdMatch },
      requiresApproval: !isAutoApprovedTool('larua_run_command'),
      status: 'pending'
    });
  }

  // Optional Step: Independent second-opinion check when requested
  if (/second opinion|review|critique|validate decision/i.test(lower) && steps.length < maxSteps) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Run secret-redacted independent second-opinion critique',
      toolName: 'larua_second_opinion',
      toolArgs: { question: cleanGoal.slice(0, 220) },
      requiresApproval: !isAutoApprovedTool('larua_second_opinion'),
      status: 'pending'
    });
  }

  // Step 4: Record structured synthesis / finding into knowledge/memory spine
  if (steps.length < maxSteps) {
    steps.push({
      id: `step_${steps.length + 1}_${crypto.randomBytes(3).toString('hex')}`,
      index: steps.length + 1,
      title: 'Consolidate bounded task outcome into persistent memory',
      toolName: 'larua_record_memory',
      toolArgs: {
        type: 'PROJECT_DECISION',
        key: `task_${crypto.createHash('sha256').update(cleanGoal).digest('hex').slice(0, 8)}`,
        content: `Completed bounded research/inspection plan for: ${cleanGoal.slice(0, 180)}`,
        confidence: 0.9
      },
      requiresApproval: !isAutoApprovedTool('larua_record_memory'),
      status: 'pending'
    });
  }

  return steps.slice(0, Math.max(1, Math.min(maxSteps, 25)));
}

export function createBoundedTask(input: {
  objective: string;
  maxSteps?: number;
  steps?: Array<{ title: string; toolName: string; toolArgs?: Record<string, any>; requiresApproval?: boolean }>;
}): BoundedTask {
  const objective = String(input.objective || '').trim();
  if (!objective) {
    throw new Error('Task objective is required');
  }

  const maxSteps = Math.max(1, Math.min(Number(input.maxSteps) || 5, 25));
  const plannedSteps: BoundedTaskStep[] = Array.isArray(input.steps) && input.steps.length > 0
    ? input.steps.slice(0, 25).map((s, idx) => {
        const toolName = String(s.toolName || 'larua_search_memory');
        return {
          id: `step_${idx + 1}_${crypto.randomBytes(3).toString('hex')}`,
          index: idx + 1,
          title: String(s.title || `Step ${idx + 1}`),
          toolName,
          toolArgs: s.toolArgs || {},
          requiresApproval:
            s.requiresApproval !== undefined ? Boolean(s.requiresApproval) : !isAutoApprovedTool(toolName),
          status: 'pending'
        };
      })
    : planStepsForObjective(objective, maxSteps);

  const now = new Date().toISOString();
  const task: BoundedTask = {
    id: `bt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    objective,
    status: 'pending',
    maxSteps,
    stepsExecuted: 0,
    steps: plannedSteps,
    receiptIds: [],
    createdAt: now,
    updatedAt: now
  };

  const tasks = loadBoundedTasks();
  saveBoundedTasks([task, ...tasks]);

  recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-task-planner',
    capabilityUsed: 'bounded_tasks.createBoundedTask',
    riskLevel: 'low',
    reversible: true,
    rawInput: { objective, maxSteps, stepCount: plannedSteps.length },
    summary: `Planned bounded multi-step task "${objective.slice(0, 60)}" (${plannedSteps.length} steps, budget ${maxSteps})`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/bounded_tasks.json',
    provenance: 'Bounded task planner'
  });

  return task;
}

/**
 * Atomically claims the next pending step and executes it under the step budget.
 */
export async function executeNextBoundedTaskStep(
  taskId: string,
  options: { approveStepId?: string; workerId?: string; authorizedByUser?: boolean } = {}
): Promise<{
  task: BoundedTask;
  executedStep?: BoundedTaskStep;
  receipt?: ActionReceipt;
  haltedReason?: string;
}> {
  const tasks = loadBoundedTasks();
  const idx = tasks.findIndex((t) => t.id === taskId);
  if (idx === -1) {
    throw new Error('Bounded task not found');
  }

  const task = tasks[idx];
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
    saveBoundedTasks(tasks);
    return { task, haltedReason: task.stopReason };
  }

  const nextStep = task.steps.find((s) => s.status === 'pending' || s.status === 'awaiting_approval');
  if (!nextStep) {
    task.status = 'completed';
    task.stopReason = 'All planned steps completed';
    task.updatedAt = new Date().toISOString();
    saveBoundedTasks(tasks);
    return { task, haltedReason: task.stopReason };
  }

  if (nextStep.requiresApproval && !options.authorizedByUser && options.approveStepId !== nextStep.id) {
    nextStep.status = 'awaiting_approval';
    task.status = 'awaiting_approval';
    task.stopReason = `Approval required before running step ${nextStep.index}: ${nextStep.title}`;
    task.updatedAt = new Date().toISOString();
    saveBoundedTasks(tasks);
    return { task, haltedReason: task.stopReason };
  }

  const claimKey = `${task.id}:${nextStep.id}`;
  if (activeStepClaims.has(claimKey) || nextStep.status === 'running') {
    throw new Error(`Step ${nextStep.index} is already claimed by an active worker`);
  }

  // Atomic claim
  activeStepClaims.add(claimKey);
  try {
    nextStep.status = 'running';
    nextStep.claimedBy = options.workerId || 'larua-bounded-runner';
    nextStep.claimedAt = new Date().toISOString();
    task.status = 'running';
    task.stopReason = undefined;
    task.updatedAt = new Date().toISOString();
    saveBoundedTasks(tasks);

    let stepSuccess = false;
    let stepResultSummary = '';
    let stepError: string | undefined;

    if (nextStep.toolName === 'web_search') {
      try {
        const searchRes = await autonomousSearch(String(nextStep.toolArgs?.query || task.objective), 4);
        stepSuccess = Boolean(searchRes.success);
        const searchItems = Array.isArray(searchRes.results) ? searchRes.results : [];
        stepResultSummary = `Retrieved ${searchItems.length} public web results (${searchItems.map((r) => r.title).slice(0, 2).join('; ')})`;
        nextStep.output = searchItems;
        if (!stepSuccess && searchRes.error) {
          stepError = searchRes.error;
        }
      } catch (err: any) {
        stepSuccess = false;
        stepError = err?.message || 'Web search failed';
      }
    } else {
      const dispatch = await dispatchCompanionChatTool(nextStep.toolName, nextStep.toolArgs || {}, {
        authorizedByUser: options.authorizedByUser,
        source: nextStep.claimedBy
      });
      stepSuccess = dispatch.success;
      if (dispatch.success) {
        nextStep.output = dispatch.data;
        stepResultSummary =
          typeof dispatch.data === 'string'
            ? dispatch.data.slice(0, 200)
            : JSON.stringify(dispatch.data ?? {}).slice(0, 200);
      } else {
        stepError = dispatch.error || 'Tool execution failed';
      }
    }

    const receipt = recordActionReceipt({
      actionType: nextStep.toolName === 'web_search' ? 'web_search' : 'tool_exec',
      actor: nextStep.claimedBy,
      capabilityUsed: nextStep.toolName,
      riskLevel: nextStep.toolName.includes('write') ? 'medium' : 'low',
      reversible: true,
      rawInput: nextStep.toolArgs,
      summary: stepSuccess
        ? `Task step ${nextStep.index}: ${nextStep.title} -> ${stepResultSummary}`
        : `Task step ${nextStep.index} failed: ${stepError}`,
      outcome: stepSuccess ? 'executed' : 'failed',
      reasonIfBlocked: stepError,
      provenance: `Bounded task ${task.id}`
    });

    nextStep.completedAt = new Date().toISOString();
    nextStep.receiptId = receipt.id;
    task.receiptIds.push(receipt.id);

    if (stepSuccess) {
      nextStep.status = 'completed';
      task.stepsExecuted += 1;
      const morePending = task.steps.some((s) => s.status === 'pending' || s.status === 'awaiting_approval');
      if (!morePending) {
        task.status = 'completed';
        task.stopReason = 'All planned steps completed cleanly';
      } else if (task.stepsExecuted >= task.maxSteps) {
        task.status = 'completed';
        task.stopReason = `Stopped cleanly at step budget (${task.stepsExecuted}/${task.maxSteps})`;
      } else {
        task.status = 'pending';
      }
    } else {
      nextStep.status = 'failed';
      nextStep.error = stepError;
      task.status = 'failed';
      task.stopReason = `Stopped at step ${nextStep.index} due to tool failure: ${stepError}`;
    }

    task.updatedAt = new Date().toISOString();
    saveBoundedTasks(tasks);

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
              : s.status === 'failed'
              ? 'blocked'
              : 'pending'
        })),
        scratchpadNotes: [
          `Task ${task.id} status=${task.status}, stepsExecuted=${task.stepsExecuted}/${task.maxSteps}`,
          stepSuccess
            ? `Step ${nextStep.index} [${nextStep.toolName}] ok: ${stepResultSummary.slice(0, 120)}`
            : `Step ${nextStep.index} [${nextStep.toolName}] failed: ${stepError || 'error'}`
        ]
      });
      recordEmpiricalLearningOutcome({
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

    return { task, executedStep: nextStep, receipt };
  } finally {
    activeStepClaims.delete(claimKey);
  }
}

export async function runBoundedTaskUntilBoundary(
  taskId: string,
  options: { authorizedByUser?: boolean } = {}
): Promise<{
  task: BoundedTask;
  receipts: ActionReceipt[];
}> {
  const receipts: ActionReceipt[] = [];
  let latest = loadBoundedTasks().find((t) => t.id === taskId);
  if (!latest) throw new Error('Bounded task not found');

  for (let i = 0; i < latest.maxSteps; i++) {
    const res = await executeNextBoundedTaskStep(taskId, {
      authorizedByUser: options.authorizedByUser
    });
    if (res.receipt) receipts.push(res.receipt);
    latest = res.task;
    if (
      latest.status === 'completed' ||
      latest.status === 'failed' ||
      latest.status === 'paused' ||
      latest.status === 'stopped' ||
      latest.status === 'awaiting_approval'
    ) {
      break;
    }
  }
  return { task: latest, receipts };
}

export function controlBoundedTask(
  taskId: string,
  action: 'pause' | 'resume' | 'stop'
): BoundedTask | null {
  const tasks = loadBoundedTasks();
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return null;

  if (action === 'pause' && (task.status === 'pending' || task.status === 'running')) {
    task.status = 'paused';
    task.stopReason = 'Paused by user';
  } else if (action === 'resume' && (task.status === 'paused' || task.status === 'awaiting_approval')) {
    task.status = 'pending';
    task.stopReason = undefined;
  } else if (action === 'stop') {
    task.status = 'stopped';
    task.stopReason = 'Stopped by user';
  }
  task.updatedAt = new Date().toISOString();
  saveBoundedTasks(tasks);
  return task;
}

export function deleteBoundedTask(taskId: string): boolean {
  const tasks = loadBoundedTasks();
  const filtered = tasks.filter((t) => t.id !== taskId);
  if (filtered.length === tasks.length) return false;
  saveBoundedTasks(filtered);
  return true;
}
