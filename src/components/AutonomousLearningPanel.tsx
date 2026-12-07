import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Play,
  Plus,
  RefreshCw,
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

  const [topic, setTopic] = useState('');
  const [hypothesis, setHypothesis] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [urlsText, setUrlsText] = useState('');
  const [maxDepth, setMaxDepth] = useState<number>(2);
  const [showAdvanced, setShowAdvanced] = useState(false);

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

  const parseUrls = (raw: string): string[] | undefined => {
    const list = raw
      .split(/[\n,]+/)
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//i.test(u));
    return list.length > 0 ? list.slice(0, 3) : undefined;
  };

  const handleRunCycle = async (autoPick = false, targetId?: string) => {
    if (isRunning) return;
    if (!autoPick && !targetId && !topic.trim()) return;
    setIsRunning(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await fetch('/api/learning/run', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(
          targetId
            ? { targetId }
            : autoPick
            ? { autoPick: true }
            : {
                topic: topic.trim(),
                questionOrHypothesis: hypothesis.trim() || undefined,
                verificationCode: verificationCode.trim() || undefined,
                urlsToInspect: parseUrls(urlsText),
                maxDepth
              }
        )
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Learning cycle failed');
      }
      if (data.state) setState(data.state);
      if (data.cycle) {
        setSelectedCycleId(data.cycle.id);
        setFeedback(data.cycle.report?.headline || `Completed learning cycle on "${data.cycle.topic}".`);
      } else {
        setFeedback('No eligible unprompted target needed learning right now (topic cooldown active).');
      }
      if (!autoPick && !targetId) {
        setTopic('');
        setHypothesis('');
        setVerificationCode('');
        setUrlsText('');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Learning cycle failed');
    } finally {
      setIsRunning(false);
    }
  };

  const handleQueueTarget = async () => {
    if (!topic.trim() || isRunning) return;
    setIsRunning(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await fetch('/api/learning/targets', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          topic: topic.trim(),
          questionOrHypothesis: hypothesis.trim() || undefined,
          verificationCode: verificationCode.trim() || undefined,
          urlsToInspect: parseUrls(urlsText),
          maxDepth
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to queue target');
      }
      if (data.state) setState(data.state);
      setTopic('');
      setHypothesis('');
      setVerificationCode('');
      setUrlsText('');
      setFeedback(`Queued learning target "${data.target?.topic}".`);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to queue target');
    } finally {
      setIsRunning(false);
    }
  };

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

  const queuedTargets = (state?.targets || []).filter((t) => t.status === 'queued');
  const cycles = state?.cycles || [];
  const activeCycle = cycles.find((c) => c.id === selectedCycleId) || cycles[0] || null;

  return (
    <div className="space-y-4 text-xs text-slate-200">
      {/* Header & Controls */}
      <div className="p-3.5 bg-white/[0.03] border border-white/10 rounded-xl space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-medium text-slate-100 flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5 text-indigo-300" />
              <span>Autonomous Learning Loop</span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Selects targets, gathers bounded evidence, runs sandboxed tests or comparisons, evaluates rigor independently, retains verified knowledge, and schedules follow-up or stops.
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
              {state?.autoLearnInBackground ? 'Background Auto-Learn: On' : 'Background Auto-Learn: Off'}
            </button>
            <button
              type="button"
              onClick={loadState}
              disabled={isLoading}
              className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 cursor-pointer shrink-0"
              aria-label="Refresh learning state"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2 text-[11px] tabular-nums">
          <div className="p-2 rounded-lg bg-[#18181F] border border-white/10">
            <div className="text-slate-400 text-[10px]">Cycles Completed</div>
            <div className="text-sm font-semibold text-white">{state?.totalCyclesRun ?? 0}</div>
          </div>
          <div className="p-2 rounded-lg bg-[#18181F] border border-white/10">
            <div className="text-slate-400 text-[10px]">Retained in Memory</div>
            <div className="text-sm font-semibold text-emerald-300">{state?.totalConsolidated ?? 0}</div>
          </div>
          <div className="p-2 rounded-lg bg-[#18181F] border border-white/10">
            <div className="text-slate-400 text-[10px]">Queued Targets</div>
            <div className="text-sm font-semibold text-indigo-300">{queuedTargets.length}</div>
          </div>
        </div>
      </div>

      {/* Run / Queue Learning Target */}
      <div className="p-3.5 bg-white/[0.03] border border-white/10 rounded-xl space-y-2.5">
        <div className="font-medium text-slate-100">Start or Queue Learning Target</div>
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
          <input
            type="text"
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            placeholder="Topic to investigate (e.g. SQLite WAL concurrency limits)"
            className="sm:col-span-3 bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white placeholder:text-slate-500"
          />
          <select
            value={maxDepth}
            onChange={(e) => setMaxDepth(Number(e.target.value))}
            aria-label="Max follow-up depth"
            className="bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white"
          >
            <option value={1}>Max Depth: 1</option>
            <option value={2}>Max Depth: 2</option>
            <option value={3}>Max Depth: 3</option>
            <option value={4}>Max Depth: 4</option>
          </select>
        </div>

        <input
          type="text"
          value={hypothesis}
          onChange={(e) => setHypothesis(e.target.value)}
          placeholder="Optional question or hypothesis to test & compare..."
          className="w-full bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white placeholder:text-slate-500"
        />

        <button
          type="button"
          onClick={() => setShowAdvanced((v) => !v)}
          className="flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
        >
          {showAdvanced ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          <span>Optional Sandbox Assertion Code &amp; URLs</span>
        </button>

        {showAdvanced && (
          <div className="space-y-2 pt-1">
            <textarea
              rows={3}
              value={verificationCode}
              onChange={(e) => setVerificationCode(e.target.value)}
              placeholder="Optional JS assertion executed in isolated node:vm sandbox (e.g. assert(2 + 2 === 4); return 'ok';)"
              className="w-full bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-[11px] font-mono text-slate-100 placeholder:text-slate-500"
            />
            <input
              type="text"
              value={urlsText}
              onChange={(e) => setUrlsText(e.target.value)}
              placeholder="Optional comma-separated public URLs to inspect (https://...)"
              className="w-full bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
            />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="button"
            disabled={isRunning || !topic.trim()}
            onClick={() => handleRunCycle(false)}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{isRunning ? 'Running...' : 'Run Learning Cycle'}</span>
          </button>
          <button
            type="button"
            disabled={isRunning}
            onClick={() => handleRunCycle(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-white/8 hover:bg-white/15 disabled:opacity-40 border border-white/10 text-slate-100 rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap shrink-0"
          >
            <StepForward className="w-3.5 h-3.5 text-indigo-300" />
            <span>Auto-Pick Topic</span>
          </button>
          <button
            type="button"
            disabled={isRunning || !topic.trim()}
            onClick={handleQueueTarget}
            className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 text-slate-200 rounded-lg text-xs cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Queue</span>
          </button>
        </div>

        {feedback && <div className="text-[11px] text-emerald-300">{feedback}</div>}
        {errorMsg && <div className="text-[11px] text-red-300">{errorMsg}</div>}
      </div>

      {/* Queued Targets */}
      {queuedTargets.length > 0 && (
        <div className="p-3.5 bg-white/[0.02] border border-white/10 rounded-xl space-y-2">
          <div className="font-medium text-slate-200">Queued Targets ({queuedTargets.length})</div>
          <div className="space-y-1.5">
            {queuedTargets.map((t) => (
              <div
                key={t.id}
                className="p-2.5 rounded-lg bg-[#18181F] border border-white/10 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-slate-100 truncate">{t.topic}</div>
                  <div className="text-[10px] text-slate-400 truncate tabular-nums">
                    Source: {t.source} · Depth {t.depth}/{t.maxDepth} · Priority {t.priority}
                    {t.notBefore ? ` · Scheduled ${new Date(t.notBefore).toLocaleTimeString()}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => handleRunCycle(false, t.id)}
                    className="px-2.5 py-1 rounded bg-purple-600/80 hover:bg-purple-500 text-white text-[11px] font-medium cursor-pointer disabled:opacity-40 whitespace-nowrap"
                  >
                    Run Now
                  </button>
                  <button
                    type="button"
                    onClick={() => handleStopTarget(t.id)}
                    className="px-2 py-1 rounded bg-white/5 hover:bg-red-500/20 text-slate-300 hover:text-red-200 text-[11px] cursor-pointer whitespace-nowrap"
                  >
                    Stop
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Cycle History Selector & 8-Stage Pipeline Inspector */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        <div className="p-3 bg-white/[0.02] border border-white/10 rounded-xl space-y-2">
          <div className="font-medium text-slate-200">Recent Cycles ({cycles.length})</div>
          {cycles.length === 0 ? (
            <p className="text-[11px] text-slate-400 leading-relaxed">
              No learning cycles recorded yet. Enter a topic above or click &ldquo;Auto-Pick Topic&rdquo; to run all 8 stages.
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
                      <span>{c.status.replace('_', ' ')}</span>
                      <span>
                        D{c.depth}/{c.maxDepth} · {c.consolidation?.consolidated ? 'Saved' : 'Not saved'}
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
              Select a learning cycle to inspect its 8 pipeline stages, evidence sources, test comparisons, and retained memory keys.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-white/10 pb-2.5">
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-white">
                    {activeCycle.report?.headline || activeCycle.topic}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    {activeCycle.questionOrHypothesis}
                  </div>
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
                      <span>Run Follow-Up</span>
                    </button>
                  )}
                  {onReviewInChat && (
                    <button
                      type="button"
                      onClick={() =>
                        onReviewInChat(
                          `Review the findings from autonomous learning cycle #${activeCycle.cycleNumber} on "${activeCycle.topic}" (score ${activeCycle.evaluation?.independentScore ?? 0}/100): ${activeCycle.report?.executiveSummary || ''}`
                        )
                      }
                      className="px-2.5 py-1 rounded-lg bg-white/8 hover:bg-white/15 text-slate-100 text-[11px] cursor-pointer whitespace-nowrap"
                    >
                      Review in Chat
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

              {/* Sandbox Output & Comparison Matrix */}
              {activeCycle.testResult && (
                <div className="space-y-2 pt-1">
                  <div className="text-[11px] font-medium text-slate-300 flex items-center gap-1.5">
                    <Terminal className="w-3.5 h-3.5 text-cyan-300" />
                    <span>Test &amp; Comparison ({activeCycle.testResult.mode.replace('_', ' ')})</span>
                  </div>

                  {(activeCycle.testResult.sandboxStdout ||
                    activeCycle.testResult.sandboxReturnValue ||
                    activeCycle.testResult.sandboxError) && (
                    <div className="p-2 rounded-lg bg-black/40 border border-white/10 font-mono text-[10px] space-y-0.5">
                      {activeCycle.testResult.sandboxStdout && (
                        <div className="text-slate-200">stdout: {activeCycle.testResult.sandboxStdout}</div>
                      )}
                      {activeCycle.testResult.sandboxReturnValue && (
                        <div className="text-emerald-300">
                          return: {activeCycle.testResult.sandboxReturnValue}
                        </div>
                      )}
                      {activeCycle.testResult.sandboxError && (
                        <div className="text-red-300">error: {activeCycle.testResult.sandboxError}</div>
                      )}
                    </div>
                  )}

                  {activeCycle.testResult.comparisonRows && activeCycle.testResult.comparisonRows.length > 0 && (
                    <div className="overflow-x-auto rounded-lg border border-white/10">
                      <table className="w-full text-left text-[10px] border-collapse">
                        <thead>
                          <tr className="bg-white/[0.04] border-b border-white/10 text-slate-300">
                            <th className="p-2 font-medium">Criterion</th>
                            <th className="p-2 font-medium">Prior / Candidate A</th>
                            <th className="p-2 font-medium">Fresh / Candidate B</th>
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
