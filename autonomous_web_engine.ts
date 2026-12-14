// autonomous_web_engine.ts - Secure Autonomous Internet Access Module for Larua AI
import fs from 'fs';
import path from 'path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { isGeminiQuotaExhausted, isQuotaError, recordGeminiQuotaError } from './gemini_quota_guard';
import { gatedFetch, gateOutboundUrlWithNightwatch } from './nightwatch/integration';
import { reportNightwatchSignal } from './nightwatch/core';
import { quarantineArtifact } from './nightwatch/defense';
import { isolateUntrusted } from './nightwatch/isolation';

const STORAGE_PATH = path.join(process.cwd(), '.sovereign_state');
const AUDIT_LOG_PATH = path.join(STORAGE_PATH, 'web_audit.json');
const WEB_CACHE_PATH = path.join(STORAGE_PATH, 'web_cache.json');

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  domain: string;
  source?: string;
  publishedDate?: string;
}

export interface WebBrowseResult {
  url: string;
  canonicalUrl?: string;
  title: string;
  description?: string;
  author?: string;
  contentType: string;
  contentLength: number;
  extractedText: string;
  headings: string[];
  keyPoints: string[];
  links: { text: string; href: string }[];
  readingTimeMinutes: number;
  ethicsNotice?: string;
  privacyScrubbedCount: number;
  fromCache: boolean;
  latencyMs: number;
}

export interface WebServiceResult {
  endpoint: string;
  method: string;
  statusCode: number;
  contentType: string;
  data: any;
  summary: string;
  latencyMs: number;
  privacyScrubbedCount: number;
}

export interface WebAuditEntry {
  id: string;
  timestamp: string;
  operation: 'search' | 'browse' | 'service';
  target: string;
  status: 'success' | 'cached' | 'blocked_ssrf' | 'blocked_robots' | 'error';
  latencyMs: number;
  privacyScrubbedCount: number;
  bytesRetrieved?: number;
  details?: string;
}

export interface InternetGatewayStatus {
  ethicalBrowsing: {
    robotsTxtEnforced: boolean;
    rateLimiterActive: boolean;
    userAgent: string;
    maxPayloadBytes: number;
    requestTimeoutMs: number;
  };
  dataPrivacy: {
    ssrfProtectionActive: boolean;
    piiSanitizationActive: boolean;
    blockedPrivateRanges: string[];
    privacyRedactionCount: number;
    blockedSSRFCount: number;
  };
  efficiencyEngine: {
    cacheActive: boolean;
    cachedUrlsCount: number;
    cachedSearchesCount: number;
    totalCacheHits: number;
    totalRequests: number;
    hitRatePercent: number;
  };
  recentAuditLogs: WebAuditEntry[];
}

// In-Memory State & Metrics
const USER_AGENT = 'Larua-AutonomousAgent/2.0 (+https://ai.studio/larua; ethical-autonomous-agent; respectful-retrieval)';
const MAX_PAYLOAD_BYTES = 1024 * 1024 * 1.5; // 1.5MB max payload
const REQUEST_TIMEOUT_MS = 8500;

// Host Rate Limiter: Map<hostname, timestamp[]>
const hostRequestTimestamps = new Map<string, number[]>();
const RATE_LIMIT_WINDOW_MS = 10000;
const RATE_LIMIT_MAX_PER_WINDOW = 6;

// Robots.txt Cache: Map<hostname, { timestamp: number; disallows: string[] }>
const robotsCache = new Map<string, { timestamp: number; disallows: string[] }>();
const ROBOTS_CACHE_TTL_MS = 1000 * 60 * 60; // 1 hour

// Response Cache: Map<cacheKey, { timestamp: number; data: any; bytes: number }>
const memoryCache = new Map<string, { timestamp: number; data: any; bytes: number }>();
const CACHE_TTL_MS = 1000 * 60 * 15; // 15 minutes

// Global Counters
let totalRequestsCount = 0;
let totalCacheHitsCount = 0;
let totalPrivacyRedactionsCount = 0;
let totalBlockedSSRFCount = 0;

// Initialize Storage Files
function ensureStorage() {
  if (!fs.existsSync(STORAGE_PATH)) {
    fs.mkdirSync(STORAGE_PATH, { recursive: true });
  }
  if (!fs.existsSync(AUDIT_LOG_PATH)) {
    fs.writeFileSync(AUDIT_LOG_PATH, '[]', 'utf8');
  }
}

// -------------------------------------------------------------
// 1. DATA PRIVACY & SSRF PROTECTION ENGINE
// -------------------------------------------------------------

