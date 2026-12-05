import React, { useState, useEffect, useMemo } from 'react';
import {
  Brain,
  Search,
  Filter,
  CheckCircle2,
  AlertCircle,
  FileText,
  User,
  Shield,
  Layers,
  Clock,
  Trash2,
  Edit3,
  Download,
  Plus,
  RefreshCw,
  X,
  History,
  Check,
  Tag,
  Bookmark
} from 'lucide-react';
import { UnifiedMemoryItem, MemoryType, MemorySearchResult } from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

export const UnifiedMemoryVaultView: React.FC<{
  isOpen: boolean;
  onClose: () => void;
}> = ({ isOpen, onClose }) => {
  const [items, setItems] = useState<UnifiedMemoryItem[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedType, setSelectedType] = useState<string>('all');
  const [isLoading, setIsLoading] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const [editingItem, setEditingItem] = useState<UnifiedMemoryItem | null>(null);
  const [correctionReason, setCorrectionReason] = useState('');
  const [correctionContent, setCorrectionContent] = useState('');
  const [verifyingItem, setVerifyingItem] = useState<UnifiedMemoryItem | null>(null);
  const [verifyEvidence, setVerifyEvidence] = useState('Confirmed in workspace codebase');
  const [pendingArchiveId, setPendingArchiveId] = useState<string | null>(null);
  const [pendingPruneConfirm, setPendingPruneConfirm] = useState(false);
  const [notification, setNotification] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  // New Memory Form State
  const [newType, setNewType] = useState<MemoryType>('USER_STATEMENT');
  const [newKey, setNewKey] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newTags, setNewTags] = useState('');
  const [newPinned, setNewPinned] = useState(true);

  const fetchMemories = async () => {
    setIsLoading(true);
    try {
      const params = new URLSearchParams();
      if (searchQuery.trim()) params.append('q', searchQuery.trim());
      if (selectedType !== 'all') params.append('type', selectedType);

      const res = await fetch(`/api/memory?${params.toString()}`, {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data.results) {
          setItems(data.results.map((r: MemorySearchResult) => r.item));
        }
      }
    } catch (err) {
      console.error('Failed to fetch memories', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      fetchMemories();
    }
  }, [isOpen, searchQuery, selectedType]);

  const showNotification = (message: string, type: 'success' | 'error' = 'success') => {
    setNotification({ message, type });
    setTimeout(() => setNotification(null), 4000);
  };

  const handleCreateMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKey.trim() || !newContent.trim()) return;

    try {
      const res = await fetch('/api/memory', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          type: newType,
          key: newKey.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_'),
          content: newContent.trim(),
          tags: newTags.split(',').map(t => t.trim()).filter(Boolean),
          pinned: newPinned,
          provenance: {
            source: 'Manual entry via Memory Vault UI',
            sourceType: 'user'
          }
        })
      });

      if (res.ok) {
        showNotification('Memory entry stored with verified provenance');
        setIsAdding(false);
        setNewKey('');
        setNewContent('');
        setNewTags('');
        fetchMemories();
      } else {
        const errData = await res.json();
        showNotification(errData.error || 'Failed to save memory', 'error');
      }
    } catch {
      showNotification('Error creating memory item', 'error');
    }
  };

  const handleCorrectMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem || !correctionContent.trim() || !correctionReason.trim()) return;

    try {
      const res = await fetch(`/api/memory/${editingItem.id}`, {
        method: 'PUT',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          content: correctionContent.trim(),
          reason: correctionReason.trim(),
          author: 'User'
        })
      });

      if (res.ok) {
        showNotification('Memory correction recorded with revision history');
        setEditingItem(null);
        setCorrectionReason('');
        setCorrectionContent('');
        fetchMemories();
      } else {
        const errData = await res.json();
        showNotification(errData.error || 'Correction rejected', 'error');
      }
    } catch {
      showNotification('Error submitting correction', 'error');
    }
  };

  const handleDeleteMemory = async (id: string) => {
    setPendingArchiveId(null);
    try {
      const res = await fetch(`/api/memory/${id}`, {
        method: 'DELETE',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        showNotification('Memory archived');
        fetchMemories();
      } else {
        const errData = await res.json().catch(() => ({}));
        showNotification(errData.message || errData.error || 'Authorization required to archive memory', 'error');
      }
    } catch {
      showNotification('Failed to archive memory', 'error');
    }
  };

  const handleVerifyMemorySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verifyingItem || !verifyEvidence.trim()) return;

    try {
      const res = await fetch(`/api/memory/${verifyingItem.id}/verify`, {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ verifier: 'User', evidence: verifyEvidence.trim() })
      });
      if (res.ok) {
        showNotification(`Promoted to VERIFIED_FACT with 100% confidence`);
        setVerifyingItem(null);
        fetchMemories();
      } else {
        const errData = await res.json().catch(() => ({}));
        showNotification(errData.message || errData.error || 'Verification failed', 'error');
      }
    } catch {
      showNotification('Verification failed', 'error');
    }
  };

  const handleExport = async (format: 'json' | 'markdown') => {
    try {
      const res = await fetch(`/api/memory/export?format=${format}`, {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (!res.ok) {
        showNotification('Failed to export memory vault', 'error');
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = format === 'markdown' ? 'larua_memory_vault.md' : 'larua_memory_vault.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showNotification(`Exported vault as ${format.toUpperCase()}`);
    } catch {
      showNotification('Failed to export memory vault', 'error');
    }
  };

  const handlePruneInferences = async () => {
    setPendingPruneConfirm(false);
    try {
      const res = await fetch('/api/memory/prune', {
        method: 'POST',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        showNotification(`Pruned ${data.prunedCount} unpinned inference(s). ${data.remainingCount} core memories intact.`);
        fetchMemories();
      } else {
        const errData = await res.json().catch(() => ({}));
        showNotification(errData.message || errData.error || 'Prune requires owner authorization', 'error');
      }
    } catch {
      showNotification('Prune failed', 'error');
    }
  };

  const typeBadges: Record<MemoryType, { label: string; color: string; bg: string; border: string }> = {
    VERIFIED_FACT: { label: 'Verified Fact', color: 'text-emerald-400', bg: 'bg-emerald-950/40', border: 'border-emerald-700/60' },
    USER_STATEMENT: { label: 'User Statement', color: 'text-sky-400', bg: 'bg-sky-950/40', border: 'border-sky-700/60' },
    PROJECT_DECISION: { label: 'Project Decision', color: 'text-purple-400', bg: 'bg-purple-950/40', border: 'border-purple-700/60' },
    UNFINISHED_TASK: { label: 'Unfinished Task', color: 'text-amber-400', bg: 'bg-amber-950/40', border: 'border-amber-700/60' },
    INFERENCE: { label: 'Model Inference', color: 'text-slate-300', bg: 'bg-slate-800/60', border: 'border-slate-700/60' },
    UNCERTAIN: { label: 'Uncertain Claim', color: 'text-rose-400', bg: 'bg-rose-950/40', border: 'border-rose-700/60' }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 animate-in fade-in duration-200">
      <div className="flex flex-col w-full max-w-5xl h-[90vh] bg-slate-900 border border-slate-700 rounded-xl shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 bg-slate-950/60">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-sky-500/10 border border-sky-500/30 text-sky-400">
              <Brain className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-semibold text-white tracking-wide">Epistemic Memory Vault</h2>
                <span className="text-xs px-2 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-400 font-mono">
                  {items.length} items
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Persistent project continuity, verifiable ground truth, and calibrated epistemic provenance.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={() => handleExport('markdown')}
              title="Export as Markdown briefing"
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              Markdown
            </button>
            <button
              onClick={() => handleExport('json')}
              title="Export as JSON"
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              JSON
            </button>
            <button
              onClick={() => setIsAdding(!isAdding)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-sky-600 hover:bg-sky-500 text-white transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              New Fact
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Notification Toast */}
        {notification && (
          <div className={`px-6 py-2.5 text-xs font-medium flex items-center justify-between border-b ${
            notification.type === 'success'
              ? 'bg-emerald-950/80 text-emerald-300 border-emerald-800/80'
              : 'bg-rose-950/80 text-rose-300 border-rose-800/80'
          }`}>
            <span>{notification.message}</span>
            <button onClick={() => setNotification(null)} className="text-slate-400 hover:text-white">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Search & Filter Bar */}
        <div className="flex flex-wrap items-center gap-3 px-6 py-3 border-b border-slate-800/80 bg-slate-900/80">
          <div className="relative flex-1 min-w-[240px]">
            <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-500" />
            <input
              type="text"
              placeholder="Search memory vault by keyword, key, or context..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-9 pr-4 py-1.5 text-xs bg-slate-950 border border-slate-800 rounded-lg text-slate-200 placeholder-slate-500 focus:outline-none focus:border-sky-500"
            />
          </div>

          <div className="flex items-center gap-2">
            <Filter className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={selectedType}
              onChange={(e) => setSelectedType(e.target.value)}
              className="text-xs bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-300 focus:outline-none focus:border-sky-500"
            >
              <option value="all">All Provenance Types</option>
              <option value="VERIFIED_FACT">Verified Facts</option>
              <option value="USER_STATEMENT">User Statements</option>
              <option value="PROJECT_DECISION">Project Decisions</option>
              <option value="UNFINISHED_TASK">Unfinished Tasks</option>
              <option value="INFERENCE">Model Inferences</option>
              <option value="UNCERTAIN">Uncertain Claims</option>
            </select>
          </div>

          {pendingPruneConfirm ? (
            <div className="flex items-center gap-2 bg-amber-950/50 border border-amber-600/40 rounded-lg px-2.5 py-1">
              <span className="text-[11px] text-amber-200">Prune expired unpinned inferences?</span>
              <button
                type="button"
                onClick={handlePruneInferences}
                className="text-[11px] px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-500 text-white font-medium"
              >
                Confirm
              </button>
              <button
                type="button"
                onClick={() => setPendingPruneConfirm(false)}
                className="text-[11px] px-2 py-0.5 rounded bg-slate-800 text-slate-300 hover:text-white"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setPendingPruneConfirm(true)}
              title="Prune old inferences while protecting facts"
              className="text-xs text-slate-400 hover:text-slate-200 px-2 py-1.5 rounded bg-slate-800/50 hover:bg-slate-800 transition-colors"
            >
              Prune Old Inferences
            </button>
          )}
          <button
            onClick={fetchMemories}
            title="Refresh"
            className="p-1.5 text-slate-400 hover:text-white rounded hover:bg-slate-800 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {/* Modal: New Memory Form */}
        {isAdding && (
          <form onSubmit={handleCreateMemory} className="p-4 mx-6 my-3 rounded-lg bg-slate-950 border border-sky-900/40 space-y-3 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-sky-400 flex items-center gap-1.5">
                <Plus className="w-3.5 h-3.5" />
                Record Epistemic Memory
              </span>
              <button type="button" onClick={() => setIsAdding(false)} className="text-slate-500 hover:text-slate-300">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Epistemic Provenance</label>
                <select
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as MemoryType)}
                  className="w-full text-xs bg-slate-900 border border-slate-700 rounded p-1.5 text-slate-200"
                >
                  <option value="USER_STATEMENT">User Statement / Preference</option>
                  <option value="VERIFIED_FACT">Verified Ground Truth</option>
                  <option value="PROJECT_DECISION">Project Decision</option>
                  <option value="UNFINISHED_TASK">Unfinished Task</option>
                  <option value="INFERENCE">Model Inference</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Key Identifier</label>
                <input
                  type="text"
                  placeholder="e.g. user_framework_preference"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  className="w-full text-xs bg-slate-900 border border-slate-700 rounded p-1.5 text-slate-200"
                  required
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">Tags (comma-separated)</label>
                <input
                  type="text"
                  placeholder="e.g. react, architecture, decisions"
                  value={newTags}
                  onChange={(e) => setNewTags(e.target.value)}
                  className="w-full text-xs bg-slate-900 border border-slate-700 rounded p-1.5 text-slate-200"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Statement / Memory Content</label>
              <textarea
                rows={2}
                placeholder="Enter verified fact or explicit user instruction..."
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                className="w-full text-xs bg-slate-900 border border-slate-700 rounded p-2 text-slate-200"
                required
              />
            </div>

            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newPinned}
                  onChange={(e) => setNewPinned(e.target.checked)}
                  className="rounded border-slate-700 text-sky-500 focus:ring-0"
                />
                <span>Pin permanently (protects from pruning)</span>
              </label>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsAdding(false)}
                  className="px-3 py-1 text-xs rounded bg-slate-800 text-slate-400 hover:text-slate-200"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-3 py-1 text-xs rounded bg-sky-600 hover:bg-sky-500 text-white font-medium"
                >
                  Store Memory
                </button>
              </div>
            </div>
          </form>
        )}

        {/* Modal: Edit / Correction Form */}
        {editingItem && (
          <form onSubmit={handleCorrectMemory} className="p-4 mx-6 my-3 rounded-lg bg-slate-950 border border-purple-900/50 space-y-3 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-purple-400 flex items-center gap-1.5">
                <Edit3 className="w-3.5 h-3.5" />
                Correct Memory: [{editingItem.key}]
              </span>
              <button type="button" onClick={() => setEditingItem(null)} className="text-slate-500 hover:text-slate-300">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Updated Content</label>
              <textarea
                rows={2}
                value={correctionContent}
                onChange={(e) => setCorrectionContent(e.target.value)}
                className="w-full text-xs bg-slate-900 border border-slate-700 rounded p-2 text-slate-200"
                required
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Reason for Correction (Audited Provenance)</label>
              <input
                type="text"
                placeholder="e.g. User updated requirements; prior inference was incomplete"
                value={correctionReason}
                onChange={(e) => setCorrectionReason(e.target.value)}
                className="w-full text-xs bg-slate-900 border border-slate-700 rounded p-1.5 text-slate-200"
                required
              />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="px-3 py-1 text-xs rounded bg-slate-800 text-slate-400 hover:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3 py-1 text-xs rounded bg-purple-600 hover:bg-purple-500 text-white font-medium"
              >
                Save Correction & Audit Trail
              </button>
            </div>
          </form>
        )}

        {/* Modal: Verify Memory Form */}
        {verifyingItem && (
          <form onSubmit={handleVerifyMemorySubmit} className="p-4 mx-6 my-3 rounded-lg bg-slate-950 border border-emerald-900/50 space-y-3 animate-in fade-in duration-150">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-emerald-400 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Verify Memory: [{verifyingItem.key}]
              </span>
              <button type="button" onClick={() => setVerifyingItem(null)} className="text-slate-500 hover:text-slate-300">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-400 mb-1">Empirical Evidence or Verification Source</label>
              <input
                type="text"
                value={verifyEvidence}
                onChange={(e) => setVerifyEvidence(e.target.value)}
                className="w-full text-xs bg-slate-900 border border-slate-700 rounded p-1.5 text-slate-200"
                required
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setVerifyingItem(null)}
                className="px-3 py-1 text-xs rounded bg-slate-800 text-slate-400 hover:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3 py-1 text-xs rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium"
              >
                Promote to Verified Fact
              </button>
            </div>
          </form>
        )}

        {/* Memory Items List */}
        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-3">
          {items.length === 0 ? (
            <div className="text-center py-16 text-slate-500 text-xs">
              {searchQuery ? 'No memories matched the search filter.' : 'No memory records found in vault.'}
            </div>
          ) : (
            items.map((item) => {
              const badge = typeBadges[item.type] || typeBadges.VERIFIED_FACT;

              return (
                <div
                  key={item.id}
                  className="group p-4 rounded-xl bg-slate-950/70 border border-slate-800 hover:border-slate-700 transition-all space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${badge.bg} ${badge.color} ${badge.border}`}>
                        {badge.label}
                      </span>
                      <span className="text-xs font-mono font-medium text-slate-300">
                        {item.key}
                      </span>
                      {item.pinned && (
                        <span className="flex items-center gap-1 text-[10px] text-amber-400 bg-amber-950/30 px-1.5 py-0.2 rounded border border-amber-800/40">
                          <Bookmark className="w-2.5 h-2.5" /> Pinned
                        </span>
                      )}
                      <span className="text-[10px] text-slate-500 font-mono">
                        v{item.version} | {(item.confidence * 100).toFixed(0)}% conf
                      </span>
                    </div>

                    <div className="flex items-center gap-1 opacity-80 group-hover:opacity-100 transition-opacity">
                      {item.type !== 'VERIFIED_FACT' && (
                        <button
                          type="button"
                          onClick={() => {
                            setVerifyingItem(item);
                            setVerifyEvidence('Confirmed in workspace codebase');
                          }}
                          title="Verify and promote to VERIFIED_FACT"
                          className="p-1 rounded text-slate-400 hover:text-emerald-400 hover:bg-emerald-950/30 transition-colors"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setEditingItem(item);
                          setCorrectionContent(item.content);
                          setCorrectionReason('');
                        }}
                        title="Correct this memory"
                        className="p-1 rounded text-slate-400 hover:text-sky-400 hover:bg-slate-800 transition-colors"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      {pendingArchiveId === item.id ? (
                        <div className="flex items-center gap-1 bg-rose-950/60 border border-rose-700/40 rounded px-1.5 py-0.5">
                          <button
                            type="button"
                            onClick={() => handleDeleteMemory(item.id)}
                            className="text-[10px] font-medium text-rose-300 hover:text-white"
                          >
                            Archive
                          </button>
                          <button
                            type="button"
                            onClick={() => setPendingArchiveId(null)}
                            className="text-[10px] text-slate-400 hover:text-white"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setPendingArchiveId(item.id)}
                          title="Archive memory"
                          className="p-1 rounded text-slate-400 hover:text-rose-400 hover:bg-rose-950/30 transition-colors"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Memory Content */}
                  <div className="text-xs text-slate-200 leading-relaxed font-sans bg-slate-900/50 p-2.5 rounded-lg border border-slate-800/60">
                    {item.content}
                  </div>

                  {/* Provenance & Metadata */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-slate-500 border-t border-slate-900">
                    <div className="flex items-center gap-2">
                      <span className="flex items-center gap-1">
                        <User className="w-3 h-3 text-slate-400" />
                        Source: {item.provenance.source}
                      </span>
                      {item.provenance.verifiedAt && (
                        <span className="text-emerald-500 flex items-center gap-1">
                          <Check className="w-3 h-3" />
                          Verified
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-3">
                      {item.tags.length > 0 && (
                        <div className="flex items-center gap-1">
                          <Tag className="w-2.5 h-2.5 text-slate-500" />
                          <span className="text-[10px] text-slate-400">{item.tags.join(', ')}</span>
                        </div>
                      )}
                      <span className="flex items-center gap-1 text-[10px] text-slate-500">
                        <Clock className="w-2.5 h-2.5" />
                        {new Date(item.updatedAt).toLocaleDateString()}
                      </span>
                    </div>
                  </div>

                  {/* Revision History (if corrected) */}
                  {item.history && item.history.length > 1 && (
                    <div className="mt-2 text-[10px] text-slate-500 bg-slate-950 p-2 rounded border border-slate-800/60 space-y-1">
                      <span className="font-semibold text-slate-400 flex items-center gap-1">
                        <History className="w-2.5 h-2.5" /> Revision Audit Log ({item.history.length}):
                      </span>
                      {item.history.slice(-3).map((rev, idx) => (
                        <div key={idx} className="flex items-center gap-2 text-slate-400 pl-2 border-l border-slate-800">
                          <span>{new Date(rev.timestamp).toLocaleTimeString()}</span>
                          <span className="uppercase text-[9px] font-mono text-purple-400">[{rev.action}]</span>
                          <span className="text-slate-300 truncate">{rev.note || 'Updated'}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-slate-800 bg-slate-950 flex items-center justify-between text-xs text-slate-500">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-1 text-emerald-400">
              <Shield className="w-3.5 h-3.5" />
              Local Sovereign Persistence
            </span>
            <span>Zero paid subscriptions required</span>
            <span>Atomic disk writes active</span>
          </div>

          <div className="text-[11px] text-slate-400">
            Stored in <code className="font-mono bg-slate-900 px-1 py-0.5 rounded border border-slate-800">.sovereign_state/unified_memory.json</code>
          </div>
        </div>
      </div>
    </div>
  );
};
