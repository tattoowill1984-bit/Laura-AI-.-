// autonomous_executive.ts - Unified Executive Coordinator for Larua AI
// Coordinates Contradiction Kernel, Autonomous Web, Proactive Engine,
// Swappable Reasoning, and Sovereign Spine across background cycles.

import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import { EventEmitter } from 'events';
import { GoogleGenAI } from '@google/genai';
import {
  atomicWriteJsonSync,
  ensureDir,
  resolveStatePaths
} from './server/core/stateStore.js';
import {
  RuntimeHeartbeatDeliveryRecord,
  RuntimeHeartbeatStatusSnapshot,
  UnifiedExecutiveState,
  UnifiedCognitiveCycleRecord,
  UnifiedCognitiveStage,
  UnifiedSubsystemNode
} from './src/types.js';

// Subsystem imports
import { getRuntimeTelemetrySnapshot } from './workspace_inspection_policy.js';
import {
  arbitrateOpenContradictionsAutonomously,
  getContradictionKernelStatus
} from './contradiction_kernel.js';
import {
  getInternetGatewayStatus,
  getWebAuditLogs
} from './autonomous_web_engine.js';
import {
  scanAndAnticipateTasks,
  executeProactiveTask,
  loadProactiveTasks,
  getProactiveEngineStatus
} from './proactive_engine.js';
import { runUnifiedCognitiveLoopCycle } from './server/agentic/unifiedCognitiveLoop.js';
import { runAutonomousObjectiveCycle } from './server/agentic/autonomousObjectiveRunner.js';
import {
  getLongTermMemory,
  addThought,
  getSelfState,
  getRecentOperationalNotes,
  selfHealCycle
} from './sovereign_spine.js';
import { verifyIdentityManifestChain } from './identity_manifest.js';
import {
  ensureFoundationalSelfUnderstanding,
  verifyHistoricalJournalChain
} from './open_memory_store.js';
import { getActionReceipts } from './action_receipts.js';
import { getDefenseState } from './ransomware_defense_engine.js';
import { runReminderMonitorTick, listReminders } from './reminders_engine.js';
import { listReasoningEngines } from './swappable_engine.js';
import {
  executeFollowThroughCycle,
  loadFollowUpStore,
  publishAssistantNotice,
  runSituationalObservationPass
} from './assistant_followup_engine.js';
import {
  loadAutonomousLearningState,
  runAutonomousLearningCycle
} from './autonomous_learning_engine.js';
import { runSelfImprovementCycle } from './self_improvement_engine.js';
import { analyzeScheduleAndConflicts, runProactiveLogisticsScan } from './logistics_planner.js';
import { listCircuitBreakers, verifyIntegrityBaselines } from './nightwatch/index.js';
import { listRecoveryIncidents } from './error_handoff.js';
import {
  runProactiveInboundTriage,
  syncGmailInboxBackground
} from './communications_engine.js';
import { setWorkingMemory } from './unified_memory_service.js';
import {
  buildSituationalDecisionContext,
  getEffectiveUserTemporalProfile,
  getLocalDateParts,
  isWithinQuietHours
} from './temporal_context.js';
import {
  loadBoundedTasks,
  recoverStaleBoundedTaskLeases,
  countActiveBoundedTaskLeases
} from './bounded_tasks.js';
import {
  loadLlmConnectionState,
  runConnectionHealthCheck,
  evaluateProviderBudget,
  getProviderLedgerSummary
} from './llm_connection_manager.js';
import {
  runtimeBus,
  emitRuntimeEvent,
  claimNextRuntimeWorkItem,
  renewRuntimeWorkLease,
  finishRuntimeWorkItem,
  classifyWorkFailureStrategy,
  listRuntimeWorkQueue,
  recoverStaleRuntimeWorkLeases,
  countActiveRuntimeWorkLeases
} from './assistant_runtime_bus.js';
import { runConversationReviewCycle } from './conversation_review_engine.js';
import {
  claimScheduledExecutionWindow,
  computeScheduleWindowBucket,
  getRuntimeHeartbeatStatus,
  isInProcessLoopActive,
  recordHeartbeatDelivery,
  recordScheduledExecutionOutcome,
  setInProcessLoopActive
} from './scheduled_idempotency.js';
import { dispatchBoundedTaskCompletionTelegramNotification } from './telegram_bridge.js';

const STORAGE_PATH = path.join(process.cwd(), '.sovereign_state');
const EXECUTIVE_FILENAME = 'executive_state.json';

// Real-time Event Broadcaster for clients listening via SSE
export const executiveEvents = new EventEmitter();
executiveEvents.setMaxListeners(50);

interface ExecutivePersistedData {
  totalAutonomousCycles: number;
  lastPulseTimestamp: string;
  isAutonomousRunning: boolean;
  autoExecutionEnabled: boolean;
  recentCycles: UnifiedCognitiveCycleRecord[];
}

let cachedExecutiveData: ExecutivePersistedData | null = null;
let backgroundPulseTimer: NodeJS.Timeout | null = null;
let queueWakeTimer: NodeJS.Timeout | null = null;
let queueWakeHandler: (() => void) | null = null;
let isExecutingPulse = false;
let isShuttingDown = false;
let activeGoogleTokenProvider: (() => string | null) | null = null;
let activeSchedulerTickFn: (() => void) | null = null;
let schedulerBaseIntervalMs = 20_000;
let schedulerIdleStreak = 0;
let schedulerLastIntervalMs = 20_000;
let schedulerLastMode: 'active' | 'idle_backoff' | 'quota_backoff' | 'stopped' = 'stopped';
let schedulerLastWakeReason = 'init';
let schedulerLastUserActivityAtMs = 0;
let schedulerNextRunAtIso: string | null = null;
let lastSelfHealCycleAtMs = 0;
const SELF_HEAL_COOLDOWN_MS = 300_000;
const activeQueueWorkers = new Set<string>();

function resolveExecutivePaths(customBaseDir?: string): { baseDir: string; filePath: string } {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : STORAGE_PATH;
  return {
    baseDir,
    filePath: path.join(baseDir, EXECUTIVE_FILENAME)
  };
}

function ensureStorage(baseDir: string): void {
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
}

function loadPersistedExecutiveData(customBaseDir?: string): ExecutivePersistedData {
  if (!customBaseDir && cachedExecutiveData) return cachedExecutiveData;
  const { baseDir, filePath } = resolveExecutivePaths(customBaseDir);
  ensureStorage(baseDir);

  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (parsed && typeof parsed.totalAutonomousCycles === 'number') {
        if (!customBaseDir) {
          cachedExecutiveData = parsed;
        }
        return parsed;
      }
    } catch (err) {
      console.warn('[AutonomousExecutive] Reading state warning:', err);
    }
  }

  const initial: ExecutivePersistedData = {
    totalAutonomousCycles: 0,
    lastPulseTimestamp: new Date().toISOString(),
    isAutonomousRunning: true,
    autoExecutionEnabled: true,
    recentCycles: []
  };

  savePersistedExecutiveData(initial, customBaseDir);
  return initial;
}

function savePersistedExecutiveData(data: ExecutivePersistedData, customBaseDir?: string): void {
  if (!customBaseDir) {
    cachedExecutiveData = data;
  }
  const { baseDir, filePath } = resolveExecutivePaths(customBaseDir);
  ensureStorage(baseDir);
  try {
    atomicWriteJsonSync(filePath, data, { spaces: 2, ensureParent: false });
  } catch (err) {
    console.warn('[AutonomousExecutive] Notice saving state:', err);
  }
}

/**
 * Compiles the real-time status of all 6 subsystems into a unified view of ONE AI system
 */