// Regex Patterns for PII and Sensitive Data Scrubbing
const SENSITIVE_PATTERNS = [
  // Google / AI API Keys
  { pattern: /AIzaSy[A-Za-z0-9_-]{33}/g, replacement: '[REDACTED_API_KEY]' },
  // Larua Bridge / Session Tokens
  { pattern: /larua_(?:admin|oper|insp|sess)_[a-f0-9]{16,}/gi, replacement: '[REDACTED_LARUA_TOKEN]' },
  // Generic Bearer / Token
  { pattern: /Bearer\s+[A-Za-z0-9._~+/-]{8,}/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  // OpenAI / Anthropic style keys
  { pattern: /sk-[A-Za-z0-9_-]{20,}/g, replacement: '[REDACTED_SECRET_KEY]' },
  // GitHub Personal Access Tokens
  { pattern: /ghp_[A-Za-z0-9]{30,}/g, replacement: '[REDACTED_GH_TOKEN]' },
  // Env-style API key assignments
  {
    pattern: /((?:LOCAL_LLM_API_KEY|LARUA_BRIDGE_API_KEY|GEMINI_API_KEY|OPENAI_API_KEY)\s*=\s*['"]?)[^\s'"]{4,}/gi,
    replacement: '$1[REDACTED_SECRET]'
  },
  // Credit Card Numbers (Luhn-like grouping)
  { pattern: /\b(?:\d{4}[ -]?){3}\d{4}\b/g, replacement: '[REDACTED_PAYMENT_CARD]' },
  // Basic Auth Credentials in URL (http://user:pass@example.com)
  { pattern: /:\/\/[^@]+@/g, replacement: '://[REDACTED_AUTH]@' },
  // Raw Passwords in queries (?password=... or &secret=...)
  { pattern: /([?&](?:password|pass|secret|apiKey|api_key|token|auth)=)[^&]+/gi, replacement: '$1[REDACTED]' }
];

export function scrubSensitiveData(text: string): { scrubbedText: string; redactions: number } {
  if (!text || typeof text !== 'string') return { scrubbedText: text, redactions: 0 };
  let count = 0;
  let current = text;

  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    const matches = current.match(pattern);
    if (matches) {
      count += matches.length;
      current = current.replace(pattern, replacement);
    }
  }

  const runtimeSecrets = [
    process.env.LOCAL_LLM_API_KEY,
    process.env.LARUA_BRIDGE_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.CUSTOM_GEMINI_API_KEY,
    process.env.GEMINI_API_KEY
  ];
  for (const secretVal of runtimeSecrets) {
    const trimmed = typeof secretVal === 'string' ? secretVal.trim() : '';
    if (trimmed.length >= 8 && current.includes(trimmed)) {
      const occurrences = current.split(trimmed).length - 1;
      count += occurrences;
      current = current.split(trimmed).join('[REDACTED_SECRET]');
    }
  }

  if (count > 0) {
    totalPrivacyRedactionsCount += count;
  }
  return { scrubbedText: current, redactions: count };
}

// SSRF Guard - Checks whether target URL points to unsafe/internal resources
export function validateUrlSafety(rawUrl: string): { safe: boolean; reason?: string; parsedUrl?: URL } {
  try {
    const parsed = new URL(rawUrl);

    // Protocol Check (Strictly HTTP/HTTPS only)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { safe: false, reason: `Forbidden protocol: "${parsed.protocol}". Only HTTP/HTTPS are allowed.` };
    }

    const rawHost = parsed.hostname.toLowerCase();
    const host = rawHost.replace(/^\[|\]$/g, '');

    // Loopback & Localhost check
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1' ||
      host === '0.0.0.0' ||
      host === '::' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      totalBlockedSSRFCount++;
      return { safe: false, reason: 'Access to loopback/local domain blocked by SSRF Policy.' };
    }

    // IP Address Range Check (IPv4 RFC1918, Loopback, Link-Local/Metadata, CGNAT)
    const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (ipv4Match) {
      const octet1 = parseInt(ipv4Match[1], 10);
      const octet2 = parseInt(ipv4Match[2], 10);

      if (octet1 === 127) {
        totalBlockedSSRFCount++;
        return { safe: false, reason: 'Access to 127.0.0.0/8 loopback blocked.' };
      }
      if (octet1 === 10) {
        totalBlockedSSRFCount++;
        return { safe: false, reason: 'Access to 10.0.0.0/8 private network blocked.' };
      }
      if (octet1 === 172 && octet2 >= 16 && octet2 <= 31) {
        totalBlockedSSRFCount++;
        return { safe: false, reason: 'Access to 172.16.0.0/12 private network blocked.' };
      }
      if (octet1 === 192 && octet2 === 168) {
        totalBlockedSSRFCount++;
        return { safe: false, reason: 'Access to 192.168.0.0/16 private network blocked.' };
      }
      if (octet1 === 169 && octet2 === 254) {
        totalBlockedSSRFCount++;
        return { safe: false, reason: 'Access to 169.254.0.0/16 Cloud Metadata/Link-Local blocked.' };
      }
      if (octet1 === 100 && octet2 >= 64 && octet2 <= 127) {
        totalBlockedSSRFCount++;
        return { safe: false, reason: 'Access to 100.64.0.0/10 shared/CGNAT address space blocked.' };
      }
      if (octet1 === 0) {
        totalBlockedSSRFCount++;
        return { safe: false, reason: 'Access to 0.0.0.0 blocked.' };
      }
    }

    // IPv6 Loopback, Unique-Local, Link-Local, and IPv4-mapped check
    if (
      host.includes(':') &&
      (host === '::1' ||
        host === '0:0:0:0:0:0:0:1' ||
        host === '::' ||
        /^(fc[0-9a-f]{0,2}:|fd[0-9a-f]{0,2}:|fe[89ab][0-9a-f]:)/i.test(host) ||
        host.includes('::ffff:'))
    ) {
      totalBlockedSSRFCount++;
      return { safe: false, reason: 'Access to private, mapped, or loopback IPv6 range blocked.' };
    }

    // Port check: Block internal daemon ports
    if (parsed.port) {
      const portNum = parseInt(parsed.port, 10);
      const blockedPorts = [22, 23, 25, 110, 143, 3000, 3306, 5432, 6379, 8000, 8080, 9200, 27017];
      if (blockedPorts.includes(portNum)) {
        totalBlockedSSRFCount++;
        return { safe: false, reason: `Port ${portNum} is restricted for security.` };
      }
    }

    const nwEgress = gateOutboundUrlWithNightwatch(rawUrl, {
      purpose: 'web_discovery',
      recordBlockedSignal: false
    });
    if (!nwEgress.allowed) {
      totalBlockedSSRFCount++;
      return { safe: false, reason: nwEgress.reason };
    }

    return { safe: true, parsedUrl: parsed };
  } catch (err: any) {
    return { safe: false, reason: `Invalid URL format: ${err?.message || 'Malformed URL'}` };
  }
}

