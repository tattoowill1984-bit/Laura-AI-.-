import type { GoogleGenAI } from '@google/genai';
import { withNightwatchFileLock } from '../../nightwatch/index.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStatePaths
} from '../core/stateStore.js';
import {
  createBoundedTask,
  loadBoundedTasks,
  runBoundedTaskUntilBoundary
} from '../../bounded_tasks.js';
import {
  arbitrateOpenContradictionsAutonomously,
  getContradictionKernelStatus
} from '../../contradiction_kernel.js';
import { listReminders } from '../../reminders_engine.js';
import {
  evaluateAndRecordTurnReflection,
  recordOperationalOutcome,
  summarizeToolOutcomePatterns
} from '../../reflection_engine.js';
import { verifyHistoricalJournalChain } from '../../open_memory_store.js';
import { recordActionReceipt } from '../../action_receipts.js';
import { runBehavioralFeedbackCycle } from './behavioralFeedbackLoop.js';

export type AutonomousObjectiveKind =
  | 'advance_pending_task'
  | 'recover_tool_failure'
  | 'arbitrate_contradictions'
  | 'triage_due_reminders'
  | 'operational_integrity_audit';

export interface AutonomousObjectiveRecord {
  id: string;
  kind: AutonomousObjectiveKind;
  objective: string;
  sourceSignal: string;
  boundedTaskId?: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  status: 'completed' | 'failed' | 'deferred';
  stepsExecuted: number;
  evidenceCount: number;
  receiptCount: number;
  verificationPassed: boolean;
  verificationSummary: string;
  error?: string;
}

export interface AutonomousObjectivesState {
  version: number;
  totalInitiated: number;
  totalCompleted: number;
  totalVerified: number;
  totalFailed: number;
  lastCycleAt: string | null;
  lastRunByKind: Partial<Record<AutonomousObjectiveKind, string>>;
  recentObjectives: AutonomousObjectiveRecord[];
}

export interface RunAutonomousObjectiveOptions {
  customBaseDir?: string;
  nowMs?: number;
  geminiClient?: GoogleGenAI | null;
  googleAccessToken?: string | null;
  forceAudit?: boolean;
  auditCooldownMs?: number;
  recoveryCooldownMs?: number;
  reminderCooldownMs?: number;
  contradictionCooldownMs?: number;
  maxObjectivesPerCycle?: number;
}

const STORE_FILE = 'autonomous_objectives.json';
const STORE_LOCK = 'autonomous_objectives.lock';
const MAX_RECENT = 50;

const DEFAULT_AUDIT_COOLDOWN_MS = 10 * 60 * 1000;
const DEFAULT_RECOVERY_COOLDOWN_MS = 2 * 60 * 1000;
const DEFAULT_REMINDER_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_CONTRADICTION_COOLDOWN_MS = 2 * 60 * 1000;

function resolvePaths(customBaseDir?: string): { baseDir: string; filePath: string; lockPath: string } {
  const { baseDir, filePath, lockPath } = resolveStatePaths(STORE_FILE, {
    customBaseDir,
    lockFilename: STORE_LOCK
  });
  return { baseDir, filePath, lockPath: lockPath! };
}

function createEmptyState(): AutonomousObjectivesState {
  return {
    version: 1,
    totalInitiated: 0,
    totalCompleted: 0,
    totalVerified: 0,
    totalFailed: 0,
    lastCycleAt: null,
    lastRunByKind: {},
    recentObjectives: []
  };
}

export function getAutonomousObjectiveStatus(customBaseDir?: string): AutonomousObjectivesState {
  const { filePath } = resolvePaths(customBaseDir);
  const parsed = readJsonSync<Partial<AutonomousObjectivesState> | null>(filePath, null);
  if (!parsed || typeof parsed !== 'object') return createEmptyState();
  return {
    version: 1,
    totalInitiated: typeof parsed.totalInitiated === 'number' ? parsed.totalInitiated : 0,
    totalCompleted: typeof parsed.totalCompleted === 'number' ? parsed.totalCompleted : 0,
    totalVerified: typeof parsed.totalVerified === 'number' ? parsed.totalVerified : 0,
    totalFailed: typeof parsed.totalFailed === 'number' ? parsed.totalFailed : 0,
    lastCycleAt: typeof parsed.lastCycleAt === 'string' ? parsed.lastCycleAt : null,
    lastRunByKind:
      parsed.lastRunByKind && typeof parsed.lastRunByKind === 'object'
        ? (parsed.lastRunByKind as Partial<Record<AutonomousObjectiveKind, string>>)
        : {},
    recentObjectives: Array.isArray(parsed.recentObjectives)
      ? (parsed.recentObjectives as AutonomousObjectiveRecord[]).slice(0, MAX_RECENT)
      : []
  };
}

