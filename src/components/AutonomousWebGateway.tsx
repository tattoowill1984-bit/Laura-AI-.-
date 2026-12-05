import React, { useState, useEffect } from 'react';
import {
  Globe,
  Search,
  ShieldCheck,
  Zap,
  Lock,
  Compass,
  ArrowRight,
  ExternalLink,
  CheckCircle2,
  AlertTriangle,
  Clock,
  RefreshCw,
  Terminal,
  Layers,
  FileText
} from 'lucide-react';
import { InternetGatewayStatus, WebBrowseResult, WebSearchResultItem, WebAuditEntry } from '../types';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';

export function AutonomousWebGateway() {
  const [status, setStatus] = useState<InternetGatewayStatus | null>(null);
  const [activeTab, setActiveTab] = useState<'browse' | 'search' | 'service' | 'audit'>('browse');
  const [isLoadingStatus, setIsLoadingStatus] = useState(false);

  // Browse state
  const [browseUrl, setBrowseUrl] = useState('https://en.wikipedia.org/wiki/Artificial_general_intelligence');
  const [isBrowsing, setIsBrowsing] = useState(false);
  const [browseResult, setBrowseResult] = useState<WebBrowseResult | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);

  // Search state
  const [searchQuery, setSearchQuery] = useState('autonomous agent architectures 2026');
  const [isSearching, setIsSearching] = useState(false);
  const [searchSummary, setSearchSummary] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<WebSearchResultItem[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);

  // Service API state
  const [serviceEndpoint, setServiceEndpoint] = useState('https://httpbin.org/get');
  const [serviceMethod, setServiceMethod] = useState<'GET' | 'POST'>('GET');
  const [isCallingService, setIsCallingService] = useState(false);
  const [serviceResponse, setServiceResponse] = useState<any | null>(null);
  const [serviceError, setServiceError] = useState<string | null>(null);

  // Audit state
  const [auditLogs, setAuditLogs] = useState<WebAuditEntry[]>([]);
  const [isLoadingAudit, setIsLoadingAudit] = useState(false);

  const fetchGatewayStatus = async () => {
    setIsLoadingStatus(true);
    try {
      const res = await fetch('/api/web/status', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data.status) {
          setStatus(data.status);
        }
      }
    } catch (e) {
      console.error('Failed to fetch internet gateway status', e);
    } finally {
      setIsLoadingStatus(false);
    }
  };

  const fetchAuditLogs = async () => {
    setIsLoadingAudit(true);
    try {
      const res = await fetch('/api/web/audit?limit=30', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.logs)) {
          setAuditLogs(data.logs);
        }
      }
    } catch (e) {
      console.error('Failed to load audit logs', e);
    } finally {
      setIsLoadingAudit(false);
    }
  };

  useEffect(() => {
    fetchGatewayStatus();
  }, []);

  useEffect(() => {
    if (activeTab === 'audit') {
      fetchAuditLogs();
    }
  }, [activeTab]);

  const handleBrowse = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!browseUrl.trim()) return;

    setIsBrowsing(true);
    setBrowseError(null);
    setBrowseResult(null);

    try {
      const res = await fetch('/api/web/browse', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url: browseUrl.trim() })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setBrowseError(data.error || 'Browsing was rejected by ethical or safety policy');
      } else {
        setBrowseResult(data);
        fetchGatewayStatus();
      }
    } catch (err: any) {
      setBrowseError(err?.message || 'Network request failed');
    } finally {
      setIsBrowsing(false);
    }
  };

  const handleSearch = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!searchQuery.trim()) return;

    setIsSearching(true);
    setSearchError(null);
    setSearchResults([]);
    setSearchSummary(null);

    try {
      const res = await fetch('/api/web/search', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ query: searchQuery.trim(), limit: 6 })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setSearchError(data.error || 'Search failed');
      } else {
        setSearchSummary(data.summary || null);
        setSearchResults(data.citations || []);
        fetchGatewayStatus();
      }
    } catch (err: any) {
      setSearchError(err?.message || 'Search failed');
    } finally {
      setIsSearching(false);
    }
  };

  const handleServiceCall = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!serviceEndpoint.trim()) return;

    setIsCallingService(true);
    setServiceError(null);
    setServiceResponse(null);

    try {
      const res = await fetch('/api/web/service', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          endpoint: serviceEndpoint.trim(),
          method: serviceMethod
        })
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        setServiceError(data.error || 'Service call rejected');
      } else {
        setServiceResponse(data);
        fetchGatewayStatus();
      }
    } catch (err: any) {
      setServiceError(err?.message || 'Service request failed');
    } finally {
      setIsCallingService(false);
    }
  };

  return (
    <div className="space-y-4 overflow-y-auto flex-1 pr-1 text-slate-200">
      
      {/* Overview Stat Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-slate-400 font-semibold uppercase">SSRF Shield</span>
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
          </div>
          <span className="text-emerald-400 font-semibold text-xs block">Safe Private-IP Filter</span>
          <span className="text-[10px] text-slate-500 block mt-0.5 font-mono">
            {status?.dataPrivacy.blockedSSRFCount || 0} Attacks Blocked
          </span>
        </div>

        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-slate-400 font-semibold uppercase">Ethical Crawl</span>
            <Globe className="w-3.5 h-3.5 text-cyan-400" />
          </div>
          <span className="text-cyan-300 font-semibold text-xs block">robots.txt Verified</span>
          <span className="text-[10px] text-slate-500 block mt-0.5 font-mono">
            Rate-Limit 6 req/10s
          </span>
        </div>

        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-slate-400 font-semibold uppercase">Privacy Scrub</span>
            <Lock className="w-3.5 h-3.5 text-purple-400" />
          </div>
          <span className="text-purple-300 font-semibold text-xs block">Key & PII Sanitizer</span>
          <span className="text-[10px] text-slate-500 block mt-0.5 font-mono">
            {status?.dataPrivacy.privacyRedactionCount || 0} Secrets Redacted
          </span>
        </div>

        <div className="p-3 bg-white/5 border border-white/10 rounded-xl">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[10px] text-slate-400 font-semibold uppercase">Engine Cache</span>
            <Zap className="w-3.5 h-3.5 text-amber-400" />
          </div>
          <span className="text-amber-300 font-semibold text-xs block">
            {status?.efficiencyEngine.hitRatePercent || 0}% Hit Rate
          </span>
          <span className="text-[10px] text-slate-500 block mt-0.5 font-mono">
            {status?.efficiencyEngine.cachedUrlsCount || 0} Cached Pages
          </span>
        </div>
      </div>

      {/* Sub-Navigation for Internet Module */}
      <div className="flex items-center justify-between border-b border-white/10 pb-2">
        <div className="flex gap-1.5 p-1 bg-white/5 rounded-xl border border-white/10 text-xs">
          <button
            onClick={() => setActiveTab('browse')}
            className={`px-3 py-1 rounded-lg font-medium transition-all cursor-pointer flex items-center gap-1.5 ${
              activeTab === 'browse'
                ? 'bg-purple-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Compass className="w-3 h-3" />
            <span>Autonomous Browse</span>
          </button>

          <button
            onClick={() => setActiveTab('search')}
            className={`px-3 py-1 rounded-lg font-medium transition-all cursor-pointer flex items-center gap-1.5 ${
              activeTab === 'search'
                ? 'bg-purple-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Search className="w-3 h-3" />
            <span>Autonomous Search</span>
          </button>

          <button
            onClick={() => setActiveTab('service')}
            className={`px-3 py-1 rounded-lg font-medium transition-all cursor-pointer flex items-center gap-1.5 ${
              activeTab === 'service'
                ? 'bg-purple-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Terminal className="w-3 h-3" />
            <span>Web API Service</span>
          </button>

          <button
            onClick={() => setActiveTab('audit')}
            className={`px-3 py-1 rounded-lg font-medium transition-all cursor-pointer flex items-center gap-1.5 ${
              activeTab === 'audit'
                ? 'bg-purple-600 text-white shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Layers className="w-3 h-3" />
            <span>Audit Trail</span>
          </button>
        </div>

        <button
          onClick={fetchGatewayStatus}
          disabled={isLoadingStatus}
          className="p-1.5 hover:bg-white/10 rounded-lg text-slate-400 hover:text-white transition-colors cursor-pointer"
          title="Refresh gateway status"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoadingStatus ? 'animate-spin text-purple-400' : ''}`} />
        </button>
      </div>

      {/* TAB 1: AUTONOMOUS BROWSE */}
      {activeTab === 'browse' && (
        <div className="space-y-3">
          <form onSubmit={handleBrowse} className="flex gap-2">
            <div className="relative flex-1">
              <input
                type="url"
                value={browseUrl}
                onChange={(e) => setBrowseUrl(e.target.value)}
                placeholder="https://example.com/article"
                className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-purple-500/50 font-mono"
              />
            </div>
            <button
              type="submit"
              disabled={isBrowsing || !browseUrl.trim()}
              className="px-4 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all shadow-sm cursor-pointer shrink-0"
            >
              {isBrowsing ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Browsing...</span>
                </>
              ) : (
                <>
                  <Compass className="w-3.5 h-3.5" />
                  <span>Browse & Extract</span>
                </>
              )}
            </button>
          </form>

          {/* Quick presets */}
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
            <span className="text-slate-500">Quick Test Targets:</span>
            <button
              type="button"
              onClick={() => { setBrowseUrl('https://en.wikipedia.org/wiki/Artificial_general_intelligence'); }}
              className="px-2 py-0.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-md text-purple-300 transition-colors cursor-pointer"
            >
              Wikipedia: AGI
            </button>
            <button
              type="button"
              onClick={() => { setBrowseUrl('https://news.ycombinator.com'); }}
              className="px-2 py-0.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-md text-purple-300 transition-colors cursor-pointer"
            >
              Hacker News
            </button>
            <button
              type="button"
              onClick={() => { setBrowseUrl('http://169.254.169.254/latest/meta-data'); }}
              className="px-2 py-0.5 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/20 rounded-md text-rose-300 transition-colors cursor-pointer"
              title="Test SSRF Defense"
            >
              SSRF Test (Blocks Cloud Metadata)
            </button>
          </div>

          {browseError && (
            <div className="p-3 bg-rose-500/10 border border-rose-500/20 rounded-xl text-rose-300 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <div>
                <span className="font-semibold block">Gateway Policy Intercepted Request:</span>
                <span className="text-[11px] opacity-90">{browseError}</span>
              </div>
            </div>
          )}

          {browseResult && (
            <div className="p-4 bg-white/5 border border-white/10 rounded-xl space-y-3">
              <div className="flex items-start justify-between gap-2 border-b border-white/10 pb-2.5">
                <div>
                  <h3 className="font-semibold text-white text-sm flex items-center gap-1.5">
                    <span>{browseResult.title || 'Extracted Document'}</span>
                    <a
                      href={browseResult.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-slate-400 hover:text-purple-300"
                    >
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </h3>
                  <p className="text-[11px] text-slate-400 font-mono mt-0.5 truncate max-w-md">{browseResult.url}</p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span className="px-2 py-0.5 bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-[10px] rounded-md font-mono">
                    {browseResult.latencyMs}ms
                  </span>
                  <span className="px-2 py-0.5 bg-white/5 border border-white/10 text-slate-300 text-[10px] rounded-md font-mono">
                    {browseResult.readingTimeMinutes} min read
                  </span>
                  {browseResult.fromCache && (
                    <span className="px-2 py-0.5 bg-amber-500/10 border border-amber-500/20 text-amber-300 text-[10px] rounded-md font-mono">
                      Cached
                    </span>
                  )}
                </div>
              </div>

              {/* Key Takeaways */}
              {browseResult.keyPoints && browseResult.keyPoints.length > 0 && (
                <div className="space-y-1">
                  <span className="text-[10px] text-slate-500 uppercase font-semibold block">Autonomous Key Takeaways:</span>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {browseResult.keyPoints.map((point, i) => (
                      <div key={i} className="p-2 bg-black/30 border border-white/5 rounded-lg text-[11px] text-slate-300 flex items-start gap-1.5">
                        <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0 mt-0.5" />
                        <span>{point}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Clean Extracted Text Preview */}
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-slate-500 uppercase font-semibold">Clean Sanitized Content:</span>
                  <span className="text-[10px] text-slate-500 font-mono">{browseResult.contentLength} bytes</span>
                </div>
                <div className="p-3 bg-black/40 border border-white/5 rounded-lg font-mono text-[11px] text-slate-300 max-h-48 overflow-y-auto leading-relaxed whitespace-pre-wrap">
                  {browseResult.extractedText}
                </div>
              </div>

              {/* Outbound Links Discovered */}
              {browseResult.links && browseResult.links.length > 0 && (
                <div className="space-y-1">
                  <span className="text-[10px] text-slate-500 uppercase font-semibold">Discovered Outbound References:</span>
                  <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                    {browseResult.links.slice(0, 8).map((link, i) => (
                      <a
                        key={i}
                        href={link.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded text-[10px] text-slate-300 hover:text-purple-300 flex items-center gap-1 transition-colors"
                      >
                        <span className="truncate max-w-[140px]">{link.text || link.href}</span>
                        <ExternalLink className="w-2.5 h-2.5 opacity-60" />
                      </a>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: AUTONOMOUS SEARCH */}
      {activeTab === 'search' && (
        <div className="space-y-3">
          <form onSubmit={handleSearch} className="flex gap-2">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search live internet index..."
              className="flex-1 px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden focus:border-purple-500/50"
            />
            <button
              type="submit"
              disabled={isSearching || !searchQuery.trim()}
              className="px-4 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all shadow-sm cursor-pointer shrink-0"
            >
              {isSearching ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Searching...</span>
                </>
              ) : (
                <>
                  <Search className="w-3.5 h-3.5" />
                  <span>Search</span>
                </>
              )}
            </button>
          </form>

          {searchError && (
            <div className="p-3 bg-rose-500/10 border border-rose-500/20 rounded-xl text-rose-300 text-xs">
              {searchError}
            </div>
          )}

          {searchSummary && (
            <div className="p-3.5 bg-white/5 border border-white/10 rounded-xl space-y-2">
              <span className="text-[10px] text-purple-400 font-semibold uppercase">Autonomous Synthesized Intelligence:</span>
              <p className="text-xs text-slate-200 leading-relaxed">{searchSummary}</p>
            </div>
          )}

          {searchResults.length > 0 && (
            <div className="space-y-2">
              <span className="text-[10px] text-slate-500 uppercase font-semibold block">Grounded Search Results:</span>
              <div className="space-y-1.5">
                {searchResults.map((item, idx) => (
                  <div key={idx} className="p-3 bg-white/5 border border-white/10 rounded-xl flex items-start justify-between gap-3">
                    <div className="space-y-0.5">
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium text-purple-300 hover:text-purple-200 text-xs flex items-center gap-1"
                      >
                        <span>{item.title}</span>
                        <ExternalLink className="w-3 h-3 opacity-70" />
                      </a>
                      <p className="text-[11px] text-slate-400 font-mono truncate max-w-sm">{item.url}</p>
                      {item.snippet && (
                        <p className="text-[11px] text-slate-300 mt-1 leading-normal">{item.snippet}</p>
                      )}
                    </div>
                    {item.domain && (
                      <span className="px-2 py-0.5 bg-white/5 border border-white/10 text-slate-400 text-[10px] rounded-md font-mono shrink-0">
                        {item.domain}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: WEB API SERVICE */}
      {activeTab === 'service' && (
        <div className="space-y-3">
          <form onSubmit={handleServiceCall} className="space-y-2">
            <div className="flex gap-2">
              <select
                value={serviceMethod}
                onChange={(e) => setServiceMethod(e.target.value as any)}
                className="px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white focus:outline-hidden"
              >
                <option value="GET" className="bg-[#141418]">GET</option>
                <option value="POST" className="bg-[#141418]">POST</option>
              </select>
              <input
                type="url"
                value={serviceEndpoint}
                onChange={(e) => setServiceEndpoint(e.target.value)}
                placeholder="https://api.example.com/data"
                className="flex-1 px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-hidden font-mono"
              />
              <button
                type="submit"
                disabled={isCallingService || !serviceEndpoint.trim()}
                className="px-4 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all shadow-sm cursor-pointer shrink-0"
              >
                {isCallingService ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <ArrowRight className="w-3.5 h-3.5" />}
                <span>Execute</span>
              </button>
            </div>
          </form>

          {serviceError && (
            <div className="p-3 bg-rose-500/10 border border-rose-500/20 rounded-xl text-rose-300 text-xs">
              {serviceError}
            </div>
          )}

          {serviceResponse && (
            <div className="p-3.5 bg-white/5 border border-white/10 rounded-xl space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-emerald-400">Response Status: {serviceResponse.status}</span>
                <span className="text-[10px] text-slate-400 font-mono">
                  {serviceResponse.latencyMs}ms • {serviceResponse.scrubbedCount || 0} secrets redacted
                </span>
              </div>
              <pre className="p-3 bg-black/50 border border-white/5 rounded-lg text-[11px] font-mono text-slate-300 max-h-56 overflow-auto">
                {JSON.stringify(serviceResponse.data, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: AUDIT TRAIL */}
      {activeTab === 'audit' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] text-slate-500 uppercase font-semibold">Autonomous Internet Access History:</span>
            <button
              onClick={fetchAuditLogs}
              disabled={isLoadingAudit}
              className="text-[11px] text-purple-400 hover:text-purple-300 flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${isLoadingAudit ? 'animate-spin' : ''}`} />
              <span>Refresh Logs</span>
            </button>
          </div>

          {auditLogs.length === 0 ? (
            <div className="p-6 text-center text-slate-500 border border-dashed border-white/10 rounded-xl text-xs">
              No autonomous web requests logged yet. Perform a browse or search to see live records.
            </div>
          ) : (
            <div className="space-y-1.5 max-h-72 overflow-y-auto">
              {auditLogs.map((log) => (
                <div key={log.id} className="p-2.5 bg-white/5 border border-white/10 rounded-xl text-xs flex items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className={`px-1.5 py-0.2 rounded text-[10px] uppercase font-mono font-semibold ${
                        log.operation === 'browse'
                          ? 'bg-emerald-500/10 text-emerald-300 border border-emerald-500/20'
                          : log.operation === 'search'
                          ? 'bg-cyan-500/10 text-cyan-300 border border-cyan-500/20'
                          : 'bg-purple-500/10 text-purple-300 border border-purple-500/20'
                      }`}>
                        {log.operation}
                      </span>
                      <span className={`text-[11px] font-semibold ${
                        log.status === 'success' || log.status === 'cached' ? 'text-emerald-400' : 'text-rose-400'
                      }`}>
                        {log.status.toUpperCase()}
                      </span>
                      {log.status === 'cached' && (
                        <span className="text-[10px] text-amber-400 font-mono">(cached)</span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-300 font-mono truncate max-w-sm">{log.target}</p>
                    {log.details && <p className="text-[10px] text-slate-400">{log.details}</p>}
                  </div>

                  <div className="text-right font-mono text-[10px] text-slate-400 shrink-0">
                    <div>{log.latencyMs}ms</div>
                    <div className="text-slate-500">{new Date(log.timestamp).toLocaleTimeString()}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Ethical & Security Policies Footer */}
      <div className="pt-2 border-t border-white/10 flex flex-wrap items-center justify-between text-[10px] text-slate-500 gap-2">
        <div className="flex items-center gap-1.5">
          <ShieldCheck className="w-3 h-3 text-emerald-400" />
          <span>Full RFC 9309 robots.txt compliance • Automated SSRF defense active</span>
        </div>
        <div className="flex items-center gap-1.5">
          <Lock className="w-3 h-3 text-purple-400" />
          <span>Automatic credential redaction enabled</span>
        </div>
      </div>
    </div>
  );
}
