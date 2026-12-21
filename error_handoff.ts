import crypto from 'node:crypto';
import { consumePersistentRateLimit, redactSecrets } from './nightwatch/index.js';
import { sendTelegramBotMessage } from './telegram_bridge.js';

export type ErrorHandoffSource = 'uncaughtException' | 'unhandledRejection' | 'express_error';

export interface ErrorHandoffInput {
  source: ErrorHandoffSource;
  error: unknown;
  context?: string;
}

export interface ErrorHandoffResult {
  sent: boolean;
  reason: string;
  signature: string;
  messagePreview: string;
}

const PER_SIGNATURE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const GLOBAL_HOURLY_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const GLOBAL_HOURLY_LIMIT = 5;

let sendingGuard = false;

function sanitizeSnippet(raw: string, maxLen: number): string {
  const { redactedText } = redactSecrets(String(raw || ''));
  return redactedText.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, maxLen);
}

function extractTopFrame(error: unknown): string {
  if (!(error instanceof Error) || !error.stack) return 'unavailable';
  const lines = error.stack
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean);
  return sanitizeSnippet(lines[0] || 'unavailable', 200);
}

export function computeErrorHandoffSignature(input: ErrorHandoffInput): string {
  const message = input.error instanceof Error ? input.error.message : String(input.error ?? 'Unknown error');
  const frame = extractTopFrame(input.error);
  const basis = `${input.source}|${input.context || ''}|${sanitizeSnippet(message, 120)}|${frame}`;
  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 12);
}

export function buildSanitizedErrorHandoffMessage(input: ErrorHandoffInput): {
  signature: string;
  text: string;
} {
  const signature = computeErrorHandoffSignature(input);
  const rawMessage = input.error instanceof Error ? input.error.message : String(input.error ?? 'Unknown error');
  const errorName = input.error instanceof Error ? input.error.name : 'Error';
  const safeMessage = sanitizeSnippet(rawMessage, 320);
  const safeContext = sanitizeSnippet(input.context || 'runtime', 120);
  const safeFrame = extractTopFrame(input.error);
  const timestamp = new Date().toISOString();

  const text = [
    'LARUA Error Handoff (for your review)',
    `ID: ${signature}`,
    `Time: ${timestamp}`,
    `Source: ${input.source} (${safeContext})`,
    `Error: ${errorName}: ${safeMessage}`,
    `Location: ${safeFrame}`,
    '',
    'To fix safely: paste this into AI Studio labeled "Request from LARUA AI — please double-check everything before changing code."'
  ].join('\n');

  return { signature, text };
}

/**
 * Quietly sends a secret-redacted, rate-limited error handoff alert to the owner's
 * allowlisted Telegram chat so the owner can review and relay it to AI Studio.
 * Never crashes the server, never loops recursively, and never leaks credentials.
 */
export async function dispatchErrorHandoffToTelegram(
  input: ErrorHandoffInput,
  options: {
    customBaseDir?: string;
    sendFn?: typeof sendTelegramBotMessage;
    nowMs?: number;
  } = {}
): Promise<ErrorHandoffResult> {
  const { signature, text } = buildSanitizedErrorHandoffMessage(input);

  if (sendingGuard) {
    return { sent: false, reason: 'recursion_guard', signature, messagePreview: text };
  }

  // Never recurse on Telegram transport errors themselves
  const lowerMsg = (input.error instanceof Error ? input.error.message : String(input.error ?? '')).toLowerCase();
  if (lowerMsg.includes('api.telegram.org') || lowerMsg.includes('telegram_bot_token')) {
    return { sent: false, reason: 'skipped_telegram_self_error', signature, messagePreview: text };
  }

  try {
    // 1. Per-signature cooldown (1 per 15 min)
    const sigLimit = consumePersistentRateLimit({
      key: `handoff:sig:${signature}`,
      limit: 1,
      windowMs: PER_SIGNATURE_WINDOW_MS,
      nowMs: options.nowMs,
      customBaseDir: options.customBaseDir
    });
    if (!sigLimit.allowed) {
      return { sent: false, reason: 'signature_cooldown', signature, messagePreview: text };
    }

    // 2. Global hourly cap (max 5 alerts/hour)
    const globalLimit = consumePersistentRateLimit({
      key: 'handoff:global',
      limit: GLOBAL_HOURLY_LIMIT,
      windowMs: GLOBAL_HOURLY_WINDOW_MS,
      nowMs: options.nowMs,
      customBaseDir: options.customBaseDir
    });
    if (!globalLimit.allowed) {
      return { sent: false, reason: 'global_hourly_cap', signature, messagePreview: text };
    }

    sendingGuard = true;
    const sender = options.sendFn || sendTelegramBotMessage;
    const res = await sender({ text, customBaseDir: options.customBaseDir });
    if (!res.ok) {
      return {
        sent: false,
        reason: res.error || `telegram_status_${res.status}`,
        signature,
        messagePreview: text
      };
    }
    return { sent: true, reason: 'sent', signature, messagePreview: text };
  } catch (err: any) {
    return {
      sent: false,
      reason: err?.message || 'dispatch_failed',
      signature,
      messagePreview: text
    };
  } finally {
    sendingGuard = false;
  }
}
