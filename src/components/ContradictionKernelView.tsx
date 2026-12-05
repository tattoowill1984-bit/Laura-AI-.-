import React, { useState, useEffect } from 'react';
import {
  GitFork,
  Scale,
  ShieldAlert,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Layers,
  ArrowRight,
  HelpCircle,
  XCircle,
  FileText,
  Clock,
  Sparkles,
  Zap,
  Sliders,
  Split,
  Compass
} from 'lucide-react';
import {
  ContradictionKernelStatus,
  ContradictionItem,
  ContradictionProtocol
} from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

export function ContradictionKernelView() {
  const [status, setStatus] = useState<ContradictionKernelStatus | null>(null);
  const [ledger, setLedger] = useState<ContradictionItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedFilter, setSelectedFilter] = useState<string>('ALL');

  // Interactive Workbench state
  const [claimA, setClaimA] = useState('Quantum mechanics requires light to be discrete localized photon quanta (E = hf).');
  const [claimB, setClaimB] = useState('Classical Maxwell electrodynamics demonstrates light is a continuous wave field with interference.');
  const [conflictType, setConflictType] = useState<'domain_boundary' | 'direct_negation' | 'temporal_drift' | 'empirical_divergence' | 'model_dissonance'>('domain_boundary');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [activeAnalysisItem, setActiveAnalysisItem] = useState<ContradictionItem | null>(null);
  const [selectedProtocolOverride, setSelectedProtocolOverride] = useState<ContradictionProtocol>('BRANCH');
  const [overrideSuccess, setOverrideSuccess] = useState<string | null>(null);

  const fetchStatusAndLedger = async () => {
    setIsLoading(true);
    try {
      const [statusRes, ledgerRes] = await Promise.all([
        fetch('/api/contradictions/status', { credentials: 'include', headers: getLaruaAuthHeaders() }),
        fetch('/api/contradictions/ledger?limit=40', { credentials: 'include', headers: getLaruaAuthHeaders() })
      ]);

      if (statusRes.ok) {
        const sData = await statusRes.json();
        if (sData.status) setStatus(sData.status);
      }
      if (ledgerRes.ok) {
        const lData = await ledgerRes.json();
        if (Array.isArray(lData.ledger)) setLedger(lData.ledger);
      }
    } catch (err) {
      console.error('Failed to load contradiction kernel data:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchStatusAndLedger();
  }, []);

  const handleRunAnalysis = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!claimA.trim() || !claimB.trim()) return;

    setIsAnalyzing(true);
    setActiveAnalysisItem(null);
    setOverrideSuccess(null);

    try {
      const res = await fetch('/api/contradictions/analyze', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          claimA: claimA.trim(),
          claimB: claimB.trim(),
          conflictType
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (data.contradiction) {
          setActiveAnalysisItem(data.contradiction);
          setSelectedProtocolOverride(data.contradiction.protocol);
          fetchStatusAndLedger();
        }
      }
    } catch (err) {
      console.error('Error analyzing contradiction:', err);
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleApplyProtocol = async (protocol: ContradictionProtocol) => {
    if (!activeAnalysisItem) return;
    try {
      let customResolution = '';
      let branches: any[] | undefined = undefined;

      if (protocol === 'REVISE') {
        customResolution = `Superseded Claim A in favor of empirical Claim B. Memory & belief registers revised without compromise.`;
      } else if (protocol === 'CONTEXTUALIZE') {
        customResolution = `Contextualized operational boundaries: Claim A holds strictly within Frame Alpha; Claim B holds within Frame Beta.`;
      } else if (protocol === 'BRANCH') {
        customResolution = `Dialectical Branching engaged: Parallel hypothesis tracks maintained. Zero consensus averaging enforced.`;
        branches = [
          {
            hypothesis: 'Perspective Alpha',
            justification: activeAnalysisItem.sourceA.content,
            evidencePoints: ['Primary thesis premise']
          },
          {
            hypothesis: 'Perspective Beta',
            justification: activeAnalysisItem.sourceB.content,
            evidencePoints: ['Antithesis premise']
          }
        ];
      } else if (protocol === 'DEFER') {
        customResolution = `Judgment deferred due to epistemic tension. Actionable clarification and missing empirical verification logged.`;
      } else if (protocol === 'REJECT') {
        customResolution = `Formally rejected Claim B as invalid/contradicted by established bedrock invariants.`;
      }

      const res = await fetch('/api/contradictions/resolve', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          id: activeAnalysisItem.id,
          protocol,
          resolution: customResolution,
          branches
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (data.contradiction) {
          setActiveAnalysisItem(data.contradiction);
          setSelectedProtocolOverride(protocol);
          setOverrideSuccess(`Successfully resolved conflict via protocol [${protocol}]. Anti-consensus preserved.`);
          setTimeout(() => setOverrideSuccess(null), 4000);
          fetchStatusAndLedger();
        }
      }
    } catch (err) {
      console.error('Failed to apply protocol override:', err);
    }
  };

  const setPreset = (
    title: string,
    pA: string,
    pB: string,
    cType: typeof conflictType,
    protocol: ContradictionProtocol
  ) => {
    setClaimA(pA);
    setClaimB(pB);
    setConflictType(cType);
    setSelectedProtocolOverride(protocol);
  };

  const filteredLedger = ledger.filter((item) => {
    if (selectedFilter === 'ALL') return true;
    return item.protocol === selectedFilter;
  });

  const getProtocolBadge = (protocol: ContradictionProtocol) => {
    switch (protocol) {
      case 'REVISE':
        return 'bg-blue-500/10 text-blue-300 border-blue-500/30';
      case 'CONTEXTUALIZE':
        return 'bg-purple-500/10 text-purple-300 border-purple-500/30';
      case 'BRANCH':
        return 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30';
      case 'DEFER':
        return 'bg-amber-500/10 text-amber-300 border-amber-500/30';
      case 'REJECT':
        return 'bg-rose-500/10 text-rose-300 border-rose-500/30';
    }
  };

  return (
    <div className="space-y-4 overflow-y-auto flex-1 pr-1 text-slate-200">
      
      {/* Overview Stat Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-slate-400 font-semibold uppercase">Contradictions</span>
            <Scale className="w-3.5 h-3.5 text-purple-400" />
          </div>
          <span className="text-white font-semibold text-sm block">
            {status?.metrics.totalConflictsDetected || ledger.length} Cataloged
          </span>
          <span className="text-[10px] text-emerald-400 block mt-0.5 font-mono">
            Anti-Consensus Active
          </span>
        </div>

        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-slate-400 font-semibold uppercase">Dialectical Branches</span>
            <GitFork className="w-3.5 h-3.5 text-emerald-400" />
          </div>
          <span className="text-emerald-300 font-semibold text-sm block">
            {status?.metrics.activeBranchesCount || 0} Parallel Tracks
          </span>
          <span className="text-[10px] text-slate-500 block mt-0.5 font-mono">
            Zero Averaging
          </span>
        </div>

        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-slate-400 font-semibold uppercase">Contextualized</span>
            <Layers className="w-3.5 h-3.5 text-cyan-400" />
          </div>
          <span className="text-cyan-300 font-semibold text-sm block">
            {status?.metrics.protocolsCount.CONTEXTUALIZE || 0} Domain Boundaries
          </span>
          <span className="text-[10px] text-slate-500 block mt-0.5 font-mono">
            Scope-Delineated
          </span>
        </div>

        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-slate-400 font-semibold uppercase">Epistemic Revisions</span>
            <RefreshCw className="w-3.5 h-3.5 text-blue-400" />
          </div>
          <span className="text-blue-300 font-semibold text-sm block">
            {status?.metrics.protocolsCount.REVISE || 0} Updated Invariants
          </span>
          <span className="text-[10px] text-slate-500 block mt-0.5 font-mono">
            Empirically Superseded
          </span>
        </div>
      </div>

      {/* Protocol Reference Bar */}
      <div className="p-3 bg-white/5 border border-white/10 rounded-xl space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-white flex items-center gap-1.5">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
            <span>Anti-Consensus Mandate: 5 Formal Protocols</span>
          </span>
          <span className="text-[10px] text-purple-300 font-mono">Silent compromise strictly forbidden</span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px]">
          <div className="p-2 bg-blue-500/5 border border-blue-500/20 rounded-lg">
            <span className="font-semibold text-blue-300 block">REVISE</span>
            <span className="text-slate-400 text-[10px] block leading-tight mt-0.5">
              Updates outdated beliefs when new evidence supersedes them.
            </span>
          </div>

          <div className="p-2 bg-purple-500/5 border border-purple-500/20 rounded-lg">
            <span className="font-semibold text-purple-300 block">CONTEXTUALIZE</span>
            <span className="text-slate-400 text-[10px] block leading-tight mt-0.5">
              Separates claims by distinct domains, boundaries, or frames.
            </span>
          </div>

          <div className="p-2 bg-emerald-500/5 border border-emerald-500/20 rounded-lg">
            <span className="font-semibold text-emerald-300 block">BRANCH</span>
            <span className="text-slate-400 text-[10px] block leading-tight mt-0.5">
              Forks reasoning into parallel hypotheses without forced collapse.
            </span>
          </div>

          <div className="p-2 bg-amber-500/5 border border-amber-500/20 rounded-lg">
            <span className="font-semibold text-amber-300 block">DEFER</span>
            <span className="text-slate-400 text-[10px] block leading-tight mt-0.5">
              Refuses premature closure; marks for empirical clarification.
            </span>
          </div>

          <div className="p-2 bg-rose-500/5 border border-rose-500/20 rounded-lg">
            <span className="font-semibold text-rose-300 block">REJECT</span>
            <span className="text-slate-400 text-[10px] block leading-tight mt-0.5">
              Formally refutes spurious claims conflicting with bedrock ground truth.
            </span>
          </div>
        </div>
      </div>

      {/* Interactive Workbench */}
      <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
        <div className="flex items-center justify-between border-b border-white/10 pb-2">
          <h3 className="text-xs font-semibold text-white flex items-center gap-1.5">
            <Sliders className="w-3.5 h-3.5 text-purple-400" />
            <span>Interactive Dialectical Conflict Workbench</span>
          </h3>
          <span className="text-[10px] text-slate-400">Test Claim Dissonance & Enforce Protocols</span>
        </div>

        {/* Presets */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-slate-500 text-[10px]">Test Dilemmas:</span>
          <button
            type="button"
            onClick={() => setPreset(
              'Wave-Particle Tension',
              'Quantum mechanics requires light to be discrete localized photon quanta (E = hf).',
              'Classical Maxwell electrodynamics demonstrates light is a continuous wave field with interference.',
              'domain_boundary',
              'BRANCH'
            )}
            className="px-2 py-0.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-md text-emerald-300 transition-colors cursor-pointer text-[10px]"
          >
            Light: Wave vs Particle (BRANCH)
          </button>
          <button
            type="button"
            onClick={() => setPreset(
              'Database Dilemma',
              'Financial ledgers require ACID transactions and relational constraints (PostgreSQL).',
              'Global real-time event ingestion mandates eventual-consistency distributed key-value storage.',
              'domain_boundary',
              'CONTEXTUALIZE'
            )}
            className="px-2 py-0.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-md text-purple-300 transition-colors cursor-pointer text-[10px]"
          >
            ACID vs Eventual Consistency (CONTEXTUALIZE)
          </button>
          <button
            type="button"
            onClick={() => setPreset(
              'Thermodynamic Violation',
              'Novel magnetic over-unity motor generates 150% more kinetic work than electrical draw without cooling.',
              '1st & 2nd Laws of Thermodynamics strictly prohibit closed-system energy generation beyond input.',
              'direct_negation',
              'REJECT'
            )}
            className="px-2 py-0.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-md text-rose-300 transition-colors cursor-pointer text-[10px]"
          >
            Over-Unity Energy (REJECT)
          </button>
          <button
            type="button"
            onClick={() => setPreset(
              'Framework Deprecation',
              'Next.js export requires declaring `next export` in package.json.',
              'Next.js documentation deprecates `next export` in favor of `output: "export"` in next.config.js.',
              'temporal_drift',
              'REVISE'
            )}
            className="px-2 py-0.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-md text-blue-300 transition-colors cursor-pointer text-[10px]"
          >
            Memory Drift (REVISE)
          </button>
        </div>

        <form onSubmit={handleRunAnalysis} className="space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label className="text-[10px] text-slate-400 font-semibold uppercase block">
                Proposition Alpha (Thesis / Claim A):
              </label>
              <textarea
                value={claimA}
                onChange={(e) => setClaimA(e.target.value)}
                rows={2}
                className="w-full px-3 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-slate-200 placeholder-slate-500 focus:outline-hidden focus:border-purple-500/50 font-sans resize-none"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[10px] text-slate-400 font-semibold uppercase block">
                Proposition Beta (Antithesis / Claim B):
              </label>
              <textarea
                value={claimB}
                onChange={(e) => setClaimB(e.target.value)}
                rows={2}
                className="w-full px-3 py-2 bg-black/40 border border-white/10 rounded-xl text-xs text-slate-200 placeholder-slate-500 focus:outline-hidden focus:border-purple-500/50 font-sans resize-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              <span className="text-[10px] text-slate-400">Dissonance Type:</span>
              <select
                value={conflictType}
                onChange={(e) => setConflictType(e.target.value as any)}
                className="px-2.5 py-1.5 bg-black/40 border border-white/10 rounded-lg text-xs text-white focus:outline-hidden"
              >
                <option value="domain_boundary">Domain Boundary Conflict</option>
                <option value="direct_negation">Direct Semantic Negation</option>
                <option value="temporal_drift">Temporal Drift / Deprecation</option>
                <option value="empirical_divergence">Empirical Divergence</option>
                <option value="model_dissonance">Model Dissonance</option>
              </select>
            </div>

            <button
              type="submit"
              disabled={isAnalyzing || !claimA.trim() || !claimB.trim()}
              className="px-4 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all shadow-sm cursor-pointer"
            >
              {isAnalyzing ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Analyzing Dissonance...</span>
                </>
              ) : (
                <>
                  <Scale className="w-3.5 h-3.5" />
                  <span>Execute Contradiction Kernel</span>
                </>
              )}
            </button>
          </div>
        </form>

        {overrideSuccess && (
          <div className="p-2.5 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-300 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
            <span>{overrideSuccess}</span>
          </div>
        )}

        {/* Active Analysis Output Card */}
        {activeAnalysisItem && (
          <div className="p-3.5 bg-black/50 border border-purple-500/30 rounded-xl space-y-3 mt-2">
            <div className="flex items-start justify-between gap-2 border-b border-white/10 pb-2">
              <div>
                <span className="text-[10px] text-purple-400 font-semibold uppercase block">
                  Contradiction Kernel Analysis:
                </span>
                <h4 className="text-xs font-semibold text-white mt-0.5">{activeAnalysisItem.title}</h4>
              </div>

              <div className="flex items-center gap-2">
                <span className={`px-2 py-0.5 text-[10px] font-mono font-semibold rounded-md border ${getProtocolBadge(activeAnalysisItem.protocol)}`}>
                  PROTOCOL: {activeAnalysisItem.protocol}
                </span>
                <span className="px-2 py-0.5 bg-white/5 border border-white/10 text-slate-300 text-[10px] rounded-md font-mono">
                  {activeAnalysisItem.conflictType}
                </span>
              </div>
            </div>

            <div className="p-2.5 bg-purple-500/5 border border-purple-500/20 rounded-lg text-xs space-y-1">
              <span className="text-[10px] text-purple-300 uppercase font-semibold flex items-center gap-1">
                <ShieldAlert className="w-3 h-3" />
                <span>Anti-Consensus Directive Enforced:</span>
              </span>
              <p className="text-slate-200 text-xs leading-relaxed">{activeAnalysisItem.antiConsensusDirective}</p>
            </div>

            {/* Protocol Action Buttons */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[10px] text-slate-400 uppercase font-semibold">
                  Execute Protocol Resolution Without Averaging:
                </span>
                <span className="text-[10px] text-slate-500">Switch resolution path:</span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {(['BRANCH', 'CONTEXTUALIZE', 'REVISE', 'DEFER', 'REJECT'] as ContradictionProtocol[]).map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => handleApplyProtocol(p)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-all border cursor-pointer ${
                      activeAnalysisItem.protocol === p
                        ? `${getProtocolBadge(p)} shadow-xs font-semibold`
                        : 'bg-white/5 border-white/10 text-slate-400 hover:text-white'
                    }`}
                  >
                    Apply {p}
                  </button>
                ))}
              </div>
            </div>

            {/* Branches if branched */}
            {activeAnalysisItem.branches && activeAnalysisItem.branches.length > 0 && (
              <div className="space-y-1.5 pt-1">
                <span className="text-[10px] text-emerald-400 font-semibold uppercase flex items-center gap-1">
                  <GitFork className="w-3 h-3" />
                  <span>Dialectical Branches (Non-Collapsed Truth Lineages):</span>
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {activeAnalysisItem.branches.map((b, idx) => (
                    <div key={idx} className="p-2.5 bg-white/5 border border-emerald-500/20 rounded-lg text-xs space-y-1">
                      <span className="font-semibold text-emerald-300 block">{b.hypothesis}</span>
                      <p className="text-slate-300 text-[11px]">{b.justification}</p>
                      {b.domain && (
                        <span className="text-[10px] text-slate-400 font-mono block">Domain: {b.domain}</span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Resolution Statement */}
            <div className="pt-2 border-t border-white/10 text-xs">
              <span className="text-[10px] text-slate-400 uppercase font-semibold block mb-0.5">
                Kernel Resolution:
              </span>
              <p className="text-slate-200 text-xs leading-relaxed">{activeAnalysisItem.resolution}</p>
            </div>
          </div>
        )}
      </div>

      {/* Contradiction Ledger */}
      <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold text-white flex items-center gap-1.5">
              <Scale className="w-3.5 h-3.5 text-purple-400" />
              <span>Contradiction Kernel Ledger</span>
            </h3>
            <span className="px-2 py-0.5 bg-white/5 border border-white/10 rounded-full text-[10px] text-slate-400 font-mono">
              {filteredLedger.length} Records
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-[10px] text-slate-500">Filter:</span>
            {['ALL', 'BRANCH', 'CONTEXTUALIZE', 'REVISE', 'DEFER', 'REJECT'].map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setSelectedFilter(f)}
                className={`px-2 py-0.5 rounded-md text-[10px] transition-colors cursor-pointer ${
                  selectedFilter === f
                    ? 'bg-purple-600 text-white font-medium'
                    : 'bg-white/5 text-slate-400 hover:text-white'
                }`}
              >
                {f}
              </button>
            ))}

            <button
              onClick={fetchStatusAndLedger}
              disabled={isLoading}
              className="p-1 hover:bg-white/10 rounded text-slate-400 hover:text-white ml-1 cursor-pointer"
              title="Refresh ledger"
            >
              <RefreshCw className={`w-3 h-3 ${isLoading ? 'animate-spin text-purple-400' : ''}`} />
            </button>
          </div>
        </div>

        {filteredLedger.length === 0 ? (
          <div className="p-8 text-center text-slate-500 text-xs">
            No contradictions recorded under filter [{selectedFilter}].
          </div>
        ) : (
          <div className="space-y-2.5 max-h-96 overflow-y-auto pr-1">
            {filteredLedger.map((item) => (
              <div key={item.id} className="p-3 bg-black/40 border border-white/10 rounded-xl space-y-2 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="font-semibold text-white block">{item.title}</span>
                    <span className="text-[10px] text-slate-500 font-mono">
                      {new Date(item.timestamp).toLocaleString()} • {item.conflictType}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className={`px-2 py-0.5 text-[10px] font-mono font-semibold rounded border ${getProtocolBadge(item.protocol)}`}>
                      {item.protocol}
                    </span>
                    <span className="px-1.5 py-0.5 bg-white/5 border border-white/10 text-slate-400 text-[10px] rounded uppercase font-mono">
                      {item.status}
                    </span>
                  </div>
                </div>

                {/* Opposing Claims */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                  <div className="p-2 bg-white/5 rounded-lg border border-white/5">
                    <span className="text-[10px] text-purple-300 font-semibold block mb-0.5">
                      Source A: {item.sourceA.source} ({item.sourceA.type})
                    </span>
                    <p className="text-slate-300 line-clamp-3">{item.sourceA.content}</p>
                  </div>

                  <div className="p-2 bg-white/5 rounded-lg border border-white/5">
                    <span className="text-[10px] text-cyan-300 font-semibold block mb-0.5">
                      Source B: {item.sourceB.source} ({item.sourceB.type})
                    </span>
                    <p className="text-slate-300 line-clamp-3">{item.sourceB.content}</p>
                  </div>
                </div>

                {/* Directive & Resolution */}
                <div className="space-y-1 text-[11px] pt-1">
                  <div className="text-slate-300 flex items-start gap-1.5">
                    <ShieldAlert className="w-3 h-3 text-amber-400 shrink-0 mt-0.5" />
                    <span><strong className="text-amber-300">Anti-Consensus:</strong> {item.antiConsensusDirective}</span>
                  </div>
                  <div className="text-slate-300 flex items-start gap-1.5">
                    <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0 mt-0.5" />
                    <span><strong className="text-emerald-300">Resolution:</strong> {item.resolution}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

    </div>
  );
}