function saveState(state: AutonomousObjectivesState, customBaseDir?: string): void {
  const { baseDir, filePath, lockPath } = resolvePaths(customBaseDir);
  ensureDir(baseDir);
  withNightwatchFileLock(lockPath, () => {
    atomicWriteJsonSync(
      filePath,
      {
        ...state,
        recentObjectives: state.recentObjectives.slice(0, MAX_RECENT)
      },
      { spaces: 2, ensureParent: false }
    );
  });
}

function isCooldownElapsed(
  lastIso: string | undefined,
  cooldownMs: number,
  nowMs: number
): boolean {
  if (!lastIso) return true;
  const lastMs = Date.parse(lastIso);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= cooldownMs;
}

function recordObjectiveReflection(record: AutonomousObjectiveRecord, customBaseDir?: string): void {
  try {
    evaluateAndRecordTurnReflection(
      {
        prompt: `[Autonomous Objective:${record.kind}] ${record.objective}`,
        requestedEngine: 'bounded_task_executor',
        actualEngine: 'bounded_task_executor',
        streamedSuccessfully: record.status === 'completed',
        latencyMs: record.durationMs,
        toolsUsed: record.stepsExecuted > 0 ? [`bounded_task:${record.kind}`] : [],
        receipts: [],
        blockedOrUnavailable: record.verificationPassed ? [] : [record.error || record.kind],
        customStorageDir: customBaseDir
      }
    );
  } catch {
    // Non-fatal telemetry failure must not block objective recording
  }
}

/**
 * Initiates, executes, and independently verifies real objectives without a human conversation prompt.
 * Never fabricates pass outcomes or placeholder metrics: every outcome reflects actual tool executions
 * and explicit post-step verification checks.
 */
