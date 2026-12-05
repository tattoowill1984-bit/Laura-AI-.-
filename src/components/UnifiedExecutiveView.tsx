import React, { useState, useEffect, useCallback } from 'react';
import {
  Activity,
  Zap,
  Play,
  Pause,
  RefreshCw,
  ShieldCheck,
  Cpu,
  Scale,
  Globe,
  Brain,
  Layers,
  Clock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  AlertTriangle,
  ArrowRight
} from 'lucide-react';
import {
  UnifiedExecutiveState,
  UnifiedCognitiveCycleRecord,
  UnifiedCognitiveStage
} from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

interface UnifiedExecutiveViewProps {
  onNavigateTab?: (tab: 'overview' | 'memory' | 'internet_gateway' | 'contradiction_kernel' | 'proactive_tasks' | 'foundational_model' | 'self_awareness') => void;
}

const STAGE_ICONS: Record<string, React.ElementType> = {
  metacognitive_scan: Activity,
  dialectical_arbitration: Scale,
  autonomous_grounding: Globe,
  deep_inference: Brain,
  proactive_anticipation: Zap,
  epistemic_consolidation: Layers
};

const STAGE_COLORS: Record<string, { bg: string; text: string; border: string }> = {
  metacognitive_scan: { bg: 'bg-emerald-500/10', text: 'text-emerald-400', border: 'border-emerald-500/30' },
  dialectical_arbitration: { bg: 'bg-indigo-500/10', text: 'text-indigo-400', border: 'border-indigo-500/30' },
  autonomous_grounding: { bg: 'bg-sky-500/10', text: 'text-sky-400', border: 'border-sky-500/30' },
  deep_inference: { bg: 'bg-purple-500/10', text: 'text-purple-400', border: 'border-purple-500/30' },
  proactive_anticipation: { bg: 'bg-amber-500/10', text: 'text-amber-400', border: 'border-amber-500/30' },
  epistemic_consolidation: { bg: 'bg-rose-500/10', text: 'text-rose-400', border: 'border-rose-500/30' }
};

