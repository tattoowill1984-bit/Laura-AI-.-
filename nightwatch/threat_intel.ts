import crypto from 'node:crypto';
import type {
  ProviderReadinessItem,
  ThreatIntelLookupResult,
  ThreatIntelProviderId
} from './models.js';
import { evaluateEgress } from './hardening.js';
import { gatedFetch } from './integration.js';
import {
  loadThreatIntelCache,
  saveThreatIntelCache
} from './storage.js';

const CACHE_TTL_HIT_MS = 6 * 60 * 60 * 1000; // 6h
const CACHE_TTL_CLEAN_MS = 60 * 60 * 1000; // 1h
const CACHE_TTL_UNKNOWN_MS = 15 * 60 * 1000; // 15m

interface ProviderMeta {
  provider: ThreatIntelProviderId;
  displayName: string;
  envVarName: string | null;
  requiresKey: boolean;
  host: string;
  capabilities: string[];
}

const PROVIDER_META: ProviderMeta[] = [
  {
    provider: 'virustotal',
    displayName: 'VirusTotal v3',
    envVarName: 'VIRUSTOTAL_API_KEY',
    requiresKey: true,
    host: 'www.virustotal.com',
    capabilities: ['Multi-engine AV hash lookup', 'URL reputation', 'Domain & IP reputation']
  },
  {
    provider: 'malwarebazaar',
    displayName: 'MalwareBazaar (abuse.ch)',
    envVarName: 'MALWAREBAZAAR_AUTH_KEY',
    requiresKey: true,
    host: 'mb-api.abuse.ch',
    capabilities: ['Known malware SHA-256 lookup', 'Malware family tags & signatures']
  },
  {
    provider: 'urlhaus',
    displayName: 'URLhaus (abuse.ch)',
    envVarName: 'URLHAUS_AUTH_KEY',
    requiresKey: true,
    host: 'urlhaus-api.abuse.ch',
    capabilities: ['Malicious URL & payload distribution check']
  },
  {
    provider: 'abuseipdb',
    displayName: 'AbuseIPDB',
    envVarName: 'ABUSEIPDB_API_KEY',
    requiresKey: true,
    host: 'api.abuseipdb.com',
    capabilities: ['IP abuse confidence score & report count']
  },
  {
    provider: 'osv',
    displayName: 'OSV.dev Advisories',
    envVarName: null,
    requiresKey: false,
    host: 'api.osv.dev',
    capabilities: ['Open-source npm dependency vulnerability advisories (no key required)']
  }
];

function getEnvKey(envVarName: string | null): string {
  if (!envVarName) return '';
  return String(process.env[envVarName] || '').trim();
}

export function getThreatIntelReadiness(customBaseDir?: string): ProviderReadinessItem[] {
  return PROVIDER_META.map((meta) => {
    const key = getEnvKey(meta.envVarName);
    const configured = !meta.requiresKey || key.length >= 8;
    const egress = evaluateEgress(`https://${meta.host}/`, {
      purpose: 'general',
      customBaseDir
    });
    const statusNote = !configured
      ? `API key not configured (${meta.envVarName})`
      : !egress.allowed
      ? `Blocked by egress policy: ${egress.reason}`
      : meta.requiresKey
      ? 'Ready (server-side API key detected)'
      : 'Ready (public advisory API, no key needed)';

    return {
      provider: meta.provider,
      displayName: meta.displayName,
      configured,
      requiresKey: meta.requiresKey,
      envVarName: meta.envVarName,
      host: meta.host,
      allowlisted: egress.allowed,
      statusNote,
      capabilities: meta.capabilities
    };
  });
}

function makeCacheKey(provider: ThreatIntelProviderId, indicatorType: string, indicator: string): string {
  return `${provider}:${indicatorType}:${indicator.trim().toLowerCase()}`;
}

