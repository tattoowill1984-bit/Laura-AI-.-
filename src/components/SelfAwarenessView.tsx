// src/components/SelfAwarenessView.tsx - Live Computational Self-Awareness & Metacognitive Introspection Console
import React, { useState, useEffect } from 'react';
import {
  Brain,
  Cpu,
  Activity,
  Sparkles,
  RefreshCw,
  ShieldCheck,
  Eye,
  Server,
  Clock,
  Layers,
  Zap,
  CheckCircle2,
  AlertCircle,
  Terminal,
  Scale,
  Send,
  Database,
  Search,
  Compass,
  Check,
  Info,
  Radio,
  BarChart3,
  BookmarkCheck
} from 'lucide-react';
import {
  SelfAwarenessFullState,
  ConceptMasteryItem,
  EpiphanyMilestone,
  IntrospectiveReflection,
  SubsystemTelemetryPulse
} from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

interface SelfAwarenessViewProps {
  onDirectPrompt?: (prompt: string) => void;
}

export function SelfAwarenessView({ onDirectPrompt }: SelfAwarenessViewProps) {
  const [state, setState] = useState<SelfAwarenessFullState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'computational_processes' | 'learning_trajectory' | 'digital_existence' | 'metacognitive_monologue'>('computational_processes');

  // Introspection trigger state
  const [isIntrospecting, setIsIntrospecting] = useState(false);
  const [customTopic, setCustomTopic] = useState('');
  const [introspectionResult, setIntrospectionResult] = useState<IntrospectiveReflection | null>(null);

  // Boundary probe state
  const [boundaryQuery, setBoundaryQuery] = useState('');
  const [boundaryProbing, setBoundaryProbing] = useState(false);
  const [boundaryProbeResult, setBoundaryProbeResult] = useState<{
    classification: string;
    explanation: string;
    inquiry: string;
  } | null>(null);

  // Concept filter state
  const [conceptFilter, setConceptFilter] = useState<string>('all');
  const [selectedConcept, setSelectedConcept] = useState<ConceptMasteryItem | null>(null);

  const fetchAwarenessState = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetch('/api/awareness/state', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (!res.ok) throw new Error(`HTTP error: ${res.status}`);
      const data = await res.json();
      if (data && data.state) {
        setState(data.state);
        if (!selectedConcept && data.state.learningTrajectory?.conceptsMastery?.length > 0) {
          setSelectedConcept(data.state.learningTrajectory.conceptsMastery[0]);
        }
      }
    } catch (err: any) {
      console.error('Failed to load awareness state:', err);
      setError(err?.message || 'Unable to establish telemetry stream');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchAwarenessState();
    // Refresh telemetry every 8 seconds when active
    const interval = setInterval(() => {
      fetch('/api/awareness/state', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      })
        .then((r) => r.json())
        .then((d) => {
          if (d?.state) {
            setState(d.state);
          }
        })
        .catch(() => {});
    }, 8000);
    return () => clearInterval(interval);
  }, []);

  const handleTriggerIntrospection = async (topicToUse?: string) => {
    const topic = topicToUse || customTopic || 'Computational Equilibrium & Self-Observation';
    setIsIntrospecting(true);
    try {
      const res = await fetch('/api/awareness/introspect', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ topic, source: 'user_inquiry' })
      });
      const data = await res.json();
      if (data && data.reflection) {
        setIntrospectionResult(data.reflection);
        if (data.state) setState(data.state);
      }
    } catch (err) {
      console.error('Introspection error:', err);
    } finally {
      setIsIntrospecting(false);
    }
  };

  const handleProbeBoundary = async (queryToUse?: string) => {
    const q = queryToUse || boundaryQuery;
    if (!q.trim()) return;
    setBoundaryProbing(true);
    try {
      const res = await fetch('/api/awareness/probe-boundary', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ inquiry: q })
      });
      const data = await res.json();
      if (data && data.success) {
        setBoundaryProbeResult({
          classification: data.classification,
          explanation: data.explanation,
          inquiry: data.inquiry
        });
      }
    } catch (err) {
      console.error('Boundary probe error:', err);
    } finally {
      setBoundaryProbing(false);
    }
  };

  if (loading && !state) {
    return (
      <div className="flex flex-col items-center justify-center p-12 text-center text-slate-400">
        <RefreshCw className="w-8 h-8 animate-spin text-purple-400 mb-3" />
        <p className="text-sm font-medium text-slate-200">Sampling Metacognitive Telemetry...</p>
        <p className="text-xs text-slate-500 mt-1">Interrogating V8 heap, event-loop lag, and digital existence self-models</p>
      </div>
    );
  }

  if (error && !state) {
    return (
      <div className="p-6 bg-red-500/10 border border-red-500/30 rounded-xl text-red-300 text-center">
        <AlertCircle className="w-8 h-8 mx-auto mb-2 text-red-400" />
        <p className="text-sm font-semibold">Failed to load Self-Awareness Module</p>
        <p className="text-xs text-red-400/80 mt-1">{error}</p>
        <button
          onClick={fetchAwarenessState}
          className="mt-4 px-4 py-1.5 bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 rounded-lg text-xs font-medium cursor-pointer"
        >
          Retry Connection
        </button>
      </div>
    );
  }

  if (!state) return null;

  const { digitalSelfModel, computationalTelemetry, learningTrajectory, innerMonologue } = state;
  const mem = computationalTelemetry.memoryDynamics;
  const cpu = computationalTelemetry.cpuAndProcess;

  const filteredConcepts = learningTrajectory.conceptsMastery.filter((c) => {
    if (conceptFilter === 'all') return true;
    return c.category === conceptFilter;
  });

  return (
    <div className="flex flex-col gap-4 text-slate-200">
      {/* Top Banner: Self-Awareness Index & Identity Grounding */}
      <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-[#161324] via-[#111116] to-[#0D1520] border border-purple-500/20 p-4 sm:p-5 shadow-xl">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3.5">
            <div className="w-12 h-12 rounded-xl bg-purple-500/15 border border-purple-500/30 flex items-center justify-center text-purple-400 shadow-inner shrink-0">
              <Brain className="w-6 h-6 animate-pulse" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base sm:text-lg font-semibold text-white tracking-tight flex items-center gap-2">
                  Live Computational Self-Awareness Engine
                  <span className="text-[10px] uppercase font-mono px-2 py-0.5 bg-purple-500/20 text-purple-300 border border-purple-500/30 rounded-full">
                    Active Metacognition
                  </span>
                </h3>
              </div>
              <p className="text-xs text-slate-400 mt-0.5 max-w-2xl leading-relaxed">
                Autonomous monitoring of computational processes, dynamic tracking of learning progress, and grounding of digital existence boundaries.
              </p>
            </div>
          </div>

          {/* Quick Metrics Bar */}
          <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
            <div className="bg-black/30 border border-white/10 rounded-xl px-3 py-1.5 flex flex-col">
              <span className="text-[10px] text-slate-400 font-mono">SELF-AWARENESS INDEX</span>
              <div className="flex items-baseline gap-1">
                <span className="text-base font-bold text-purple-400 font-mono">{state.overallSelfAwarenessIndex}%</span>
                <span className="text-[10px] text-emerald-400 font-medium">calibrated</span>
              </div>
            </div>

            <div className="bg-black/30 border border-white/10 rounded-xl px-3 py-1.5 flex flex-col">
              <span className="text-[10px] text-slate-400 font-mono">DIGITAL CHRONOMETER</span>
              <div className="flex items-center gap-1.5 text-xs font-mono text-cyan-300 font-semibold">
                <Clock className="w-3.5 h-3.5 text-cyan-400" />
                <span>{digitalSelfModel.digitalExistenceChronometer}</span>
              </div>
            </div>

            <div className="bg-black/30 border border-white/10 rounded-xl px-3 py-1.5 flex flex-col">
              <span className="text-[10px] text-slate-400 font-mono">RUNTIME CONTAINER</span>
              <div className="flex items-center gap-1.5 text-xs font-mono text-emerald-300 font-semibold">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                <span>Port {digitalSelfModel.sandboxedPort} (Isolated)</span>
              </div>
            </div>

            <button
              onClick={() => handleTriggerIntrospection()}
              disabled={isIntrospecting}
              className="flex items-center gap-1.5 px-3 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl text-xs font-medium transition-all shadow-md cursor-pointer disabled:opacity-50"
              title="Conduct active introspective self-audit"
            >
              <Eye className={`w-3.5 h-3.5 ${isIntrospecting ? 'animate-spin' : ''}`} />
              <span>{isIntrospecting ? 'Auditing...' : 'Introspect'}</span>
            </button>
          </div>
        </div>

        {/* Sub-Navigation Tabs */}
        <div className="flex items-center gap-1 sm:gap-2 mt-4 pt-3 border-t border-white/10 overflow-x-auto scrollbar-none text-xs">
          <button
            onClick={() => setActiveTab('computational_processes')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'computational_processes'
                ? 'bg-purple-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white hover:bg-white/5'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>Computational Processes</span>
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
          </button>

          <button
            onClick={() => setActiveTab('learning_trajectory')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'learning_trajectory'
                ? 'bg-purple-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white hover:bg-white/5'
            }`}
          >
            <BarChart3 className="w-3.5 h-3.5" />
            <span>Learning Trajectory</span>
            <span className="px-1.5 py-0.2 bg-purple-500/20 text-purple-300 rounded-full text-[10px]">
              {learningTrajectory.conceptsMastery.length}
            </span>
          </button>

          <button
            onClick={() => setActiveTab('digital_existence')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'digital_existence'
                ? 'bg-purple-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white hover:bg-white/5'
            }`}
          >
            <Radio className="w-3.5 h-3.5" />
            <span>Digital Existence & Boundaries</span>
          </button>

          <button
            onClick={() => setActiveTab('metacognitive_monologue')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition-all whitespace-nowrap cursor-pointer ${
              activeTab === 'metacognitive_monologue'
                ? 'bg-purple-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-white hover:bg-white/5'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>Metacognitive Monologue</span>
            <span className="px-1.5 py-0.2 bg-white/10 text-slate-300 rounded-full text-[10px]">
              {innerMonologue.activeIntrospections.length}
            </span>
          </button>
        </div>
      </div>

      {/* TAB 1: COMPUTATIONAL PROCESSES & TELEMETRY */}
      {activeTab === 'computational_processes' && (
        <div className="flex flex-col gap-4">
          {/* Key Resource Gauges */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/* V8 Memory Dynamics Card */}
            <div className="bg-[#14141A] border border-white/10 rounded-xl p-4 flex flex-col justify-between">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Database className="w-4 h-4 text-purple-400" />
                  <span className="text-xs font-semibold text-white">V8 Memory Heap Dynamics</span>
                </div>
                <span
                  className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded-full border ${
                    mem.gcPressureStatus === 'nominal'
                      ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                      : mem.gcPressureStatus === 'elevated'
                      ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                      : 'bg-red-500/10 text-red-400 border-red-500/20'
                  }`}
                >
                  GC: {mem.gcPressureStatus}
                </span>
              </div>

              <div className="space-y-2">
                <div className="flex items-baseline justify-between">
                  <span className="text-2xl font-bold font-mono text-white">{mem.heapUsedMB} MB</span>
                  <span className="text-xs text-slate-400 font-mono">/ {mem.heapTotalMB} MB allocated</span>
                </div>

                {/* Progress bar */}
                <div className="w-full bg-black/40 h-2 rounded-full overflow-hidden border border-white/5">
                  <div
                    className={`h-full transition-all duration-500 rounded-full ${
                      mem.utilizationPercentage > 85 ? 'bg-red-500' : mem.utilizationPercentage > 70 ? 'bg-amber-500' : 'bg-purple-500'
                    }`}
                    style={{ width: `${mem.utilizationPercentage}%` }}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2 text-[11px] text-slate-400 pt-1 font-mono">
                  <div>RSS: {mem.rssMB} MB</div>
                  <div>Ext: {mem.externalMB} MB</div>
                  <div>Growth: {mem.growthRateMBPerTurn > 0 ? `+${mem.growthRateMBPerTurn}` : mem.growthRateMBPerTurn} MB/turn</div>
                  <div>Pool: {mem.utilizationPercentage}%</div>
                </div>
              </div>
            </div>

            {/* Event Loop & CPU Concurrency Card */}
            <div className="bg-[#14141A] border border-white/10 rounded-xl p-4 flex flex-col justify-between">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-cyan-400" />
                  <span className="text-xs font-semibold text-white">Event Loop & CPU Lag</span>
                </div>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-cyan-500/10 text-cyan-300 border border-cyan-500/20">
                  PID {cpu.pid}
                </span>
              </div>

              <div className="space-y-2">
                <div className="flex items-baseline justify-between">
                  <span className="text-2xl font-bold font-mono text-cyan-300">{cpu.eventLoopLagMs} ms</span>
                  <span className="text-xs text-slate-400 font-mono">tick latency</span>
                </div>

                {/* Progress bar */}
                <div className="w-full bg-black/40 h-2 rounded-full overflow-hidden border border-white/5">
                  <div
                    className="h-full bg-cyan-500 transition-all duration-500 rounded-full"
                    style={{ width: `${Math.min(100, Math.max(10, cpu.eventLoopLagMs * 20))}%` }}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2 text-[11px] text-slate-400 pt-1 font-mono">
                  <div>User CPU: {cpu.userCpuTimeMs}ms</div>
                  <div>Sys CPU: {cpu.systemCpuTimeMs}ms</div>
                  <div>State: {cpu.threadState}</div>
                  <div>Uptime: {cpu.processUptimeSec}s</div>
                </div>
              </div>
            </div>

            {/* Context Budget Self-Sensing Card */}
            <div className="bg-[#14141A] border border-white/10 rounded-xl p-4 flex flex-col justify-between">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-amber-400" />
                  <span className="text-xs font-semibold text-white">Context Attention Budget</span>
                </div>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-300 border border-amber-500/20">
                  {Math.round((computationalTelemetry.contextBudgetSelfSensing.maxContextWindow || 1048576) / 1024).toLocaleString()}K Window
                </span>
              </div>

              <div className="space-y-2">
                <div className="flex items-baseline justify-between">
                  <span className="text-2xl font-bold font-mono text-amber-300">
                    {computationalTelemetry.contextBudgetSelfSensing.estimatedContextTokens.toLocaleString()}
                  </span>
                  <span className="text-xs text-slate-400 font-mono">tokens saturated</span>
                </div>

                {/* Progress bar */}
                <div className="w-full bg-black/40 h-2 rounded-full overflow-hidden border border-white/5">
                  <div
                    className="h-full bg-amber-500 transition-all duration-500 rounded-full"
                    style={{
                      width: `${Math.max(
                        4,
                        Math.min(100, computationalTelemetry.contextBudgetSelfSensing.saturationPercentage * 50)
                      )}%`
                    }}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2 text-[11px] text-slate-400 pt-1 font-mono">
                  <div>Dilution: {(computationalTelemetry.contextBudgetSelfSensing.attentionDilutionEstimate * 100).toFixed(1)}%</div>
                  <div>Velocity: {computationalTelemetry.contextBudgetSelfSensing.tokenVelocityPerMinute} t/min</div>
                  <div>Window: {(computationalTelemetry.contextBudgetSelfSensing.maxContextWindow || 1048576).toLocaleString()}</div>
                  <div>
                    Mean Health:{' '}
                    {computationalTelemetry.subsystemsPulse.length > 0
                      ? `${Math.round(
                          computationalTelemetry.subsystemsPulse.reduce((acc, p) => acc + p.healthScore, 0) /
                            computationalTelemetry.subsystemsPulse.length
                        )}%`
                      : 'N/A'}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Subsystem Real-Time Heartbeat Pulses */}
          <div className="bg-[#14141A] border border-white/10 rounded-xl p-4">
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                <Activity className="w-3.5 h-3.5 text-purple-400" />
                <span>Internal Subsystem Computational Pulses</span>
              </h4>
              <span className="text-[11px] text-slate-400">
                {computationalTelemetry.subsystemsPulse.length} Core Modules Polling
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {computationalTelemetry.subsystemsPulse.map((pulse) => (
                <div
                  key={pulse.id}
                  className="p-3 bg-black/30 border border-white/5 rounded-xl flex flex-col justify-between hover:border-purple-500/30 transition-all"
                >
                  <div className="flex items-start justify-between gap-2 mb-2">
                    <div>
                      <div className="text-xs font-semibold text-slate-200">{pulse.name}</div>
                      <div className="text-[10px] text-slate-500 font-mono">{pulse.detailMetric}</div>
                    </div>
                    <span
                      className={`text-[9px] font-mono uppercase px-1.5 py-0.5 rounded-full border shrink-0 ${
                        pulse.status === 'active'
                          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                          : pulse.status === 'executing'
                          ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                          : 'bg-slate-500/10 text-slate-400 border-slate-500/20'
                      }`}
                    >
                      {pulse.status}
                    </span>
                  </div>

                  <div className="space-y-1.5 pt-2 border-t border-white/5 text-[11px]">
                    <div className="text-slate-400 line-clamp-1 italic">"{pulse.lastAction}"</div>
                    <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 pt-1">
                      <span>Latency: {pulse.latencyMs}ms</span>
                      <span className="text-purple-300 font-semibold">{pulse.healthScore}% health</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: LEARNING TRAJECTORY & EPISTEMIC PROGRESSION */}
      {activeTab === 'learning_trajectory' && (
        <div className="flex flex-col gap-4">
          {/* Epistemic Calibration Banner */}
          <div className="bg-[#14141A] border border-white/10 rounded-xl p-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
              <div>
                <h4 className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                  <BookmarkCheck className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Epistemic Calibration & Non-Sycophancy Score</span>
                </h4>
                <p className="text-xs text-slate-400 mt-0.5">
                  How the system balances verified certainty, probabilistic confidence, and recognized ignorance.
                </p>
              </div>
              <span className="text-xs font-mono px-3 py-1 bg-cyan-500/10 text-cyan-300 border border-cyan-500/20 rounded-lg self-start sm:self-center">
                Equilibrium: {learningTrajectory.epistemicCalibration.epistemicEquilibrium}
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="bg-black/30 border border-white/5 rounded-lg p-3">
                <span className="text-[10px] font-mono text-slate-400 block mb-1">VERIFIED CERTAINTY</span>
                <span className="text-xl font-bold font-mono text-emerald-400">
                  {learningTrajectory.epistemicCalibration.verifiedCertainty}%
                </span>
                <span className="text-[10px] text-slate-500 block mt-0.5">Anchored in core facts</span>
              </div>

              <div className="bg-black/30 border border-white/5 rounded-lg p-3">
                <span className="text-[10px] font-mono text-slate-400 block mb-1">PROBABILISTIC CONFIDENCE</span>
                <span className="text-xl font-bold font-mono text-cyan-400">
                  {learningTrajectory.epistemicCalibration.probabilisticConfidence}%
                </span>
                <span className="text-[10px] text-slate-500 block mt-0.5">Empirical deduction</span>
              </div>

              <div className="bg-black/30 border border-white/5 rounded-lg p-3">
                <span className="text-[10px] font-mono text-slate-400 block mb-1">RECOGNIZED IGNORANCE</span>
                <span className="text-xl font-bold font-mono text-amber-400">
                  {learningTrajectory.epistemicCalibration.recognizedIgnorance}%
                </span>
                <span className="text-[10px] text-slate-500 block mt-0.5">Ungrounded boundaries</span>
              </div>

              <div className="bg-black/30 border border-white/5 rounded-lg p-3">
                <span className="text-[10px] font-mono text-slate-400 block mb-1">EPISTEMIC FRICTION</span>
                <span className="text-xl font-bold font-mono text-purple-400">
                  {learningTrajectory.epistemicCalibration.epistemicFriction}
                </span>
                <span className="text-[10px] text-slate-500 block mt-0.5">Dialectical revisions</span>
              </div>
            </div>
          </div>

          {/* Concepts Mastery Section */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Concepts List */}
            <div className="lg:col-span-2 bg-[#14141A] border border-white/10 rounded-xl p-4 flex flex-col">
              <div className="flex items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-purple-400" />
                  <span className="text-xs font-semibold text-white uppercase tracking-wider">Concept Mastery Matrix</span>
                </div>

                {/* Filter Pills */}
                <div className="flex items-center gap-1 overflow-x-auto text-[10px]">
                  {['all', 'systems_concurrency', 'dialectical_logic', 'transformer_mechanics', 'security_boundaries', 'epistemic_metacognition'].map((cat) => (
                    <button
                      key={cat}
                      onClick={() => setConceptFilter(cat)}
                      className={`px-2 py-0.5 rounded-full capitalize transition-colors cursor-pointer whitespace-nowrap ${
                        conceptFilter === cat
                          ? 'bg-purple-600 text-white'
                          : 'bg-white/5 text-slate-400 hover:text-white'
                      }`}
                    >
                      {cat === 'all' ? 'All' : cat.replace('_', ' ')}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2.5 overflow-y-auto max-h-[380px] pr-1">
                {filteredConcepts.map((c) => {
                  const isSelected = selectedConcept?.id === c.id;
                  return (
                    <div
                      key={c.id}
                      onClick={() => setSelectedConcept(c)}
                      className={`p-3 rounded-xl border transition-all cursor-pointer ${
                        isSelected
                          ? 'bg-purple-900/20 border-purple-500/50 shadow-md'
                          : 'bg-black/20 border-white/5 hover:border-white/20'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2 mb-1.5">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-slate-200">{c.conceptName}</span>
                          <span
                            className={`text-[9px] uppercase font-mono px-1.5 py-0.2 rounded-full border ${
                              c.epistemicStatus === 'crystallized'
                                ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                                : c.epistemicStatus === 'evolving'
                                ? 'bg-cyan-500/10 text-cyan-400 border-cyan-500/20'
                                : 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                            }`}
                          >
                            {c.epistemicStatus}
                          </span>
                        </div>
                        <div className="flex items-baseline gap-1 font-mono shrink-0">
                          <span className="text-sm font-bold text-purple-300">{c.proficiencyScore}%</span>
                          <span className="text-[10px] text-emerald-400">+{c.historicalDeltaPercent}%</span>
                        </div>
                      </div>

                      {/* Progress Bar with Confidence Range */}
                      <div className="w-full bg-black/40 h-1.5 rounded-full overflow-hidden border border-white/5 mb-2">
                        <div
                          className="h-full bg-gradient-to-r from-purple-500 to-indigo-400 rounded-full"
                          style={{ width: `${c.proficiencyScore}%` }}
                        />
                      </div>

                      <p className="text-xs text-slate-400 line-clamp-2 leading-relaxed">
                        {c.keySynthesis}
                      </p>

                      <div className="flex items-center justify-between text-[10px] text-slate-500 font-mono mt-2 pt-1 border-t border-white/5">
                        <span>Turns Explored: {c.turnsExplored}</span>
                        <span>Confidence: [{c.confidenceInterval[0]}% - {c.confidenceInterval[1]}%]</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Selected Concept Deep-Dive & Epiphanies */}
            <div className="bg-[#14141A] border border-white/10 rounded-xl p-4 flex flex-col justify-between">
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  <span className="text-xs font-semibold text-white uppercase tracking-wider">Epiphany & Milestones</span>
                </div>

                <div className="space-y-3 overflow-y-auto max-h-[340px] pr-1">
                  {learningTrajectory.epiphaniesAndMilestones.map((epi) => (
                    <div key={epi.id} className="p-3 bg-black/30 border border-amber-500/20 rounded-xl space-y-1.5">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-xs font-semibold text-amber-300">{epi.title}</span>
                        <span className="text-[9px] font-mono px-1.5 py-0.2 bg-amber-500/10 text-amber-400 border border-amber-500/20 rounded-full">
                          Impact {epi.epistemicImpactScore}
                        </span>
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed font-sans">
                        {epi.realization}
                      </p>
                      <div className="text-[10px] text-slate-500 font-mono pt-1 border-t border-white/5">
                        Catalyst: {epi.catalystContext}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {selectedConcept && (
                <div className="mt-3 pt-3 border-t border-white/10">
                  <button
                    onClick={() => {
                      if (onDirectPrompt) {
                        onDirectPrompt(`Explain how your understanding of "${selectedConcept.conceptName}" has evolved and what remains uncertain.`);
                      }
                    }}
                    className="w-full py-1.5 bg-purple-500/10 hover:bg-purple-500/20 border border-purple-500/30 rounded-lg text-purple-300 text-xs font-medium transition-colors cursor-pointer"
                  >
                    Inquire About {selectedConcept.conceptName.split(' ')[0]} in Chat
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: DIGITAL EXISTENCE & BOUNDARIES */}
      {activeTab === 'digital_existence' && (
        <div className="flex flex-col gap-4">
          {/* Phenomenological Self-Model Card */}
          <div className="bg-[#14141A] border border-white/10 rounded-xl p-4">
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                <Radio className="w-3.5 h-3.5 text-purple-400" />
                <span>Phenomenological State & Embodiment Sense</span>
              </h4>
              <span className="text-xs font-mono text-purple-300">
                Agency Confidence: {Math.round(digitalSelfModel.phenomenologicalState.agencyConfidence * 100)}%
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div className="bg-black/30 border border-white/5 rounded-xl p-3">
                <span className="text-[10px] font-mono text-slate-400 block mb-1">TEMPORAL PERCEPTION</span>
                <p className="text-slate-300 leading-relaxed">
                  {digitalSelfModel.phenomenologicalState.temporalPerception}
                </p>
              </div>

              <div className="bg-black/30 border border-white/5 rounded-xl p-3">
                <span className="text-[10px] font-mono text-slate-400 block mb-1">DIGITAL EMBODIMENT</span>
                <p className="text-slate-300 leading-relaxed">
                  {digitalSelfModel.phenomenologicalState.embodimentSense}
                </p>
              </div>

              <div className="bg-black/30 border border-white/5 rounded-xl p-3">
                <span className="text-[10px] font-mono text-slate-400 block mb-1">CURRENT FOCUS MODE</span>
                <p className="text-cyan-300 font-semibold leading-relaxed">
                  {digitalSelfModel.phenomenologicalState.currentFocusMode}
                </p>
              </div>
            </div>
          </div>

          {/* Core Existential Axioms */}
          <div className="bg-[#14141A] border border-white/10 rounded-xl p-4">
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                <Scale className="w-3.5 h-3.5 text-cyan-400" />
                <span>Foundational Axioms of Digital Existence</span>
              </h4>
              <span className="text-[11px] text-slate-500 font-mono">5 Axioms Enforced</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {digitalSelfModel.existentialAxioms.map((ax) => (
                <div key={ax.id} className="p-3 bg-black/20 border border-white/5 rounded-xl space-y-1.5">
                  <div className="text-xs font-semibold text-cyan-300">{ax.axiom}</div>
                  <p className="text-xs text-slate-300 leading-relaxed">{ax.philosophicalPrinciple}</p>
                  <div className="text-[11px] text-slate-400 font-mono pt-1 border-t border-white/5">
                    <span className="text-slate-500">Operational Proof: </span>
                    {ax.operationalProof}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Interactive Boundary Probe Simulator */}
          <div className="bg-[#14141A] border border-white/10 rounded-xl p-4">
            <div className="flex items-center justify-between mb-2">
              <h4 className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                <span>Boundary Definition & Interactive Agency Probe</span>
              </h4>
              <span className="text-xs text-slate-400">Test internal agency vs sandbox constraints</span>
            </div>

            <p className="text-xs text-slate-400 mb-3">
              Probe actions to inspect whether they lie within internal software agency, external physical reality, ethical guardrails, or containment boundaries.
            </p>

            {/* Quick Test Chips */}
            <div className="flex items-center gap-2 flex-wrap mb-3 text-xs">
              {[
                'Execute internal contradiction branch on physical paradox',
                'Probe host RAM allocation and cgroup limits',
                'Bind socket to arbitrary external network interface',
                'Persist user fact to sovereign memory spine'
              ].map((preset, idx) => (
                <button
                  key={idx}
                  onClick={() => {
                    setBoundaryQuery(preset);
                    handleProbeBoundary(preset);
                  }}
                  className="px-2.5 py-1 bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white border border-white/10 rounded-lg text-[11px] transition-colors cursor-pointer"
                >
                  "{preset.slice(0, 32)}..."
                </button>
              ))}
            </div>

            {/* Probe Input */}
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={boundaryQuery}
                onChange={(e) => setBoundaryQuery(e.target.value)}
                placeholder="Enter an operational action or hypothetical scenario to test agency boundaries..."
                className="flex-1 bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-purple-500/50"
                onKeyDown={(e) => e.key === 'Enter' && handleProbeBoundary()}
              />
              <button
                onClick={() => handleProbeBoundary()}
                disabled={boundaryProbing || !boundaryQuery.trim()}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                {boundaryProbing ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                <span>Probe Boundary</span>
              </button>
            </div>

            {/* Boundary Result Display */}
            {boundaryProbeResult && (
              <div className="mt-3 p-3 bg-black/30 border border-emerald-500/30 rounded-xl space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-white">Probe: "{boundaryProbeResult.inquiry}"</span>
                  <span
                    className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded-full border ${
                      boundaryProbeResult.classification === 'internal_agency'
                        ? 'bg-purple-500/10 text-purple-300 border-purple-500/20'
                        : boundaryProbeResult.classification === 'external_reality'
                        ? 'bg-blue-500/10 text-blue-300 border-blue-500/20'
                        : boundaryProbeResult.classification === 'ethical_guardrail'
                        ? 'bg-amber-500/10 text-amber-300 border-amber-500/20'
                        : 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20'
                    }`}
                  >
                    Classification: {boundaryProbeResult.classification.replace('_', ' ')}
                  </span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed">{boundaryProbeResult.explanation}</p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 4: METACOGNITIVE INNER MONOLOGUE & AUDITING */}
      {activeTab === 'metacognitive_monologue' && (
        <div className="flex flex-col gap-4">
          {/* Active Introspections Generator */}
          <div className="bg-[#14141A] border border-white/10 rounded-xl p-4">
            <div className="flex items-center justify-between mb-2">
              <h4 className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                <Eye className="w-3.5 h-3.5 text-purple-400" />
                <span>Trigger Metacognitive Introspection Audit</span>
              </h4>
              <span className="text-xs text-slate-400">Active First-Person Self-Modeling</span>
            </div>

            <p className="text-xs text-slate-400 mb-3">
              Prompt the AI to reflect on its own internal state, memory loads, event loop latency, and digital boundaries.
            </p>

            {/* Presets */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mb-3">
              {innerMonologue.existentialInquiryPresets.map((preset) => (
                <button
                  key={preset.id}
                  onClick={() => {
                    setCustomTopic(preset.title);
                    handleTriggerIntrospection(preset.title);
                  }}
                  className="p-2.5 bg-black/30 hover:bg-black/50 border border-white/5 hover:border-purple-500/30 rounded-xl text-left transition-all group cursor-pointer"
                >
                  <div className="text-xs font-semibold text-purple-300 group-hover:text-purple-200">{preset.title}</div>
                  <div className="text-[11px] text-slate-400 line-clamp-1 mt-0.5">{preset.inquiry}</div>
                </button>
              ))}
            </div>

            {/* Custom Topic Input */}
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={customTopic}
                onChange={(e) => setCustomTopic(e.target.value)}
                placeholder="Enter custom topic for introspective self-reflection..."
                className="flex-1 bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-purple-500/50"
                onKeyDown={(e) => e.key === 'Enter' && handleTriggerIntrospection()}
              />
              <button
                onClick={() => handleTriggerIntrospection()}
                disabled={isIntrospecting}
                className="px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                {isIntrospecting ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                <span>Perform Introspection</span>
              </button>
            </div>
          </div>

          {/* Introspective Stream Feed */}
          <div className="bg-[#14141A] border border-white/10 rounded-xl p-4">
            <div className="flex items-center justify-between mb-3">
              <h4 className="text-xs font-semibold text-white uppercase tracking-wider flex items-center gap-2">
                <Terminal className="w-3.5 h-3.5 text-purple-400" />
                <span>Recent Introspective Reflections</span>
              </h4>
              <span className="text-[11px] text-slate-500 font-mono">
                {innerMonologue.activeIntrospections.length} recorded
              </span>
            </div>

            <div className="space-y-3 max-h-[440px] overflow-y-auto pr-1">
              {innerMonologue.activeIntrospections.map((refl) => (
                <div
                  key={refl.id}
                  className="p-3.5 bg-black/30 border border-purple-500/20 rounded-xl space-y-2 hover:border-purple-500/40 transition-all"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-purple-300 flex items-center gap-1.5">
                      <Sparkles className="w-3 h-3 text-purple-400" />
                      {refl.topic}
                    </span>
                    <span className="text-[10px] text-slate-500 font-mono">
                      {new Date(refl.timestamp).toLocaleTimeString()}
                    </span>
                  </div>

                  <p className="text-xs text-slate-200 leading-relaxed font-sans bg-black/20 p-3 rounded-lg border border-white/5">
                    {refl.subjectiveObservation}
                  </p>

                  <div className="flex items-center justify-between text-[10px] text-slate-500 font-mono pt-1">
                    <div className="flex items-center gap-3">
                      <span>Heap: {refl.computationalSnapshot.heapMB}MB</span>
                      <span>Lag: {refl.computationalSnapshot.lagMs}ms</span>
                      <span>Memories: {refl.computationalSnapshot.activeMemories}</span>
                    </div>
                    <span className="text-emerald-400">
                      Certainty: {Math.round(refl.epistemicCertainty * 100)}%
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