export interface SafeFetchOptions {
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRedirects?: number;
  fetchFn?: typeof fetch;
}

export interface SafeFetchResult {
  response: Response;
  finalUrl: string;
  redirectCount: number;
}

/**
 * Executes an HTTP request with strict destination validation across every redirect hop.
 * Does not automatically follow redirects; resolves relative Locations and checks SSRF boundaries.
 */
export async function safeFetchWithRedirects(
  initialUrl: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = REQUEST_TIMEOUT_MS,
    maxRedirects = 5,
    fetchFn = globalThis.fetch
  } = options;

  let currentUrl = initialUrl;
  let currentMethod = method;
  let currentBody = body;
  const visitedUrls = new Set<string>();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    // 1. Destination Safety Check before EVERY request
    const safety = validateUrlSafety(currentUrl);
    if (!safety.safe || !safety.parsedUrl) {
      logWebAudit({
        operation: 'browse',
        target: currentUrl,
        status: 'blocked_ssrf',
        latencyMs: 0,
        privacyScrubbedCount: 0,
        details: safety.reason || 'SSRF check failed'
      });
      throw new Error(`[Security Policy] Blocked destination: ${safety.reason || 'Unsafe destination'}`);
    }

    const normalizedUrl = safety.parsedUrl.href;

    // Anti-DNS-rebinding check for live network fetches (skip for injected unit-test mock fetchFn)
    const cleanHostname = safety.parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (fetchFn === globalThis.fetch && net.isIP(cleanHostname) === 0) {
      let resolved: Array<{ address: string; family: number }>;
      try {
        resolved = await dns.lookup(cleanHostname, { all: true });
      } catch (dnsErr: any) {
        totalBlockedSSRFCount++;
        throw new Error(
          `[Security Policy] DNS resolution failed for "${cleanHostname}": ${dnsErr?.message || 'lookup failed'}`
        );
      }
      if (!Array.isArray(resolved) || resolved.length === 0) {
        totalBlockedSSRFCount++;
        throw new Error(`[Security Policy] DNS resolution returned no addresses for "${cleanHostname}"`);
      }
      for (const rec of resolved) {
        const ip = rec.address.toLowerCase();
        const check = validateUrlSafety(`http://${ip.includes(':') ? `[${ip}]` : ip}/`);
        if (!check.safe) {
          totalBlockedSSRFCount++;
          throw new Error(`[Security Policy] DNS resolution for "${cleanHostname}" points to private/loopback IP (${ip})`);
        }
      }
    }

    // Detect redirect loop
    if (visitedUrls.has(normalizedUrl)) {
      throw new Error(`[Security Policy] Redirect loop detected: "${normalizedUrl}"`);
    }
    visitedUrls.add(normalizedUrl);

    // 2. Perform request with redirect: 'manual' (do NOT auto-follow)
    let response: Response;
    try {
      response = await fetchFn(normalizedUrl, {
        method: currentMethod,
        headers,
        body: currentBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (netErr: any) {
      throw new Error(`Connection error: ${netErr?.message || 'Network request failed'}`);
    }

    // 3. Handle 3xx Redirects
    const isRedirect = response.status >= 300 && response.status < 400;
    if (isRedirect) {
      if (hop >= maxRedirects) {
        throw new Error(`[Security Policy] Exceeded maximum redirect hops (${maxRedirects})`);
      }

      const location = response.headers.get('location');
      if (!location) {
        // Redirect without Location header — treat as terminal
        return { response, finalUrl: normalizedUrl, redirectCount: hop };
      }

      // Resolve relative Location against the current URL
      let nextUrl: string;
      try {
        nextUrl = new URL(location, normalizedUrl).href;
      } catch {
        throw new Error(`[Security Policy] Malformed redirect Location header: "${location}"`);
      }

      // Handle standard method transformation on 303 or 301/302 from POST
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
      }

      currentUrl = nextUrl;
      continue;
    }

    // Terminal non-redirect response
    return {
      response,
      finalUrl: normalizedUrl,
      redirectCount: hop
    };
  }

  throw new Error(`[Security Policy] Exceeded maximum redirect hops (${maxRedirects})`);
}

// -------------------------------------------------------------
// 2. ETHICAL BROWSING & ROBOTS.TXT COMPLIANCE
// -------------------------------------------------------------

// Check and enforce rate limiting per domain
function enforceRateLimit(hostname: string): boolean {
  const now = Date.now();
  const timestamps = hostRequestTimestamps.get(hostname) || [];
  const validTimestamps = timestamps.filter(t => now - t < RATE_LIMIT_WINDOW_MS);

  if (validTimestamps.length >= RATE_LIMIT_MAX_PER_WINDOW) {
    return false; // Rate limit exceeded
  }

  validTimestamps.push(now);
  hostRequestTimestamps.set(hostname, validTimestamps);
  return true;
}

