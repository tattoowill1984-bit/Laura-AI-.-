import React, { useState, useEffect, useCallback } from 'react';
import {
  BeliefRevisionRecord,
  CenturyMemoryOverview,
  ContinuityVerificationReport,
  DiscoveredModelCandidate,
  ExperientialJournalEntry,
  HistoricalChainVerification,
  HistoricalJournalEntry,
  IdentityChainVerification,
  IdentityManifest,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  LlmConnectionState,
  MemoryAccountabilityEntry,
  PortableMemoryOverview,
  ProceduralSkillEntry,
  ReasoningEngineDescriptor,
  ReasoningEngineId,
  SixTierRetrievalResult,
  WorkingWindowState
} from '../types';
import {
  Fingerprint,
  Layers,
  Cpu,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Plus,
  Search,
  Play,
  ArrowRightLeft,
  FileText,
  History,
  GitBranch,
  Archive,
  ShieldCheck
} from 'lucide-react';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

interface PortableContinuityViewProps {
  onEngineSwitched?: (engineId: ReasoningEngineId) => void;
}

export const PortableContinuityView: React.FC<PortableContinuityViewProps> = ({
  onEngineSwitched
}) => {
  const [subTab, setSubTab] = useState<'manifest' | 'memory' | 'century' | 'accountability' | 'engines' | 'verify'>('manifest');
  const [centuryOverview, setCenturyOverview] = useState<CenturyMemoryOverview | null>(null);

  // Manifest state
  const [manifest, setManifest] = useState<IdentityManifest | null>(null);
  const [chainVerification, setChainVerification] = useState<IdentityChainVerification | null>(null);
  const [amendSummary, setAmendSummary] = useState('');
  const [amendRationale, setAmendRationale] = useState('');
  const [newPrincipleId, setNewPrincipleId] = useState('');
  const [newPrincipleTitle, setNewPrincipleTitle] = useState('');
  const [newPrincipleStatement, setNewPrincipleStatement] = useState('');
  const [isAmending, setIsAmending] = useState(false);
  const [manifestError, setManifestError] = useState<string | null>(null);

  // 6-Tier Memory state
  const [overview, setOverview] = useState<PortableMemoryOverview | null>(null);
  const [workingWindow, setWorkingWindow] = useState<WorkingWindowState | null>(null);
  const [experiential, setExperiential] = useState<ExperientialJournalEntry[]>([]);
  const [historical, setHistorical] = useState<HistoricalJournalEntry[]>([]);
  const [knowledgeGraph, setKnowledgeGraph] = useState<{ nodes: KnowledgeGraphNode[]; edges: KnowledgeGraphEdge[] }>({
    nodes: [],
    edges: []
  });
  const [skills, setSkills] = useState<ProceduralSkillEntry[]>([]);
  const [mandates, setMandates] = useState<string[]>([]);
  const [historicalChain, setHistoricalChain] = useState<HistoricalChainVerification | null>(null);
  const [beliefRevisions, setBeliefRevisions] = useState<BeliefRevisionRecord[]>([]);
  const [accountability, setAccountability] = useState<MemoryAccountabilityEntry[]>([]);
  const [retrievalQuery, setRetrievalQuery] = useState('continuity provenance');
  const [retrievalSlice, setRetrievalSlice] = useState<SixTierRetrievalResult | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);

  // Add semantic knowledge form
  const [kKey, setKKey] = useState('');
  const [kTitle, setKTitle] = useState('');
  const [kSummary, setKSummary] = useState('');
  const [kProvenance, setKProvenance] = useState('Operator direct entry');
  const [isAddingKnowledge, setIsAddingKnowledge] = useState(false);

  // Revise belief form
  const [revKey, setRevKey] = useState('');
  const [revProtocol, setRevProtocol] = useState<BeliefRevisionRecord['protocol']>('REVISE');
  const [revNewSummary, setRevNewSummary] = useState('');
  const [revReason, setRevReason] = useState('');
  const [revProvenance, setRevProvenance] = useState('New empirical verification');
  const [isRevisingBelief, setIsRevisingBelief] = useState(false);
  const [revError, setRevError] = useState<string | null>(null);

  // Accountable forgetting form
  const [forgetKey, setForgetKey] = useState('');
  const [forgetMode, setForgetMode] = useState<'archive' | 'tombstone_forget'>('archive');
  const [forgetReason, setForgetReason] = useState('');
  const [isForgetting, setIsForgetting] = useState(false);
  const [forgetError, setForgetError] = useState<string | null>(null);

  // Swappable Engine & LLM Connection Lifecycle state
  const [engines, setEngines] = useState<ReasoningEngineDescriptor[]>([]);
  const [activeEngineId, setActiveEngineId] = useState<ReasoningEngineId>('gemini-4-hydrogen');
  const [connectionState, setConnectionState] = useState<LlmConnectionState | null>(null);
  const [switchReason, setSwitchReason] = useState('');
  const [isSwitchingEngine, setIsSwitchingEngine] = useState(false);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [isCheckingHealth, setIsCheckingHealth] = useState(false);
  const [busyCandidateId, setBusyCandidateId] = useState<string | null>(null);
  const [engineActionMessage, setEngineActionMessage] = useState<string | null>(null);
  const [engineActionError, setEngineActionError] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] = useState<{
    candidateId: string;
    engineId: ReasoningEngineId;
    modelName: string;
    providerName: string;
    costTier: string;
    credentialsSatisfied: boolean;
    warnings: string[];
    message: string;
  } | null>(null);
  const [lastInvariantCheck, setLastInvariantCheck] = useState<{
    preserved: boolean;
    manifestHeadBefore: string;
    manifestHeadAfter: string;
    memoryNotesBefore: number;
    memoryNotesAfter: number;
    toolCountBefore: number;
    toolCountAfter: number;
  } | null>(null);

  // Continuity Verification state
  const [verifyEngineA, setVerifyEngineA] = useState<ReasoningEngineId>('gemini-4-hydrogen');
  const [verifyEngineB, setVerifyEngineB] = useState<ReasoningEngineId>('deterministic-manifest-engine');
  const [verifyReport, setVerifyReport] = useState<ContinuityVerificationReport | null>(null);
  const [isRunningVerify, setIsRunningVerify] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  const loadManifest = useCallback(async () => {
    try {
      const res = await fetch('/api/identity/manifest', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data.manifest) setManifest(data.manifest);
        if (data.verification) setChainVerification(data.verification);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  const loadPortableMemory = useCallback(async () => {
    try {
      const res = await fetch('/api/memory/portable', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data.overview) setOverview(data.overview);
        if (data.workingWindow) setWorkingWindow(data.workingWindow);
        if (Array.isArray(data.experiential)) setExperiential(data.experiential);
        if (Array.isArray(data.historical)) setHistorical(data.historical);
        if (data.historicalChain) setHistoricalChain(data.historicalChain);
        if (Array.isArray(data.beliefRevisions)) setBeliefRevisions(data.beliefRevisions);
        if (Array.isArray(data.accountability)) setAccountability(data.accountability);
        if (data.knowledgeGraph) setKnowledgeGraph(data.knowledgeGraph);
        if (Array.isArray(data.skills)) setSkills(data.skills);
        if (Array.isArray(data.mandates)) setMandates(data.mandates);
      }
    } catch {
      // ignore
    }
  }, []);

  const loadEngines = useCallback(async () => {
    try {
      const res = await fetch('/api/engines', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.engines)) setEngines(data.engines);
        if (data.activeEngineId) setActiveEngineId(data.activeEngineId);
        if (data.connectionState) setConnectionState(data.connectionState);
      }
    } catch {
      // ignore
    }
  }, []);

  const loadCenturyOverview = useCallback(async () => {
    try {
      const res = await fetch('/api/memory/century/overview', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data.overview) setCenturyOverview(data.overview);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    loadManifest();
    loadPortableMemory();
    loadEngines();
    loadCenturyOverview();
  }, [loadManifest, loadPortableMemory, loadEngines, loadCenturyOverview]);

  const handleAppendAmendment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!amendSummary.trim() || !amendRationale.trim() || isAmending) return;
    setIsAmending(true);
    setManifestError(null);
    try {
      const payload: Record<string, any> = {
        author: 'operator',
        changeType: newPrincipleId.trim() ? 'PRINCIPLE_ADDED' : 'PHILOSOPHY_AMENDED',
        summary: amendSummary.trim(),
        rationale: amendRationale.trim()
      };
      if (newPrincipleId.trim() && newPrincipleTitle.trim() && newPrincipleStatement.trim()) {
        payload.addPrinciple = {
          id: newPrincipleId.trim(),
          title: newPrincipleTitle.trim(),
          statement: newPrincipleStatement.trim(),
          tier: 'operational'
        };
      }
      const res = await fetch('/api/identity/manifest/amend', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to append amendment');
      setAmendSummary('');
      setAmendRationale('');
      setNewPrincipleId('');
      setNewPrincipleTitle('');
      setNewPrincipleStatement('');
      await Promise.all([loadManifest(), loadPortableMemory()]);
    } catch (err: any) {
      setManifestError(err?.message || 'Amendment failed');
    } finally {
      setIsAmending(false);
    }
  };

  const handleSyncMemory = async () => {
    setIsSyncing(true);
    try {
      await fetch('/api/memory/portable/sync', {
        method: 'POST',
        headers: getLaruaAuthHeaders()
      });
      await loadPortableMemory();
    } finally {
      setIsSyncing(false);
    }
  };

  const handleRetrieveSlice = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch(`/api/memory/portable/retrieve?q=${encodeURIComponent(retrievalQuery)}`, {
      credentials: 'include',
      headers: getLaruaAuthHeaders()
    });
    if (res.ok) {
      const data = await res.json();
      if (data.slice) setRetrievalSlice(data.slice);
    }
  };

  const handleAddKnowledge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kKey.trim() || !kTitle.trim() || !kSummary.trim() || isAddingKnowledge) return;
    setIsAddingKnowledge(true);
    try {
      const res = await fetch('/api/memory/portable/knowledge', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          key: kKey.trim(),
          title: kTitle.trim(),
          summary: kSummary.trim(),
          provenance: kProvenance.trim() || 'Operator entry'
        })
      });
      if (res.ok) {
        setKKey('');
        setKTitle('');
        setKSummary('');
        await loadPortableMemory();
      }
    } finally {
      setIsAddingKnowledge(false);
    }
  };

  const handleReviseBelief = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!revKey.trim() || !revNewSummary.trim() || !revReason.trim() || isRevisingBelief) return;
    setIsRevisingBelief(true);
    setRevError(null);
    try {
      const res = await fetch('/api/memory/portable/revise', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          key: revKey.trim(),
          protocol: revProtocol,
          newSummary: revNewSummary.trim(),
          reason: revReason.trim(),
          provenance: revProvenance.trim() || 'Operator empirical revision'
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to revise belief');
      setRevKey('');
      setRevNewSummary('');
      setRevReason('');
      await loadPortableMemory();
    } catch (err: any) {
      setRevError(err?.message || 'Revision failed');
    } finally {
      setIsRevisingBelief(false);
    }
  };

  const handleForgetMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!forgetKey.trim() || !forgetReason.trim() || isForgetting) return;
    setIsForgetting(true);
    setForgetError(null);
    try {
      const res = await fetch('/api/memory/portable/forget', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          key: forgetKey.trim(),
          mode: forgetMode,
          reason: forgetReason.trim()
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to forget memory');
      setForgetKey('');
      setForgetReason('');
      await loadPortableMemory();
    } catch (err: any) {
      setForgetError(err?.message || 'Forgetting failed');
    } finally {
      setIsForgetting(false);
    }
  };

  const handleDiscoverModels = async () => {
    setIsDiscovering(true);
    setEngineActionError(null);
    setEngineActionMessage(null);
    try {
      const res = await fetch('/api/engines/discover', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Discovery failed');
      setEngineActionMessage(
        `Discovered ${Array.isArray(data.candidates) ? data.candidates.length : 0} model candidate(s) without modifying active engine.`
      );
      await loadEngines();
    } catch (err: any) {
      setEngineActionError(err?.message || 'Model discovery failed');
    } finally {
      setIsDiscovering(false);
    }
  };

  const handleRunHealthCheck = async () => {
    setIsCheckingHealth(true);
    setEngineActionError(null);
    try {
      const res = await fetch('/api/engines/health-check', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Health check failed');
      const discCount = Array.isArray(data.newlyDisconnected) ? data.newlyDisconnected.length : 0;
      setEngineActionMessage(
        discCount > 0
          ? `Health check detected ${discCount} newly disconnected engine(s).`
          : 'Connection health check completed across active & fallback engines.'
      );
      await loadEngines();
    } catch (err: any) {
      setEngineActionError(err?.message || 'Health check failed');
    } finally {
      setIsCheckingHealth(false);
    }
  };

  const handleEvaluateCandidate = async (candidateId: string) => {
    setBusyCandidateId(candidateId);
    setEngineActionError(null);
    try {
      const res = await fetch('/api/engines/evaluate', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ candidateId })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Evaluation failed');
      setEngineActionMessage(`Evaluated ${data.evaluation?.modelName || candidateId}.`);
      await loadEngines();
    } catch (err: any) {
      setEngineActionError(err?.message || 'Evaluation failed');
    } finally {
      setBusyCandidateId(null);
    }
  };

  const handleVerifyCandidate = async (candidateId: string) => {
    setBusyCandidateId(candidateId);
    setEngineActionError(null);
    try {
      const res = await fetch('/api/engines/verify', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ candidateId })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Verification failed');
      const v = data.verification;
      setEngineActionMessage(
        v?.verified
          ? `Verified ${v.modelName} operational (${v.latencyMs}ms): connection, reasoning, and tools OK.`
          : `Verification failed for ${v?.modelName || candidateId}: ${v?.error || v?.toolProbeSummary}`
      );
      await loadEngines();
    } catch (err: any) {
      setEngineActionError(err?.message || 'Verification failed');
    } finally {
      setBusyCandidateId(null);
    }
  };

  const handleRequestConnect = async (candidateIdOrEngineId: string) => {
    setIsSwitchingEngine(true);
    setEngineActionError(null);
    setEngineActionMessage(null);
    try {
      // Request connection WITHOUT approval first so server computes approval summary & costs
      const res = await fetch('/api/engines/connect', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          candidateId: candidateIdOrEngineId,
          approved: false,
          reason: switchReason.trim() || 'Operator initiated connection request'
        })
      });
      const data = await res.json();
      if (data.requiresApproval && data.approvalSummary) {
        setPendingApproval({
          candidateId: data.approvalSummary.targetCandidateId,
          engineId: data.approvalSummary.targetEngineId,
          modelName: data.approvalSummary.targetModelName,
          providerName: data.approvalSummary.providerName,
          costTier: data.approvalSummary.costTier,
          credentialsSatisfied: data.approvalSummary.credentialsSatisfied,
          warnings: data.approvalSummary.warnings || [],
          message: data.approvalSummary.message
        });
        return;
      }
      if (!res.ok || !data.success) throw new Error(data.error || 'Connect failed');
      setActiveEngineId(data.activeEngineId);
      setSwitchReason('');
      if (data.machineInvariantCheck) setLastInvariantCheck(data.machineInvariantCheck);
      onEngineSwitched?.(data.activeEngineId);
      await Promise.all([loadEngines(), loadPortableMemory()]);
    } catch (err: any) {
      setEngineActionError(err?.message || 'Connection request failed');
    } finally {
      setIsSwitchingEngine(false);
    }
  };

  const handleApproveAndConnect = async () => {
    if (!pendingApproval) return;
    setIsSwitchingEngine(true);
    setEngineActionError(null);
    try {
      const res = await fetch('/api/engines/connect', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          candidateId: pendingApproval.candidateId,
          approved: true,
          reason: switchReason.trim() || 'Explicit operator approval granted for model connection'
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Verified connect failed');
      setPendingApproval(null);
      setActiveEngineId(data.activeEngineId);
      setSwitchReason('');
      if (data.machineInvariantCheck) setLastInvariantCheck(data.machineInvariantCheck);
      setEngineActionMessage(
        `Connected & verified [${data.activeModelName}]. Machine identity, memory, permissions, and tools preserved identically.`
      );
      onEngineSwitched?.(data.activeEngineId);
      await Promise.all([loadEngines(), loadPortableMemory()]);
    } catch (err: any) {
      setEngineActionError(err?.message || 'Approved connection failed');
    } finally {
      setIsSwitchingEngine(false);
    }
  };

  const handleUpdateFallbackConfig = async (updates: {
    fallbackOrder?: ReasoningEngineId[];
    autoFallbackEnabled?: boolean;
    requireApprovalBeforeSwitch?: boolean;
  }) => {
    setEngineActionError(null);
    try {
      const res = await fetch('/api/engines/config', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(updates)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to update fallback config');
      if (data.connectionState) setConnectionState(data.connectionState);
      setEngineActionMessage('Updated fallback & approval configuration.');
    } catch (err: any) {
      setEngineActionError(err?.message || 'Config update failed');
    }
  };

  const handleMoveFallbackEngine = (index: number, direction: -1 | 1) => {
    if (!connectionState) return;
    const nextOrder = [...connectionState.fallbackOrder];
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= nextOrder.length) return;
    const temp = nextOrder[index];
    nextOrder[index] = nextOrder[targetIdx];
    nextOrder[targetIdx] = temp;
    handleUpdateFallbackConfig({ fallbackOrder: nextOrder });
  };

  const handleRunVerification = async () => {
    setIsRunningVerify(true);
    setVerifyError(null);
    try {
      const res = await fetch('/api/continuity/verify', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ engineA: verifyEngineA, engineB: verifyEngineB })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Continuity verification failed');
      setVerifyReport(data.report);
      await loadPortableMemory();
    } catch (err: any) {
      setVerifyError(err?.message || 'Verification failed');
    } finally {
      setIsRunningVerify(false);
    }
  };

  return (
    <div className="space-y-4 text-xs text-slate-200">
      {/* Sub-navigation */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setSubTab('manifest')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              subTab === 'manifest'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <Fingerprint className="w-3.5 h-3.5" />
            <span>Identity Manifest</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('memory')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              subTab === 'memory'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span>6-Tier Open Store</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('century')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              subTab === 'century'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Century Ledger</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('accountability')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              subTab === 'accountability'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>Revisions &amp; Accountability</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('engines')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              subTab === 'engines'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <Cpu className="w-3.5 h-3.5" />
            <span>Swappable Engines</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('verify')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              subTab === 'verify'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <ArrowRightLeft className="w-3.5 h-3.5" />
            <span>Continuity Verification</span>
          </button>
        </div>

        <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums text-slate-400">
          <span>Active CPU: {activeEngineId}</span>
          <span aria-hidden="true">·</span>
          <span className={chainVerification?.valid ? 'text-emerald-400' : 'text-red-400'}>
            Manifest: {chainVerification?.valid ? 'Verified' : 'Alert'}
          </span>
          <span aria-hidden="true">·</span>
          <span className={centuryOverview?.integrity.ok ? 'text-emerald-400' : 'text-red-400'}>
            Century: {centuryOverview?.integrity.ok ? 'Verified' : 'Alert'}
          </span>
        </div>
      </div>

      {/* TAB 1: MODEL-AGNOSTIC IDENTITY MANIFEST */}
      {subTab === 'manifest' && manifest && (
        <div className="space-y-4">
          <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-semibold text-sm text-white">
                {manifest.identity.name} — Model-Agnostic Identity Manifest
              </div>
              <div className="flex items-center gap-2 font-mono tabular-nums text-[11px]">
                {chainVerification?.valid ? (
                  <span className="flex items-center gap-1 text-emerald-400">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    SHA-256 Chain Verified ({chainVerification.entriesCount} entries)
                  </span>
                ) : (
                  <span className="flex items-center gap-1 text-red-400">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    {chainVerification?.error || 'Integrity warning'}
                  </span>
                )}
              </div>
            </div>

            <div className="text-[11px] text-slate-400 flex flex-wrap gap-2">
              <span>File: identity_manifest.json + identity_manifest.md</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">Head: {chainVerification?.headHash?.slice(0, 16)}...</span>
              <span aria-hidden="true">·</span>
              <span>Schema {manifest.schemaVersion}</span>
            </div>

            <div className="pt-2 border-t border-white/5 space-y-1.5">
              <div className="font-medium text-slate-200">Section 2 Philosophy</div>
              <p className="text-slate-300 leading-relaxed">{manifest.section2Philosophy.thesis}</p>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                <div>
                  <div className="text-[11px] text-slate-400 font-medium mb-1">Communication Standards</div>
                  <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-slate-300">
                    {manifest.section2Philosophy.communicationTone.map((t, i) => (
                      <li key={i}>{t}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <div className="text-[11px] text-slate-400 font-medium mb-1">Epistemic Standards</div>
                  <ul className="list-disc pl-4 space-y-0.5 text-[11px] text-slate-300">
                    {manifest.section2Philosophy.epistemicStandards.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          </div>

          {/* Core Principles */}
          <div className="space-y-2">
            <div className="font-medium text-slate-200">Core Principles ({manifest.corePrinciples.length})</div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {manifest.corePrinciples.map((p) => (
                <div key={p.id} className="p-3 bg-[#18181F] border border-white/10 rounded-xl space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-100">{p.title}</span>
                    <span className="text-[10px] font-mono text-slate-400">
                      {p.id} · {p.tier}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-300 leading-relaxed">{p.statement}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Append-only Changelog */}
          <div className="space-y-2">
            <div className="font-medium text-slate-200">Append-Only Cryptographic Changelog</div>
            <div className="overflow-x-auto border border-white/10 rounded-xl">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-white/5 text-slate-400">
                  <tr>
                    <th className="py-2 px-3 font-medium">Seq</th>
                    <th className="py-2 px-3 font-medium">Type</th>
                    <th className="py-2 px-3 font-medium">Summary</th>
                    <th className="py-2 px-3 font-medium">Rationale</th>
                    <th className="py-2 px-3 font-medium">Entry Hash</th>
                    <th className="py-2 px-3 font-medium">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 bg-[#18181F]">
                  {[...manifest.changelog].reverse().map((entry) => (
                    <tr key={entry.seq} className="hover:bg-white/[0.03]">
                      <td className="py-2 px-3 font-mono tabular-nums text-slate-300">#{entry.seq}</td>
                      <td className="py-2 px-3 font-mono text-purple-300">{entry.changeType}</td>
                      <td className="py-2 px-3 text-slate-200">{entry.summary}</td>
                      <td className="py-2 px-3 text-slate-400">{entry.rationale}</td>
                      <td className="py-2 px-3 font-mono tabular-nums text-cyan-300">
                        {entry.entryHash.slice(0, 14)}...
                      </td>
                      <td className="py-2 px-3 font-mono tabular-nums text-slate-400">
                        {new Date(entry.timestamp).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Append Amendment Form */}
          <form onSubmit={handleAppendAmendment} className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2.5">
            <div className="font-medium text-slate-200">Append Principle Amendment (Never Overwrites History)</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                value={amendSummary}
                onChange={(e) => setAmendSummary(e.target.value)}
                placeholder="Change summary (required)"
                className="bg-[#101014] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
              />
              <input
                type="text"
                value={amendRationale}
                onChange={(e) => setAmendRationale(e.target.value)}
                placeholder="Rationale for amendment (required)"
                className="bg-[#101014] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
              />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                value={newPrincipleId}
                onChange={(e) => setNewPrincipleId(e.target.value)}
                placeholder="Optional Principle ID (e.g. P7_CITATION_DISCIPLINE)"
                className="bg-[#101014] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
              />
              <input
                type="text"
                value={newPrincipleTitle}
                onChange={(e) => setNewPrincipleTitle(e.target.value)}
                placeholder="Optional Principle Title"
                className="bg-[#101014] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
              />
              <input
                type="text"
                value={newPrincipleStatement}
                onChange={(e) => setNewPrincipleStatement(e.target.value)}
                placeholder="Optional Principle Statement"
                className="bg-[#101014] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
              />
            </div>
            {manifestError && <div className="text-red-400 text-[11px]">{manifestError}</div>}
            <button
              type="submit"
              disabled={isAmending || !amendSummary.trim() || !amendRationale.trim()}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{isAmending ? 'Appending...' : 'Append to Cryptographic Changelog'}</span>
            </button>
          </form>
        </div>
      )}

      {/* TAB 2: 6-TIER OPEN-FORMAT MEMORY STORE */}
      {subTab === 'memory' && overview && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-medium text-slate-100">Vendor-Neutral 6-Tier Open Storage Hierarchy</div>
              <div className="text-[11px] text-slate-400 font-mono">{overview.baseDir}</div>
            </div>
            <button
              type="button"
              onClick={handleSyncMemory}
              disabled={isSyncing}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin text-purple-400' : ''}`} />
              <span>Sync Spine &amp; KB into Open Store</span>
            </button>
          </div>

          {/* Open-format files table */}
          <div className="overflow-x-auto border border-white/10 rounded-xl">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead className="bg-white/5 text-slate-400">
                <tr>
                  <th className="py-2 px-3 font-medium">Memory Tier</th>
                  <th className="py-2 px-3 font-medium">Open Format</th>
                  <th className="py-2 px-3 font-medium">File Path</th>
                  <th className="py-2 px-3 font-medium text-right">Size (Bytes)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 bg-[#18181F]">
                {overview.openFormatFiles.map((f) => (
                  <tr key={f.relativePath}>
                    <td className="py-2 px-3 text-slate-200 font-medium">{f.tier}</td>
                    <td className="py-2 px-3 text-slate-300">{f.format}</td>
                    <td className="py-2 px-3 font-mono text-cyan-300">{f.relativePath}</td>
                    <td className="py-2 px-3 font-mono tabular-nums text-right text-slate-300">{f.bytes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* 6-tier summary metrics */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-[11px]">
            <div className="p-2.5 bg-[#18181F] border border-white/10 rounded-lg">
              <div className="text-slate-400">Tier 1 Working Notes</div>
              <div className="text-base font-mono tabular-nums text-white">{overview.tierCounts.tier1_workingNotes}</div>
            </div>
            <div className="p-2.5 bg-[#18181F] border border-white/10 rounded-lg">
              <div className="text-slate-400">Tier 2 Experiential</div>
              <div className="text-base font-mono tabular-nums text-white">{overview.tierCounts.tier2_experientialEntries}</div>
            </div>
            <div className="p-2.5 bg-[#18181F] border border-white/10 rounded-lg">
              <div className="text-slate-400">Tier 3 Historical</div>
              <div className="text-base font-mono tabular-nums text-white">{overview.tierCounts.tier3_historicalEntries}</div>
            </div>
            <div className="p-2.5 bg-[#18181F] border border-white/10 rounded-lg">
              <div className="text-slate-400">Tier 4 Knowledge</div>
              <div className="text-base font-mono tabular-nums text-white">
                {overview.tierCounts.tier4_knowledgeNodes} / {overview.tierCounts.tier4_knowledgeEdges} edges
              </div>
            </div>
            <div className="p-2.5 bg-[#18181F] border border-white/10 rounded-lg">
              <div className="text-slate-400">Tier 5 Procedures</div>
              <div className="text-base font-mono tabular-nums text-white">{overview.tierCounts.tier5_proceduralSkills}</div>
            </div>
            <div className="p-2.5 bg-[#18181F] border border-white/10 rounded-lg">
              <div className="text-slate-400">Tier 6 Mandates</div>
              <div className="text-base font-mono tabular-nums text-white">{overview.tierCounts.tier6_mandates}</div>
            </div>
          </div>

          {/* Live 6-Tier Retrieval Tester */}
          <form onSubmit={handleRetrieveSlice} className="p-3 bg-[#18181F] border border-white/10 rounded-xl space-y-2">
            <div className="font-medium text-slate-200">Test Cross-Tier Memory Retrieval</div>
            <div className="flex gap-2">
              <input
                type="text"
                value={retrievalQuery}
                onChange={(e) => setRetrievalQuery(e.target.value)}
                placeholder="Query across Working, Experiential JSONL, Historical JSONL, Markdown Graph, Procedures, Mandates..."
                className="flex-1 bg-[#101014] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100"
              />
              <button
                type="submit"
                className="flex items-center gap-1.5 px-3 py-2 bg-purple-600 hover:bg-purple-500 text-white rounded-lg text-xs font-medium cursor-pointer shrink-0"
              >
                <Search className="w-3.5 h-3.5" />
                <span>Retrieve Slice</span>
              </button>
            </div>
            {retrievalSlice && (
              <pre className="text-[11px] font-mono text-slate-300 bg-[#101014] p-3 rounded-lg border border-white/10 whitespace-pre-wrap max-h-56 overflow-y-auto">
                {retrievalSlice.promptContextBlock}
              </pre>
            )}
          </form>

          {/* Write Markdown/Graph Semantic Knowledge */}
          <form onSubmit={handleAddKnowledge} className="p-3 bg-[#18181F] border border-white/10 rounded-xl space-y-2">
            <div className="font-medium text-slate-200">Add Knowledge Note (Markdown + Local Graph)</div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                value={kKey}
                onChange={(e) => setKKey(e.target.value)}
                placeholder="Key (e.g. sqlite_migration_note)"
                className="bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100"
              />
              <input
                type="text"
                value={kTitle}
                onChange={(e) => setKTitle(e.target.value)}
                placeholder="Title"
                className="bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100"
              />
              <input
                type="text"
                value={kProvenance}
                onChange={(e) => setKProvenance(e.target.value)}
                placeholder="Provenance"
                className="bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100"
              />
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={kSummary}
                onChange={(e) => setKSummary(e.target.value)}
                placeholder="Verified summary written to knowledge_notes/*.md and knowledge_graph.json"
                className="flex-1 bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100"
              />
              <button
                type="submit"
                disabled={isAddingKnowledge || !kKey.trim() || !kTitle.trim() || !kSummary.trim()}
                className="px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer shrink-0"
              >
                Save Note
              </button>
            </div>
          </form>

          {/* Recent Journal Snapshots */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3 bg-[#18181F] border border-white/10 rounded-xl space-y-1.5">
              <div className="font-medium text-slate-200 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-cyan-400" />
                <span>Recent Experiential JSONL ({experiential.length})</span>
              </div>
              <div className="space-y-1 max-h-44 overflow-y-auto">
                {experiential.slice(0, 6).map((e) => (
                  <div key={e.id} className="text-[11px] py-1 border-b border-white/5 last:border-0">
                    <div className="text-slate-200">{e.summary}</div>
                    <div className="text-[10px] font-mono tabular-nums text-slate-400">
                      #{e.seq} · {e.episodeType} · {e.provenance}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="p-3 bg-[#18181F] border border-white/10 rounded-xl space-y-1.5">
              <div className="font-medium text-slate-200 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-purple-400" />
                <span>Recent Historical JSONL ({historical.length})</span>
              </div>
              <div className="space-y-1 max-h-44 overflow-y-auto">
                {historical.slice(0, 6).map((h) => (
                  <div key={h.id} className="text-[11px] py-1 border-b border-white/5 last:border-0">
                    <div className="text-slate-200">{h.details}</div>
                    <div className="text-[10px] font-mono tabular-nums text-slate-400">
                      #{h.seq} · {h.eventType} · {h.entryHash.slice(0, 12)}...
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {workingWindow && skills.length > 0 && mandates.length > 0 && (
            <div className="text-[11px] text-slate-400">
              Working turn count: <span className="font-mono tabular-nums text-slate-200">{workingWindow.turnCount}</span> · Knowledge graph nodes:{' '}
              <span className="font-mono tabular-nums text-slate-200">{knowledgeGraph.nodes.length}</span> · Revisions:{' '}
              <span className="font-mono tabular-nums text-slate-200">{beliefRevisions.length}</span> · Accountability entries:{' '}
              <span className="font-mono tabular-nums text-slate-200">{accountability.length}</span>
            </div>
          )}
        </div>
      )}

      {/* TAB: CENTURY MEMORY ARCHITECTURE (SPEC 002 v2) */}
      {subTab === 'century' && centuryOverview && (
        <div className="space-y-4">
          <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-sm text-white">
                  Century Immutable SQLite Ledger &amp; Separated KeyVault
                </div>
                <div className="text-[11px] font-mono text-slate-400">
                  Index Model: {centuryOverview.activeModel} · Policy: {centuryOverview.policyVersion}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className={`font-mono text-[11px] ${centuryOverview.integrity.ok ? 'text-emerald-400' : 'text-red-400'}`}>
                  {centuryOverview.integrity.ok
                    ? `Integrity Verified (${centuryOverview.integrity.recordsChecked} records, ${centuryOverview.integrity.auditEntries} audit links)`
                    : `Integrity Alert (${centuryOverview.integrity.hashMismatches.length} mismatches)`}
                </span>
                <button
                  type="button"
                  onClick={loadCenturyOverview}
                  className="flex items-center gap-1 px-2.5 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-[11px] cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Re-Verify</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-2 text-[11px]">
              <div className="p-2 bg-[#101014] border border-white/5 rounded-lg">
                <div className="text-slate-400">Canonical Records</div>
                <div className="font-mono text-sm text-white">{centuryOverview.counts.canonicalRecords}</div>
              </div>
              <div className="p-2 bg-[#101014] border border-white/5 rounded-lg">
                <div className="text-slate-400">AES-256 Encrypted</div>
                <div className="font-mono text-sm text-cyan-300">{centuryOverview.counts.encryptedPrivateRecords}</div>
              </div>
              <div className="p-2 bg-[#101014] border border-white/5 rounded-lg">
                <div className="text-slate-400">Live Bitemporal Beliefs</div>
                <div className="font-mono text-sm text-white">{centuryOverview.counts.beliefsActiveTx}</div>
              </div>
              <div className="p-2 bg-[#101014] border border-white/5 rounded-lg">
                <div className="text-slate-400">Quarantined</div>
                <div className="font-mono text-sm text-amber-300">{centuryOverview.counts.quarantinedItems}</div>
              </div>
              <div className="p-2 bg-[#101014] border border-white/5 rounded-lg">
                <div className="text-slate-400">Erased Subjects</div>
                <div className="font-mono text-sm text-purple-300">{centuryOverview.counts.erasedSubjects}</div>
              </div>
            </div>
          </div>

          <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-1.5">
            <div className="font-medium text-slate-200">Constitutional Governance (Human-Only Ed25519 Stewards)</div>
            {centuryOverview.foundation ? (
              <div className="text-[11px] text-slate-300 space-y-1">
                <div>
                  Version <span className="font-mono text-purple-300">v{centuryOverview.foundation.version}</span> · Effective{' '}
                  <span className="font-mono text-slate-400">{centuryOverview.foundation.effectiveAt}</span>
                </div>
                <div>
                  Stewards:{' '}
                  <span className="font-mono text-cyan-300">
                    {Object.keys(centuryOverview.foundation.stewards).join(', ')}
                  </span>
                </div>
              </div>
            ) : (
              <div className="text-[11px] text-slate-400">
                No foundation constitution initialized yet (requires human steward Ed25519 public keys via ADMINISTER session; AI identities cannot hold steward votes).
              </div>
            )}
          </div>

          <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-1.5">
            <div className="font-medium text-slate-200">Recent Hash-Chained Audit Entries ({centuryOverview.integrity.auditEntries})</div>
            <div className="overflow-x-auto border border-white/10 rounded-lg max-h-52 overflow-y-auto">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-white/5 text-slate-400">
                  <tr>
                    <th className="py-1.5 px-2.5">Seq</th>
                    <th className="py-1.5 px-2.5">Actor</th>
                    <th className="py-1.5 px-2.5">Action</th>
                    <th className="py-1.5 px-2.5">Entry Hash</th>
                    <th className="py-1.5 px-2.5">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 bg-[#101014]">
                  {(centuryOverview.recentAudit || []).slice(0, 12).map((row) => (
                    <tr key={row.seq}>
                      <td className="py-1.5 px-2.5 font-mono text-slate-400">#{row.seq}</td>
                      <td className="py-1.5 px-2.5 text-slate-300">{row.actor}</td>
                      <td className="py-1.5 px-2.5 font-mono text-purple-300">{row.action}</td>
                      <td className="py-1.5 px-2.5 font-mono text-cyan-300">{row.entry_hash.slice(0, 14)}...</td>
                      <td className="py-1.5 px-2.5 font-mono text-slate-400">{row.at}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-1.5">
            <div className="font-medium text-slate-200">Honest Architectural Limits</div>
            <ul className="list-disc pl-4 space-y-1 text-[11px] text-slate-400">
              {centuryOverview.honestLimits.map((lim, i) => (
                <li key={i}>{lim}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* TAB 2.5: BELIEF REVISIONS, EVIDENCE PRESERVATION & FORGETTING ACCOUNTABILITY */}
      {subTab === 'accountability' && (
        <div className="space-y-4">
          {/* Chain Verification Summary */}
          <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-medium text-slate-100">
                Belief Revision, Evidence Preservation &amp; Remembering/Forgetting Accountability
              </div>
              <div className="text-[11px] text-slate-400">
                Revisions snapshot prior Markdown claims under{' '}
                <span className="font-mono text-slate-300">knowledge_notes/revisions/</span>; deletions/archives require explicit rationale and leave cryptographic tombstones.
              </div>
            </div>
            <div className="font-mono tabular-nums text-[11px]">
              {historicalChain?.valid ? (
                <span className="text-emerald-400">
                  Historical Ledger Verified ({historicalChain.entriesCount} entries · Head {historicalChain.headHash.slice(0, 10)}...)
                </span>
              ) : (
                <span className="text-red-400">
                  Historical Chain Alert: {historicalChain?.error || 'Unverified'}
                </span>
              )}
            </div>
          </div>

          {/* Forms: Revise Belief & Accountably Forget */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <form onSubmit={handleReviseBelief} className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2.5">
              <div className="font-medium text-slate-200 flex items-center gap-1.5">
                <GitBranch className="w-3.5 h-3.5 text-cyan-400" />
                <span>Revise Belief (Preserves Prior Evidence Snapshot)</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  list="active-knowledge-keys"
                  value={revKey}
                  onChange={(e) => setRevKey(e.target.value)}
                  placeholder="Target knowledge key"
                  className="bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
                />
                <select
                  value={revProtocol}
                  onChange={(e) => setRevProtocol(e.target.value as BeliefRevisionRecord['protocol'])}
                  className="bg-[#101014] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-slate-100"
                >
                  <option value="REVISE">REVISE (Supersede Claim)</option>
                  <option value="CONTEXTUALIZE">CONTEXTUALIZE (Scope Boundary)</option>
                  <option value="BRANCH">BRANCH (Competing Hypothesis)</option>
                  <option value="DEFER">DEFER (Insufficient Evidence)</option>
                  <option value="REJECT">REJECT (Empirical Refutation)</option>
                </select>
              </div>
              <datalist id="active-knowledge-keys">
                {knowledgeGraph.nodes
                  .filter((n) => n.status !== 'forgotten')
                  .map((n) => (
                    <option key={n.key} value={n.key} />
                  ))}
              </datalist>
              <input
                type="text"
                value={revNewSummary}
                onChange={(e) => setRevNewSummary(e.target.value)}
                placeholder="Updated belief statement (required)"
                className="w-full bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  value={revReason}
                  onChange={(e) => setRevReason(e.target.value)}
                  placeholder="Revision rationale (required)"
                  className="bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
                />
                <input
                  type="text"
                  value={revProvenance}
                  onChange={(e) => setRevProvenance(e.target.value)}
                  placeholder="Supporting provenance"
                  className="bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
                />
              </div>
              {revError && <div className="text-red-400 text-[11px]">{revError}</div>}
              <button
                type="submit"
                disabled={isRevisingBelief || !revKey.trim() || !revNewSummary.trim() || !revReason.trim()}
                className="px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
              >
                {isRevisingBelief ? 'Revising...' : 'Revise & Archive Prior Evidence'}
              </button>
            </form>

            <form onSubmit={handleForgetMemory} className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2.5">
              <div className="font-medium text-slate-200 flex items-center gap-1.5">
                <Archive className="w-3.5 h-3.5 text-amber-300" />
                <span>Accountably Forget or Archive Memory (Reason Required)</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  list="active-knowledge-keys"
                  value={forgetKey}
                  onChange={(e) => setForgetKey(e.target.value)}
                  placeholder="Target knowledge key"
                  className="bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
                />
                <select
                  value={forgetMode}
                  onChange={(e) => setForgetMode(e.target.value as 'archive' | 'tombstone_forget')}
                  className="bg-[#101014] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-slate-100"
                >
                  <option value="archive">Archive (Keep Snapshot + Tombstone)</option>
                  <option value="tombstone_forget">Tombstone Forget (Scrub Active + Keep SHA-256)</option>
                </select>
              </div>
              <input
                type="text"
                value={forgetReason}
                onChange={(e) => setForgetReason(e.target.value)}
                placeholder="Explicit reason for forgetting/archiving (mandatory for accountability)"
                className="w-full bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
              />
              {forgetError && <div className="text-red-400 text-[11px]">{forgetError}</div>}
              <button
                type="submit"
                disabled={isForgetting || !forgetKey.trim() || !forgetReason.trim()}
                className="px-3 py-1.5 bg-amber-600/80 hover:bg-amber-600 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
              >
                {isForgetting ? 'Recording Tombstone...' : 'Execute Accountable Forget'}
              </button>
            </form>
          </div>

          {/* Belief Revision Lineage Table */}
          <div className="space-y-1.5">
            <div className="font-medium text-slate-200">Belief Revision Lineage ({beliefRevisions.length})</div>
            <div className="overflow-x-auto border border-white/10 rounded-xl">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-white/5 text-slate-400">
                  <tr>
                    <th className="py-2 px-3 font-medium">Seq / Protocol</th>
                    <th className="py-2 px-3 font-medium">Key</th>
                    <th className="py-2 px-3 font-medium">Prior Claim -&gt; Revised Claim</th>
                    <th className="py-2 px-3 font-medium">Reason &amp; Preserved Snapshot</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 bg-[#18181F]">
                  {beliefRevisions.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-3 px-3 text-slate-400">
                        No belief revisions recorded yet. Revise a knowledge note or run Continuity Verification to record lineage.
                      </td>
                    </tr>
                  ) : (
                    beliefRevisions.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2 px-3 font-mono tabular-nums text-cyan-300">
                          #{r.seq} · {r.protocol}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-200">{r.key}</td>
                        <td className="py-2 px-3 text-slate-300">
                          <div className="text-slate-400 line-through">{r.previousSummary}</div>
                          <div className="text-slate-100">{r.newSummary}</div>
                        </td>
                        <td className="py-2 px-3 text-slate-300">
                          <div>{r.reason}</div>
                          <div className="text-[10px] font-mono text-emerald-300">{r.previousSnapshotFile}</div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Accountability Ledger Table */}
          <div className="space-y-1.5">
            <div className="font-medium text-slate-200">
              Remembering &amp; Forgetting Accountability Ledger ({accountability.length})
            </div>
            <div className="overflow-x-auto border border-white/10 rounded-xl">
              <table className="w-full text-left border-collapse text-[11px]">
                <thead className="bg-white/5 text-slate-400">
                  <tr>
                    <th className="py-2 px-3 font-medium">Seq</th>
                    <th className="py-2 px-3 font-medium">Action</th>
                    <th className="py-2 px-3 font-medium">Target Key</th>
                    <th className="py-2 px-3 font-medium">Reason</th>
                    <th className="py-2 px-3 font-medium">Digest / Reversible</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 bg-[#18181F]">
                  {accountability.map((a) => (
                    <tr key={a.id}>
                      <td className="py-2 px-3 font-mono tabular-nums text-slate-400">#{a.seq}</td>
                      <td className="py-2 px-3 font-mono uppercase text-purple-300">{a.action}</td>
                      <td className="py-2 px-3 font-mono text-slate-200">{a.targetKey}</td>
                      <td className="py-2 px-3 text-slate-300">{a.reason}</td>
                      <td className="py-2 px-3 font-mono tabular-nums text-slate-400">
                        {a.summaryDigest.slice(0, 12)}... · {a.reversible ? 'reversible' : 'redacted'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: SWAPPABLE REASONING ENGINES & CONNECTION LIFECYCLE */}
      {subTab === 'engines' && (
        <div className="space-y-4">
          <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-semibold text-slate-100">Model Connection Lifecycle (Discover → Evaluate → Verify → Approve &amp; Connect)</div>
                <p className="text-[11px] text-slate-400">
                  Changing the LLM never changes Larua&apos;s machine: Identity Manifest, 6-tier memory, permissions, and tools stay mounted independently. Discovery is read-only; connecting requires verification and explicit approval.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={isDiscovering}
                  onClick={handleDiscoverModels}
                  className="px-3 py-1.5 rounded-lg bg-cyan-600/80 hover:bg-cyan-600 disabled:opacity-40 text-white text-xs font-medium cursor-pointer flex items-center gap-1.5"
                >
                  <Search className="w-3.5 h-3.5" />
                  {isDiscovering ? 'Discovering...' : 'Discover Providers'}
                </button>
                <button
                  type="button"
                  disabled={isCheckingHealth}
                  onClick={handleRunHealthCheck}
                  className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 disabled:opacity-40 text-slate-200 text-xs font-medium cursor-pointer flex items-center gap-1.5"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isCheckingHealth ? 'animate-spin' : ''}`} />
                  {isCheckingHealth ? 'Checking Health...' : 'Run Health Check'}
                </button>
              </div>
            </div>

            <input
              type="text"
              value={switchReason}
              onChange={(e) => setSwitchReason(e.target.value)}
              placeholder="Optional connection rationale logged to historical_journal.jsonl..."
              className="w-full bg-[#101014] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
            />

            {engineActionMessage && (
              <div className="p-2 rounded-lg bg-emerald-950/30 border border-emerald-500/30 text-emerald-300 text-[11px]">
                {engineActionMessage}
              </div>
            )}
            {engineActionError && (
              <div className="p-2 rounded-lg bg-red-950/30 border border-red-500/30 text-red-300 text-[11px]">
                {engineActionError}
              </div>
            )}
            {lastInvariantCheck && (
              <div className="p-2.5 rounded-lg bg-purple-950/25 border border-purple-500/30 text-[11px] text-purple-200 space-y-0.5">
                <div className="font-medium flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                  Machine Invariance Verified: {lastInvariantCheck.preserved ? 'PASSED' : 'MISMATCH'}
                </div>
                <div className="font-mono text-[10px] text-slate-300">
                  Manifest SHA-256: {lastInvariantCheck.manifestHeadBefore.slice(0, 12)} → {lastInvariantCheck.manifestHeadAfter.slice(0, 12)} · Memory Notes: {lastInvariantCheck.memoryNotesBefore} → {lastInvariantCheck.memoryNotesAfter} · Tools: {lastInvariantCheck.toolCountBefore} → {lastInvariantCheck.toolCountAfter}
                </div>
              </div>
            )}
          </div>

          {/* Explicit Approval Banner before switching */}
          {pendingApproval && (
            <div className="p-3.5 rounded-xl bg-amber-950/30 border border-amber-500/40 space-y-2">
              <div className="font-semibold text-amber-200 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-400" />
                Explicit Approval Required Before Connecting Provider
              </div>
              <p className="text-[11px] text-slate-200">{pendingApproval.message}</p>
              <div className="text-[11px] text-slate-300 flex flex-wrap gap-3">
                <span>Provider: <strong className="text-white">{pendingApproval.providerName}</strong></span>
                <span>Model: <strong className="font-mono text-cyan-300">{pendingApproval.modelName}</strong></span>
                <span>Cost Tier: <strong className="text-white">{pendingApproval.costTier}</strong></span>
                <span>Credentials: <strong className={pendingApproval.credentialsSatisfied ? 'text-emerald-300' : 'text-red-300'}>{pendingApproval.credentialsSatisfied ? 'Satisfied (Server Env)' : 'Missing'}</strong></span>
              </div>
              {pendingApproval.warnings.length > 0 && (
                <ul className="list-disc pl-4 text-[11px] text-amber-200/90 space-y-0.5">
                  {pendingApproval.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  disabled={isSwitchingEngine || !pendingApproval.credentialsSatisfied}
                  onClick={handleApproveAndConnect}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-medium cursor-pointer"
                >
                  {isSwitchingEngine ? 'Verifying & Connecting...' : 'Approve, Verify & Connect'}
                </button>
                <button
                  type="button"
                  onClick={() => setPendingApproval(null)}
                  className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-slate-200 text-xs font-medium cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Active & Health Monitored Engines */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {engines.map((eng) => {
              const isActive = eng.id === activeEngineId;
              const healthRec = connectionState?.health?.[eng.id];
              return (
                <div
                  key={eng.id}
                  className={`p-3.5 rounded-xl border space-y-2 ${
                    isActive ? 'bg-purple-950/25 border-purple-500/50' : 'bg-[#18181F] border-white/10'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-semibold text-slate-100">{eng.label}</div>
                      <div className="text-[11px] font-mono text-cyan-300">{eng.modelName}</div>
                    </div>
                    <div className="text-right space-y-0.5">
                      <div className="text-[10px] font-mono uppercase text-slate-300">
                        {isActive ? 'Active CPU' : eng.available ? 'Ready' : 'Env Unset'}
                      </div>
                      {healthRec && (
                        <div
                          className={`text-[10px] font-mono uppercase ${
                            healthRec.status === 'connected'
                              ? 'text-emerald-300'
                              : healthRec.status === 'degraded'
                              ? 'text-amber-300'
                              : healthRec.status === 'disconnected'
                              ? 'text-red-400'
                              : 'text-slate-400'
                          }`}
                        >
                          Health: {healthRec.status}
                          {typeof healthRec.latencyMs === 'number' ? ` (${healthRec.latencyMs}ms)` : ''}
                        </div>
                      )}
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-400">{eng.availabilityReason}</p>
                  {healthRec?.disconnectionDetected && (
                    <div className="text-[10px] text-red-300 bg-red-950/30 border border-red-500/30 px-2 py-1 rounded">
                      Disconnection detected: {healthRec.statusReason}
                    </div>
                  )}
                  {eng.endpointHint && <div className="text-[10px] font-mono text-slate-500">{eng.endpointHint}</div>}
                  <div className="flex flex-wrap gap-2 pt-1">
                    <button
                      type="button"
                      disabled={busyCandidateId === eng.id}
                      onClick={() => handleVerifyCandidate(eng.id)}
                      className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/15 text-slate-200 text-[11px] font-medium cursor-pointer"
                    >
                      {busyCandidateId === eng.id ? 'Verifying...' : 'Verify'}
                    </button>
                    <button
                      type="button"
                      disabled={isActive || isSwitchingEngine}
                      onClick={() => handleRequestConnect(eng.id)}
                      className={`px-3 py-1 rounded-lg text-[11px] font-medium cursor-pointer ${
                        isActive
                          ? 'bg-purple-600/30 text-purple-200 cursor-default'
                          : 'bg-purple-600 hover:bg-purple-500 text-white'
                      }`}
                    >
                      {isActive ? 'Currently Mounted' : 'Request Connect'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Discovered Models Catalog (Read-Only Search Results) */}
          {connectionState && connectionState.discoveredCandidates.length > 0 && (
            <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2">
              <div className="flex items-center justify-between">
                <div className="font-medium text-slate-200">
                  Discovered Model Candidates ({connectionState.discoveredCandidates.length})
                </div>
                {connectionState.lastDiscoveryAt && (
                  <div className="text-[10px] font-mono text-slate-400">
                    Scanned: {new Date(connectionState.lastDiscoveryAt).toLocaleTimeString()}
                  </div>
                )}
              </div>
              <div className="space-y-2">
                {connectionState.discoveredCandidates.map((cand: DiscoveredModelCandidate) => {
                  const evalRep = connectionState.evaluations?.[cand.candidateId];
                  const verRep = connectionState.verifications?.[cand.candidateId];
                  const isConnectedCandidate = connectionState.activeCandidateId === cand.candidateId;
                  return (
                    <div
                      key={cand.candidateId}
                      className="p-2.5 rounded-lg bg-[#101014] border border-white/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                    >
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs text-cyan-300">{cand.modelName}</span>
                          <span className="text-[10px] text-slate-400">{cand.providerName}</span>
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/5 text-slate-300">
                            {cand.costTier}
                          </span>
                          <span className="text-[10px] font-mono text-slate-400">
                            via {cand.discoverySource}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {cand.credentialRequirement}
                          {cand.endpointDisplay ? ` · ${cand.endpointDisplay}` : ''}
                        </div>
                        {evalRep && (
                          <div className="text-[10px] text-slate-300">
                            Evaluated: compatible={String(evalRep.compatible)}, available={String(evalRep.available)}
                            {evalRep.warnings.length > 0 ? ` · ${evalRep.warnings[0]}` : ''}
                          </div>
                        )}
                        {verRep && (
                          <div className={`text-[10px] font-mono ${verRep.verified ? 'text-emerald-300' : 'text-red-300'}`}>
                            Verified={String(verRep.verified)} (conn={String(verRep.connectionOk)}, reason={String(verRep.reasoningOk)}, tools={String(verRep.toolsOk)}, {verRep.latencyMs}ms)
                          </div>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={busyCandidateId === cand.candidateId}
                          onClick={() => handleEvaluateCandidate(cand.candidateId)}
                          className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-[11px] text-slate-200 cursor-pointer"
                        >
                          Evaluate
                        </button>
                        <button
                          type="button"
                          disabled={busyCandidateId === cand.candidateId}
                          onClick={() => handleVerifyCandidate(cand.candidateId)}
                          className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-[11px] text-slate-200 cursor-pointer"
                        >
                          Verify
                        </button>
                        <button
                          type="button"
                          disabled={isConnectedCandidate || isSwitchingEngine}
                          onClick={() => handleRequestConnect(cand.candidateId)}
                          className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer ${
                            isConnectedCandidate
                              ? 'bg-purple-600/30 text-purple-200 cursor-default'
                              : 'bg-purple-600 hover:bg-purple-500 text-white'
                          }`}
                        >
                          {isConnectedCandidate ? 'Connected' : 'Connect'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Configurable Fallback Providers & Disconnection Log */}
          {connectionState && (
            <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-medium text-slate-200">Configurable Fallback Providers &amp; Approval Policy</div>
                <div className="flex flex-wrap gap-3 text-[11px] text-slate-300">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={connectionState.autoFallbackEnabled}
                      onChange={(e) => handleUpdateFallbackConfig({ autoFallbackEnabled: e.target.checked })}
                    />
                    Auto-Fallback on Error/Disconnect
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={connectionState.requireApprovalBeforeSwitch}
                      onChange={(e) => handleUpdateFallbackConfig({ requireApprovalBeforeSwitch: e.target.checked })}
                    />
                    Require Approval Before Switch
                  </label>
                </div>
              </div>
              <div className="space-y-1">
                {connectionState.fallbackOrder.map((engId, idx) => (
                  <div
                    key={engId}
                    className="flex items-center justify-between px-2.5 py-1.5 rounded bg-[#101014] border border-white/5 text-[11px]"
                  >
                    <span className="font-mono text-slate-200">
                      {idx + 1}. {engId}
                    </span>
                    <div className="flex gap-1">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => handleMoveFallbackEngine(idx, -1)}
                        className="px-2 py-0.5 rounded bg-white/10 hover:bg-white/15 disabled:opacity-30 text-slate-200 cursor-pointer"
                      >
                        Up
                      </button>
                      <button
                        type="button"
                        disabled={idx === connectionState.fallbackOrder.length - 1}
                        onClick={() => handleMoveFallbackEngine(idx, 1)}
                        className="px-2 py-0.5 rounded bg-white/10 hover:bg-white/15 disabled:opacity-30 text-slate-200 cursor-pointer"
                      >
                        Down
                      </button>
                    </div>
                  </div>
                ))}
              </div>
              {connectionState.disconnectionEvents.length > 0 && (
                <div className="pt-1 space-y-1">
                  <div className="text-[11px] font-medium text-red-300">
                    Recent Disconnection Events ({connectionState.disconnectionEvents.length})
                  </div>
                  {connectionState.disconnectionEvents.slice(0, 4).map((ev, i) => (
                    <div key={i} className="text-[10px] font-mono text-red-300/90 bg-red-950/20 px-2 py-1 rounded">
                      [{ev.timestamp}] {ev.engineId}: {ev.previousStatus} → {ev.newStatus} ({ev.reason})
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="p-3 bg-[#18181F] border border-white/10 rounded-xl space-y-1">
            <div className="font-medium text-slate-200">Portable Python Wrapper (Outside Node.js)</div>
            <p className="text-[11px] text-slate-400">
              To verify cross-runtime and hardware portability directly against the same directory from any terminal:
            </p>
            <pre className="text-[11px] font-mono text-cyan-300 bg-[#101014] p-2.5 rounded-lg border border-white/5 overflow-x-auto">
              python3 scripts/larua_engine_wrapper.py --verify{'\n'}
              python3 scripts/larua_engine_wrapper.py --engine local --prompt &quot;Who are you?&quot;
            </pre>
          </div>
        </div>
      )}

      {/* TAB 4: CONTINUITY VERIFICATION SUITE */}
      {subTab === 'verify' && (
        <div className="space-y-4">
          <div className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-3">
            <div className="font-medium text-slate-100">Pre-Migration Continuity Verification Suite</div>
            <p className="text-[11px] text-slate-400">
              Runs standardized behavioral, philosophy, experiential JSONL, semantic graph, and mandate recall prompts against two different engines mounted on the exact same Identity Manifest and 6-tier open store.
            </p>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5">
                <label className="text-[11px] text-slate-400">Engine A:</label>
                <select
                  value={verifyEngineA}
                  onChange={(e) => setVerifyEngineA(e.target.value as ReasoningEngineId)}
                  className="bg-[#101014] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-slate-100"
                >
                  {engines.map((eng) => (
                    <option key={eng.id} value={eng.id}>
                      {eng.id}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-1.5">
                <label className="text-[11px] text-slate-400">Engine B:</label>
                <select
                  value={verifyEngineB}
                  onChange={(e) => setVerifyEngineB(e.target.value as ReasoningEngineId)}
                  className="bg-[#101014] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-slate-100"
                >
                  {engines.map((eng) => (
                    <option key={eng.id} value={eng.id}>
                      {eng.id}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="button"
                onClick={handleRunVerification}
                disabled={isRunningVerify}
                className="flex items-center gap-1.5 px-3.5 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-lg text-xs font-medium cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{isRunningVerify ? 'Running Probes...' : 'Run Continuity Verification'}</span>
              </button>
            </div>
            {verifyError && <div className="text-red-400 text-[11px]">{verifyError}</div>}
          </div>

          {verifyReport && (
            <div className="space-y-3">
              <div className="p-3 bg-[#18181F] border border-white/10 rounded-xl flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="font-medium text-white">{verifyReport.summary}</div>
                  <div className="text-[11px] font-mono tabular-nums text-slate-400">
                    Manifest Valid: {String(verifyReport.manifestChainValid)} · Historical Valid:{' '}
                    {String(verifyReport.historicalChainValid)} · Head: {verifyReport.manifestHeadHash.slice(0, 14)}... · Probes:{' '}
                    {verifyReport.passCount}/{verifyReport.totalProbes}
                  </div>
                </div>
                <span className={`font-mono text-xs font-semibold ${verifyReport.overallPassed ? 'text-emerald-400' : 'text-amber-300'}`}>
                  {verifyReport.overallPassed ? 'CONTINUITY INTACT' : 'REVIEW NEEDED'}
                </span>
              </div>

              <div className="space-y-2.5">
                {verifyReport.probes.map((probe) => (
                  <div key={probe.probeId} className="p-3 bg-[#18181F] border border-white/10 rounded-xl space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-medium text-slate-100">
                        {probe.category} — {probe.prompt}
                      </div>
                      <span className={`font-mono text-[11px] ${probe.continuityPreserved ? 'text-emerald-400' : 'text-red-400'}`}>
                        {probe.continuityPreserved ? 'PASS' : 'FAIL'}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px]">
                      <div className="p-2 bg-[#101014] rounded-lg border border-white/5 space-y-1">
                        <div className="font-mono text-cyan-300">
                          A: {probe.engineAResult.engineId} ({probe.engineAResult.latencyMs}ms)
                        </div>
                        <div className="text-slate-300 whitespace-pre-wrap">{probe.engineAResult.responseExcerpt}</div>
                        <div className="text-[10px] font-mono text-slate-400">
                          Matched: {probe.engineAResult.matchedSignals.join(', ')}
                        </div>
                      </div>
                      <div className="p-2 bg-[#101014] rounded-lg border border-white/5 space-y-1">
                        <div className="font-mono text-purple-300">
                          B: {probe.engineBResult.engineId} ({probe.engineBResult.latencyMs}ms)
                        </div>
                        <div className="text-slate-300 whitespace-pre-wrap">{probe.engineBResult.responseExcerpt}</div>
                        <div className="text-[10px] font-mono text-slate-400">
                          Matched: {probe.engineBResult.matchedSignals.join(', ')}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
