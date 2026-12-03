import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { gatedFetch } from './nightwatch/integration.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const TELEGRAM_STATE_FILE = 'telegram_state.json';

export interface TelegramStateData {
  lastUpdateId: number;
  processedUpdateIds: number[];
  lastPollAt?: string;
  lastError?: string;
  updatedAt: string;
}

export interface TelegramConfigStatus {
  configured: boolean;
  hasBotToken: boolean;
  hasDefaultChatId: boolean;
  defaultChatIdMasked?: string;
  allowedChatIdsCount: number;
  allowlistConfigured: boolean;
  allowlistEnforced: boolean;
  inboundReady: boolean;
  preferTelegram: boolean;
  pollingActive: boolean;
  lastUpdateId: number;
  lastPollAt?: string;
  lastError?: string;
}

export interface TelegramInboundMessage {
  updateId: number;
  messageId: number;
  chatId: string;
  fromUserId?: string;
  senderName: string;
  username?: string;
  text: string;
  dateUnix: number;
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getTelegramStatePath(customBaseDir?: string): string {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  ensureDir(baseDir);
  return path.join(baseDir, TELEGRAM_STATE_FILE);
}

export function loadTelegramState(customBaseDir?: string): TelegramStateData {
  const filePath = getTelegramStatePath(customBaseDir);
  if (!fs.existsSync(filePath)) {
    return {
      lastUpdateId: 0,
      processedUpdateIds: [],
      updatedAt: new Date().toISOString()
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      lastUpdateId: typeof parsed?.lastUpdateId === 'number' ? parsed.lastUpdateId : 0,
      processedUpdateIds: Array.isArray(parsed?.processedUpdateIds)
        ? parsed.processedUpdateIds.slice(-200)
        : [],
      lastPollAt: typeof parsed?.lastPollAt === 'string' ? parsed.lastPollAt : undefined,
      lastError: typeof parsed?.lastError === 'string' ? parsed.lastError : undefined,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  } catch {
    return {
      lastUpdateId: 0,
      processedUpdateIds: [],
      updatedAt: new Date().toISOString()
    };
  }
}

export function saveTelegramState(state: TelegramStateData, customBaseDir?: string): void {
  const filePath = getTelegramStatePath(customBaseDir);
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  const safe: TelegramStateData = {
    lastUpdateId: state.lastUpdateId,
    processedUpdateIds: state.processedUpdateIds.slice(-200),
    ...(state.lastPollAt ? { lastPollAt: state.lastPollAt } : {}),
    ...(state.lastError ? { lastError: state.lastError } : {}),
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(tmp, JSON.stringify(safe, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function maskChatId(raw: string): string | undefined {
  const clean = raw.trim();
  if (!clean) return undefined;
  if (clean.length <= 4) return '***';
  return `${clean.slice(0, 2)}***${clean.slice(-3)}`;
}

export function isStrictNumericTelegramChatId(raw: string): boolean {
  return /^-?\d{5,20}$/.test((raw || '').trim());
}

export function getAllowedTelegramChatIds(): string[] {
  const list = new Set<string>();
  const def = normalizeTelegramTarget(process.env.TELEGRAM_DEFAULT_CHAT_ID || '') || '';
  if (isStrictNumericTelegramChatId(def)) list.add(def);
  const extra = (process.env.TELEGRAM_ALLOWED_CHAT_IDS || '')
    .split(',')
    .map((x) => normalizeTelegramTarget(x) || '')
    .filter((id) => isStrictNumericTelegramChatId(id));
  for (const id of extra) list.add(id);
  return Array.from(list);
}

export function isTelegramChatIdAllowed(chatId: string): boolean {
  const clean = normalizeTelegramTarget(chatId) || (chatId || '').trim();
  if (!isStrictNumericTelegramChatId(clean)) return false;
  const allowed = getAllowedTelegramChatIds();
  if (allowed.length === 0) return false;
  return allowed.includes(clean);
}

export function normalizeTelegramTarget(raw: string): string | null {
  const clean = (raw || '').trim();
  if (!clean) return null;
  if (/^(?:tg|telegram):([a-zA-Z0-9_@-]+)$/i.test(clean)) {
    return clean.replace(/^(?:tg|telegram):/i, '');
  }
  if (/^@[a-zA-Z0-9_]{3,64}$/.test(clean)) {
    return clean;
  }
  // Telegram numeric chat IDs (positive user IDs or negative group IDs starting with -)
  if (/^-?\d{5,20}$/.test(clean)) {
    return clean;
  }
  return null;
}

export function isTelegramConfigured(): boolean {
  return Boolean((process.env.TELEGRAM_BOT_TOKEN || '').trim());
}

let telegramPollTimer: ReturnType<typeof setInterval> | null = null;
let telegramPollInFlight = false;

export function getTelegramBotStatus(customBaseDir?: string): TelegramConfigStatus {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const defChat = (process.env.TELEGRAM_DEFAULT_CHAT_ID || '').trim();
  const allowed = getAllowedTelegramChatIds();
  const state = loadTelegramState(customBaseDir);
  return {
    configured: Boolean(token),
    hasBotToken: Boolean(token),
    hasDefaultChatId: isStrictNumericTelegramChatId(defChat),
    defaultChatIdMasked: maskChatId(defChat),
    allowedChatIdsCount: allowed.length,
    allowlistConfigured: allowed.length > 0,
    allowlistEnforced: true,
    inboundReady: Boolean(token) && allowed.length > 0,
    preferTelegram: process.env.LARUA_PREFER_TELEGRAM === 'true',
    pollingActive: Boolean(telegramPollTimer),
    lastUpdateId: state.lastUpdateId,
    lastPollAt: state.lastPollAt,
    lastError: state.lastError
  };
}

export async function sendTelegramBotMessage(options: {
  chatId?: string;
  text: string;
  fetchImpl?: typeof fetch;
  customBaseDir?: string;
}): Promise<{
  ok: boolean;
  status: number;
  messageId?: string;
  chatId?: string;
  error?: string;
  networkError?: boolean;
}> {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!botToken) {
    return { ok: false, status: 400, error: 'TELEGRAM_BOT_TOKEN is not configured on the server.' };
  }

  const allowedChats = getAllowedTelegramChatIds();
  if (allowedChats.length === 0) {
    return {
      ok: false,
      status: 403,
      error:
        'Telegram security boundary: no allowlisted numeric chat_id is configured (set TELEGRAM_ALLOWED_CHAT_IDS or TELEGRAM_DEFAULT_CHAT_ID).'
    };
  }

  const targetChatId =
    normalizeTelegramTarget(options.chatId || '') ||
    (process.env.TELEGRAM_DEFAULT_CHAT_ID || '').trim();

  if (!targetChatId) {
    return {
      ok: false,
      status: 400,
      error: 'No Telegram chat ID provided and TELEGRAM_DEFAULT_CHAT_ID is unset.'
    };
  }

  if (!isTelegramChatIdAllowed(targetChatId)) {
    return {
      ok: false,
      status: 403,
      chatId: targetChatId,
      error:
        'Telegram security boundary rejected target: recipient must be an allowlisted numeric chat_id (TELEGRAM_ALLOWED_CHAT_IDS / TELEGRAM_DEFAULT_CHAT_ID).'
    };
  }

  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
  try {
    const res = await gatedFetch(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: targetChatId,
          text: options.text
        })
      },
      {
        purpose: 'comms',
        customBaseDir: options.customBaseDir,
        fetchFn: options.fetchImpl,
        timeoutMs: 10000
      }
    );
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      return {
        ok: false,
        status: res.status,
        chatId: targetChatId,
        error: data?.description || `Telegram Bot API returned HTTP ${res.status}`
      };
    }
    return {
      ok: true,
      status: res.status,
      chatId: String(data?.result?.chat?.id || targetChatId),
      messageId: String(data?.result?.message_id || '')
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      chatId: targetChatId,
      networkError: true,
      error: err?.message || 'Telegram Bot API request failed'
    };
  }
}

export async function pollTelegramUpdates(options: {
  fetchImpl?: typeof fetch;
  customBaseDir?: string;
  limit?: number;
  timeoutSec?: number;
  onMessage?: (msg: TelegramInboundMessage) => void;
} = {}): Promise<{
  ok: boolean;
  received: TelegramInboundMessage[];
  ignoredUnauthorized: number;
  lastUpdateId: number;
  error?: string;
}> {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!botToken) {
    return {
      ok: false,
      received: [],
      ignoredUnauthorized: 0,
      lastUpdateId: 0,
      error: 'TELEGRAM_BOT_TOKEN is not configured.'
    };
  }