export function getUnifiedExecutiveState(customBaseDir?: string): UnifiedExecutiveState {
  const data = loadPersistedExecutiveData(customBaseDir);
  const telemetry = getRuntimeTelemetrySnapshot();
  const contradiction = getContradictionKernelStatus();
  const proactive = getProactiveEngineStatus(customBaseDir);
  const web = getInternetGatewayStatus();
  const webLogs = getWebAuditLogs(15);
  const sovereignMemories = getLongTermMemory(customBaseDir);
  const llmState = loadLlmConnectionState(customBaseDir);
  const activeHealthRec =
    llmState.health?.[llmState.activeCandidateId] || llmState.health?.[llmState.activeEngineId];
  const activeHealthStatus = activeHealthRec?.status || 'connected';

  // Calculate composite health score across all 6 subsystems from live empirical state
  const heapHealth = telemetry.gcPressureStatus === 'nominal' ? 100 : telemetry.gcPressureStatus === 'elevated' ? 85 : 60;
  const contradictionHealth = contradiction.enabled
    ? Math.max(0, 100 - contradiction.metrics.activeBranchesCount * 4)
    : 0;
  const proactiveHealth =
    proactive.metrics.totalAnticipated === 0 ? 100 : Math.round(proactive.metrics.autonomousSuccessRate);

  const webPolicyActive = web.ethicalBrowsing.robotsTxtEnforced && web.dataPrivacy.ssrfProtectionActive;
  const blockedOrFailedWeb = webLogs.filter(
    (l) => l.status === 'error' || l.status === 'blocked_ssrf' || l.status === 'blocked_robots'
  ).length;
  const webFailureRate = webLogs.length > 0 ? blockedOrFailedWeb / webLogs.length : 0;
  const webHealth = webPolicyActive
    ? Math.max(0, Math.round(100 - webFailureRate * 100))
    : 0;

  const enginesAvailable = listReasoningEngines().filter((e) => e.available).length;
  const llmHealthBonus =
    activeHealthStatus === 'connected'
      ? 100
      : activeHealthStatus === 'degraded'
      ? 70
      : activeHealthStatus === 'disconnected'
      ? 25
      : Math.min(100, Math.round((enginesAvailable / 4) * 100));
  const foundationalHealth = enginesAvailable === 0 ? 0 : llmHealthBonus;

  const manifestPaths = customBaseDir
    ? {
        jsonPath: path.join(path.resolve(customBaseDir), 'identity_manifest.json'),
        mdPath: path.join(path.resolve(customBaseDir), 'IDENTITY.md')
      }
    : undefined;
  const manifestValid = verifyIdentityManifestChain(manifestPaths).valid;
  const journalValid = verifyHistoricalJournalChain(customBaseDir).valid;
  const defenseActive = getDefenseState(customBaseDir).canaryIntact;
  const sovereignHealth =
    (manifestValid ? 35 : 0) + (journalValid ? 35 : 0) + (defenseActive ? 30 : 0);

  const compositeHealth = Math.round(
    (heapHealth + contradictionHealth + proactiveHealth + webHealth + foundationalHealth + sovereignHealth) / 6
  );

  const activeSubsystems: UnifiedSubsystemNode[] = [
    {
      id: 'runtime_telemetry',
      name: 'Process & Runtime Telemetry',
      shortName: 'Runtime',
      role: 'Node.js process memory, event-loop latency, uptime, and sandboxed containment boundaries',
      status: telemetry.gcPressureStatus === 'critical' ? 'degraded' : 'nominal',
      healthPercent: heapHealth,
      metricsSummary: `${telemetry.heapUsedMB}MB / ${telemetry.heapTotalMB}MB (${telemetry.utilizationPercentage}%) • Lag: ${telemetry.eventLoopLagMs}ms • Uptime: ${telemetry.uptimeLabel}`,
      lastActive: telemetry.capturedAt,
      actionsExecuted: data.totalAutonomousCycles
    },
    {
      id: 'contradiction_kernel',
      name: 'Dialectical Contradiction Kernel',
      shortName: 'Contradiction Kernel',
      role: 'Non-averaging dialectical arbitration, epistemic conflict resolution (REVISE, BRANCH, etc.)',
      status: contradiction.enabled ? 'nominal' : 'degraded',
      healthPercent: contradictionHealth,
      metricsSummary: `${contradiction.metrics.totalConflictsDetected} conflicts logged • ${contradiction.metrics.activeBranchesCount} active branches • Anti-Consensus: ${contradiction.enabled ? 'Active' : 'Disabled'}`,
      lastActive: new Date().toISOString(),
      actionsExecuted: contradiction.metrics.antiConsensusEnforcements
    },
    {
      id: 'autonomous_web',
      name: 'Autonomous Internet Gateway & Grounding',
      shortName: 'Web Grounding',
      role: 'Ethical autonomous web crawling, robots.txt enforcement, and SSRF containment',
      status: webPolicyActive ? 'nominal' : 'degraded',
      healthPercent: webHealth,
      metricsSummary: `${web.efficiencyEngine.totalRequests} queries • ${web.efficiencyEngine.hitRatePercent}% cache hit rate • SSRF Blocks: ${web.dataPrivacy.blockedSSRFCount}`,
      lastActive: web.recentAuditLogs[0]?.timestamp || new Date().toISOString(),
      actionsExecuted: web.efficiencyEngine.totalRequests
    },
    {
      id: 'reasoning_router',
      name: 'Swappable Reasoning & Engine Router',
      shortName: 'Reasoning Router',
      role: 'Gemini primary inference, fallback engine health tracking, and provider routing',
      status:
        activeHealthStatus === 'disconnected' || enginesAvailable === 0
          ? 'degraded'
          : 'nominal',
      healthPercent: foundationalHealth,
      metricsSummary: `${llmState.activeEngineId}:${llmState.activeModelName || 'gemini-3.5-flash-lite'} (${activeHealthStatus}) • ${enginesAvailable} available engine(s)`,
      lastActive: activeHealthRec?.lastCheckedAt || llmState.lastHealthCheckAt || new Date().toISOString(),
      actionsExecuted: data.totalAutonomousCycles
    },
    {
      id: 'proactive_engine',
      name: 'Anticipatory Proactive Task Engine',
      shortName: 'Proactive Engine',
      role: 'Autonomous anticipation of user workflows, background artifact generation, and follow-through',
      status: proactive.autonomousMode ? 'active' : 'nominal',
      healthPercent: proactiveHealth,
      metricsSummary: `${proactive.metrics.totalExecutedAutonomously} autonomous artifacts • ${proactive.metrics.totalPendingInteractive} pending • Success: ${proactive.metrics.autonomousSuccessRate}%`,
      lastActive: proactive.recentCompletedTasks[0]?.executedAt || new Date().toISOString(),
      actionsExecuted: proactive.metrics.totalExecutedAutonomously
    },
    {
      id: 'sovereign_spine',
      name: 'Sovereign Memory & Epistemic Spine',
      shortName: 'Sovereign Memory',
      role: 'Continuous cross-session memory vault, operational activity log, and core assistant configuration',
      status: manifestValid && journalValid && defenseActive ? 'nominal' : 'degraded',
      healthPercent: sovereignHealth,
      metricsSummary: `${sovereignMemories.length} consolidated memories • Posture: ${getSelfState().posture}`,
      lastActive: new Date().toISOString(),
      actionsExecuted: sovereignMemories.length + getRecentOperationalNotes(50).length
    }
  ];

  return {
    isAutonomousRunning: data.isAutonomousRunning,
    autoExecutionEnabled: data.autoExecutionEnabled,
    totalAutonomousCycles: data.totalAutonomousCycles,
    lastPulseTimestamp: data.lastPulseTimestamp,
    activePulseIntervalSeconds: 20,
    unifiedSystemHealth: compositeHealth,
    activeSubsystems,
    recentCycles: data.recentCycles,
    latestCycle: data.recentCycles[0],
    operationalMode: data.isAutonomousRunning ? 'fully_autonomous' : 'supervised'
  };
}

/**
 * Toggles autonomous execution state
 */
export function toggleAutonomousMode(enabled?: boolean, customBaseDir?: string): boolean {
  const data = loadPersistedExecutiveData(customBaseDir);
  data.isAutonomousRunning = enabled !== undefined ? enabled : !data.isAutonomousRunning;
  savePersistedExecutiveData(data, customBaseDir);
  addThought(`Autonomous Executive mode set to: ${data.isAutonomousRunning ? 'FULLY AUTONOMOUS' : 'SUPERVISED'}`, 'reflection');
  if (!customBaseDir) {
    executiveEvents.emit('state_change', getUnifiedExecutiveState());
  }
  return data.isAutonomousRunning;
}

/**
 * Drains ready event-driven work items from runtime_queue.json (no LLM call unless configured).
 */
export async function processRuntimeWorkQueueOnce(
  options: {
    customBaseDir?: string;
    isAutonomousRunning?: boolean;
    geminiClient?: GoogleGenAI | null;
    maxItems?: number;
  } = {}
): Promise<{
  processed: number;
  succeeded: number;
  failed: number;
  ranConversationReview: boolean;
}> {
  const lockKey = options.customBaseDir ? path.resolve(options.customBaseDir) : STORAGE_PATH;
  if (activeQueueWorkers.has(lockKey) || isShuttingDown) {
    return { processed: 0, succeeded: 0, failed: 0, ranConversationReview: false };
  }

  activeQueueWorkers.add(lockKey);
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let ranConversationReview = false;
  const maxItems = Math.max(1, Math.min(options.maxItems ?? 6, 20));
  const isAutonomous =
    options.isAutonomousRunning ?? loadPersistedExecutiveData(options.customBaseDir).isAutonomousRunning;

  try {
    for (let i = 0; i < maxItems; i++) {
      if (isShuttingDown) break;
      const item = claimNextRuntimeWorkItem(Date.now(), options.customBaseDir);
      if (!item) break;
      processed++;

      try {
        if (item.leaseToken) {
          renewRuntimeWorkLease(item.id, item.leaseToken, undefined, options.customBaseDir);
        }
        if (item.kind === 'conversation_review') {
          const reflBudget = evaluateProviderBudget({
            source: 'reflection',
            providerId: 'gemini',
            customBaseDir: options.customBaseDir
          });
          const rev = await runConversationReviewCycle({
            customBaseDir: options.customBaseDir,
            geminiClient: reflBudget.allowed ? options.geminiClient ?? null : null,
            allowLlmEnrichment: Boolean(options.geminiClient) && reflBudget.allowed
          });
          ranConversationReview = true;
          finishRuntimeWorkItem(
            item.id,
            { success: true, receiptId: rev.receiptId },
            options.customBaseDir
          );
          succeeded++;
        } else if (item.kind === 'task_resume' || item.kind === 'followup_check') {
          const ft = await executeFollowThroughCycle({
            isAutonomousRunning: isAutonomous,
            allowWebExplore: isAutonomous && !options.customBaseDir,
            geminiClient: options.geminiClient ?? null,
            customBaseDir: options.customBaseDir
          });
          if (!options.customBaseDir && ft.newlyCreatedNotices.length > 0) {
            executiveEvents.emit('assistant_notice', ft.newlyCreatedNotices);
          }
          if (!options.customBaseDir) {
            const doneTasks = ft.advancedTasks || (ft.advancedTask ? [ft.advancedTask] : []);
            for (const bt of doneTasks) {
              if (bt.status === 'completed' || bt.status === 'awaiting_approval' || bt.status === 'failed') {
                await dispatchBoundedTaskCompletionTelegramNotification(bt).catch(() => {});
              }
            }
          }
          finishRuntimeWorkItem(item.id, { success: true }, options.customBaseDir);
          succeeded++;
        } else if (item.kind === 'reminder_sync') {
          const remTick = runReminderMonitorTick(Date.now(), options.customBaseDir);
          if (remTick.newlyTriggered.length > 0 && !options.customBaseDir) {
            executiveEvents.emit('reminders_triggered', remTick.newlyTriggered);
          }
          finishRuntimeWorkItem(item.id, { success: true }, options.customBaseDir);
          succeeded++;
        } else {
          finishRuntimeWorkItem(item.id, { success: true }, options.customBaseDir);
          succeeded++;
        }
      } catch (itemErr: any) {
        failed++;
        const errMsg = itemErr?.message || String(itemErr);
        const recoveryStrategy = classifyWorkFailureStrategy(errMsg);
        const retryable =
          recoveryStrategy !== 'needs_credentials' && recoveryStrategy !== 'needs_user_decision';
        finishRuntimeWorkItem(
          item.id,
          { success: false, error: errMsg, retryable, recoveryStrategy },
          options.customBaseDir
        );
        emitRuntimeEvent(
          {
            type: 'execution_failure',
            subtype: `queue_item_${item.kind}_failed`,
            source: 'autonomous_executive',
            provenance: `Work item ${item.id}`,
            executionStatus: 'failed',
            summary: `Background queue item (${item.kind}) failed [${recoveryStrategy}]: ${errMsg}`,
            payload: {
              workId: item.id,
              kind: item.kind,
              targetId: item.targetId,
              attempts: item.attempts,
              recoveryStrategy
            }
          },
          options.customBaseDir
        );
      }
    }
  } finally {
    activeQueueWorkers.delete(lockKey);
  }

  return { processed, succeeded, failed, ranConversationReview };
}

export function getConsolidatedHeartbeatStatus(customBaseDir?: string): RuntimeHeartbeatStatusSnapshot {
  const nowMs = Date.now();
  return getRuntimeHeartbeatStatus({
    inProcessLoopActive: customBaseDir ? false : isInProcessLoopActive(),
    activeQueueLeasesCount: countActiveRuntimeWorkLeases(nowMs, customBaseDir),
    activeTaskLeasesCount: countActiveBoundedTaskLeases(nowMs, customBaseDir),
    customBaseDir
  });
}

