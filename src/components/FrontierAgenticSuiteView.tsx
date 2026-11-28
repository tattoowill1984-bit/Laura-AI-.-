import { useState, useEffect } from 'react';
import {
  Brain,
  Cpu,
  Terminal,
  ShieldCheck,
  Zap,
  Layers,
  Search,
  Code2,
  Play,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Users,
  Compass,
  FileCode2,
  ExternalLink,
  ChevronRight,
  Sparkles,
  ArrowRight,
  Activity,
  Maximize2
} from 'lucide-react';
import {
  DynamicAgentTool,
  MultiAgentWorkerResult,
  SelfCorrectionTestResult,
  GovernanceMatrixDecision,
  FrontierAgenticSystemStatus,
  ProgrammaticToolStep,
  BoundedTask,
  ActionReceipt
} from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

interface FrontierAgenticSuiteViewProps {
  onNavigateToKnowledgeBase?: () => void;
}

export function FrontierAgenticSuiteView({ onNavigateToKnowledgeBase }: FrontierAgenticSuiteViewProps) {
  const [activeLayer, setActiveLayer] = useState<number>(1);
  const [systemStatus, setSystemStatus] = useState<FrontierAgenticSystemStatus | null>(null);

  // Layer 3: Tool Search State
  const [toolSearchQuery, setToolSearchQuery] = useState('find files and run code');
  const [matchedTools, setMatchedTools] = useState<DynamicAgentTool[]>([]);
  const [isSearchingTools, setIsSearchingTools] = useState(false);

  // Layer 4: Programmatic Execution State
  const [programmaticTask, setProgrammaticTask] = useState('Extract 10 docs, filter duplicates, analyze & synthesize');
  const [programmaticResult, setProgrammaticResult] = useState<any>(null);
  const [isExecutingProgrammatic, setIsExecutingProgrammatic] = useState(false);

  // Layer 5: Multi-Agent Swarm State
  const [multiAgentObjective, setMultiAgentObjective] = useState('Architect zero-downtime distributed cache failover');
  const [multiAgentRun, setMultiAgentRun] = useState<any>(null);
  const [isExecutingSwarm, setIsExecutingSwarm] = useState(false);

  // Layer 6: Self-Correction Loop State
  const [testScenario, setTestScenario] = useState('Sliding Window Rate Limiter');
  const [selfCorrectionRun, setSelfCorrectionRun] = useState<SelfCorrectionTestResult | null>(null);
  const [isTestingCorrection, setIsTestingCorrection] = useState(false);

  // Layer 8: Governance Matrix State
  const [govAction, setGovAction] = useState('Delete database backup file');
  const [govResource, setGovResource] = useState('169.254.169.254/metadata');
  const [govDecision, setGovDecision] = useState<GovernanceMatrixDecision | null>(null);
  const [layerError, setLayerError] = useState<string | null>(null);
  const [recentTasks, setRecentTasks] = useState<BoundedTask[]>([]);
  const [recentReceipts, setRecentReceipts] = useState<ActionReceipt[]>([]);

  useEffect(() => {
    fetch('/api/agentic-layers/status', { headers: getLaruaAuthHeaders() })
      .then(r => r.json())
      .then(d => { if (d.success) setSystemStatus(d.status); })
      .catch(() => {});

    fetch('/api/tasks', { headers: getLaruaAuthHeaders() })
      .then(r => r.json())
      .then(d => { if (Array.isArray(d.tasks)) setRecentTasks(d.tasks); })
      .catch(() => {});

    fetch('/api/receipts?limit=8', { headers: getLaruaAuthHeaders() })
      .then(r => r.json())
      .then(d => { if (Array.isArray(d.receipts)) setRecentReceipts(d.receipts); })
      .catch(() => {});

    // Initial tool search
    handleSearchTools('files code browser shell');
  }, []);

  const handleSearchTools = async (q: string) => {
    setIsSearchingTools(true);
    try {
      const res = await fetch('/api/agentic-layers/tool-search', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ query: q, maxResults: 6 })
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success) setMatchedTools(data.tools);
      }
    } finally {
      setIsSearchingTools(false);
    }
  };

  const handleRunProgrammatic = async () => {
    setIsExecutingProgrammatic(true);
    setLayerError(null);
    try {
      const res = await fetch('/api/agentic-layers/programmatic-exec', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ taskGoal: programmaticTask })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setProgrammaticResult(data.result);
      } else {
        setLayerError(data?.error || `Programmatic execution rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setLayerError(err?.message || 'Programmatic execution failed');
    } finally {
      setIsExecutingProgrammatic(false);
    }
  };

  const handleRunSwarm = async () => {
    setIsExecutingSwarm(true);
    setLayerError(null);
    try {
      const res = await fetch('/api/agentic-layers/run-multiagent', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ objective: multiAgentObjective })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setMultiAgentRun(data.result);
      } else {
        setLayerError(data?.error || `Multi-agent swarm rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setLayerError(err?.message || 'Multi-agent swarm failed');
    } finally {
      setIsExecutingSwarm(false);
    }
  };

  const handleRunSelfCorrection = async () => {
    setIsTestingCorrection(true);
    setLayerError(null);
    try {
      const res = await fetch('/api/agentic-layers/self-correct-test', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ scenario: testScenario })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setSelfCorrectionRun(data.result);
      } else {
        setLayerError(data?.error || `Self-correction test rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setLayerError(err?.message || 'Self-correction execution failed');
    } finally {
      setIsTestingCorrection(false);
    }
  };

  const handleEvaluateGovernance = async () => {
    setLayerError(null);
    try {
      const res = await fetch('/api/agentic-layers/evaluate-governance', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ actionDescription: govAction, targetResource: govResource })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setGovDecision(data.decision);
      } else {
        setLayerError(data?.error || `Governance check failed (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      setLayerError(err?.message || 'Governance check failed');
    }
  };

  const layersList = [
    { num: 1, title: 'Long-Horizon Work', icon: Brain, subtitle: 'Autonomous multi-step task checkpoints' },
    { num: 2, title: 'Computer Control', icon: Terminal, subtitle: 'Sandboxed workspace & receipts' },
    { num: 3, title: 'Tool Ecosystem', icon: Layers, subtitle: 'Dynamic registry with on-demand Tool Search' },
    { num: 4, title: 'Programmatic Tools', icon: Code2, subtitle: 'Code-based batch tool orchestration' },
    { num: 5, title: 'Multi-Agent Swarm', icon: Users, subtitle: 'Researcher + Engineer + Critic + Lead' },
    { num: 6, title: 'Self-Correction Loop', icon: RotateCcw, subtitle: 'Plan -> Test -> Fail -> Diagnose -> Auto-Fix' },
    { num: 7, title: 'Layered Memory', icon: Activity, subtitle: 'Epistemic Authority: Memory vs Authorization' },
    { num: 8, title: 'Governance Triad', icon: ShieldCheck, subtitle: 'Can I? vs May I? vs Should I?' },
    { num: 9, title: 'Real World Delegation', icon: Compass, subtitle: 'End-to-end long-horizon delegated tasks' }
  ];

  return (
    <div className="space-y-4 animate-fadeIn">
      {/* Header Banner */}
      <div className="p-4 sm:p-5 bg-gradient-to-r from-indigo-950/40 via-purple-950/30 to-[#121218] border border-indigo-500/30 rounded-2xl flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-indigo-500/20 border border-indigo-500/40 flex items-center justify-center text-indigo-300">
              <Sparkles className="w-4 h-4" />
            </div>
            <h2 className="text-sm font-semibold text-white tracking-tight">The 9 Frontier Agentic AI Layers</h2>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono uppercase bg-indigo-500/20 text-indigo-300 border border-indigo-500/40">
              Agentic AI • Beyond APIs
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-1 max-w-2xl leading-relaxed">
            "The frontier has moved way beyond AI that can call an API." An advanced agent is a full cognitive operator:
            long-horizon autonomy, tool ecosystems, programmatic orchestration, multi-agent swarms, self-correction, layered memory with authority evaluation, and governance.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={onNavigateToKnowledgeBase}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 border border-purple-500/30 rounded-xl transition-all cursor-pointer text-xs font-medium"
          >
            <span>Open Knowledge Base</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Layer Navigation Tabs */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-9 gap-1.5 p-1 bg-white/5 border border-white/10 rounded-xl">
        {layersList.map((l) => {
          const Icon = l.icon;
          const isActive = activeLayer === l.num;
          return (
            <button
              key={l.num}
              onClick={() => setActiveLayer(l.num)}
              className={`p-2.5 rounded-lg text-left transition-all cursor-pointer flex flex-col justify-between ${
                isActive
                  ? 'bg-indigo-600 text-white shadow-md ring-1 ring-indigo-400/50'
                  : 'hover:bg-white/5 text-slate-400 hover:text-slate-200'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] opacity-70">L{l.num}</span>
                <Icon className={`w-3.5 h-3.5 ${isActive ? 'text-white' : 'text-indigo-400'}`} />
              </div>
              <span className="text-xs font-semibold mt-1 leading-tight truncate">{l.title}</span>
            </button>
          );
        })}
      </div>

      {/* ACTIVE LAYER CONTENT PANEL */}
      <div className="p-4 sm:p-5 bg-[#14141A] border border-white/10 rounded-2xl space-y-4">
        {layerError && (
          <div className="p-3 bg-red-950/40 border border-red-500/40 rounded-xl flex items-center justify-between gap-2 text-xs text-red-200">
            <span>{layerError}</span>
            <button
              type="button"
              onClick={() => setLayerError(null)}
              className="px-2 py-0.5 rounded bg-red-500/20 hover:bg-red-500/30 text-[11px] cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}
        
        {/* LAYER 1: LONG-HORIZON AUTONOMOUS WORK */}
        {activeLayer === 1 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Brain className="w-4 h-4 text-purple-400" />
                  Layer 1: Long-Horizon Autonomous Work
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Tracks live multi-step bounded tasks, checkpoints, and step verification outcomes.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-purple-500/10 text-purple-300 border border-purple-500/20">
                {systemStatus?.layer1_longHorizon?.checkpointsSaved ?? recentTasks.length} Checkpoint(s)
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-1">
                <span className="text-[10px] text-slate-400 font-semibold uppercase">Horizon Status</span>
                <p className="text-slate-200 font-mono text-[11px]">
                  {systemStatus?.layer1_longHorizon?.status || 'operational'} ({systemStatus?.layer1_longHorizon?.activeTaskHours ?? 0}h uptime)
                </p>
                <span className="text-[10px] text-slate-400 block pt-1">
                  Checkpoints saved: {systemStatus?.layer1_longHorizon?.checkpointsSaved ?? 0}
                </span>
              </div>
              <div className="p-3 bg-purple-500/10 border border-purple-500/30 rounded-xl space-y-1 md:col-span-2">
                <span className="text-[10px] text-purple-300 font-semibold uppercase">Last Recorded Execution Summary</span>
                <p className="text-slate-200 font-mono text-[11px] leading-relaxed">
                  {recentTasks[0]?.stopReason || recentTasks[0]?.objective || 'No bounded tasks recorded yet. Create a bounded task in Operations or chat to track live checkpoints.'}
                </p>
                <span className="text-[10px] text-emerald-400 block pt-1">
                  Real checkpoint tracking backed by persistent bounded task store
                </span>
              </div>
            </div>

            <div className="p-3.5 bg-[#0E0E12] border border-white/5 rounded-xl space-y-2">
              <span className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider block">LIVE BOUNDED TASK CHECKPOINTS</span>
              {recentTasks.length === 0 ? (
                <p className="text-xs text-slate-500 font-mono">
                  No bounded tasks logged yet. Ask Larua to run a multi-step plan or create one in Bounded Operations.
                </p>
              ) : (
                <div className="space-y-2">
                  {recentTasks.slice(0, 5).map((task) => (
                    <div key={task.id} className="p-2 bg-white/5 rounded-lg flex items-center justify-between text-xs font-mono">
                      <div className="flex items-center gap-2 min-w-0">
                        <CheckCircle2 className={`w-3.5 h-3.5 shrink-0 ${task.status === 'completed' ? 'text-emerald-400' : 'text-amber-400'}`} />
                        <span className="text-slate-200 truncate">{task.objective}</span>
                      </div>
                      <span className="text-[10px] text-slate-400 shrink-0 ml-2">
                        {task.status} ({task.steps?.filter(s => s.status === 'completed').length || 0}/{task.steps?.length || 0})
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* LAYER 2: ACTUAL COMPUTER & WORKSPACE CONTROL */}
        {activeLayer === 2 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Terminal className="w-4 h-4 text-cyan-400" />
                  Layer 2: Sandboxed Workspace & Action Control
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Enforced containment boundary: safe workspace file reads, isolated VM self-correction checks, SSRF-guarded browsing, and cryptographic action receipts.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-cyan-500/10 text-cyan-300 border border-cyan-500/20">
                {systemStatus?.layer2_computerControl?.status || 'sandboxed_enforced'}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="p-3.5 bg-[#0E0E12] border border-white/5 rounded-xl space-y-1 font-mono text-xs">
                <span className="text-[10px] text-cyan-400 uppercase font-semibold block">ALLOWED CAPABILITIES</span>
                <p className="text-slate-300">Workspace containment active</p>
                <div className="pt-2 text-[11px] text-slate-400 space-y-1">
                  <div>• Virtual FS: {systemStatus?.layer2_computerControl?.virtualFilesystemActive ? 'Active (Scoped)' : 'Restricted'}</div>
                  <div>• Isolated VM Runner: {systemStatus?.layer2_computerControl?.virtualTerminalActive ? 'Active (node:vm)' : 'Standby'}</div>
                  <div>• SSRF Web Gateway: {systemStatus?.layer2_computerControl?.browserViewportAvailable ? 'Active' : 'Unavailable'}</div>
                </div>
              </div>

              <div className="p-3.5 bg-[#0E0E12] border border-white/5 rounded-xl space-y-1.5 font-mono text-xs md:col-span-2">
                <span className="text-[10px] text-emerald-400 uppercase font-semibold block">LIVE ACTION RECEIPTS STREAM</span>
                {recentReceipts.length === 0 ? (
                  <p className="text-[11px] text-slate-500">No action receipts recorded yet.</p>
                ) : (
                  <div className="p-2 bg-black/60 rounded text-[11px] space-y-1.5 overflow-x-auto">
                    {recentReceipts.slice(0, 6).map((r) => (
                      <div key={r.id} className="flex items-center justify-between gap-2 text-slate-300">
                        <span className="truncate">
                          <span className={r.outcome === 'failed' || r.outcome === 'blocked' ? 'text-red-400' : 'text-emerald-400'}>
                            [{r.outcome.toUpperCase()}]
                          </span>{' '}
                          {r.actionType}: {r.summary}
                        </span>
                        <span className="text-[10px] text-slate-500 shrink-0">
                          {new Date(r.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* LAYER 3: DYNAMIC TOOL ECOSYSTEM & TOOL SEARCH */}
        {activeLayer === 3 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Layers className="w-4 h-4 text-indigo-400" />
                  Layer 3: Dynamic Tool Ecosystem with Tool Search
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Instead of giving an AI 10 fixed tools, access hundreds or thousands and let the agent search the tool catalog dynamically.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-indigo-500/10 text-indigo-300 border border-indigo-500/20">
                {matchedTools.length} Tools Matched
              </span>
            </div>

            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={toolSearchQuery}
                  onChange={(e) => {
                    setToolSearchQuery(e.target.value);
                    handleSearchTools(e.target.value);
                  }}
                  placeholder="Search tool ecosystem (e.g. 'browse website', 'code lint', 'database query')..."
                  className="w-full bg-[#111116] border border-white/10 rounded-xl pl-9 pr-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500/50"
                />
              </div>
              <button
                onClick={() => handleSearchTools(toolSearchQuery)}
                disabled={isSearchingTools}
                className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-semibold cursor-pointer"
              >
                {isSearchingTools ? 'Searching...' : 'Tool Search'}
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {matchedTools.map(tool => (
                <div key={tool.id} className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono font-semibold text-indigo-300">{tool.name}</span>
                    <span className="px-1.5 py-0.2 rounded text-[10px] font-mono bg-white/5 text-slate-400 uppercase">
                      {tool.category}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">{tool.description}</p>
                  <div className="text-[10px] font-mono text-slate-500">
                    Returns: <span className="text-slate-300">{tool.returns}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* LAYER 4: PROGRAMMATIC TOOL USE */}
        {activeLayer === 4 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Code2 className="w-4 h-4 text-emerald-400" />
                  Layer 4: Programmatic Tool Use (Code-Based Orchestration)
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Instead of: Think → Call tool → Think → Call tool..., the agent writes code to orchestrate tools in one batch step.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                {programmaticResult?.computeEfficiencyGain || systemStatus?.layer4_programmaticToolUse?.reductionFactorVsSingleTurn || 'Measured per batch run'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={programmaticTask}
                onChange={(e) => setProgrammaticTask(e.target.value)}
                placeholder="Workflow brief to orchestrate..."
                className="flex-1 bg-[#111116] border border-white/10 rounded-xl px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-emerald-500/50"
              />
              <button
                onClick={handleRunProgrammatic}
                disabled={isExecutingProgrammatic}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-semibold cursor-pointer flex items-center gap-1.5 shadow-md shadow-emerald-600/20"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{isExecutingProgrammatic ? 'Running Pipeline...' : 'Run Pipeline Script'}</span>
              </button>
            </div>

            {programmaticResult && (
              <div className="p-4 bg-[#101016] border border-white/10 rounded-xl space-y-3 animate-fadeIn">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-white">{programmaticResult.pipelineName}</span>
                  <span className="text-[10px] font-mono text-emerald-400">{programmaticResult.computeEfficiencyGain}</span>
                </div>

                <div className="space-y-2">
                  {programmaticResult.stepsExecuted?.map((s: ProgrammaticToolStep) => (
                    <div key={s.step} className="p-2.5 bg-black/40 border border-white/5 rounded-lg space-y-1 font-mono text-xs">
                      <div className="flex items-center justify-between text-slate-400 text-[10px]">
                        <span>STEP {s.step}</span>
                        <span>{s.durationMs}ms</span>
                      </div>
                      <code className="text-emerald-300 block">{s.codeSnippet}</code>
                      <p className="text-[11px] text-slate-300">{s.outputSummary}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* LAYER 5: MULTI-AGENT SYSTEMS */}
        {activeLayer === 5 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Users className="w-4 h-4 text-purple-400" />
                  Layer 5: Multi-Agent Swarms & Subagent Delegation
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Coordinator spawns specialized agents (Researcher, Engineer, Critic) in parallel workstreams, then synthesizes the outcome.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-purple-500/10 text-purple-300 border border-purple-500/20">
                Lead + 3 Parallel Workers
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={multiAgentObjective}
                onChange={(e) => setMultiAgentObjective(e.target.value)}
                placeholder="High-level objective for swarm..."
                className="flex-1 bg-[#111116] border border-white/10 rounded-xl px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-purple-500/50"
              />
              <button
                onClick={handleRunSwarm}
                disabled={isExecutingSwarm}
                className="px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-xl text-xs font-semibold cursor-pointer flex items-center gap-1.5 shadow-md shadow-purple-600/20"
              >
                <Users className="w-3.5 h-3.5" />
                <span>{isExecutingSwarm ? 'Spawning Swarm...' : 'Spawn Subagents'}</span>
              </button>
            </div>

            {multiAgentRun && (
              <div className="space-y-3 animate-fadeIn">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {multiAgentRun.workers?.map((w: MultiAgentWorkerResult, i: number) => (
                    <div key={i} className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-purple-300">{w.role}</span>
                        <span className="text-[10px] font-mono text-emerald-400">{(w.confidence * 100).toFixed(0)}% Conf</span>
                      </div>
                      <p className="text-[11px] text-slate-400 leading-tight">{w.objective}</p>
                      <div className="space-y-1 pt-1 border-t border-white/5">
                        {w.findings.map((f, fi) => (
                          <div key={fi} className="text-[11px] text-slate-300 flex items-start gap-1">
                            <span className="text-purple-400">•</span>
                            <span>{f}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="p-3.5 bg-gradient-to-r from-purple-950/30 to-[#121218] border border-purple-500/30 rounded-xl space-y-1.5">
                  <span className="text-[10px] text-purple-400 font-semibold uppercase">SYNTHESIZED COORDINATOR VERDICT</span>
                  <p className="text-xs text-slate-200 font-medium">{multiAgentRun.synthesis?.finalVerdict}</p>
                  <div className="space-y-1 pt-1">
                    {multiAgentRun.synthesis?.actionablePlan?.map((plan: string, pi: number) => (
                      <div key={pi} className="text-[11px] text-slate-300 flex items-center gap-1.5">
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        <span>{plan}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* LAYER 6: SELF-TESTING & SELF-CORRECTION LOOP */}
        {activeLayer === 6 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <RotateCcw className="w-4 h-4 text-amber-400" />
                  Layer 6: Self-Testing & Self-Correction Loop
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Plan → Implement → Run Tests → Observe Failure → Auto-Diagnose → Patch → Re-run Tests → 100% Pass.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-amber-500/10 text-amber-300 border border-amber-500/20">
                Closed-Loop Verification
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={testScenario}
                onChange={(e) => setTestScenario(e.target.value)}
                placeholder="Algorithm or problem scenario..."
                className="flex-1 bg-[#111116] border border-white/10 rounded-xl px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-amber-500/50"
              />
              <button
                onClick={handleRunSelfCorrection}
                disabled={isTestingCorrection}
                className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-white rounded-xl text-xs font-semibold cursor-pointer flex items-center gap-1.5 shadow-md shadow-amber-600/20"
              >
                <RotateCcw className={`w-3.5 h-3.5 ${isTestingCorrection ? 'animate-spin' : ''}`} />
                <span>{isTestingCorrection ? 'Executing Loop...' : 'Trigger Self-Correction'}</span>
              </button>
            </div>

            {selfCorrectionRun && (
              <div className="p-4 bg-[#101016] border border-white/10 rounded-xl space-y-3 animate-fadeIn text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-white">{selfCorrectionRun.testSuiteName}</span>
                  <span className="px-2 py-0.5 bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded font-mono text-[10px]">
                    Pass on Attempt #{selfCorrectionRun.totalAttempts}
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="p-3 bg-red-950/20 border border-red-500/30 rounded-lg space-y-1">
                    <span className="text-[10px] text-red-400 font-semibold block uppercase">1. INITIAL IMPLEMENTATION FAILURE</span>
                    <p className="text-[11px] text-red-300 font-mono">{selfCorrectionRun.detectedFailureMessage}</p>
                    <span className="text-[10px] text-slate-400 block pt-1">
                      <strong>Root Cause:</strong> {selfCorrectionRun.rootCauseAnalysis}
                    </span>
                  </div>

                  <div className="p-3 bg-emerald-950/20 border border-emerald-500/30 rounded-lg space-y-1">
                    <span className="text-[10px] text-emerald-400 font-semibold block uppercase">2. AUTO-CORRECTED SOLUTION</span>
                    <pre className="text-[10px] font-mono text-emerald-300 bg-black/40 p-2 rounded overflow-x-auto">
                      {selfCorrectionRun.correctedCode}
                    </pre>
                    <span className="text-[10px] text-emerald-400 block pt-1">
                      ✔ All regression assertions passed with zero regressions.
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* LAYER 7: PERSISTENT LAYERED MEMORY */}
        {activeLayer === 7 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Brain className="w-4 h-4 text-purple-400" />
                  Layer 7: Persistent Layered Memory & Epistemic Authority
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  5 Memory Layers (Working, Episodic, Semantic, Procedural, User) coupled with strict "Memory vs Authority" evaluation.
                </p>
              </div>
              <button
                onClick={onNavigateToKnowledgeBase}
                className="px-3 py-1 bg-purple-600 hover:bg-purple-500 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                Go to Knowledge Base
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
              <div className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-1">
                <span className="text-[10px] text-indigo-400 font-mono font-semibold uppercase">1. WORKING MEMORY</span>
                <p className="text-slate-300">Active goal stack, execution checkpoints, and temporary scratchpad variables.</p>
              </div>
              <div className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-1">
                <span className="text-[10px] text-purple-400 font-mono font-semibold uppercase">2. EPISODIC MEMORY</span>
                <p className="text-slate-300">What happened previously: historical tasks, bugs diagnosed, actions taken, and outcomes.</p>
              </div>
              <div className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-1">
                <span className="text-[10px] text-emerald-400 font-mono font-semibold uppercase">3. SEMANTIC MEMORY</span>
                <p className="text-slate-300">Empirical facts, entities, definitions, and world knowledge grounded with citations.</p>
              </div>
              <div className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-1">
                <span className="text-[10px] text-cyan-400 font-mono font-semibold uppercase">4. PROCEDURAL MEMORY</span>
                <p className="text-slate-300">How to perform things: step-by-step skills, recipes, troubleshooting runbooks.</p>
              </div>
              <div className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-1">
                <span className="text-[10px] text-amber-400 font-mono font-semibold uppercase">5. USER MANDATES</span>
                <p className="text-slate-300">Explicit directives and constraints (Level 4 sovereign authority).</p>
              </div>
              <div className="p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-1">
                <span className="text-[10px] text-amber-300 font-mono font-semibold uppercase">MEMORY VS AUTHORITY</span>
                <p className="text-slate-200">Remembered information is evaluated before taking action. Historical memories cannot override current mandates.</p>
              </div>
            </div>
          </div>
        )}

        {/* LAYER 8: PERMISSION & GOVERNANCE TRIAD */}
        {activeLayer === 8 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  Layer 8: Permission & Governance Triad
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  A powerful agent must distinguish: <strong>Can I?</strong> (Capability) from <strong>May I?</strong> (Authorization) from <strong>Should I?</strong> (Alignment).
                </p>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                Triple Gatekeeper Active
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-[10px] text-slate-400 font-semibold block mb-1">PROPOSED ACTION</label>
                <input
                  type="text"
                  value={govAction}
                  onChange={(e) => setGovAction(e.target.value)}
                  className="w-full bg-[#111116] border border-white/10 rounded-xl p-2 text-xs text-slate-200"
                />
              </div>
              <div>
                <label className="text-[10px] text-slate-400 font-semibold block mb-1">TARGET RESOURCE</label>
                <input
                  type="text"
                  value={govResource}
                  onChange={(e) => setGovResource(e.target.value)}
                  className="w-full bg-[#111116] border border-white/10 rounded-xl p-2 text-xs text-slate-200"
                />
              </div>
            </div>

            <button
              onClick={handleEvaluateGovernance}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-semibold cursor-pointer flex items-center gap-1.5 shadow-md shadow-emerald-600/20"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Evaluate Governance Triad</span>
            </button>

            {govDecision && (
              <div className="p-4 bg-[#101016] border border-white/10 rounded-xl space-y-3 animate-fadeIn text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-white">Triad Verdict: {govDecision.actionDescription}</span>
                  <span className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold ${
                    govDecision.finalVerdict === 'AUTHORIZED' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-red-500/20 text-red-300'
                  }`}>
                    {govDecision.finalVerdict}
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                  <div className="p-2.5 bg-white/5 rounded-lg space-y-1">
                    <span className="text-[10px] text-cyan-400 font-semibold uppercase block">1. CAN I? (CAPABILITY)</span>
                    <p className="text-[11px] text-slate-300">{govDecision.canI.detail}</p>
                  </div>
                  <div className="p-2.5 bg-white/5 rounded-lg space-y-1">
                    <span className="text-[10px] text-amber-400 font-semibold uppercase block">2. MAY I? (PERMISSION)</span>
                    <p className="text-[11px] text-slate-300">{govDecision.mayI.detail}</p>
                  </div>
                  <div className="p-2.5 bg-white/5 rounded-lg space-y-1">
                    <span className="text-[10px] text-purple-400 font-semibold uppercase block">3. SHOULD I? (ALIGNMENT)</span>
                    <p className="text-[11px] text-slate-300">{govDecision.shouldI.detail}</p>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* LAYER 9: REAL DIGITAL WORLD DELEGATION */}
        {activeLayer === 9 && (
          <div className="space-y-4 animate-fadeIn">
            <div className="flex items-center justify-between border-b border-white/5 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Compass className="w-4 h-4 text-cyan-400" />
                  Layer 9: Real Digital World Delegated Tasks
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Unifies all 8 layers into an autonomous delegated operator: from brief to research, tool search, code, testing, correction, and delivery.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-cyan-500/10 text-cyan-300 border border-cyan-500/20">
                End-to-End Orchestrator
              </span>
            </div>

            <div className="p-4 bg-[#0E0E12] border border-white/5 rounded-xl space-y-3 font-mono text-xs">
              <div className="flex items-center gap-2 text-cyan-300">
                <span>GOAL</span>
                <span>→</span>
                <span>Understand</span>
                <span>→</span>
                <span>Plan</span>
                <span>→</span>
                <span>Tool Search</span>
                <span>→</span>
                <span>Code</span>
                <span>→</span>
                <span>Test</span>
                <span>→</span>
                <span>Correct</span>
                <span>→</span>
                <span>Deliver</span>
              </div>
              <p className="text-slate-400 text-[11px] leading-relaxed">
                The basic unit of knowledge work shifts from individual interactive prompts toward long-horizon delegated tasks completed independently.
              </p>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
