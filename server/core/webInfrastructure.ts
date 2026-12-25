// server/core/webInfrastructure.ts
// Persistent internet access infrastructure for LARUA AI.
// Completely independent of Gmail / Google OAuth sessions:
//   - Intelligent retry with exponential backoff, jitter, and Retry-After handling
//   - Per-provider health tracking with cooldown & automatic half-open recovery
//   - Untrusted external content fencing (prompt-injection isolation via Nightwatch)
//   - Lightweight background connectivity monitor persisted across restarts

import { gatedFetch } from '../../nightwatch/integration';
import { isolateUntrusted } from '../../nightwatch/isolation';
import { reportNightwatchSignal } from '../../nightwatch/core';
import { createJsonStateStore } from './stateStore';

export type WebProviderId =
  | 'google_grounding'
  | 'duckduckgo_html'
  | 'bing_web'
  | 'wikipedia_api'
  | 'duckduckgo_instant';

export type WebConnectivityStatus = 'online' | 'degraded' | 'offline' | 'unknown';
export type ProviderHealthStatus = 'healthy' | 'degraded' | 'cooldown' | 'unknown';

export interface WebProviderHealth {
  id: WebProviderId;
  status: ProviderHealthStatus;
  consecutiveFailures: number;
  totalSuccesses: number;
  totalFailures: number;
  lastLatencyMs: number | null;
  lastStatusCode: number | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  cooldownUntilMs: number | null;
}

export interface WebRetryStats {
  totalAttempts: number;
  totalRetries: number;
  recoveredAfterRetry: number;
  exhaustedRetries: number;
}

export interface InternetInfraHealth {
  status: WebConnectivityStatus;
  independentOfGmail: true;
  monitorActive: boolean;
  lastCheckedAt: string | null;
  lastOnlineAt: string | null;
  lastLatencyMs: number | null;
  lastProbeTarget: string | null;
  lastError: string | null;
  consecutiveProbeFailures: number;
  retryStats: WebRetryStats;
  providers: Record<WebProviderId, WebProviderHealth>;
}

interface PersistedInfraSnapshot {
  status: WebConnectivityStatus;
  lastCheckedAt: string | null;
  lastOnlineAt: string | null;
  lastLatencyMs: number | null;
  lastProbeTarget: string | null;
  lastError: string | null;
  consecutiveProbeFailures: number;
  retryStats: WebRetryStats;
  providers: Record<WebProviderId, WebProviderHealth>;
}

const ALL_PROVIDERS: WebProviderId[] = [
  'google_grounding',
  'duckduckgo_html',
  'bing_web',
  'wikipedia_api',
  'duckduckgo_instant'
];

const NON_RETRYABLE_ERROR_PATTERNS = [
  /\[Security Policy\]/i,
  /\[Nightwatch Egress\]/i,
  /\[Ethical Browsing\]/i,
  /exceeds ethical limit/i,
  /unsupported content type/i,
  /redirect loop/i,
  /private\/loopback/i,
  /blocked by ssrf/i,
  /robots\.txt/i
];

const TRANSIENT_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const PROBE_ENDPOINTS = [
  'https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&format=json',
  'https://api.duckduckgo.com/?q=status&format=json&no_html=1',
  'https://example.com/'
];

function createEmptyProviderHealth(id: WebProviderId): WebProviderHealth {
  return {
    id,
    status: 'unknown',
    consecutiveFailures: 0,
    totalSuccesses: 0,
    totalFailures: 0,
    lastLatencyMs: null,
    lastStatusCode: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null,
    cooldownUntilMs: null
  };
}

function createDefaultSnapshot(): PersistedInfraSnapshot {
  const providers = {} as Record<WebProviderId, WebProviderHealth>;
  for (const id of ALL_PROVIDERS) {
    providers[id] = createEmptyProviderHealth(id);
  }
  return {
    status: 'unknown',
    lastCheckedAt: null,
    lastOnlineAt: null,
    lastLatencyMs: null,
    lastProbeTarget: null,
    lastError: null,
    consecutiveProbeFailures: 0,
    retryStats: {
      totalAttempts: 0,
      totalRetries: 0,
      recoveredAfterRetry: 0,
      exhaustedRetries: 0
    },
    providers
  };
}