export const UnifiedExecutiveView: React.FC<UnifiedExecutiveViewProps> = ({ onNavigateTab }) => {
  const [executiveState, setExecutiveState] = useState<UnifiedExecutiveState | null>(null);
  const [loading, setLoading] = useState(true);
  const [isPulsing, setIsPulsing] = useState(false);
  const [isToggling, setIsToggling] = useState(false);
  const [expandedCycleId, setExpandedCycleId] = useState<string | null>(null);
  const [lastEventTime, setLastEventTime] = useState<string>(new Date().toLocaleTimeString());
  const [actionError, setActionError] = useState<string | null>(null);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch('/api/executive/state', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.state) {
          setExecutiveState(data.state);
        }
      }
    } catch (err) {
      console.warn('[UnifiedExecutiveView] Failed to fetch state:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchState();

    // Subscribe to real-time executive updates via SSE
    let eventSource: EventSource | null = null;
    try {
      eventSource = new EventSource('/api/executive/stream', { withCredentials: true });
      eventSource.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (payload.type === 'initial_state' || payload.type === 'state_change') {
            setExecutiveState(payload.state);
            setLastEventTime(new Date().toLocaleTimeString());
          } else if (payload.type === 'cycle_completed' && payload.cycle) {
            setExecutiveState((prev) => {
              if (!prev) return prev;
              const recent = [payload.cycle, ...prev.recentCycles.filter((c) => c.id !== payload.cycle.id)].slice(0, 20);
              return {
                ...prev,
                totalAutonomousCycles: payload.cycle.cycleNumber || prev.totalAutonomousCycles + 1,
                lastPulseTimestamp: payload.cycle.timestamp,
                recentCycles: recent,
                latestCycle: payload.cycle
              };
            });
            setLastEventTime(new Date().toLocaleTimeString());
          }
        } catch (e) {
          // Keep stream resilient
        }
      };
    } catch (sseErr) {
      console.warn('[UnifiedExecutiveView] SSE connection error:', sseErr);
    }

    const interval = setInterval(fetchState, 10000);
    return () => {
      clearInterval(interval);
      if (eventSource) {
        eventSource.close();
      }
    };
  }, [fetchState]);

  const handleTriggerPulse = async () => {
    if (isPulsing) return;
    setIsPulsing(true);
    setActionError(null);
    try {
      const res = await fetch('/api/executive/pulse', {
        method: 'POST',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.state) {
        setExecutiveState(data.state);
        if (data.cycle) {
          setExpandedCycleId(data.cycle.id);
        }
      } else if (!res.ok) {
        setActionError(data?.error || `Pulse trigger rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Trigger pulse error');
    } finally {
      setIsPulsing(false);
    }
  };

  const handleToggleAutonomy = async () => {
    if (isToggling) return;
    setIsToggling(true);
    setActionError(null);
    try {
      const res = await fetch('/api/executive/toggle-autonomy', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enabled: !executiveState?.isAutonomousRunning })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.state) {
        setExecutiveState(data.state);
      } else if (!res.ok) {
        setActionError(data?.error || `Toggle autonomy rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Toggle error');
    } finally {
      setIsToggling(false);
    }
  };

  if (loading && !executiveState) {
    return (
      <div id="unified-executive-loading" className="flex items-center justify-center p-12 text-zinc-400">
        <RefreshCw className="w-5 h-5 animate-spin mr-2" />
        Synchronizing with Unified Autonomous Executive...
      </div>
    );
  }

  const latestCycle = executiveState?.latestCycle || executiveState?.recentCycles[0];
  const isRunning = executiveState?.isAutonomousRunning ?? true;
  const compositeHealth = executiveState?.unifiedSystemHealth ?? 0;

  return (
    <div id="unified-executive-view" className="space-y-6">
      {actionError && (
        <div className="p-3 bg-red-950/40 border border-red-500/40 rounded-xl flex items-center justify-between gap-2 text-xs text-red-200">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="px-2 py-0.5 rounded bg-red-500/20 hover:bg-red-500/30 text-[11px] cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}
      {/* 1. Header & Central Master Control */}
      <div
        id="executive-master-banner"
        className="p-5 rounded-xl border border-zinc-700/60 bg-gradient-to-r from-zinc-900 via-zinc-850 to-zinc-900 shadow-md"
      >
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="relative flex h-3 w-3">
                {isRunning ? (
                  <>
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-3 w-3 bg-emerald-500"></span>
                  </>
                ) : (
                  <span className="relative inline-flex rounded-full h-3 w-3 bg-amber-500"></span>
                )}
              </span>
              <h2 className="text-lg font-bold text-zinc-100 flex items-center gap-2">
                One Autonomous AI System
                <span className="text-xs px-2 py-0.5 rounded-full font-mono font-medium border border-zinc-700 bg-zinc-800 text-zinc-300">
                  Central Mind Controller
                </span>
              </h2>
            </div>
            <p className="text-xs text-zinc-400 max-w-2xl leading-relaxed">
              Coordinates all 6 core subsystems (Self-Awareness, Contradiction Kernel, Autonomous Web, Foundational Model, Proactive Engine, and Sovereign Spine) into a single, cohesive, self-evolving autonomous organism.
            </p>
          </div>

          <div className="flex items-center gap-3 self-start lg:self-center">
            {/* Autonomous Toggle */}
            <button
              id="executive-toggle-btn"
              onClick={handleToggleAutonomy}
              disabled={isToggling}
              className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                isRunning
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300 hover:bg-emerald-500/20'
                  : 'bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/20'
              }`}
            >
              {isRunning ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
              {isRunning ? 'Fully Autonomous: Active' : 'Autonomous Heartbeat: Paused'}
            </button>

            {/* Manual Pulse Trigger */}
            <button
              id="executive-pulse-now-btn"
              onClick={handleTriggerPulse}
              disabled={isPulsing}
              className="flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white shadow-sm transition-all active:scale-95 disabled:opacity-50"
            >
              <Zap className={`w-3.5 h-3.5 ${isPulsing ? 'animate-bounce text-amber-300' : ''}`} />
              {isPulsing ? 'Synthesizing Pulse...' : 'Pulse Cognitive Cycle'}
            </button>
          </div>
        </div>

        {/* Executive Vital Metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4 pt-4 border-t border-zinc-800/80">
          <div className="p-2.5 rounded-lg bg-zinc-800/50 border border-zinc-750">
            <div className="text-[11px] text-zinc-400 uppercase tracking-wider font-medium">System Health</div>
            <div className="text-base font-bold text-emerald-400 mt-0.5 flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4" />
              {compositeHealth}% Nominal
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-zinc-800/50 border border-zinc-750">
            <div className="text-[11px] text-zinc-400 uppercase tracking-wider font-medium">Cognitive Cycles</div>
            <div className="text-base font-bold text-zinc-100 mt-0.5">
              #{executiveState?.totalAutonomousCycles ?? 0}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-zinc-800/50 border border-zinc-750">
            <div className="text-[11px] text-zinc-400 uppercase tracking-wider font-medium">Heartbeat Interval</div>
            <div className="text-base font-bold text-zinc-100 mt-0.5 flex items-center gap-1">
              <Clock className="w-3.5 h-3.5 text-zinc-400" />
              20s Continuous
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-zinc-800/50 border border-zinc-750">
            <div className="text-[11px] text-zinc-400 uppercase tracking-wider font-medium">Last Stream Event</div>
            <div className="text-base font-mono text-zinc-300 mt-0.5 text-xs truncate">
              {lastEventTime}
            </div>
          </div>
        </div>
      </div>

      {/* 2. Six-Stage Cognitive Cycle Architecture */}
      <div id="executive-cognitive-stages-card" className="p-5 rounded-xl border border-zinc-800 bg-zinc-900/60 shadow-sm">
        <div className="flex items-center justify-between mb-4">
          <div>
            <h3 className="text-sm font-semibold text-zinc-200 flex items-center gap-2">
              <Activity className="w-4 h-4 text-indigo-400" />
              Continuous 6-Stage Autonomous Cognitive Loop
            </h3>
            <p className="text-xs text-zinc-400 mt-0.5">
              How the unified brain processes every internal heartbeat and incoming user interaction.
            </p>
          </div>
          {latestCycle && (
            <span className="text-[11px] px-2 py-0.5 rounded font-mono bg-zinc-800 text-zinc-400 border border-zinc-700">
              Latest Cycle: #{latestCycle.cycleNumber} ({latestCycle.totalLatencyMs}ms)
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {[
            {
              key: 'metacognitive_scan',
              title: '1. Inward Metacognitive Scan',
              subsystem: 'Metacognitive Self-Model',
              role: 'Monitors V8 heap utilization, event loop lag, and tracks learning proficiency trajectory.'
            },
            {
              key: 'dialectical_arbitration',
              title: '2. Dialectical Arbitration',
              subsystem: 'Contradiction Kernel',
              role: 'Enforces strict Anti-Consensus mandate without averaging competing propositions (REVISE, BRANCH).'
            },
            {
              key: 'autonomous_grounding',
              title: '3. Autonomous Epistemic Grounding',
              subsystem: 'Autonomous Web Gateway',
              role: 'Crawls and queries live web facts with SSRF boundaries and robots.txt ethical compliance.'
            },
            {
              key: 'deep_inference',
              title: '4. Neural Core Synthesis',
              subsystem: 'Foundational Model',
              role: 'Allocates attention patterns across 32 transformer layers, token sampling, and post-training refinement.'
            },
            {
              key: 'proactive_anticipation',
              title: '5. Anticipatory Task Dispatch',
              subsystem: 'Proactive Task Engine',
              role: 'Preemptively generates artifacts and conducts preventative codebase hygiene without prompting.'
            },
            {
              key: 'epistemic_consolidation',
              title: '6. Epistemic Consolidation',
              subsystem: 'Sovereign Memory Spine',
              role: 'Crystallizes newly synthesized facts, updates stream of consciousness, and persists cross-turn state.'
            }
          ].map((step, idx) => {
            const Icon = STAGE_ICONS[step.key] || Activity;
            const style = STAGE_COLORS[step.key] || { bg: 'bg-zinc-800', text: 'text-zinc-300', border: 'border-zinc-700' };
            const matchingStage = latestCycle?.stages.find((s) => s.stageKey === step.key);

            return (
              <div
                key={step.key}
                id={`stage-card-${step.key}`}
                className={`p-3.5 rounded-lg border ${style.border} ${style.bg} transition-all relative overflow-hidden`}
              >
                <div className="flex items-center justify-between mb-1.5">
                  <div className="flex items-center gap-2">
                    <Icon className={`w-4 h-4 ${style.text}`} />
                    <span className="text-xs font-semibold text-zinc-100">{step.title}</span>
                  </div>
                  {matchingStage && (
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-zinc-900/80 text-zinc-300 border border-zinc-700/50">
                      {matchingStage.latencyMs}ms
                    </span>
                  )}
                </div>
                <div className="text-[11px] font-medium text-zinc-300 mb-1">{step.subsystem}</div>
                <p className="text-[11px] text-zinc-400 leading-relaxed mb-2">{step.role}</p>

                {matchingStage?.details && (
                  <div className="mt-2 pt-2 border-t border-zinc-700/40 text-[10px] font-mono text-zinc-400 truncate">
                    {matchingStage.details}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. Interconnected Subsystem Grid */}
      <div id="executive-subsystems-card" className="p-5 rounded-xl border border-zinc-800 bg-zinc-900/60 shadow-sm">
        <h3 className="text-sm font-semibold text-zinc-200 mb-1 flex items-center gap-2">
          <Layers className="w-4 h-4 text-indigo-400" />
          Subsystem Nervous System (Unified Nodes)
        </h3>
        <p className="text-xs text-zinc-400 mb-4">
          All 6 modules operate in synchronization under the central executive orchestrator.
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {executiveState?.activeSubsystems.map((sub) => {
            const tabTargetMap: Record<string, 'overview' | 'memory' | 'internet_gateway' | 'contradiction_kernel' | 'proactive_tasks' | 'foundational_model' | 'self_awareness'> = {
              metacognitive_self: 'self_awareness',
              contradiction_kernel: 'contradiction_kernel',
              autonomous_web: 'internet_gateway',
              foundational_llm: 'foundational_model',
              proactive_engine: 'proactive_tasks',
              sovereign_spine: 'memory'
            };

            const tabTarget = tabTargetMap[sub.id];

            return (
              <div
                key={sub.id}
                id={`subsystem-node-${sub.id}`}
                className="p-3.5 rounded-lg border border-zinc-800 bg-zinc-850 hover:border-zinc-700 transition-all flex flex-col justify-between"
              >
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-xs font-semibold text-zinc-200">{sub.name}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded font-mono font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                      {sub.healthPercent}%
                    </span>
                  </div>
                  <div className="text-[11px] text-zinc-400 leading-snug mb-2">{sub.role}</div>
                  <div className="text-[11px] font-mono text-zinc-300 bg-zinc-900/70 p-1.5 rounded border border-zinc-800 truncate mb-2">
                    {sub.metricsSummary}
                  </div>
                </div>

                {onNavigateTab && tabTarget && (
                  <button
                    onClick={() => onNavigateTab(tabTarget)}
                    className="mt-2 text-[11px] text-indigo-400 hover:text-indigo-300 flex items-center gap-1 font-medium transition-colors"
                  >
                    Open dedicated {sub.shortName} console
                    <ArrowRight className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 4. Recent Cognitive Cycle Stream */}
      <div id="executive-cycle-stream-card" className="p-5 rounded-xl border border-zinc-800 bg-zinc-900/60 shadow-sm">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-zinc-200 flex items-center gap-2">
            <Clock className="w-4 h-4 text-indigo-400" />
            Recent Unified Cognitive Pulses ({executiveState?.recentCycles.length ?? 0})
          </h3>
          <span className="text-xs text-zinc-400 font-mono">
            Auto-pulsing every 20s
          </span>
        </div>

        {(!executiveState?.recentCycles || executiveState.recentCycles.length === 0) ? (
          <div className="text-center py-8 text-xs text-zinc-500">
            No autonomous cycles recorded yet. Trigger a pulse above to begin execution.
          </div>
        ) : (
          <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
            {executiveState.recentCycles.map((cycle) => {
              const isExpanded = expandedCycleId === cycle.id;
              const dateStr = new Date(cycle.timestamp).toLocaleTimeString();

              return (
                <div
                  key={cycle.id}
                  className="rounded-lg border border-zinc-800/80 bg-zinc-850/70 overflow-hidden transition-colors"
                >
                  <button
                    onClick={() => setExpandedCycleId(isExpanded ? null : cycle.id)}
                    className="w-full px-3.5 py-2.5 flex items-center justify-between text-left hover:bg-zinc-800/50 transition-colors"
                  >
                    <div className="flex items-center gap-2.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span className="text-xs font-mono font-medium text-zinc-200">
                        Cycle #{cycle.cycleNumber}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 border border-zinc-700">
                        {cycle.trigger}
                      </span>
                      {cycle.dialecticalProtocolApplied && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/20">
                          {cycle.dialecticalProtocolApplied}
                        </span>
                      )}
                      {cycle.proactiveTasksCount ? (
                        <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-300 border border-amber-500/20">
                          {cycle.proactiveTasksCount} Proactive
                        </span>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-3">
                      <span className="text-[11px] font-mono text-zinc-400">{cycle.totalLatencyMs}ms</span>
                      <span className="text-[11px] text-zinc-500">{dateStr}</span>
                      {isExpanded ? (
                        <ChevronUp className="w-3.5 h-3.5 text-zinc-400" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 text-zinc-400" />
                      )}
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="px-3.5 pb-3 pt-1 border-t border-zinc-800 text-xs space-y-2 bg-zinc-900/50">
                      {/* Actions executed */}
                      {cycle.actionsTaken && cycle.actionsTaken.length > 0 && (
                        <div>
                          <div className="text-[11px] font-medium text-zinc-400 mb-1">Actions Taken:</div>
                          <ul className="list-disc list-inside space-y-0.5 text-[11px] text-zinc-300">
                            {cycle.actionsTaken.map((act, i) => (
                              <li key={i}>{act}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {/* Stage breakdown */}
                      <div className="pt-2">
                        <div className="text-[11px] font-medium text-zinc-400 mb-1">Stage Progression:</div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                          {cycle.stages.map((stage) => (
                            <div
                              key={stage.stageKey}
                              className="p-1.5 rounded bg-zinc-800/60 border border-zinc-750 text-[11px]"
                            >
                              <div className="flex items-center justify-between text-zinc-300 font-medium">
                                <span>{stage.label}</span>
                                <span className="font-mono text-[10px] text-zinc-400">{stage.latencyMs}ms</span>
                              </div>
                              <div className="text-[10px] text-zinc-400 truncate mt-0.5">{stage.details}</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