  const allowedChats = getAllowedTelegramChatIds();
  if (allowedChats.length === 0) {
    const state = loadTelegramState(options.customBaseDir);
    const errMsg =
      'Inbound Telegram polling blocked (fail-closed): set a numeric chat_id in TELEGRAM_ALLOWED_CHAT_IDS or TELEGRAM_DEFAULT_CHAT_ID.';
    state.lastPollAt = new Date().toISOString();
    state.lastError = errMsg;
    saveTelegramState(state, options.customBaseDir);
    return {
      ok: false,
      received: [],
      ignoredUnauthorized: 0,
      lastUpdateId: state.lastUpdateId,
      error: errMsg
    };
  }

  const state = loadTelegramState(options.customBaseDir);
  const offset = state.lastUpdateId > 0 ? state.lastUpdateId + 1 : undefined;
  const params = new URLSearchParams();
  if (offset !== undefined) params.set('offset', String(offset));
  params.set('limit', String(options.limit ?? 25));
  params.set('timeout', String(options.timeoutSec ?? 0));

  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/getUpdates?${params.toString()}`;

  try {
    const res = await gatedFetch(
      url,
      { method: 'GET' },
      {
        purpose: 'comms',
        customBaseDir: options.customBaseDir,
        fetchFn: options.fetchImpl,
        timeoutMs: Math.max(8500, ((options.timeoutSec ?? 0) + 5) * 1000)
      }
    );
    const data: any = await res.json().catch(() => null);
    if (!res.ok || !data?.ok || !Array.isArray(data?.result)) {
      const errMsg = data?.description || `Telegram getUpdates returned HTTP ${res.status}`;
      state.lastPollAt = new Date().toISOString();
      state.lastError = errMsg;
      saveTelegramState(state, options.customBaseDir);
      return {
        ok: false,
        received: [],
        ignoredUnauthorized: 0,
        lastUpdateId: state.lastUpdateId,
        error: errMsg
      };
    }

    const processedSet = new Set(state.processedUpdateIds);
    const received: TelegramInboundMessage[] = [];
    let ignoredUnauthorized = 0;
    let maxUpdateId = state.lastUpdateId;

    for (const upd of data.result) {
      const updateId = typeof upd?.update_id === 'number' ? upd.update_id : 0;
      if (updateId > maxUpdateId) maxUpdateId = updateId;
      if (!updateId || processedSet.has(updateId)) continue;
      processedSet.add(updateId);

      const msg = upd?.message || upd?.edited_message;
      const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
      const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id).trim() : '';
      if (!text || !chatId) continue;

      // Fail-closed numeric chat-ID allowlist check before any storage or reasoning sees the message
      if (!isTelegramChatIdAllowed(chatId)) {
        ignoredUnauthorized++;
        continue;
      }

      const first = typeof msg?.from?.first_name === 'string' ? msg.from.first_name.trim() : '';
      const last = typeof msg?.from?.last_name === 'string' ? msg.from.last_name.trim() : '';
      const username = typeof msg?.from?.username === 'string' ? msg.from.username.trim() : undefined;
      const senderName =
        [first, last].filter(Boolean).join(' ') ||
        (username ? `@${username}` : `Telegram ${chatId}`);

      const inbound: TelegramInboundMessage = {
        updateId,
        messageId: typeof msg?.message_id === 'number' ? msg.message_id : updateId,
        chatId,
        fromUserId: msg?.from?.id !== undefined ? String(msg.from.id) : undefined,
        senderName,
        username,
        text,
        dateUnix: typeof msg?.date === 'number' ? msg.date : Math.floor(Date.now() / 1000)
      };

      received.push(inbound);
      if (options.onMessage) {
        try {
          options.onMessage(inbound);
        } catch {
          // keep polling loop resilient
        }
      }
    }

    state.lastUpdateId = maxUpdateId;
    state.processedUpdateIds = Array.from(processedSet).slice(-200);
    state.lastPollAt = new Date().toISOString();
    delete state.lastError;
    saveTelegramState(state, options.customBaseDir);

    return {
      ok: true,
      received,
      ignoredUnauthorized,
      lastUpdateId: maxUpdateId
    };
  } catch (err: any) {
    const errMsg = err?.message || 'Telegram getUpdates failed';
    state.lastPollAt = new Date().toISOString();
    state.lastError = errMsg;
    saveTelegramState(state, options.customBaseDir);
    return {
      ok: false,
      received: [],
      ignoredUnauthorized: 0,
      lastUpdateId: state.lastUpdateId,
      error: errMsg
    };
  }
}

export function startTelegramPollingLoop(options: {
  intervalMs?: number;
  onMessage: (msg: TelegramInboundMessage) => void;
  customBaseDir?: string;
}): boolean {
  if (!isTelegramConfigured() || getAllowedTelegramChatIds().length === 0) return false;
  if (telegramPollTimer) return true;

  const intervalMs = Math.max(4000, options.intervalMs ?? 12000);
  const runOnce = async () => {
    if (telegramPollInFlight) return;
    telegramPollInFlight = true;
    try {
      await pollTelegramUpdates({
        customBaseDir: options.customBaseDir,
        onMessage: options.onMessage
      });
    } finally {
      telegramPollInFlight = false;
    }
  };

  void runOnce();
  telegramPollTimer = setInterval(() => {
    void runOnce();
  }, intervalMs);
  if (typeof telegramPollTimer.unref === 'function') {
    telegramPollTimer.unref();
  }
  return true;
}

export function stopTelegramPollingLoop(): void {
  if (telegramPollTimer) {
    clearInterval(telegramPollTimer);
    telegramPollTimer = null;
  }
}