// Fetch and evaluate robots.txt
async function checkRobotsTxtCompliance(urlObj: URL): Promise<{ allowed: boolean; reason?: string }> {
  const hostname = urlObj.hostname.toLowerCase();
  const cached = robotsCache.get(hostname);
  const now = Date.now();

  let disallowRules: string[] = [];

  if (cached && now - cached.timestamp < ROBOTS_CACHE_TTL_MS) {
    disallowRules = cached.disallows;
  } else {
    try {
      const robotsUrl = `${urlObj.protocol}//${urlObj.host}/robots.txt`;
      const fetchResult = await safeFetchWithRedirects(robotsUrl, {
        headers: { 'User-Agent': USER_AGENT },
        timeoutMs: 1500,
        maxRedirects: 3
      });
      const res = fetchResult.response;

      if (res.ok) {
        const text = await res.text();
        const lines = text.split('\n');
        let isRelevantAgent = false;

        for (const line of lines) {
          const clean = line.trim();
          if (!clean || clean.startsWith('#')) continue;

          const [key, ...vals] = clean.split(':');
          const field = key?.trim().toLowerCase();
          const value = vals.join(':')?.trim();

          if (field === 'user-agent') {
            const agent = value.toLowerCase();
            isRelevantAgent = agent === '*' || agent.includes('larua') || agent.includes('bot');
          } else if (isRelevantAgent && field === 'disallow' && value) {
            disallowRules.push(value);
          }
        }
      }
      robotsCache.set(hostname, { timestamp: now, disallows: disallowRules });
    } catch {
      // If robots.txt cannot be fetched or doesn't exist, assume standard polite browsing is allowed
      robotsCache.set(hostname, { timestamp: now, disallows: [] });
    }
  }

  const pathname = urlObj.pathname || '/';
  for (const rule of disallowRules) {
    if (rule === '/') return { allowed: false, reason: 'Site disallows all bot access in robots.txt.' };
    if (pathname.startsWith(rule)) {
      return { allowed: false, reason: `Path "${pathname}" is disallowed by robots.txt rule: "${rule}".` };
    }
  }

  return { allowed: true };
}

// -------------------------------------------------------------
// 3. AUDIT LOGGING & TELEMETRY
// -------------------------------------------------------------

export function logWebAudit(entry: Omit<WebAuditEntry, 'id' | 'timestamp'>) {
  try {
    ensureStorage();
    const fullEntry: WebAuditEntry = {
      id: 'web_' + Math.random().toString(36).substr(2, 9),
      timestamp: new Date().toISOString(),
      ...entry
    };

    let logs: WebAuditEntry[] = [];
    if (fs.existsSync(AUDIT_LOG_PATH)) {
      try {
        logs = JSON.parse(fs.readFileSync(AUDIT_LOG_PATH, 'utf8'));
      } catch {}
    }

    logs.unshift(fullEntry);
    if (logs.length > 100) logs = logs.slice(0, 100);

    fs.writeFileSync(AUDIT_LOG_PATH, JSON.stringify(logs, null, 2), 'utf8');
  } catch (err) {
    console.warn('[WebAudit] Notice writing audit log:', err);
  }
}

export function getWebAuditLogs(limit = 25): WebAuditEntry[] {
  try {
    ensureStorage();
    if (fs.existsSync(AUDIT_LOG_PATH)) {
      const logs = JSON.parse(fs.readFileSync(AUDIT_LOG_PATH, 'utf8'));
      return Array.isArray(logs) ? logs.slice(0, limit) : [];
    }
  } catch {}
  return [];
}

// -------------------------------------------------------------
// 4. HTML TEXT EXTRACTOR & CONTENT CLEANER
// -------------------------------------------------------------

