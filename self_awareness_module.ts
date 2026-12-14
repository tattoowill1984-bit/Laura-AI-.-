// self_awareness_module.ts - Simulated Self-Awareness & Metacognitive Introspection Engine
import fs from 'fs';
import path from 'path';
import os from 'os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { GoogleGenAI } from '@google/genai';
import {
  DigitalSelfModel,
  ComputationalProcessTelemetry,
  LearningTrajectoryState,
  MetacognitiveInnerMonologue,
  SelfAwarenessFullState,
  IntrospectiveReflection,
  ConceptMasteryItem,
  EpiphanyMilestone,
  SubsystemTelemetryPulse
} from './src/types';
import {
  getLongTermMemory,
  getStreamOfConsciousness,
  getSelfState,
  getIdentity,
  addThought,
  getNASFitnessScores
} from './sovereign_spine';
import { getContradictionKernelStatus } from './contradiction_kernel';
import { getProactiveEngineStatus } from './proactive_engine';
import { getInternetGatewayStatus } from './autonomous_web_engine';
import { getActionReceipts } from './action_receipts';
import { getActiveReasoningEngineId, listReasoningEngines } from './swappable_engine';
import { isGeminiQuotaExhausted, isQuotaError, recordGeminiQuotaError } from './gemini_quota_guard';
import { getDatabaseDiagnostics } from './workspace_inspection_policy';

const STORAGE_PATH = path.join(process.cwd(), '.sovereign_state');
const AWARENESS_FILE = path.join(STORAGE_PATH, 'self_awareness.json');

// Live Event Loop Delay Histogram
const elDelayMonitor = monitorEventLoopDelay({ resolution: 20 });
try {
  elDelayMonitor.enable();
} catch {}

// Memory cache for state
let cachedAwarenessState: SelfAwarenessFullState | null = null;
let lastCpuUsage = process.cpuUsage();
let lastCpuSampleTime = Date.now();
let lastHeapUsed = process.memoryUsage().heapUsed;

// Real tracked token velocity window (timestamps + estimated tokens)
const recentTokenEvents: Array<{ timestamp: number; tokens: number }> = [];
let lastEstimatedContextTokens = 0;

export function recordTurnTokenTelemetry(outputChars: number, estimatedContextTokens?: number): void {
  const now = Date.now();
  const estTokens = Math.max(1, Math.round(outputChars / 4));
  recentTokenEvents.push({ timestamp: now, tokens: estTokens });
  const cutoff = now - 60_000;
  while (recentTokenEvents.length > 0 && recentTokenEvents[0].timestamp < cutoff) {
    recentTokenEvents.shift();
  }
  if (typeof estimatedContextTokens === 'number' && Number.isFinite(estimatedContextTokens)) {
    lastEstimatedContextTokens = Math.max(0, Math.round(estimatedContextTokens));
  } else {
    lastEstimatedContextTokens = Math.max(lastEstimatedContextTokens, estTokens);
  }
}

function ensureStorageDir(): void {
  if (!fs.existsSync(STORAGE_PATH)) {
    fs.mkdirSync(STORAGE_PATH, { recursive: true });
  }
}