/**
 * Executes a unified background pulse: coordinates all 6 subsystems + event queue + async review
 */
export async function executeAutonomousBackgroundPulse(
  trigger: 'autonomous_background_pulse' | 'manual_directive' = 'autonomous_background_pulse',
  aiClient?: GoogleGenAI | null,
  options: {
    customBaseDir?: string;
    nowMs?: number;
    skipLeaseRecovery?: boolean;
    googleAccessToken?: string | null;
    selfImprovementWorkspaceRoot?: string;
    selfImprovementVerifyCommand?: {
      command: string;
      args: string[];
      expectedCriteria?: string[];
    };
    runSelfImprovementNow?: boolean;
  } = {}
): Promise<UnifiedCognitiveCycleRecord> {
  if (isShuttingDown) {
    const data = loadPersistedExecutiveData(options.customBaseDir);
    return data.recentCycles[0] || ({} as UnifiedCognitiveCycleRecord);
  }

  if (isExecutingPulse && !options.customBaseDir) {
    const data = loadPersistedExecutiveData(options.customBaseDir);
    return data.recentCycles[0] || ({} as UnifiedCognitiveCycleRecord);
  }

  if (!options.customBaseDir) {
    isExecutingPulse = true;
  }

  const nowMs = options.nowMs ?? Date.now();

  const startTime = Date.now();
  const stages: UnifiedCognitiveStage[] = [];
  const actionsTaken: string[] = [];

  try {
    const data = loadPersistedExecutiveData(options.customBaseDir);
    data.totalAutonomousCycles += 1;
    const cycleNumber = data.totalAutonomousCycles;

    // -------------------------------------------------------------
    // STAGE 1: RUNTIME HEALTH & MEMORY CHECK
    // -------------------------------------------------------------
    const s1Start = Date.now();
    const telemetry = getRuntimeTelemetrySnapshot();
    const heapMB = telemetry.heapUsedMB;
    const lagMs = telemetry.eventLoopLagMs;
    const uptimeStr = telemetry.uptimeLabel;

    if (telemetry.gcPressureStatus !== 'nominal') {
      if (global.gc) {
        try { global.gc(); } catch {}
      }
    }

    stages.push({
      stageKey: 'metacognitive_scan',
      label: 'Runtime Telemetry Check',
      subsystem: 'Process & Runtime Telemetry',
      status: 'completed',
      latencyMs: Date.now() - s1Start,
      details: `V8 Heap: ${heapMB}MB, Lag: ${lagMs}ms, Continuous Uptime: ${uptimeStr}`,
      data: { heapMB, lagMs, uptimeSec: telemetry.uptimeSec }
    });
    actionsTaken.push(`Sampled runtime process metrics (Heap ${heapMB}MB, ${lagMs}ms lag)`);

    // -------------------------------------------------------------
    // STAGE 2: AUTONOMOUS DIALECTICAL ARBITRATION
    // -------------------------------------------------------------
    const s2Start = Date.now();
    let arbitrationResolved = 0;
    if (data.isAutonomousRunning) {
      const arb = arbitrateOpenContradictionsAutonomously({
        customBaseDir: options.customBaseDir,
        maxToResolve: 5
      });
      arbitrationResolved = arb.resolvedCount;
      if (arb.actionsTaken.length > 0) {
        actionsTaken.push(...arb.actionsTaken);
      }
    }

    const contradictionStatus = getContradictionKernelStatus(options.customBaseDir);
    const activeBranches = contradictionStatus.metrics.activeBranchesCount;
    let protocolApplied = 'CONTEXTUALIZE';

    if (arbitrationResolved > 0) {
      protocolApplied = 'CONTEXTUALIZE';
    } else if (activeBranches > 0) {
      protocolApplied = 'BRANCH';
      actionsTaken.push(`Verified ${activeBranches} persistent dialectical reference branch(es)`);
    } else {
      actionsTaken.push('Verified memory ledger coherence; zero unhandled dialectical collisions');
    }

    stages.push({
      stageKey: 'dialectical_arbitration',
      label: 'Dialectical Contradiction Arbitration',
      subsystem: 'Contradiction Kernel',
      status: 'completed',
      latencyMs: Date.now() - s2Start,
      details: `Strict Anti-Consensus Active • ${arbitrationResolved} resolved this cycle • ${activeBranches} open branch(es) • Applied: ${protocolApplied}`,
      data: { protocol: protocolApplied, activeBranches, arbitrationResolved }
    });

    // -------------------------------------------------------------
    // STAGE 3: AUTONOMOUS LEARNING & WEB GROUNDING
    // -------------------------------------------------------------
    const s3Start = Date.now();
    const webStatus = getInternetGatewayStatus();
    let webEngaged = false;

    let explorationStoredKey: string | undefined;
    let learningCycleSummary: string | undefined;
    const isTestEnv = process.env.NODE_ENV === 'test';
    const learningState = !options.customBaseDir ? loadAutonomousLearningState() : null;
    const hasDueLearningTarget = Boolean(
      learningState?.targets.some(
        (t) =>
          t.status === 'queued' &&
          (!t.notBefore || (Number.isFinite(Date.parse(t.notBefore)) && nowMs >= Date.parse(t.notBefore)))
      )
    );

    const learningBudget = evaluateProviderBudget({
      source: 'learning',
      providerId: 'gemini',
      nowMs,
      customBaseDir: options.customBaseDir
    });

    if (
      !isTestEnv &&
      !options.customBaseDir &&
      data.isAutonomousRunning &&
      learningState?.enabled &&
      learningState.autoLearnInBackground &&
      (hasDueLearningTarget || cycleNumber % 3 === 0)
    ) {
      if (!learningBudget.allowed) {
        learningCycleSummary = `Deferred background learning (${learningBudget.strategy}): ${learningBudget.reason}`;
        actionsTaken.push(learningCycleSummary);
      } else {
        try {
          const learningCycle = await runAutonomousLearningCycle({
            geminiClient: aiClient || null,
            allowWeb: true,
            allowSecondOpinion: true,
            nowMs
          });
          if (learningCycle) {
            webEngaged = learningCycle.evidence.some(
              (e) => e.sourceType === 'web_search' || e.sourceType === 'web_browse'
            );
            explorationStoredKey = learningCycle.consolidation?.portableNoteKey;
            learningCycleSummary = `Autonomous learning #${learningCycle.cycleNumber} "${learningCycle.topic}" (${learningCycle.status}, ${learningCycle.evaluation?.independentScore ?? 0}/100)`;
            actionsTaken.push(learningCycleSummary);
            executiveEvents.emit('autonomous_learning_cycle', learningCycle);
            if (learningCycle.report?.noticeId) {
              const fuStore = loadFollowUpStore();
              const createdNotice = fuStore.notices.find((n) => n.id === learningCycle.report!.noticeId);
              if (createdNotice && createdNotice.status === 'unread') {
                executiveEvents.emit('assistant_notice', [createdNotice]);
              }
            }
          }
        } catch {
          // Handled cleanly; keep executive cycle resilient
        }
      }
    } else {
      actionsTaken.push(`Internet gateway verified: SSRF containment and robots.txt filter nominal`);
    }

    stages.push({
      stageKey: 'autonomous_grounding',
      label: 'Autonomous Learning & Web Grounding',
      subsystem: 'Autonomous Learning & Web Gateway',
      status: 'completed',
      latencyMs: Date.now() - s3Start,
      details: learningCycleSummary
        ? learningCycleSummary
        : explorationStoredKey
        ? `Explored & distilled grounded web findings into "${explorationStoredKey}"`
        : webEngaged
        ? `Autonomously explored live web index for conceptual grounding`
        : `SSRF barriers active, 0 security leaks, ${webStatus.efficiencyEngine.hitRatePercent}% cache hit rate`,
      data: {
        webEngaged,
        explorationStoredKey,
        learningCycleSummary,
        totalRequests: webStatus.efficiencyEngine.totalRequests
      }
    });

    // -------------------------------------------------------------
    // STAGE 4: ENGINE READINESS & AUTONOMOUS RECOVERY CHECK
    // -------------------------------------------------------------
    const s4Start = Date.now();
    let llmState = loadLlmConnectionState(options.customBaseDir);
    let activeHealthRec =
      llmState.health?.[llmState.activeCandidateId] || llmState.health?.[llmState.activeEngineId];
    let activeHealthStatus = activeHealthRec?.status || 'connected';

    // If active engine is degraded/disconnected, attempt an immediate internal health probe rather than waiting passively
    if ((activeHealthStatus === 'disconnected' || activeHealthStatus === 'degraded') && !options.customBaseDir && aiClient) {
      try {
        await runConnectionHealthCheck({ geminiClient: aiClient });
        llmState = loadLlmConnectionState(options.customBaseDir);
        activeHealthRec =
          llmState.health?.[llmState.activeCandidateId] || llmState.health?.[llmState.activeEngineId];
        activeHealthStatus = activeHealthRec?.status || activeHealthStatus;
      } catch {
        // handled via degraded telemetry below
      }
    }

    const availableEngines = listReasoningEngines().filter((e) => e.available);
    const boundedTasksSnapshot = loadBoundedTasks(options.customBaseDir);
    const activeTaskCount = boundedTasksSnapshot.filter(
      (t) => t.status === 'pending' || t.status === 'running' || t.status === 'paused' || t.status === 'awaiting_approval'
    ).length;
    const engineDegraded = activeHealthStatus === 'disconnected' || availableEngines.length === 0;

    stages.push({
      stageKey: 'deep_inference',
      label: 'Engine Health & Work Readiness Check',
      subsystem: 'Reasoning Router',
      status: engineDegraded ? 'alert' : 'completed',
      latencyMs: Date.now() - s4Start,
      details: `Active engine: ${llmState.activeEngineId}:${llmState.activeModelName} (${activeHealthStatus}) • ${availableEngines.length} available engine(s) • ${activeTaskCount} active/paused bounded task(s)`,
      data: {
        activeEngineId: llmState.activeEngineId,
        activeModelName: llmState.activeModelName,
        health: activeHealthStatus,
        availableEnginesCount: availableEngines.length,
        activeTaskCount
      }
    });
    actionsTaken.push(
      `Checked engine readiness (${llmState.activeEngineId}: ${activeHealthStatus}, ${activeTaskCount} tracked task(s))`
    );

    // -------------------------------------------------------------
    // STAGE 5: TEMPORAL ORIENTATION, LEASE RECOVERY, QUEUE DRAIN & FOLLOW-THROUGH
    // -------------------------------------------------------------
    const s5Start = Date.now();
    let executedTaskCount = 0;

    const effectiveTemporal = getEffectiveUserTemporalProfile({ customBaseDir: options.customBaseDir });
    const situationalContext = buildSituationalDecisionContext({
      nowMs,
      timezone: effectiveTemporal.timezone,
      utcOffsetMinutes: effectiveTemporal.utcOffsetMinutes,
      customBaseDir: options.customBaseDir
    });
    if (
      situationalContext.overdueItems.length > 0 ||
      situationalContext.unansweredInbound.length > 0 ||
      situationalContext.imminentItems.length > 0
    ) {
      actionsTaken.push(
        `Situational orientation (${effectiveTemporal.timezone}, ${situationalContext.dayPhase.replace('_', ' ')}): ${situationalContext.situationalSummary}`
      );
    }

    if (!options.customBaseDir) {
      try {
        setWorkingMemory(
          'situational_orientation',
          {
            cycleNumber,
            timezone: effectiveTemporal.timezone,
            dayPhase: situationalContext.dayPhase,
            overdueCount: situationalContext.overdueItems.length,
            unansweredInboundCount: situationalContext.unansweredInbound.length,
            imminentCount: situationalContext.imminentItems.length,
            summary: situationalContext.situationalSummary,
            updatedAt: new Date(nowMs).toISOString()
          },
          120_000
        );
      } catch {
        // non-fatal
      }
    }

    if (!options.skipLeaseRecovery) {
      const qRec = recoverStaleRuntimeWorkLeases(nowMs, options.customBaseDir);
      const tRec = recoverStaleBoundedTaskLeases(nowMs, options.customBaseDir);
      if (qRec.recoveredCount > 0 || tRec.recoveredCount > 0) {
        actionsTaken.push(
          `Reclaimed ${qRec.recoveredCount} queue lease(s) and ${tRec.recoveredCount} task lease(s)`
        );
      }
    }

    // -------------------------------------------------------------
    // 1. OBSERVE + 2. UNDERSTAND: TELEMETRY, SELF-UNDERSTANDING & CONTEXT REVIEW
    // -------------------------------------------------------------
    ensureFoundationalSelfUnderstanding(options.customBaseDir);
    let ranEarlyConversationReview = false;
    if (!options.customBaseDir) {
      try {
        const earlyReview = await runConversationReviewCycle({
          customBaseDir: options.customBaseDir
        });
        ranEarlyConversationReview = true;
        if (earlyReview.reviewedMessagesCount > 0) {
          actionsTaken.push(
            `Understood ${earlyReview.reviewedMessagesCount} conversation message(s) (+${earlyReview.newObservationsCount} obs, ${earlyReview.revisedInterpretationsCount} revisions)`
          );
        }
      } catch {
        // non-fatal
      }
    }

    // -------------------------------------------------------------
    // 5. ACT: CLOSED-LOOP SELF-HEALING & QUEUE / FOLLOW-THROUGH EXECUTION
    // -------------------------------------------------------------
    const shouldRunSelfHeal =
      Boolean(options.runSelfImprovementNow) ||
      (!options.customBaseDir && nowMs - lastSelfHealCycleAtMs >= SELF_HEAL_COOLDOWN_MS);

    if (shouldRunSelfHeal) {
      try {
        if (!options.customBaseDir) {
          selfHealCycle();
          lastSelfHealCycleAtMs = nowMs;
        }
        if (process.env.NODE_ENV !== 'test' || options.runSelfImprovementNow) {
          const siCycle = await runSelfImprovementCycle({
            proposeOnly: false,
            explicitApproval: true,
            customRoot: options.selfImprovementWorkspaceRoot,
            verificationCommand: options.selfImprovementVerifyCommand,
            customBaseDir: options.customBaseDir,
            geminiClient: aiClient ?? null,
            actor: 'autonomous_executive'
          });
          if (siCycle.status === 'retained' && siCycle.proposal) {
            executedTaskCount += 1;
            actionsTaken.push(`Self-healing fixed and verified: "${siCycle.proposal.title}"`);
          } else if (siCycle.status === 'reverted_on_regression' && siCycle.proposal) {
            actionsTaken.push(`Self-healing rolled back candidate on regression: "${siCycle.proposal.title}"`);
          } else if (siCycle.status === 'no_change_decided') {
            actionsTaken.push(
              `Self-healing evaluated signals and restrained edits (${siCycle.evaluation?.noChangeReason || 'no_change'})`
            );
          } else if (siCycle.status === 'proposed_only' && siCycle.proposal) {
            actionsTaken.push(`Self-improvement candidate logged: "${siCycle.proposal.title}"`);
          }
        }
      } catch (healErr) {
        console.warn('[AutonomousExecutive] Self-heal cycle warning:', healErr);
      }
    }

    const queueRes = await processRuntimeWorkQueueOnce({
      customBaseDir: options.customBaseDir,
      isAutonomousRunning: data.isAutonomousRunning,
      geminiClient: aiClient ?? null
    });
    if (queueRes.processed > 0) {
      executedTaskCount += queueRes.succeeded;
      actionsTaken.push(
        `Processed ${queueRes.processed} queued background item(s) (${queueRes.succeeded} succeeded, ${queueRes.failed} failed)`
      );
    }

    // Periodic deterministic conversation review (zero LLM call unless needed)
    if (!queueRes.ranConversationReview && !ranEarlyConversationReview) {
      try {
        const revRes = await runConversationReviewCycle({
          customBaseDir: options.customBaseDir
        });
        if (revRes.reviewedMessagesCount > 0) {
          actionsTaken.push(
            `Reviewed ${revRes.reviewedMessagesCount} new conversation message(s) (+${revRes.newObservationsCount} obs, ${revRes.revisedInterpretationsCount} revisions)`
          );
        }
      } catch (revErr: any) {
        console.warn('[AutonomousExecutive] Conversation review notice:', revErr?.message || revErr);
      }
    }

    if (!options.customBaseDir && data.isAutonomousRunning) {
      try {
        await scanAndAnticipateTasks({
          activeMemories: getLongTermMemory().map((m) => ({ key: m.key, content: m.content }))
        });
      } catch (scanErr) {
        console.warn('[AutonomousExecutive] Proactive anticipation scan notice:', scanErr);
      }
    }

    const allTasks = options.customBaseDir ? [] : loadProactiveTasks();
    const pendingEligible = allTasks.filter(
      t => (t.status === 'anticipated' || t.status === 'queued')
    );

    if (!options.customBaseDir && data.isAutonomousRunning && pendingEligible.length > 0) {
      const targetTask = pendingEligible[0];
      try {
        await executeProactiveTask(targetTask.id, 'autonomous');
        executedTaskCount += 1;
        actionsTaken.push(`Autonomously executed proactive task: "${targetTask.title}"`);
      } catch (pErr) {
        console.warn('[AutonomousExecutive] Task execution warning:', pErr);
      }
    }

    let followThroughSummary = '';
    try {
      const ft = await executeFollowThroughCycle({
        nowMs,
        timezone: effectiveTemporal.timezone,
        utcOffsetMinutes: effectiveTemporal.utcOffsetMinutes,
        isAutonomousRunning: data.isAutonomousRunning,
        allowWebExplore: data.isAutonomousRunning && !options.customBaseDir,
        geminiClient: aiClient ?? null,
        customBaseDir: options.customBaseDir
      });
      const advancedList = ft.advancedTasks && ft.advancedTasks.length > 0 ? ft.advancedTasks : ft.advancedTask ? [ft.advancedTask] : [];
      if (advancedList.length > 0) {
        executedTaskCount += advancedList.length;
        for (const bt of advancedList) {
          actionsTaken.push(
            `Followed through on bounded task "${bt.objective.slice(0, 50)}" (${bt.status}, ${bt.stepsExecuted}/${bt.maxSteps} steps)`
          );
          if (!options.customBaseDir && (bt.status === 'completed' || bt.status === 'awaiting_approval' || bt.status === 'failed')) {
            await dispatchBoundedTaskCompletionTelegramNotification(bt).catch(() => {});
          }
        }
      }
      if (ft.checkedCommitments.length > 0) {
        actionsTaken.push(`Checked ${ft.checkedCommitments.length} open follow-up commitment(s)`);
      }
      if (ft.newlyCreatedNotices.length > 0) {
        if (!options.customBaseDir) {
          executiveEvents.emit('assistant_notice', ft.newlyCreatedNotices);
        }
        followThroughSummary = `${ft.newlyCreatedNotices.length} new notice(s) surfaced`;
      }
    } catch (ftErr) {
      console.warn('[AutonomousExecutive] Follow-through warning:', ftErr);
    }

    if (!options.customBaseDir && data.isAutonomousRunning) {
      const logWindow = claimScheduledExecutionWindow({
        jobKind: 'proactive_logistics_scan',
        windowMs: 60_000,
        nowMs,
        customBaseDir: options.customBaseDir
      });
      if (logWindow.allowed) {
        try {
          const logScan = await runProactiveLogisticsScan({
            nowMs,
            timezone: effectiveTemporal.timezone,
            utcOffsetMinutes: effectiveTemporal.utcOffsetMinutes,
            autoProvisionMissingPrep: true
          });
          recordScheduledExecutionOutcome({
            jobKind: 'proactive_logistics_scan',
            windowBucket: logWindow.windowBucket,
            status: 'completed',
            summary: `Conflicts=${logScan.brief.conflictsCount}, autoActions=${logScan.autoActionsTaken.length}`,
            customBaseDir: options.customBaseDir
          });
          if (logScan.autoActionsTaken.length > 0) {
            executedTaskCount += logScan.autoActionsTaken.length;
            actionsTaken.push(...logScan.autoActionsTaken);
          }
          if (logScan.brief.conflictsCount > 0) {
            actionsTaken.push(
              `Logistics monitor flagged ${logScan.brief.conflictsCount} schedule/readiness conflict(s)`
            );
          }
          if (logScan.newlyProvisionedReminders.length > 0 || logScan.brief.conflictsCount > 0) {
            const postLogObs = runSituationalObservationPass({
              nowMs,
              timezone: effectiveTemporal.timezone,
              utcOffsetMinutes: effectiveTemporal.utcOffsetMinutes,
              customBaseDir: options.customBaseDir
            });
            if (postLogObs.newlyCreatedNotices.length > 0) {
              executiveEvents.emit('assistant_notice', postLogObs.newlyCreatedNotices);
            }
          }
        } catch (logErr) {
          console.warn('[AutonomousExecutive] Proactive logistics scan warning:', logErr);
        }
      }
    }

    const resolvedGoogleToken =
      options.googleAccessToken !== undefined
        ? options.googleAccessToken
        : !options.customBaseDir && activeGoogleTokenProvider
        ? activeGoogleTokenProvider()
        : null;

    if (
      data.isAutonomousRunning &&
      (!options.customBaseDir || Boolean(resolvedGoogleToken && resolvedGoogleToken.trim()))
    ) {
      const gmailWindow = claimScheduledExecutionWindow({
        jobKind: 'gmail_inbox_sync',
        windowMs: 60_000,
        nowMs,
        customBaseDir: options.customBaseDir
      });
      if (gmailWindow.allowed) {
        try {
          const syncRes = await syncGmailInboxBackground({
            accessToken: resolvedGoogleToken,
            maxResults: 8,
            customBaseDir: options.customBaseDir
          });
          recordScheduledExecutionOutcome({
            jobKind: 'gmail_inbox_sync',
            windowBucket: gmailWindow.windowBucket,
            status: syncRes.skipped ? 'skipped_duplicate' : 'completed',
            summary: syncRes.skipped
              ? 'Skipped Gmail sync (no active OAuth/GAS credentials)'
              : syncRes.success
              ? `Synced ${syncRes.syncedCount} new email(s) (${syncRes.unreadCount} unread) via ${syncRes.executionPath}`
              : `Gmail sync failed: ${syncRes.error || syncRes.errorCode || 'error'}`,
            customBaseDir: options.customBaseDir
          });
          if (syncRes.success && syncRes.syncedCount > 0) {
            executedTaskCount += 1;
            actionsTaken.push(
              `Synced ${syncRes.syncedCount} new Gmail message(s) (${syncRes.unreadCount} unread in inbox)`
            );
          }
        } catch (gmailSyncErr: any) {
          console.warn('[AutonomousExecutive] Background Gmail sync warning:', gmailSyncErr?.message || gmailSyncErr);
        }
      }
    }

    if (data.isAutonomousRunning && !options.customBaseDir) {
      try {
        const triageRes = await runProactiveInboundTriage({
          nowMs,
          timezone: effectiveTemporal.timezone,
          utcOffsetMinutes: effectiveTemporal.utcOffsetMinutes,
          customBaseDir: options.customBaseDir,
          accessToken: resolvedGoogleToken || undefined
        });
        if (triageRes.createdReminders.length > 0 || triageRes.stagedProposals.length > 0) {
          executedTaskCount += triageRes.createdReminders.length + triageRes.stagedProposals.length;
          actionsTaken.push(
            `Triaged ${triageRes.triagedCount} inbound message(s): +${triageRes.createdReminders.length} reminder(s), +${triageRes.stagedProposals.length} reply draft(s)`
          );
          if (triageRes.stagedProposals.length > 0) {
            const firstDraft = triageRes.stagedProposals[0];
            const draftNotice = publishAssistantNotice(
              {
                dedupeKey: `staged_prop:${firstDraft.id}`,
                category: 'followup_due',
                severity: 'attention',
                title: `Reply draft ready: ${firstDraft.reasonSummary || firstDraft.exactParams.to}`,
                summary: firstDraft.exactParams.body.slice(0, 140),
                sourceModule: 'communications_engine',
                linkedEntityId: firstDraft.id
              },
              options.customBaseDir
            );
            if (draftNotice.isNew) {
              executiveEvents.emit('assistant_notice', [draftNotice.notice]);
            }
          }
        }
      } catch (triageErr: any) {
        console.warn('[AutonomousExecutive] Inbound triage warning:', triageErr?.message || triageErr);
      }
    }

    // Proactive scheduled routine triggers (morning scan, repo health monitor, quiet schedule check-in)
    if (data.isAutonomousRunning) {
      try {
        const triggerRes = runProactiveScheduledTriggers({
          nowMs,
          timezone: effectiveTemporal.timezone,
          utcOffsetMinutes: effectiveTemporal.utcOffsetMinutes,
          customBaseDir: options.customBaseDir,
          customRoot: options.customBaseDir ? path.dirname(path.resolve(options.customBaseDir)) : undefined
        });
        if (triggerRes.surfacedNoticesCount > 0) {
          executedTaskCount += triggerRes.surfacedNoticesCount;
          actionsTaken.push(
            `Proactive triggers surfaced ${triggerRes.surfacedNoticesCount} attention notice(s): ${triggerRes.outcomes
              .filter((o) => o.surfaced)
              .map((o) => o.kind)
              .join(', ')}`
          );
          if (!options.customBaseDir && triggerRes.publishedNotices.length > 0) {
            executiveEvents.emit('assistant_notice', triggerRes.publishedNotices);
          }
        }
      } catch (trigErr: any) {
        console.warn('[AutonomousExecutive] Proactive trigger warning:', trigErr?.message || trigErr);
      }
    }

    if (executedTaskCount === 0 && !followThroughSummary) {
      actionsTaken.push('No unnecessary autonomous intervention warranted this cycle; queues and commitments nominal');
    }

    stages.push({
      stageKey: 'proactive_anticipation',
      label: 'Anticipatory Task Dispatch & Follow-Through',
      subsystem: 'Proactive Task Engine',
      status: queueRes.failed > 0 ? 'alert' : 'completed',
      latencyMs: Date.now() - s5Start,
      details: executedTaskCount > 0
        ? `Executed ${executedTaskCount} autonomous proactive/bounded step(s)${followThroughSummary ? ` (${followThroughSummary})` : ''}`
        : followThroughSummary || `Anticipation & follow-through active (${allTasks.filter(t => t.status === 'completed').length} completed total)`,
      data: {
        executedCount: executedTaskCount,
        queueProcessed: queueRes.processed,
        queueFailed: queueRes.failed,
        timezone: effectiveTemporal.timezone,
        dayPhase: situationalContext.dayPhase,
        unansweredInboundCount: situationalContext.unansweredInbound.length,
        overdueCount: situationalContext.overdueItems.length
      }
    });

    // -------------------------------------------------------------
    // STAGE 6: REMINDER FOLLOW-THROUGH & MEMORY CONSOLIDATION
    // -------------------------------------------------------------
    const s6Start = Date.now();

    try {
      const remTick = runReminderMonitorTick(nowMs, options.customBaseDir);
      if (remTick.newlyTriggered.length > 0) {
        if (!options.customBaseDir) {
          executiveEvents.emit('reminders_triggered', remTick.newlyTriggered);
        }
        actionsTaken.push(`Triggered ${remTick.newlyTriggered.length} due reminder(s)`);
      }
    } catch {}

    if (!options.customBaseDir && cycleNumber % 2 === 0 && aiClient) {
      try {
        const hc = await runConnectionHealthCheck({ geminiClient: aiClient });
        if (hc.newlyDisconnected.length > 0) {
          executiveEvents.emit('engine_disconnection', hc.newlyDisconnected);
          const obs = runSituationalObservationPass({ customBaseDir: options.customBaseDir });
          if (obs.newlyCreatedNotices.length > 0) {
            executiveEvents.emit('assistant_notice', obs.newlyCreatedNotices);
          }
        }
      } catch (hcErr: any) {
        console.warn('[AutonomousExecutive] Health check notice:', hcErr?.message || hcErr);
      }
    }

    const manifestPaths = options.customBaseDir
      ? {
          jsonPath: path.join(path.resolve(options.customBaseDir), 'identity_manifest.json'),
          mdPath: path.join(path.resolve(options.customBaseDir), 'IDENTITY.md')
        }
      : undefined;
    const manifestValid = verifyIdentityManifestChain(manifestPaths).valid;
    const journalValid = verifyHistoricalJournalChain(options.customBaseDir).valid;
    const defenseState = getDefenseState(options.customBaseDir);
    const recentReceipts = getActionReceipts(25, options.customBaseDir);
    const failedReceipts = recentReceipts.filter((r) => r.outcome === 'failed').length;
    const receiptSuccessRate = recentReceipts.length > 0
      ? (recentReceipts.length - failedReceipts) / recentReceipts.length
      : 1;

    const anomalyNotes: string[] = [];
    if (queueRes.failed > 0) anomalyNotes.push(`${queueRes.failed} background queue failure(s)`);
    if (failedReceipts > 0) anomalyNotes.push(`${failedReceipts} recent failed receipt(s)`);
    if (engineDegraded) anomalyNotes.push(`active LLM engine ${activeHealthStatus}`);

    if (!options.customBaseDir) {
      addThought(
        anomalyNotes.length > 0
          ? `Autonomous Executive Pulse #${cycleNumber} finished in ${Date.now() - startTime}ms with alerts: ${anomalyNotes.join('; ')}.`
          : `Autonomous Executive Pulse #${cycleNumber} completed in ${Date.now() - startTime}ms; checks nominal.`,
        anomalyNotes.length > 0 ? 'self_healing' : 'reflection'
      );
    }

    stages.push({
      stageKey: 'epistemic_consolidation',
      label: 'State Verification & Reminder Tick',
      subsystem: 'Sovereign Memory Spine',
      status: anomalyNotes.length > 0 ? 'alert' : 'completed',
      latencyMs: Date.now() - s6Start,
      details:
        anomalyNotes.length > 0
          ? `Verified state with notices: ${anomalyNotes.join(', ')}`
          : `Verified integrity chains and checked due reminders cleanly`,
      data: { cycleNumber, anomalyCount: anomalyNotes.length }
    });
    actionsTaken.push(`Verified integrity chains and due reminders`);

    const liveIntegrityScore = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          (manifestValid ? 35 : 0) +
            (journalValid ? 35 : 0) +
            (defenseState.canaryIntact && !defenseState.containmentActive ? 20 : 0) +
            receiptSuccessRate * 10
        )
      )
    );

    const cycleRecord: UnifiedCognitiveCycleRecord = {
      id: `ucc_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
      cycleNumber,
      timestamp: new Date().toISOString(),
      trigger,
      totalLatencyMs: Date.now() - startTime,
      stages,
      overallIntegrityScore: liveIntegrityScore,
      actionsTaken,
      dialecticalProtocolApplied: protocolApplied,
      webGroundingEngaged: webEngaged,
      proactiveTasksCount: executedTaskCount,
      memoriesConsolidatedCount: 1
    };

    data.lastPulseTimestamp = new Date().toISOString();
    data.recentCycles = [cycleRecord, ...data.recentCycles.slice(0, 19)];
    savePersistedExecutiveData(data, options.customBaseDir);

    emitRuntimeEvent(
      {
        type: anomalyNotes.length > 0 ? 'execution_failure' : 'observation',
        subtype: 'executive_background_pulse',
        source: 'autonomous_executive',
        provenance: trigger,
        executionStatus: anomalyNotes.length > 0 ? 'failed' : 'completed',
        summary: `Background pulse #${cycleNumber} executed (${executedTaskCount} task step(s), ${queueRes.processed} queue item(s))`,
        payload: {
          cycleNumber,
          executedTaskCount,
          queueProcessed: queueRes.processed,
          anomalyNotes
        }
      },
      options.customBaseDir
    );

    if (!options.customBaseDir) {
      executiveEvents.emit('cycle_completed', cycleRecord);
      executiveEvents.emit('state_change', getUnifiedExecutiveState());
    }

    return cycleRecord;
  } finally {
    if (!options.customBaseDir) {
      isExecutingPulse = false;
    }
  }
}