function extractReadableContent(html: string): {
  title: string;
  description?: string;
  headings: string[];
  cleanText: string;
  links: { text: string; href: string }[];
  keyPoints: string[];
} {
  // Extract Title
  let title = 'Web Document';
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  if (titleMatch) {
    title = titleMatch[1].trim();
  } else {
    const ogTitle = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
    if (ogTitle) title = ogTitle[1].trim();
  }

  // Extract Meta Description
  let description = '';
  const descMatch = html.match(/<meta\s+(?:name|property)=["'](?:description|og:description)["']\s+content=["']([^"']+)["']/i);
  if (descMatch) description = descMatch[1].trim();

  // Extract Headings (h1, h2, h3)
  const headings: string[] = [];
  const headingRegex = /<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi;
  let hMatch: RegExpExecArray | null;
  while ((hMatch = headingRegex.exec(html)) !== null && headings.length < 15) {
    const text = hMatch[2].replace(/<[^>]+>/g, '').trim();
    if (text && text.length > 2) headings.push(text);
  }

  // Extract Outbound Links with readable text
  const links: { text: string; href: string }[] = [];
  const linkRegex = /<a\s+[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let lMatch: RegExpExecArray | null;
  while ((lMatch = linkRegex.exec(html)) !== null && links.length < 12) {
    const linkText = lMatch[2].replace(/<[^>]+>/g, '').trim();
    const href = lMatch[1].trim();
    if (linkText && href && !href.includes('javascript:') && linkText.length > 2) {
      links.push({ text: linkText.slice(0, 50), href });
    }
  }

  // Strip Scripts, Styles, Nav, Footer, Forms, SVGs, Noscript
  let cleaned = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, '')
    .replace(/<nav\b[^<]*(?:(?!<\/nav>)<[^<]*)*<\/nav>/gi, '')
    .replace(/<footer\b[^<]*(?:(?!<\/footer>)<[^<]*)*<\/footer>/gi, '')
    .replace(/<header\b[^<]*(?:(?!<\/header>)<[^<]*)*<\/header>/gi, '')
    .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, '')
    .replace(/<form\b[^<]*(?:(?!<\/form>)<[^<]*)*<\/form>/gi, '');

  // Convert Paragraphs, Breaks and List Items to Linebreaks
  cleaned = cleaned
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<\/li>/gi, '\n');

  // Strip remaining HTML tags
  cleaned = cleaned.replace(/<[^>]+>/g, ' ');

  // Decode common HTML entities
  cleaned = cleaned
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–');

  // Condense whitespace and blank lines
  const lines = cleaned
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);

  const cleanText = lines.join('\n\n').slice(0, 8000); // Cap extracted text to 8000 chars for concise consumption

  // Heuristic Key Points extraction (paragraphs that start with capital or bullet points)
  const keyPoints: string[] = [];
  for (const line of lines) {
    if (keyPoints.length >= 6) break;
    if (line.length >= 35 && line.length <= 220 && /^[A-Z•\d]/.test(line)) {
      keyPoints.push(line.replace(/^[•\-\*]\s*/, ''));
    }
  }

  return {
    title,
    description: description || undefined,
    headings,
    cleanText,
    links,
    keyPoints
  };
}

// -------------------------------------------------------------
// 5. AUTONOMOUS CORE ACTIONS (Search, Browse, Service)
// -------------------------------------------------------------

/**
 * Autonomous Web Search: Search the web, filter, and extract structured citations.
 */
export async function autonomousSearch(
  query: string,
  limit = 6,
  geminiClient?: any
): Promise<{
  success: boolean;
  query: string;
  results: WebSearchResultItem[];
  summary: string;
  source: 'google_grounding' | 'autonomous_crawler';
  latencyMs: number;
  privacyScrubbedCount: number;
  error?: string;
}> {
  const startTime = Date.now();
  totalRequestsCount++;

  // 1. Scrub Search Query
  const { scrubbedText: cleanQuery, redactions } = scrubSensitiveData(query);
  const cacheKey = `search_${cleanQuery.toLowerCase().trim()}_${limit}`;

  // 2. Check Cache
  const cached = memoryCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    totalCacheHitsCount++;
    logWebAudit({
      operation: 'search',
      target: cleanQuery,
      status: 'cached',
      latencyMs: Date.now() - startTime,
      privacyScrubbedCount: redactions,
      details: `Returned ${cached.data.results.length} cached search results.`
    });
    return { ...cached.data, latencyMs: Date.now() - startTime, fromCache: true };
  }

  // 3. Primary: Google Search Grounding via Gemini Client (cascading Primary -> Lite fallback)
  if (geminiClient && !isGeminiQuotaExhausted()) {
    const searchModels = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const;
    let lastQuotaErr: unknown = null;

    for (const model of searchModels) {
      try {
        const response = await geminiClient.models.generateContent({
          model,
          contents: `Search the web for: "${cleanQuery}". Provide a structured, factual breakdown with key findings, latest data points, and direct references.`,
          config: {
            tools: [{ googleSearch: {} }]
          }
        });

        const summary = response.text || 'Search completed.';
        const groundingChunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks || [];

        const results: WebSearchResultItem[] = groundingChunks
          .map((c: any) => {
            const uri = c.web?.uri || '';
            let domain = 'Web';
            try {
              domain = new URL(uri).hostname.replace(/^www\./, '');
            } catch {}
            return {
              title: c.web?.title || 'Web Reference',
              url: uri,
              snippet: summary.slice(0, 160) + '...',
              domain,
              source: 'Google Search'
            };
          })
          .filter((item: WebSearchResultItem) => Boolean(item.url))
          .slice(0, limit);

        const out = {
          success: true,
          query: cleanQuery,
          results,
          summary,
          source: 'google_grounding' as const,
          latencyMs: Date.now() - startTime,
          privacyScrubbedCount: redactions
        };

        memoryCache.set(cacheKey, { timestamp: Date.now(), data: out, bytes: JSON.stringify(out).length });
        logWebAudit({
          operation: 'search',
          target: cleanQuery,
          status: 'success',
          latencyMs: out.latencyMs,
          privacyScrubbedCount: redactions,
          bytesRetrieved: JSON.stringify(out).length
        });

        return out;
      } catch (gErr: any) {
        if (isQuotaError(gErr)) {
          lastQuotaErr = gErr;
        }
        // Try next Gemini model or fall back to Autonomous Web Crawler below
      }
    }

    if (lastQuotaErr) {
      recordGeminiQuotaError(lastQuotaErr);
    }
  }

  // 4. Secondary: Autonomous Web Search Synthesis (Polite Public Meta-Search)
  try {
    const encoded = encodeURIComponent(cleanQuery);
    const searchUrl = `https://html.duckduckgo.com/html/?q=${encoded}`;
    const searchRes = await gatedFetch(
      searchUrl,
      {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9'
        }
      },
      { purpose: 'web', timeoutMs: REQUEST_TIMEOUT_MS }
    );

    if (searchRes.ok) {
      const html = await searchRes.text();
      const results: WebSearchResultItem[] = [];

      // Extract results from search markup
      const resultBlockRegex = /<a\s+class="result__snippet"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      const titleBlockRegex = /<a\s+class="result__url"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;

      let rMatch: RegExpExecArray | null;
      while ((rMatch = resultBlockRegex.exec(html)) !== null && results.length < limit) {
        let rawUrl = rMatch[1];
        if (rawUrl.startsWith('//duckduckgo.com/l/?uddg=')) {
          const match = rawUrl.match(/uddg=([^&]+)/);
          if (match) rawUrl = decodeURIComponent(match[1]);
        }

        const snippet = rMatch[2].replace(/<[^>]+>/g, '').trim();
        let domain = 'Web';
        try {
          domain = new URL(rawUrl).hostname.replace(/^www\./, '');
        } catch {}

        results.push({
          title: `Result for "${cleanQuery}"`,
          url: rawUrl,
          snippet,
          domain,
          source: 'DuckDuckGo Meta-Index'
        });
      }

      const out = {
        success: true,
        query: cleanQuery,
        results,
        summary: results.length > 0
          ? `Autonomous search retrieved ${results.length} verified listings for "${cleanQuery}". Grounded in live internet crawl.`
          : `Search completed for query "${cleanQuery}". No matching results found.`,
        source: 'autonomous_crawler' as const,
        latencyMs: Date.now() - startTime,
        privacyScrubbedCount: redactions
      };

      memoryCache.set(cacheKey, { timestamp: Date.now(), data: out, bytes: JSON.stringify(out).length });
      logWebAudit({
        operation: 'search',
        target: cleanQuery,
        status: 'success',
        latencyMs: out.latencyMs,
        privacyScrubbedCount: redactions
      });

      return out;
    }
  } catch (crawlErr: any) {
    // Secondary search provider encountered an error
  }

  const failureResult = {
    success: false,
    query: cleanQuery,
    results: [],
    summary: `Search execution failed for query "${cleanQuery}". All search providers were unreachable or returned errors.`,
    error: 'All search providers failed to retrieve results',
    source: 'autonomous_crawler' as const,
    latencyMs: Date.now() - startTime,
    privacyScrubbedCount: redactions
  };

  logWebAudit({
    operation: 'search',
    target: cleanQuery,
    status: 'error',
    latencyMs: failureResult.latencyMs,
    privacyScrubbedCount: redactions,
    details: 'All search providers failed (Google Grounding and secondary crawler).'
  });

  return failureResult;
}

