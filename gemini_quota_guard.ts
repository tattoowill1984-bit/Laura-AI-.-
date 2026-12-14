// gemini_quota_guard.ts - Resilient Gemini Quota & Rate-Limit Gatekeeper
// Prevents cascading 429 RESOURCE_EXHAUSTED errors by enforcing automated cooldown
// while accurately distinguishing quota, auth, timeout, disconnection, and outage errors.

export type ProviderFailureCategory =
  | 'quota_exhausted'
  | 'auth_failure'
  | 'timeout'
  | 'disconnected'
  | 'model_unavailable'
  | 'temporary_outage'
  | 'invalid_request'
  | 'unconfigured'
  | 'local_deterministic';

export interface ClassifiedProviderError {
  category: ProviderFailureCategory;
  httpStatus?: number;
  provider: string;
  model?: string;
  summary: string;
  retryable: boolean;
  retryAfterSec?: number;
}

let quotaCooldownUntil = 0;
let lastQuotaReason = '';
let lastProviderStatus: {
  ok: boolean;
  model: string;
  category?: ProviderFailureCategory;
  errorCode?: string;
  message?: string;
  updatedAt: string;
} | null = null;
const modelCooldowns = new Map<
  string,
  { until: number; category: ProviderFailureCategory; reason: string }
>();

export function isModelInCooldown(model: string): boolean {
  const clean = String(model || '').trim();
  if (!clean) return false;
  const entry = modelCooldowns.get(clean);
  if (!entry) return false;
  if (Date.now() >= entry.until) {
    modelCooldowns.delete(clean);
    return false;
  }
  return true;
}

export function getModelCooldownRemainingSec(model: string): number {
  const clean = String(model || '').trim();
  const entry = clean ? modelCooldowns.get(clean) : undefined;
  if (!entry) return 0;
  const rem = entry.until - Date.now();
  if (rem <= 0) {
    modelCooldowns.delete(clean);
    return 0;
  }
  return Math.ceil(rem / 1000);
}

export function recordModelFailureCooldown(
  model: string,
  classifiedOrErr: ClassifiedProviderError | unknown,
  overrideSec?: number
): void {
  const clean = String(model || '').trim();
  if (!clean) return;
  const classified: ClassifiedProviderError =
    classifiedOrErr &&
    typeof classifiedOrErr === 'object' &&
    'category' in classifiedOrErr &&
    'summary' in classifiedOrErr
      ? (classifiedOrErr as ClassifiedProviderError)
      : classifyProviderError(classifiedOrErr, 'Google Gemini', clean);

  if (classified.category === 'auth_failure' || classified.category === 'unconfigured') {
    return;
  }

  let ttlSec = overrideSec ?? 45;
  if (!overrideSec) {
    if (classified.category === 'model_unavailable') {
      ttlSec = 300;
    } else if (classified.category === 'quota_exhausted') {
      ttlSec = classified.retryAfterSec ? Math.min(180, Math.max(30, classified.retryAfterSec)) : 60;
    } else if (classified.category === 'temporary_outage' || classified.category === 'timeout') {
      ttlSec = 45;
    } else if (classified.category === 'disconnected') {
      ttlSec = 30;
    } else {
      return;
    }
  }

  modelCooldowns.set(clean, {
    until: Date.now() + ttlSec * 1000,
    category: classified.category,
    reason: classified.summary
  });
}

export function clearModelCooldown(model?: string): void {
  if (model) {
    modelCooldowns.delete(String(model).trim());
  } else {
    modelCooldowns.clear();
  }
}

export function sanitizeProviderErrorMessage(err: any): string {
  let raw = typeof err === 'string' ? err : (err?.message || String(err || 'Unknown provider error'));
  // Unwrap nested Google GenAI JSON error payloads if present
  for (let depth = 0; depth < 2; depth++) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed?.error?.message && typeof parsed.error.message === 'string') {
          const codePrefix = parsed.error.code ? `HTTP ${parsed.error.code}: ` : '';
          raw = `${codePrefix}${parsed.error.message}`;
          continue;
        }
      } catch {
        break;
      }
    }
    break;
  }
  return raw
    .replace(/\s+/g, ' ')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/AQ\.[0-9A-Za-z._-]{16,}/g, '[REDACTED_TOKEN]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z._-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 180);
}