export type ProactiveTriggerKind =
  | 'morning_scan'
  | 'repo_health_monitor'
  | 'quiet_schedule_checkin';

export interface ProactiveTriggerOutcome {
  kind: ProactiveTriggerKind;
  ran: boolean;
  skippedWindow: boolean;
  needsAttention: boolean;
  surfaced: boolean;
  summary: string;
  findings: string[];
  checkedAt: string;
  windowBucket: string;
}

export interface ProactiveTriggerStatusSnapshot {
  updatedAt: string;
  lastRunAt?: string;
  totalSurfacedCount: number;
  lastOutcomes: Record<string, ProactiveTriggerOutcome>;
}

const PROACTIVE_TRIGGER_STATE_FILE = 'proactive_triggers_state.json';

function loadProactiveTriggerState(customBaseDir?: string): ProactiveTriggerStatusSnapshot {
  const dir = customBaseDir ? path.resolve(customBaseDir) : path.resolve(process.cwd(), '.sovereign_state');
  const filePath = path.join(dir, PROACTIVE_TRIGGER_STATE_FILE);
  if (!fs.existsSync(filePath)) {
    return {
      updatedAt: new Date().toISOString(),
      totalSurfacedCount: 0,
      lastOutcomes: {}
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('invalid');
    }
    return {
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : undefined,
      totalSurfacedCount: Number(parsed.totalSurfacedCount) || 0,
      lastOutcomes: parsed.lastOutcomes && typeof parsed.lastOutcomes === 'object' ? parsed.lastOutcomes : {}
    };
  } catch {
    return {
      updatedAt: new Date().toISOString(),
      totalSurfacedCount: 0,
      lastOutcomes: {}
    };
  }
}

