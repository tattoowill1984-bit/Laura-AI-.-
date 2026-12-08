import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  StepForward,
  Terminal,
  Trash2,
  X
} from 'lucide-react';
import type { AutonomousLearningState, LearningCycleRecord } from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

interface AutonomousLearningPanelProps {
  onReviewInChat?: (prompt: string) => void;
}

const RULE_SOURCE_LABELS: Record<string, string> = {
  user_correction: 'From User Correction',
  turn_failure: 'From Turn Failure',
  autonomous_research: 'From Self-Directed Research',
  workflow_success: 'From Workflow Pattern'
};

export const AutonomousLearningPanel: React.FC<AutonomousLearningPanelProps> = ({
  onReviewInChat
}) => {
  const [state, setState] = useState<AutonomousLearningState | null>(null);
  const [selectedCycleId, setSelectedCycleId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [isToggling, setIsToggling] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Optional collapsed steering drawer (never required for Larua to learn)
  const [showSteer, setShowSteer] = useState(false);
  const [steerTopic, setSteerTopic] = useState('');
  const [steerHypothesis, setSteerHypothesis] = useState('');

  const loadState = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await fetch('/api/learning/state', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to load learning state');
      }
      setState(data.state);
      setSelectedCycleId((prev) => {
        if (prev && data.state?.cycles?.some((c: LearningCycleRecord) => c.id === prev)) {
          return prev;
        }
        return data.state?.cycles?.[0]?.id || null;
      });
      setErrorMsg(null);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to reach learning service');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadState();
  }, [loadState]);

  const handleToggle = async (patch: { enabled?: boolean; autoLearnInBackground?: boolean }) => {
    if (isToggling) return;
    setIsToggling(true);
    try {
      const res = await fetch('/api/learning/toggle', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update settings');
      if (data.state) setState(data.state);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update settings');
    } finally {
      setIsToggling(false);
    }
  };

  const handleSteerQueue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!steerTopic.trim() || isRunning) return;
    setIsRunning(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await fetch('/api/learning/targets', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          topic: steerTopic.trim(),
          questionOrHypothesis: steerHypothesis.trim() || undefined
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to add topic');
      if (data.state) setState(data.state);
      setSteerTopic('');
      setSteerHypothesis('');
      setShowSteer(false);
      setFeedback(`Added "${data.target?.topic}" to Larua's background learning queue.`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to add topic');
    } finally {
      setIsRunning(false);
    }
  };

  const handleTriggerFollowup = async (cycleId: string) => {
    if (isRunning) return;
    setIsRunning(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await fetch(`/api/learning/cycles/${encodeURIComponent(cycleId)}/followup`, {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Follow-up failed');
      if (data.state) setState(data.state);
      if (data.cycle) {
        setSelectedCycleId(data.cycle.id);
        setFeedback(`Follow-up depth ${data.cycle.depth}/${data.cycle.maxDepth}: ${data.cycle.report?.headline}`);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Follow-up failed');
    } finally {
      setIsRunning(false);
    }
  };

  const handleStopTarget = async (targetId: string) => {
    try {
      const res = await fetch(`/api/learning/targets/${encodeURIComponent(targetId)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json();
      if (res.ok && data.success && data.state) {
        setState(data.state);
      }
    } catch {
      // ignore
    }
  };

  const handleDeleteRule = async (ruleId: string) => {
    try {
      const res = await fetch(`/api/learning/rules/${encodeURIComponent(ruleId)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json();
      if (res.ok && data.success && data.state) {
        setState(data.state);
      }
    } catch {
      // ignore
    }
  };

  const handleDeleteCycle = async (cycleId: string) => {
    try {
      const res = await fetch(`/api/learning/cycles/${encodeURIComponent(cycleId)}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json();
      if (res.ok && data.success && data.state) {
        setState(data.state);
        if (selectedCycleId === cycleId) {
          setSelectedCycleId(data.state.cycles?.[0]?.id || null);
        }
      }
    } catch {
      // ignore
    }
  };

  const learnedRules = state?.learnedRules || [];
  const queuedTargets = (state?.targets || []).filter((t) => t.status === 'queued');
  const cycles = state?.cycles || [];
  const activeCycle = cycles.find((c) => c.id === selectedCycleId) || cycles[0] || null;

  return (
    <div className="space-y-4 text-xs text-slate-200">
      {/* Summary Header */}
      <div className="p-3.5 bg-white/[0.03] border border-white/10 rounded-xl space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-medium text-slate-100 flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5 text-indigo-300" />
              <span>Autonomous Learning &amp; Adaptation</span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Larua learns continuously from your corrections, turn failures, and background verification — adapting future responses without manual prompting.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={isToggling || !state}
              onClick={() => handleToggle({ autoLearnInBackground: !state?.autoLearnInBackground })}
              className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium cursor-pointer whitespace-nowrap shrink-0 ${
                state?.autoLearnInBackground
                  ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-200'
                  : 'bg-white/5 border-white/10 text-slate-300'
              }`}
            >
              {state?.autoLearnInBackground ? 'Auto-Learn: On' : 'Auto-Learn: Off'}
            </button>
            <button
              type="button"
              onClick={() => setShowSteer((v) => !v)}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 text-[11px] cursor-pointer whitespace-nowrap shrink-0"
            >
              {showSteer ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <span>Steer Focus</span>
            </button>
            <button
              type="button"
              onClick={loadState}
              disabled={isLoading}
              className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 cursor-pointer shrink-0"
              aria-label="Refresh learning feed"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2 text-[11px] tabular-nums">
          <div className="p-2 rounded-lg bg-[#18181F] border border-white/10">
            <div className="text-slate-400 text-[10px]">Active Learned Rules</div>
            <div className="text-sm font-semibold text-indigo-300">{learnedRules.length}</div>
          </div>
          <div className="p-2 rounded-lg bg-[#18181F] border border-white/10">
            <div className="text-slate-400 text-[10px]">Research Cycles</div>
            <div className="text-sm font-semibold text-white">{state?.totalCyclesRun ?? 0}</div>
          </div>
          <div className="p-2 rounded-lg bg-[#18181F] border border-white/10">
            <div className="text-slate-400 text-[10px]">Retained Findings</div>
            <div className="text-sm font-semibold text-emerald-300">{state?.totalConsolidated ?? 0}</div>
          </div>
        </div>

        {showSteer && (
          <form onSubmit={handleSteerQueue} className="pt-2 border-t border-white/10 space-y-2">
            <div className="text-[11px] text-slate-300">
              Optional: suggest a topic for Larua to investigate in the background.
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                value={steerTopic}
                onChange={(e) => setSteerTopic(e.target.value)}
                placeholder="Topic to investigate autonomously..."
                className="flex-1 min-w-[200px] bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white placeholder:text-slate-500"
              />
              <input
                type="text"
                value={steerHypothesis}
                onChange={(e) => setSteerHypothesis(e.target.value)}
                placeholder="Optional angle or hypothesis..."
                className="flex-1 min-w-[180px] bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white placeholder:text-slate-500"
              />
              <button
                type="submit"
                disabled={isRunning || !steerTopic.trim()}
                className="flex items-center gap-1 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add to Queue</span>
              </button>
            </div>
          </form>
        )}

        {feedback && <div className="text-[11px] text-emerald-300">{feedback}</div>}
        {errorMsg && <div className="text-[11px] text-red-300">{errorMsg}</div>}
      </div>

      {/* Learned Behavioral Rules Applied Automatically in Chat */}
      <div className="p-3.5 bg-white/[0.02] border border-white/10 rounded-xl space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="font-medium text-slate-200 flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-300" />
            <span>Applied Behavioral Rules ({learnedRules.length})</span>
          </div>
          <span className="text-[10px] text-slate-400">Injected automatically on every turn</span>
        </div>

        {learnedRules.length === 0 ? (
          <p className="text-[11px] text-slate-400 leading-relaxed">
            No turn-derived rules recorded yet. As you talk with Larua, correct mistakes, or as background research verifies findings, behavioral rules appear here automatically.
          </p>
        ) : (
          <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
            {learnedRules.map((rule) => (
              <div
                key={rule.id}
                className="p-2.5 rounded-lg bg-[#18181F] border border-white/10 flex items-start justify-between gap-2"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="text-slate-100 leading-snug">{rule.rule}</div>
                  <div className="text-[10px] text-slate-400 flex flex-wrap items-center gap-x-2 tabular-nums">
                    <span>{RULE_SOURCE_LABELS[rule.source] || rule.source}</span>
                    <span>· {Math.round(rule.confidence * 100)}% confidence</span>
                    <span>· Trigger: {rule.trigger}</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleDeleteRule(rule.id)}
                  className="p-1 rounded hover:bg-red-500/20 text-slate-500 hover:text-red-200 cursor-pointer shrink-0"
                  aria-label="Remove learned rule"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Self-Queued Follow-Up & Investigation Backlog */}
      {queuedTargets.length > 0 && (
        <div className="p-3.5 bg-white/[0.02] border border-white/10 rounded-xl space-y-2">
          <div className="font-medium text-slate-200">
            Self-Initiated Queue ({queuedTargets.length})
          </div>
          <div className="space-y-1.5">
            {queuedTargets.map((t) => (
              <div
                key={t.id}
                className="p-2.5 rounded-lg bg-[#18181F] border border-white/10 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-slate-100 truncate">{t.topic}</div>
                  <div className="text-[10px] text-slate-400 truncate tabular-nums">
                    Origin: {t.source.replace(/_/g, ' ')} · Depth {t.depth}/{t.maxDepth} · Priority {t.priority}
                    {t.notBefore ? ` · Scheduled ${new Date(t.notBefore).toLocaleTimeString()}` : ''}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleStopTarget(t.id)}
                  className="px-2 py-1 rounded bg-white/5 hover:bg-red-500/20 text-slate-300 hover:text-red-200 text-[11px] cursor-pointer whitespace-nowrap shrink-0"
                >
                  Dismiss
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Cycle History & 8-Stage Pipeline Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="p-3 bg-white/[0.02] border border-white/10 rounded-xl space-y-2">
          <div className="font-medium text-slate-200">Self-Directed Cycles ({cycles.length})</div>
          {cycles.length === 0 ? (
            <p className="text-[11px] text-slate-400 leading-relaxed">
              No background research cycles finished yet. Larua runs these automatically on background pulses when corrections, contradictions, or knowledge gaps emerge.
            </p>
          ) : (
            <div className="space-y-1.5 max-h-[420px] overflow-y-auto pr-1">
              {cycles.map((c) => {
                const isSelected = activeCycle?.id === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedCycleId(c.id)}
                    className={`w-full text-left p-2.5 rounded-lg border transition-colors cursor-pointer space-y-1 ${
                      isSelected
                        ? 'bg-purple-600/20 border-purple-500/40 text-white'
                        : 'bg-[#18181F] border-white/10 text-slate-300 hover:bg-white/5'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium truncate">
                        #{c.cycleNumber} {c.topic}
                      </span>
                      <span className="font-mono text-[10px] tabular-nums shrink-0 text-slate-300">
                        {c.evaluation?.independentScore ?? 0}/100
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-slate-400 tabular-nums">
                      <span>{c.status.replace(/_/g, ' ')}</span>
                      <span>
                        D{c.depth}/{c.maxDepth} · {c.consolidation?.consolidated ? 'Retained' : 'Unverified'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="lg:col-span-2 p-3.5 bg-white/[0.02] border border-white/10 rounded-xl space-y-3">
          {!activeCycle ? (
            <div className="py-10 text-center text-slate-400 text-[11px]">
              Select a completed cycle to inspect its synthesized takeaway, 8-stage execution log, evidence sources, and memory keys.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-white/10 pb-2.5">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-white">
                    {activeCycle.report?.headline || activeCycle.topic}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    {activeCycle.consolidation?.synthesizedConclusion || activeCycle.questionOrHypothesis}
                  </div>
                  {activeCycle.consolidation?.learnedRule && (
                    <div className="mt-1.5 text-[11px] text-emerald-300">
                      Rule learned: {activeCycle.consolidation.learnedRule}
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  {activeCycle.depth < activeCycle.maxDepth && (
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => handleTriggerFollowup(activeCycle.id)}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-600/80 hover:bg-indigo-500 text-white text-[11px] font-medium cursor-pointer disabled:opacity-40 whitespace-nowrap"
                    >
                      <StepForward className="w-3 h-3" />
                      <span>Deepen</span>
                    </button>
                  )}
                  {onReviewInChat && (
                    <button
                      type="button"
                      onClick={() =>
                        onReviewInChat(
                          `Discuss what you learned in cycle #${activeCycle.cycleNumber} on "${activeCycle.topic}": ${activeCycle.consolidation?.synthesizedConclusion || activeCycle.report?.executiveSummary || ''}`
                        )
                      }
                      className="px-2.5 py-1 rounded-lg bg-white/8 hover:bg-white/15 text-slate-100 text-[11px] cursor-pointer whitespace-nowrap"
                    >
                      Discuss in Chat
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleDeleteCycle(activeCycle.id)}
                    className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-slate-400 hover:text-red-200 cursor-pointer"
                    aria-label="Delete cycle"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {/* 8-Stage Pipeline */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-300">8-Stage Pipeline Execution</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  {activeCycle.stages.map((st) => (
                    <div
                      key={st.stage}
                      className="p-2 rounded-lg bg-[#18181F] border border-white/10 space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-100 flex items-center gap-1 truncate">
                          {st.status === 'completed' ? (
                            <Check className="w-3 h-3 text-emerald-400 shrink-0" />
                          ) : st.status === 'stopped' ? (
                            <Square className="w-3 h-3 text-amber-300 shrink-0" />
                          ) : st.status === 'skipped' ? (
                            <X className="w-3 h-3 text-slate-400 shrink-0" />
                          ) : (
                            <Clock className="w-3 h-3 text-indigo-300 shrink-0" />
                          )}
                          <span className="truncate">{st.label}</span>
                        </span>
                        <span className="font-mono text-[10px] text-slate-400 tabular-nums shrink-0">
                          {st.latencyMs}ms
                        </span>
                      </div>
                      <p className="text-[10px] text-slate-400 leading-snug">{st.summary}</p>
                    </div>
                  ))}
                </div>
              </div>

              {/* Hypothesis Verification & Comparison */}
              {activeCycle.testResult && (
                <div className="space-y-2 pt-1">
                  <div className="text-[11px] font-medium text-slate-300 flex items-center gap-1.5">
                    <Terminal className="w-3.5 h-3.5 text-cyan-300" />
                    <span>Verification &amp; Comparison ({activeCycle.testResult.mode.replace('_', ' ')})</span>
                  </div>

                  {activeCycle.testResult.comparisonRows && activeCycle.testResult.comparisonRows.length > 0 && (
                    <div className="overflow-x-auto rounded-lg border border-white/10">
                      <table className="w-full text-left text-[10px] border-collapse">
                        <thead>
                          <tr className="bg-white/[0.04] border-b border-white/10 text-slate-300">
                            <th className="p-2 font-medium">Criterion</th>
                            <th className="p-2 font-medium">Prior / Baseline</th>
                            <th className="p-2 font-medium">Fresh / Verified</th>
                            <th className="p-2 font-medium">Outcome</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/8 bg-[#18181F]">
                          {activeCycle.testResult.comparisonRows.map((row, idx) => (
                            <tr key={idx}>
                              <td className="p-2 font-medium text-slate-200 align-top">{row.criterion}</td>
                              <td className="p-2 text-slate-400 align-top">{row.candidateA}</td>
                              <td className="p-2 text-slate-300 align-top">{row.candidateB}</td>
                              <td className="p-2 text-indigo-300 font-mono align-top">{row.winnerOrNote}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Evidence Collected */}
              {activeCycle.evidence.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <div className="text-[11px] font-medium text-slate-300">
                    Evidence Collected ({activeCycle.evidence.length})
                  </div>
                  <div className="space-y-1 max-h-40 overflow-y-auto pr-1">
                    {activeCycle.evidence.map((ev) => (
                      <div
                        key={ev.id}
                        className="p-2 rounded-lg bg-[#18181F] border border-white/10 space-y-0.5 text-[10px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-slate-100 truncate">{ev.title}</span>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono text-slate-400">{ev.sourceType}</span>
                            {ev.url && (
                              <a
                                href={ev.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-indigo-300 hover:text-indigo-200 inline-flex items-center gap-0.5"
                              >
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                          </div>
                        </div>
                        <p className="text-slate-400 leading-snug">{ev.excerpt}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Consolidation, Receipt & Follow-Up Summary */}
              <div className="p-2.5 rounded-lg bg-[#18181F] border border-white/10 space-y-1 text-[11px]">
                <div className="text-slate-200 font-medium">
                  Independent Evaluation &amp; Retention
                </div>
                <p className="text-slate-400">{activeCycle.report?.executiveSummary}</p>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] font-mono text-slate-400 pt-1">
                  <span>Score: {activeCycle.evaluation?.independentScore ?? 0}/100</span>
                  <span>
                    Memory:{' '}
                    {activeCycle.consolidation?.consolidated
                      ? activeCycle.consolidation.retainedMemoryKeys.join(', ') || 'consolidated'
                      : 'not written'}
                  </span>
                  {activeCycle.report?.receiptId && <span>Receipt: {activeCycle.report.receiptId}</span>}
                  <span>Next: {activeCycle.followup?.decision || 'stop'}</span>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