const infraStore = createJsonStateStore<PersistedInfraSnapshot>({
  filename: 'web_infra_health.json',
  fallback: createDefaultSnapshot,
  mode: 0o600
});

let state: PersistedInfraSnapshot = loadInitialState();
let monitorTimer: ReturnType<typeof setInterval> | null = null;
let lastPersistedAtMs = 0;

function loadInitialState(): PersistedInfraSnapshot {
  try {
    const loaded = infraStore.load();
    const defaults = createDefaultSnapshot();
    const providers = { ...defaults.providers };
    if (loaded?.providers && typeof loaded.providers === 'object') {
      for (const id of ALL_PROVIDERS) {
        if (loaded.providers[id]) {
          providers[id] = { ...createEmptyProviderHealth(id), ...loaded.providers[id], id };
        }
      }
    }
    return {
      ...defaults,
      ...(loaded || {}),
      retryStats: { ...defaults.retryStats, ...(loaded?.retryStats || {}) },
      providers
    };
  } catch {
    return createDefaultSnapshot();
  }
}

function persistState(force = false): void {
  const now = Date.now();
  if (!force && now - lastPersistedAtMs < 5000) return;
  try {
    infraStore.save(state);
    lastPersistedAtMs = now;
  } catch {
    // Non-fatal persistence warning; runtime keeps operating in memory
  }
}

export function resetWebInfraStateForTests(): void {
  state = createDefaultSnapshot();
  lastPersistedAtMs = 0;
}

export function parseRetryAfterMs(headerVal: string | null | undefined, maxMs = 4000): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (!trimmed) return null;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(maxMs, Math.round(asSeconds * 1000));
  }
  const asDate = Date.parse(trimmed);
  if (!Number.isNaN(asDate)) {
    const delta = asDate - Date.now();
    if (delta >= 0) return Math.min(maxMs, delta);
  }
  return null;
}

export function isNonRetryableWebError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return NON_RETRYABLE_ERROR_PATTERNS.some((re) => re.test(msg));
}

export function isTransientWebError(err: unknown): boolean {
  if (isNonRetryableWebError(err)) return false;
  const anyErr = err as any;
  const code = String(anyErr?.code || anyErr?.cause?.code || '').toUpperCase();
  const name = String(anyErr?.name || '');
  const msg = err instanceof Error ? err.message : String(err || '');

  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  if (/timeout|timed out|network|fetch failed|connection error|socket hang up|temporarily unavailable/i.test(msg)) {
    return true;
  }
  if (/\bHTTP\s+(408|429|500|502|503|504)\b/i.test(msg)) {
    return true;
  }
  return false;
}

export function isTransientHttpStatus(status: number): boolean {
  return TRANSIENT_HTTP_STATUSES.has(status);
}

export interface SmartRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  sleepFn?: (ms: number) => Promise<void>;
  shouldRetryResponse?: (res: Response) => boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function computeBackoffDelay(attempt: number, baseDelayMs: number, maxDelayMs: number, jitterRatio: number): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = exp * jitterRatio * (Math.random() * 2 - 1);
  return Math.max(25, Math.min(maxDelayMs, Math.round(exp + jitter)));
}

/**
 * Runs an async HTTP operation returning a Response (or `{ response }`) with intelligent retry,
 * exponential backoff + jitter, Retry-After support, and strict non-retry guards for security errors.
 */
