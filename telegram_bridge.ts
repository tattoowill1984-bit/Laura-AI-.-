import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { BoundedTask, ReminderItem } from './src/types.js';
import { gatedFetch } from './nightwatch/integration.js';
import { recordActionReceipt } from './action_receipts.js';
import { formatInTimezone, getEffectiveUserTemporalProfile } from './temporal_context.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const TELEGRAM_STATE_FILE = 'telegram_state.json';

export interface TelegramStateData {
  lastUpdateId: number;
  processedUpdateIds: number[];
  deliveredReminderIds?: string[];
  deliveredTaskIds?: string[];
  webhookUrl?: string;
  webhookConfiguredAt?: string;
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
  awaitingOwnerPair: boolean;
  inboundReady: boolean;
  preferTelegram: boolean;
  pollingActive: boolean;
  webhookConfigured: boolean;
  webhookUrl?: string;
  lastUpdateId: number;
  lastPollAt?: string;
  lastError?: string;
}

export interface TelegramAttachment {
  name: string;
  mimeType: string;
  data: string;
  size?: number;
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
  attachments?: TelegramAttachment[];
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
      deliveredReminderIds: [],
      deliveredTaskIds: [],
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
      deliveredReminderIds: Array.isArray(parsed?.deliveredReminderIds)
        ? parsed.deliveredReminderIds.map((x: any) => String(x)).slice(-200)
        : [],
      deliveredTaskIds: Array.isArray(parsed?.deliveredTaskIds)
        ? parsed.deliveredTaskIds.map((x: any) => String(x)).slice(-200)
        : [],
      webhookUrl: typeof parsed?.webhookUrl === 'string' ? parsed.webhookUrl : undefined,
      webhookConfiguredAt:
        typeof parsed?.webhookConfiguredAt === 'string' ? parsed.webhookConfiguredAt : undefined,
      lastPollAt: typeof parsed?.lastPollAt === 'string' ? parsed.lastPollAt : undefined,
      lastError: typeof parsed?.lastError === 'string' ? parsed.lastError : undefined,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  } catch {
    return {
      lastUpdateId: 0,
      processedUpdateIds: [],
      deliveredReminderIds: [],
      deliveredTaskIds: [],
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
    deliveredReminderIds: Array.isArray(state.deliveredReminderIds)
      ? state.deliveredReminderIds.slice(-200)
      : [],
    deliveredTaskIds: Array.isArray(state.deliveredTaskIds)
      ? state.deliveredTaskIds.slice(-200)
      : [],
    ...(state.webhookUrl ? { webhookUrl: state.webhookUrl } : {}),
    ...(state.webhookConfiguredAt ? { webhookConfiguredAt: state.webhookConfiguredAt } : {}),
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

export interface TelegramConfigData {
  botToken?: string;
  defaultChatId?: string;
  allowedChatIds?: string[];
  updatedAt?: string;
}

export function loadTelegramConfig(customBaseDir?: string): TelegramConfigData {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  const filePath = path.join(baseDir, 'telegram_config.json');
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

export function saveTelegramConfig(config: TelegramConfigData, customBaseDir?: string): void {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  ensureDir(baseDir);
  const filePath = path.join(baseDir, 'telegram_config.json');
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify({ ...config, updatedAt: new Date().toISOString() }, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function getEffectiveTelegramBotToken(customBaseDir?: string): string {
  const cfg = loadTelegramConfig(customBaseDir);
  if (cfg.botToken && cfg.botToken.trim()) return cfg.botToken.trim();
  return (process.env.TELEGRAM_BOT_TOKEN || '').trim();
}

export function getEffectiveTelegramDefaultChatId(customBaseDir?: string): string {
  const cfg = loadTelegramConfig(customBaseDir);
  if (cfg.defaultChatId && cfg.defaultChatId.trim()) return cfg.defaultChatId.trim();
  return (process.env.TELEGRAM_DEFAULT_CHAT_ID || '').trim();
}

export function getAllowedTelegramChatIds(customBaseDir?: string): string[] {
  const list = new Set<string>();
  const cfg = loadTelegramConfig(customBaseDir);
  if (cfg.defaultChatId && isStrictNumericTelegramChatId(cfg.defaultChatId)) {
    list.add(normalizeTelegramTarget(cfg.defaultChatId)!);
  }
  if (Array.isArray(cfg.allowedChatIds)) {
    for (const id of cfg.allowedChatIds) {
      const clean = normalizeTelegramTarget(id);
      if (clean && isStrictNumericTelegramChatId(clean)) list.add(clean);
    }
  }

  const def = normalizeTelegramTarget(process.env.TELEGRAM_DEFAULT_CHAT_ID || '') || '';
  if (isStrictNumericTelegramChatId(def)) list.add(def);
  const extra = (process.env.TELEGRAM_ALLOWED_CHAT_IDS || '')
    .split(',')
    .map((x) => normalizeTelegramTarget(x) || '')
    .filter((id) => isStrictNumericTelegramChatId(id));
  for (const id of extra) list.add(id);
  return Array.from(list);
}

export function isTelegramChatIdAllowed(chatId: string, customBaseDir?: string): boolean {
  const clean = normalizeTelegramTarget(chatId) || (chatId || '').trim();
  if (!isStrictNumericTelegramChatId(clean)) return false;
  const allowed = getAllowedTelegramChatIds(customBaseDir);
  if (allowed.length === 0) return false;
  return allowed.includes(clean);
}

export function tryAutoPairOwnerTelegramChatId(chatId: string, customBaseDir?: string): boolean {
  const clean = normalizeTelegramTarget(chatId) || (chatId || '').trim();
  if (!isStrictNumericTelegramChatId(clean)) return false;
  const allowed = getAllowedTelegramChatIds(customBaseDir);
  if (allowed.length > 0) return false;
  const cfg = loadTelegramConfig(customBaseDir);
  const existing = Array.isArray(cfg.allowedChatIds) ? cfg.allowedChatIds : [];
  saveTelegramConfig(
    {
      ...cfg,
      defaultChatId: clean,
      allowedChatIds: Array.from(new Set([...existing, clean]))
    },
    customBaseDir
  );
  return true;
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

export function isTelegramConfigured(customBaseDir?: string): boolean {
  return Boolean(getEffectiveTelegramBotToken(customBaseDir));
}

export function isAiStudioAuthProxyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL((rawUrl || '').trim());
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return /^ais-(?:dev|pre)-/i.test(host);
  } catch {
    return false;
  }
}

let telegramPollTimer: ReturnType<typeof setInterval> | null = null;
let telegramPollInFlight = false;

export function getTelegramBotStatus(customBaseDir?: string): TelegramConfigStatus {
  const token = getEffectiveTelegramBotToken(customBaseDir);
  const defChat = getEffectiveTelegramDefaultChatId(customBaseDir);
  const allowed = getAllowedTelegramChatIds(customBaseDir);
  const state = loadTelegramState(customBaseDir);
  return {
    configured: Boolean(token),
    hasBotToken: Boolean(token),
    hasDefaultChatId: isStrictNumericTelegramChatId(defChat),
    defaultChatIdMasked: maskChatId(defChat),
    allowedChatIdsCount: allowed.length,
    allowlistConfigured: allowed.length > 0,
    allowlistEnforced: true,
    awaitingOwnerPair: Boolean(token) && allowed.length === 0,
    inboundReady: Boolean(token) && allowed.length > 0,
    preferTelegram: process.env.LARUA_PREFER_TELEGRAM === 'true',
    pollingActive: Boolean(telegramPollTimer),
    webhookConfigured: Boolean(state.webhookUrl),
    webhookUrl: state.webhookUrl,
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
  const botToken = getEffectiveTelegramBotToken(options.customBaseDir);
  if (!botToken) {
    return { ok: false, status: 400, error: 'TELEGRAM_BOT_TOKEN is not configured on the server.' };
  }

  const allowedChats = getAllowedTelegramChatIds(options.customBaseDir);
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
    getEffectiveTelegramDefaultChatId(options.customBaseDir);

  if (!targetChatId) {
    return {
      ok: false,
      status: 400,
      error: 'No Telegram chat ID provided and TELEGRAM_DEFAULT_CHAT_ID is unset.'
    };
  }

  if (!isTelegramChatIdAllowed(targetChatId, options.customBaseDir)) {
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

const TELEGRAM_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function inferTelegramImageMime(filePath: string, explicitMime?: string): string | null {
  const cleanExplicit = String(explicitMime || '').split(';')[0].trim().toLowerCase();
  if (cleanExplicit === 'image/jpg') return 'image/jpeg';
  if (
    cleanExplicit === 'image/jpeg' ||
    cleanExplicit === 'image/png' ||
    cleanExplicit === 'image/webp' ||
    cleanExplicit === 'image/gif'
  ) {
    return cleanExplicit;
  }
  const lowerPath = (filePath || '').toLowerCase();
  if (lowerPath.endsWith('.jpg') || lowerPath.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerPath.endsWith('.png')) return 'image/png';
  if (lowerPath.endsWith('.webp')) return 'image/webp';
  if (lowerPath.endsWith('.gif')) return 'image/gif';
  return null;
}

export async function downloadTelegramFile(
  botToken: string,
  fileId: string,
  options: {
    fetchImpl?: typeof fetch;
    customBaseDir?: string;
    preferredMimeType?: string;
    preferredFileName?: string;
  } = {}
): Promise<{ ok: boolean; attachment?: TelegramAttachment; error?: string }> {
  const cleanToken = (botToken || '').trim();
  const cleanFileId = (fileId || '').trim();
  if (!cleanToken || !cleanFileId) {
    return { ok: false, error: 'Bot token and file_id are required.' };
  }

  try {
    const metaUrl = `https://api.telegram.org/bot${encodeURIComponent(cleanToken)}/getFile?file_id=${encodeURIComponent(cleanFileId)}`;
    const metaRes = await gatedFetch(
      metaUrl,
      { method: 'GET' },
      {
        purpose: 'comms',
        customBaseDir: options.customBaseDir,
        fetchFn: options.fetchImpl,
        timeoutMs: 10000
      }
    );
    const metaData: any = await metaRes.json().catch(() => null);
    if (!metaRes.ok || !metaData?.ok || !metaData?.result?.file_path) {
      return {
        ok: false,
        error: metaData?.description || `Telegram getFile returned HTTP ${metaRes.status}`
      };
    }

    const rawFilePath = String(metaData.result.file_path || '').trim().replace(/^\/+/, '');
    if (!rawFilePath || rawFilePath.includes('..') || rawFilePath.includes('\\') || /^[a-zA-Z]+:/i.test(rawFilePath)) {
      return { ok: false, error: 'Rejected unsafe Telegram file_path.' };
    }

    const reportedSize = typeof metaData.result.file_size === 'number' ? metaData.result.file_size : 0;
    if (reportedSize > TELEGRAM_MAX_IMAGE_BYTES) {
      return { ok: false, error: `Telegram file exceeds ${TELEGRAM_MAX_IMAGE_BYTES} byte limit.` };
    }

    const mimeType = inferTelegramImageMime(rawFilePath, options.preferredMimeType);
    if (!mimeType) {
      return { ok: false, error: 'Unsupported Telegram attachment MIME type (expected JPEG, PNG, WEBP, or GIF).' };
    }

    const encodedSegments = rawFilePath
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    const fileUrl = `https://api.telegram.org/file/bot${encodeURIComponent(cleanToken)}/${encodedSegments}`;
    const binRes = await gatedFetch(
      fileUrl,
      { method: 'GET' },
      {
        purpose: 'comms',
        customBaseDir: options.customBaseDir,
        fetchFn: options.fetchImpl,
        timeoutMs: 15000
      }
    );
    if (!binRes.ok) {
      return { ok: false, error: `Telegram file download returned HTTP ${binRes.status}` };
    }

    const contentLengthHeader = binRes.headers?.get?.('content-length');
    const declaredLen = contentLengthHeader ? parseInt(contentLengthHeader, 10) : 0;
    if (!Number.isNaN(declaredLen) && declaredLen > TELEGRAM_MAX_IMAGE_BYTES) {
      return { ok: false, error: `Telegram file download exceeds ${TELEGRAM_MAX_IMAGE_BYTES} byte limit.` };
    }

    const arrayBuf = await binRes.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > TELEGRAM_MAX_IMAGE_BYTES) {
      return { ok: false, error: `Telegram image payload out of valid size bounds (${arrayBuf.byteLength} bytes).` };
    }

    const baseName =
      (options.preferredFileName || '').trim() ||
      path.posix.basename(rawFilePath) ||
      `telegram_image_${Date.now()}.jpg`;

    return {
      ok: true,
      attachment: {
        name: baseName,
        mimeType,
        data: Buffer.from(arrayBuf).toString('base64'),
        size: arrayBuf.byteLength
      }
    };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Failed to download Telegram file.' };
  }
}

async function extractInboundTelegramContent(
  botToken: string,
  msg: any,
  options: { fetchImpl?: typeof fetch; customBaseDir?: string }
): Promise<{
  text: string;
  hasMedia: boolean;
  attachments?: TelegramAttachment[];
} | null> {
  const rawText =
    typeof msg?.text === 'string'
      ? msg.text.trim()
      : typeof msg?.caption === 'string'
      ? msg.caption.trim()
      : '';

  let selectedFileId = '';
  let preferredMimeType: string | undefined;
  let preferredFileName: string | undefined;

  if (Array.isArray(msg?.photo) && msg.photo.length > 0) {
    const validPhotos = msg.photo.filter((p: any) => typeof p?.file_id === 'string' && p.file_id.trim());
    if (validPhotos.length > 0) {
      const largest = [...validPhotos].sort(
        (a: any, b: any) => (Number(a?.file_size) || 0) - (Number(b?.file_size) || 0)
      )[validPhotos.length - 1];
      selectedFileId = String(largest.file_id).trim();
    }
  } else if (
    msg?.document &&
    typeof msg.document.file_id === 'string' &&
    typeof msg.document.mime_type === 'string' &&
    msg.document.mime_type.toLowerCase().startsWith('image/')
  ) {
    selectedFileId = String(msg.document.file_id).trim();
    preferredMimeType = String(msg.document.mime_type).trim();
    preferredFileName = typeof msg.document.file_name === 'string' ? msg.document.file_name.trim() : undefined;
  }

  if (!rawText && !selectedFileId) {
    return null;
  }

  const attachments: TelegramAttachment[] = [];
  let mediaError: string | undefined;
  if (selectedFileId) {
    const dl = await downloadTelegramFile(botToken, selectedFileId, {
      fetchImpl: options.fetchImpl,
      customBaseDir: options.customBaseDir,
      preferredMimeType,
      preferredFileName
    });
    if (dl.ok && dl.attachment) {
      attachments.push(dl.attachment);
    } else if (dl.error) {
      mediaError = dl.error;
    }
  }

  const text =
    rawText ||
    (attachments.length > 0
      ? 'Please inspect this attached image.'
      : mediaError
      ? `I sent an image on Telegram, though downloading it failed (${mediaError}).`
      : '');

  if (!text) return null;

  return {
    text,
    hasMedia: Boolean(selectedFileId),
    ...(attachments.length > 0 ? { attachments } : {})
  };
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
  const botToken = getEffectiveTelegramBotToken(options.customBaseDir);
  if (!botToken) {
    return {
      ok: false,
      received: [],
      ignoredUnauthorized: 0,
      lastUpdateId: 0,
      error: 'TELEGRAM_BOT_TOKEN is not configured.'
    };
  }

  let state = loadTelegramState(options.customBaseDir);
  if (state.webhookUrl && isAiStudioAuthProxyUrl(state.webhookUrl)) {
    const cleared = await deleteTelegramWebhook({
      fetchImpl: options.fetchImpl,
      customBaseDir: options.customBaseDir
    });
    if (cleared.ok) {
      state = loadTelegramState(options.customBaseDir);
    } else {
      delete state.webhookUrl;
      delete state.webhookConfiguredAt;
      saveTelegramState(state, options.customBaseDir);
    }
  }

  const offset = state.lastUpdateId > 0 ? state.lastUpdateId + 1 : undefined;
  const params = new URLSearchParams();
  if (offset !== undefined) params.set('offset', String(offset));
  params.set('limit', String(options.limit ?? 25));
  params.set('timeout', String(options.timeoutSec ?? 0));

  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/getUpdates?${params.toString()}`;

  try {
    const timeoutMs = Math.max(8500, ((options.timeoutSec ?? 0) + 5) * 1000);
    let res = await gatedFetch(
      url,
      { method: 'GET' },
      {
        purpose: 'comms',
        customBaseDir: options.customBaseDir,
        fetchFn: options.fetchImpl,
        timeoutMs
      }
    );
    let data: any = await res.json().catch(() => null);
    if (
      (!res.ok || !data?.ok) &&
      (res.status === 409 || /webhook is active/i.test(String(data?.description || '')))
    ) {
      const cleared = await deleteTelegramWebhook({
        fetchImpl: options.fetchImpl,
        customBaseDir: options.customBaseDir
      });
      if (cleared.ok) {
        state = loadTelegramState(options.customBaseDir);
        res = await gatedFetch(
          url,
          { method: 'GET' },
          {
            purpose: 'comms',
            customBaseDir: options.customBaseDir,
            fetchFn: options.fetchImpl,
            timeoutMs
          }
        );
        data = await res.json().catch(() => null);
      }
    }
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
      const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id).trim() : '';
      if (!chatId) continue;

      // Enforce strict numeric chat-ID allowlist BEFORE downloading any media attachments
      if (getAllowedTelegramChatIds(options.customBaseDir).length === 0) {
        if (!tryAutoPairOwnerTelegramChatId(chatId, options.customBaseDir)) {
          ignoredUnauthorized++;
          continue;
        }
      } else if (!isTelegramChatIdAllowed(chatId, options.customBaseDir)) {
        ignoredUnauthorized++;
        continue;
      }

      const content = await extractInboundTelegramContent(botToken, msg, {
        fetchImpl: options.fetchImpl,
        customBaseDir: options.customBaseDir
      });
      if (!content) continue;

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
        text: content.text,
        dateUnix: typeof msg?.date === 'number' ? msg.date : Math.floor(Date.now() / 1000),
        ...(content.attachments ? { attachments: content.attachments } : {})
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
  if (!isTelegramConfigured(options.customBaseDir)) return false;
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

export function getTelegramWebhookSecret(customBaseDir?: string): string {
  const explicit = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim().replace(/[^A-Za-z0-9_-]/g, '');
  if (explicit.length >= 16) {
    return explicit.slice(0, 128);
  }
  const botToken = getEffectiveTelegramBotToken(customBaseDir);
  if (!botToken) return '';
  return crypto
    .createHmac('sha256', botToken)
    .update('larua-telegram-webhook-secret-v1')
    .digest('base64url')
    .slice(0, 40);
}

export function verifyTelegramWebhookRequestSecret(providedHeader?: string, customBaseDir?: string): boolean {
  const expected = getTelegramWebhookSecret(customBaseDir);
  const actual = typeof providedHeader === 'string' ? providedHeader.trim() : '';
  if (!expected || !actual) return false;
  const expBuf = Buffer.from(expected, 'utf8');
  const actBuf = Buffer.from(actual, 'utf8');
  if (expBuf.length !== actBuf.length) return false;
  return crypto.timingSafeEqual(expBuf, actBuf);
}

export async function processTelegramWebhookUpdate(
  updatePayload: any,
  options: {
    fetchImpl?: typeof fetch;
    customBaseDir?: string;
    onMessage?: (msg: TelegramInboundMessage) => void | Promise<void>;
  } = {}
): Promise<{
  ok: boolean;
  accepted: boolean;
  ignoredUnauthorized?: boolean;
  duplicate?: boolean;
  inbound?: TelegramInboundMessage;
  error?: string;
}> {
  const botToken = getEffectiveTelegramBotToken(options.customBaseDir);
  if (!botToken) {
    return { ok: false, accepted: false, error: 'TELEGRAM_BOT_TOKEN is not configured.' };
  }

  const updateId = typeof updatePayload?.update_id === 'number' ? updatePayload.update_id : 0;
  const msg = updatePayload?.message || updatePayload?.edited_message;
  const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id).trim() : '';
  const hasPotentialContent =
    (typeof msg?.text === 'string' && msg.text.trim().length > 0) ||
    (typeof msg?.caption === 'string' && msg.caption.trim().length > 0) ||
    (Array.isArray(msg?.photo) && msg.photo.length > 0) ||
    (msg?.document && typeof msg.document.mime_type === 'string' && msg.document.mime_type.toLowerCase().startsWith('image/'));

  if (!updateId || !hasPotentialContent || !chatId) {
    return { ok: true, accepted: false };
  }

  const state = loadTelegramState(options.customBaseDir);
  const processedSet = new Set(state.processedUpdateIds);
  if (processedSet.has(updateId)) {
    return { ok: true, accepted: false, duplicate: true };
  }

  processedSet.add(updateId);
  if (updateId > state.lastUpdateId) {
    state.lastUpdateId = updateId;
  }
  state.processedUpdateIds = Array.from(processedSet).slice(-200);
  state.lastPollAt = new Date().toISOString();

  // Enforce strict numeric chat-ID allowlist BEFORE downloading any media attachments
  if (getAllowedTelegramChatIds(options.customBaseDir).length === 0) {
    if (!tryAutoPairOwnerTelegramChatId(chatId, options.customBaseDir)) {
      saveTelegramState(state, options.customBaseDir);
      return { ok: true, accepted: false, ignoredUnauthorized: true };
    }
  } else if (!isTelegramChatIdAllowed(chatId, options.customBaseDir)) {
    saveTelegramState(state, options.customBaseDir);
    return { ok: true, accepted: false, ignoredUnauthorized: true };
  }

  saveTelegramState(state, options.customBaseDir);

  const content = await extractInboundTelegramContent(botToken, msg, {
    fetchImpl: options.fetchImpl,
    customBaseDir: options.customBaseDir
  });
  if (!content) {
    return { ok: true, accepted: false };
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
    text: content.text,
    dateUnix: typeof msg?.date === 'number' ? msg.date : Math.floor(Date.now() / 1000),
    ...(content.attachments ? { attachments: content.attachments } : {})
  };

  if (options.onMessage) {
    await Promise.resolve(options.onMessage(inbound));
  }

  return { ok: true, accepted: true, inbound };
}

export async function registerTelegramWebhook(options: {
  webhookUrl: string;
  fetchImpl?: typeof fetch;
  customBaseDir?: string;
}): Promise<{
  ok: boolean;
  webhookUrl?: string;
  error?: string;
}> {
  const botToken = getEffectiveTelegramBotToken(options.customBaseDir);
  if (!botToken) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured.' };
  }

  let parsed: URL;
  try {
    parsed = new URL((options.webhookUrl || '').trim());
  } catch {
    return { ok: false, error: 'Invalid webhook URL.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isPrivateV4 = (() => {
    const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!m) return false;
    const o1 = parseInt(m[1], 10);
    const o2 = parseInt(m[2], 10);
    return (
      o1 === 0 ||
      o1 === 127 ||
      o1 === 10 ||
      (o1 === 172 && o2 >= 16 && o2 <= 31) ||
      (o1 === 192 && o2 === 168) ||
      (o1 === 169 && o2 === 254) ||
      (o1 === 100 && o2 >= 64 && o2 <= 127)
    );
  })();
  const isPrivateV6 =
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '::' ||
    host.includes('::ffff:') ||
    (host.includes(':') && /^(fc[0-9a-f]{0,2}:|fd[0-9a-f]{0,2}:|fe[89ab][0-9a-f]:)/i.test(host));
  if (
    parsed.protocol !== 'https:' ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateV4 ||
    isPrivateV6
  ) {
    return { ok: false, error: 'Telegram webhook URL must be a public https:// endpoint.' };
  }

  if (isAiStudioAuthProxyUrl(parsed.toString())) {
    const state = loadTelegramState(options.customBaseDir);
    if (state.webhookUrl && isAiStudioAuthProxyUrl(state.webhookUrl)) {
      await deleteTelegramWebhook({
        fetchImpl: options.fetchImpl,
        customBaseDir: options.customBaseDir
      });
    }
    return {
      ok: false,
      error:
        'AI Studio preview URLs sit behind Google browser sign-in and cannot receive external Telegram webhooks. Using HTTPS polling instead.'
    };
  }

  const secretToken = getTelegramWebhookSecret(options.customBaseDir);
  const apiUrl = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/setWebhook`;
  try {
    const res = await gatedFetch(
      apiUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: parsed.toString(),
          secret_token: secretToken,
          allowed_updates: ['message', 'edited_message']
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
        error: data?.description || `Telegram setWebhook returned HTTP ${res.status}`
      };
    }

    const state = loadTelegramState(options.customBaseDir);
    state.webhookUrl = parsed.toString();
    state.webhookConfiguredAt = new Date().toISOString();
    delete state.lastError;
    saveTelegramState(state, options.customBaseDir);

    return { ok: true, webhookUrl: parsed.toString() };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Telegram setWebhook failed' };
  }
}

export async function deleteTelegramWebhook(options: {
  dropPendingUpdates?: boolean;
  fetchImpl?: typeof fetch;
  customBaseDir?: string;
} = {}): Promise<{ ok: boolean; error?: string }> {
  const state = loadTelegramState(options.customBaseDir);
  const botToken = getEffectiveTelegramBotToken(options.customBaseDir);
  if (!botToken) {
    delete state.webhookUrl;
    delete state.webhookConfiguredAt;
    saveTelegramState(state, options.customBaseDir);
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured.' };
  }

  const apiUrl = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/deleteWebhook`;
  try {
    const res = await gatedFetch(
      apiUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          drop_pending_updates: Boolean(options.dropPendingUpdates)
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
        error: data?.description || `Telegram deleteWebhook returned HTTP ${res.status}`
      };
    }

    delete state.webhookUrl;
    delete state.webhookConfiguredAt;
    delete state.lastError;
    saveTelegramState(state, options.customBaseDir);
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Telegram deleteWebhook failed' };
  }
}

export async function dispatchReminderTelegramNotifications(
  reminders: ReminderItem[],
  options: {
    fetchImpl?: typeof fetch;
    customBaseDir?: string;
  } = {}
): Promise<{
  attempted: number;
  sent: number;
  skipped: number;
  errors: string[];
}> {
  if (!Array.isArray(reminders) || reminders.length === 0) {
    return { attempted: 0, sent: 0, skipped: 0, errors: [] };
  }
  if (!isTelegramConfigured(options.customBaseDir)) {
    return { attempted: 0, sent: 0, skipped: reminders.length, errors: [] };
  }
  const allowedChats = getAllowedTelegramChatIds(options.customBaseDir);
  if (allowedChats.length === 0) {
    return { attempted: 0, sent: 0, skipped: reminders.length, errors: [] };
  }

  const targetChatId =
    normalizeTelegramTarget(getEffectiveTelegramDefaultChatId(options.customBaseDir)) || allowedChats[0];
  if (!targetChatId || !isTelegramChatIdAllowed(targetChatId, options.customBaseDir)) {
    return { attempted: 0, sent: 0, skipped: reminders.length, errors: [] };
  }

  const state = loadTelegramState(options.customBaseDir);
  const deliveredSet = new Set(state.deliveredReminderIds || []);
  const profile = getEffectiveUserTemporalProfile({ customBaseDir: options.customBaseDir });

  let attempted = 0;
  let sent = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const r of reminders) {
    if (!r || !r.id || deliveredSet.has(r.id)) {
      skipped++;
      continue;
    }
    attempted++;
    const dueMs = Date.parse(r.dueAt);
    const whenFormatted = Number.isNaN(dueMs)
      ? r.dueAt
      : formatInTimezone(dueMs, r.timezone || profile.timezone, profile.utcOffsetMinutes);
    const text = `⏰ Larua Reminder: ${r.title}\nScheduled for: ${whenFormatted}`;
    const res = await sendTelegramBotMessage({
      chatId: targetChatId,
      text,
      fetchImpl: options.fetchImpl,
      customBaseDir: options.customBaseDir
    });
    if (res.ok) {
      sent++;
      deliveredSet.add(r.id);
      recordActionReceipt({
        actionType: 'sms_send',
        actor: 'reminder-monitor',
        capabilityUsed: 'telegram_bridge.dispatchReminderTelegramNotifications',
        riskLevel: 'low',
        reversible: false,
        rawInput: { reminderId: r.id, title: r.title },
        summary: `Sent Telegram reminder "${r.title}" to allowlisted chat ${maskChatId(targetChatId) || 'owner'}`,
        outcome: 'executed',
        changedTarget: '.sovereign_state/telegram_state.json',
        provenance: 'Reminder due trigger -> Telegram Bot HTTPS API'
      });
    } else if (res.error) {
      errors.push(res.error);
    }
  }

  if (sent > 0) {
    state.deliveredReminderIds = Array.from(deliveredSet).slice(-200);
    saveTelegramState(state, options.customBaseDir);
  }

  return { attempted, sent, skipped, errors };
}

export async function dispatchBoundedTaskCompletionTelegramNotification(
  task: BoundedTask,
  options: {
    fetchImpl?: typeof fetch;
    customBaseDir?: string;
  } = {}
): Promise<{ sent: boolean; skipped: boolean; error?: string }> {
  if (!task || !task.id) {
    return { sent: false, skipped: true };
  }
  if (task.status !== 'completed' && task.status !== 'awaiting_approval' && task.status !== 'failed') {
    return { sent: false, skipped: true };
  }
  if (!isTelegramConfigured(options.customBaseDir)) {
    return { sent: false, skipped: true };
  }
  const allowedChats = getAllowedTelegramChatIds(options.customBaseDir);
  if (allowedChats.length === 0) {
    return { sent: false, skipped: true };
  }
  const targetChatId =
    normalizeTelegramTarget(getEffectiveTelegramDefaultChatId(options.customBaseDir)) || allowedChats[0];
  if (!targetChatId || !isTelegramChatIdAllowed(targetChatId, options.customBaseDir)) {
    return { sent: false, skipped: true };
  }

  const dedupeKey = `${task.id}:${task.status}:${task.stepsExecuted}`;
  const state = loadTelegramState(options.customBaseDir);
  const deliveredSet = new Set(state.deliveredTaskIds || []);
  if (deliveredSet.has(dedupeKey)) {
    return { sent: false, skipped: true };
  }

  const text =
    task.status === 'completed'
      ? `✅ Larua Background Task Finished: ${task.objective.slice(0, 120)}\n\n${(
          task.finalSummary ||
          task.stopReason ||
          'Completed all planned steps cleanly.'
        ).slice(0, 800)}`
      : task.status === 'awaiting_approval'
      ? `⏸️ Larua Needs Your Approval: ${task.objective.slice(0, 120)}\n${(
          task.stopReason || 'Paused at an approval-gated step.'
        ).slice(0, 500)}`
      : `⚠️ Larua Background Task Halted: ${task.objective.slice(0, 120)}\n${(
          task.stopReason || 'Encountered a non-recoverable step error.'
        ).slice(0, 500)}`;

  const res = await sendTelegramBotMessage({
    chatId: targetChatId,
    text,
    fetchImpl: options.fetchImpl,
    customBaseDir: options.customBaseDir
  });

  if (res.ok) {
    deliveredSet.add(dedupeKey);
    state.deliveredTaskIds = Array.from(deliveredSet).slice(-200);
    saveTelegramState(state, options.customBaseDir);
    recordActionReceipt({
      actionType: 'sms_send',
      actor: 'autonomous-executive',
      capabilityUsed: 'telegram_bridge.dispatchBoundedTaskCompletionTelegramNotification',
      riskLevel: 'low',
      reversible: false,
      rawInput: { taskId: task.id, status: task.status },
      summary: `Sent Telegram background task update (${task.status}) for "${task.objective.slice(0, 60)}"`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/telegram_state.json',
      provenance: 'Background task completion -> Telegram Bot HTTPS API'
    });
    return { sent: true, skipped: false };
  }

  return { sent: false, skipped: false, error: res.error || 'Telegram task delivery failed' };
}