function readCached(key: string, customBaseDir?: string): ThreatIntelLookupResult | null {
  const cache = loadThreatIntelCache(customBaseDir);
  const entry = cache[key];
  if (!entry) return null;
  if (Date.now() > entry.expiresAtMs) return null;
  return { ...entry.result, cached: true };
}

function writeCached(key: string, result: ThreatIntelLookupResult, customBaseDir?: string): void {
  if (result.status === 'unconfigured' || result.status === 'error' || result.status === 'skipped_egress') {
    return;
  }
  const cache = loadThreatIntelCache(customBaseDir);
  const ttl =
    result.status === 'hit'
      ? CACHE_TTL_HIT_MS
      : result.status === 'clean'
      ? CACHE_TTL_CLEAN_MS
      : CACHE_TTL_UNKNOWN_MS;
  cache[key] = {
    cacheKey: key,
    result: { ...result, cached: false },
    expiresAtMs: Date.now() + ttl
  };
  saveThreatIntelCache(cache, customBaseDir);
}

function buildUnconfigured(
  provider: ThreatIntelProviderId,
  indicator: string,
  indicatorType: ThreatIntelLookupResult['indicatorType'],
  envVarName: string
): ThreatIntelLookupResult {
  return {
    provider,
    indicator,
    indicatorType,
    status: 'unconfigured',
    summary: `${provider} lookup skipped: server environment variable ${envVarName} is not configured.`,
    checkedAt: new Date().toISOString()
  };
}

function buildEgressBlocked(
  provider: ThreatIntelProviderId,
  indicator: string,
  indicatorType: ThreatIntelLookupResult['indicatorType'],
  reason: string
): ThreatIntelLookupResult {
  return {
    provider,
    indicator,
    indicatorType,
    status: 'skipped_egress',
    summary: `${provider} lookup blocked by Nightwatch egress guard: ${reason}`,
    checkedAt: new Date().toISOString()
  };
}

