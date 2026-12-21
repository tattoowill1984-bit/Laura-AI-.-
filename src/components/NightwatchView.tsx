import React, { useCallback, useEffect, useState } from 'react';
import {
  Shield,
  ShieldAlert,
  ShieldCheck,
  Search,
  RefreshCw,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Archive,
  FileSearch,
  Globe,
  RotateCcw,
  Trash2,
  Download,
  Lock
} from 'lucide-react';

interface ConnectorItem {
  provider: string;
  displayName: string;
  configured: boolean;
  requiresKey: boolean;
  envVarName: string | null;
  host: string;
  allowlisted: boolean;
  statusNote: string;
  capabilities: string[];
}

interface NightwatchCaseItem {
  caseId: string;
  title: string;
  kind: string;
  severity: string;
  status: string;
  classification?: string;
  verdict?: string;
  verdictReason?: string;
  confidence?: string;
  evidenceSources?: string[];
  workingHypotheses?: string[];
  alternativeExplanations?: string[];
  remainingQuestions?: string[];
  provenanceNote?: string;
  createdAt: string;
  updatedAt: string;
  containmentActions: string[];
  quarantineIds: string[];
  signals: Array<{ id: string; summary: string; severity: string; timestamp: string }>;
}

interface QuarantineItem {
  quarantineId: string;
  createdAt: string;
  reason: string;
  targetPath?: string;
  caseId?: string;
  sha256: string;
  verdict?: string;
  status?: string;
  vaultFilename?: string;
  movedFromOriginal?: boolean;
  contentPreviewRedacted: string;
  released: boolean;
}

interface ApprovalItem {
  approvalId: string;
  createdAt: string;
  target: string;
  quarantineId?: string;
  caseId?: string;
  reason: string;
  evidenceSummary: string;
  status: string;
  decisionNote?: string;
  verificationReportId?: string;
}

interface RemediationReportItem {
  verificationId: string;
  verifiedAt: string;
  actionDescription: string;
  verified: boolean;
  blockers: string[];
  summary: string;
}

interface AnomalyItem {
  code: string;
  severity: string;
  verdict: string;
  summary: string;
  relatedCaseIds: string[];
}

interface OverviewPayload {
  status: {
    lockdownActive: boolean;
    lockdownReason: string | null;
    frozenCapabilities: string[];
    egressMode: string;
    allowlistHostCount: number;
    baselineCount: number;
    canaryCount: number;
    openCasesCount: number;
    totalCasesCount: number;
    chainIntegrity: { valid: boolean; entryCount: number; headHash: string };
  };
  selfProtection?: {
    posture: 'quiet_guard' | 'bounded_containment' | 'lockdown';
    nonAggressiveMode: boolean;
    protections: Array<{ name: string; active: boolean; note: string }>;
    summary: string;
  };
  connectors: ConnectorItem[];
  anomalies: AnomalyItem[];
  cases: NightwatchCaseItem[];
  quarantine: QuarantineItem[];
  approvals: ApprovalItem[];
  remediationReports: RemediationReportItem[];
}