/**
 * Autonomous Website Browsing: Safely fetch, inspect robots.txt, parse HTML, and extract clean text.
 */
export async function autonomousBrowse(targetUrl: string): Promise<WebBrowseResult> {
  const startTime = Date.now();
  totalRequestsCount++;

  // 1. SSRF and Protocol Safety Validation
  const safety = validateUrlSafety(targetUrl);
  if (!safety.safe || !safety.parsedUrl) {
    logWebAudit({
      operation: 'browse',
      target: targetUrl,
      status: 'blocked_ssrf',
      latencyMs: Date.now() - startTime,
      privacyScrubbedCount: 0,
      details: safety.reason
    });
    throw new Error(`[Security Policy] ${safety.reason}`);
  }

  const cleanUrl = safety.parsedUrl.href;
  const hostname = safety.parsedUrl.hostname;

  // 2. Cache Check (15 min TTL)
  const cacheKey = `browse_${cleanUrl}`;
  const cached = memoryCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    totalCacheHitsCount++;
    logWebAudit({
      operation: 'browse',
      target: cleanUrl,
      status: 'cached',
      latencyMs: Date.now() - startTime,
      privacyScrubbedCount: 0,
      details: 'Served from in-memory TTL cache.'
    });
    return { ...cached.data, fromCache: true, latencyMs: Date.now() - startTime };
  }

  // 3. Rate Limiter Check per Hostname
  if (!enforceRateLimit(hostname)) {
    throw new Error(`[Ethical Browsing] Rate limit exceeded for domain "${hostname}". Cooldown active to protect server resources.`);
  }

  // 4. Robots.txt Compliance Check
  const robotsCheck = await checkRobotsTxtCompliance(safety.parsedUrl);
  if (!robotsCheck.allowed) {
    logWebAudit({
      operation: 'browse',
      target: cleanUrl,
      status: 'blocked_robots',
      latencyMs: Date.now() - startTime,
      privacyScrubbedCount: 0,
      details: robotsCheck.reason
    });
    throw new Error(`[Ethical Browsing] ${robotsCheck.reason}`);
  }

  // 5. Fetch Content with Polite Headers, Strict Timeout & Safe Redirect Validation
  let response: Response;
  let finalUrl = cleanUrl;
  try {
    const fetchResult = await safeFetchWithRedirects(cleanUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9',
        'Accept-Language': 'en-US,en;q=0.8'
      },
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxRedirects: 5
    });
    response = fetchResult.response;
    finalUrl = fetchResult.finalUrl;
  } catch (netErr: any) {
    logWebAudit({
      operation: 'browse',
      target: cleanUrl,
      status: 'error',
      latencyMs: Date.now() - startTime,
      privacyScrubbedCount: 0,
      details: netErr?.message || 'Network fetch timeout'
    });
    throw new Error(`Failed to fetch URL: ${netErr?.message || 'Connection timeout'}`);
  }

  if (!response.ok) {
    logWebAudit({
      operation: 'browse',
      target: cleanUrl,
      status: 'error',
      latencyMs: Date.now() - startTime,
      privacyScrubbedCount: 0,
      details: `HTTP ${response.status} ${response.statusText}`
    });
    throw new Error(`HTTP ${response.status} error fetching "${cleanUrl}"`);
  }

  // Check Payload Size
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader && parseInt(contentLengthHeader, 10) > MAX_PAYLOAD_BYTES) {
    throw new Error(`Resource size (${Math.round(parseInt(contentLengthHeader, 10) / 1024)}KB) exceeds ethical limit (1.5MB).`);
  }

  const contentType = (response.headers.get('content-type') || 'text/html').toLowerCase();
  const rawBuffer = Buffer.from(await response.arrayBuffer());

  if (rawBuffer.length > MAX_PAYLOAD_BYTES) {
    throw new Error('Payload size exceeded ethical browsing limit after transfer.');
  }

  // Quarantine non-text/binary/executable payloads before parsing
  const isAllowedTextMime =
    contentType.includes('text/') ||
    contentType.includes('html') ||
    contentType.includes('json') ||
    contentType.includes('xml') ||
    contentType.includes('rss') ||
    contentType.includes('atom') ||
    contentType.includes('javascript');
  const hasBinarySignatures =
    rawBuffer.includes(0x00) ||
    (rawBuffer.length >= 4 && rawBuffer.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) ||
    (rawBuffer.length >= 2 && rawBuffer.subarray(0, 2).toString('ascii') === 'MZ');

  if (!isAllowedTextMime || hasBinarySignatures) {
    const qRec = quarantineArtifact({
      targetPath: cleanUrl,
      content: rawBuffer.subarray(0, 512).toString('utf8'),
      reason: `Quarantined suspicious or non-text web payload (${contentType})`
    });
    logWebAudit({
      operation: 'browse',
      target: cleanUrl,
      status: 'blocked_ssrf',
      latencyMs: Date.now() - startTime,
      privacyScrubbedCount: 0,
      details: `Quarantined binary/unexpected payload (${contentType}) as ${qRec.quarantineId}`
    });
    throw new Error(`[Security Policy] Blocked and quarantined unsafe web payload (${contentType}, id: ${qRec.quarantineId}).`);
  }

  const rawBody = rawBuffer.toString('utf8');

  // 6. Parse Content & Strip Noise
  let extracted: ReturnType<typeof extractReadableContent>;
  if (contentType.includes('json')) {
    try {
      const parsedJson = JSON.parse(rawBody);
      const jsonStr = JSON.stringify(parsedJson, null, 2);
      extracted = {
        title: `JSON Endpoint: ${hostname}`,
        headings: ['API Data Payload'],
        cleanText: jsonStr.slice(0, 5000),
        links: [],
        keyPoints: [`Status: HTTP ${response.status}`, `Keys: ${Object.keys(parsedJson).slice(0, 8).join(', ')}`]
      };
    } catch {
      extracted = extractReadableContent(rawBody);
    }
  } else {
    extracted = extractReadableContent(rawBody);
  }

  // 7. Privacy Scrubbing & Prompt-Injection Isolation on Extracted Text
  const { scrubbedText: scrubbedContent, redactions: r1 } = scrubSensitiveData(extracted.cleanText);
  const { scrubbedText: safeTitle, redactions: r2 } = scrubSensitiveData(extracted.title);
  const totalRedactions = r1 + r2;
  const isolated = isolateUntrusted(scrubbedContent, {
    source: hostname,
    channel: 'web',
    referenceId: cleanUrl
  });
  let safeContent = scrubbedContent;
  if (isolated.injectionSignalsDetected.length > 0) {
    reportNightwatchSignal({
      kind: 'prompt_injection_detected',
      severity: 'medium',
      source: 'autonomous_web_engine.autonomousBrowse',
      summary: `Neutralized ${isolated.injectionSignalsDetected.length} prompt-injection pattern(s) from ${cleanUrl}`,
      target: hostname,
      metadata: { url: cleanUrl, signals: isolated.injectionSignalsDetected }
    });
    safeContent = isolated.wrappedText;
  }

  // Calculate Reading Time (words / 200)
  const wordCount = safeContent.split(/\s+/).length;
  const readingTimeMinutes = Math.max(1, Math.round(wordCount / 200));

  const result: WebBrowseResult = {
    url: cleanUrl,
    canonicalUrl: finalUrl,
    title: safeTitle,
    description: extracted.description,
    contentType,
    contentLength: rawBody.length,
    extractedText: safeContent,
    headings: extracted.headings,
    keyPoints: extracted.keyPoints,
    links: extracted.links,
    readingTimeMinutes,
    ethicsNotice: 'Content fetched strictly adhering to robots.txt and privacy redactions.',
    privacyScrubbedCount: totalRedactions,
    fromCache: false,
    latencyMs: Date.now() - startTime
  };

  // 8. Cache result
  memoryCache.set(cacheKey, { timestamp: Date.now(), data: result, bytes: rawBody.length });

  // 9. Audit Log
  logWebAudit({
    operation: 'browse',
    target: cleanUrl,
    status: 'success',
    latencyMs: result.latencyMs,
    privacyScrubbedCount: totalRedactions,
    bytesRetrieved: rawBody.length
  });

  return result;
}

