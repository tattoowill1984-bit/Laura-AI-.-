import { getInMemorySessionId } from './authSession';

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
}

export function getLaruaAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = extra ? { ...extra } : {};
  if (!headers['X-Requested-With'] && !headers['x-requested-with']) {
    headers['X-Requested-With'] = 'LaruaUI';
  }
  const sid = getInMemorySessionId();
  if (sid) {
    headers['x-larua-session'] = sid;
  }
  return headers;
}


const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);

export async function fetchWithRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: RetryOptions = {}
): Promise<Response> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 600;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(input, init);
      if (!RETRYABLE_STATUS_CODES.has(response.status) || attempt === maxRetries) {
        return response;
      }

      const retryAfterRaw = response.headers.get('Retry-After');
      let waitMs = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 200);
      if (retryAfterRaw) {
        const asSec = Number(retryAfterRaw.trim());
        if (Number.isFinite(asSec) && asSec >= 0) {
          waitMs = Math.min(8000, Math.max(250, Math.ceil(asSec * 1000)));
        } else {
          const asDate = Date.parse(retryAfterRaw);
          if (Number.isFinite(asDate)) {
            const diff = asDate - Date.now();
            if (diff > 0) waitMs = Math.min(8000, Math.max(250, diff));
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    } catch (err) {
      lastError = err;
      if (attempt === maxRetries) {
        throw err;
      }
      const jitter = Math.floor(Math.random() * 200);
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * Math.pow(2, attempt) + jitter));
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Request failed after retries');
}