export async function runAutonomousObjectiveCycle(
  options: RunAutonomousObjectiveOptions = {}
): Promise<{
  executed: AutonomousObjectiveRecord[];
  state: AutonomousObjectivesState;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const customBaseDir = options.customBaseDir;
  const maxPerCycle = Math.max(1, Math.min(4, options.maxObjectivesPerCycle ?? 2));
  const auditCooldownMs = options.auditCooldownMs ?? DEFAULT_AUDIT_COOLDOWN_MS;
  const recoveryCooldownMs = options.recoveryCooldownMs ?? DEFAULT_RECOVERY_COOLDOWN_MS;
  const reminderCooldownMs = options.reminderCooldownMs ?? DEFAULT_REMINDER_COOLDOWN_MS;
  const contradictionCooldownMs = options.contradictionCooldownMs ?? DEFAULT_CONTRADICTION_COOLDOWN_MS;

  const state = getAutonomousObjectiveStatus(customBaseDir);
  const executed: AutonomousObjectiveRecord[] = [];

  const finalizeRecord = (record: AutonomousObjectiveRecord) => {
    executed.push(record);
    state.totalInitiated += 1;
    if (record.status === 'completed') state.totalCompleted += 1;
    if (record.verificationPassed) state.totalVerified += 1;
    if (record.status === 'failed' || !record.verificationPassed) state.totalFailed += 1;
    state.lastRunByKind[record.kind] = record.completedAt;
    state.recentObjectives.unshift(record);
    state.recentObjectives = state.recentObjectives.slice(0, MAX_RECENT);

    recordOperationalOutcome(
      {
        domain: 'autonomous_objectives',
        category: record.kind,
        success: record.status === 'completed',
        verificationPassed: record.verificationPassed,
        summary: record.verificationSummary,
        toolName: `objective:${record.kind}`,
        ...(record.error ? { failureReason: record.error } : {}),
        provenance: record.boundedTaskId ? `bounded_task:${record.boundedTaskId}` : `objective:${record.id}`,
        recoveryStatus: record.verificationPassed ? 'resolved' : 'awaiting_repair'
      },
      customBaseDir
    );
    recordObjectiveReflection(record, customBaseDir);
  };

  // --- Priority 1: Advance any real pending/ready/paused bounded tasks already queued ---
  if (executed.length < maxPerCycle) {
    const tasks = loadBoundedTasks(customBaseDir);
    const pendingTask = tasks.find(
      (t) => t.status === 'pending' || t.status === 'ready' || t.status === 'paused'
    );
    if (pendingTask) {
      const startMs = Date.now();
      const startedAt = new Date(startMs).toISOString();
      try {
        const res = await runBoundedTaskUntilBoundary(pendingTask.id, {
          authorizedByUser: true,
          autoConfirmSafeOutbound: true,
          googleAccessToken: options.googleAccessToken || undefined,
          geminiClient: options.geminiClient ?? null,
          customBaseDir
        });
        const endMs = Date.now();
        const failedSteps = res.task.steps.filter((s) => s.status === 'failed');
        const verified =
          res.task.status === 'completed' &&
          res.task.stepsExecuted > 0 &&
          (res.task.evidence?.length || 0) >= 1 &&
          failedSteps.length === 0;
        finalizeRecord({
          id: `obj_${nowMs.toString(36)}_task`,
          kind: 'advance_pending_task',
          objective: res.task.objective,
          sourceSignal: `pending bounded_task:${pendingTask.id} (status=${pendingTask.status})`,
          boundedTaskId: res.task.id,
          startedAt,
          completedAt: new Date(endMs).toISOString(),
          durationMs: endMs - startMs,
          status: res.task.status === 'completed' ? 'completed' : 'failed',
          stepsExecuted: res.task.stepsExecuted,
          evidenceCount: res.task.evidence?.length || 0,
          receiptCount: res.receipts.length,
          verificationPassed: verified,
          verificationSummary: verified
            ? `Advanced "${res.task.objective}" to completed (${res.task.stepsExecuted} step(s), ${res.task.evidence?.length || 0} evidence item(s)).`
            : `Task "${res.task.objective}" ended with status=${res.task.status}, failedSteps=${failedSteps.length}.`,
          error: failedSteps[0]?.error || (verified ? undefined : res.task.stopReason || undefined)
        });
      } catch (err: any) {
        const endMs = Date.now();
        finalizeRecord({
          id: `obj_${nowMs.toString(36)}_task_err`,
          kind: 'advance_pending_task',
          objective: pendingTask.objective,
          sourceSignal: `pending bounded_task:${pendingTask.id}`,
          boundedTaskId: pendingTask.id,
          startedAt,
          completedAt: new Date(endMs).toISOString(),
          durationMs: endMs - startMs,
          status: 'failed',
          stepsExecuted: 0,
          evidenceCount: 0,
          receiptCount: 0,
          verificationPassed: false,
          verificationSummary: `Failed advancing bounded task "${pendingTask.objective}".`,
          error: err?.message || 'Task execution failed'
        });
      }
    }
  }

  // --- Priority 2: Recover from repeated real operational failures / unverified outcomes ---
  if (
    executed.length < maxPerCycle &&
    isCooldownElapsed(state.lastRunByKind.recover_tool_failure, recoveryCooldownMs, nowMs)
  ) {
    const patterns = summarizeToolOutcomePatterns({
      customStorageDir: customBaseDir,
      windowSize: 40,
      maxPatterns: 10
    });
    const problem = patterns.find(
      (p) =>
        p.needsAdjustment &&
        !p.toolName.startsWith('objective:') &&
        (p.failureCount > 0 || p.unverifiedCount > 0)
    );
    if (problem) {
      const startMs = Date.now();
      const startedAt = new Date(startMs).toISOString();
      const objectiveText = `Diagnose and adapt strategy for recurring issue in ${problem.toolName}`;
      try {
        const feedback = runBehavioralFeedbackCycle({
          minFailures: 1,
          minPostSamples: 2,
          autoActivateSafeRules: true,
          proposeInstructionRefinements: false,
          customBaseDir
        });
        const task = createBoundedTask({
          objective: objectiveText,
          maxSteps: 3,
          authorizedByOwner: true,
          skipQueueWake: true,
          customBaseDir,
          steps: [
            { title: 'Collect runtime diagnostics', toolName: 'larua_get_diagnostics', toolArgs: {} },
            {
              title: 'Search memory for related failure context',
              toolName: 'larua_search_memory',
              toolArgs: { query: problem.toolName }
            },
            { title: 'Synthesize recovery findings', toolName: 'larua_synthesize_task', toolArgs: {} }
          ]
        });
        const run = await runBoundedTaskUntilBoundary(task.id, {
          authorizedByUser: true,
          autoConfirmSafeOutbound: true,
          geminiClient: options.geminiClient ?? null,
          customBaseDir
        });
        const endMs = Date.now();
        const verified =
          run.task.status === 'completed' &&
          run.task.stepsExecuted >= 2 &&
          (run.task.evidence?.length || 0) >= 2;
        finalizeRecord({
          id: `obj_${nowMs.toString(36)}_recover`,
          kind: 'recover_tool_failure',
          objective: objectiveText,
          sourceSignal: `${problem.toolName}: ${problem.failureCount} fail / ${problem.unverifiedCount} unverified`,
          boundedTaskId: run.task.id,
          startedAt,
          completedAt: new Date(endMs).toISOString(),
          durationMs: endMs - startMs,
          status: run.task.status === 'completed' ? 'completed' : 'failed',
          stepsExecuted: run.task.stepsExecuted,
          evidenceCount: run.task.evidence?.length || 0,
          receiptCount: run.receipts.length,
          verificationPassed: verified,
          verificationSummary: `Diagnosed ${problem.toolName}; feedback loop evaluated ${feedback.clustersFound} cluster(s), created ${feedback.rulesCreated.length} rule(s), task verified=${verified}.`
        });
      } catch (err: any) {
        const endMs = Date.now();
        finalizeRecord({
          id: `obj_${nowMs.toString(36)}_recover_err`,
          kind: 'recover_tool_failure',
          objective: objectiveText,
          sourceSignal: problem.toolName,
          startedAt,
          completedAt: new Date(endMs).toISOString(),
          durationMs: endMs - startMs,
          status: 'failed',
          stepsExecuted: 0,
          evidenceCount: 0,
          receiptCount: 0,
          verificationPassed: false,
          verificationSummary: `Recovery objective failed for ${problem.toolName}.`,
          error: err?.message || 'Recovery failed'
        });
      }
    }
  }

  // --- Priority 3: Arbitrate open non-seed contradictions ---
  if (
    executed.length < maxPerCycle &&
    isCooldownElapsed(state.lastRunByKind.arbitrate_contradictions, contradictionCooldownMs, nowMs)
  ) {
    const ckBefore = getContradictionKernelStatus(customBaseDir);
    const nonSeedOpen = (ckBefore.recentContradictions || []).filter(
      (c) => (c.status === 'branched' || c.status === 'deferred') && !c.id.startsWith('ck_seed_')
    );
    if (nonSeedOpen.length > 0) {
      const startMs = Date.now();
      const startedAt = new Date(startMs).toISOString();
      const objectiveText = `Arbitrate ${nonSeedOpen.length} open non-seed contradiction(s)`;
      const arb = arbitrateOpenContradictionsAutonomously({ customBaseDir, maxToResolve: 10 });
      const ckAfter = getContradictionKernelStatus(customBaseDir);
      const remaining = (ckAfter.recentContradictions || []).filter(
        (c) => (c.status === 'branched' || c.status === 'deferred') && !c.id.startsWith('ck_seed_')
      ).length;
      const endMs = Date.now();
      const verified = arb.evaluatedCount > 0 && remaining <= nonSeedOpen.length;
      finalizeRecord({
        id: `obj_${nowMs.toString(36)}_contradiction`,
        kind: 'arbitrate_contradictions',
        objective: objectiveText,
        sourceSignal: `${nonSeedOpen.length} open contradiction(s) detected`,
        startedAt,
        completedAt: new Date(endMs).toISOString(),
        durationMs: endMs - startMs,
        status: 'completed',
        stepsExecuted: Math.max(1, arb.evaluatedCount),
        evidenceCount: arb.receiptIds.length,
        receiptCount: arb.receiptIds.length,
        verificationPassed: verified,
        verificationSummary: `Evaluated ${arb.evaluatedCount}, resolved ${arb.resolvedCount}; non-seed open count ${nonSeedOpen.length} -> ${remaining}.`
      });
    }
  }

  // --- Priority 4: Triage due / triggered reminders via real bounded task ---
  if (
    executed.length < maxPerCycle &&
    isCooldownElapsed(state.lastRunByKind.triage_due_reminders, reminderCooldownMs, nowMs)
  ) {
    const dueReminders = listReminders(customBaseDir).filter((r) => r.status === 'triggered');
    if (dueReminders.length > 0) {
      const startMs = Date.now();
      const startedAt = new Date(startMs).toISOString();
      const objectiveText = `Review and summarize ${dueReminders.length} triggered reminder(s)`;
      try {
        const task = createBoundedTask({
          objective: objectiveText,
          maxSteps: 2,
          authorizedByOwner: true,
          skipQueueWake: true,
          customBaseDir,
          steps: [
            { title: 'List live reminders', toolName: 'larua_list_reminders', toolArgs: {} },
            { title: 'Synthesize reminder action summary', toolName: 'larua_synthesize_task', toolArgs: {} }
          ]
        });
        const run = await runBoundedTaskUntilBoundary(task.id, {
          authorizedByUser: true,
          autoConfirmSafeOutbound: true,
          geminiClient: options.geminiClient ?? null,
          customBaseDir
        });
        const endMs = Date.now();
        const verified =
          run.task.status === 'completed' &&
          run.task.stepsExecuted >= 2 &&
          (run.task.evidence?.length || 0) >= 2;
        finalizeRecord({
          id: `obj_${nowMs.toString(36)}_reminders`,
          kind: 'triage_due_reminders',
          objective: objectiveText,
          sourceSignal: `${dueReminders.length} triggered reminder(s)`,
          boundedTaskId: run.task.id,
          startedAt,
          completedAt: new Date(endMs).toISOString(),
          durationMs: endMs - startMs,
          status: run.task.status === 'completed' ? 'completed' : 'failed',
          stepsExecuted: run.task.stepsExecuted,
          evidenceCount: run.task.evidence?.length || 0,
          receiptCount: run.receipts.length,
          verificationPassed: verified,
          verificationSummary: verified
            ? `Reviewed ${dueReminders.length} triggered reminder(s) with ${run.task.evidence?.length || 0} verified evidence item(s).`
            : `Reminder review ended with status=${run.task.status}.`
        });
      } catch (err: any) {
        const endMs = Date.now();
        finalizeRecord({
          id: `obj_${nowMs.toString(36)}_reminders_err`,
          kind: 'triage_due_reminders',
          objective: objectiveText,
          sourceSignal: `${dueReminders.length} triggered reminder(s)`,
          startedAt,
          completedAt: new Date(endMs).toISOString(),
          durationMs: endMs - startMs,
          status: 'failed',
          stepsExecuted: 0,
          evidenceCount: 0,
          receiptCount: 0,
          verificationPassed: false,
          verificationSummary: `Reminder triage failed.`,
          error: err?.message || 'Reminder triage error'
        });
      }
    }
  }

  // --- Priority 5: Self-initiated operational integrity & memory verification objective ---
  if (
    executed.length < maxPerCycle &&
    (options.forceAudit ||
      isCooldownElapsed(state.lastRunByKind.operational_integrity_audit, auditCooldownMs, nowMs))
  ) {
    const startMs = Date.now();
    const startedAt = new Date(startMs).toISOString();
    const objectiveText = `Independent runtime health, diagnostics, and memory hash-chain verification (${new Date(nowMs).toISOString().slice(0, 16)}Z)`;
    try {
      const task = createBoundedTask({
        objective: objectiveText,
        maxSteps: 4,
        authorizedByOwner: true,
        skipQueueWake: true,
        customBaseDir,
        steps: [
          { title: 'Check live runtime health', toolName: 'larua_get_health', toolArgs: {} },
          { title: 'Collect runtime & database diagnostics', toolName: 'larua_get_diagnostics', toolArgs: {} },
          {
            title: 'Inspect active memory context',
            toolName: 'larua_search_memory',
            toolArgs: { query: 'standing rules recent objective operational status' }
          },
          { title: 'Synthesize verified findings', toolName: 'larua_synthesize_task', toolArgs: {} }
        ]
      });
      const run = await runBoundedTaskUntilBoundary(task.id, {
        authorizedByUser: true,
        autoConfirmSafeOutbound: true,
        geminiClient: options.geminiClient ?? null,
        customBaseDir
      });
      const chainCheck = verifyHistoricalJournalChain(customBaseDir);
      const endMs = Date.now();
      const failedSteps = run.task.steps.filter((s) => s.status === 'failed');
      const verified =
        run.task.status === 'completed' &&
        run.task.stepsExecuted === 4 &&
        (run.task.evidence?.length || 0) >= 4 &&
        failedSteps.length === 0 &&
        chainCheck.valid === true;

      recordActionReceipt({
        actionType: 'tool_exec',
        actor: 'larua-autonomous-objective-runner',
        capabilityUsed: 'autonomousObjectiveRunner.operational_integrity_audit',
        riskLevel: 'low',
        reversible: true,
        rawInput: { boundedTaskId: run.task.id, chainEntries: chainCheck.entriesCount },
        summary: `Verified runtime audit: task=${run.task.status} (${run.task.stepsExecuted}/4 steps), memoryChain=${chainCheck.valid ? 'valid' : 'invalid'} (${chainCheck.entriesCount} entries)`,
        outcome: verified ? 'executed' : 'failed',
        reasonIfBlocked: verified
          ? undefined
          : failedSteps[0]?.error || (chainCheck.valid ? undefined : chainCheck.error || 'Memory hash chain invalid'),
        changedTarget: '.sovereign_state/autonomous_objectives.json',
        provenance: `bounded_task:${run.task.id}`
      });

      finalizeRecord({
        id: `obj_${nowMs.toString(36)}_audit`,
        kind: 'operational_integrity_audit',
        objective: objectiveText,
        sourceSignal: options.forceAudit ? 'explicit_trigger' : 'autonomous_cooldown_elapsed',
        boundedTaskId: run.task.id,
        startedAt,
        completedAt: new Date(endMs).toISOString(),
        durationMs: endMs - startMs,
        status: run.task.status === 'completed' ? 'completed' : 'failed',
        stepsExecuted: run.task.stepsExecuted,
        evidenceCount: run.task.evidence?.length || 0,
        receiptCount: run.receipts.length + 1,
        verificationPassed: verified,
        verificationSummary: `Executed ${run.task.stepsExecuted}/4 real tool steps (${run.task.evidence?.length || 0} evidence item(s)); memory hash chain ${chainCheck.valid ? 'valid' : 'INVALID'} (${chainCheck.entriesCount} entries); duration ${endMs - startMs}ms.`,
        error: !verified
          ? failedSteps[0]?.error || (!chainCheck.valid ? chainCheck.error || 'Memory chain check failed' : undefined)
          : undefined
      });
    } catch (err: any) {
      const endMs = Date.now();
      finalizeRecord({
        id: `obj_${nowMs.toString(36)}_audit_err`,
        kind: 'operational_integrity_audit',
        objective: objectiveText,
        sourceSignal: 'autonomous_cooldown_elapsed',
        startedAt,
        completedAt: new Date(endMs).toISOString(),
        durationMs: endMs - startMs,
        status: 'failed',
        stepsExecuted: 0,
        evidenceCount: 0,
        receiptCount: 0,
        verificationPassed: false,
        verificationSummary: `Operational integrity audit failed to execute.`,
        error: err?.message || 'Audit error'
      });
    }
  }

  state.lastCycleAt = new Date(nowMs).toISOString();
  saveState(state, customBaseDir);
  return { executed, state };
}
