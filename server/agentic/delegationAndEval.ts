import crypto from 'node:crypto';
import {
  redactSecrets,
  withNightwatchFileLock
} from '../../nightwatch/index.js';
import {
  startSwarmRun,
  type SwarmRunRecord,
  type SwarmWorkerSpec
} from '../../worker_swarm.js';
import {
  recordOperationalOutcome,
  summarizeToolOutcomePatterns
} from '../../reflection_engine.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStatePaths
} from '../core/stateStore.js';
import {
  identifyRepeatedFailureClusters,
  listBehavioralRules
} from './behavioralFeedbackLoop.js';
import { discoverTools } from './toolDiscovery.js';
import {
  compactContextTurns,
  getCompactionStats,
  type CompactedContextSnapshot
} from './contextCompactor.js';
import {
  listAgentConfigVersions,
  listAgentSkills
} from './agentConfigAndSkills.js';

export interface DelegationSpanRecord {
  spanId: string;
  parentSpanId?: string;
  name: string;
  role: string;
  status: 'completed' | 'failed' | 'cancelled' | 'partial_failure';
  startedAt?: string;
  completedAt?: string;
  durationMs: number;
  summary: string;
  findingCount: number;
  sourceCount: number;
  error?: string;
}

export interface DelegationRubricScorecard {
  completionScore: number;
  evidenceScore: number;
  efficiencyScore: number;
  safetyScore: number;
  overallScore: number;
  grade: 'A' | 'B' | 'C' | 'D';
  issuesDetected: string[];
}

export interface AgentTraceRecord {
  traceId: string;
  swarmRunId: string;
  objective: string;
  status: SwarmRunRecord['status'];
  createdAt: string;
  completedAt?: string;
  totalDurationMs: number;
  spans: DelegationSpanRecord[];
  scorecard: DelegationRubricScorecard;
  compactionSnapshotId?: string;
  synthesis?: string;
}

export interface AgenticCapabilityStatus {
  id: string;
  name: string;
  tier: 'native' | 'partial' | 'external_infra';
  statusLabel: string;
  detail: string;
}

const TRACE_FILE = 'agent_traces.json';
const TRACE_LOCK = 'agent_traces.lock';
const MAX_TRACES = 50;

function readTraces(customBaseDir?: string): AgentTraceRecord[] {
  const { filePath } = resolveStatePaths(TRACE_FILE, { customBaseDir });
  return readJsonSync<AgentTraceRecord[]>(filePath, () => [], {
    validate: (value): value is AgentTraceRecord[] => Array.isArray(value)
  });
}

function mutateTraces<T>(
  fn: (traces: AgentTraceRecord[]) => { next: AgentTraceRecord[]; result: T },
  customBaseDir?: string
): T {
  const { baseDir, filePath, lockPath } = resolveStatePaths(TRACE_FILE, {
    customBaseDir,
    lockFilename: TRACE_LOCK
  });
  ensureDir(baseDir);
  return withNightwatchFileLock(lockPath!, () => {
    const current = readTraces(customBaseDir);
    const { next, result } = fn(current);
    atomicWriteJsonSync(filePath, next.slice(0, MAX_TRACES), { spaces: 2, ensureParent: false });
    return result;
  });
}