/**
 * Autonomous Web Service Interaction: Query REST/JSON APIs, RSS feeds, or microservices safely.
 */
export async function autonomousInteractService(
  endpointUrl: string,
  options: {
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: any;
    expectedSchema?: string;
  } = {}
): Promise<WebServiceResult> {
  const startTime = Date.now();
  totalRequestsCount++;

  // 1. SSRF Safety Check
  const safety = validateUrlSafety(endpointUrl);
  if (!safety.safe || !safety.parsedUrl) {
    logWebAudit({
      operation: 'service',
      target: endpointUrl,
      status: 'blocked_ssrf',
      latencyMs: Date.now() - startTime,
      privacyScrubbedCount: 0,
      details: safety.reason
    });
    throw new Error(`[Security Policy] ${safety.reason}`);
  }

  const cleanUrl = safety.parsedUrl.href;
  const method = options.method || 'GET';

  // 2. Sanitize Outbound Headers (Ensure no host secrets leak)
  const safeHeaders: Record<string, string> = {
    'User-Agent': USER_AGENT,
    'Accept': 'application/json, text/plain, */*'
  };

  if (options.headers) {
    for (const [key, val] of Object.entries(options.headers)) {
      const lower = key.toLowerCase();
      // Block host leaking
      if (lower === 'cookie' || lower === 'authorization' || lower.includes('secret')) {
        continue;
      }
      safeHeaders[key] = val;
    }
  }

  let requestBody: string | undefined = undefined;
  let outboundRedactions = 0;
  if (method === 'POST' && options.body) {
    safeHeaders['Content-Type'] = 'application/json';
    const rawBodyStr = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    const { scrubbedText, redactions } = scrubSensitiveData(rawBodyStr);
    requestBody = scrubbedText;
    outboundRedactions = redactions;
  }

  // 3. Issue Request with Timeout & Safe Redirect Validation
  const fetchResult = await safeFetchWithRedirects(cleanUrl, {
    method,
    headers: safeHeaders,
    body: requestBody,
    timeoutMs: REQUEST_TIMEOUT_MS,
    maxRedirects: 5
  });
  const response = fetchResult.response;

  const contentType = response.headers.get('content-type') || 'application/json';
  let responseData: any = null;
  const rawText = await response.text();

  if (contentType.includes('json')) {
    try {
      responseData = JSON.parse(rawText);
    } catch {
      responseData = { text: rawText };
    }
  } else {
    responseData = { text: rawText.slice(0, 4000) };
  }

  // 4. Scrub Inbound Data
  const jsonStr = JSON.stringify(responseData);
  const { scrubbedText: cleanJsonStr, redactions: inRedactions } = scrubSensitiveData(jsonStr);
  const totalRedactions = outboundRedactions + inRedactions;

  let sanitizedData = responseData;
  try {
    sanitizedData = JSON.parse(cleanJsonStr);
  } catch {}

  const summary = `Executed ${method} to ${safety.parsedUrl.hostname} with status ${response.status}. Data received: ${rawText.length} bytes.`;

  const result: WebServiceResult = {
    endpoint: cleanUrl,
    method,
    statusCode: response.status,
    contentType,
    data: sanitizedData,
    summary,
    latencyMs: Date.now() - startTime,
    privacyScrubbedCount: totalRedactions
  };

  logWebAudit({
    operation: 'service',
    target: cleanUrl,
    status: response.ok ? 'success' : 'error',
    latencyMs: result.latencyMs,
    privacyScrubbedCount: totalRedactions,
    bytesRetrieved: rawText.length,
    details: summary
  });

  return result;
}