function base64UrlEncodeNoPad(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export interface ThreatIntelLookupOptions {
  customBaseDir?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  skipCache?: boolean;
}

export async function lookupHashThreatIntel(
  sha256: string,
  options: ThreatIntelLookupOptions = {}
): Promise<ThreatIntelLookupResult[]> {
  const cleanHash = String(sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(cleanHash)) {
    return [
      {
        provider: 'virustotal',
        indicator: sha256,
        indicatorType: 'sha256',
        status: 'error',
        summary: 'Invalid SHA-256 hash format (expected 64 hex characters).',
        checkedAt: new Date().toISOString()
      }
    ];
  }

  const results: ThreatIntelLookupResult[] = [];
  const fetchFn = options.fetchFn || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8000;

  // 1. VirusTotal v3 File Hash
  const vtKey = getEnvKey('VIRUSTOTAL_API_KEY');
  if (!vtKey) {
    results.push(buildUnconfigured('virustotal', cleanHash, 'sha256', 'VIRUSTOTAL_API_KEY'));
  } else {
    const ck = makeCacheKey('virustotal', 'sha256', cleanHash);
    const cached = !options.skipCache ? readCached(ck, options.customBaseDir) : null;
    if (cached) {
      results.push(cached);
    } else {
      const vtUrl = `https://www.virustotal.com/api/v3/files/${cleanHash}`;
      const egress = evaluateEgress(vtUrl, { purpose: 'general', customBaseDir: options.customBaseDir });
      if (!egress.allowed) {
        results.push(buildEgressBlocked('virustotal', cleanHash, 'sha256', egress.reason));
      } else {
        try {
          const res = await gatedFetch(
            vtUrl,
            { method: 'GET', headers: { 'x-apikey': vtKey, Accept: 'application/json' } },
            { purpose: 'general', customBaseDir: options.customBaseDir, timeoutMs, fetchFn }
          );
          if (res.status === 404) {
            const r: ThreatIntelLookupResult = {
              provider: 'virustotal',
              indicator: cleanHash,
              indicatorType: 'sha256',
              status: 'unknown',
              summary: 'VirusTotal has no existing analysis record for this SHA-256 hash.',
              referenceUrl: `https://www.virustotal.com/gui/file/${cleanHash}`,
              checkedAt: new Date().toISOString()
            };
            writeCached(ck, r, options.customBaseDir);
            results.push(r);
          } else if (!res.ok) {
            results.push({
              provider: 'virustotal',
              indicator: cleanHash,
              indicatorType: 'sha256',
              status: 'error',
              summary: `VirusTotal returned HTTP ${res.status}.`,
              checkedAt: new Date().toISOString()
            });
          } else {
            const json: any = await res.json();
            const stats = json?.data?.attributes?.last_analysis_stats || {};
            const malicious = Number(stats.malicious || 0);
            const suspicious = Number(stats.suspicious || 0);
            const total =
              malicious +
              suspicious +
              Number(stats.undetected || 0) +
              Number(stats.harmless || 0);
            const status = malicious > 0 ? 'hit' : total > 0 && suspicious === 0 ? 'clean' : 'unknown';
            const label =
              json?.data?.attributes?.popular_threat_classification?.suggested_threat_label || '';
            const r: ThreatIntelLookupResult = {
              provider: 'virustotal',
              indicator: cleanHash,
              indicatorType: 'sha256',
              status,
              maliciousCount: malicious,
              suspiciousCount: suspicious,
              totalEngines: total,
              summary:
                malicious > 0
                  ? `VirusTotal flagged by ${malicious}/${total || '?'} engine(s)${label ? ` (${label})` : ''}.`
                  : suspicious > 0
                  ? `VirusTotal reported ${suspicious} suspicious and 0 malicious verdict(s) out of ${total || '?'}.`
                  : `VirusTotal reported 0 malicious detections across ${total || '?'} engine(s).`,
              rawTags: Array.isArray(json?.data?.attributes?.tags)
                ? json.data.attributes.tags.slice(0, 12).map(String)
                : undefined,
              referenceUrl: `https://www.virustotal.com/gui/file/${cleanHash}`,
              checkedAt: new Date().toISOString()
            };
            writeCached(ck, r, options.customBaseDir);
            results.push(r);
          }
        } catch (err: any) {
          results.push({
            provider: 'virustotal',
            indicator: cleanHash,
            indicatorType: 'sha256',
            status: 'error',
            summary: `VirusTotal lookup failed: ${err?.message || 'network error'}`,
            checkedAt: new Date().toISOString()
          });
        }
      }
    }
  }

  // 2. MalwareBazaar (abuse.ch)
  const mbKey = getEnvKey('MALWAREBAZAAR_AUTH_KEY');
  if (!mbKey) {
    results.push(buildUnconfigured('malwarebazaar', cleanHash, 'sha256', 'MALWAREBAZAAR_AUTH_KEY'));
  } else {
    const ck = makeCacheKey('malwarebazaar', 'sha256', cleanHash);
    const cached = !options.skipCache ? readCached(ck, options.customBaseDir) : null;
    if (cached) {
      results.push(cached);
    } else {
      const mbUrl = 'https://mb-api.abuse.ch/api/v1/';
      const egress = evaluateEgress(mbUrl, { purpose: 'general', customBaseDir: options.customBaseDir });
      if (!egress.allowed) {
        results.push(buildEgressBlocked('malwarebazaar', cleanHash, 'sha256', egress.reason));
      } else {
        try {
          const body = new URLSearchParams({ query: 'get_info', hash: cleanHash }).toString();
          const res = await gatedFetch(
            mbUrl,
            {
              method: 'POST',
              headers: {
                'Auth-Key': mbKey,
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json'
              },
              body
            },
            { purpose: 'general', customBaseDir: options.customBaseDir, timeoutMs, fetchFn, allowBodySecrets: true }
          );
          if (!res.ok) {
            results.push({
              provider: 'malwarebazaar',
              indicator: cleanHash,
              indicatorType: 'sha256',
              status: 'error',
              summary: `MalwareBazaar returned HTTP ${res.status}.`,
              checkedAt: new Date().toISOString()
            });
          } else {
            const json: any = await res.json();
            if (json?.query_status === 'ok' && Array.isArray(json.data) && json.data.length > 0) {
              const sample = json.data[0];
              const signature = sample.signature || 'unknown family';
              const tags = Array.isArray(sample.tags) ? sample.tags.slice(0, 12).map(String) : [];
              const r: ThreatIntelLookupResult = {
                provider: 'malwarebazaar',
                indicator: cleanHash,
                indicatorType: 'sha256',
                status: 'hit',
                maliciousCount: 1,
                totalEngines: 1,
                summary: `MalwareBazaar confirmed known malware sample (${signature})${tags.length ? ` [${tags.join(', ')}]` : ''}.`,
                rawTags: tags,
                referenceUrl: `https://bazaar.abuse.ch/sample/${cleanHash}/`,
                checkedAt: new Date().toISOString()
              };
              writeCached(ck, r, options.customBaseDir);
              results.push(r);
            } else {
              const r: ThreatIntelLookupResult = {
                provider: 'malwarebazaar',
                indicator: cleanHash,
                indicatorType: 'sha256',
                status: 'unknown',
                summary: `MalwareBazaar has no record for this SHA-256 hash (${json?.query_status || 'not_found'}).`,
                checkedAt: new Date().toISOString()
              };
              writeCached(ck, r, options.customBaseDir);
              results.push(r);
            }
          }
        } catch (err: any) {
          results.push({
            provider: 'malwarebazaar',
            indicator: cleanHash,
            indicatorType: 'sha256',
            status: 'error',
            summary: `MalwareBazaar lookup failed: ${err?.message || 'network error'}`,
            checkedAt: new Date().toISOString()
          });
        }
      }
    }
  }

  return results;
}

export async function lookupUrlThreatIntel(
  rawUrl: string,
  options: ThreatIntelLookupOptions = {}
): Promise<ThreatIntelLookupResult[]> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [
      {
        provider: 'urlhaus',
        indicator: rawUrl,
        indicatorType: 'url',
        status: 'error',
        summary: 'Invalid URL format.',
        checkedAt: new Date().toISOString()
      }
    ];
  }

  const normalizedUrl = parsed.href;
  const results: ThreatIntelLookupResult[] = [];
  const fetchFn = options.fetchFn || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 8000;

  // 1. URLhaus
  const uhKey = getEnvKey('URLHAUS_AUTH_KEY');
  if (!uhKey) {
    results.push(buildUnconfigured('urlhaus', normalizedUrl, 'url', 'URLHAUS_AUTH_KEY'));
  } else {
    const ck = makeCacheKey('urlhaus', 'url', normalizedUrl);
    const cached = !options.skipCache ? readCached(ck, options.customBaseDir) : null;
    if (cached) {
      results.push(cached);
    } else {
      const uhUrl = 'https://urlhaus-api.abuse.ch/v1/url/';
      const egress = evaluateEgress(uhUrl, { purpose: 'general', customBaseDir: options.customBaseDir });
      if (!egress.allowed) {
        results.push(buildEgressBlocked('urlhaus', normalizedUrl, 'url', egress.reason));
      } else {
        try {
          const body = new URLSearchParams({ url: normalizedUrl }).toString();
          const res = await gatedFetch(
            uhUrl,
            {
              method: 'POST',
              headers: {
                'Auth-Key': uhKey,
                'Content-Type': 'application/x-www-form-urlencoded',
                Accept: 'application/json'
              },
              body
            },
            { purpose: 'general', customBaseDir: options.customBaseDir, timeoutMs, fetchFn, allowBodySecrets: true }
          );
          if (!res.ok) {
            results.push({
              provider: 'urlhaus',
              indicator: normalizedUrl,
              indicatorType: 'url',
              status: 'error',
              summary: `URLhaus returned HTTP ${res.status}.`,
              checkedAt: new Date().toISOString()
            });
          } else {
            const json: any = await res.json();
            if (json?.query_status === 'ok' && json?.url_status) {
              const tags = Array.isArray(json.tags) ? json.tags.slice(0, 10).map(String) : [];
              const r: ThreatIntelLookupResult = {
                provider: 'urlhaus',
                indicator: normalizedUrl,
                indicatorType: 'url',
                status: 'hit',
                maliciousCount: 1,
                totalEngines: 1,
                summary: `URLhaus lists this URL as ${json.threat || 'malware_distribution'} (${json.url_status}).`,
                rawTags: tags,
                referenceUrl: typeof json.urlhaus_reference === 'string' ? json.urlhaus_reference : undefined,
                checkedAt: new Date().toISOString()
              };
              writeCached(ck, r, options.customBaseDir);
              results.push(r);
            } else {
              const r: ThreatIntelLookupResult = {
                provider: 'urlhaus',
                indicator: normalizedUrl,
                indicatorType: 'url',
                status: 'unknown',
                summary: `URLhaus has no active listing for this URL (${json?.query_status || 'no_results'}).`,
                checkedAt: new Date().toISOString()
              };
              writeCached(ck, r, options.customBaseDir);
              results.push(r);
            }
          }
        } catch (err: any) {
          results.push({
            provider: 'urlhaus',
            indicator: normalizedUrl,
            indicatorType: 'url',
            status: 'error',
            summary: `URLhaus lookup failed: ${err?.message || 'network error'}`,
            checkedAt: new Date().toISOString()
          });
        }
      }
    }
  }

  // 2. VirusTotal URL
  const vtKey = getEnvKey('VIRUSTOTAL_API_KEY');
  if (!vtKey) {
    results.push(buildUnconfigured('virustotal', normalizedUrl, 'url', 'VIRUSTOTAL_API_KEY'));
  } else {
    const ck = makeCacheKey('virustotal', 'url', normalizedUrl);
    const cached = !options.skipCache ? readCached(ck, options.customBaseDir) : null;
    if (cached) {
      results.push(cached);
    } else {
      const urlId = base64UrlEncodeNoPad(normalizedUrl);
      const vtUrl = `https://www.virustotal.com/api/v3/urls/${urlId}`;
      const egress = evaluateEgress(vtUrl, { purpose: 'general', customBaseDir: options.customBaseDir });
      if (!egress.allowed) {
        results.push(buildEgressBlocked('virustotal', normalizedUrl, 'url', egress.reason));
      } else {
        try {
          const res = await gatedFetch(
            vtUrl,
            { method: 'GET', headers: { 'x-apikey': vtKey, Accept: 'application/json' } },
            { purpose: 'general', customBaseDir: options.customBaseDir, timeoutMs, fetchFn }
          );
          if (res.status === 404) {
            const r: ThreatIntelLookupResult = {
              provider: 'virustotal',
              indicator: normalizedUrl,
              indicatorType: 'url',
              status: 'unknown',
              summary: 'VirusTotal has no prior scan record for this URL.',
              checkedAt: new Date().toISOString()
            };
            writeCached(ck, r, options.customBaseDir);
            results.push(r);
          } else if (!res.ok) {
            results.push({
              provider: 'virustotal',
              indicator: normalizedUrl,
              indicatorType: 'url',
              status: 'error',
              summary: `VirusTotal URL lookup returned HTTP ${res.status}.`,
              checkedAt: new Date().toISOString()
            });
          } else {
            const json: any = await res.json();
            const stats = json?.data?.attributes?.last_analysis_stats || {};
            const malicious = Number(stats.malicious || 0);
            const suspicious = Number(stats.suspicious || 0);
            const total =
              malicious + suspicious + Number(stats.undetected || 0) + Number(stats.harmless || 0);
            const status = malicious > 0 ? 'hit' : total > 0 && suspicious === 0 ? 'clean' : 'unknown';
            const r: ThreatIntelLookupResult = {
              provider: 'virustotal',
              indicator: normalizedUrl,
              indicatorType: 'url',
              status,
              maliciousCount: malicious,
              suspiciousCount: suspicious,
              totalEngines: total,
              summary:
                malicious > 0
                  ? `VirusTotal flagged URL via ${malicious}/${total || '?'} engine(s).`
                  : suspicious > 0
                  ? `VirusTotal marked URL suspicious (${suspicious}/${total || '?'}, 0 malicious).`
                  : `VirusTotal reported 0 malicious detections for this URL across ${total || '?'} engine(s).`,
              referenceUrl: `https://www.virustotal.com/gui/url/${crypto.createHash('sha256').update(normalizedUrl).digest('hex')}`,
              checkedAt: new Date().toISOString()
            };
            writeCached(ck, r, options.customBaseDir);
            results.push(r);
          }
        } catch (err: any) {
          results.push({
            provider: 'virustotal',
            indicator: normalizedUrl,
            indicatorType: 'url',
            status: 'error',
            summary: `VirusTotal URL lookup failed: ${err?.message || 'network error'}`,
            checkedAt: new Date().toISOString()
          });
        }
      }
    }
  }

  // 3. AbuseIPDB if host is a public IPv4 literal
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    const abuseRes = await lookupIpAbuseIntel(hostname, options);
    results.push(abuseRes);
  }

  return results;
}

