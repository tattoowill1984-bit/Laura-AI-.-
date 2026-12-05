import React, { useState, useEffect } from 'react';
import {
  Sparkles,
  Play,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Shield,
  Code,
  FileText,
  Search,
  Check,
  ChevronDown,
  ChevronUp,
  Cpu,
  RefreshCw,
  Eye,
  Sliders,
  Zap,
  Terminal,
  X
} from 'lucide-react';
import {
  ProactiveTask,
  ProactiveEngineStatus,
  ProactiveTaskCategory,
  ProactiveArtifact
} from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

export function ProactiveTaskEngineView() {
  const [status, setStatus] = useState<ProactiveEngineStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [selectedArtifact, setSelectedArtifact] = useState<{ task: ProactiveTask; artifact: ProactiveArtifact } | null>(null);
  const [expandedLogsTaskId, setExpandedLogsTaskId] = useState<string | null>(null);
  const [copiedArtifact, setCopiedArtifact] = useState(false);
  const [customPrompt, setCustomPrompt] = useState('');
  const [scanning, setScanning] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const fetchStatus = async () => {
    try {
      const res = await fetch('/api/proactive/status', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setStatus(data.status);
        }
      }
    } catch (err) {
      console.error('Failed to fetch proactive status:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 8000);
    return () => clearInterval(interval);
  }, []);

  const handleToggleAutonomous = async () => {
    if (!status) return;
    setActionError(null);
    try {
      const res = await fetch('/api/proactive/mode', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ enabled: !status.autonomousMode })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setStatus(data.status);
      } else {
        setActionError(data?.error || `Mode update rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Error toggling autonomous mode');
    }
  };

  const handleExecuteTask = async (taskId: string) => {
    setActionLoading(taskId);
    setActionError(null);
    try {
      const res = await fetch('/api/proactive/execute', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ taskId, mode: 'manual' })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setStatus(data.status);
        if (data.task?.artifact) {
          setSelectedArtifact({ task: data.task, artifact: data.task.artifact });
        }
      } else {
        setActionError(data?.error || `Execution rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Error executing proactive task');
    } finally {
      setActionLoading(null);
    }
  };

  const handleDismissTask = async (taskId: string) => {
    setActionError(null);
    try {
      const res = await fetch('/api/proactive/dismiss', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ taskId })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.status) {
        setStatus(data.status);
      } else if (!res.ok) {
        setActionError(data?.error || `Dismiss rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Error dismissing task');
    }
  };

  const handleManualScan = async () => {
    setScanning(true);
    setActionError(null);
    try {
      const res = await fetch('/api/proactive/anticipate', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          prompt: customPrompt || 'Analyze project state for missing edge cases and potential security or performance bottlenecks'
        })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.status) {
        setStatus(data.status);
        setCustomPrompt('');
      } else if (!res.ok) {
        setActionError(data?.error || `Anticipation scan rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Error running manual anticipation scan');
    } finally {
      setScanning(false);
    }
  };

  const handleCopyArtifact = (content: string) => {
    navigator.clipboard.writeText(content);
    setCopiedArtifact(true);
    setTimeout(() => setCopiedArtifact(false), 2000);
  };

  if (loading && !status) {
    return (
      <div className="flex flex-col items-center justify-center p-12 text-slate-400 space-y-3">
        <RefreshCw className="w-6 h-6 animate-spin text-purple-400" />
        <span className="text-sm">Connecting to Proactive Task Execution Engine...</span>
      </div>
    );
  }

  const allTasks = [...(status?.activeTasks || []), ...(status?.recentCompletedTasks || [])];
  // Deduplicate by ID
  const uniqueTasksMap = new Map<string, ProactiveTask>();
  allTasks.forEach((t) => uniqueTasksMap.set(t.id, t));
  const uniqueTasks = Array.from(uniqueTasksMap.values());

  const filteredTasks = uniqueTasks.filter((task) => {
    if (selectedCategory === 'all') return true;
    if (selectedCategory === 'pending') return task.status === 'anticipated' || task.status === 'queued';
    if (selectedCategory === 'completed') return task.status === 'completed';
    return task.category === selectedCategory;
  });

  const getCategoryIcon = (cat: ProactiveTaskCategory) => {
    switch (cat) {
      case 'anticipation':
        return <Zap className="w-3.5 h-3.5 text-amber-400" />;
      case 'preventative_security':
        return <Shield className="w-3.5 h-3.5 text-rose-400" />;
      case 'code_hygiene':
        return <Code className="w-3.5 h-3.5 text-blue-400" />;
      case 'knowledge_synthesis':
        return <Sparkles className="w-3.5 h-3.5 text-purple-400" />;
      default:
        return <Terminal className="w-3.5 h-3.5 text-slate-400" />;
    }
  };

  return (
    <div className="space-y-6">
      {/* Top Banner & Autonomous Controls */}
      <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-r from-purple-950/40 via-slate-900/80 to-blue-950/40 border border-purple-500/20 backdrop-blur-md">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="p-1.5 rounded-lg bg-purple-500/20 text-purple-300 border border-purple-500/30">
                <Sparkles className="w-4 h-4" />
              </span>
              <h2 className="text-base font-bold text-white tracking-wide">
                Proactive Task Execution Engine
              </h2>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-mono uppercase tracking-wider border ${
                  status?.autonomousMode
                    ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                    : 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                }`}
              >
                {status?.autonomousMode ? 'Autonomous Mode: Active' : 'Autonomous Mode: Paused'}
              </span>
            </div>
            <p className="text-xs text-slate-300 max-w-2xl leading-relaxed">
              Continuously scans workspace state, operational attention items, security hygiene, and schedule readiness to run low-risk proactive tasks and generate inspectable artifacts.
            </p>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={handleToggleAutonomous}
              className={`flex items-center gap-2.5 px-3 py-2 rounded-xl border transition-colors cursor-pointer ${
                status?.autonomousMode
                  ? 'bg-emerald-950/40 border-emerald-500/30 hover:bg-emerald-950/60'
                  : 'bg-black/40 border-white/10 hover:bg-white/5'
              }`}
              title="Toggle live server autonomous execution mode"
            >
              <div className="text-right">
                <div className="text-[11px] font-semibold text-purple-300">Autonomous Execution</div>
                <div className={`text-[10px] font-mono ${status?.autonomousMode ? 'text-emerald-400' : 'text-amber-300'}`}>
                  {status?.autonomousMode
                    ? `Enabled (≥${Math.round((status.autoExecutionConfidenceThreshold ?? 0.75) * 100)}% conf)`
                    : 'Paused (Manual Run)'}
                </div>
              </div>
              <div className="w-8 h-8 rounded-lg bg-purple-500/20 border border-purple-500/30 flex items-center justify-center text-purple-300">
                <Zap className={`w-4 h-4 ${status?.autonomousMode ? 'text-emerald-400' : 'text-slate-400'}`} />
              </div>
            </button>
          </div>
        </div>

        {/* Metrics Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4 pt-4 border-t border-white/10">
          <div className="px-3 py-2 rounded-xl bg-white/5 border border-white/5">
            <span className="text-[10px] text-slate-400 block uppercase tracking-wider font-semibold">
              Tasks Anticipated
            </span>
            <span className="text-lg font-bold text-white font-mono">
              {status?.metrics.totalAnticipated ?? 0}
            </span>
          </div>

          <div className="px-3 py-2 rounded-xl bg-white/5 border border-white/5">
            <span className="text-[10px] text-slate-400 block uppercase tracking-wider font-semibold">
              Autonomous Runs
            </span>
            <span className="text-lg font-bold text-purple-400 font-mono">
              {status?.metrics.totalExecutedAutonomously ?? 0}
            </span>
          </div>

          <div className="px-3 py-2 rounded-xl bg-white/5 border border-white/5">
            <span className="text-[10px] text-slate-400 block uppercase tracking-wider font-semibold">
              Success Rate
            </span>
            <span className="text-lg font-bold text-emerald-400 font-mono">
              {status?.metrics.autonomousSuccessRate ?? 0}%
            </span>
          </div>

          <div className="px-3 py-2 rounded-xl bg-white/5 border border-white/5">
            <span className="text-[10px] text-slate-400 block uppercase tracking-wider font-semibold">
              Avg Execution (s)
            </span>
            <span className="text-lg font-bold text-cyan-400 font-mono">
              {status?.metrics.avgComputeSavedSec ?? 0}s
            </span>
          </div>
        </div>
      </div>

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

      {/* Manual Need Anticipation Bar */}
      <div className="p-3.5 rounded-xl bg-black/40 border border-white/10 flex flex-col sm:flex-row items-center gap-2.5">
        <div className="flex items-center gap-2 text-xs text-purple-300 shrink-0">
          <Sliders className="w-4 h-4" />
          <span className="font-semibold">Task Anticipation Context:</span>
        </div>
        <input
          type="text"
          value={customPrompt}
          onChange={(e) => setCustomPrompt(e.target.value)}
          placeholder="e.g. 'Deploying distributed payment webhook handler' or leave empty for general AST scan..."
          className="w-full bg-slate-900/90 text-xs text-slate-200 placeholder-slate-500 px-3 py-2 rounded-lg border border-white/10 focus:outline-none focus:border-purple-500/50"
          onKeyDown={(e) => {
            if (e.key === 'Enter') handleManualScan();
          }}
        />
        <button
          type="button"
          onClick={handleManualScan}
          disabled={scanning}
          className="w-full sm:w-auto px-4 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg transition-colors cursor-pointer shrink-0 flex items-center justify-center gap-1.5 shadow-sm"
        >
          {scanning ? (
            <>
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              <span>Scanning...</span>
            </>
          ) : (
            <>
              <Sparkles className="w-3.5 h-3.5" />
              <span>Anticipate Tasks</span>
            </>
          )}
        </button>
      </div>

      {/* Category Filter Pills */}
      <div className="flex flex-wrap items-center gap-1.5">
        {[
          { id: 'all', label: 'All Tasks' },
          { id: 'pending', label: 'Pending Execution' },
          { id: 'completed', label: 'Autonomously Completed' },
          { id: 'anticipation', label: 'Anticipated Next-Steps' },
          { id: 'preventative_security', label: 'Security Audits' },
          { id: 'code_hygiene', label: 'Code Hygiene' },
          { id: 'knowledge_synthesis', label: 'Knowledge Synthesis' }
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setSelectedCategory(tab.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
              selectedCategory === tab.id
                ? 'bg-purple-600 text-white shadow-sm'
                : 'bg-white/5 text-slate-400 hover:text-white hover:bg-white/10'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Tasks List */}
      <div className="space-y-3">
        {filteredTasks.length === 0 ? (
          <div className="p-8 text-center rounded-xl bg-black/20 border border-white/5 text-slate-500 text-xs">
            No proactive tasks matching this category filter.
          </div>
        ) : (
          filteredTasks.map((task) => {
            const isCompleted = task.status === 'completed';
            const isExecuting = actionLoading === task.id || task.status === 'executing';
            const showLogs = expandedLogsTaskId === task.id;

            return (
              <div
                key={task.id}
                className="p-4 rounded-xl bg-slate-900/60 border border-white/10 hover:border-purple-500/30 transition-all space-y-3"
              >
                {/* Task Header */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex items-start gap-2.5">
                    <span className="p-1.5 rounded-lg bg-white/5 border border-white/10 shrink-0 mt-0.5">
                      {getCategoryIcon(task.category)}
                    </span>
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-sm font-semibold text-white">{task.title}</h3>
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold border ${
                            isCompleted
                              ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                              : task.status === 'failed'
                              ? 'bg-red-500/10 text-red-300 border-red-500/30'
                              : task.status === 'requires_confirmation'
                              ? 'bg-amber-500/10 text-amber-300 border-amber-500/30'
                              : 'bg-blue-500/10 text-blue-300 border-blue-500/30'
                          }`}
                        >
                          {task.status.toUpperCase()}
                        </span>
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono text-slate-400 bg-white/5">
                          {(task.confidence * 100).toFixed(0)}% confidence
                        </span>
                      </div>
                      <p className="text-xs text-slate-300 mt-1">{task.description}</p>
                    </div>
                  </div>

                  {/* Action Controls */}
                  <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                    {task.artifact && (
                      <button
                        type="button"
                        onClick={() => setSelectedArtifact({ task, artifact: task.artifact! })}
                        className="flex items-center gap-1 px-2.5 py-1.5 bg-purple-500/10 hover:bg-purple-500/20 text-purple-300 border border-purple-500/30 rounded-lg text-xs font-medium transition-colors cursor-pointer"
                        title="View generated artifact"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>Artifact</span>
                      </button>
                    )}

                    {!isCompleted && (
                      <button
                        type="button"
                        onClick={() => handleExecuteTask(task.id)}
                        disabled={isExecuting}
                        className="flex items-center gap-1 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 shadow-sm"
                      >
                        {isExecuting ? (
                          <>
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                            <span>Executing...</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-3.5 h-3.5" />
                            <span>Run Now</span>
                          </>
                        )}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setExpandedLogsTaskId(showLogs ? null : task.id)}
                      className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-white/5 cursor-pointer"
                      title="Toggle execution logs"
                    >
                      {showLogs ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {/* Trigger Context & Metadata */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400 pt-1 border-t border-white/5">
                  <span className="flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    <span>{new Date(task.createdAt).toLocaleTimeString()}</span>
                  </span>
                  <span>
                    <strong>Context:</strong> {task.triggerContext}
                  </span>
                  {task.estimatedComputeMs && (
                    <span className="text-cyan-400 font-mono">
                      Compute: {task.estimatedComputeMs}ms
                    </span>
                  )}
                </div>

                {/* Collapsible Execution Logs */}
                {showLogs && (
                  <div className="p-3 bg-black/60 rounded-lg border border-white/5 space-y-1 text-[11px] font-mono text-slate-300">
                    <div className="text-[10px] text-purple-400 font-bold uppercase tracking-wider mb-1">
                      Autonomous Execution Audit Trace:
                    </div>
                    {(task.executionLogs && task.executionLogs.length > 0
                      ? task.executionLogs
                      : ['[Sentinel] Task anticipated and registered in sovereign state queue.']
                    ).map((log, lIdx) => (
                      <div key={lIdx} className="text-slate-400">
                        {log}
                      </div>
                    ))}
                    {task.autonomousActionsTaken && task.autonomousActionsTaken.length > 0 && (
                      <div className="pt-2 mt-2 border-t border-white/10">
                        <div className="text-[10px] text-emerald-400 font-bold uppercase tracking-wider mb-1">
                          Actions Executed:
                        </div>
                        {task.autonomousActionsTaken.map((action, aIdx) => (
                          <div key={aIdx} className="flex items-center gap-1 text-emerald-300/90">
                            <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                            <span>{action}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Artifact Inspection Modal */}
      {selectedArtifact && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-150">
          <div className="w-full max-w-3xl max-h-[85vh] bg-slate-900 border border-purple-500/30 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="p-4 border-b border-white/10 flex items-center justify-between bg-white/5">
              <div className="flex items-center gap-2">
                <span className="p-1.5 rounded-lg bg-purple-500/20 text-purple-300 border border-purple-500/30">
                  <FileText className="w-4 h-4" />
                </span>
                <div>
                  <h3 className="text-sm font-bold text-white">
                    {selectedArtifact.artifact.title}
                  </h3>
                  <span className="text-[10px] text-slate-400">
                    Generated for "{selectedArtifact.task.title}"
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleCopyArtifact(selectedArtifact.artifact.content)}
                  className="flex items-center gap-1 px-2.5 py-1.5 bg-white/10 hover:bg-white/15 text-slate-200 rounded-lg text-xs font-medium transition-colors cursor-pointer"
                >
                  {copiedArtifact ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      <span className="text-emerald-400">Copied!</span>
                    </>
                  ) : (
                    <>
                      <Code className="w-3.5 h-3.5" />
                      <span>Copy Artifact</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setSelectedArtifact(null)}
                  className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-white/10 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Modal Content Body */}
            <div className="p-4 overflow-y-auto font-mono text-xs text-slate-200 bg-black/40 space-y-2 whitespace-pre-wrap leading-relaxed">
              {selectedArtifact.artifact.content}
            </div>

            {/* Modal Footer */}
            <div className="p-3 border-t border-white/10 bg-white/5 flex items-center justify-between text-[11px] text-slate-400">
              <span>Artifact Type: {selectedArtifact.artifact.type.toUpperCase()}</span>
              <span>Language: {selectedArtifact.artifact.language || 'text'}</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