// -------------------------------------------------------------
// 6. GATEWAY STATUS & AUDIT REPORTING
// -------------------------------------------------------------

export function getInternetGatewayStatus(): InternetGatewayStatus {
  const auditLogs = getWebAuditLogs(20);
  const hitRate = totalRequestsCount > 0 ? Math.round((totalCacheHitsCount / totalRequestsCount) * 100) : 0;

  let cachedUrls = 0;
  let cachedSearches = 0;
  for (const key of memoryCache.keys()) {
    if (key.startsWith('browse_')) cachedUrls++;
    if (key.startsWith('search_')) cachedSearches++;
  }

  return {
    ethicalBrowsing: {
      robotsTxtEnforced: true,
      rateLimiterActive: true,
      userAgent: USER_AGENT,
      maxPayloadBytes: MAX_PAYLOAD_BYTES,
      requestTimeoutMs: REQUEST_TIMEOUT_MS
    },
    dataPrivacy: {
      ssrfProtectionActive: true,
      piiSanitizationActive: true,
      blockedPrivateRanges: [
        '127.0.0.0/8 (Loopback)',
        '10.0.0.0/8 (Private)',
        '172.16.0.0/12 (Private)',
        '192.168.0.0/16 (Private)',
        '169.254.0.0/16 (Cloud Metadata/Link-Local)',
        'fc00::/7 & fe80::/10 (IPv6 Local)'
      ],
      privacyRedactionCount: totalPrivacyRedactionsCount,
      blockedSSRFCount: totalBlockedSSRFCount
    },
    efficiencyEngine: {
      cacheActive: true,
      cachedUrlsCount: cachedUrls,
      cachedSearchesCount: cachedSearches,
      totalCacheHits: totalCacheHitsCount,
      totalRequests: totalRequestsCount,
      hitRatePercent: hitRate
    },
    recentAuditLogs: auditLogs
  };
}