export async function lookupIpAbuseIntel(
  ipAddress: string,
  options: ThreatIntelLookupOptions = {}
): Promise<ThreatIntelLookupResult> {
  const cleanIp = String(ipAddress || '').trim();
  const key = getEnvKey('ABUSEIPDB_API_KEY');
  if (!key) {
    return buildUnconfigured('abuseipdb', cleanIp, 'ip', 'ABUSEIPDB_API_KEY');
  }

  const ck = makeCacheKey('abuseipdb', 'ip', cleanIp);
  const cached = !options.skipCache ? readCached(ck, options.customBaseDir) : null;
  if (cached) return cached;

  const endpoint = `https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(cleanIp)}&maxAgeInDays=90`;
  const egress = evaluateEgress(endpoint, { purpose: 'general', customBaseDir: options.customBaseDir });
  if (!egress.allowed) {
    return buildEgressBlocked('abuseipdb', cleanIp, 'ip', egress.reason);
  }

  try {
    const res = await gatedFetch(
      endpoint,
      { method: 'GET', headers: { Key: key, Accept: 'application/json' } },
      { purpose: 'general', customBaseDir: options.customBaseDir, timeoutMs: options.timeoutMs ?? 8000, fetchFn: options.fetchFn }
    );
    if (!res.ok) {
      return {
        provider: 'abuseipdb',
        indicator: cleanIp,
        indicatorType: 'ip',
        status: 'error',
        summary: `AbuseIPDB returned HTTP ${res.status}.`,
        checkedAt: new Date().toISOString()
      };
    }
    const json: any = await res.json();
    const score = Number(json?.data?.abuseConfidenceScore || 0);
    const reports = Number(json?.data?.totalReports || 0);
    const status = score >= 50 ? 'hit' : reports === 0 ? 'clean' : 'unknown';
    const r: ThreatIntelLookupResult = {
      provider: 'abuseipdb',
      indicator: cleanIp,
      indicatorType: 'ip',
      status,
      maliciousCount: score >= 50 ? 1 : 0,
      suspiciousCount: score > 0 && score < 50 ? 1 : 0,
      totalEngines: 1,
      summary: `AbuseIPDB abuse confidence: ${score}% (${reports} report(s) in last 90 days).`,
      referenceUrl: `https://www.abuseipdb.com/check/${encodeURIComponent(cleanIp)}`,
      checkedAt: new Date().toISOString()
    };
    writeCached(ck, r, options.customBaseDir);
    return r;
  } catch (err: any) {
    return {
      provider: 'abuseipdb',
      indicator: cleanIp,
      indicatorType: 'ip',
      status: 'error',
      summary: `AbuseIPDB lookup failed: ${err?.message || 'network error'}`,
      checkedAt: new Date().toISOString()
    };
  }
}

