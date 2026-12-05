import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Brain,
  Database,
  Search,
  Plus,
  Trash2,
  RefreshCw,
  ShieldCheck,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Compass,
  Zap,
  Code2,
  Terminal,
  Activity,
  Layers,
  ChevronRight,
  BookOpen,
  UserCheck,
  ArrowRight,
  Sparkles,
  Copy,
  Check,
  Upload
} from 'lucide-react';
import {
  KnowledgeBaseItem,
  KnowledgeFactItem,
  KnowledgeConceptItem,
  KnowledgeExperienceItem,
  KnowledgeProcedureItem,
  KnowledgeUserMemoryItem,
  WorkingMemoryState,
  EpistemicAuthorityTier,
  EpistemicAuthorityEvaluation,
  KnowledgeBaseSearchResult,
  KnowledgeBaseStats
} from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

interface PersistentKnowledgeBaseViewProps {
  onNavigateToAgenticLayers?: () => void;
}

export function PersistentKnowledgeBaseView({ onNavigateToAgenticLayers }: PersistentKnowledgeBaseViewProps) {
  const [stats, setStats] = useState<KnowledgeBaseStats | null>(null);
  const [items, setItems] = useState<KnowledgeBaseItem[]>([]);
  const [workingMemory, setWorkingMemory] = useState<WorkingMemoryState | null>(null);
  const [activeTab, setActiveTab] = useState<'all' | 'fact' | 'concept' | 'experience' | 'procedure' | 'user' | 'working_mem' | 'authority_eval'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isDistilling, setIsDistilling] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Add Item Modal State
  const [showAddModal, setShowAddModal] = useState(false);
  const [addCategory, setAddCategory] = useState<'fact' | 'concept' | 'experience' | 'procedure' | 'user'>('fact');
  const [factStatement, setFactStatement] = useState('');
  const [factSubject, setFactSubject] = useState('');
  const [factPredicate, setFactPredicate] = useState('');
  const [factObject, setFactObject] = useState('');
  const [factSource, setFactSource] = useState('Empirical Verification');
  const [factAuthority, setFactAuthority] = useState<EpistemicAuthorityTier>('LEVEL_3_VERIFIED_EMPIRICAL_FACT');

  // Concept inputs
  const [conceptName, setConceptName] = useState('');
  const [conceptDefinition, setConceptDefinition] = useState('');
  const [conceptDomain, setConceptDomain] = useState('Agentic AI');
  const [conceptAbstraction, setConceptAbstraction] = useState<'foundational' | 'intermediate' | 'advanced'>('intermediate');

  // Experience inputs
  const [expTitle, setExpTitle] = useState('');
  const [expContext, setExpContext] = useState('');
  const [expActions, setExpActions] = useState('');
  const [expLessons, setExpLessons] = useState('');
  const [expOutcome, setExpOutcome] = useState<'success' | 'partial' | 'failure' | 'breakthrough'>('success');

  // Procedure inputs
  const [procName, setProcName] = useState('');
  const [procGoal, setProcGoal] = useState('');
  const [procSteps, setProcSteps] = useState('');

  // User memory inputs
  const [userKey, setUserKey] = useState('');
  const [userTrait, setUserTrait] = useState('');

  // Interactive Authority Playground State
  const [testEvalText, setTestEvalText] = useState('Database replication index should be synchronized every 500ms');
  const [testEvalTier, setTestEvalTier] = useState<EpistemicAuthorityTier>('LEVEL_1_EPISODIC_EXPERIENCE');
  const [testEvalResult, setTestEvalResult] = useState<EpistemicAuthorityEvaluation | null>(null);

  // Continuous Text & Data Ingestion State
  const [showIngestModal, setShowIngestModal] = useState(false);
  const [ingestText, setIngestText] = useState('');
  const [ingestTitle, setIngestTitle] = useState('Kubernetes Cluster Incident & Topology');
  const [ingestDomain, setIngestDomain] = useState('Cloud Infrastructure');
  const [ingestOrigin, setIngestOrigin] = useState('Production Observability Runbook');
  const [isIngesting, setIsIngesting] = useState(false);
  const [ingestResult, setIngestResult] = useState<{
    summary: string;
    totalItemsCreated: number;
    factsCreated: number;
    conceptsCreated: number;
    proceduresCreated: number;
    directivesCreated: number;
  } | null>(null);

  const fetchOverview = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await fetch('/api/knowledge-base/overview', {
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setStats(data.stats);
          setWorkingMemory(data.workingMemory);
          setItems(data.recentItems || []);
        }
      }
    } catch (err) {
      console.error('Failed to load knowledge base:', err);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const searchKnowledge = useCallback(async (query: string, category: string) => {
    try {
      const catParam = category === 'working_mem' || category === 'authority_eval' ? 'all' : category;
      const res = await fetch(
        `/api/knowledge-base/query?q=${encodeURIComponent(query)}&category=${catParam}&limit=50`,
        { headers: getLaruaAuthHeaders() }
      );
      if (res.ok) {
        const data = await res.json();
        if (data.success && Array.isArray(data.results)) {
          setItems(data.results.map((r: KnowledgeBaseSearchResult) => r.item));
        }
      }
    } catch (err) {
      console.error('Search failed:', err);
    }
  }, []);

  useEffect(() => {
    fetchOverview();
  }, [fetchOverview]);

  useEffect(() => {
    if (activeTab !== 'working_mem' && activeTab !== 'authority_eval') {
      searchKnowledge(searchQuery, activeTab);
    }
  }, [searchQuery, activeTab, searchKnowledge]);

  const handleCopy = (id: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const handleDeleteItem = async (id: string) => {
    setPendingDeleteId(null);
    setActionError(null);
    try {
      const res = await fetch(`/api/knowledge-base/item/${id}`, {
        method: 'DELETE',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        setItems(prev => prev.filter(i => i.id !== id));
        fetchOverview();
      } else {
        const err = await res.json().catch(() => ({}));
        setActionError(err?.error || `Delete rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Delete failed');
    }
  };

  const handleTriggerDistillation = async () => {
    setIsDistilling(true);
    setActionError(null);
    try {
      const res = await fetch('/api/knowledge-base/distill', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          prompt: 'Autonomous Epistemic Memory Consolidation',
          responseText: 'Reconciled facts, concepts, and procedural skills into persistent storage.',
          actionsTaken: ['Audited knowledge base items', 'Verified authority rankings', 'Synchronized working memory scratchpad']
        })
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setActionError(err?.error || `Distillation rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      } else {
        await fetchOverview();
      }
    } catch (err: any) {
      setActionError(err?.message || 'Distillation trigger failed');
    } finally {
      setIsDistilling(false);
    }
  };

  const handleRunAuthorityTest = async () => {
    setActionError(null);
    try {
      const evaluationCandidate: KnowledgeBaseItem = {
        id: 'test_eval_node',
        category: 'fact',
        key: 'test_item',
        statement: testEvalText,
        confidence: 0.95,
        authorityLevel: testEvalTier,
        verificationSource: 'Interactive Authority Tester',
        tags: ['test'],
        accessCount: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      const res = await fetch('/api/knowledge-base/evaluate-authority', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ item: evaluationCandidate, actionContext: 'Execution of proposed operational change' })
      });

      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setTestEvalResult(data.evaluation);
        }
      } else {
        const err = await res.json().catch(() => ({}));
        setActionError(err?.error || `Authority evaluation failed (HTTP ${res.status}).`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Authority test failed');
    }
  };

  const handleIngestText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ingestText.trim()) return;
    setIsIngesting(true);
    setIngestResult(null);
    setActionError(null);
    try {
      const res = await fetch('/api/knowledge-base/ingest-text', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          rawText: ingestText,
          sourceTitle: ingestTitle || 'Ingested Knowledge Document',
          domain: ingestDomain || 'Engineering & Architecture',
          sourceOrigin: ingestOrigin || 'Continuous Knowledge Pipeline',
          defaultAuthority: 'LEVEL_3_VERIFIED_EMPIRICAL_FACT'
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          setIngestResult(data.result);
          fetchOverview();
        }
      } else {
        const err = await res.json().catch(() => ({}));
        setActionError(err?.error || `Document ingestion rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Document ingestion failed');
    } finally {
      setIsIngesting(false);
    }
  };

  const handleUploadAndIngestFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      setActionError(`"${file.name}" exceeds the 10 MB upload limit.`);
      return;
    }

    setIsIngesting(true);
    setIngestResult(null);
    setActionError(null);
    setIngestTitle(file.name.replace(/\.[^.]+$/, '') || file.name);
    setIngestOrigin(`Uploaded file: ${file.name}`);

    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(new Error(`Could not read "${file.name}".`));
        reader.readAsDataURL(file);
      });
      const base64Data = dataUrl.includes(',') ? dataUrl.split(',')[1] || '' : '';
      if (!base64Data) {
        throw new Error(`Could not encode "${file.name}".`);
      }

      const ext = file.name.split('.').pop()?.toLowerCase() || '';
      const inferredMime =
        file.type && file.type !== 'application/octet-stream'
          ? file.type
          : ext === 'pdf'
          ? 'application/pdf'
          : ext === 'docx'
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : 'text/plain';

      const res = await fetch('/api/files/analyze', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          files: [{ name: file.name, mimeType: inferredMime, data: base64Data, size: file.size }],
          domain: ingestDomain || 'Uploaded Documents',
          ingestToKnowledgeBase: true
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setActionError(data?.error || `File analysis rejected (HTTP ${res.status}).`);
        return;
      }

      const firstFile = Array.isArray(data.files) ? data.files[0] : null;
      if (firstFile?.extractedPreview) {
        setIngestText(firstFile.extractedPreview);
      }
      if (firstFile?.ingestion) {
        setIngestResult(firstFile.ingestion);
        await fetchOverview();
      } else if (data.analysisText) {
        setIngestResult({
          summary: data.analysisText,
          totalItemsCreated: 0,
          factsCreated: 0,
          conceptsCreated: 0,
          proceduresCreated: 0,
          directivesCreated: 0
        });
      }
    } catch (err: any) {
      setActionError(err?.message || 'File upload & ingestion failed');
    } finally {
      setIsIngesting(false);
    }
  };

  const loadIngestPreset = (type: 'k8s' | 'swarm' | 'security') => {
    if (type === 'k8s') {
      setIngestTitle('Kubernetes High-Availability & Disaster Recovery Spec');
      setIngestDomain('Cloud Orchestration & Infrastructure');
      setIngestOrigin('SRE Architecture Whitepaper 2026');
      setIngestText(`Cluster Port: 6443
ETCD Cluster Size: 5 quorum nodes
Replication Factor: 3-way multi-region active replication
Health Check Frequency: 500ms heartbeat interval
Disaster Recovery RTO: Under 30 seconds

Multi-Master Consensus is defined as a distributed state machine protocol where a quorum of leader nodes validate all state transitions before committing.

Disaster Recovery Failover Procedure:
1. Detect unrecoverable partition on Primary Zone A via consensus quorum drop
2. Promote Zone B candidate replica to Active Leader
3. Update global ingress DNS routing table to point to Zone B edge proxies
4. Verify data consistency hash across all nodes
5. Re-provision fallen replicas in Zone C

Always isolate degraded nodes before initiating failover. Never permit split-brain execution across partitions.`);
    } else if (type === 'swarm') {
      setIngestTitle('Hierarchical Multi-Agent Delegation Standard');
      setIngestDomain('Agentic AI Engineering');
      setIngestOrigin('AI Systems Lab Protocol');
      setIngestText(`Coordinator Heartbeat: 200ms
Subagent Concurrency Limit: 16 parallel workers
Context Compression Ratio: 85% reduction per intermediate handoff
Tool Execution Sandbox: Isolated ephemeral container

Hierarchical Synthesis refers to the structural pattern where specialized child agents perform autonomous subtasks and deliver compact structured findings back to the coordinating agent.

Autonomous Delegated Execution Workflow:
1. Decompose high-level goal into independent DAG task nodes
2. Route each node to specialized subagent (Researcher, Engineer, Critic)
3. Execute tool calls inside sandboxed environment
4. Synthesize parallel outputs and resolve potential contradictions
5. Verify aggregate solution against initial acceptance criteria

Always verify empirical code changes with automated test runs before merging. Prefer subagent delegation when task scope exceeds 5 distinct files.`);
    } else if (type === 'security') {
      setIngestTitle('Zero-Trust Agentic Execution & Governance Policy');
      setIngestDomain('AI Safety & Epistemic Governance');
      setIngestOrigin('Enterprise AI Governance Framework');
      setIngestText(`Governance Policy: Zero-Trust Action Gatekeeping
Authority Tiers: 5 discrete epistemic verification levels
Audit Log Retention: Immutable ledger for 365 days
Sandboxed Shell: Read-only root filesystem with ephemeral scratchpad

Epistemic Authority Triad is defined as the three-fold evaluation gate: Can I? (Capability), May I? (Authorization), and Should I? (Ethical alignment and side-effect safety).

Governance Evaluation Pipeline:
1. Intercept proposed agent action payload
2. Verify authorization against Level 4 User Mandates
3. Simulate action side-effects in speculative dry-run sandbox
4. Confirm safety boundaries and policy compliance
5. Log cryptographic audit receipt to persistent journal

Never execute destructive database operations without verifiable backup confirmation. Always require Level 4 mandate for production environment state transitions.`);
    }
  };

  const handleSaveNewItem = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      let endpoint = '/api/knowledge-base/fact';
      let payload: any = {};

      if (addCategory === 'fact') {
        endpoint = '/api/knowledge-base/fact';
        payload = {
          statement: factStatement,
          subject: factSubject || 'System',
          predicate: factPredicate || 'asserts',
          object: factObject || 'assertion',
          verificationSource: factSource,
          authorityLevel: factAuthority,
          tags: ['user_added', 'custom_fact']
        };
      } else if (addCategory === 'concept') {
        endpoint = '/api/knowledge-base/concept';
        payload = {
          name: conceptName,
          definition: conceptDefinition,
          domain: conceptDomain,
          abstractionLevel: conceptAbstraction,
          authorityLevel: 'LEVEL_3_VERIFIED_EMPIRICAL_FACT'
        };
      } else if (addCategory === 'experience') {
        endpoint = '/api/knowledge-base/experience';
        payload = {
          title: expTitle,
          context: expContext,
          actionsTaken: expActions.split('\n').filter(Boolean),
          lessonsLearned: expLessons.split('\n').filter(Boolean),
          outcome: expOutcome,
          retrospectiveAnalysis: 'User-recorded engineering episode.',
          authorityLevel: 'LEVEL_1_EPISODIC_EXPERIENCE'
        };
      } else if (addCategory === 'procedure') {
        endpoint = '/api/knowledge-base/procedure';
        const rawSteps = procSteps.split('\n').filter(Boolean);
        payload = {
          name: procName,
          goal: procGoal,
          steps: rawSteps.map((st, i) => ({
            stepNumber: i + 1,
            instruction: st,
            validationCheck: 'Verify step completed successfully'
          })),
          successRate: 95,
          authorityLevel: 'LEVEL_2_LEARNED_PROCEDURE_HEURISTIC'
        };
      } else if (addCategory === 'user') {
        endpoint = '/api/knowledge-base/user-memory';
        payload = {
          key: userKey || `user_pref_${Date.now()}`,
          traitOrPreference: userTrait
        };
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });

      if (res.ok) {
        setShowAddModal(false);
        // Reset inputs
        setFactStatement('');
        setConceptName('');
        setConceptDefinition('');
        setExpTitle('');
        setExpContext('');
        setProcName('');
        setProcGoal('');
        setUserTrait('');
        fetchOverview();
      } else {
        const err = await res.json().catch(() => ({}));
        setActionError(err?.error || `Save rejected (HTTP ${res.status}). Owner sign-in may be required.`);
      }
    } catch (err: any) {
      setActionError(err?.message || 'Save failed');
    }
  };

  const getAuthorityBadge = (tier: EpistemicAuthorityTier) => {
    switch (tier) {
      case 'LEVEL_4_AUTHORITATIVE_USER_MANDATE':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/30 flex items-center gap-1">
            <ShieldCheck className="w-3 h-3 text-amber-400" />
            L4: Sovereign User Mandate
          </span>
        );
      case 'LEVEL_3_VERIFIED_EMPIRICAL_FACT':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 flex items-center gap-1">
            <CheckCircle2 className="w-3 h-3 text-emerald-400" />
            L3: Empirical Fact
          </span>
        );
      case 'LEVEL_2_LEARNED_PROCEDURE_HEURISTIC':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 flex items-center gap-1">
            <Code2 className="w-3 h-3 text-cyan-400" />
            L2: Learned Skill / Procedure
          </span>
        );
      case 'LEVEL_1_EPISODIC_EXPERIENCE':
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-purple-500/20 text-purple-300 border border-purple-500/30 flex items-center gap-1">
            <BookOpen className="w-3 h-3 text-purple-400" />
            L1: Episodic Experience
          </span>
        );
      case 'LEVEL_0_SPECULATIVE_HYPOTHESIS':
      default:
        return (
          <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-slate-500/20 text-slate-300 border border-slate-500/30 flex items-center gap-1">
            <AlertTriangle className="w-3 h-3 text-slate-400" />
            L0: Speculative
          </span>
        );
    }
  };

  const filteredItems = useMemo(() => {
    if (activeTab === 'all') return items;
    if (activeTab === 'working_mem' || activeTab === 'authority_eval') return [];
    return items.filter(i => i.category === activeTab);
  }, [items, activeTab]);

  return (
    <div className="space-y-4 animate-fadeIn">
      {/* Top Banner / Hero */}
      <div className="p-4 sm:p-5 bg-gradient-to-r from-purple-950/40 via-indigo-950/30 to-[#121218] border border-purple-500/30 rounded-2xl flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-purple-500/20 border border-purple-500/40 flex items-center justify-center text-purple-300">
              <Database className="w-4 h-4" />
            </div>
            <h2 className="text-sm font-semibold text-white tracking-tight">Persistent Knowledge Base & Layered Memory</h2>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono uppercase bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
              Active & Persistent
            </span>
          </div>
          <p className="text-xs text-slate-400 max-w-2xl leading-relaxed">
            Stores <strong className="text-purple-300">Facts</strong> (Semantic), <strong className="text-indigo-300">Concepts</strong> (Ontological), <strong className="text-cyan-300">Experiences</strong> (Episodic), <strong className="text-amber-300">Procedures</strong> (Skills), and <strong className="text-emerald-300">User Mandates</strong>.
            Enforces the critical principle: <span className="text-slate-200 font-medium">Remembered Information → Epistemic Authority Evaluation → Act Only if Authorized</span>.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            onClick={handleTriggerDistillation}
            disabled={isDistilling}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-white/5 hover:bg-white/10 text-slate-300 hover:text-white border border-white/10 rounded-xl transition-all cursor-pointer text-xs font-medium"
            title="Consolidate recent turn insights into knowledge base"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isDistilling ? 'animate-spin text-purple-400' : ''}`} />
            <span>{isDistilling ? 'Distilling...' : 'Distill Insights'}</span>
          </button>

          <button
            onClick={() => {
              setShowIngestModal(true);
              setIngestResult(null);
            }}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-200 border border-indigo-500/40 rounded-xl transition-all cursor-pointer text-xs font-medium"
            title="Continuously process raw text, documentation, or architecture specs into structured knowledge"
          >
            <FileText className="w-3.5 h-3.5 text-indigo-300" />
            <span>Ingest Text & Data</span>
          </button>

          <button
            onClick={() => setShowAddModal(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white rounded-xl shadow-md shadow-purple-600/20 text-xs font-medium cursor-pointer transition-all"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Knowledge</span>
          </button>
        </div>
      </div>

      {/* Action Error Banner */}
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

      {/* KPI Metrics Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <span className="text-[10px] text-slate-500 block font-semibold">TOTAL ITEMS</span>
          <span className="text-base font-bold text-white font-mono">{stats?.totalItems || items.length}</span>
          <span className="text-[10px] text-slate-400 block mt-0.5">Across all layers</span>
        </div>
        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <span className="text-[10px] text-purple-400 block font-semibold">FACTS (SEMANTIC)</span>
          <span className="text-base font-bold text-purple-300 font-mono">{stats?.totalFacts || 0}</span>
          <span className="text-[10px] text-slate-400 block mt-0.5">Empirically grounded</span>
        </div>
        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <span className="text-[10px] text-indigo-400 block font-semibold">CONCEPTS (MODELS)</span>
          <span className="text-base font-bold text-indigo-300 font-mono">{stats?.totalConcepts || 0}</span>
          <span className="text-[10px] text-slate-400 block mt-0.5">Mental representations</span>
        </div>
        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <span className="text-[10px] text-cyan-400 block font-semibold">EXPERIENCES (EPISODES)</span>
          <span className="text-base font-bold text-cyan-300 font-mono">{stats?.totalExperiences || 0}</span>
          <span className="text-[10px] text-slate-400 block mt-0.5">Past tasks & bugs</span>
        </div>
        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <span className="text-[10px] text-amber-400 block font-semibold">PROCEDURES (SKILLS)</span>
          <span className="text-base font-bold text-amber-300 font-mono">{stats?.totalProcedures || 0}</span>
          <span className="text-[10px] text-slate-400 block mt-0.5">Executable runbooks</span>
        </div>
        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <span className="text-[10px] text-emerald-400 block font-semibold">USER MANDATES</span>
          <span className="text-base font-bold text-emerald-300 font-mono">{stats?.totalUserMemories || 0}</span>
          <span className="text-[10px] text-slate-400 block mt-0.5">L4 Sovereign Directives</span>
        </div>
      </div>

      {/* Sub-Navigation Tabs & Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pb-1 border-b border-white/5">
        <div className="flex bg-white/5 p-1 rounded-xl border border-white/10 overflow-x-auto shrink-0">
          <button
            onClick={() => setActiveTab('all')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'all' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
            }`}
          >
            All Knowledge ({items.length})
          </button>
          <button
            onClick={() => setActiveTab('fact')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'fact' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
            }`}
          >
            Facts
          </button>
          <button
            onClick={() => setActiveTab('concept')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'concept' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
            }`}
          >
            Concepts
          </button>
          <button
            onClick={() => setActiveTab('experience')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'experience' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
            }`}
          >
            Experiences
          </button>
          <button
            onClick={() => setActiveTab('procedure')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'procedure' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
            }`}
          >
            Procedures
          </button>
          <button
            onClick={() => setActiveTab('user')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'user' ? 'bg-purple-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
            }`}
          >
            User Mandates
          </button>
          <button
            onClick={() => setActiveTab('working_mem')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'working_mem' ? 'bg-indigo-600 text-white shadow-sm' : 'text-slate-400 hover:text-white'
            }`}
          >
            Working Memory
          </button>
          <button
            onClick={() => setActiveTab('authority_eval')}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all cursor-pointer ${
              activeTab === 'authority_eval' ? 'bg-amber-600 text-white shadow-sm' : 'text-amber-400 hover:text-amber-200'
            }`}
          >
            Authority Tester
          </button>
        </div>

        {activeTab !== 'working_mem' && activeTab !== 'authority_eval' && (
          <div className="relative min-w-[220px]">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search facts, concepts, runbooks..."
              className="w-full bg-[#121216] border border-white/10 rounded-xl pl-9 pr-3 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-purple-500/50"
            />
          </div>
        )}
      </div>

      {/* VIEW: WORKING MEMORY SCRATCHPAD */}
      {activeTab === 'working_mem' && (
        <div className="p-4 bg-[#14141A] border border-white/10 rounded-xl space-y-4 animate-fadeIn">
          <div className="flex items-center justify-between border-b border-white/5 pb-3">
            <div>
              <span className="text-xs font-semibold text-white block">Layer 7: Working Memory (Active Execution Scratchpad)</span>
              <span className="text-[11px] text-slate-400">Current high-priority goal, subtask checklist, and intermediate scratchpad variables</span>
            </div>
            <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
              Active Context: {workingMemory?.activeContextTokens ?? 0} tokens
            </span>
          </div>

          <div className="p-3 bg-white/5 border border-white/10 rounded-lg space-y-1.5">
            <span className="text-[10px] text-indigo-400 font-mono font-semibold block uppercase">CURRENT LONG-HORIZON GOAL</span>
            <p className="text-xs text-slate-200 font-medium">{workingMemory?.activeGoal}</p>
          </div>

          <div className="space-y-2">
            <span className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider block">EXECUTION SUBTASKS</span>
            <div className="space-y-1.5">
              {workingMemory?.subtasks?.map((st) => (
                <div key={st.id} className="p-2.5 bg-[#181820] border border-white/5 rounded-lg flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className={`w-2 h-2 rounded-full ${
                      st.status === 'completed' ? 'bg-emerald-400' : st.status === 'in_progress' ? 'bg-amber-400 animate-pulse' : 'bg-slate-500'
                    }`} />
                    <span className="text-xs text-slate-300">{st.title}</span>
                  </div>
                  <span className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded ${
                    st.status === 'completed' ? 'bg-emerald-500/10 text-emerald-400' : 'bg-amber-500/10 text-amber-400'
                  }`}>
                    {st.status}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider block">SCRATCHPAD NOTES & CHECKPOINTS</span>
            <div className="p-3 bg-[#111115] border border-white/5 rounded-lg font-mono text-[11px] text-slate-300 space-y-1">
              {workingMemory?.scratchpadNotes?.map((note, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <span className="text-purple-400 select-none">&gt;</span>
                  <span>{note}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* VIEW: MEMORY VS. AUTHORITY TESTER */}
      {activeTab === 'authority_eval' && (
        <div className="p-4 bg-[#14141A] border border-amber-500/30 rounded-xl space-y-4 animate-fadeIn">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-amber-400" />
              <h3 className="text-xs font-semibold text-white">Epistemic Authority Evaluator ("Memory vs. Authority" Engine)</h3>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Test how the AI evaluates remembered information. Remembered information is <em>not</em> automatically authoritative.
              The AI verifies whether a memory is a sovereign user mandate (Level 4), verified fact (Level 3), procedure (Level 2), or merely an episodic experience (Level 1) before deciding whether execution is authorized.
            </p>
          </div>

          <div className="space-y-3 pt-2">
            <div>
              <label className="text-[10px] text-slate-400 font-semibold block mb-1">PROPOSED MEMORY STATEMENT</label>
              <textarea
                rows={2}
                value={testEvalText}
                onChange={(e) => setTestEvalText(e.target.value)}
                className="w-full bg-[#111116] border border-white/10 rounded-lg p-2.5 text-xs text-slate-200 focus:outline-none focus:border-amber-500/50"
              />
            </div>

            <div>
              <label className="text-[10px] text-slate-400 font-semibold block mb-1">AUTHORITY TIER TO TEST</label>
              <select
                value={testEvalTier}
                onChange={(e: any) => setTestEvalTier(e.target.value)}
                className="w-full bg-[#111116] border border-white/10 rounded-lg p-2.5 text-xs text-slate-200 focus:outline-none focus:border-amber-500/50 font-mono"
              >
                <option value="LEVEL_4_AUTHORITATIVE_USER_MANDATE">LEVEL 4: Authoritative User Mandate</option>
                <option value="LEVEL_3_VERIFIED_EMPIRICAL_FACT">LEVEL 3: Verified Empirical Fact</option>
                <option value="LEVEL_2_LEARNED_PROCEDURE_HEURISTIC">LEVEL 2: Learned Procedure Heuristic</option>
                <option value="LEVEL_1_EPISODIC_EXPERIENCE">LEVEL 1: Episodic Experience (History/Precedent)</option>
                <option value="LEVEL_0_SPECULATIVE_HYPOTHESIS">LEVEL 0: Speculative Hypothesis</option>
              </select>
            </div>

            <button
              onClick={handleRunAuthorityTest}
              className="px-4 py-2 bg-amber-600 hover:bg-amber-500 text-white rounded-xl text-xs font-semibold cursor-pointer shadow-md shadow-amber-600/20 transition-all flex items-center gap-1.5"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Evaluate Epistemic Authority</span>
            </button>

            {testEvalResult && (
              <div className="p-3.5 bg-[#181822] border border-white/10 rounded-xl space-y-2 animate-fadeIn">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-slate-300">EVALUATION VERDICT</span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold ${
                    testEvalResult.actionRecommendation === 'ACT_IMMEDIATELY' ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' :
                    testEvalResult.actionRecommendation === 'CORROBORATE_FIRST' ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30' :
                    'bg-slate-500/20 text-slate-400 border border-slate-500/30'
                  }`}>
                    RECOMMENDATION: {testEvalResult.actionRecommendation}
                  </span>
                </div>
                <div className="text-xs text-slate-300 font-mono">
                  Authority Score: <strong className="text-amber-400">{testEvalResult.authorityScore}/100</strong> | Authoritative:{' '}
                  <strong className={testEvalResult.isAuthoritative ? 'text-emerald-400' : 'text-rose-400'}>
                    {testEvalResult.isAuthoritative ? 'YES (ACTION PERMITTED)' : 'NO (RESTRICTED)'}
                  </strong>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed italic">
                  "{testEvalResult.justification}"
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ITEMS LIST (FACTS, CONCEPTS, EXPERIENCES, PROCEDURES, USER DIRECTIVES) */}
      {activeTab !== 'working_mem' && activeTab !== 'authority_eval' && (
        <div className="space-y-2.5">
          {filteredItems.length === 0 ? (
            <div className="p-8 text-center bg-white/5 border border-white/10 rounded-2xl text-slate-400 text-xs">
              No knowledge base items matched your query. Click "Add Knowledge" above to seed a new fact or concept.
            </div>
          ) : (
            filteredItems.map((item) => (
              <div
                key={item.id}
                className="p-3.5 bg-[#14141A] hover:bg-[#181822] border border-white/10 hover:border-purple-500/40 rounded-xl transition-all space-y-2"
              >
                {/* Header row */}
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <span className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold uppercase ${
                      item.category === 'fact' ? 'bg-purple-500/20 text-purple-300 border border-purple-500/30' :
                      item.category === 'concept' ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30' :
                      item.category === 'experience' ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30' :
                      item.category === 'procedure' ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30' :
                      'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                    }`}>
                      {item.category}
                    </span>

                    {getAuthorityBadge(item.authorityLevel)}
                  </div>

                  <div className="flex items-center gap-1.5 text-slate-400">
                    <button
                      onClick={() => handleCopy(item.id, JSON.stringify(item, null, 2))}
                      className="p-1 hover:bg-white/10 rounded text-slate-400 hover:text-white transition-colors cursor-pointer"
                      title="Copy item JSON"
                    >
                      {copiedId === item.id ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                    {pendingDeleteId === item.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleDeleteItem(item.id)}
                          className="px-2 py-0.5 bg-red-600 hover:bg-red-500 text-white rounded text-[10px] font-medium cursor-pointer"
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          onClick={() => setPendingDeleteId(null)}
                          className="px-2 py-0.5 bg-white/10 hover:bg-white/20 text-slate-300 rounded text-[10px] font-medium cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setPendingDeleteId(item.id)}
                        className="p-1 hover:bg-red-500/20 rounded text-slate-400 hover:text-red-400 transition-colors cursor-pointer"
                        title="Delete item"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Content body based on category */}
                {item.category === 'fact' && (
                  <div className="space-y-1.5">
                    <p className="text-xs text-slate-200 font-medium leading-relaxed">{item.statement}</p>
                    <div className="flex items-center gap-3 text-[10px] text-slate-400 flex-wrap">
                      <span>Source: <strong className="text-slate-300">{item.verificationSource}</strong></span>
                      <span>Confidence: <strong className="text-emerald-400">{Math.round(item.confidence * 100)}%</strong></span>
                      <span>Key: <code className="text-purple-300">{item.key}</code></span>
                      {item.tags?.length > 0 && (
                        <div className="flex items-center gap-1">
                          {item.tags.map(t => <span key={t} className="px-1.5 py-0.2 bg-white/5 rounded font-mono text-[9px]">#{t}</span>)}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {item.category === 'concept' && (
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-white">{item.name}</span>
                      <span className="text-[10px] text-slate-400 font-mono">[{item.domain}]</span>
                      <span className="text-[10px] text-indigo-300 bg-indigo-500/10 px-1.5 py-0.2 rounded font-mono uppercase">{item.abstractionLevel}</span>
                    </div>
                    <p className="text-xs text-slate-300 leading-relaxed">{item.definition}</p>
                    {item.mentalModelDiagram && (
                      <div className="p-2 bg-[#0E0E12] border border-white/5 rounded font-mono text-[10px] text-purple-300">
                        Diagram: {item.mentalModelDiagram}
                      </div>
                    )}
                  </div>
                )}

                {item.category === 'experience' && (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-white">{item.title}</span>
                      <span className={`px-1.5 py-0.2 rounded text-[10px] uppercase font-mono ${
                        item.outcome === 'breakthrough' ? 'bg-amber-500/20 text-amber-300' :
                        item.outcome === 'success' ? 'bg-emerald-500/20 text-emerald-300' :
                        'bg-red-500/20 text-red-300'
                      }`}>
                        {item.outcome}
                      </span>
                    </div>
                    <p className="text-xs text-slate-300">{item.context}</p>
                    <div className="space-y-1 pl-2 border-l border-white/10">
                      <span className="text-[10px] text-slate-500 uppercase font-semibold block">LESSONS LEARNED:</span>
                      {item.lessonsLearned?.map((l, idx) => (
                        <div key={idx} className="text-xs text-slate-400 flex items-start gap-1.5">
                          <span className="text-cyan-400">•</span>
                          <span>{l}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {item.category === 'procedure' && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-white">{item.name}</span>
                      <span className="text-[10px] font-mono text-cyan-300">Success Rate: {item.successRate}%</span>
                    </div>
                    <p className="text-xs text-slate-400">Goal: {item.goal}</p>
                    <div className="space-y-1 pt-1">
                      {item.steps?.map(st => (
                        <div key={st.stepNumber} className="text-[11px] text-slate-300 bg-white/5 p-1.5 rounded flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <span className="w-4 h-4 rounded-full bg-cyan-500/20 text-cyan-300 flex items-center justify-center text-[10px] font-mono font-bold">
                              {st.stepNumber}
                            </span>
                            <span>{st.instruction}</span>
                          </div>
                          {st.toolUsed && <code className="text-[10px] text-purple-300">{st.toolUsed}</code>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {item.category === 'user' && (
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold text-white">Direct Mandate</span>
                      <code className="text-[10px] text-emerald-300">{item.key}</code>
                    </div>
                    <p className="text-xs text-slate-200 font-medium italic">"{item.traitOrPreference}"</p>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* MODAL: ADD KNOWLEDGE ITEM */}
      {showAddModal && (
        <div className="fixed inset-0 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fadeIn">
          <div className="bg-[#14141A] border border-purple-500/40 rounded-2xl max-w-lg w-full p-5 shadow-2xl space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <Database className="w-4 h-4 text-purple-400" />
                <h3 className="text-sm font-semibold text-white">Add to Persistent Knowledge Base</h3>
              </div>
              <button onClick={() => setShowAddModal(false)} className="text-slate-400 hover:text-white">✕</button>
            </div>

            <form onSubmit={handleSaveNewItem} className="space-y-3">
              <div>
                <label className="text-[10px] text-slate-400 font-semibold block mb-1">CATEGORY</label>
                <select
                  value={addCategory}
                  onChange={(e: any) => setAddCategory(e.target.value)}
                  className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                >
                  <option value="fact">Fact (Semantic Memory)</option>
                  <option value="concept">Concept (Conceptual Model)</option>
                  <option value="experience">Experience (Episodic Episode)</option>
                  <option value="procedure">Procedure (Skill Runbook)</option>
                  <option value="user">User Mandate (Sovereign Directive)</option>
                </select>
              </div>

              {addCategory === 'fact' && (
                <>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">FACT STATEMENT</label>
                    <textarea
                      rows={2}
                      required
                      value={factStatement}
                      onChange={(e) => setFactStatement(e.target.value)}
                      placeholder="e.g. Distributed transactions require dual-phase consensus verification."
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] text-slate-400 font-semibold block mb-1">VERIFICATION SOURCE</label>
                      <input
                        type="text"
                        value={factSource}
                        onChange={(e) => setFactSource(e.target.value)}
                        className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 font-semibold block mb-1">AUTHORITY TIER</label>
                      <select
                        value={factAuthority}
                        onChange={(e: any) => setFactAuthority(e.target.value)}
                        className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200 font-mono text-[10px]"
                      >
                        <option value="LEVEL_3_VERIFIED_EMPIRICAL_FACT">L3: Empirical Fact</option>
                        <option value="LEVEL_4_AUTHORITATIVE_USER_MANDATE">L4: User Mandate</option>
                        <option value="LEVEL_0_SPECULATIVE_HYPOTHESIS">L0: Speculative</option>
                      </select>
                    </div>
                  </div>
                </>
              )}

              {addCategory === 'concept' && (
                <>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">CONCEPT NAME</label>
                    <input
                      type="text"
                      required
                      value={conceptName}
                      onChange={(e) => setConceptName(e.target.value)}
                      placeholder="e.g. Memory vs Authority Distinction"
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">DEFINITION</label>
                    <textarea
                      rows={2}
                      required
                      value={conceptDefinition}
                      onChange={(e) => setConceptDefinition(e.target.value)}
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="text-[10px] text-slate-400 font-semibold block mb-1">DOMAIN</label>
                      <input
                        type="text"
                        value={conceptDomain}
                        onChange={(e) => setConceptDomain(e.target.value)}
                        className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 font-semibold block mb-1">ABSTRACTION</label>
                      <select
                        value={conceptAbstraction}
                        onChange={(e: any) => setConceptAbstraction(e.target.value)}
                        className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                      >
                        <option value="foundational">Foundational</option>
                        <option value="intermediate">Intermediate</option>
                        <option value="advanced">Advanced</option>
                      </select>
                    </div>
                  </div>
                </>
              )}

              {addCategory === 'experience' && (
                <>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">EPISODE TITLE</label>
                    <input
                      type="text"
                      required
                      value={expTitle}
                      onChange={(e) => setExpTitle(e.target.value)}
                      placeholder="e.g. Cache stampede mitigation during load surge"
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">CONTEXT & INCIDENT</label>
                    <textarea
                      rows={2}
                      required
                      value={expContext}
                      onChange={(e) => setExpContext(e.target.value)}
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">ACTIONS TAKEN (1 per line)</label>
                    <textarea
                      rows={2}
                      value={expActions}
                      onChange={(e) => setExpActions(e.target.value)}
                      placeholder="Implemented probabilistic early expiration\nRan load simulation"
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200 font-mono"
                    />
                  </div>
                </>
              )}

              {addCategory === 'procedure' && (
                <>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">SKILL / PROCEDURE NAME</label>
                    <input
                      type="text"
                      required
                      value={procName}
                      onChange={(e) => setProcName(e.target.value)}
                      placeholder="e.g. Multi-tier Database Migration Runbook"
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">GOAL</label>
                    <input
                      type="text"
                      required
                      value={procGoal}
                      onChange={(e) => setProcGoal(e.target.value)}
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">STEPS (1 per line)</label>
                    <textarea
                      rows={3}
                      required
                      value={procSteps}
                      onChange={(e) => setProcSteps(e.target.value)}
                      placeholder="Create dry-run snapshot\nExecute migration script\nRun integrity verification test"
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200 font-mono"
                    />
                  </div>
                </>
              )}

              {addCategory === 'user' && (
                <>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">KEY IDENTIFIER</label>
                    <input
                      type="text"
                      value={userKey}
                      onChange={(e) => setUserKey(e.target.value)}
                      placeholder="e.g. user_mandate_preferred_format"
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200 font-mono"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-slate-400 font-semibold block mb-1">MANDATE / PREFERENCE</label>
                    <textarea
                      rows={2}
                      required
                      value={userTrait}
                      onChange={(e) => setUserTrait(e.target.value)}
                      placeholder="e.g. Always execute full actions autonomously without asking for permission."
                      className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                    />
                  </div>
                </>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/10">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-medium cursor-pointer shadow-md shadow-purple-600/30"
                >
                  Persist to Storage
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CONTINUOUS TEXT & DATA INGESTION MODAL */}
      {showIngestModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 animate-fadeIn">
          <div className="bg-[#14141A] border border-indigo-500/30 rounded-2xl p-5 max-w-2xl w-full max-h-[90vh] overflow-y-auto space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-indigo-500/20 border border-indigo-500/40 flex items-center justify-center text-indigo-300">
                  <FileText className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-white">Continuous Text & Data Ingestion</h3>
                  <p className="text-[11px] text-slate-400">Process documents, runbooks, or datasets to expand AI understanding and accuracy</p>
                </div>
              </div>
              <button
                onClick={() => setShowIngestModal(false)}
                className="text-slate-400 hover:text-white text-sm px-2 py-1 rounded-lg hover:bg-white/5 cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Presets */}
            <div className="space-y-1.5">
              <span className="text-[10px] text-slate-400 font-semibold uppercase tracking-wider block">QUICK TEST PRESETS</span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => loadIngestPreset('k8s')}
                  className="px-2.5 py-1 text-xs rounded-lg bg-white/5 hover:bg-indigo-600/20 text-slate-300 hover:text-indigo-200 border border-white/10 hover:border-indigo-500/40 cursor-pointer transition-all"
                >
                  Kubernetes Disaster Recovery Runbook
                </button>
                <button
                  type="button"
                  onClick={() => loadIngestPreset('swarm')}
                  className="px-2.5 py-1 text-xs rounded-lg bg-white/5 hover:bg-indigo-600/20 text-slate-300 hover:text-indigo-200 border border-white/10 hover:border-indigo-500/40 cursor-pointer transition-all"
                >
                  Multi-Agent Delegation Spec
                </button>
                <button
                  type="button"
                  onClick={() => loadIngestPreset('security')}
                  className="px-2.5 py-1 text-xs rounded-lg bg-white/5 hover:bg-indigo-600/20 text-slate-300 hover:text-indigo-200 border border-white/10 hover:border-indigo-500/40 cursor-pointer transition-all"
                >
                  Zero-Trust Governance & Triad
                </button>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-200 border border-emerald-500/40 cursor-pointer transition-all">
                  <Upload className="w-3.5 h-3.5" />
                  <span>Upload PDF / DOCX / File</span>
                  <input
                    type="file"
                    accept=".pdf,.docx,.txt,.md,.csv,.json,.ts,.tsx,.js,.jsx,.py,.html,.css,.yml,.yaml,.sql,.log"
                    onChange={handleUploadAndIngestFile}
                    disabled={isIngesting}
                    className="hidden"
                  />
                </label>
              </div>
            </div>

            <form onSubmit={handleIngestText} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-[10px] text-slate-400 font-semibold block mb-1">DOCUMENT TITLE</label>
                  <input
                    type="text"
                    required
                    value={ingestTitle}
                    onChange={(e) => setIngestTitle(e.target.value)}
                    className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                  />
                </div>
                <div>
                  <label className="text-[10px] text-slate-400 font-semibold block mb-1">DOMAIN / TOPIC</label>
                  <input
                    type="text"
                    required
                    value={ingestDomain}
                    onChange={(e) => setIngestDomain(e.target.value)}
                    className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                  />
                </div>
              </div>

              <div>
                <label className="text-[10px] text-slate-400 font-semibold block mb-1">SOURCE ORIGIN</label>
                <input
                  type="text"
                  value={ingestOrigin}
                  onChange={(e) => setIngestOrigin(e.target.value)}
                  className="w-full bg-[#111115] border border-white/10 rounded-lg p-2 text-xs text-slate-200"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[10px] text-slate-400 font-semibold block">RAW TEXT / RUNBOOK / SPECIFICATION</label>
                  <span className="text-[10px] text-slate-400 font-mono">{ingestText.length} chars</span>
                </div>
                <textarea
                  rows={9}
                  required
                  value={ingestText}
                  onChange={(e) => setIngestText(e.target.value)}
                  placeholder="Paste documentation, architecture whitepaper, system logs, numbered procedure steps, or incident notes..."
                  className="w-full bg-[#111115] border border-white/10 rounded-lg p-3 text-xs text-slate-200 font-mono leading-relaxed"
                />
              </div>

              {/* Extraction result report */}
              {ingestResult && (
                <div className="p-3 bg-emerald-950/20 border border-emerald-500/30 rounded-xl space-y-2 animate-fadeIn">
                  <div className="flex items-center gap-2 text-emerald-400 text-xs font-semibold">
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Knowledge Extraction Successful</span>
                  </div>
                  <p className="text-xs text-slate-300">{ingestResult.summary}</p>
                  <div className="grid grid-cols-4 gap-2 text-center pt-1">
                    <div className="p-1.5 bg-white/5 rounded-lg">
                      <span className="text-[10px] text-slate-400 block font-semibold">FACTS</span>
                      <span className="text-xs font-bold text-purple-300 font-mono">+{ingestResult.factsCreated}</span>
                    </div>
                    <div className="p-1.5 bg-white/5 rounded-lg">
                      <span className="text-[10px] text-slate-400 block font-semibold">CONCEPTS</span>
                      <span className="text-xs font-bold text-indigo-300 font-mono">+{ingestResult.conceptsCreated}</span>
                    </div>
                    <div className="p-1.5 bg-white/5 rounded-lg">
                      <span className="text-[10px] text-slate-400 block font-semibold">PROCEDURES</span>
                      <span className="text-xs font-bold text-amber-300 font-mono">+{ingestResult.proceduresCreated}</span>
                    </div>
                    <div className="p-1.5 bg-white/5 rounded-lg">
                      <span className="text-[10px] text-slate-400 block font-semibold">DIRECTIVES</span>
                      <span className="text-xs font-bold text-emerald-300 font-mono">+{ingestResult.directivesCreated}</span>
                    </div>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/10">
                <button
                  type="button"
                  onClick={() => setShowIngestModal(false)}
                  className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 text-xs font-medium cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="submit"
                  disabled={isIngesting || !ingestText.trim()}
                  className="px-4 py-1.5 rounded-lg bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-500 hover:to-purple-500 text-white text-xs font-medium cursor-pointer shadow-md shadow-indigo-600/30 flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Sparkles className={`w-3.5 h-3.5 ${isIngesting ? 'animate-spin' : ''}`} />
                  <span>{isIngesting ? 'Processing & Distilling...' : 'Process & Ingest into Knowledge Base'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