export function isGeminiQuotaExhausted(): boolean {
  return Date.now() < quotaCooldownUntil;
}

export function isQuotaError(err: any): boolean {
  if (!err) return false;
  const errStr = typeof err === 'string' ? err : (err?.message || JSON.stringify(err || ''));
  return (
    err?.status === 'RESOURCE_EXHAUSTED' ||
    err?.status === 429 ||
    err?.code === 429 ||
    /\b429\b/.test(errStr) ||
    /Quota exceeded|RESOURCE_EXHAUSTED|free_tier_requests|rate[- ]?limits?/i.test(errStr)
  );
}

export function classifyProviderError(
  err: any,
  provider = 'Google Gemini',
  model?: string
): ClassifiedProviderError {
  const safeSummary = sanitizeProviderErrorMessage(err);
  const rawName = String(err?.name || '');
  const numericStatus =
    typeof err?.code === 'number'
      ? err.code
      : typeof err?.status === 'number'
      ? err.status
      : (() => {
          const m = safeSummary.match(/\bHTTP\s+(\d{3})\b|\b(400|401|403|404|429|500|502|503|504)\b/);
          return m ? Number(m[1] || m[2]) : undefined;
        })();

  if (isQuotaError(err)) {
    const retryMatch = safeSummary.match(/retry(?:Delay| in)?[:\s]+(\d+)/i);
    const retryAfterSec = retryMatch && retryMatch[1] ? Math.min(180, Math.max(10, parseInt(retryMatch[1], 10))) : undefined;
    return {
      category: 'quota_exhausted',
      httpStatus: numericStatus || 429,
      provider,
      model,
      summary: safeSummary,
      retryable: true,
      retryAfterSec
    };
  }

  if (
    numericStatus === 401 ||
    numericStatus === 403 ||
    /API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|invalid api key|incorrect api key|unauthorized/i.test(
      safeSummary
    )
  ) {
    return {
      category: 'auth_failure',
      httpStatus: numericStatus || 401,
      provider,
      model,
      summary: safeSummary,
      retryable: false
    };
  }

  if (
    rawName === 'TimeoutError' ||
    rawName === 'AbortError' ||
    err?.code === 'ETIMEDOUT' ||
    /timed?\s*out|timeout|operation was aborted|AbortError/i.test(safeSummary)
  ) {
    return {
      category: 'timeout',
      httpStatus: numericStatus,
      provider,
      model,
      summary: safeSummary,
      retryable: true
    };
  }

  if (numericStatus === 404 || /NOT_FOUND|model_not_found|is not found for API version/i.test(safeSummary)) {
    return {
      category: 'model_unavailable',
      httpStatus: 404,
      provider,
      model,
      summary: safeSummary,
      retryable: false
    };
  }

  if (
    numericStatus === 500 ||
    numericStatus === 502 ||
    numericStatus === 503 ||
    numericStatus === 504 ||
    /UNAVAILABLE|high demand|overloaded|service unavailable|bad gateway/i.test(safeSummary)
  ) {
    return {
      category: 'temporary_outage',
      httpStatus: numericStatus || 503,
      provider,
      model,
      summary: safeSummary,
      retryable: true
    };
  }

  if (
    err?.code === 'ECONNREFUSED' ||
    err?.code === 'ENOTFOUND' ||
    err?.code === 'ECONNRESET' ||
    /ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|network|socket hang up|unreachable|connection refused/i.test(
      safeSummary
    )
  ) {
    return {
      category: 'disconnected',
      httpStatus: numericStatus,
      provider,
      model,
      summary: safeSummary,
      retryable: true
    };
  }

  if (numericStatus === 400 || /INVALID_ARGUMENT|thought_signature|Role 'tool'/i.test(safeSummary)) {
    return {
      category: 'invalid_request',
      httpStatus: 400,
      provider,
      model,
      summary: safeSummary,
      retryable: false
    };
  }

  if (/not configured|is missing|no local openai-compatible endpoint/i.test(safeSummary)) {
    return {
      category: 'unconfigured',
      httpStatus: numericStatus,
      provider,
      model,
      summary: safeSummary,
      retryable: false
    };
  }

  return {
    category: 'disconnected',
    httpStatus: numericStatus,
    provider,
    model,
    summary: safeSummary,
    retryable: true
  };
}