export async function runWithSmartRetry<T>(
  operation: (attempt: number) => Promise<T>,
  extractResponse?: (value: T) => Response | null,
  options: SmartRetryOptions = {}
): Promise<{ result: T; attempts: number; retried: boolean }> {
  const maxAttempts = Math.max(1, Math.min(4, options.maxAttempts ?? 2));
  const baseDelayMs = Math.max(20, options.baseDelayMs ?? 300);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 3000);
  const jitterRatio = Math.max(0, Math.min(0.4, options.jitterRatio ?? 0.2));
  const sleep = options.sleepFn ?? defaultSleep;
  const shouldRetryResponse = options.shouldRetryResponse ?? ((res: Response) => isTransientHttpStatus(res.status));

  let lastError: unknown = null;
  let lastValue: T | undefined;
  let hasLastValue = false;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    state.retryStats.totalAttempts++;
    try {
      const value = await operation(attempt);
      const res = extractResponse ? extractResponse(value) : value instanceof Response ? value : null;
      if (res && shouldRetryResponse(res) && attempt < maxAttempts) {
        state.retryStats.totalRetries++;
        const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'), maxDelayMs);
        const delay = retryAfter ?? computeBackoffDelay(attempt, baseDelayMs, maxDelayMs, jitterRatio);
        await sleep(delay);
        lastValue = value;
        hasLastValue = true;
        continue;
      }
      if (attempt > 1) {
        state.retryStats.recoveredAfterRetry++;
      }
      persistState(false);
      return { result: value, attempts: attempt, retried: attempt > 1 };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts && isTransientWebError(err)) {
        state.retryStats.totalRetries++;
        const delay = computeBackoffDelay(attempt, baseDelayMs, maxDelayMs, jitterRatio);
        await sleep(delay);
        continue;
      }
      if (attempt > 1) {
        state.retryStats.exhaustedRetries++;
      }
      persistState(false);
      throw err;
    }
  }

  if (hasLastValue) {
    state.retryStats.exhaustedRetries++;
    persistState(false);
    return { result: lastValue as T, attempts: maxAttempts, retried: maxAttempts > 1 };
  }
  throw lastError instanceof Error ? lastError : new Error('Retry attempts exhausted');
}

/**
 * Convenience wrapper for gatedFetch with smart retry on transient network/HTTP errors.
 */
export async function smartGatedFetch(
  url: string,
  init: RequestInit = {},
  fetchOptions: Parameters<typeof gatedFetch>[2] = {},
  retryOptions: SmartRetryOptions = {}
): Promise<Response> {
  const { result } = await runWithSmartRetry(
    () => gatedFetch(url, init, fetchOptions),
    (res) => res,
    retryOptions
  );
  return result;
}

export function shouldSkipProvider(id: WebProviderId, nowMs = Date.now()): boolean {
  const p = state.providers[id];
  if (!p) return false;
  if (p.cooldownUntilMs && nowMs < p.cooldownUntilMs) {
    return true;
  }
  return false;
}

export function recordProviderSuccess(
  id: WebProviderId,
  latencyMs: number,
  statusCode = 200
): void {
  const p = state.providers[id];
  if (!p) return;
  p.status = 'healthy';
  p.consecutiveFailures = 0;
  p.totalSuccesses++;
  p.lastLatencyMs = Math.max(0, Math.round(latencyMs));
  p.lastStatusCode = statusCode;
  p.lastSuccessAt = new Date().toISOString();
  p.lastError = null;
  p.cooldownUntilMs = null;

  state.status = 'online';
  state.lastOnlineAt = p.lastSuccessAt;
  state.consecutiveProbeFailures = 0;
  persistState(false);
}

export function recordProviderFailure(
  id: WebProviderId,
  reason: string,
  statusCode: number | null = null,
  options?: { immediateCooldown?: boolean; nowMs?: number }
): void {
  const p = state.providers[id];
  if (!p) return;
  const nowMs = options?.nowMs ?? Date.now();
  p.consecutiveFailures++;
  p.totalFailures++;
  p.lastStatusCode = statusCode;
  p.lastFailureAt = new Date(nowMs).toISOString();
  p.lastError = reason.slice(0, 240);

  // HTTP 202 anti-bot challenge or >=2 consecutive failures triggers adaptive cooldown with automatic half-open recovery
  if (options?.immediateCooldown || statusCode === 202 || p.consecutiveFailures >= 2) {
    const step = Math.min(3, Math.max(0, p.consecutiveFailures - (options?.immediateCooldown || statusCode === 202 ? 1 : 2)));
    const cooldownMs = Math.min(300_000, 60_000 * Math.pow(2, step));
    p.cooldownUntilMs = nowMs + cooldownMs;
    p.status = 'cooldown';
  } else {
    p.status = 'degraded';
  }
  persistState(false);
}

export interface UntrustedFenceOutcome {
  text: string;
  signalsDetected: string[];
  trustBoundary: 'untrusted_external_web';
}

/**
 * Fences any external web text as untrusted data and neutralizes prompt-injection patterns.
 */