export interface PackageDependencySpec {
  name: string;
  version: string;
  ecosystem?: 'npm' | 'PyPI';
}

export async function lookupPackageVulnerabilitiesOsv(
  packages: PackageDependencySpec[],
  options: ThreatIntelLookupOptions = {}
): Promise<ThreatIntelLookupResult[]> {
  const limited = packages
    .filter((p) => p.name && p.version)
    .map((p) => ({
      name: p.name.trim(),
      version: p.version.replace(/^[\^~>=<\s]+/, '').trim(),
      ecosystem: p.ecosystem || 'npm'
    }))
    .filter((p) => /^[a-zA-Z0-9@._/-]+$/.test(p.name) && /^[0-9][a-zA-Z0-9.+-]*$/.test(p.version))
    .slice(0, 60);

  if (limited.length === 0) return [];

  const osvUrl = 'https://api.osv.dev/v1/querybatch';
  const egress = evaluateEgress(osvUrl, { purpose: 'general', customBaseDir: options.customBaseDir });
  if (!egress.allowed) {
    return [buildEgressBlocked('osv', `${limited.length} packages`, 'package', egress.reason)];
  }

  try {
    const res = await gatedFetch(
      osvUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          queries: limited.map((p) => ({
            package: { name: p.name, ecosystem: p.ecosystem },
            version: p.version
          }))
        })
      },
      {
        purpose: 'general',
        customBaseDir: options.customBaseDir,
        timeoutMs: options.timeoutMs ?? 10000,
        fetchFn: options.fetchFn
      }
    );
    if (!res.ok) {
      return [
        {
          provider: 'osv',
          indicator: `${limited.length} packages`,
          indicatorType: 'package',
          status: 'error',
          summary: `OSV.dev advisory lookup returned HTTP ${res.status}.`,
          checkedAt: new Date().toISOString()
        }
      ];
    }

    const json: any = await res.json();
    const batchResults: any[] = Array.isArray(json?.results) ? json.results : [];
    const output: ThreatIntelLookupResult[] = [];
    for (let i = 0; i < limited.length; i++) {
      const pkg = limited[i];
      const vulns: any[] = Array.isArray(batchResults[i]?.vulns) ? batchResults[i].vulns : [];
      if (vulns.length > 0) {
        const ids = vulns.map((v) => String(v.id || '')).filter(Boolean).slice(0, 8);
        output.push({
          provider: 'osv',
          indicator: `${pkg.name}@${pkg.version}`,
          indicatorType: 'package',
          status: 'hit',
          maliciousCount: vulns.length,
          summary: `OSV.dev reports ${vulns.length} known advisory(s) for ${pkg.name}@${pkg.version}: ${ids.join(', ')}.`,
          rawTags: ids,
          referenceUrl: ids[0] ? `https://osv.dev/vulnerability/${encodeURIComponent(ids[0])}` : undefined,
          checkedAt: new Date().toISOString()
        });
      }
    }
    if (output.length === 0) {
      output.push({
        provider: 'osv',
        indicator: `${limited.length} npm packages`,
        indicatorType: 'package',
        status: 'clean',
        summary: `OSV.dev found 0 known vulnerability advisories across ${limited.length} checked package(s).`,
        checkedAt: new Date().toISOString()
      });
    }
    return output;
  } catch (err: any) {
    return [
      {
        provider: 'osv',
        indicator: `${limited.length} packages`,
        indicatorType: 'package',
        status: 'error',
        summary: `OSV.dev advisory lookup failed: ${err?.message || 'network error'}`,
        checkedAt: new Date().toISOString()
      }
    ];
  }
}