export function recordGeminiQuotaError(err: any): boolean {
  if (!err) return false;
  const errStr = typeof err === 'string' ? err : (err?.message || JSON.stringify(err || ''));
  const is429 = isQuotaError(err);

  if (is429) {
    // Free-tier RPM resets per minute; default to 60s (cap at 180s unless explicit larger retryDelay needed)
    let cooldownSec = 60;
    const retryMatch = errStr.match(/retry(?:Delay| in)?[:\s]+(\d+)/i);
    if (retryMatch && retryMatch[1]) {
      cooldownSec = Math.min(180, Math.max(30, parseInt(retryMatch[1], 10)));
    }
    quotaCooldownUntil = Date.now() + cooldownSec * 1000;
    lastQuotaReason = `Quota rate limit: cooling down for ${cooldownSec}s`;
    lastProviderStatus = {
      ok: false,
      model: 'gemini',
      category: 'quota_exhausted',
      errorCode: '429_QUOTA',
      message: lastQuotaReason,
      updatedAt: new Date().toISOString()
    };
    console.log(`[GeminiQuotaGuard] Gemini API quota rate-limit encountered. Engaging fallback cascade for ${cooldownSec}s.`);
    return true;
  }
  return false;
}

export function recordGeminiProviderStatus(ok: boolean, model: string, err?: any): void {
  if (ok) {
    quotaCooldownUntil = 0;
    lastQuotaReason = '';
    modelCooldowns.delete(String(model || '').trim());
    lastProviderStatus = {
      ok: true,
      model,
      updatedAt: new Date().toISOString()
    };
    return;
  }
  const classified = classifyProviderError(err, 'Google Gemini', model);
  recordModelFailureCooldown(model, classified);
  const codeMap: Record<ProviderFailureCategory, string> = {
    quota_exhausted: '429_QUOTA',
    auth_failure: classified.httpStatus ? String(classified.httpStatus) : 'AUTH_FAILURE',
    timeout: 'TIMEOUT',
    disconnected: 'DISCONNECTED',
    model_unavailable: '404_NOT_FOUND',
    temporary_outage: classified.httpStatus ? String(classified.httpStatus) : '503_UNAVAILABLE',
    invalid_request: '400_INVALID_ARGUMENT',
    unconfigured: 'UNCONFIGURED',
    local_deterministic: 'LOCAL_DETERMINISTIC'
  };
  lastProviderStatus = {
    ok: false,
    model,
    category: classified.category,
    errorCode: codeMap[classified.category],
    message: classified.summary,
    updatedAt: new Date().toISOString()
  };
}

export function clearGeminiCooldownIfRecovered(model: string): void {
  if (model) {
    modelCooldowns.delete(String(model).trim());
  }
  if (!isGeminiQuotaExhausted()) {
    lastQuotaReason = '';
    if (lastProviderStatus && !lastProviderStatus.ok && lastProviderStatus.category !== 'auth_failure') {
      lastProviderStatus = {
        ok: true,
        model,
        updatedAt: new Date().toISOString()
      };
    }
  }
}

export function getLastGeminiProviderStatus() {
  return lastProviderStatus;
}

export function getQuotaRemainingCooldownSec(): number {
  const remainingMs = quotaCooldownUntil - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

export function getLastQuotaReason(): string {
  return lastQuotaReason;
}

export function resetGeminiQuotaGuard(): void {
  quotaCooldownUntil = 0;
  lastQuotaReason = '';
  lastProviderStatus = null;
  modelCooldowns.clear();
}

export function resolveGeminiApiKey(): string {
  const customKey = (process.env.CUSTOM_GEMINI_API_KEY || '').trim();
  if (customKey.length > 5 && customKey !== 'MY_GEMINI_API_KEY') {
    return customKey;
  }
  const primaryKey = (process.env.GEMINI_API_KEY || '').trim();
  if (primaryKey.length > 5 && primaryKey !== 'MY_GEMINI_API_KEY') {
    return primaryKey;
  }
  return '';
}