export function fenceUntrustedWebText(
  text: string,
  source: string,
  referenceId?: string
): UntrustedFenceOutcome {
  const raw = String(text || '');
  if (!raw.trim()) {
    return { text: raw, signalsDetected: [], trustBoundary: 'untrusted_external_web' };
  }
  const isolated = isolateUntrusted(raw, {
    source: source || 'external_web',
    channel: 'web',
    referenceId
  });
  if (isolated.injectionSignalsDetected.length > 0) {
    reportNightwatchSignal({
      kind: 'prompt_injection_detected',
      severity: 'medium',
      source: 'webInfrastructure.fenceUntrustedWebText',
      summary: `Neutralized ${isolated.injectionSignalsDetected.length} prompt-injection pattern(s) in external web content from ${source}`,
      target: source,
      metadata: {
        referenceId,
        signals: isolated.injectionSignalsDetected
      }
    });
    return {
      text: isolated.wrappedText,
      signalsDetected: isolated.injectionSignalsDetected,
      trustBoundary: 'untrusted_external_web'
    };
  }
  return {
    text: raw,
    signalsDetected: [],
    trustBoundary: 'untrusted_external_web'
  };
}

/**
 * Runs a lightweight public reachability check using Nightwatch web_discovery egress gate.
 * Completely independent of Gmail / Google OAuth sessions.
 */
export async function runInternetHealthProbe(options?: {
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<InternetInfraHealth> {
  const timeoutMs = options?.timeoutMs ?? 4500;
  const start = Date.now();
  const checkedAt = new Date().toISOString();

  for (const probeUrl of PROBE_ENDPOINTS) {
    try {
      const res = await gatedFetch(
        probeUrl,
        {
          method: 'GET',
          headers: {
            'User-Agent': 'Larua-AutonomousAgent/2.0 (+https://ai.studio/larua; health-probe)',
            'Accept': 'application/json,text/html;q=0.8'
          }
        },
        {
          purpose: 'web_discovery',
          timeoutMs,
          fetchFn: options?.fetchFn
        }
      );
      const latencyMs = Date.now() - start;
      if (res.status >= 200 && res.status < 400) {
        state.status = 'online';
        state.lastCheckedAt = checkedAt;
        state.lastOnlineAt = checkedAt;
        state.lastLatencyMs = latencyMs;
        state.lastProbeTarget = probeUrl;
        state.lastError = null;
        state.consecutiveProbeFailures = 0;
        persistState(true);
        return getInternetInfraHealth();
      }
    } catch (err: any) {
      state.lastError = String(err?.message || 'probe failed').slice(0, 200);
    }
  }

  state.consecutiveProbeFailures++;
  state.lastCheckedAt = checkedAt;
  state.lastLatencyMs = Date.now() - start;
  state.status = state.consecutiveProbeFailures >= 2 ? 'offline' : 'degraded';
  persistState(true);
  return getInternetInfraHealth();
}

export function startInternetHealthMonitor(intervalMs = 5 * 60 * 1000): void {
  if (monitorTimer) return;
  const safeInterval = Math.max(60_000, intervalMs);
  // Run initial background probe without blocking server startup
  void runInternetHealthProbe().catch(() => {});
  monitorTimer = setInterval(() => {
    void runInternetHealthProbe().catch(() => {});
  }, safeInterval);
  if (typeof monitorTimer.unref === 'function') {
    monitorTimer.unref();
  }
}

export function stopInternetHealthMonitor(): void {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
}

export function getInternetInfraHealth(): InternetInfraHealth {
  const nowMs = Date.now();
  const providers = {} as Record<WebProviderId, WebProviderHealth>;
  for (const id of ALL_PROVIDERS) {
    const p = state.providers[id];
    const isCooldownExpired = p.cooldownUntilMs !== null && nowMs >= p.cooldownUntilMs;
    providers[id] = {
      ...p,
      // Expose half-open recovery cleanly once cooldown window expires
      status: isCooldownExpired && p.status === 'cooldown' ? 'degraded' : p.status,
      cooldownUntilMs: isCooldownExpired ? null : p.cooldownUntilMs
    };
  }
  return {
    status: state.status,
    independentOfGmail: true,
    monitorActive: Boolean(monitorTimer),
    lastCheckedAt: state.lastCheckedAt,
    lastOnlineAt: state.lastOnlineAt,
    lastLatencyMs: state.lastLatencyMs,
    lastProbeTarget: state.lastProbeTarget,
    lastError: state.lastError,
    consecutiveProbeFailures: state.consecutiveProbeFailures,
    retryStats: { ...state.retryStats },
    providers
  };
}