function classificationBadge(clsName?: string) {
  switch (clsName) {
    case 'confirmed_threat':
      return { label: 'Confirmed Threat', cls: 'bg-rose-500/20 text-rose-200 border-rose-500/40' };
    case 'high_risk':
      return { label: 'High Risk', cls: 'bg-orange-500/20 text-orange-200 border-orange-500/40' };
    case 'suspicious':
      return { label: 'Suspicious', cls: 'bg-amber-500/20 text-amber-200 border-amber-500/40' };
    case 'anomaly':
      return { label: 'Anomaly', cls: 'bg-sky-500/20 text-sky-200 border-sky-500/40' };
    case 'contained':
      return { label: 'Contained', cls: 'bg-violet-500/20 text-violet-200 border-violet-500/40' };
    case 'resolved':
      return { label: 'Resolved', cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35' };
    case 'informational':
      return { label: 'Informational', cls: 'bg-slate-500/20 text-slate-200 border-slate-500/35' };
    default:
      return null;
  }
}

function verdictBadge(verdict?: string) {
  switch (verdict) {
    case 'confirmed_threat':
      return { label: 'Confirmed Threat', cls: 'bg-rose-500/20 text-rose-200 border-rose-500/40' };
    case 'suspicious_indicator':
      return { label: 'Suspicious Indicator', cls: 'bg-amber-500/20 text-amber-200 border-amber-500/40' };
    case 'false_positive':
      return { label: 'Cleared / False Positive', cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/30' };
    case 'inconclusive':
      return { label: 'Inconclusive', cls: 'bg-slate-500/20 text-slate-200 border-slate-500/35' };
    case 'clean':
      return { label: 'No Indicators Found', cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/30' };
    default:
      return { label: 'Under Review', cls: 'bg-slate-500/20 text-slate-300 border-slate-500/30' };
  }
}

export const NightwatchView: React.FC = () => {
  const [data, setData] = useState<OverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'overview' | 'cases' | 'vault' | 'connectors'>('overview');

  // Quick investigation form
  const [targetType, setTargetType] = useState<'url' | 'text' | 'file' | 'script' | 'apk'>('url');
  const [targetInput, setTargetInput] = useState('');
  const [targetLabel, setTargetLabel] = useState('');
  const [investigating, setInvestigating] = useState(false);
  const [lastResult, setLastResult] = useState<any>(null);
  const [selectedCase, setSelectedCase] = useState<NightwatchCaseItem | null>(null);
  const [verdictFilter, setVerdictFilter] = useState<string>('all');

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/nightwatch/overview');
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || json.message || `HTTP ${res.status}`);
      }
      setData(json as OverviewPayload);
    } catch (err: any) {
      setError(err?.message || 'Could not load Nightwatch status.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const runScan = async () => {
    setActionMsg(null);
    try {
      const res = await fetch('/api/nightwatch/scan', { method: 'POST' });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Scan failed');
      setActionMsg(
        json.scanReport?.healthy
          ? 'Environment scan finished: baselines and sentinels are intact.'
          : `Scan flagged ${json.scanReport?.findings?.length || 0} issue(s).`
      );
      await loadOverview();
    } catch (err: any) {
      setError(err?.message || 'Scan failed');
    }
  };

  const runWorkspaceAudit = async () => {
    setActionMsg('Running defensive workspace audit...');
    setError(null);
    try {
      const res = await fetch('/api/nightwatch/audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeOsv: true })
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Audit failed');
      setLastResult({
        kind: 'audit',
        ...json
      });
      setActionMsg(
        `Scanned ${json.filesScanned} file(s) and ${json.dependenciesChecked} dependencies: ${json.findings?.length || 0} indicator(s) noted.`
      );
      await loadOverview();
    } catch (err: any) {
      setError(err?.message || 'Audit failed');
    }
  };

  const runInvestigate = async (e: React.FormEvent) => {
    e.preventDefault();
    const val = targetInput.trim();
    if (!val) return;
    setInvestigating(true);
    setError(null);
    setActionMsg(null);
    try {
      const payload: Record<string, any> = {
        targetType,
        targetLabel: targetLabel.trim() || undefined,
        autoQuarantine: true,
        queryThreatIntel: true
      };
      if (targetType === 'url') payload.url = val;
      else if (targetType === 'file' || targetType === 'apk') payload.filePath = val;
      else payload.contentText = val;

      const res = await fetch('/api/nightwatch/investigate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Investigation failed');
      setLastResult({ kind: 'investigate', ...json });
      setActionMsg(`Investigation complete: ${verdictBadge(json.verdict).label}.`);
      await loadOverview();
    } catch (err: any) {
      setError(err?.message || 'Investigation failed');
    } finally {
      setInvestigating(false);
    }
  };

  const handleRestore = async (quarantineId: string) => {
    setError(null);
    setActionMsg(null);
    try {
      const res = await fetch(`/api/nightwatch/quarantine/${encodeURIComponent(quarantineId)}/restore`, {
        method: 'POST'
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Restore failed');
      setActionMsg(`Restored ${json.restoredPath} after checksum verification.`);
      await loadOverview();
    } catch (err: any) {
      setError(err?.message || 'Restore failed');
    }
  };

  const handleRequestDelete = async (quarantineId: string) => {
    setError(null);
    setActionMsg(null);
    try {
      const res = await fetch(`/api/nightwatch/quarantine/${encodeURIComponent(quarantineId)}/request-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Queued from Nightwatch view for owner approval' })
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Request failed');
      setActionMsg(`Permanent deletion queued for approval (${json.approval?.approvalId}). Nothing deleted yet.`);
      await loadOverview();
    } catch (err: any) {
      setError(err?.message || 'Failed to queue deletion approval');
    }
  };

  const handleApprovalDecision = async (approvalId: string, decision: 'approve' | 'reject') => {
    setError(null);
    setActionMsg(null);
    try {
      const res = await fetch(`/api/nightwatch/approvals/${encodeURIComponent(approvalId)}/decide`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision })
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Decision failed');
      if (decision === 'reject') {
        setActionMsg('Deletion rejected. Item remains safely quarantined.');
      } else {
        setActionMsg(
          json.verificationReport?.verified
            ? 'Approved, deleted, and post-remediation check passed.'
            : `Approved, but verification reported blockers: ${json.verificationReport?.blockers?.join('; ') || 'unknown'}`
        );
      }
      await loadOverview();
    } catch (err: any) {
      setError(err?.message || 'Approval update failed');
    }
  };

  const handleMarkFalsePositive = async (caseId: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/nightwatch/cases/${encodeURIComponent(caseId)}/false-positive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Reviewed and cleared by owner' })
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Update failed');
      setActionMsg(`Case ${caseId} cleared as false positive (evidence retained).`);
      setSelectedCase(null);
      await loadOverview();
    } catch (err: any) {
      setError(err?.message || 'Could not update case');
    }
  };

  const handleExportEvidence = async (caseId?: string) => {
    setError(null);
    try {
      const res = await fetch('/api/nightwatch/evidence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(caseId ? { caseId } : {})
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || 'Export failed');
      setActionMsg(`Exported evidence package ${json.packageId} (sha256: ${String(json.packageSha256).slice(0, 12)}...).`);
    } catch (err: any) {
      setError(err?.message || 'Evidence export failed');
    }
  };

  const pendingApprovals = (data?.approvals || []).filter((a) => a.status === 'pending');
  const filteredCases = (data?.cases || []).filter((c) =>
    verdictFilter === 'all' ? true : (c.verdict || 'unknown') === verdictFilter
  );
  const configuredCount = (data?.connectors || []).filter((c) => c.configured).length;

  return (
    <div className="space-y-4 text-slate-200 rounded-2xl bg-gradient-to-b from-[#0B1020] via-[#101524] to-[#121622] border border-indigo-400/15 p-4">
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          {data?.status.lockdownActive ? (
            <ShieldAlert className="w-5 h-5 text-rose-400" />
          ) : (
            <Shield className="w-5 h-5 text-sky-400" />
          )}
          <div>
            <h2 className="text-sm font-semibold text-white">Nightwatch Room</h2>
            <p className="text-[11px] text-slate-400">
              Quiet, non-aggressive self-protection — observation is not proof, containment is reversible, and deletion waits for your approval.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={runScan}
            className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 flex items-center gap-1.5 cursor-pointer"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
            Integrity Scan
          </button>
          <button
            type="button"
            onClick={runWorkspaceAudit}
            className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 flex items-center gap-1.5 cursor-pointer"
          >
            <FileSearch className="w-3.5 h-3.5 text-indigo-300" />
            Code &amp; Dep Audit
          </button>
          <button
            type="button"
            onClick={() => handleExportEvidence()}
            className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-200 border border-white/10 flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-slate-300" />
            Export Evidence
          </button>
          <button
            type="button"
            onClick={() => loadOverview()}
            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 border border-white/10 cursor-pointer"
            title="Refresh"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Sub-navigation */}
      <div className="flex flex-wrap gap-1.5 border-b border-white/10 pb-2">
        {[
          { id: 'overview', label: 'Investigate & Posture' },
          { id: 'cases', label: `Cases (${data?.cases.length ?? 0})` },
          { id: 'vault', label: `Vault & Approvals (${pendingApprovals.length} pending)` },
          { id: 'connectors', label: `Threat Intel (${configuredCount}/${data?.connectors.length ?? 5} ready)` }
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id as any)}
            className={`px-3 py-1 rounded-lg text-xs cursor-pointer transition-colors ${
              activeTab === tab.id
                ? 'bg-indigo-600/80 text-white'
                : 'bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 flex-none" />
          <span>{error}</span>
        </div>
      )}
      {actionMsg && (
        <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 flex-none" />
          <span>{actionMsg}</span>
        </div>
      )}

      {/* Overview & Investigate Tab */}
      {activeTab === 'overview' && (
        <div className="space-y-4">
          {data && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="rounded-xl bg-white/5 border border-white/10 p-3">
                <div className="text-[11px] text-slate-400">Defense Posture</div>
                <div className="mt-1 font-semibold text-white flex items-center gap-1.5">
                  {data.status.lockdownActive ? (
                    <span className="text-rose-300 flex items-center gap-1"><Lock className="w-3.5 h-3.5" /> Lockdown</span>
                  ) : (
                    <span className="text-emerald-300">Active Guard</span>
                  )}
                </div>
              </div>
              <div className="rounded-xl bg-white/5 border border-white/10 p-3">
                <div className="text-[11px] text-slate-400">Evidence Chain</div>
                <div className="mt-1 font-semibold text-white">
                  {data.status.chainIntegrity.valid ? (
                    <span className="text-emerald-300">Verified ({data.status.chainIntegrity.entryCount})</span>
                  ) : (
                    <span className="text-rose-300">Integrity Issue</span>
                  )}
                </div>
              </div>
              <div className="rounded-xl bg-white/5 border border-white/10 p-3">
                <div className="text-[11px] text-slate-400">Open Cases</div>
                <div className="mt-1 font-semibold text-white">{data.status.openCasesCount}</div>
              </div>
              <div className="rounded-xl bg-white/5 border border-white/10 p-3">
                <div className="text-[11px] text-slate-400">Pending Approvals</div>
                <div className={`mt-1 font-semibold ${pendingApprovals.length > 0 ? 'text-amber-300' : 'text-white'}`}>
                  {pendingApprovals.length}
                </div>
              </div>
            </div>
          )}

          {data?.selfProtection && (
            <div className="rounded-xl border border-sky-400/20 bg-sky-950/20 p-3.5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-sky-100 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-sky-400" /> Quiet Self-Protection
                </span>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-violet-500/20 border border-violet-400/35 text-violet-200">
                  {data.selfProtection.summary}
                </span>
              </div>
              <div className="grid sm:grid-cols-2 gap-1.5">
                {data.selfProtection.protections.map((p) => (
                  <div key={p.name} className="rounded-lg bg-black/25 border border-white/8 px-2.5 py-1.5 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-100">{p.name}</span>
                      <span className={p.active ? 'text-emerald-300 text-[10px]' : 'text-amber-300 text-[10px]'}>
                        {p.active ? 'Active' : 'Check'}
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-400 mt-0.5">{p.note}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {data && data.anomalies.length > 0 && (
            <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 space-y-1.5">
              <div className="font-semibold text-amber-200 flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" /> Correlated Behavioral Anomalies
              </div>
              {data.anomalies.map((a) => (
                <div key={a.code} className="text-[11px] text-amber-100/90">
                  • {a.summary}
                </div>
              ))}
            </div>
          )}

          {/* Quick Investigate Form */}
          <form onSubmit={runInvestigate} className="rounded-xl bg-white/5 border border-white/10 p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-white flex items-center gap-1.5">
                <Search className="w-3.5 h-3.5 text-indigo-400" /> Run Safe Investigation
              </span>
              <span className="text-[10px] text-slate-400">Zero host execution • AST-only for JS</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {([
                { id: 'url', label: 'URL / Phishing' },
                { id: 'text', label: 'Prompt-Injection / Text' },
                { id: 'script', label: 'JS Snippet (AST)' },
                { id: 'file', label: 'Workspace File' },
                { id: 'apk', label: 'Android APK Path' }
              ] as const).map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => setTargetType(mode.id)}
                  className={`px-2.5 py-1 rounded-md text-[11px] cursor-pointer border ${
                    targetType === mode.id
                      ? 'bg-indigo-600/70 border-indigo-400/50 text-white'
                      : 'bg-black/25 border-white/10 text-slate-300 hover:text-white'
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>
            {targetType === 'text' || targetType === 'script' ? (
              <textarea
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                rows={4}
                placeholder={
                  targetType === 'script'
                    ? 'Paste suspicious JavaScript snippet to inspect its AST safely (never executed)...'
                    : 'Paste email text, document excerpt, or prompt to scan for malicious prompt injections...'
                }
                className="w-full rounded-lg bg-black/40 border border-white/10 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-400/60"
              />
            ) : (
              <input
                type="text"
                value={targetInput}
                onChange={(e) => setTargetInput(e.target.value)}
                placeholder={
                  targetType === 'url'
                    ? 'https://example.com/suspicious-link'
                    : targetType === 'apk'
                    ? 'uploads/sample.apk'
                    : 'relative/path/to/file'
                }
                className="w-full rounded-lg bg-black/40 border border-white/10 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-400/60"
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={targetLabel}
                onChange={(e) => setTargetLabel(e.target.value)}
                placeholder="Optional label (e.g. suspicious email)"
                className="flex-1 min-w-[180px] rounded-lg bg-black/30 border border-white/10 px-3 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={investigating || !targetInput.trim()}
                className="px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-medium cursor-pointer"
              >
                {investigating ? 'Investigating...' : 'Investigate'}
              </button>
            </div>
          </form>

          {/* Latest Investigation / Audit Output */}
          {lastResult && (
            <div className="rounded-xl bg-black/30 border border-white/10 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-white">
                  {lastResult.kind === 'audit' ? 'Defensive Audit Result' : 'Latest Investigation Report'}
                </span>
                {lastResult.verdict && (
                  <span className={`px-2 py-0.5 rounded-full text-[10px] border ${verdictBadge(lastResult.verdict).cls}`}>
                    {verdictBadge(lastResult.verdict).label}
                  </span>
                )}
              </div>
              {lastResult.verdictReason && (
                <p className="text-[11px] text-slate-300">{lastResult.verdictReason}</p>
              )}
              {Array.isArray(lastResult.findings) && lastResult.findings.length > 0 && (
                <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
                  {lastResult.findings.map((f: any, idx: number) => (
                    <div key={f.findingId || idx} className="rounded-lg bg-white/5 border border-white/10 p-2 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-white">{f.title}</span>
                        <span className="text-[10px] text-slate-400">{f.evidenceSource}</span>
                      </div>
                      <div className="text-slate-300 mt-0.5">{f.summary}</div>
                    </div>
                  ))}
                </div>
              )}
              {Array.isArray(lastResult.limitations) && lastResult.limitations.length > 0 && (
                <div className="pt-1 border-t border-white/10 text-[10px] text-slate-400 space-y-0.5">
                  {lastResult.limitations.slice(0, 4).map((l: string, i: number) => (
                    <div key={i}>• {l}</div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Cases Tab */}
      {activeTab === 'cases' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {['all', 'confirmed_threat', 'suspicious_indicator', 'inconclusive', 'false_positive'].map((vf) => (
              <button
                key={vf}
                type="button"
                onClick={() => setVerdictFilter(vf)}
                className={`px-2.5 py-1 rounded-md text-[11px] cursor-pointer border ${
                  verdictFilter === vf
                    ? 'bg-indigo-600/70 border-indigo-400/50 text-white'
                    : 'bg-white/5 border-white/10 text-slate-300 hover:text-white'
                }`}
              >
                {vf === 'all' ? 'All Cases' : verdictBadge(vf).label}
              </button>
            ))}
          </div>
          {filteredCases.length === 0 ? (
            <div className="rounded-xl bg-white/5 border border-white/10 p-6 text-center text-slate-400">
              No matching Nightwatch cases recorded.
            </div>
          ) : (
            <div className="space-y-2">
              {filteredCases.map((c) => {
                const badge = verdictBadge(c.verdict);
                return (
                  <div
                    key={c.caseId}
                    className="rounded-xl bg-white/5 border border-white/10 p-3 space-y-1.5 hover:border-white/20 transition-colors"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setSelectedCase(selectedCase?.caseId === c.caseId ? null : c)}
                        className="text-left font-medium text-white hover:text-indigo-200 cursor-pointer"
                      >
                        {c.title}
                      </button>
                      <div className="flex items-center gap-1.5">
                        {classificationBadge(c.classification) && (
                          <span className={`px-2 py-0.5 rounded-full text-[10px] border ${classificationBadge(c.classification)!.cls}`}>
                            {classificationBadge(c.classification)!.label}
                          </span>
                        )}
                        <span className={`px-2 py-0.5 rounded-full text-[10px] border ${badge.cls}`}>{badge.label}</span>
                        <span className="text-[10px] text-slate-400">{c.status}</span>
                      </div>
                    </div>
                    <div className="text-[10px] text-slate-400">
                      {c.caseId} • {new Date(c.updatedAt).toLocaleString()}
                      {c.evidenceSources?.length ? ` • ${c.evidenceSources.join(', ')}` : ''}
                    </div>
                    {selectedCase?.caseId === c.caseId && (
                      <div className="mt-2 pt-2 border-t border-white/10 space-y-2 text-[11px]">
                        {c.verdictReason && <div className="text-slate-200">{c.verdictReason}</div>}
                        {c.provenanceNote && <div className="text-[10px] text-sky-300/80">{c.provenanceNote}</div>}
                        {c.workingHypotheses && c.workingHypotheses.length > 0 && (
                          <div className="text-slate-300">
                            <span className="text-slate-400">Working hypothesis:</span> {c.workingHypotheses.join(' ')}
                          </div>
                        )}
                        {c.alternativeExplanations && c.alternativeExplanations.length > 0 && (
                          <div className="text-slate-300">
                            <span className="text-slate-400">Possible innocent explanation:</span> {c.alternativeExplanations.join(' ')}
                          </div>
                        )}
                        {c.remainingQuestions && c.remainingQuestions.length > 0 && (
                          <div className="text-slate-300">
                            <span className="text-slate-400">Open question:</span> {c.remainingQuestions.join(' ')}
                          </div>
                        )}
                        {c.containmentActions.length > 0 && (
                          <div className="text-slate-300">
                            <div className="text-slate-400 mb-0.5">Containment Actions:</div>
                            {c.containmentActions.map((a, i) => (
                              <div key={i}>• {a}</div>
                            ))}
                          </div>
                        )}
                        <div className="flex flex-wrap gap-2 pt-1">
                          {c.verdict !== 'false_positive' && (
                            <button
                              type="button"
                              onClick={() => handleMarkFalsePositive(c.caseId)}
                              className="px-2.5 py-1 rounded-md bg-emerald-600/25 border border-emerald-500/40 text-emerald-200 hover:bg-emerald-600/35 cursor-pointer"
                            >
                              Mark False Positive
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleExportEvidence(c.caseId)}
                            className="px-2.5 py-1 rounded-md bg-white/10 border border-white/15 text-slate-200 hover:bg-white/15 cursor-pointer"
                          >
                            Export Case Evidence
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Vault & Pending Approvals Tab */}
      {activeTab === 'vault' && (
        <div className="space-y-4">
          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-white">Pending Permanent Deletion Approvals</h3>
            {pendingApprovals.length === 0 ? (
              <div className="rounded-xl bg-white/5 border border-white/10 p-3 text-slate-400">
                No destructive actions awaiting approval.
              </div>
            ) : (
              pendingApprovals.map((ap) => (
                <div key={ap.approvalId} className="rounded-xl bg-amber-500/10 border border-amber-500/35 p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-amber-100">{ap.target}</span>
                    <span className="text-[10px] text-amber-300">{ap.approvalId}</span>
                  </div>
                  <div className="text-[11px] text-amber-100/90">{ap.reason}</div>
                  <div className="text-[10px] text-amber-200/80 font-mono">{ap.evidenceSummary}</div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleApprovalDecision(ap.approvalId, 'approve')}
                      className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-medium flex items-center gap-1 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" /> Approve &amp; Verify Delete
                    </button>
                    <button
                      type="button"
                      onClick={() => handleApprovalDecision(ap.approvalId, 'reject')}
                      className="px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-slate-100 flex items-center gap-1 cursor-pointer"
                    >
                      <XCircle className="w-3 h-3" /> Reject (Keep Quarantined)
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-white flex items-center gap-1.5">
              <Archive className="w-3.5 h-3.5 text-indigo-300" /> Quarantine Vault
            </h3>
            {(data?.quarantine || []).length === 0 ? (
              <div className="rounded-xl bg-white/5 border border-white/10 p-3 text-slate-400">
                Quarantine vault is currently empty.
              </div>
            ) : (
              (data?.quarantine || []).map((q) => (
                <div key={q.quarantineId} className="rounded-xl bg-white/5 border border-white/10 p-3 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-white">{q.targetPath || q.quarantineId}</span>
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-white/10 text-slate-200">
                      {q.status || (q.released ? 'released' : 'quarantined')}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-300">{q.reason}</div>
                  <div className="text-[10px] text-slate-400 font-mono">sha256: {q.sha256.slice(0, 24)}...</div>
                  {q.vaultFilename && q.status !== 'deleted_verified' && q.status !== 'pending_delete' && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => handleRestore(q.quarantineId)}
                        className="px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/20 text-slate-100 flex items-center gap-1 cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" /> Restore
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRequestDelete(q.quarantineId)}
                        className="px-2.5 py-1 rounded-md bg-rose-500/20 border border-rose-500/40 text-rose-200 hover:bg-rose-500/30 flex items-center gap-1 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" /> Request Delete Approval
                      </button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          {(data?.remediationReports || []).length > 0 && (
            <div className="space-y-1.5">
              <h3 className="text-xs font-semibold text-white">Post-Remediation Verification Log</h3>
              {data!.remediationReports.slice(0, 10).map((rep) => (
                <div
                  key={rep.verificationId}
                  className={`rounded-lg border p-2.5 text-[11px] ${
                    rep.verified
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-100'
                      : 'bg-rose-500/10 border-rose-500/35 text-rose-100'
                  }`}
                >
                  <div className="font-medium">{rep.summary}</div>
                  <div className="text-[10px] opacity-75 mt-0.5">{new Date(rep.verifiedAt).toLocaleString()}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Threat-Intel Connectors Tab */}
      {activeTab === 'connectors' && (
        <div className="space-y-2.5">
          <p className="text-[11px] text-slate-400">
            External API keys are kept exclusively on the server (set in Secrets / environment variables) and never sent to your browser. Unconfigured connectors are skipped honestly rather than faking results.
          </p>
          {(data?.connectors || []).map((c) => (
            <div key={c.provider} className="rounded-xl bg-white/5 border border-white/10 p-3 flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5">
                <div className="font-semibold text-white flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-indigo-300" />
                  {c.displayName}
                </div>
                <div className="text-[11px] text-slate-300">{c.statusNote}</div>
                <div className="text-[10px] text-slate-400">{c.capabilities.join(' • ')}</div>
              </div>
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] border ${
                  c.configured && c.allowlisted
                    ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/30'
                    : 'bg-amber-500/15 text-amber-200 border-amber-500/30'
                }`}
              >
                {c.configured && c.allowlisted ? 'Connected' : c.configured ? 'Egress Blocked' : 'Key Needed'}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
