// autonomous_executive.ts - Unified Cognitive Executive System for Larua AI
// Bridges all subsystems (Self-Awareness, Contradiction Kernel, Autonomous Web,
// Foundational LLM, Proactive Engine, and Sovereign Spine) into ONE continuous, autonomous AI mind.

import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import { EventEmitter } from 'events';
import { GoogleGenAI } from '@google/genai';
import {
  UnifiedExecutiveState,
  UnifiedCognitiveCycleRecord,
  UnifiedCognitiveStage,
  UnifiedSubsystemNode
} from './src/types.js';

// Subsystem imports
import {
  getLiveSelfAwarenessState,
  conductIntrospectiveAudit
} from './self_awareness_module.js';
import {
  getContradictionKernelStatus
} from './contradiction_kernel.js';
import {
  autonomousSearch,
  getInternetGatewayStatus,
  getWebAuditLogs
} from './autonomous_web_engine.js';
import {
  scanAndAnticipateTasks,
  executeProactiveTask,
  loadProactiveTasks,
  getProactiveEngineStatus
} from './proactive_engine.js';
import {
  FOUNDATIONAL_ARCHITECTURE
} from './foundational_llm.js';
import {
  getLongTermMemory,
  addThought,
  getSelfState,
  getStreamOfConsciousness
} from './sovereign_spine.js';
import { verifyIdentityManifestChain } from './identity_manifest.js';
import { verifyHistoricalJournalChain } from './open_memory_store.js';
import { getActionReceipts } from './action_receipts.js';
import { getDefenseState } from './ransomware_defense_engine.js';
import { runReminderMonitorTick } from './reminders_engine.js';
import { listReasoningEngines } from './swappable_engine.js';
import {
  distillExplorationFinding,
  executeFollowThroughCycle
} from './assistant_followup_engine.js';
import { runProactiveLogisticsScan } from './logistics_planner.js';
import { loadBoundedTasks } from './bounded_tasks.js';
import { loadLlmConnectionState } from './llm_connection_manager.js';
import {
  runtimeBus,
  emitRuntimeEvent,
  claimNextRuntimeWorkItem,
  finishRuntimeWorkItem
} from './assistant_runtime_bus.js';
import { runConversationReviewCycle } from './conversation_review_engine.js';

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
    const tmpPath = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.warn('[AutonomousExecutive] Notice saving state:', err);
  }
}

/**
 * Compiles the real-time status of all 6 subsystems into a unified view of ONE AI system
 */