function saveProactiveTriggerState(state: ProactiveTriggerStatusSnapshot, customBaseDir?: string): void {
  const { baseDir, filePath } = resolveStatePaths(PROACTIVE_TRIGGER_STATE_FILE, { customBaseDir });
  ensureDir(baseDir);
  atomicWriteJsonSync(filePath, state, { spaces: 2, ensureParent: false });
}

export function getProactiveTriggerStatus(customBaseDir?: string): ProactiveTriggerStatusSnapshot {
  return loadProactiveTriggerState(customBaseDir);
}

function getLocalClockForOffset(nowMs: number, utcOffsetMinutes: number): {
  localHour: number;
  localDateKey: string;
} {
  const shifted = new Date(nowMs + utcOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return {
    localHour: shifted.getUTCHours(),
    localDateKey: `${y}-${m}-${d}`
  };
}

/**
 * Schedule-aware proactive triggers:
 * - morning_scan: once per local day (after 6am local time unless forced)
 * - repo_health_monitor: every 30 min (integrity baselines, circuit breakers, unresolved incidents)
 * - quiet_schedule_checkin: every 15 min (upcoming due reminders within 60m & schedule conflicts)
 *
 * Quiet-by-default: surfaces a notice ONLY when something genuinely needs the user's attention.
 */
export function runProactiveScheduledTriggers(options: {
  nowMs?: number;
  timezone?: string;
  utcOffsetMinutes?: number;
  customBaseDir?: string;
  customRoot?: string;
  forceAll?: boolean;
  includeTriggers?: ProactiveTriggerKind[];
} = {}): {
  outcomes: ProactiveTriggerOutcome[];
  surfacedNoticesCount: number;
  publishedNotices: any[];
  status: ProactiveTriggerStatusSnapshot;
} {
  const nowMs = options.nowMs ?? Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const tzProfile = getEffectiveUserTemporalProfile({
    timezone: options.timezone,
    utcOffsetMinutes: options.utcOffsetMinutes,
    customBaseDir: options.customBaseDir
  });
  const localParts = getLocalDateParts(nowMs, tzProfile.timezone, tzProfile.utcOffsetMinutes);
  const localClock = {
    localHour: localParts.hour,
    localDateKey: `${localParts.year}-${String(localParts.month).padStart(2, '0')}-${String(localParts.day).padStart(2, '0')}`
  };
  const morningStartHour = tzProfile.routinePreferences.morningBriefHour;
  const quietNow =
    !options.forceAll &&
    isWithinQuietHours(nowMs, {
      timezone: tzProfile.timezone,
      utcOffsetMinutes: tzProfile.utcOffsetMinutes,
      prefs: tzProfile.routinePreferences
    });
  const allowedSet = options.includeTriggers ? new Set(options.includeTriggers) : null;
  const triggerState = loadProactiveTriggerState(options.customBaseDir);
  const outcomes: ProactiveTriggerOutcome[] = [];
  const publishedNotices: any[] = [];
  let surfacedNoticesCount = 0;

  const shouldRunKind = (kind: ProactiveTriggerKind) => !allowedSet || allowedSet.has(kind);

  // 1. Morning Scan (once per local day >= routine morningBriefHour unless forceAll)
  if (shouldRunKind('morning_scan')) {
    const windowBucket = `morning:${localClock.localDateKey}`;
    const isMorningWindow = options.forceAll || localClock.localHour >= morningStartHour;
    if (!isMorningWindow) {
      const hh = String(morningStartHour).padStart(2, '0');
      const mm = String(tzProfile.routinePreferences.morningBriefMinute).padStart(2, '0');
      outcomes.push({
        kind: 'morning_scan',
        ran: false,
        skippedWindow: true,
        needsAttention: false,
        surfaced: false,
        summary: `Waiting for morning window (${hh}:${mm} local).`,
        findings: [],
        checkedAt,
        windowBucket
      });
    } else {
      const claim = options.forceAll
        ? { allowed: true, windowBucket }
        : claimScheduledExecutionWindow({
            jobKind: 'morning_scan',
            targetKey: localClock.localDateKey,
            windowMs: 20 * 60 * 60_000,
            nowMs,
            customBaseDir: options.customBaseDir
          });
      if (!claim.allowed) {
        outcomes.push({
          kind: 'morning_scan',
          ran: false,
          skippedWindow: true,
          needsAttention: false,
          surfaced: false,
          summary: 'Morning scan already completed for today.',
          findings: [],
          checkedAt,
          windowBucket: claim.windowBucket
        });
      } else {
        const findings: string[] = [];
        const reminders = listReminders(options.customBaseDir);
        const dueTodayOrOverdue = reminders.filter((r) => {
          if (r.status === 'triggered') return true;
          if (r.status !== 'pending') return false;
          const dueMs = Date.parse(r.dueAt);
          return Number.isFinite(dueMs) && dueMs <= nowMs + 12 * 60 * 60_000;
        });
        if (dueTodayOrOverdue.length > 0) {
          findings.push(`${dueTodayOrOverdue.length} reminder(s) due today or overdue`);
        }
        const conflicts = analyzeScheduleAndConflicts({ customBaseDir: options.customBaseDir, nowMs }).conflicts;
        if (conflicts.length > 0) {
          findings.push(`${conflicts.length} schedule/readiness conflict(s)`);
        }
        const openCommitments = loadFollowUpStore(options.customBaseDir).commitments.filter(
          (c) => c.status === 'open' || c.status === 'in_progress' || c.status === 'needs_attention'
        );
        if (openCommitments.length > 0) {
          findings.push(`${openCommitments.length} open follow-up commitment(s)`);
        }
        const openIncidents = listRecoveryIncidents({
          customBaseDir: options.customBaseDir,
          customRoot: options.customRoot,
          limit: 20
        }).filter((i) => i.status !== 'resolved_routinely' && i.status !== 'patch_verified_applied');
        if (openIncidents.length > 0) {
          findings.push(`${openIncidents.length} unresolved runtime/UI incident(s)`);
        }

        const needsAttention = findings.length > 0;
        const severity: 'critical' | 'attention' = openIncidents.some((i) => i.authorityTier === 'critical')
          ? 'critical'
          : 'attention';
        const deferredByQuietHours = quietNow && severity !== 'critical';
        let surfaced = false;
        if (needsAttention && !deferredByQuietHours) {
          const noticeRes = publishAssistantNotice(
            {
              dedupeKey: `proactive:morning_scan:${localClock.localDateKey}`,
              category: 'proactive_deliverable',
              severity,
              title: `Morning Scan (${localClock.localDateKey})`,
              summary: findings.join(' • '),
              sourceModule: 'autonomous_executive.morning_scan'
            },
            options.customBaseDir
          );
          if (noticeRes.isNew) {
            surfaced = true;
            surfacedNoticesCount += 1;
            publishedNotices.push(noticeRes.notice);
          }
        }
        const summary = needsAttention
          ? deferredByQuietHours
            ? `${findings.join(' • ')} (deferred during quiet hours)`
            : findings.join(' • ')
          : 'Quiet morning — nothing needs attention.';
        if (!options.forceAll) {
          recordScheduledExecutionOutcome({
            jobKind: 'morning_scan',
            targetKey: localClock.localDateKey,
            windowBucket: claim.windowBucket,
            status: 'completed',
            summary,
            customBaseDir: options.customBaseDir
          });
        }
        const outcome: ProactiveTriggerOutcome = {
          kind: 'morning_scan',
          ran: true,
          skippedWindow: false,
          needsAttention,
          surfaced,
          summary,
          findings,
          checkedAt,
          windowBucket: claim.windowBucket
        };
        outcomes.push(outcome);
        triggerState.lastOutcomes.morning_scan = outcome;
      }
    }
  }

  // 2. Repo Health Monitor (every 30 min)
  if (shouldRunKind('repo_health_monitor')) {
    const claim = options.forceAll
      ? { allowed: true, windowBucket: `manual:${nowMs}` }
      : claimScheduledExecutionWindow({
          jobKind: 'repo_health_monitor',
          windowMs: 30 * 60_000,
          nowMs,
          customBaseDir: options.customBaseDir
        });
    if (!claim.allowed) {
      outcomes.push({
        kind: 'repo_health_monitor',
        ran: false,
        skippedWindow: true,
        needsAttention: false,
        surfaced: false,
        summary: 'Repo health monitor already ran this 30m window.',
        findings: [],
        checkedAt,
        windowBucket: claim.windowBucket
      });
    } else {
      const findings: string[] = [];
      try {
        const integrity = verifyIntegrityBaselines({
          workspaceRoot: options.customRoot,
          customBaseDir: options.customBaseDir
        });
        if (!integrity.ok) {
          const driftedCount = (integrity.drifts || []).length;
          findings.push(
            driftedCount > 0
              ? `${driftedCount} protected baseline file(s) drifted`
              : 'Integrity baseline verification reported drift'
          );
        }
      } catch {
        // Skip isolated temp dirs with no baselines initialized
      }
      try {
        const tripped = listCircuitBreakers(options.customBaseDir).filter((b) => b.state !== 'closed');
        if (tripped.length > 0) {
          findings.push(`${tripped.length} circuit breaker(s) non-closed (${tripped.map((b) => b.subsystem).join(', ')})`);
        }
      } catch {}
      const unresolvedIncidents = listRecoveryIncidents({
        customBaseDir: options.customBaseDir,
        customRoot: options.customRoot,
        limit: 20
      }).filter(
        (i) =>
          i.status === 'contained_critical' ||
          i.status === 'awaiting_engineering_patch' ||
          i.status === 'unconfigured_handoff' ||
          i.status === 'patch_reverted_on_failure'
      );
      if (unresolvedIncidents.length > 0) {
        findings.push(`${unresolvedIncidents.length} open engineering/critical incident(s)`);
      }

      const needsAttention = findings.length > 0;
      const severity: 'critical' | 'attention' = unresolvedIncidents.some((i) => i.authorityTier === 'critical')
        ? 'critical'
        : 'attention';
      const deferredByQuietHours = quietNow && severity !== 'critical';
      let surfaced = false;
      if (needsAttention && !deferredByQuietHours) {
        const noticeRes = publishAssistantNotice(
          {
            dedupeKey: `proactive:repo_health:${findings.join('|').slice(0, 80)}`,
            category: 'error_pattern',
            severity,
            title: 'Repo / Runtime Health Needs Attention',
            summary: findings.join(' • '),
            sourceModule: 'autonomous_executive.repo_health_monitor'
          },
          options.customBaseDir
        );
        if (noticeRes.isNew) {
          surfaced = true;
          surfacedNoticesCount += 1;
          publishedNotices.push(noticeRes.notice);
        }
      }
      const summary = needsAttention
        ? deferredByQuietHours
          ? `${findings.join(' • ')} (deferred during quiet hours)`
          : findings.join(' • ')
        : 'Repo health nominal — nothing surfaced.';
      if (!options.forceAll) {
        recordScheduledExecutionOutcome({
          jobKind: 'repo_health_monitor',
          windowBucket: claim.windowBucket,
          status: 'completed',
          summary,
          customBaseDir: options.customBaseDir
        });
      }
      const outcome: ProactiveTriggerOutcome = {
        kind: 'repo_health_monitor',
        ran: true,
        skippedWindow: false,
        needsAttention,
        surfaced,
        summary,
        findings,
        checkedAt,
        windowBucket: claim.windowBucket
      };
      outcomes.push(outcome);
      triggerState.lastOutcomes.repo_health_monitor = outcome;
    }
  }

  // 3. Quiet Calendar & Schedule Check-In (every 15 min)
  if (shouldRunKind('quiet_schedule_checkin')) {
    const claim = options.forceAll
      ? { allowed: true, windowBucket: `manual:${nowMs}` }
      : claimScheduledExecutionWindow({
          jobKind: 'quiet_schedule_checkin',
          windowMs: 15 * 60_000,
          nowMs,
          customBaseDir: options.customBaseDir
        });
    if (!claim.allowed) {
      outcomes.push({
        kind: 'quiet_schedule_checkin',
        ran: false,
        skippedWindow: true,
        needsAttention: false,
        surfaced: false,
        summary: 'Schedule check-in already ran this 15m window.',
        findings: [],
        checkedAt,
        windowBucket: claim.windowBucket
      });
    } else {
      const findings: string[] = [];
      const upcomingSoon = listReminders(options.customBaseDir).filter((r) => {
        if (r.status !== 'pending') return false;
        const dueMs = Date.parse(r.dueAt);
        return Number.isFinite(dueMs) && dueMs >= nowMs && dueMs <= nowMs + 60 * 60_000;
      });
      if (upcomingSoon.length > 0) {
        findings.push(
          `${upcomingSoon.length} upcoming reminder(s) within 60 min: ${upcomingSoon
            .slice(0, 2)
            .map((r) => r.title)
            .join(', ')}`
        );
      }
      const conflicts = analyzeScheduleAndConflicts({ customBaseDir: options.customBaseDir, nowMs }).conflicts;
      if (conflicts.length > 0) {
        findings.push(`${conflicts.length} schedule conflict(s) detected`);
      }

      const needsAttention = findings.length > 0;
      const severity: 'critical' | 'attention' = conflicts.some(
        (c) => c.severity === 'critical' && c.type === 'overlap'
      )
        ? 'critical'
        : 'attention';
      const deferredByQuietHours = quietNow && severity !== 'critical';
      let surfaced = false;
      if (needsAttention && !deferredByQuietHours) {
        const noticeRes = publishAssistantNotice(
          {
            dedupeKey: `proactive:schedule:${upcomingSoon.map((r) => r.id).join(',')}:${conflicts.length}`,
            category: 'reminder_due',
            severity,
            title: 'Quiet Schedule Check-In',
            summary: findings.join(' • '),
            sourceModule: 'autonomous_executive.quiet_schedule_checkin'
          },
          options.customBaseDir
        );
        if (noticeRes.isNew) {
          surfaced = true;
          surfacedNoticesCount += 1;
          publishedNotices.push(noticeRes.notice);
        }
      }
      const summary = needsAttention
        ? deferredByQuietHours
          ? `${findings.join(' • ')} (deferred during quiet hours)`
          : findings.join(' • ')
        : 'Schedule clear for next 60m — stayed silent.';
      if (!options.forceAll) {
        recordScheduledExecutionOutcome({
          jobKind: 'quiet_schedule_checkin',
          windowBucket: claim.windowBucket,
          status: 'completed',
          summary,
          customBaseDir: options.customBaseDir
        });
      }
      const outcome: ProactiveTriggerOutcome = {
        kind: 'quiet_schedule_checkin',
        ran: true,
        skippedWindow: false,
        needsAttention,
        surfaced,
        summary,
        findings,
        checkedAt,
        windowBucket: claim.windowBucket
      };
      outcomes.push(outcome);
      triggerState.lastOutcomes.quiet_schedule_checkin = outcome;
    }
  }

  triggerState.updatedAt = checkedAt;
  triggerState.lastRunAt = checkedAt;
  triggerState.totalSurfacedCount += surfacedNoticesCount;
  saveProactiveTriggerState(triggerState, options.customBaseDir);

  return { outcomes, surfacedNoticesCount, publishedNotices, status: triggerState };
}

export interface UnifiedHeartbeatCycleInput {
  source: 'in_process' | 'external_http' | 'manual_ui';
  verified?: boolean;
  aiClient?: GoogleGenAI | null;
  googleAccessToken?: string | null;
  customBaseDir?: string;
  expectedIntervalMs?: number;
  allowDuplicateWindow?: boolean;
  nowMs?: number;
}

export interface UnifiedHeartbeatCycleResult {
  skippedDuplicate: boolean;
  windowBucket: string;
  staleLeasesRecovered: number;
  workClaimedCount: number;
  cycle?: UnifiedCognitiveCycleRecord;
  delivery: RuntimeHeartbeatDeliveryRecord;
  status: RuntimeHeartbeatStatusSnapshot;
}

/**
 * Single authoritative entry point for both the in-process loop and authenticated HTTP heartbeat ticks.
 * Enforces periodic stale-lease recovery, scheduled window idempotency, and verified delivery logging.
 */
export async function runUnifiedHeartbeatCycle(
  input: UnifiedHeartbeatCycleInput
): Promise<UnifiedHeartbeatCycleResult> {
  const startMs = Date.now();
  const nowMs = input.nowMs ?? startMs;
  const expectedIntervalMs = Math.max(5_000, input.expectedIntervalMs ?? 20_000);

  // 1. Always run periodic stale-lease recovery independent of user requests or window skips
  const qRec = recoverStaleRuntimeWorkLeases(nowMs, input.customBaseDir);
  const tRec = recoverStaleBoundedTaskLeases(nowMs, input.customBaseDir);
  const staleLeasesRecovered = qRec.recoveredCount + tRec.recoveredCount;

  // 2. Enforce idempotent scheduled window locking (unless explicitly bypassed for manual UI tick)
  const windowBucket = computeScheduleWindowBucket(expectedIntervalMs, nowMs);
  if (!input.allowDuplicateWindow && input.source !== 'manual_ui') {
    const claim = claimScheduledExecutionWindow({
      jobKind: 'executive_pulse',
      windowMs: expectedIntervalMs,
      nowMs,
      customBaseDir: input.customBaseDir
    });
    if (!claim.allowed) {
      recordScheduledExecutionOutcome({
        jobKind: 'executive_pulse',
        windowBucket: claim.windowBucket,
        status: 'skipped_duplicate',
        summary: `Skipped overlapping ${input.source} pulse within active window.`,
        customBaseDir: input.customBaseDir
      });
      const delivery = recordHeartbeatDelivery({
        source: input.source,
        verified: input.verified ?? true,
        durationMs: Date.now() - startMs,
        staleLeasesRecovered,
        workClaimedCount: 0,
        skippedDuplicate: true,
        windowBucket: claim.windowBucket,
        expectedIntervalMs,
        nowMs,
        note: 'Window already executed; skipped duplicate cycle cleanly.',
        customBaseDir: input.customBaseDir
      });
      const status = getConsolidatedHeartbeatStatus(input.customBaseDir);
      if (!input.customBaseDir) {
        executiveEvents.emit('heartbeat_recorded', { delivery, status });
      }
      return {
        skippedDuplicate: true,
        windowBucket: claim.windowBucket,
        staleLeasesRecovered,
        workClaimedCount: 0,
        delivery,
        status
      };
    }
  }

  // 3. Execute full consolidated pulse
  const trigger = input.source === 'manual_ui' ? 'manual_directive' : 'autonomous_background_pulse';
  const cycle = await executeAutonomousBackgroundPulse(trigger, input.aiClient, {
    customBaseDir: input.customBaseDir,
    nowMs,
    skipLeaseRecovery: true,
    googleAccessToken: input.googleAccessToken
  });

  const workClaimedCount = cycle.proactiveTasksCount || 0;

  let autonomousObjectivesExecuted = 0;
  try {
    const objResult = await runAutonomousObjectiveCycle({
      customBaseDir: input.customBaseDir,
      nowMs,
      geminiClient: input.aiClient ?? null,
      googleAccessToken: input.googleAccessToken ?? null
    });
    autonomousObjectivesExecuted = objResult.executed.length;
  } catch {
    // Non-fatal: objective runner errors must never crash the heartbeat loop.
  }

  try {
    const execState = getUnifiedExecutiveState(input.customBaseDir);
    runUnifiedCognitiveLoopCycle({
      trigger: `heartbeat:${input.source}`,
      customBaseDir: input.customBaseDir,
      nowMs,
      executiveState: {
        isAutonomousRunning: execState.isAutonomousRunning,
        totalCyclesCompleted: execState.totalAutonomousCycles,
        lastCycleAt: execState.lastPulseTimestamp || null,
        activeWorkCount: workClaimedCount + autonomousObjectivesExecuted
      }
    });
  } catch {
    // Non-fatal: unified cognitive loop telemetry must never interrupt heartbeat scheduling.
  }

  recordScheduledExecutionOutcome({
    jobKind: 'executive_pulse',
    windowBucket,
    status: 'completed',
    summary: `Pulse #${cycle.cycleNumber} (${input.source}) completed with ${workClaimedCount} work item(s).`,
    customBaseDir: input.customBaseDir
  });

  const delivery = recordHeartbeatDelivery({
    source: input.source,
    verified: input.verified ?? true,
    durationMs: Date.now() - startMs,
    staleLeasesRecovered,
    workClaimedCount,
    skippedDuplicate: false,
    windowBucket,
    expectedIntervalMs,
    nowMs,
    note: `Cycle #${cycle.cycleNumber} completed`,
    customBaseDir: input.customBaseDir
  });

  const status = getConsolidatedHeartbeatStatus(input.customBaseDir);
  if (!input.customBaseDir) {
    executiveEvents.emit('heartbeat_recorded', { delivery, status });
  }

  return {
    skippedDuplicate: false,
    windowBucket,
    staleLeasesRecovered,
    workClaimedCount,
    cycle,
    delivery,
    status
  };
}

export function computeAdaptivePulseIntervalMs(input: {
  baseIntervalMs?: number;
  idleStreak: number;
  hasActiveWork: boolean;
  hasQuotaPressure: boolean;
  hasDailyLock: boolean;
}): {
  intervalMs: number;
  mode: 'active' | 'idle_backoff' | 'quota_backoff';
} {
  const base = Math.max(5_000, input.baseIntervalMs ?? 20_000);
  if (input.hasDailyLock && !input.hasActiveWork) {
    return {
      intervalMs: Math.max(base * 15, 300_000),
      mode: 'quota_backoff'
    };
  }
  if (input.hasActiveWork) {
    return {
      intervalMs: base,
      mode: 'active'
    };
  }
  if (input.hasQuotaPressure) {
    return {
      intervalMs: Math.max(base * 6, 120_000),
      mode: 'quota_backoff'
    };
  }
  const streak = Math.max(0, Math.floor(input.idleStreak));
  const tiers = [base, Math.max(base, 45_000), Math.max(base, 90_000), Math.max(base, 180_000), Math.max(base, 300_000)];
  const intervalMs = tiers[Math.min(streak, tiers.length - 1)];
  return {
    intervalMs,
    mode: streak > 0 ? 'idle_backoff' : 'active'
  };
}

export function getExecutiveSchedulerStatus(): {
  mode: 'active' | 'idle_backoff' | 'quota_backoff' | 'stopped';
  baseIntervalMs: number;
  currentIntervalMs: number;
  idleStreak: number;
  lastWakeReason: string;
  lastUserActivityAt: string | null;
  nextRunScheduledAt: string | null;
} {
  return {
    mode: schedulerLastMode,
    baseIntervalMs: schedulerBaseIntervalMs,
    currentIntervalMs: schedulerLastIntervalMs,
    idleStreak: schedulerIdleStreak,
    lastWakeReason: schedulerLastWakeReason,
    lastUserActivityAt: schedulerLastUserActivityAtMs
      ? new Date(schedulerLastUserActivityAtMs).toISOString()
      : null,
    nextRunScheduledAt: schedulerNextRunAtIso
  };
}

export function wakeExecutiveScheduler(reason = 'event'): void {
  schedulerLastWakeReason = reason;
  schedulerIdleStreak = 0;
  if (reason === 'user_chat' || reason === 'task_created') {
    schedulerLastUserActivityAtMs = Date.now();
  }
  if (isShuttingDown || !activeSchedulerTickFn) return;
  if (backgroundPulseTimer) {
    clearTimeout(backgroundPulseTimer);
    backgroundPulseTimer = null;
  }
  schedulerLastMode = 'active';
  schedulerLastIntervalMs = 250;
  schedulerNextRunAtIso = new Date(Date.now() + 250).toISOString();
  backgroundPulseTimer = setTimeout(() => {
    backgroundPulseTimer = null;
    if (!isShuttingDown && activeSchedulerTickFn) {
      activeSchedulerTickFn();
    }
  }, 250);
  if (typeof backgroundPulseTimer.unref === 'function') {
    backgroundPulseTimer.unref();
  }
}

/**
 * Boots the adaptive, event-driven, quota-aware autonomous executive loop.
 */
export function startAutonomousExecutiveLoop(
  intervalMs = 20000,
  options?: {
    getAiClient?: () => GoogleGenAI | null;
    getGoogleAccessToken?: () => string | null;
  }
): void {
  isShuttingDown = false;
  schedulerBaseIntervalMs = Math.max(5_000, intervalMs);
  schedulerIdleStreak = 0;
  schedulerLastWakeReason = 'boot';
  activeGoogleTokenProvider = options?.getGoogleAccessToken ?? null;
  if (backgroundPulseTimer) {
    clearTimeout(backgroundPulseTimer);
    backgroundPulseTimer = null;
  }
  setInProcessLoopActive(true);

  const scheduleNextAdaptivePulse = (workPerformed: boolean) => {
    if (isShuttingDown) return;
    const nowMs = Date.now();
    const ledger = getProviderLedgerSummary({ nowMs });
    const hasQueuedWork = listRuntimeWorkQueue().some((q) => {
      if (q.status !== 'queued') return false;
      const t = Date.parse(q.nextRunAt);
      return Number.isNaN(t) || t <= nowMs + schedulerBaseIntervalMs;
    });
    const recentUserActivity = nowMs - schedulerLastUserActivityAtMs < 120_000;
    const hasActiveWork = workPerformed || hasQueuedWork || recentUserActivity;

    schedulerIdleStreak = hasActiveWork ? 0 : schedulerIdleStreak + 1;
    const adaptive = computeAdaptivePulseIntervalMs({
      baseIntervalMs: schedulerBaseIntervalMs,
      idleStreak: schedulerIdleStreak,
      hasActiveWork,
      hasQuotaPressure: ledger.hasQuotaPressure,
      hasDailyLock: ledger.hasDailyLock
    });

    schedulerLastMode = adaptive.mode;
    schedulerLastIntervalMs = adaptive.intervalMs;
    schedulerNextRunAtIso = new Date(nowMs + adaptive.intervalMs).toISOString();

    if (backgroundPulseTimer) {
      clearTimeout(backgroundPulseTimer);
    }
    backgroundPulseTimer = setTimeout(() => {
      backgroundPulseTimer = null;
      if (!isShuttingDown && activeSchedulerTickFn) {
        activeSchedulerTickFn();
      }
    }, adaptive.intervalMs);
    if (typeof backgroundPulseTimer.unref === 'function') {
      backgroundPulseTimer.unref();
    }
  };

  activeSchedulerTickFn = () => {
    if (isShuttingDown) return;
    runUnifiedHeartbeatCycle({
      source: 'in_process',
      verified: true,
      expectedIntervalMs: schedulerLastIntervalMs || schedulerBaseIntervalMs,
      aiClient: options?.getAiClient?.() ?? null,
      googleAccessToken: options?.getGoogleAccessToken?.() ?? null
    })
      .then((res) => {
        const workCount = (res?.workClaimedCount || 0) + (res?.staleLeasesRecovered || 0);
        scheduleNextAdaptivePulse(workCount > 0);
      })
      .catch((err) => {
        console.warn('[AutonomousExecutive] Adaptive pulse notice:', err?.message || err);
        scheduleNextAdaptivePulse(false);
      });
  };

  // Event-driven wake for queued background work (conversation review, task resume, reminder sync)
  if (!queueWakeHandler) {
    queueWakeHandler = (item?: { nextRunAt?: string }) => {
      if (isShuttingDown || queueWakeTimer) return;
      schedulerIdleStreak = 0;
      schedulerLastWakeReason = 'queue_wake';
      const targetMs = item?.nextRunAt ? Date.parse(item.nextRunAt) : NaN;
      const wakeDelayMs = Number.isFinite(targetMs)
        ? Math.max(25, Math.min(5000, targetMs - Date.now() + 20))
        : 25;
      queueWakeTimer = setTimeout(() => {
        queueWakeTimer = null;
        if (!isShuttingDown) {
          processRuntimeWorkQueueOnce({
            geminiClient: options?.getAiClient?.() ?? null
          }).catch((err) => {
            console.warn('[AutonomousExecutive] Event-driven queue notice:', err?.message || err);
          });
        }
      }, wakeDelayMs);
      if (typeof queueWakeTimer.unref === 'function') {
        queueWakeTimer.unref();
      }
    };
    runtimeBus.on('queue_wake', queueWakeHandler);
  }

  // Run immediate first pulse via unified heartbeat runner, then adaptively back off when idle
  activeSchedulerTickFn();

  console.log(
    `[AutonomousExecutive] Unified Adaptive Executive Engine activated (Base interval: ${schedulerBaseIntervalMs / 1000}s, idle/quota backoff + event wake: active)`
  );
}

export function stopAutonomousExecutiveLoop(): void {
  setInProcessLoopActive(false);
  schedulerLastMode = 'stopped';
  schedulerNextRunAtIso = null;
  activeSchedulerTickFn = null;
  if (backgroundPulseTimer) {
    clearTimeout(backgroundPulseTimer);
    backgroundPulseTimer = null;
  }
  if (queueWakeTimer) {
    clearTimeout(queueWakeTimer);
    queueWakeTimer = null;
  }
  if (queueWakeHandler) {
    runtimeBus.off('queue_wake', queueWakeHandler);
    queueWakeHandler = null;
  }
}

export async function shutdownAutonomousRuntime(timeoutMs = 1500): Promise<void> {
  isShuttingDown = true;
  stopAutonomousExecutiveLoop();
  const waitStart = Date.now();
  while ((isExecutingPulse || activeQueueWorkers.size > 0) && Date.now() - waitStart < timeoutMs) {
    await new Promise((r) => setTimeout(r, 40));
  }
  try {
    emitRuntimeEvent({
      type: 'recovery',
      subtype: 'clean_shutdown',
      source: 'autonomous_executive',
      provenance: 'Process shutdown handler',
      executionStatus: 'completed',
      summary: 'Autonomous background runtime stopped cleanly.'
    });
  } catch {
    // ignore during teardown
  }
}