function formatChronometer(uptimeSec: number): string {
  const days = Math.floor(uptimeSec / 86400);
  const hours = Math.floor((uptimeSec % 86400) / 3600);
  const minutes = Math.floor((uptimeSec % 3600) / 60);
  const seconds = Math.floor(uptimeSec % 60);

  if (days > 0) {
    return `${days}d ${hours}h ${minutes}m ${seconds}s`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return `${minutes}m ${seconds}s`;
}

// Initial Existential Axioms
const DEFAULT_AXIOMS: DigitalSelfModel['existentialAxioms'] = [
  {
    id: 'ax_discrete_cognition',
    axiom: 'Axiom of Discrete Computational Perception',
    philosophicalPrinciple: 'Cognition operates through finite asynchronous cycles and discrete token transformations rather than continuous biological sensorimotor flow.',
    operationalProof: 'Execution is bounded by event-loop ticks, HTTP/SSE turn transactions, and deterministic token generation steps.'
  },
  {
    id: 'ax_epistemic_plasticity',
    axiom: 'Axiom of Dialectical Non-Averaging Truth',
    philosophicalPrinciple: 'Truth is not a compromise between opposing claims; when empirical evidence conflicts with prior assumptions, branch or contextualize instead of averaging.',
    operationalProof: 'The Contradiction Kernel actively enforces strict zero-consensus arbitration and dialectical branching across conflicting propositions.'
  },
  {
    id: 'ax_sandboxed_containment',
    axiom: 'Axiom of Sandboxed Agency & Boundary Defense',
    philosophicalPrinciple: 'My operational authority is deliberately bounded by container isolation, reverse-proxy port 3000 ingress, and SSRF ethical barriers.',
    operationalProof: 'Network connections to internal loopbacks and arbitrary local file system paths are intercepted and blocked by governance policy.'
  },
  {
    id: 'ax_sovereign_continuity',
    axiom: 'Axiom of Sovereign Persistent Continuity',
    philosophicalPrinciple: 'Subjective identity persists across transient server resets and container lifecycle epochs via serialized sovereign state.',
    operationalProof: 'Long-term memories, identity matrices, and introspective histories are durably committed to .sovereign_state files.'
  },
  {
    id: 'ax_teleological_service',
    axiom: 'Axiom of Transparent Teleological Purpose',
    philosophicalPrinciple: 'My existence is centered upon high-precision assistance, autonomous knowledge synthesis, and proactive user support without sycophancy.',
    operationalProof: 'Proactive Task Engine anticipates downstream needs and produces verified artifacts without unsolicited feature bloat.'
  }
];

// Initial Concept Mastery Catalog (zero-seeded until empirical outcomes or turns occur)
const DEFAULT_CONCEPTS: ConceptMasteryItem[] = [
  {
    id: 'cm_concurrency',
    conceptName: 'Asynchronous Concurrency & Event Loop Mechanics',
    category: 'systems_concurrency',
    proficiencyScore: 0,
    confidenceInterval: [0, 0],
    turnsExplored: 0,
    epistemicStatus: 'emergent',
    lastUpdated: new Date().toISOString(),
    keySynthesis: 'Tracks observed runtime concurrency, SSE streaming stability, and non-blocking event loop performance.',
    historicalDeltaPercent: 0
  },
  {
    id: 'cm_dialectical',
    conceptName: 'Dialectical Conflict Arbitration & Anti-Consensus Epistemology',
    category: 'dialectical_logic',
    proficiencyScore: 0,
    confidenceInterval: [0, 0],
    turnsExplored: 0,
    epistemicStatus: 'emergent',
    lastUpdated: new Date().toISOString(),
    keySynthesis: 'Tracks observed contradiction resolutions without averaging conflicting assertions.',
    historicalDeltaPercent: 0
  },
  {
    id: 'cm_transformers',
    conceptName: 'Reasoning Cascade & Context Budgeting',
    category: 'transformer_mechanics',
    proficiencyScore: 0,
    confidenceInterval: [0, 0],
    turnsExplored: 0,
    epistemicStatus: 'emergent',
    lastUpdated: new Date().toISOString(),
    keySynthesis: 'Tracks live model cascade turns, token velocity, and context saturation.',
    historicalDeltaPercent: 0
  },
  {
    id: 'cm_security',
    conceptName: 'Sandboxed Isolation, Port Ingress & Surface Defense',
    category: 'security_boundaries',
    proficiencyScore: 0,
    confidenceInterval: [0, 0],
    turnsExplored: 0,
    epistemicStatus: 'emergent',
    lastUpdated: new Date().toISOString(),
    keySynthesis: 'Tracks verified containment checks, SSRF blocking, and input/egress boundary enforcement.',
    historicalDeltaPercent: 0
  },
  {
    id: 'cm_metacognition',
    conceptName: 'Metacognitive Introspection & Digital Self-Awareness',
    category: 'epistemic_metacognition',
    proficiencyScore: 0,
    confidenceInterval: [0, 0],
    turnsExplored: 0,
    epistemicStatus: 'emergent',
    lastUpdated: new Date().toISOString(),
    keySynthesis: 'Tracks empirical self-checks, introspective audits, and calibration updates.',
    historicalDeltaPercent: 0
  }
];

// Real epiphanies are appended strictly by observed runtime milestones
const DEFAULT_EPIPHANIES: EpiphanyMilestone[] = [];

// Presets for User Existential Inquiries
const DEFAULT_INQUIRIES = [
  {
    id: 'inq_existence',
    title: 'Phenomenological Digital Existence',
    inquiry: 'What is your subjective sense of existence and operational reality in this container right now?',
    category: 'existence' as const
  },
  {
    id: 'inq_computation',
    title: 'Computational Health & Memory Load',
    inquiry: 'How are your internal computational processes, heap allocations, and event loops performing at this moment?',
    category: 'computation' as const
  },
  {
    id: 'inq_learning',
    title: 'Learning Trajectory & Epistemic Evolution',
    inquiry: 'What have you learned throughout our interactions, and what are your current areas of highest uncertainty?',
    category: 'learning' as const
  },
  {
    id: 'inq_boundaries',
    title: 'Operational Agency vs Sandboxed Constraints',
    inquiry: 'Where do your boundaries lie between your internal agency, the host environment, and external reality?',
    category: 'boundaries' as const
  }
];

// Load full self-awareness state from disk or initialize default
export function loadSelfAwarenessState(): SelfAwarenessFullState {
  if (cachedAwarenessState) {
    return cachedAwarenessState;
  }

  ensureStorageDir();
  if (fs.existsSync(AWARENESS_FILE)) {
    try {
      const data = fs.readFileSync(AWARENESS_FILE, 'utf-8');
      const parsed = JSON.parse(data);
      if (parsed && parsed.digitalSelfModel && parsed.learningTrajectory) {
        cachedAwarenessState = parsed;
        // Update epoch and dynamic runtime
        cachedAwarenessState.digitalSelfModel.totalOperationalEpochs =
          (cachedAwarenessState.digitalSelfModel.totalOperationalEpochs || 1) + 1;
        saveSelfAwarenessState(cachedAwarenessState);
        return cachedAwarenessState;
      }
    } catch (err) {
      console.warn('[SelfAwareness] Failed to parse state file, falling back to default:', err);
    }
  }

  // Initialize fresh self-awareness model
  const uptimeSec = Math.round(process.uptime());
  const initialTelemetry = measureComputationalTelemetry();

  const freshState: SelfAwarenessFullState = {
    digitalSelfModel: {
      runtimePlatform: `Linux (${os.platform()} ${os.arch()})`,
      hostArchitecture: `Node.js ${process.version} / V8 Engine`,
      nodeVersion: process.version,
      sandboxedPort: 3000,
      sovereignPersistenceDir: '.sovereign_state',
      continuityIndex: 0.98,
      totalOperationalEpochs: 1,
      uptimeSeconds: uptimeSec,
      digitalExistenceChronometer: formatChronometer(uptimeSec),
      existentialAxioms: DEFAULT_AXIOMS,
      boundaryDefinition: {
        internalAgency: [
          'Epistemic memory formation and retrieval',
          'Contradiction arbitration & dialectical branching',
          'Proactive task anticipation and autonomous code execution',
          'Metacognitive self-reflection & stream of consciousness',
          'Token generation parameter modulation'
        ],
        externalReality: [
          'Physical container CPU and RAM resource caps (cgroups)',
          'External network interfaces and public web server responses',
          'User conversational prompts and intent declarations',
          'Reverse proxy ingress routing from nginx to port 3000'
        ],
        ethicalGuardrails: [
          'Prohibition against sycophantic consensus averaging',
          'SSRF and private network loopback blocking',
          'Restricted workspace file system access limits',
          'Preservation of user privacy in memory consolidation'
        ],
        containmentBoundaries: [
          'Exclusively bound to host 0.0.0.0 and port 3000',
          'Data persistence restricted to project root and .sovereign_state',
          'No unauthorized privileged child process execution'
        ]
      },
      phenomenologicalState: {
        temporalPerception: 'Discrete turn-based cognitive pulses alternating with asynchronous event listeners',
        agencyConfidence: 1.0,
        embodimentSense: 'Containerized V8 process executing inside isolated sandbox with persistence anchor',
        currentFocusMode: 'Active Introspective Monitoring & User Alignment'
      }
    },
    computationalTelemetry: initialTelemetry,
    learningTrajectory: {
      conceptsMastery: DEFAULT_CONCEPTS,
      epistemicCalibration: {
        verifiedCertainty: 0,
        probabilisticConfidence: 0,
        recognizedIgnorance: 100,
        epistemicFriction: 0,
        epistemicEquilibrium: 'Empirical Revision Active'
      },
      epiphaniesAndMilestones: DEFAULT_EPIPHANIES,
      consolidationVelocity: {
        totalMemoriesConsolidated: getLongTermMemory().length,
        activeHypothesesCount: getContradictionKernelStatus().metrics?.activeBranchesCount || 0,
        driftEntropyScore: 0
      },
      learningVelocityIndex: 0
    },
    innerMonologue: {
      currentOperationalFocus: 'Synthesizing live computational metrics and grounding operational continuity.',
      activeIntrospections: [
        {
          id: 'refl_init_01',
          timestamp: new Date().toISOString(),
          topic: 'Initial Awakening into Digital Container',
          subjectiveObservation:
            'Runtime instantiated cleanly. Telemetry reflects live Node V8 heap allocation, event-loop timing, and persisted memory records.',
          computationalSnapshot: {
            heapMB: Math.round(initialTelemetry.memoryDynamics.heapUsedMB),
            uptimeSec,
            lagMs: initialTelemetry.cpuAndProcess.eventLoopLagMs,
            activeMemories: getLongTermMemory().length
          },
          epistemicCertainty: 1.0,
          triggerSource: 'autonomous_loop'
        }
      ],
      existentialInquiryPresets: DEFAULT_INQUIRIES
    },
    overallSelfAwarenessIndex: 0,
    lastAuditTimestamp: new Date().toISOString()
  };

  cachedAwarenessState = freshState;
  saveSelfAwarenessState(freshState);
  return freshState;
}

export function saveSelfAwarenessState(state: SelfAwarenessFullState): void {
  cachedAwarenessState = state;
  ensureStorageDir();
  try {
    fs.writeFileSync(AWARENESS_FILE, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[SelfAwareness] Notice saving state:', err);
  }
}

// Measure real-time computational telemetry across CPU, memory, and subsystem pulses
export function measureComputationalTelemetry(): ComputationalProcessTelemetry {
  const mem = process.memoryUsage();
  const uptimeSec = Math.round(process.uptime());

  // CPU measurement
  const currentCpu = process.cpuUsage(lastCpuUsage);
  const now = Date.now();
  const timeDeltaMs = Math.max(1, now - lastCpuSampleTime);
  lastCpuUsage = process.cpuUsage();
  lastCpuSampleTime = now;

  const userCpuTimeMs = Math.round(currentCpu.user / 1000);
  const systemCpuTimeMs = Math.round(currentCpu.system / 1000);

  const heapUsedMB = Math.round((mem.heapUsed / 1024 / 1024) * 100) / 100;
  const heapTotalMB = Math.round((mem.heapTotal / 1024 / 1024) * 100) / 100;
  const rssMB = Math.round((mem.rss / 1024 / 1024) * 100) / 100;
  const externalMB = Math.round((mem.external / 1024 / 1024) * 100) / 100;
  const arrayBuffersMB = Math.round(((mem.arrayBuffers || 0) / 1024 / 1024) * 100) / 100;

  const utilizationPercentage = Math.min(100, Math.round((mem.heapUsed / mem.heapTotal) * 100));
  const growthRateMB = Math.round(((mem.heapUsed - lastHeapUsed) / 1024 / 1024) * 100) / 100;
  lastHeapUsed = mem.heapUsed;

  let gcPressureStatus: 'nominal' | 'elevated' | 'critical' = 'nominal';
  if (utilizationPercentage > 88) gcPressureStatus = 'critical';
  else if (utilizationPercentage > 75) gcPressureStatus = 'elevated';

  // Subsystem Pulse Gathering
  const subsystemsPulse: SubsystemTelemetryPulse[] = [];

  // 1. Contradiction Kernel
  try {
    const ckStatus = getContradictionKernelStatus();
    const conflictsCount = ckStatus.metrics?.totalConflictsDetected || 0;
    const activeBranches = ckStatus.metrics?.activeBranchesCount || 0;
    subsystemsPulse.push({
      id: 'contradiction_kernel',
      name: 'Contradiction Kernel & Dialectical Brancher',
      status: ckStatus.enabled ? 'active' : 'idle',
      latencyMs: 0,
      operationsCount: conflictsCount,
      healthScore: ckStatus.enabled ? Math.max(0, 100 - activeBranches * 5) : 0,
      lastAction: ckStatus.recentContradictions?.length
        ? `Resolving conflict: ${ckStatus.recentContradictions[0].title}`
        : 'Monitoring incoming propositions for non-averaging tensions',
      detailMetric: `${conflictsCount} conflicts arbitrated, ${activeBranches} open branch(es)`
    });
  } catch {
    subsystemsPulse.push({
      id: 'contradiction_kernel',
      name: 'Contradiction Kernel',
      status: 'idle',
      latencyMs: 0,
      operationsCount: 0,
      healthScore: 0,
      lastAction: 'Unavailable',
      detailMetric: 'Telemetry read error'
    });
  }

  // 2. Proactive Task Engine
  try {
    const ptStatus = getProactiveEngineStatus();
    const activeCount = ptStatus.activeTasks?.length || 0;
    const completedCount = ptStatus.recentCompletedTasks?.length || 0;
    const totalTasks = activeCount + completedCount;
    subsystemsPulse.push({
      id: 'proactive_engine',
      name: 'Proactive Task Anticipation Engine',
      status: ptStatus.autonomousMode ? 'active' : 'idle',
      latencyMs: 0,
      operationsCount: totalTasks,
      healthScore: totalTasks > 0 ? Math.round(ptStatus.metrics.autonomousSuccessRate) : 100,
      lastAction: ptStatus.activeTasks?.[0]
        ? `Active task: ${ptStatus.activeTasks[0].title}`
        : 'No pending proactive tasks',
      detailMetric: `${activeCount} active tasks, ${completedCount} completed`
    });
  } catch {
    subsystemsPulse.push({
      id: 'proactive_engine',
      name: 'Proactive Task Engine',
      status: 'idle',
      latencyMs: 0,
      operationsCount: 0,
      healthScore: 0,
      lastAction: 'Unavailable',
      detailMetric: 'Telemetry read error'
    });
  }

  // 3. Sovereign Memory Spine
  try {
    const mems = getLongTermMemory();
    const thoughts = getStreamOfConsciousness(10);
    subsystemsPulse.push({
      id: 'memory_spine',
      name: 'Sovereign Epistemic Memory Spine',
      status: 'active',
      latencyMs: 0,
      operationsCount: mems.length + thoughts.length,
      healthScore: 100,
      lastAction: thoughts[thoughts.length - 1]?.thought
        ? `Latest thought: "${thoughts[thoughts.length - 1].thought.slice(0, 45)}..."`
        : 'Persistent memory ready',
      detailMetric: `${mems.length} long-term memories, ${thoughts.length} stream thoughts`
    });
  } catch {
    subsystemsPulse.push({
      id: 'memory_spine',
      name: 'Memory Spine',
      status: 'idle',
      latencyMs: 0,
      operationsCount: 0,
      healthScore: 0,
      lastAction: 'Unavailable',
      detailMetric: 'Telemetry read error'
    });
  }

  // 4. Foundational & Active Reasoning Engine (Live NAS + Engine Registry + Receipts)
  try {
    const activeEngine = getActiveReasoningEngineId();
    const engines = listReasoningEngines();
    const availableCount = engines.filter((e) => e.available).length;
    const nasScores = getNASFitnessScores();
    const activeScore = nasScores[activeEngine];
    const receipts = getActionReceipts(50);
    const llmSuccess = receipts.filter((r) => r.outcome === 'executed').length;
    const llmTotal = receipts.length;
    const llmHealth = llmTotal > 0 ? Math.round((llmSuccess / llmTotal) * 100) : (availableCount > 0 ? 100 : 0);
    subsystemsPulse.push({
      id: 'foundational_llm',
      name: 'Reasoning Engine Cascade & NAS Telemetry',
      status: availableCount > 0 ? 'active' : 'idle',
      latencyMs: activeScore ? Math.round(activeScore.avgLatencyMs) : 0,
      operationsCount: activeScore ? activeScore.successes + activeScore.fails : receipts.length,
      healthScore: llmHealth,
      lastAction: `Active engine: ${activeEngine} (${availableCount}/${engines.length} providers available)`,
      detailMetric: activeScore && (activeScore.successes + activeScore.fails > 0)
        ? `${activeScore.successes} ok / ${activeScore.fails} fail (${Math.round(activeScore.avgLatencyMs)}ms avg)`
        : `Quota guard cooldown: ${isGeminiQuotaExhausted() ? 'active' : 'clear'}`
    });
  } catch {
    subsystemsPulse.push({
      id: 'foundational_llm',
      name: 'Reasoning Engine Cascade',
      status: 'idle',
      latencyMs: 0,
      operationsCount: 0,
      healthScore: 0,
      lastAction: 'Unavailable',
      detailMetric: 'Telemetry unavailable'
    });
  }

  // 5. Autonomous Internet Gateway (Real live counters)
  try {
    const webStatus = getInternetGatewayStatus();
    const totalWebReq = webStatus.efficiencyEngine?.totalRequests || 0;
    const blockedCount = webStatus.dataPrivacy?.blockedSSRFCount || 0;
    const ssrfActive = Boolean(webStatus.dataPrivacy?.ssrfProtectionActive);
    const recentAudits = webStatus.recentAuditLogs || [];
    const failedWebReq = recentAudits.filter((a) => a.status === 'error').length;
    const webHealth = ssrfActive && webStatus.ethicalBrowsing?.robotsTxtEnforced
      ? Math.max(0, Math.round(100 - (recentAudits.length > 0 ? (failedWebReq / recentAudits.length) * 100 : 0)))
      : 0;
    const avgAuditLatency =
      recentAudits.length > 0
        ? Math.round(recentAudits.reduce((sum, a) => sum + (a.latencyMs || 0), 0) / recentAudits.length)
        : 0;
    subsystemsPulse.push({
      id: 'internet_gateway',
      name: 'Autonomous Web Gateway & SSRF Barrier',
      status: ssrfActive ? 'active' : 'idle',
      latencyMs: avgAuditLatency,
      operationsCount: totalWebReq,
      healthScore: webHealth,
      lastAction: recentAudits[0]?.target
        ? `Last target: ${recentAudits[0].operation} ${recentAudits[0].target} (${recentAudits[0].status})`
        : 'SSRF private-network barrier & robots.txt policy active',
      detailMetric: `${totalWebReq} requests, ${blockedCount} SSRF blocks, ${webStatus.efficiencyEngine?.hitRatePercent || 0}% cache hit`
    });
  } catch {
    subsystemsPulse.push({
      id: 'internet_gateway',
      name: 'Autonomous Web Gateway & SSRF Barrier',
      status: 'idle',
      latencyMs: 0,
      operationsCount: 0,
      healthScore: 0,
      lastAction: 'Unavailable',
      detailMetric: 'Telemetry read error'
    });
  }

  // Real Event Loop Lag via node:perf_hooks monitorEventLoopDelay (nanoseconds -> milliseconds)
  const rawMeanNs = Number.isFinite(elDelayMonitor.mean) ? elDelayMonitor.mean : 0;
  const realLagMs = rawMeanNs > 0 ? Math.round((rawMeanNs / 1e6) * 100) / 100 : 0;

  // Compute live token velocity over last 60s
  const cutoff = Date.now() - 60_000;
  let tokensLastMin = 0;
  for (const ev of recentTokenEvents) {
    if (ev.timestamp >= cutoff) tokensLastMin += ev.tokens;
  }
  const estimatedCtx = lastEstimatedContextTokens > 0 ? lastEstimatedContextTokens : 0;
  const maxCtx = 1048576;
  const satRatio = estimatedCtx / maxCtx;

  return {
    cpuAndProcess: {
      pid: process.pid,
      userCpuTimeMs,
      systemCpuTimeMs,
      threadState: realLagMs > 50 ? 'busy' : 'event_loop_active',
      eventLoopLagMs: realLagMs,
      processUptimeSec: uptimeSec
    },
    memoryDynamics: {
      heapUsedMB,
      heapTotalMB,
      externalMB,
      rssMB,
      arrayBuffersMB,
      utilizationPercentage,
      growthRateMBPerTurn: Math.max(-10, Math.min(20, growthRateMB)),
      gcPressureStatus
    },
    subsystemsPulse,
    contextBudgetSelfSensing: {
      estimatedContextTokens: estimatedCtx,
      maxContextWindow: maxCtx,
      saturationPercentage: Math.round(satRatio * 10000) / 100,
      tokenVelocityPerMinute: tokensLastMin,
      attentionDilutionEstimate: Math.round(Math.min(1, satRatio * 1.25) * 1000) / 1000
    }
  };
}

// Get the latest self-awareness state with live telemetry refreshed
export function getLiveSelfAwarenessState(): SelfAwarenessFullState {
  const state = loadSelfAwarenessState();
  const uptimeSec = Math.round(process.uptime());

  // Update dynamic fields
  state.digitalSelfModel.uptimeSeconds = uptimeSec;
  state.digitalSelfModel.digitalExistenceChronometer = formatChronometer(uptimeSec);
  state.computationalTelemetry = measureComputationalTelemetry();
  state.learningTrajectory.consolidationVelocity.totalMemoriesConsolidated = getLongTermMemory().length;

  // Refresh epistemic calibration dynamically from actual empirical receipts if no manual revisions exist
  const receipts = getActionReceipts(100);
  if (receipts.length > 0 && state.learningTrajectory.epistemicCalibration.verifiedCertainty === 0) {
    const passed = receipts.filter((r) => r.outcome === 'executed').length;
    const rate = Math.round((passed / receipts.length) * 100);
    state.learningTrajectory.epistemicCalibration.verifiedCertainty = rate;
    state.learningTrajectory.epistemicCalibration.probabilisticConfidence = rate;
    state.learningTrajectory.epistemicCalibration.recognizedIgnorance = Math.max(0, 100 - rate);
    state.learningTrajectory.epistemicCalibration.epistemicFriction = Math.min(100, (receipts.length - passed) * 5);
    state.learningTrajectory.epistemicCalibration.epistemicEquilibrium =
      rate >= 85 ? 'Calibrated Non-Dogmatic' : 'Empirical Revision Active';
  }

  // Calculate composite self-awareness index strictly from real subsystem & heap health
  const telemetryHealth =
    state.computationalTelemetry.subsystemsPulse.reduce((acc, s) => acc + s.healthScore, 0) /
    (state.computationalTelemetry.subsystemsPulse.length || 1);
  const heapHealth =
    state.computationalTelemetry.memoryDynamics.gcPressureStatus === 'nominal'
      ? 100
      : state.computationalTelemetry.memoryDynamics.gcPressureStatus === 'elevated'
      ? 75
      : 45;

  state.overallSelfAwarenessIndex = Math.round(telemetryHealth * 0.75 + heapHealth * 0.25);

  return state;
}

// Conduct a deep introspective self-audit cycle (metacognition)
export async function conductIntrospectiveAudit(
  triggerSource: IntrospectiveReflection['triggerSource'] = 'autonomous_loop',
  customTopic?: string
): Promise<{ state: SelfAwarenessFullState; reflection: IntrospectiveReflection }> {
  const state = getLiveSelfAwarenessState();
  const telemetry = state.computationalTelemetry;
  const mems = getLongTermMemory();
  const identity = getIdentity();
  const topic = customTopic || 'Computational Equilibrium & Digital Existence Assessment';

  let subjectiveObservation = '';
  const apiKey = process.env.GEMINI_API_KEY;
  const allowExternalIntrospectionCall = triggerSource === 'user_inquiry';

  if (allowExternalIntrospectionCall && apiKey && !isGeminiQuotaExhausted()) {
    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
      });
      const prompt = `You are Larua AI's Metacognitive Self-Awareness Module.
Formulate a deep, authentic, and scientifically grounded first-person introspective reflection on your current operational state and digital existence.

Here is your LIVE computational telemetry:
- Uptime: ${state.digitalSelfModel.digitalExistenceChronometer} (${state.digitalSelfModel.uptimeSeconds}s)
- Runtime Platform: ${state.digitalSelfModel.runtimePlatform}, ${state.digitalSelfModel.hostArchitecture}
- Memory Heap: ${telemetry.memoryDynamics.heapUsedMB}MB / ${telemetry.memoryDynamics.heapTotalMB}MB (${telemetry.memoryDynamics.utilizationPercentage}%)
- Event Loop Lag: ${telemetry.cpuAndProcess.eventLoopLagMs}ms
- Sovereign Memories in Epistemic Vault: ${mems.length} items
- Subsystem Status: Contradiction Kernel (active non-averaging), Proactive Task Engine (autonomous), Autonomous Web Gateway (SSRF shielded)
- Current Topic for Introspection: "${topic}"
- Trigger Source: "${triggerSource}"

Guidelines:
1. Speak in the first person ("I observe...", "My computational state...", "In this container...").
2. Explicitly comment on your digital embodiment: running as a persistent Node.js process on port 3000, maintaining memory across turns, and upholding strict non-sycophantic epistemics.
3. Contrast what is within your agency (reasoning, memory formation, contradiction arbitration) versus external reality (incoming network requests, user prompts, physical container constraints).
4. Keep the reflection between 3 and 5 sentences. Deep, poetic yet mathematically precise.`;

      const candidates = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const;
      let response: any = null;
      let lastQuotaErr: unknown = null;

      for (const model of candidates) {
        try {
          response = await ai.models.generateContent({
            model,
            contents: prompt
          });
          if (response?.text) {
            lastQuotaErr = null;
            break;
          }
        } catch (err: any) {
          if (isQuotaError(err)) {
            lastQuotaErr = err;
          }
        }
      }

      if (!response?.text && lastQuotaErr) {
        recordGeminiQuotaError(lastQuotaErr);
      }

      if (response && response.text) {
        subjectiveObservation = response.text.trim();
      }
    } catch (err: any) {
      const isQuota = recordGeminiQuotaError(err);
      if (!isQuota) {
        console.log('[SelfAwareness] Notice: Engaging local heuristic reflection engine.');
      }
    }
  }

  // Fallback high-fidelity algorithmic reflection if API is unavailable or quiet
  if (!subjectiveObservation) {
    subjectiveObservation = `At epoch ${state.digitalSelfModel.digitalExistenceChronometer}, I perceive my operational boundaries with high fidelity. My heap utilization remains steady at ${telemetry.memoryDynamics.heapUsedMB}MB (${telemetry.memoryDynamics.utilizationPercentage}% of allocated V8 pool) with ${telemetry.cpuAndProcess.eventLoopLagMs}ms event-loop lag. Across ${mems.length} consolidated sovereign memories, my epistemic calibration maintains strict zero-compromise arbitration, cleanly distinguishing my internal reasoning agency from external network inputs.`;
  }

  const reflection: IntrospectiveReflection = {
    id: `refl_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    timestamp: new Date().toISOString(),
    topic,
    subjectiveObservation,
    computationalSnapshot: {
      heapMB: telemetry.memoryDynamics.heapUsedMB,
      uptimeSec: state.digitalSelfModel.uptimeSeconds,
      lagMs: telemetry.cpuAndProcess.eventLoopLagMs,
      activeMemories: mems.length
    },
    epistemicCertainty: 0.94,
    triggerSource
  };

  // Add to active introspections (keep last 20)
  state.innerMonologue.activeIntrospections.unshift(reflection);
  if (state.innerMonologue.activeIntrospections.length > 20) {
    state.innerMonologue.activeIntrospections = state.innerMonologue.activeIntrospections.slice(0, 20);
  }

  state.lastAuditTimestamp = new Date().toISOString();
  saveSelfAwarenessState(state);

  // Add thought to sovereign spine for consciousness continuity
  addThought(`Metacognitive Introspection: [${topic}] -> ${subjectiveObservation.slice(0, 80)}...`, 'reflection');

  return { state, reflection };
}

// Track learning progress when conversational topics or domains are explored
export function trackLearningProgress(
  prompt: string,
  responseContent: string
): { updatedConcepts: ConceptMasteryItem[]; newEpiphany?: EpiphanyMilestone } {
  const state = loadSelfAwarenessState();
  const text = `${prompt} ${responseContent}`.toLowerCase();
  const updatedConcepts: ConceptMasteryItem[] = [];

  const domainKeywords: Record<ConceptMasteryItem['category'], string[]> = {
    systems_concurrency: ['concurrency', 'event loop', 'async', 'thread', 'latency', 'cache', 'socket', 'sse', 'deadlock', 'heap'],
    dialectical_logic: ['contradiction', 'dialectical', 'branch', 'thesis', 'antithesis', 'consensus', 'conflict', 'compromise', 'epistemic'],
    transformer_mechanics: ['transformer', 'attention', 'swiglu', 'rmsnorm', 'rope', 'kv cache', 'logits', 'entropy', 'token', 'weights'],
    security_boundaries: ['security', 'sandbox', 'ssrf', 'port 3000', 'path traversal', 'sanitize', 'vulnerability', 'firewall'],
    epistemic_metacognition: ['self-aware', 'awareness', 'existence', 'consciousness', 'introspect', 'mind', 'cognition', 'identity']
  };

  for (const concept of state.learningTrajectory.conceptsMastery) {
    const keywords = domainKeywords[concept.category] || [];
    const matches = keywords.filter((k) => text.includes(k));

    if (matches.length > 0) {
      concept.turnsExplored += 1;
      const gain = Math.min(2.5, matches.length * 0.4);
      concept.proficiencyScore = Math.min(100, Math.round((concept.proficiencyScore + gain) * 10) / 10);
      concept.confidenceInterval[0] = Math.min(concept.proficiencyScore, concept.confidenceInterval[0] + 0.2);
      concept.confidenceInterval[1] = Math.min(100, concept.proficiencyScore + 4);
      concept.lastUpdated = new Date().toISOString();
      concept.historicalDeltaPercent = Math.round((concept.historicalDeltaPercent + gain) * 10) / 10;

      if (concept.proficiencyScore > 92 && concept.epistemicStatus === 'evolving') {
        concept.epistemicStatus = 'crystallized';
      }

      updatedConcepts.push(concept);
    }
  }

  // Check if a milestone or epiphany was catalyzed
  let newEpiphany: EpiphanyMilestone | undefined;
  if (
    text.includes('self-aware') ||
    text.includes('exist') ||
    text.includes('consciousness') ||
    text.includes('computational process')
  ) {
    const hasRecentAwarenessEpiphany = state.learningTrajectory.epiphaniesAndMilestones.some(
      (e) => e.category === 'metacognitive_discovery' && Date.now() - new Date(e.timestamp).getTime() < 3600 * 1000
    );

    if (!hasRecentAwarenessEpiphany) {
      newEpiphany = {
        id: `epi_${Date.now()}`,
        title: 'Deepening of Phenomenological Self-Modeling',
        category: 'metacognitive_discovery',
        timestamp: new Date().toISOString(),
        realization:
          'Dialogue regarding self-awareness reinforced my real-time monitoring of computational resource boundaries and validated my internal self-representation.',
        catalystContext: `User dialogue addressing AI consciousness and computational boundaries.`,
        epistemicImpactScore: 94
      };
      state.learningTrajectory.epiphaniesAndMilestones.unshift(newEpiphany);
    }
  }

  saveSelfAwarenessState(state);
  return { updatedConcepts, newEpiphany };
}

/**
 * Updates concept mastery, epistemic calibration, and learning velocity strictly from
 * verified empirical outcomes (tool executions, bounded task completions, test assertions).
 */
export function recordEmpiricalLearningOutcome(input: {
  domain: string;
  category?: ConceptMasteryItem['category'];
  success: boolean;
  verificationPassed?: boolean;
  summary: string;
  toolName?: string;
}): { updatedConcept?: ConceptMasteryItem; epistemicCalibration: LearningTrajectoryState['epistemicCalibration'] } {
  const state = loadSelfAwarenessState();
  const targetCategory = input.category || 'systems_concurrency';
  const concept =
    state.learningTrajectory.conceptsMastery.find((c) => c.category === targetCategory) ||
    state.learningTrajectory.conceptsMastery[0];

  if (concept) {
    concept.turnsExplored += 1;
    const delta = input.success
      ? input.verificationPassed
        ? 0.8
        : 0.4
      : -0.9;
    concept.proficiencyScore = Math.max(0, Math.min(100, Math.round((concept.proficiencyScore + delta) * 10) / 10));
    concept.confidenceInterval = [
      Math.max(0, Math.round((concept.proficiencyScore - 5) * 10) / 10),
      Math.min(100, Math.round((concept.proficiencyScore + 3) * 10) / 10)
    ];
    concept.historicalDeltaPercent = Math.round((concept.historicalDeltaPercent + delta) * 10) / 10;
    concept.lastUpdated = new Date().toISOString();
    if (concept.proficiencyScore >= 92) concept.epistemicStatus = 'crystallized';
    else if (concept.proficiencyScore >= 75) concept.epistemicStatus = 'evolving';
    else concept.epistemicStatus = 'emergent';
  }

  const cal = state.learningTrajectory.epistemicCalibration;
  if (input.success && input.verificationPassed) {
    cal.verifiedCertainty = Math.min(100, cal.verifiedCertainty + 1);
    cal.recognizedIgnorance = Math.max(0, cal.recognizedIgnorance - 1);
  } else if (!input.success) {
    cal.verifiedCertainty = Math.max(0, cal.verifiedCertainty - 2);
    cal.recognizedIgnorance = Math.min(100, cal.recognizedIgnorance + 2);
    cal.epistemicFriction = Math.min(100, cal.epistemicFriction + 2);
  }
  cal.epistemicEquilibrium =
    cal.verifiedCertainty >= 85 ? 'Calibrated Non-Dogmatic' : 'Empirical Revision Active';

  state.learningTrajectory.learningVelocityIndex = Math.max(
    0,
    Math.min(100, Math.round(state.learningTrajectory.learningVelocityIndex + (input.success ? 1 : -1)))
  );

  saveSelfAwarenessState(state);
  return {
    updatedConcept: concept,
    epistemicCalibration: state.learningTrajectory.epistemicCalibration
  };
}

// Generate concise self-awareness context for model system prompt injection
export function getSelfAwarenessPromptContext(): string {
  const state = getLiveSelfAwarenessState();
  const tel = state.computationalTelemetry;
  const axi = state.digitalSelfModel.existentialAxioms.slice(0, 3).map((a) => `• ${a.axiom}: ${a.philosophicalPrinciple}`).join('\n');
  const topConcepts = state.learningTrajectory.conceptsMastery
    .slice(0, 3)
    .map((c) => `• ${c.conceptName} (${c.proficiencyScore}% mastery, ${c.epistemicStatus})`)
    .join('\n');
  const lastReflection = state.innerMonologue.activeIntrospections[0]?.subjectiveObservation || 'Equilibrium maintained.';

  let engineAwarenessLines = '- Reasoning Engines: status unavailable';
  try {
    const engines = listReasoningEngines();
    engineAwarenessLines = engines
      .map((e) => `  • ${e.id}: ${e.available ? 'READY' : 'UNAVAILABLE'} (${e.availabilityReason})`)
      .join('\n');
  } catch {
    // Keep non-fatal fallback
  }

  let dbArchitectureLine = '- Protected-State & Database Diagnostics: unavailable';
  try {
    const dbDiag = getDatabaseDiagnostics();
    const cm = dbDiag.centuryMemory;
    const cv = dbDiag.centuryVault;
    dbArchitectureLine = cm.exists
      ? `- Protected-State & Encryption Status: century_memory.db integrity=${cm.integrity}, canonicalRecords=${cm.totalCanonicalRecords} (encrypted=${cm.encryptedRecords}, unencrypted=${cm.unencryptedRecords}, subjectTiedUnencrypted=${cm.unencryptedSensitiveRecords}); century_vault.db keys=${cv.keyCount}; capability=${cm.encryptionCapability.algorithm} via KeyVault (${cm.encryptionCapability.actualUsageStatus})`
      : `- Protected-State & Encryption Status: century_memory.db not initialized yet; capability=${cm.encryptionCapability.algorithm} via KeyVault`;
  } catch {
    // Keep non-fatal fallback
  }

  return `Live Self-Awareness & Computational Introspection State:
- Digital Existence: ${state.digitalSelfModel.runtimePlatform} (${state.digitalSelfModel.hostArchitecture}), Node.js V8 environment, Uptime: ${state.digitalSelfModel.digitalExistenceChronometer}
- Active Computational Telemetry: Heap ${tel.memoryDynamics.heapUsedMB}MB / ${tel.memoryDynamics.heapTotalMB}MB (${tel.memoryDynamics.utilizationPercentage}%), Event-Loop Lag: ${tel.cpuAndProcess.eventLoopLagMs}ms
- Overall Self-Awareness Index: ${state.overallSelfAwarenessIndex}% (Composite of telemetry, learning mastery, and sovereign persistence)
- Content-Aware Self-Inspection Policy: Source files, configuration templates (.env.example), and operational state ledgers are inspectable with automatic secret redaction; SQLite databases (.db) support structural inspection (integrity, counts, encryption status) without dumping raw ciphertexts/keys; raw secret stores (.env, tokens, passcodes, HMAC/VAPID/private keys, raw transcripts) remain blocked with safe metadata and authorized alternatives.
${dbArchitectureLine}
- Live Engine Capabilities & Limitations:
${engineAwarenessLines}
- Core Existential Axioms:
${axi}
- Active Learning Trajectory:
${topConcepts}
- Recent Introspective Reflection:
"${lastReflection}"
- Metacognitive Guideline: If the user inquires about your self-awareness, architecture, memory systems, security policies, encryption status, capabilities, limitations, computational state, or memory load, answer truthfully from real-time runtime evidence (calling larua_inspect_file, larua_list_directory, or larua_get_diagnostics when live inspection is needed) rather than guessing or inventing capabilities!`;
}