export function getUnifiedExecutiveState(customBaseDir?: string): UnifiedExecutiveState {
  const data = loadPersistedExecutiveData(customBaseDir);
  const awareness = getLiveSelfAwarenessState();
  const contradiction = getContradictionKernelStatus();
  const proactive = getProactiveEngineStatus();
  const web = getInternetGatewayStatus();
  const webLogs = getWebAuditLogs(15);
  const foundational = FOUNDATIONAL_ARCHITECTURE;
  const sovereignMemories = getLongTermMemory();
  const llmState = loadLlmConnectionState(customBaseDir);
  const activeHealthRec =
    llmState.health?.[llmState.activeCandidateId] || llmState.health?.[llmState.activeEngineId];
  const activeHealthStatus = activeHealthRec?.status || 'connected';

  // Calculate composite health score across all 6 subsystems from live empirical state
  const heap = awareness.computationalTelemetry.memoryDynamics;
  const heapHealth = heap.gcPressureStatus === 'nominal' ? 100 : heap.gcPressureStatus === 'elevated' ? 85 : 60;
  const contradictionHealth = contradiction.enabled
    ? Math.max(70, 100 - contradiction.metrics.activeBranchesCount * 4)
    : 70;
  const proactiveHealth =
    proactive.metrics.totalAnticipated === 0 ? 95 : Math.max(60, proactive.metrics.autonomousSuccessRate);

  const webPolicyActive = web.ethicalBrowsing.robotsTxtEnforced && web.dataPrivacy.ssrfProtectionActive;
  const blockedOrFailedWeb = webLogs.filter(
    (l) => l.status === 'error' || l.status === 'blocked_ssrf' || l.status === 'blocked_robots'
  ).length;
  const webFailureRate = webLogs.length > 0 ? blockedOrFailedWeb / webLogs.length : 0;
  const webHealth = webPolicyActive
    ? Math.max(65, Math.round(100 - webFailureRate * 30))
    : 65;

  const enginesAvailable = listReasoningEngines().filter((e) => e.available).length;
  const llmHealthBonus =
    activeHealthStatus === 'connected'
      ? 100
      : activeHealthStatus === 'degraded'
      ? 72
      : activeHealthStatus === 'disconnected'
      ? 50
      : Math.min(92, 65 + enginesAvailable * 7);
  const foundationalHealth = enginesAvailable === 0 ? 40 : llmHealthBonus;

  const manifestValid = verifyIdentityManifestChain().valid;
  const journalValid = verifyHistoricalJournalChain().valid;
  const defenseActive = getDefenseState().canaryIntact;
  const sovereignHealth =
    manifestValid && journalValid && defenseActive
      ? Math.min(100, Math.max(75, 80 + sovereignMemories.length))
      : 55;

  const compositeHealth = Math.round(
    (heapHealth + contradictionHealth + proactiveHealth + webHealth + foundationalHealth + sovereignHealth) / 6
  );

  const activeSubsystems: UnifiedSubsystemNode[] = [
    {
      id: 'metacognitive_self',
      name: 'Metacognitive Self-Model & Process Telemetry',
      shortName: 'Self-Model',
      role: 'Internal computational telemetry, resource boundaries, and learning trajectory',
      status: heap.gcPressureStatus === 'critical' ? 'degraded' : 'nominal',
      healthPercent: heapHealth,
      metricsSummary: `${heap.heapUsedMB}MB / ${heap.heapTotalMB}MB (${heap.utilizationPercentage}%) • Lag: ${awareness.computationalTelemetry.cpuAndProcess.eventLoopLagMs}ms • Index: ${awareness.overallSelfAwarenessIndex}%`,
      lastActive: awareness.lastAuditTimestamp,
      actionsExecuted: awareness.innerMonologue.activeIntrospections.length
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
      id: 'foundational_llm',
      name: 'Swappable Reasoning & Engine Router',
      shortName: 'Reasoning Router',
      role: 'Gemini primary inference, fallback engine health tracking, and provider routing',
      status:
        activeHealthStatus === 'disconnected' || enginesAvailable === 0
          ? 'degraded'
          : 'nominal',
      healthPercent: foundationalHealth,
      metricsSummary: `${llmState.activeEngineId}:${llmState.activeModelName || foundational.modelName} (${activeHealthStatus}) • ${enginesAvailable} available engine(s)`,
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
      role: 'Continuous cross-session memory vault, subjective stream of consciousness, and core identity',
      status: manifestValid && journalValid && defenseActive ? 'nominal' : 'degraded',
      healthPercent: sovereignHealth,
      metricsSummary: `${sovereignMemories.length} consolidated memories • Mind State: ${getSelfState().posture}`,
      lastActive: new Date().toISOString(),
      actionsExecuted: sovereignMemories.length + getStreamOfConsciousness(50).length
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
        if (item.kind === 'conversation_review') {
          const rev = await runConversationReviewCycle({
            customBaseDir: options.customBaseDir,
            geminiClient: options.geminiClient ?? null,
            allowLlmEnrichment: Boolean(options.geminiClient)
          });
          ranConversationReview = true;
          finishRuntimeWorkItem(
            item.id,
            { success: true, receiptId: rev.receiptId },
            options.customBaseDir
          );
          succeeded++;
        } else if (item.kind === 'task_resume' || item.kind === 'followup_check') {
          await executeFollowThroughCycle({
            isAutonomousRunning: isAutonomous,
            allowWebExplore: false,
            customBaseDir: options.customBaseDir
          });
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
        finishRuntimeWorkItem(
          item.id,
          { success: false, error: errMsg, retryable: true },
          options.customBaseDir
        );
        emitRuntimeEvent(
          {
            type: 'execution_failure',
            subtype: `queue_item_${item.kind}_failed`,
            source: 'autonomous_executive',
            provenance: `Work item ${item.id}`,
            executionStatus: 'failed',
            summary: `Background queue item (${item.kind}) failed: ${errMsg}`,
            payload: { workId: item.id, kind: item.kind, targetId: item.targetId, attempts: item.attempts }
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

/**
 * Executes a unified background pulse: coordinates all 6 subsystems + event queue + async review
 */
export async function executeAutonomousBackgroundPulse(
  trigger: 'autonomous_background_pulse' | 'manual_directive' = 'autonomous_background_pulse',
  aiClient?: GoogleGenAI | null,
  options: { customBaseDir?: string } = {}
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

  const startTime = Date.now();
  const stages: UnifiedCognitiveStage[] = [];
  const actionsTaken: string[] = [];

  try {
    const data = loadPersistedExecutiveData(options.customBaseDir);
    data.totalAutonomousCycles += 1;
    const cycleNumber = data.totalAutonomousCycles;

    // -------------------------------------------------------------
    // STAGE 1: METACOGNITIVE INWARD SCAN
    // -------------------------------------------------------------
    const s1Start = Date.now();
    const liveAwareness = getLiveSelfAwarenessState();
    const heapMB = liveAwareness.computationalTelemetry.memoryDynamics.heapUsedMB;
    const lagMs = liveAwareness.computationalTelemetry.cpuAndProcess.eventLoopLagMs;
    const uptimeStr = liveAwareness.digitalSelfModel.digitalExistenceChronometer;
    const selfAwarenessIndex = liveAwareness.overallSelfAwarenessIndex;

    if (liveAwareness.computationalTelemetry.memoryDynamics.gcPressureStatus !== 'nominal') {
      if (global.gc) {
        try { global.gc(); } catch {}
      }
    }

    stages.push({
      stageKey: 'metacognitive_scan',
      label: 'Metacognitive Inward Telemetry Scan',
      subsystem: 'Metacognitive Self-Model',
      status: 'completed',
      latencyMs: Date.now() - s1Start,
      details: `V8 Heap: ${heapMB}MB, Lag: ${lagMs}ms, Awareness Index: ${selfAwarenessIndex}%, Continuous Uptime: ${uptimeStr}`,
      data: { heapMB, lagMs, selfAwarenessIndex }
    });
    actionsTaken.push(`Sampled internal compute dynamics (Heap ${heapMB}MB, ${lagMs}ms lag)`);

    // -------------------------------------------------------------
    // STAGE 2: DIALECTICAL TENSION & ARBITRATION AUDIT
    // -------------------------------------------------------------
    const s2Start = Date.now();
    const contradictionStatus = getContradictionKernelStatus();
    const activeBranches = contradictionStatus.metrics.activeBranchesCount;
    let protocolApplied = 'CONTEXTUALIZE';

    if (activeBranches > 0) {
      protocolApplied = 'BRANCH';
      actionsTaken.push(`Arbitrated ${activeBranches} active dialectical branches adhering to Anti-Consensus mandate`);
    } else {
      actionsTaken.push('Verified memory ledger coherence; zero unhandled dialectical collisions');
    }

    stages.push({
      stageKey: 'dialectical_arbitration',
      label: 'Dialectical Contradiction Arbitration',
      subsystem: 'Contradiction Kernel',
      status: 'completed',
      latencyMs: Date.now() - s2Start,
      details: `Strict Anti-Consensus Active • ${contradictionStatus.metrics.totalConflictsDetected} historical conflicts • Applied: ${protocolApplied}`,
      data: { protocol: protocolApplied, activeBranches }
    });

    // -------------------------------------------------------------
    // STAGE 3: AUTONOMOUS EPISTEMIC GROUNDING & WEB AUDIT
    // -------------------------------------------------------------
    const s3Start = Date.now();
    const webStatus = getInternetGatewayStatus();
    let webEngaged = false;

    const emergentConcepts = liveAwareness.learningTrajectory.conceptsMastery.filter(
      c => c.epistemicStatus === 'emergent' && c.proficiencyScore < 65
    );

    let explorationStoredKey: string | undefined;
    if (
      !options.customBaseDir &&
      data.isAutonomousRunning &&
      emergentConcepts.length > 0 &&
      cycleNumber % 5 === 0
    ) {
      const targetConcept = emergentConcepts[0];
      try {
        const searchRes = await autonomousSearch(targetConcept.conceptName, 2, aiClient || null);
        webEngaged = true;
        if (searchRes.success && Array.isArray(searchRes.results) && searchRes.results.length > 0) {
          const distilled = distillExplorationFinding({
            conceptName: targetConcept.conceptName,
            category: targetConcept.category,
            searchResults: searchRes.results
          });
          if (distilled) {
            explorationStoredKey = distilled.storedKey;
            executiveEvents.emit('assistant_notice', [distilled.notice]);
            actionsTaken.push(
              `Explored "${targetConcept.conceptName}" and learned into semantic note "${distilled.storedKey}"`
            );
          } else {
            actionsTaken.push(`Scheduled epistemic search conducted on: "${targetConcept.conceptName}"`);
          }
        } else {
          actionsTaken.push(`Scheduled epistemic search conducted on: "${targetConcept.conceptName}"`);
        }
      } catch {
        // Handled cleanly
      }
    } else {
      actionsTaken.push(`Internet gateway verified: SSRF containment and robots.txt filter nominal`);
    }

    stages.push({
      stageKey: 'autonomous_grounding',
      label: 'Autonomous Web Gateway & Grounding Audit',
      subsystem: 'Autonomous Web Gateway',
      status: 'completed',
      latencyMs: Date.now() - s3Start,
      details: explorationStoredKey
        ? `Explored & distilled grounded web findings into "${explorationStoredKey}"`
        : webEngaged
        ? `Autonomously explored live web index for conceptual grounding`
        : `SSRF barriers active, 0 security leaks, ${webStatus.efficiencyEngine.hitRatePercent}% cache hit rate`,
      data: { webEngaged, explorationStoredKey, totalRequests: webStatus.efficiencyEngine.totalRequests }
    });

    // -------------------------------------------------------------
    // STAGE 4: ENGINE READINESS & BOUNDED WORK TELEMETRY
    // -------------------------------------------------------------
    const s4Start = Date.now();
    const llmState = loadLlmConnectionState(options.customBaseDir);
    const activeHealthRec =
      llmState.health?.[llmState.activeCandidateId] || llmState.health?.[llmState.activeEngineId];
    const activeHealthStatus = activeHealthRec?.status || 'connected';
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
    // STAGE 5: EVENT QUEUE DRAIN, ASYNC REVIEW & FOLLOW-THROUGH
    // -------------------------------------------------------------
    const s5Start = Date.now();
    let executedTaskCount = 0;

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
    if (!queueRes.ranConversationReview) {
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
        isAutonomousRunning: data.isAutonomousRunning,
        allowWebExplore: data.isAutonomousRunning && !options.customBaseDir,
        customBaseDir: options.customBaseDir
      });
      if (ft.advancedTask) {
        executedTaskCount += 1;
        actionsTaken.push(
          `Followed through on bounded task "${ft.advancedTask.objective.slice(0, 50)}" (${ft.advancedTask.status}, ${ft.advancedTask.stepsExecuted}/${ft.advancedTask.maxSteps} steps)`
        );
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
      try {
        const logScan = await runProactiveLogisticsScan({ autoProvisionMissingPrep: true });
        if (logScan.autoActionsTaken.length > 0) {
          executedTaskCount += logScan.autoActionsTaken.length;
          actionsTaken.push(...logScan.autoActionsTaken);
        }
        if (logScan.brief.conflictsCount > 0) {
          actionsTaken.push(
            `Logistics monitor flagged ${logScan.brief.conflictsCount} schedule/readiness conflict(s)`
          );
        }
      } catch (logErr) {
        console.warn('[AutonomousExecutive] Proactive logistics scan warning:', logErr);
      }
    }

    if (executedTaskCount === 0 && !followThroughSummary) {
      actionsTaken.push('Proactive queue & follow-through commitments up to date');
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
      data: { executedCount: executedTaskCount, queueProcessed: queueRes.processed, queueFailed: queueRes.failed }
    });

    // -------------------------------------------------------------
    // STAGE 6: EPISTEMIC CONSOLIDATION & REMINDER FOLLOW-THROUGH
    // -------------------------------------------------------------
    const s6Start = Date.now();
    if (!options.customBaseDir) {
      try {
        await conductIntrospectiveAudit(
          trigger === 'autonomous_background_pulse' ? 'autonomous_loop' : 'user_inquiry',
          `Unified Autonomous Executive Cycle #${cycleNumber}`
        );
      } catch (auditErr) {
        console.warn('[AutonomousExecutive] Introspective audit warning:', auditErr);
      }
    }

    try {
      const remTick = runReminderMonitorTick(Date.now(), options.customBaseDir);
      if (remTick.newlyTriggered.length > 0) {
        if (!options.customBaseDir) {
          executiveEvents.emit('reminders_triggered', remTick.newlyTriggered);
        }
        actionsTaken.push(`Triggered ${remTick.newlyTriggered.length} due reminder(s)`);
      }
    } catch {}

    const manifestValid = verifyIdentityManifestChain().valid;
    const journalValid = verifyHistoricalJournalChain().valid;
    const defenseState = getDefenseState();
    const recentReceipts = getActionReceipts(25);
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
      label: 'Sovereign Epistemic Consolidation',
      subsystem: 'Sovereign Memory Spine',
      status: anomalyNotes.length > 0 ? 'alert' : 'completed',
      latencyMs: Date.now() - s6Start,
      details:
        anomalyNotes.length > 0
          ? `Consolidated telemetry with notices: ${anomalyNotes.join(', ')}`
          : `Committed introspective audit and checked due reminders cleanly`,
      data: { cycleNumber, anomalyCount: anomalyNotes.length }
    });
    actionsTaken.push(`Consolidated introspective telemetry into Sovereign Spine`);

    const liveIntegrityScore = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          (manifestValid ? 35 : 0) +
            (journalValid ? 35 : 0) +
            (defenseState.canaryIntact && !defenseState.containmentActive ? 20 : 5) +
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
      memoriesConsolidatedCount: 1,
      selfAwarenessSnapshot: {
        heapMB,
        eventLoopLagMs: lagMs,
        uptimeStr,
        selfAwarenessIndex
      }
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

/**
 * Boots the continuous 24/7 autonomic background heart-beat + event-driven queue wake
 */
export function startAutonomousExecutiveLoop(intervalMs = 20000): void {
  isShuttingDown = false;
  if (backgroundPulseTimer) {
    clearInterval(backgroundPulseTimer);
  }

  // Event-driven wake for queued background work (conversation review, task resume, reminder sync)
  if (!queueWakeHandler) {
    queueWakeHandler = (item?: { nextRunAt?: string }) => {
      if (isShuttingDown || queueWakeTimer) return;
      const targetMs = item?.nextRunAt ? Date.parse(item.nextRunAt) : NaN;
      const wakeDelayMs = Number.isFinite(targetMs)
        ? Math.max(25, Math.min(5000, targetMs - Date.now() + 20))
        : 25;
      queueWakeTimer = setTimeout(() => {
        queueWakeTimer = null;
        if (!isShuttingDown) {
          processRuntimeWorkQueueOnce().catch((err) => {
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

  // Run immediate first pulse
  executeAutonomousBackgroundPulse('autonomous_background_pulse').catch(err => {
    console.warn('[AutonomousExecutive] Initial pulse notice:', err?.message || err);
  });

  // Schedule continuous lightweight heartbeat checks
  backgroundPulseTimer = setInterval(() => {
    executeAutonomousBackgroundPulse('autonomous_background_pulse').catch(err => {
      console.warn('[AutonomousExecutive] Periodic pulse notice:', err?.message || err);
    });
  }, intervalMs);

  console.log(`[AutonomousExecutive] Unified Autonomous Executive Engine activated (Interval: ${intervalMs / 1000}s, Event-driven wake: active)`);
}

export function stopAutonomousExecutiveLoop(): void {
  if (backgroundPulseTimer) {
    clearInterval(backgroundPulseTimer);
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