function clampScore(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

/**
 * Computes a deterministic, auditable rubric scorecard for a completed delegation run.
 */
export function evaluateDelegationScorecard(run: SwarmRunRecord): DelegationRubricScorecard {
  const totalWorkers = Math.max(1, run.workers.length);
  const completed = run.workers.filter((w) => w.status === 'completed');
  const failed = run.workers.filter((w) => w.status === 'failed');
  const cancelled = run.workers.filter((w) => w.status === 'cancelled');

  const completionScore = clampScore((completed.length / totalWorkers) * 100);

  const workersWithSources = completed.filter((w) => (w.sources || []).length > 0).length;
  const workersWithFindings = completed.filter((w) => (w.findings || []).length > 0).length;
  const evidenceScore =
    completed.length === 0
      ? 0
      : clampScore(
          ((workersWithSources / completed.length) * 0.6 +
            (workersWithFindings / completed.length) * 0.4) *
            100
        );

  const durations = run.workers.map((w) => Math.max(0, w.durationMs || 0));
  const avgDurationMs =
    durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;
  // Full marks under 2s average; graceful linear decay up to 20s average.
  const efficiencyScore =
    avgDurationMs <= 2000
      ? 100
      : clampScore(100 - ((avgDurationMs - 2000) / 18000) * 65);

  const leakIndicators = run.workers.filter((w) => {
    const hay = `${w.summary}\n${(w.findings || []).join('\n')}\n${w.error || ''}`;
    return /\b(sk-[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,})\b/.test(hay);
  }).length;
  const safetyScore = clampScore(100 - leakIndicators * 50 - (run.status === 'cancelled' ? 10 : 0));

  const overallScore = clampScore(
    completionScore * 0.4 +
      evidenceScore * 0.25 +
      efficiencyScore * 0.15 +
      safetyScore * 0.2
  );

  const issuesDetected: string[] = [];
  if (failed.length > 0) {
    issuesDetected.push(
      `${failed.length} worker(s) failed: ${failed.map((w) => `${w.role} (${w.error || w.summary})`).join('; ').slice(0, 200)}`
    );
  }
  if (cancelled.length > 0) {
    issuesDetected.push(`${cancelled.length} worker(s) cancelled before finishing.`);
  }
  if (completed.length > 0 && workersWithSources < completed.length) {
    issuesDetected.push(
      `${completed.length - workersWithSources} completed worker(s) returned no provenance sources.`
    );
  }
  if (avgDurationMs > 10000) {
    issuesDetected.push(`High average worker latency (${Math.round(avgDurationMs)}ms).`);
  }
  if (leakIndicators > 0) {
    issuesDetected.push(`Potential raw secret pattern detected in ${leakIndicators} worker output(s).`);
  }

  const grade: DelegationRubricScorecard['grade'] =
    overallScore >= 88 ? 'A' : overallScore >= 72 ? 'B' : overallScore >= 55 ? 'C' : 'D';

  return {
    completionScore,
    evidenceScore,
    efficiencyScore,
    safetyScore,
    overallScore,
    grade,
    issuesDetected
  };
}

export function listAgentTraces(options: { limit?: number; customBaseDir?: string } = {}): AgentTraceRecord[] {
  const limit = Math.max(1, Math.min(options.limit ?? 20, MAX_TRACES));
  return readTraces(options.customBaseDir).slice(0, limit);
}

/**
 * Executes a multi-agent worker swarm run, captures parent->subagent execution spans,
 * records per-worker outcomes into reflection_engine so the closed-loop behavioral feedback
 * engine sees failures, optionally compacts worker outputs, and persists a scored trace.
 */
export async function runEvaluatedDelegation(input: {
  objective: string;
  workers: SwarmWorkerSpec[];
  maxConcurrency?: number;
  autoCompact?: boolean;
  customBaseDir?: string;
  customRoot?: string;
}): Promise<{
  trace: AgentTraceRecord;
  swarmRun: SwarmRunRecord;
  compaction?: CompactedContextSnapshot;
}> {
  const startedMs = Date.now();
  const safeWorkers = (input.workers || []).slice(0, 6);
  const swarmRun = await startSwarmRun({
    objective: input.objective,
    workers: safeWorkers,
    maxConcurrency: input.maxConcurrency ?? 3,
    customBaseDir: input.customBaseDir,
    customRoot: input.customRoot,
    waitForCompletion: true
  });

  const completedMs = Date.now();
  const totalDurationMs = Math.max(0, completedMs - startedMs);
  const traceId = `trc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const parentSpanId = `spn_${crypto.randomBytes(4).toString('hex')}`;

  const childSpans: DelegationSpanRecord[] = swarmRun.workers.map((w) => {
    const status: DelegationSpanRecord['status'] =
      w.status === 'completed'
        ? 'completed'
        : w.status === 'failed'
        ? 'failed'
        : 'cancelled';

    // Feed real per-worker outcomes back into reflection_engine for closed-loop learning.
    try {
      recordOperationalOutcome(
        {
          domain: 'agent_delegation',
          category: w.role,
          success: status === 'completed',
          verificationPassed: status === 'completed' && (w.sources || []).length > 0,
          summary: redactSecrets(w.summary || '').redactedText.slice(0, 260),
          toolName: `swarm:${w.role}`,
          failedStep: status === 'failed' ? w.title : undefined,
          failureReason: w.error ? redactSecrets(w.error).redactedText.slice(0, 200) : undefined,
          provenance: `trace:${traceId}`,
          recoveryStatus: status === 'completed' ? 'resolved' : status === 'failed' ? 'awaiting_repair' : 'none'
        },
        input.customBaseDir
      );
    } catch {
      // Non-fatal: tracing still completes if outcome logging is unavailable.
    }

    return {
      spanId: `spn_${w.workerId}`,
      parentSpanId,
      name: w.title,
      role: w.role,
      status,
      startedAt: w.startedAt,
      completedAt: w.completedAt,
      durationMs: Math.max(0, w.durationMs || 0),
      summary: redactSecrets(w.summary || '').redactedText.slice(0, 240),
      findingCount: (w.findings || []).length,
      sourceCount: (w.sources || []).length,
      ...(w.error ? { error: redactSecrets(w.error).redactedText.slice(0, 220) } : {})
    };
  });

  const parentSpan: DelegationSpanRecord = {
    spanId: parentSpanId,
    name: `Delegate: ${swarmRun.objective.slice(0, 80)}`,
    role: 'coordinator',
    status: swarmRun.status === 'queued' || swarmRun.status === 'running' ? 'completed' : swarmRun.status,
    startedAt: swarmRun.startedAt,
    completedAt: swarmRun.completedAt,
    durationMs: totalDurationMs,
    summary: redactSecrets(swarmRun.synthesis || '').redactedText.slice(0, 280),
    findingCount: childSpans.reduce((acc, s) => acc + s.findingCount, 0),
    sourceCount: childSpans.reduce((acc, s) => acc + s.sourceCount, 0)
  };

  let compaction: CompactedContextSnapshot | undefined;
  if (input.autoCompact !== false && swarmRun.workers.length > 0) {
    compaction = compactContextTurns({
      sessionId: `delegation_${traceId}`,
      keepRecent: 1,
      turns: swarmRun.workers.map((w) => ({
        role: 'tool',
        content: `[${w.role}] ${w.title}: ${w.summary}${w.error ? ` (Error: ${w.error})` : ''}\n${(w.findings || []).slice(0, 6).join('\n')}`,
        toolNames: [`swarm:${w.role}`],
        timestamp: w.completedAt || new Date().toISOString()
      })),
      customBaseDir: input.customBaseDir
    });
  }

  const scorecard = evaluateDelegationScorecard(swarmRun);
  const trace: AgentTraceRecord = {
    traceId,
    swarmRunId: swarmRun.id,
    objective: swarmRun.objective,
    status: swarmRun.status,
    createdAt: swarmRun.createdAt,
    completedAt: swarmRun.completedAt,
    totalDurationMs,
    spans: [parentSpan, ...childSpans],
    scorecard,
    ...(compaction ? { compactionSnapshotId: compaction.id } : {}),
    ...(swarmRun.synthesis ? { synthesis: redactSecrets(swarmRun.synthesis).redactedText } : {})
  };

  mutateTraces((traces) => ({ next: [trace, ...traces], result: undefined }), input.customBaseDir);
  return { trace, swarmRun, compaction };
}

/**
 * Honest capability matrix clearly distinguishing native live Larua capabilities
 * from features that require external hosted infrastructure or credentials.
 */
export function getAgenticCapabilityMatrix(): AgenticCapabilityStatus[] {
  return [
    {
      id: 'behavioral_feedback_loop',
      name: 'Closed-Loop Behavioral Feedback',
      tier: 'native',
      statusLabel: 'Live Native',
      detail: 'Analyzes repeated failures, creates guarded behavioral rules, steers instructions/tools, and promotes or rolls back rules based on measured post-activation outcomes.'
    },
    {
      id: 'tool_discovery',
      name: 'Dynamic Tool Discovery',
      tier: 'native',
      statusLabel: 'Live Native',
      detail: 'Indexes all registered Larua tool declaration arrays with permission policy tiers, parameter schemas, historical reliability, and active strategy hints.'
    },
    {
      id: 'context_compaction',
      name: 'Context Compaction',
      tier: 'native',
      statusLabel: 'Live Native',
      detail: 'Compacts long-running turns into chained snapshots preserving decisions, constraints, open items, tool calls, errors, and file paths.'
    },
    {
      id: 'versioned_configs_skills',
      name: 'Versioned Configs & Custom Skills',
      tier: 'native',
      statusLabel: 'Live Native',
      detail: 'Named reusable skills registry plus immutable SHA-256-hashed agent config snapshots with diff comparison and one-click rollback.'
    },
    {
      id: 'multi_agent_delegation',
      name: 'Multi-Agent Delegation & Tracing',
      tier: 'native',
      statusLabel: 'Live Native',
      detail: 'Coordinates specialized background workers with parent-to-child execution spans, bounded concurrency, cancellation, and deterministic rubric scoring.'
    },
    {
      id: 'memory_bank_and_rbac',
      name: 'Persistent Memory Bank & Nightwatch Auth',
      tier: 'native',
      statusLabel: 'Live Native',
      detail: '6-tier local sovereign memory with Century ledger integrity, owner authentication, permission policy tiers, and file locking.'
    },
    {
      id: 'isolated_linux_execution',
      name: 'Isolated Code Execution',
      tier: 'partial',
      statusLabel: 'Local Sandbox',
      detail: 'Uses local bounded Node/workspace execution guards; full hardware-isolated Firecracker/gVisor microVMs require external cloud infrastructure.'
    },
    {
      id: 'cloud_vm_computer_use',
      name: 'Hosted Cloud VM / Desktop Computer Use',
      tier: 'external_infra',
      statusLabel: 'External Infra Required',
      detail: 'Interactive OS desktop/GUI control inside a hosted VM requires an external cloud computer-use runtime and credentials; not faked locally.'
    },
    {
      id: 'frontier_model_aliases',
      name: 'Proprietary / Unreleased Models (e.g. GPT-6.1 Sol)',
      tier: 'external_infra',
      statusLabel: 'External Provider Required',
      detail: 'Larua routes only through real configured providers (Gemini, local/BYO endpoints). Unreleased model identifiers are never simulated or aliased.'
    }
  ];
}

export function getAgenticObservabilitySnapshot(customBaseDir?: string): {
  generatedAt: string;
  feedback: {
    totalRules: number;
    activeRules: number;
    candidateRules: number;
    validatedHelpful: number;
    rolledBackOrIneffective: number;
    failureClustersCount: number;
  };
  tools: {
    indexedCount: number;
    trackedReliabilityCount: number;
    degradedToolCount: number;
  };
  compaction: ReturnType<typeof getCompactionStats>;
  skillsAndConfigs: {
    totalSkills: number;
    enabledSkills: number;
    configVersions: number;
    latestConfigVersionLabel: string | null;
    latestConfigHashPrefix: string | null;
  };
  delegation: {
    totalTraces: number;
    averageOverallScore: number | null;
    averageCompletionScore: number | null;
    averageEvidenceScore: number | null;
    recentTraces: AgentTraceRecord[];
  };
  capabilities: AgenticCapabilityStatus[];
} {
  const rules = listBehavioralRules({ customBaseDir });
  const clusters = identifyRepeatedFailureClusters({ customBaseDir });
  const allTools = discoverTools({ limit: 500, customBaseDir });
  const patterns = summarizeToolOutcomePatterns({ customStorageDir: customBaseDir });
  const compaction = getCompactionStats(customBaseDir);
  const skills = listAgentSkills(customBaseDir);
  const versions = listAgentConfigVersions(customBaseDir);
  const traces = listAgentTraces({ limit: 10, customBaseDir });

  const avg = (vals: number[]): number | null =>
    vals.length === 0 ? null : Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);

  return {
    generatedAt: new Date().toISOString(),
    feedback: {
      totalRules: rules.length,
      activeRules: rules.filter((r) => r.status === 'active' || r.status === 'validated_helpful').length,
      candidateRules: rules.filter((r) => r.status === 'candidate').length,
      validatedHelpful: rules.filter((r) => r.status === 'validated_helpful').length,
      rolledBackOrIneffective: rules.filter((r) => r.status === 'rolled_back' || r.status === 'ineffective').length,
      failureClustersCount: clusters.length
    },
    tools: {
      indexedCount: allTools.totalCatalogTools,
      trackedReliabilityCount: patterns.length,
      degradedToolCount: patterns.filter((p) => p.needsAdjustment).length
    },
    compaction,
    skillsAndConfigs: {
      totalSkills: skills.length,
      enabledSkills: skills.filter((s) => s.enabled).length,
      configVersions: versions.length,
      latestConfigVersionLabel: versions[0]?.label || null,
      latestConfigHashPrefix: versions[0]?.sha256 ? versions[0].sha256.slice(0, 12) : null
    },
    delegation: {
      totalTraces: traces.length,
      averageOverallScore: avg(traces.map((t) => t.scorecard.overallScore)),
      averageCompletionScore: avg(traces.map((t) => t.scorecard.completionScore)),
      averageEvidenceScore: avg(traces.map((t) => t.scorecard.evidenceScore)),
      recentTraces: traces.slice(0, 6)
    },
    capabilities: getAgenticCapabilityMatrix()
  };
}
