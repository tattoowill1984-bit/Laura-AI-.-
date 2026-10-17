// gemini_quota_guard.ts - Resilient Gemini Quota & Rate-Limit Gatekeeper
// Prevents cascading 429 RESOURCE_EXHAUSTED errors by enforcing automated cooldown
// and switching secondary/background subsystems seamlessly to deterministic sovereign engines.

let quotaCooldownUntil = 0;
let lastQuotaReason = '';

export function isGeminiQuotaExhausted(): boolean {
  return Date.now() < quotaCooldownUntil;
}

export function recordGeminiQuotaError(err: any): boolean {
  if (!err) return false;
  
  const errStr = typeof err === 'string' ? err : (err?.message || JSON.stringify(err || ''));
  const is429 = 
    err?.status === 'RESOURCE_EXHAUSTED' || 
    err?.code === 429 || 
    errStr.includes('429') || 
    errStr.includes('Quota exceeded') || 
    errStr.includes('RESOURCE_EXHAUSTED') ||
    errStr.includes('free_tier_requests') ||
    errStr.includes('rate-limits');

  if (is429) {
    // Extract retryDelay or default to 360 seconds (6 minutes)
    let cooldownSec = 360;
    const retryMatch = errStr.match(/retry(?:Delay| in)?[:\s]+(\d+)/i);
    if (retryMatch && retryMatch[1]) {
      cooldownSec = Math.max(60, parseInt(retryMatch[1], 10));
    }
    quotaCooldownUntil = Date.now() + cooldownSec * 1000;
    lastQuotaReason = `Quota rate limit: cooling down for ${cooldownSec}s`;
    console.log(`[GeminiQuotaGuard] Gemini API free-tier quota rate-limit encountered. Engaging deterministic sovereign fallback for ${cooldownSec}s.`);
    return true;
  }
  return false;
}

export function getQuotaRemainingCooldownSec(): number {
  const remainingMs = quotaCooldownUntil - Date.now();
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}
