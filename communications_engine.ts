import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  ActionReceipt,
  AndroidCompanionBridgeStatus,
  AssistantContact,
  CommunicationChannel,
  CommunicationDeliveryState,
  CommunicationEmailAttachment,
  CommunicationExecutionPath,
  CommunicationMessageRecord,
  CommunicationProviderStatus,
  CommunicationThreadSummary,
  JudgmentEvaluationResult
} from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { detectSensitiveDisclosure, evaluateAssistantActionJudgment } from './assistant_judgment.js';
import { appendExperientialEntry, appendHistoricalEntry } from './open_memory_store.js';
import { searchMemories } from './larua_memory_engine.js';
import { sanitizeCredentialText } from './llm_connection_manager.js';
import {
  enqueueAndroidOutboundSms,
  getAndroidBridgeStatus
} from './android_companion_bridge.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const COMMS_FILE = 'communications.json';
const MAX_MESSAGES = 300;
const MAX_CONTACTS = 250;
const MAX_IDEMPOTENCY_RECORDS = 500;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export interface IdempotencyLedgerRecord {
  key: string;
  channel: CommunicationChannel;
  operation: 'email_draft' | 'email_send' | 'sms_send';
  state: 'in_flight' | 'completed' | 'failed';
  status?: CommunicationMessageRecord['status'];
  deliveryState?: CommunicationDeliveryState;
  deliveryVerified?: boolean;
  executionPath?: CommunicationExecutionPath;
  recordId?: string;
  providerMessageId?: string;
  threadId?: string;
  attempts: number;
  recoverable?: boolean;
  errorCode?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CommunicationsStoreData {
  contacts: AssistantContact[];
  messages: CommunicationMessageRecord[];
  idempotencyRecords?: Record<string, IdempotencyLedgerRecord>;
  updatedAt: string;
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getCommsPath(customBaseDir?: string): string {
  const dir = customBaseDir || DEFAULT_STATE_DIR;
  ensureDir(dir);
  return path.join(dir, COMMS_FILE);
}

function safeWriteJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function loadCommunicationsStore(customBaseDir?: string): CommunicationsStoreData {
  const filePath = getCommsPath(customBaseDir);
  if (!fs.existsSync(filePath)) {
    return { contacts: [], messages: [], idempotencyRecords: {}, updatedAt: new Date().toISOString() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      contacts: Array.isArray(parsed?.contacts) ? parsed.contacts : [],
      messages: Array.isArray(parsed?.messages) ? parsed.messages : [],
      idempotencyRecords:
        parsed?.idempotencyRecords && typeof parsed.idempotencyRecords === 'object'
          ? parsed.idempotencyRecords
          : {},
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  } catch {
    return { contacts: [], messages: [], idempotencyRecords: {}, updatedAt: new Date().toISOString() };
  }
}

function pruneIdempotencyRecords(
  records: Record<string, IdempotencyLedgerRecord> | undefined
): Record<string, IdempotencyLedgerRecord> {
  if (!records || typeof records !== 'object') return {};
  const cutoff = Date.now() - IDEMPOTENCY_TTL_MS;
  const entries = Object.entries(records)
    .filter(([, rec]) => rec && Date.parse(rec.updatedAt || rec.createdAt || '') >= cutoff)
    .sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt))
    .slice(0, MAX_IDEMPOTENCY_RECORDS);
  return Object.fromEntries(entries);
}

function saveCommunicationsStore(store: CommunicationsStoreData, customBaseDir?: string): void {
  const safe: CommunicationsStoreData = {
    contacts: store.contacts.slice(0, MAX_CONTACTS),
    messages: store.messages.slice(0, MAX_MESSAGES),
    idempotencyRecords: pruneIdempotencyRecords(store.idempotencyRecords),
    updatedAt: new Date().toISOString()
  };
  safeWriteJson(getCommsPath(customBaseDir), safe);
}

export function normalizeEmailAddress(raw: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const angleMatch = raw.match(/<([^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)>/);
  const candidate = (angleMatch ? angleMatch[1] : raw).trim().toLowerCase();
  if (/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(candidate)) {
    return candidate;
  }
  return null;
}

export function normalizePhoneNumber(raw: string): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  if (hasPlus) {
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  }
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+${digits}`;
  }
  if (digits.length >= 8 && digits.length <= 15) {
    return `+${digits}`;
  }
  return null;
}

function maskPhone(raw?: string): string | undefined {
  if (!raw) return undefined;
  const norm = normalizePhoneNumber(raw) || raw.trim();
  if (norm.length <= 4) return '****';
  return `${norm.slice(0, 3)}***${norm.slice(-4)}`;
}

export function getGasRelayConfig(allowTestRelayUrl = false): {
  configured: boolean;
  validUrl: boolean;
  url?: string;
  relayHost?: string;
  callerId: string;
  hasSecret: boolean;
} {
  const rawUrl = (process.env.LARUA_GAS_RELAY_URL || '').trim();
  const secret = (process.env.LARUA_GAS_RELAY_SECRET || '').trim();
  const callerId = (process.env.LARUA_GAS_RELAY_CALLER_ID || 'larua-backend').trim() || 'larua-backend';

  if (!rawUrl || !secret) {
    return { configured: false, validUrl: false, callerId, hasSecret: Boolean(secret) };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { configured: false, validUrl: false, callerId, hasSecret: true };
  }

  const host = parsed.hostname.toLowerCase();
  const isOfficialGasHost =
    parsed.protocol === 'https:' &&
    ((host === 'script.google.com' && parsed.pathname.startsWith('/macros/')) ||
      host === 'script.googleusercontent.com');
  const isTestLoopback =
    allowTestRelayUrl &&
    process.env.NODE_ENV === 'test' &&
    (host === '127.0.0.1' || host === 'localhost') &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:');

  if (!isOfficialGasHost && !isTestLoopback) {
    return { configured: false, validUrl: false, callerId, hasSecret: true };
  }

  return {
    configured: true,
    validUrl: true,
    url: parsed.toString(),
    relayHost: parsed.host,
    callerId,
    hasSecret: true
  };
}

export function getCommunicationProviderStatus(customBaseDir?: string): CommunicationProviderStatus {
  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const fromNum = (process.env.TWILIO_FROM_NUMBER || '').trim();
  const ownerNum = (process.env.LARUA_OWNER_PHONE_NUMBER || '').trim();
  const webhookSecret = (process.env.TWILIO_WEBHOOK_AUTH_TOKEN || token).trim();
  const gasRelay = getGasRelayConfig();
  const androidCompanion = getAndroidBridgeStatus(customBaseDir);

  const missingEnvVars: string[] = [];
  if (!sid) missingEnvVars.push('TWILIO_ACCOUNT_SID');
  if (!token) missingEnvVars.push('TWILIO_AUTH_TOKEN');
  if (!fromNum) missingEnvVars.push('TWILIO_FROM_NUMBER');

  return {
    gmail: {
      mode: 'client_oauth_bearer',
      description: 'Gmail API accessed on behalf of the signed-in Google account via in-memory OAuth bearer token (with optional GAS fallback relay when configured).',
      requiresSignInPerSession: true
    },
    sms: {
      provider: 'twilio',
      configured: missingEnvVars.length === 0,
      hasAccountSid: Boolean(sid),
      hasAuthToken: Boolean(token),
      hasFromNumber: Boolean(fromNum),
      hasOwnerPhone: Boolean(ownerNum),
      fromNumberMasked: maskPhone(fromNum),
      ownerPhoneMasked: maskPhone(ownerNum),
      webhookSecretConfigured: Boolean(webhookSecret),
      missingEnvVars
    },
    androidCompanion,
    gasRelay: {
      configured: gasRelay.configured,
      relayHost: gasRelay.relayHost,
      callerId: gasRelay.callerId,
      supportedOperations: ['email_send', 'email_draft', 'email_list', 'email_read', 'sms_send']
    }
  };
}

// ==========================================
// CONTACTS & HISTORY RECOGNITION
// ==========================================

export function upsertContact(
  input: {
    name?: string;
    email?: string;
    phone?: string;
    relationship?: string;
    notes?: string;
    incrementInteraction?: boolean;
  },
  customBaseDir?: string
): AssistantContact {
  const store = loadCommunicationsStore(customBaseDir);
  const normEmail = input.email ? normalizeEmailAddress(input.email) : null;
  const normPhone = input.phone ? normalizePhoneNumber(input.phone) : null;
  const cleanName = (input.name || '').trim();
  const now = new Date().toISOString();

  let existing = store.contacts.find((c) => {
    if (normEmail && c.emails.includes(normEmail)) return true;
    if (normPhone && c.phones.includes(normPhone)) return true;
    if (cleanName && c.name.toLowerCase() === cleanName.toLowerCase()) return true;
    return false;
  });

  if (existing) {
    if (cleanName && (!existing.name || existing.name === normEmail || existing.name === normPhone)) {
      existing.name = cleanName;
    }
    if (normEmail && !existing.emails.includes(normEmail)) {
      existing.emails.push(normEmail);
    }
    if (normPhone && !existing.phones.includes(normPhone)) {
      existing.phones.push(normPhone);
    }
    if (input.relationship) existing.relationship = input.relationship.trim();
    if (input.notes) existing.notes = sanitizeCredentialText(input.notes).slice(0, 400);
    if (input.incrementInteraction) {
      existing.interactionCount += 1;
      existing.lastContactAt = now;
    }
    existing.updatedAt = now;
    saveCommunicationsStore(store, customBaseDir);
    return existing;
  }

  const created: AssistantContact = {
    id: `cnt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    name: cleanName || normEmail || normPhone || 'Unnamed Contact',
    emails: normEmail ? [normEmail] : [],
    phones: normPhone ? [normPhone] : [],
    relationship: input.relationship?.trim(),
    notes: input.notes ? sanitizeCredentialText(input.notes).slice(0, 400) : undefined,
    lastContactAt: input.incrementInteraction ? now : undefined,
    interactionCount: input.incrementInteraction ? 1 : 0,
    createdAt: now,
    updatedAt: now
  };
  store.contacts.unshift(created);
  saveCommunicationsStore(store, customBaseDir);
  return created;
}

export function listContacts(customBaseDir?: string): AssistantContact[] {
  return loadCommunicationsStore(customBaseDir).contacts;
}

export function findContacts(query: string, customBaseDir?: string): AssistantContact[] {
  const q = (query || '').trim().toLowerCase();
  const all = listContacts(customBaseDir);
  if (!q) return all;
  const normPhone = normalizePhoneNumber(q);
  return all.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      c.emails.some((e) => e.toLowerCase().includes(q)) ||
      c.phones.some((p) => p.includes(q) || (normPhone ? p === normPhone : false)) ||
      (c.relationship && c.relationship.toLowerCase().includes(q))
  );
}

function resolveParticipantTarget(
  rawTarget: string,
  channel: CommunicationChannel,
  customBaseDir?: string
): {
  resolved?: string;
  contactName?: string;
  ambiguousMatches?: string[];
  invalidSyntax?: boolean;
  syntaxError?: string;
} {
  const clean = (rawTarget || '').trim();
  if (!clean) return {};

  if (channel === 'email') {
    const direct = normalizeEmailAddress(clean);
    if (direct) {
      const matched = findContacts(direct, customBaseDir)[0];
      return { resolved: direct, contactName: matched?.name };
    }
    const matches = findContacts(clean, customBaseDir).filter((c) => c.emails.length > 0);
    if (matches.length === 1) {
      return { resolved: matches[0].emails[0], contactName: matches[0].name };
    }
    if (matches.length > 1) {
      return { ambiguousMatches: matches.map((m) => `${m.name} <${m.emails[0]}>`) };
    }
    if (clean.includes('@') || /^[^\s]+\.[^\s]+$/.test(clean)) {
      return {
        invalidSyntax: true,
        syntaxError: `Invalid email address format: "${clean}". Provide a valid email like name@example.com.`
      };
    }
    return {};
  }

  // SMS resolution
  if (/^(me|myself|owner|my phone)$/i.test(clean)) {
    const ownerPhone = normalizePhoneNumber(process.env.LARUA_OWNER_PHONE_NUMBER || '');
    if (ownerPhone) {
      return { resolved: ownerPhone, contactName: 'Owner' };
    }
    return {};
  }
  const directPhone = normalizePhoneNumber(clean);
  if (directPhone) {
    const matched = findContacts(directPhone, customBaseDir)[0];
    return { resolved: directPhone, contactName: matched?.name };
  }
  const matches = findContacts(clean, customBaseDir).filter((c) => c.phones.length > 0);
  if (matches.length === 1) {
    return { resolved: matches[0].phones[0], contactName: matches[0].name };
  }
  if (matches.length > 1) {
    return { ambiguousMatches: matches.map((m) => `${m.name} (${m.phones[0]})`) };
  }
  if (/[0-9+]/.test(clean)) {
    return {
      invalidSyntax: true,
      syntaxError: `Invalid phone number format: "${clean}". Provide an E.164 number (e.g. +14155550199) or 10-digit US number.`
    };
  }
  return {};
}

function appendCommunicationRecord(
  record: Omit<CommunicationMessageRecord, 'id' | 'timestamp' | 'updatedAt'>,
  customBaseDir?: string
): CommunicationMessageRecord {
  const store = loadCommunicationsStore(customBaseDir);
  const now = new Date().toISOString();
  const full: CommunicationMessageRecord = {
    ...record,
    id: `msg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: now,
    updatedAt: now
  };
  store.messages.unshift(full);
  saveCommunicationsStore(store, customBaseDir);
  return full;
}

function countRecentDuplicates(
  channel: CommunicationChannel,
  participant: string,
  bodyPreview: string,
  windowMs = 5 * 60 * 1000,
  customBaseDir?: string
): number {
  const store = loadCommunicationsStore(customBaseDir);
  const cutoff = Date.now() - windowMs;
  const targetNorm = participant.toLowerCase();
  const previewNorm = sanitizeCredentialText(bodyPreview).trim().toLowerCase().slice(0, 180);
  return store.messages.filter(
    (m) =>
      m.channel === channel &&
      m.direction === 'outbound' &&
      (m.status === 'sent' || m.status === 'delivered' || m.status === 'queued') &&
      m.participant.toLowerCase() === targetNorm &&
      m.bodyPreview.trim().toLowerCase().slice(0, 180) === previewNorm &&
      Date.parse(m.timestamp) >= cutoff
  ).length;
}

export function getCommunicationHistory(
  options: {
    channel?: CommunicationChannel;
    participant?: string;
    status?: CommunicationMessageRecord['status'];
    limit?: number;
    customBaseDir?: string;
  } = {}
): {
  messages: CommunicationMessageRecord[];
  threads: CommunicationThreadSummary[];
} {
  const store = loadCommunicationsStore(options.customBaseDir);
  let filtered = store.messages;
  if (options.channel) {
    filtered = filtered.filter((m) => m.channel === options.channel);
  }
  if (options.status) {
    filtered = filtered.filter((m) => m.status === options.status);
  }
  if (options.participant) {
    const q = options.participant.trim().toLowerCase();
    const normPhone = normalizePhoneNumber(q);
    filtered = filtered.filter(
      (m) =>
        m.participant.toLowerCase().includes(q) ||
        (m.participantName && m.participantName.toLowerCase().includes(q)) ||
        (normPhone ? m.participant === normPhone : false)
    );
  }

  const limit = Math.max(1, Math.min(options.limit || 50, 200));
  const messages = filtered.slice(0, limit);

  const threadMap = new Map<string, CommunicationThreadSummary>();
  for (const m of filtered) {
    const tid = m.threadId || `${m.channel}:${m.participant.toLowerCase()}`;
    const existing = threadMap.get(tid);
    if (!existing) {
      threadMap.set(tid, {
        threadId: tid,
        channel: m.channel,
        subject: m.subject,
        participants: [m.participant],
        messageCount: 1,
        lastDirection: m.direction,
        lastStatus: m.status,
        lastPreview: m.bodyPreview,
        lastMessageAt: m.timestamp
      });
    } else {
      existing.messageCount += 1;
      if (!existing.participants.includes(m.participant)) {
        existing.participants.push(m.participant);
      }
      if (!existing.subject && m.subject) existing.subject = m.subject;
    }
  }

  return {
    messages,
    threads: Array.from(threadMap.values()).slice(0, 40)
  };
}

// ==========================================
// GMAIL REST API INTEGRATION (NO MOCKING)
// ==========================================

export type FetchLike = typeof fetch;

function decodeBase64Url(input: string): string {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  const padded = pad ? normalized + '='.repeat(4 - pad) : normalized;
  return Buffer.from(padded, 'base64').toString('utf8');
}

function encodeBase64Url(input: string): string {
  return Buffer.from(input, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function stripHeaderInjection(value: string): string {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

export interface OutboundEmailAttachment {
  filename: string;
  mimeType?: string;
  dataBase64: string;
}

function buildRawRfc2822Email(input: {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: OutboundEmailAttachment[];
}): string {
  const headers: string[] = [
    `To: ${stripHeaderInjection(input.to)}`,
    `Subject: ${stripHeaderInjection(input.subject)}`,
    'MIME-Version: 1.0'
  ];
  if (input.cc?.trim()) {
    headers.push(`Cc: ${stripHeaderInjection(input.cc)}`);
  }
  if (input.inReplyTo?.trim()) {
    headers.push(`In-Reply-To: ${stripHeaderInjection(input.inReplyTo)}`);
  }
  if (input.references?.trim()) {
    headers.push(`References: ${stripHeaderInjection(input.references)}`);
  }

  if (Array.isArray(input.attachments) && input.attachments.length > 0) {
    const boundary = `----=_Part_${crypto.randomBytes(12).toString('hex')}`;
    headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
    let raw = headers.join('\r\n') + '\r\n\r\n';
    raw += `--${boundary}\r\n`;
    raw += 'Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: 7bit\r\n\r\n';
    raw += input.body + '\r\n\r\n';

    for (const att of input.attachments) {
      const fn = stripHeaderInjection(att.filename || 'attachment');
      const mime = stripHeaderInjection(att.mimeType || 'application/octet-stream');
      const b64 = (att.dataBase64 || '').replace(/[\r\n\s]+/g, '');
      raw += `--${boundary}\r\n`;
      raw += `Content-Type: ${mime}; name="${fn}"\r\n`;
      raw += `Content-Disposition: attachment; filename="${fn}"\r\n`;
      raw += 'Content-Transfer-Encoding: base64\r\n\r\n';
      const chunked = b64.match(/.{1,76}/g)?.join('\r\n') || b64;
      raw += chunked + '\r\n\r\n';
    }
    raw += `--${boundary}--\r\n`;
    return encodeBase64Url(raw);
  }

  headers.push('Content-Type: text/plain; charset="UTF-8"');
  return encodeBase64Url(`${headers.join('\r\n')}\r\n\r\n${input.body}`);
}

export function extractAttachmentsFromGmailPayload(payload: any): CommunicationEmailAttachment[] {
  const list: CommunicationEmailAttachment[] = [];
  function traverse(part: any) {
    if (!part) return;
    if (part.filename && (part.body?.attachmentId || part.body?.data)) {
      list.push({
        filename: String(part.filename),
        mimeType: String(part.mimeType || 'application/octet-stream'),
        size: Number(part.body?.size || 0),
        attachmentId: part.body?.attachmentId ? String(part.body.attachmentId) : undefined
      });
    }
    if (Array.isArray(part.parts)) {
      for (const sub of part.parts) {
        traverse(sub);
      }
    }
  }
  traverse(payload);
  return list;
}

function extractEmailHeader(headers: Array<{ name: string; value: string }> | undefined, targetName: string): string {
  if (!Array.isArray(headers)) return '';
  const lower = targetName.toLowerCase();
  const found = headers.find((h) => String(h.name || '').toLowerCase() === lower);
  return found?.value || '';
}

function extractPlainTextFromGmailPayload(payload: any): string {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (part.mimeType === 'text/plain' && part.body?.data) {
        return decodeBase64Url(part.body.data);
      }
    }
    for (const part of payload.parts) {
      const nested = extractPlainTextFromGmailPayload(part);
      if (nested) return nested;
    }
  }
  if (payload.body?.data) {
    return decodeBase64Url(payload.body.data)
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return '';
}

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function stableJsonStringify(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return '[' + obj.map((v) => (v === undefined ? 'null' : stableJsonStringify(v))).join(',') + ']';
  }
  const rec = obj as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(rec[k])}`).join(',') + '}';
}

async function fetchWithTransientRetry(
  url: string,
  init: RequestInit,
  options: {
    fetchImpl?: FetchLike;
    maxRetries?: number;
    retryDelayMs?: number;
  } = {}
): Promise<{
  ok: boolean;
  status: number;
  data: any;
  rawText: string;
  error?: string;
  networkError: boolean;
  attempts: number;
}> {
  const fetchImpl = options.fetchImpl || fetch;
  const maxRetries = Math.max(0, Math.min(options.maxRetries ?? 2, 4));
  const baseDelayMs =
    options.retryDelayMs !== undefined
      ? Math.max(0, options.retryDelayMs)
      : process.env.NODE_ENV === 'test'
      ? 2
      : 180;

  let attempts = 0;
  while (attempts <= maxRetries) {
    attempts += 1;
    try {
      const res = await fetchImpl(url, init);
      const rawText = await res.text();
      let parsed: any = null;
      try {
        parsed = rawText ? JSON.parse(rawText) : {};
      } catch {
        parsed = { raw: rawText };
      }

      if (res.ok) {
        return { ok: true, status: res.status, data: parsed, rawText, networkError: false, attempts };
      }

      if (isTransientHttpStatus(res.status) && attempts <= maxRetries) {
        if (baseDelayMs > 0) {
          await new Promise((r) => setTimeout(r, baseDelayMs * attempts));
        }
        continue;
      }

      const apiMsg =
        parsed?.error?.message ||
        parsed?.message ||
        parsed?.error_description ||
        parsed?.error_message ||
        (typeof parsed?.error === 'string' ? parsed.error : '') ||
        `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        data: parsed,
        rawText,
        error: String(apiMsg),
        networkError: false,
        attempts
      };
    } catch (err: any) {
      if (attempts <= maxRetries) {
        if (baseDelayMs > 0) {
          await new Promise((r) => setTimeout(r, baseDelayMs * attempts));
        }
        continue;
      }
      return {
        ok: false,
        status: 0,
        data: null,
        rawText: '',
        error: err?.message || 'Network failure contacting external provider',
        networkError: true,
        attempts
      };
    }
  }

  return {
    ok: false,
    status: 0,
    data: null,
    rawText: '',
    error: 'Exhausted provider retries',
    networkError: true,
    attempts
  };
}

export function buildSignedGasRelayEnvelope(
  operation: 'email_send' | 'email_draft' | 'email_list' | 'email_read' | 'sms_send',
  payload: Record<string, unknown>,
  options: {
    secret: string;
    callerId?: string;
    idempotencyKey?: string;
    timestamp?: number;
    nonce?: string;
  }
): {
  version: '1';
  callerId: string;
  operation: string;
  timestamp: number;
  nonce: string;
  idempotencyKey: string;
  payloadHash: string;
  signature: string;
  payload: Record<string, unknown>;
} {
  const callerId = (options.callerId || 'larua-backend').trim() || 'larua-backend';
  const timestamp = options.timestamp ?? Date.now();
  const nonce = options.nonce || crypto.randomBytes(16).toString('hex');
  const idempotencyKey = (options.idempotencyKey || '').trim();
  const payloadHash = crypto.createHash('sha256').update(stableJsonStringify(payload), 'utf8').digest('hex');
  const signingInput = ['v1', callerId, operation, String(timestamp), nonce, idempotencyKey, payloadHash].join('|');
  const signature = crypto.createHmac('sha256', options.secret).update(signingInput, 'utf8').digest('hex');

  return {
    version: '1',
    callerId,
    operation,
    timestamp,
    nonce,
    idempotencyKey,
    payloadHash,
    signature,
    payload
  };
}

async function callGasRelay(
  operation: 'email_send' | 'email_draft' | 'email_list' | 'email_read' | 'sms_send',
  payload: Record<string, unknown>,
  options: {
    idempotencyKey?: string;
    fetchImpl?: FetchLike;
    maxRetries?: number;
    retryDelayMs?: number;
    allowTestRelayUrl?: boolean;
  } = {}
): Promise<{
  ok: boolean;
  status: number;
  data: any;
  error?: string;
  errorCode?: string;
  recoverable: boolean;
  networkError: boolean;
  attempts: number;
}> {
  const cfg = getGasRelayConfig(Boolean(options.allowTestRelayUrl));
  const secret = (process.env.LARUA_GAS_RELAY_SECRET || '').trim();
  if (!cfg.configured || !cfg.url || !secret) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'Google Apps Script fallback relay is not configured.',
      errorCode: 'GAS_RELAY_UNCONFIGURED',
      recoverable: true,
      networkError: false,
      attempts: 0
    };
  }

  const envelope = buildSignedGasRelayEnvelope(operation, payload, {
    secret,
    callerId: cfg.callerId,
    idempotencyKey: options.idempotencyKey
  });

  const res = await fetchWithTransientRetry(
    cfg.url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(envelope)
    },
    {
      fetchImpl: options.fetchImpl,
      maxRetries: options.maxRetries ?? 2,
      retryDelayMs: options.retryDelayMs
    }
  );

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data: res.data,
      error: res.error || `GAS relay returned HTTP ${res.status}`,
      errorCode: res.networkError ? 'GAS_RELAY_NETWORK_ERROR' : 'GAS_RELAY_HTTP_ERROR',
      recoverable: res.networkError || isTransientHttpStatus(res.status),
      networkError: res.networkError,
      attempts: res.attempts
    };
  }

  if (!res.data || res.data.ok !== true) {
    const errCode = String(res.data?.errorCode || 'GAS_RELAY_ERROR');
    return {
      ok: false,
      status: res.status,
      data: res.data,
      error: String(res.data?.error || 'GAS relay rejected the operation'),
      errorCode: errCode,
      recoverable:
        typeof res.data?.recoverable === 'boolean'
          ? res.data.recoverable
          : !['INVALID_RECIPIENT', 'INVALID_MESSAGE', 'INVALID_SIGNATURE', 'UNAUTHORIZED_CALLER'].includes(errCode),
      networkError: false,
      attempts: res.attempts
    };
  }

  return {
    ok: true,
    status: res.status,
    data: res.data,
    recoverable: false,
    networkError: false,
    attempts: res.attempts
  };
}

function classifyGmailHttpError(status: number, message?: string): {
  errorCode: string;
  authExpired: boolean;
  recoverable: boolean;
} {
  const lower = String(message || '').toLowerCase();
  if (
    status === 401 ||
    lower.includes('invalid credentials') ||
    lower.includes('invalid_grant') ||
    lower.includes('unauthenticated') ||
    lower.includes('token expired')
  ) {
    return { errorCode: 'GMAIL_AUTH_EXPIRED', authExpired: true, recoverable: true };
  }
  if (status === 403) {
    return { errorCode: 'GMAIL_AUTH_REQUIRED', authExpired: false, recoverable: true };
  }
  if (status === 0) {
    return { errorCode: 'GMAIL_NETWORK_ERROR', authExpired: false, recoverable: true };
  }
  if (isTransientHttpStatus(status)) {
    return { errorCode: 'GMAIL_API_ERROR', authExpired: false, recoverable: true };
  }
  return { errorCode: 'GMAIL_API_ERROR', authExpired: false, recoverable: false };
}

async function gmailApiJson(
  endpointPath: string,
  accessToken: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch,
  retryOpts: { maxRetries?: number; retryDelayMs?: number } = {}
): Promise<{
  ok: boolean;
  status: number;
  data: any;
  error?: string;
  networkError?: boolean;
  attempts?: number;
}> {
  if (!accessToken || !accessToken.trim()) {
    return {
      ok: false,
      status: 401,
      data: null,
      error: 'Gmail is not connected for this browser session. Sign in with Google to authorize Gmail access.',
      networkError: false,
      attempts: 0
    };
  }
  const url = `https://gmail.googleapis.com/gmail/v1/users/me/${endpointPath.replace(/^\/+/, '')}`;
  const res = await fetchWithTransientRetry(
    url,
    {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken.trim()}`,
        'Content-Type': 'application/json',
        ...(init.headers || {})
      }
    },
    {
      fetchImpl,
      maxRetries: retryOpts.maxRetries ?? 2,
      retryDelayMs: retryOpts.retryDelayMs
    }
  );
  if (!res.ok) {
    const apiMsg =
      res.data?.error?.message ||
      res.data?.error_description ||
      res.data?.error ||
      res.error ||
      `Gmail API returned HTTP ${res.status}`;
    return {
      ok: false,
      status: res.status,
      data: res.data,
      error: String(apiMsg),
      networkError: res.networkError,
      attempts: res.attempts
    };
  }
  return { ok: true, status: res.status, data: res.data, networkError: false, attempts: res.attempts };
}

export async function listOrSearchEmails(
  options: {
    accessToken: string;
    query?: string;
    maxResults?: number;
    labelIds?: string[];
    fetchImpl?: FetchLike;
    customBaseDir?: string;
    maxRetries?: number;
    retryDelayMs?: number;
    forceGasRelay?: boolean;
    allowTestRelayUrl?: boolean;
  }
): Promise<{
  success: boolean;
  errorCode?: string;
  error?: string;
  executionPath?: CommunicationExecutionPath;
  recoverable?: boolean;
  attempts?: number;
  messages?: Array<{
    id: string;
    threadId: string;
    subject: string;
    from: string;
    to: string;
    date: string;
    snippet: string;
    labelIds: string[];
    unread: boolean;
  }>;
  receipt?: ActionReceipt;
}> {
  const maxResults = Math.max(1, Math.min(options.maxResults || 10, 25));
  const gasRelayCfg = getGasRelayConfig(Boolean(options.allowTestRelayUrl));
  const retryOpts = { maxRetries: options.maxRetries, retryDelayMs: options.retryDelayMs };

  const tryGasListFallback = async (fallbackReason?: string) => {
    const relayRes = await callGasRelay(
      'email_list',
      {
        query: options.query?.trim() || '',
        maxResults,
        labelIds: Array.isArray(options.labelIds) ? options.labelIds : []
      },
      {
        fetchImpl: options.fetchImpl,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs,
        allowTestRelayUrl: options.allowTestRelayUrl
      }
    );

    if (!relayRes.ok) {
      const receipt = recordActionReceipt({
        actionType: 'email_read',
        actor: 'larua-gas-relay',
        capabilityUsed: 'communications_engine.listOrSearchEmails (gas_relay)',
        riskLevel: 'low',
        reversible: true,
        rawInput: { query: options.query, maxResults, fallbackReason },
        summary: `GAS relay email list failed (${relayRes.errorCode}): ${relayRes.error}`,
        outcome: 'failed',
        reasonIfBlocked: relayRes.error,
        provenance: 'Google Apps Script Relay'
      });
      return {
        success: false,
        errorCode: relayRes.errorCode || 'GAS_RELAY_ERROR',
        error: relayRes.error,
        executionPath: 'gas_relay' as CommunicationExecutionPath,
        recoverable: relayRes.recoverable,
        attempts: relayRes.attempts,
        receipt
      };
    }

    const relayMessages = Array.isArray(relayRes.data?.messages) ? relayRes.data.messages : [];
    const normalizedMessages = relayMessages.map((m: any) => {
      const from = String(m?.from || '');
      if (from) {
        const senderEmail = normalizeEmailAddress(from);
        const senderName = from.replace(/<[^>]+>/g, '').replace(/"/g, '').trim();
        if (senderEmail) {
          upsertContact({ name: senderName || senderEmail, email: senderEmail }, options.customBaseDir);
        }
      }
      return {
        id: String(m?.id || ''),
        threadId: String(m?.threadId || ''),
        subject: String(m?.subject || '(no subject)'),
        from,
        to: String(m?.to || ''),
        date: String(m?.date || ''),
        snippet: String(m?.snippet || ''),
        labelIds: Array.isArray(m?.labelIds) ? m.labelIds : [],
        unread: Boolean(m?.unread)
      };
    });

    const receipt = recordActionReceipt({
      actionType: 'email_read',
      actor: 'larua-gas-relay',
      capabilityUsed: 'communications_engine.listOrSearchEmails (gas_relay)',
      riskLevel: 'low',
      reversible: true,
      rawInput: { query: options.query || '', maxResults, fallbackReason },
      summary: `Listed ${normalizedMessages.length} Gmail message(s) via GAS relay${options.query ? ` matching "${options.query}"` : ''}`,
      outcome: 'executed',
      provenance: 'Google Apps Script Relay'
    });

    return {
      success: true,
      executionPath: 'gas_relay' as CommunicationExecutionPath,
      recoverable: false,
      attempts: relayRes.attempts,
      messages: normalizedMessages,
      receipt
    };
  };

  if (options.forceGasRelay) {
    return tryGasListFallback('forceGasRelay');
  }

  if (!options.accessToken || !options.accessToken.trim()) {
    if (gasRelayCfg.configured) {
      return tryGasListFallback('missing_gmail_oauth_token');
    }
    return {
      success: false,
      errorCode: 'GMAIL_AUTH_REQUIRED',
      error: 'Gmail is not connected. Sign in with Google first so Larua can read your inbox with permission.',
      executionPath: 'none',
      recoverable: true,
      attempts: 0
    };
  }

  const params = new URLSearchParams({ maxResults: String(maxResults) });
  if (options.query?.trim()) params.set('q', options.query.trim());
  if (Array.isArray(options.labelIds) && options.labelIds.length > 0) {
    for (const lid of options.labelIds) params.append('labelIds', lid);
  }

  const listRes = await gmailApiJson(`messages?${params.toString()}`, options.accessToken, {}, options.fetchImpl, retryOpts);
  if (!listRes.ok) {
    const classified = classifyGmailHttpError(listRes.status, listRes.error);
    if (classified.authExpired && gasRelayCfg.configured) {
      const relayOutcome = await tryGasListFallback('direct_gmail_auth_expired');
      if (relayOutcome.success) return relayOutcome;
    }

    const receipt = recordActionReceipt({
      actionType: 'email_read',
      actor: 'larua-gmail',
      capabilityUsed: 'communications_engine.listOrSearchEmails',
      riskLevel: 'low',
      reversible: true,
      rawInput: { query: options.query, maxResults },
      summary: `Gmail search failed (${listRes.status}): ${listRes.error}`,
      outcome: 'failed',
      reasonIfBlocked: listRes.error,
      provenance: 'Gmail REST API'
    });
    return {
      success: false,
      errorCode: classified.errorCode,
      error: listRes.error,
      executionPath: 'direct_gmail_api',
      recoverable: classified.recoverable,
      attempts: listRes.attempts,
      receipt
    };
  }

  const refs: Array<{ id: string; threadId: string }> = Array.isArray(listRes.data?.messages)
    ? listRes.data.messages
    : [];
  const detailed: Array<{
    id: string;
    threadId: string;
    subject: string;
    from: string;
    to: string;
    date: string;
    snippet: string;
    labelIds: string[];
    unread: boolean;
  }> = [];

  for (const ref of refs.slice(0, maxResults)) {
    const msgRes = await gmailApiJson(
      `messages/${encodeURIComponent(ref.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Date`,
      options.accessToken,
      {},
      options.fetchImpl,
      retryOpts
    );
    if (msgRes.ok && msgRes.data) {
      const hdrs = msgRes.data.payload?.headers;
      const from = extractEmailHeader(hdrs, 'From');
      const to = extractEmailHeader(hdrs, 'To');
      const subject = extractEmailHeader(hdrs, 'Subject') || '(no subject)';
      const date = extractEmailHeader(hdrs, 'Date');
      const labels: string[] = Array.isArray(msgRes.data.labelIds) ? msgRes.data.labelIds : [];
      if (from) {
        const senderEmail = normalizeEmailAddress(from);
        const senderName = from.replace(/<[^>]+>/g, '').replace(/"/g, '').trim();
        if (senderEmail) {
          upsertContact(
            { name: senderName || senderEmail, email: senderEmail },
            options.customBaseDir
          );
        }
      }
      detailed.push({
        id: msgRes.data.id || ref.id,
        threadId: msgRes.data.threadId || ref.threadId,
        subject,
        from,
        to,
        date,
        snippet: String(msgRes.data.snippet || ''),
        labelIds: labels,
        unread: labels.includes('UNREAD')
      });
    }
  }

  const receipt = recordActionReceipt({
    actionType: 'email_read',
    actor: 'larua-gmail',
    capabilityUsed: 'communications_engine.listOrSearchEmails',
    riskLevel: 'low',
    reversible: true,
    rawInput: { query: options.query || '', maxResults },
    summary: `Listed ${detailed.length} Gmail message(s)${options.query ? ` matching "${options.query}"` : ''}`,
    outcome: 'executed',
    provenance: 'Gmail REST API'
  });

  return {
    success: true,
    executionPath: 'direct_gmail_api',
    recoverable: false,
    attempts: listRes.attempts,
    messages: detailed,
    receipt
  };
}

export async function readEmailOrThread(
  options: {
    accessToken: string;
    messageId?: string;
    threadId?: string;
    fetchImpl?: FetchLike;
    maxRetries?: number;
    retryDelayMs?: number;
    forceGasRelay?: boolean;
    allowTestRelayUrl?: boolean;
  }
): Promise<{
  success: boolean;
  errorCode?: string;
  error?: string;
  executionPath?: CommunicationExecutionPath;
  recoverable?: boolean;
  attempts?: number;
  threadId?: string;
  messages?: Array<{
    id: string;
    threadId: string;
    from: string;
    to: string;
    subject: string;
    date: string;
    messageIdHeader: string;
    bodyText: string;
    labelIds: string[];
    attachments?: CommunicationEmailAttachment[];
  }>;
  receipt?: ActionReceipt;
}> {
  if (!options.messageId && !options.threadId) {
    return {
      success: false,
      errorCode: 'INVALID_ARGUMENTS',
      error: 'Provide messageId or threadId.',
      executionPath: 'none',
      recoverable: false
    };
  }

  const gasRelayCfg = getGasRelayConfig(Boolean(options.allowTestRelayUrl));
  const retryOpts = { maxRetries: options.maxRetries, retryDelayMs: options.retryDelayMs };

  const tryGasReadFallback = async (fallbackReason?: string) => {
    const relayRes = await callGasRelay(
      'email_read',
      {
        messageId: options.messageId || '',
        threadId: options.threadId || ''
      },
      {
        fetchImpl: options.fetchImpl,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs,
        allowTestRelayUrl: options.allowTestRelayUrl
      }
    );

    if (!relayRes.ok) {
      const receipt = recordActionReceipt({
        actionType: 'email_read',
        actor: 'larua-gas-relay',
        capabilityUsed: 'communications_engine.readEmailOrThread (gas_relay)',
        riskLevel: 'low',
        reversible: true,
        rawInput: { messageId: options.messageId, threadId: options.threadId, fallbackReason },
        summary: `GAS relay email read failed (${relayRes.errorCode}): ${relayRes.error}`,
        outcome: 'failed',
        reasonIfBlocked: relayRes.error,
        provenance: 'Google Apps Script Relay'
      });
      return {
        success: false,
        errorCode: relayRes.errorCode || 'GAS_RELAY_ERROR',
        error: relayRes.error,
        executionPath: 'gas_relay' as CommunicationExecutionPath,
        recoverable: relayRes.recoverable,
        attempts: relayRes.attempts,
        receipt
      };
    }

    const rawMsgs = Array.isArray(relayRes.data?.messages) ? relayRes.data.messages : [];
    const formatted = rawMsgs.map((m: any) => ({
      id: String(m?.id || ''),
      threadId: String(m?.threadId || options.threadId || ''),
      from: String(m?.from || ''),
      to: String(m?.to || ''),
      subject: String(m?.subject || '(no subject)'),
      date: String(m?.date || ''),
      messageIdHeader: String(m?.messageIdHeader || ''),
      bodyText: String(m?.bodyText || '').slice(0, 6000),
      labelIds: Array.isArray(m?.labelIds) ? m.labelIds : []
    }));

    const receipt = recordActionReceipt({
      actionType: 'email_read',
      actor: 'larua-gas-relay',
      capabilityUsed: 'communications_engine.readEmailOrThread (gas_relay)',
      riskLevel: 'low',
      reversible: true,
      rawInput: { messageId: options.messageId, threadId: options.threadId, fallbackReason },
      summary: `Read ${formatted.length} Gmail message(s) via GAS relay`,
      outcome: 'executed',
      provenance: 'Google Apps Script Relay'
    });

    return {
      success: true,
      executionPath: 'gas_relay' as CommunicationExecutionPath,
      recoverable: false,
      attempts: relayRes.attempts,
      threadId: formatted[0]?.threadId || options.threadId,
      messages: formatted,
      receipt
    };
  };

  if (options.forceGasRelay) {
    return tryGasReadFallback('forceGasRelay');
  }

  if (!options.accessToken || !options.accessToken.trim()) {
    if (gasRelayCfg.configured) {
      return tryGasReadFallback('missing_gmail_oauth_token');
    }
    return {
      success: false,
      errorCode: 'GMAIL_AUTH_REQUIRED',
      error: 'Gmail is not connected. Sign in with Google to read email content.',
      executionPath: 'none',
      recoverable: true,
      attempts: 0
    };
  }

  const endpoint = options.threadId
    ? `threads/${encodeURIComponent(options.threadId)}?format=full`
    : `messages/${encodeURIComponent(options.messageId!)}?format=full`;
  const res = await gmailApiJson(endpoint, options.accessToken, {}, options.fetchImpl, retryOpts);
  if (!res.ok) {
    const classified = classifyGmailHttpError(res.status, res.error);
    if (classified.authExpired && gasRelayCfg.configured) {
      const relayOutcome = await tryGasReadFallback('direct_gmail_auth_expired');
      if (relayOutcome.success) return relayOutcome;
    }

    const receipt = recordActionReceipt({
      actionType: 'email_read',
      actor: 'larua-gmail',
      capabilityUsed: 'communications_engine.readEmailOrThread',
      riskLevel: 'low',
      reversible: true,
      rawInput: { messageId: options.messageId, threadId: options.threadId },
      summary: `Gmail read failed (${res.status}): ${res.error}`,
      outcome: 'failed',
      reasonIfBlocked: res.error,
      provenance: 'Gmail REST API'
    });
    return {
      success: false,
      errorCode: classified.errorCode,
      error: res.error,
      executionPath: 'direct_gmail_api',
      recoverable: classified.recoverable,
      attempts: res.attempts,
      receipt
    };
  }

  const rawMsgs = Array.isArray(res.data?.messages) ? res.data.messages : [res.data];
  const formatted = rawMsgs.map((m: any) => {
    const hdrs = m?.payload?.headers;
    const attachments = extractAttachmentsFromGmailPayload(m?.payload);
    return {
      id: String(m?.id || ''),
      threadId: String(m?.threadId || options.threadId || ''),
      from: extractEmailHeader(hdrs, 'From'),
      to: extractEmailHeader(hdrs, 'To'),
      subject: extractEmailHeader(hdrs, 'Subject') || '(no subject)',
      date: extractEmailHeader(hdrs, 'Date'),
      messageIdHeader: extractEmailHeader(hdrs, 'Message-ID') || extractEmailHeader(hdrs, 'Message-Id'),
      bodyText: extractPlainTextFromGmailPayload(m?.payload).slice(0, 6000),
      labelIds: Array.isArray(m?.labelIds) ? m.labelIds : [],
      attachments: attachments.length > 0 ? attachments : undefined
    };
  });

  const receipt = recordActionReceipt({
    actionType: 'email_read',
    actor: 'larua-gmail',
    capabilityUsed: 'communications_engine.readEmailOrThread',
    riskLevel: 'low',
    reversible: true,
    rawInput: { messageId: options.messageId, threadId: options.threadId },
    summary: `Read ${formatted.length} Gmail message(s)`,
    outcome: 'executed',
    provenance: 'Gmail REST API'
  });

  return {
    success: true,
    executionPath: 'direct_gmail_api',
    recoverable: false,
    attempts: res.attempts,
    threadId: formatted[0]?.threadId,
    messages: formatted,
    receipt
  };
}

export async function getGmailAttachment(options: {
  accessToken: string;
  messageId: string;
  attachmentId: string;
  fetchImpl?: FetchLike;
}): Promise<{ success: boolean; dataBase64?: string; size?: number; error?: string }> {
  if (!options.accessToken || !options.accessToken.trim()) {
    return { success: false, error: 'Gmail access token required' };
  }
  const endpoint = `messages/${encodeURIComponent(options.messageId)}/attachments/${encodeURIComponent(options.attachmentId)}`;
  const res = await gmailApiJson(endpoint, options.accessToken, {}, options.fetchImpl);
  if (!res.ok) {
    return { success: false, error: res.error || 'Failed to download Gmail attachment' };
  }
  const rawData = String(res.data?.data || '').replace(/-/g, '+').replace(/_/g, '/');
  return { success: true, dataBase64: rawData, size: res.data?.size };
}

export async function organizeEmailMessage(
  options: {
    accessToken: string;
    messageId: string;
    operation: 'mark_read' | 'mark_unread' | 'archive' | 'star' | 'unstar' | 'trash' | 'labels';
    addLabelIds?: string[];
    removeLabelIds?: string[];
    fetchImpl?: FetchLike;
    maxRetries?: number;
    retryDelayMs?: number;
  }
): Promise<{
  success: boolean;
  errorCode?: string;
  error?: string;
  executionPath?: CommunicationExecutionPath;
  recoverable?: boolean;
  attempts?: number;
  labelIds?: string[];
  receipt?: ActionReceipt;
}> {
  if (!options.accessToken || !options.accessToken.trim()) {
    return {
      success: false,
      errorCode: 'GMAIL_AUTH_REQUIRED',
      error: 'Gmail is not connected. Sign in with Google to organize emails.',
      executionPath: 'none',
      recoverable: true,
      attempts: 0
    };
  }
  if (!options.messageId?.trim()) {
    return {
      success: false,
      errorCode: 'INVALID_ARGUMENTS',
      error: 'messageId is required.',
      executionPath: 'none',
      recoverable: false
    };
  }

  let addLabelIds: string[] = Array.isArray(options.addLabelIds) ? [...options.addLabelIds] : [];
  let removeLabelIds: string[] = Array.isArray(options.removeLabelIds) ? [...options.removeLabelIds] : [];
  if (options.operation === 'mark_read') removeLabelIds.push('UNREAD');
  else if (options.operation === 'mark_unread') addLabelIds.push('UNREAD');
  else if (options.operation === 'archive') removeLabelIds.push('INBOX');
  else if (options.operation === 'star') addLabelIds.push('STARRED');
  else if (options.operation === 'unstar') removeLabelIds.push('STARRED');
  else if (options.operation === 'trash') addLabelIds.push('TRASH');

  const res = await gmailApiJson(
    `messages/${encodeURIComponent(options.messageId.trim())}/modify`,
    options.accessToken,
    {
      method: 'POST',
      body: JSON.stringify({
        addLabelIds: Array.from(new Set(addLabelIds)),
        removeLabelIds: Array.from(new Set(removeLabelIds))
      })
    },
    options.fetchImpl,
    { maxRetries: options.maxRetries, retryDelayMs: options.retryDelayMs }
  );

  const receipt = recordActionReceipt({
    actionType: 'email_draft',
    actor: 'larua-gmail',
    capabilityUsed: `communications_engine.organizeEmail (${options.operation})`,
    riskLevel: options.operation === 'trash' ? 'medium' : 'low',
    reversible: true,
    rawInput: { messageId: options.messageId, operation: options.operation },
    summary: res.ok
      ? `Organized Gmail message ${options.messageId} (${options.operation})`
      : `Failed to organize Gmail message ${options.messageId}: ${res.error}`,
    outcome: res.ok ? 'executed' : 'failed',
    reasonIfBlocked: res.ok ? undefined : res.error,
    provenance: 'Gmail REST API'
  });

  if (!res.ok) {
    const classified = classifyGmailHttpError(res.status, res.error);
    return {
      success: false,
      errorCode: classified.errorCode,
      error: res.error,
      executionPath: 'direct_gmail_api',
      recoverable: classified.recoverable,
      attempts: res.attempts,
      receipt
    };
  }

  return {
    success: true,
    executionPath: 'direct_gmail_api',
    recoverable: false,
    attempts: res.attempts,
    labelIds: Array.isArray(res.data?.labelIds) ? res.data.labelIds : [],
    receipt
  };
}

export async function draftOrSendEmail(
  options: {
    mode: 'draft' | 'send';
    accessToken?: string;
    to: string;
    subject: string;
    body: string;
    cc?: string;
    threadId?: string;
    inReplyTo?: string;
    references?: string;
    attachments?: OutboundEmailAttachment[];
    authorizedByUser?: boolean;
    explicitUserRequest?: boolean;
    confidence?: number;
    idempotencyKey?: string;
    maxRetries?: number;
    retryDelayMs?: number;
    forceGasRelay?: boolean;
    allowTestRelayUrl?: boolean;
    preferredProvider?: 'android' | 'twilio' | 'auto';
    fetchImpl?: FetchLike;
    customBaseDir?: string;
  }
): Promise<{
  success: boolean;
  status: 'drafted' | 'sent' | 'failed' | 'deferred' | 'declined' | 'needs_clarification';
  deliveryState?: CommunicationDeliveryState;
  deliveryVerified?: boolean;
  executionPath?: CommunicationExecutionPath;
  deduplicated?: boolean;
  recoverable?: boolean;
  attempts?: number;
  judgment: JudgmentEvaluationResult;
  messageRecord?: CommunicationMessageRecord;
  providerMessageId?: string;
  threadId?: string;
  errorCode?: string;
  error?: string;
  receipt?: ActionReceipt;
}> {
  const targetRes = resolveParticipantTarget(options.to, 'email', options.customBaseDir);
  const recipient = targetRes.resolved;
  const cleanIdempotencyKey = (options.idempotencyKey || '').trim() || undefined;
  const operationKey: 'email_draft' | 'email_send' = options.mode === 'draft' ? 'email_draft' : 'email_send';

  if (targetRes.invalidSyntax || (options.cc?.trim() && !normalizeEmailAddress(options.cc.trim()))) {
    const errMsg =
      targetRes.syntaxError ||
      `Invalid CC email address format: "${options.cc}". Provide a valid email address.`;
    const judgment = evaluateAssistantActionJudgment({
      actionType: options.mode === 'draft' ? 'email_draft' : options.threadId || options.inReplyTo ? 'email_reply' : 'email_send',
      channel: 'email',
      targetRecipient: options.to,
      recipientResolved: false,
      subject: options.subject,
      content: options.body,
      intentClarity: 'clear',
      explicitUserRequest: options.explicitUserRequest ?? true,
      authorizedByUser: options.authorizedByUser ?? true,
      confidence: options.confidence,
      customBaseDir: options.customBaseDir
    });
    const receipt = recordActionReceipt({
      actionType: operationKey,
      actor: 'larua-gmail',
      capabilityUsed: `communications_engine.draftOrSendEmail (${options.mode})`,
      riskLevel: options.mode === 'send' ? 'medium' : 'low',
      reversible: options.mode === 'draft',
      rawInput: { to: options.to, cc: options.cc, subject: options.subject },
      summary: `Email ${options.mode} rejected: ${errMsg}`,
      outcome: 'failed',
      reasonIfBlocked: errMsg,
      changedTarget: '.sovereign_state/communications.json',
      provenance: 'Recipient validation'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'email',
        direction: 'outbound',
        status: 'failed',
        deliveryState: 'failed',
        deliveryVerified: false,
        executionPath: 'none',
        idempotencyKey: cleanIdempotencyKey,
        recoverable: false,
        participant: options.to || 'invalid',
        recipient: options.to,
        subject: options.subject,
        bodyPreview: sanitizeCredentialText(options.body || '').slice(0, 220),
        threadId: options.threadId,
        provider: 'gmail_api',
        error: errMsg,
        errorCode: 'INVALID_RECIPIENT',
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );
    return {
      success: false,
      status: 'failed',
      deliveryState: 'failed',
      deliveryVerified: false,
      executionPath: 'none',
      recoverable: false,
      attempts: 0,
      judgment,
      messageRecord: record,
      errorCode: 'INVALID_RECIPIENT',
      error: errMsg,
      receipt
    };
  }

  // Idempotency check BEFORE duplicate heuristic so retries with same idempotencyKey return cached provider outcome
  if (cleanIdempotencyKey) {
    const store = loadCommunicationsStore(options.customBaseDir);
    const existing = store.idempotencyRecords?.[`${operationKey}:${cleanIdempotencyKey}`];
    if (existing && existing.state === 'completed') {
      const existingRecord = existing.recordId
        ? store.messages.find((m) => m.id === existing.recordId)
        : undefined;
      const syntheticJudgment: JudgmentEvaluationResult = {
        verdict: 'act_now',
        riskLevel: options.mode === 'send' ? 'medium' : 'low',
        reason: 'Idempotent replay matched previously completed provider operation; skipped duplicate external send.',
        factors: {
          intentClear: true,
          relevant: true,
          authorized: true,
          confidence: 1,
          timingAppropriate: true,
          privacySafe: true,
          consequenceLevel: options.mode === 'send' ? 'medium' : 'low'
        },
        evaluatedAt: new Date().toISOString()
      };
      const receipt = recordActionReceipt({
        actionType: operationKey,
        actor: existing.executionPath === 'gas_relay' ? 'larua-gas-relay' : 'larua-gmail',
        capabilityUsed: `communications_engine.draftOrSendEmail (${options.mode}:idempotent_replay)`,
        riskLevel: 'low',
        reversible: true,
        rawInput: { to: recipient || options.to, idempotencyKey: cleanIdempotencyKey },
        summary: `Deduplicated email ${options.mode} via idempotency key (${existing.providerMessageId || 'cached'})`,
        outcome: 'executed',
        provenance: `Idempotency ${cleanIdempotencyKey}`
      });
      return {
        success: true,
        status: existing.status === 'drafted' ? 'drafted' : 'sent',
        deliveryState: existing.deliveryState || 'provider_accepted',
        deliveryVerified: Boolean(existing.deliveryVerified),
        executionPath: existing.executionPath || 'direct_gmail_api',
        deduplicated: true,
        recoverable: false,
        attempts: 0,
        judgment: syntheticJudgment,
        messageRecord: existingRecord,
        providerMessageId: existing.providerMessageId,
        threadId: existing.threadId,
        receipt
      };
    }
    if (existing && existing.state === 'in_flight' && Date.now() - Date.parse(existing.updatedAt) < 60_000) {
      const syntheticJudgment: JudgmentEvaluationResult = {
        verdict: 'wait_or_defer',
        riskLevel: 'medium',
        reason: 'A matching email operation with this idempotencyKey is already in flight.',
        factors: {
          intentClear: true,
          relevant: true,
          authorized: true,
          confidence: 0.9,
          timingAppropriate: true,
          privacySafe: true,
          consequenceLevel: 'medium'
        },
        evaluatedAt: new Date().toISOString()
      };
      return {
        success: false,
        status: 'deferred',
        deliveryState: 'request_accepted',
        deliveryVerified: false,
        executionPath: 'none',
        deduplicated: true,
        recoverable: true,
        attempts: 0,
        judgment: syntheticJudgment,
        errorCode: 'IDEMPOTENCY_IN_FLIGHT',
        error: 'Matching email request is already in flight.'
      };
    }
  }

  const dupCount = recipient
    ? countRecentDuplicates('email', recipient, options.body || '', 5 * 60 * 1000, options.customBaseDir)
    : 0;

  const judgment = evaluateAssistantActionJudgment({
    actionType:
      options.mode === 'draft'
        ? 'email_draft'
        : options.threadId || options.inReplyTo
        ? 'email_reply'
        : 'email_send',
    channel: 'email',
    targetRecipient: recipient || options.to,
    recipientResolved: Boolean(recipient),
    ambiguousMatches: targetRes.ambiguousMatches,
    subject: options.subject,
    content: options.body,
    intentClarity: options.body?.trim() && options.subject?.trim() ? 'clear' : 'ambiguous',
    explicitUserRequest: options.explicitUserRequest ?? true,
    authorizedByUser: options.authorizedByUser ?? true,
    confidence: options.confidence,
    recentDuplicateCount: options.mode === 'send' ? dupCount : 0,
    customBaseDir: options.customBaseDir
  });

  if (judgment.verdict !== 'act_now') {
    const mappedStatus =
      judgment.verdict === 'decline'
        ? 'declined'
        : judgment.verdict === 'wait_or_defer'
        ? 'deferred'
        : 'needs_clarification';

    const record = appendCommunicationRecord(
      {
        channel: 'email',
        direction: 'outbound',
        status: judgment.verdict === 'decline' ? 'declined' : 'deferred',
        deliveryState: 'failed',
        deliveryVerified: false,
        executionPath: 'none',
        idempotencyKey: cleanIdempotencyKey,
        recoverable: judgment.verdict !== 'decline',
        participant: recipient || options.to || 'unresolved',
        participantName: targetRes.contactName,
        recipient: recipient || options.to,
        subject: options.subject,
        bodyPreview: sanitizeCredentialText(options.body || '').slice(0, 220),
        threadId: options.threadId,
        provider: 'gmail_api',
        error: judgment.reason,
        errorCode: `JUDGMENT_${judgment.verdict.toUpperCase()}`,
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: judgment.receiptId
      },
      options.customBaseDir
    );

    return {
      success: false,
      status: mappedStatus,
      deliveryState: 'failed',
      deliveryVerified: false,
      executionPath: 'none',
      recoverable: judgment.verdict !== 'decline',
      attempts: 0,
      judgment,
      messageRecord: record,
      errorCode: `JUDGMENT_${judgment.verdict.toUpperCase()}`,
      error: judgment.clarifyingQuestion || judgment.reason
    };
  }

  const gasRelayCfg = getGasRelayConfig(Boolean(options.allowTestRelayUrl));
  const hasToken = Boolean(options.accessToken && options.accessToken.trim());

  if (!hasToken && !options.forceGasRelay && !gasRelayCfg.configured) {
    const error = 'Gmail is not connected. Sign in with Google to authorize sending or saving drafts.';
    const receipt = recordActionReceipt({
      actionType: operationKey,
      actor: 'larua-gmail',
      capabilityUsed: `communications_engine.draftOrSendEmail (${options.mode})`,
      riskLevel: options.mode === 'send' ? 'medium' : 'low',
      reversible: options.mode === 'draft',
      rawInput: { to: recipient, subject: options.subject },
      summary: `Email ${options.mode} failed: Gmail OAuth session token missing`,
      outcome: 'failed',
      reasonIfBlocked: error,
      provenance: 'Gmail REST API'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'email',
        direction: 'outbound',
        status: 'failed',
        deliveryState: 'failed',
        deliveryVerified: false,
        executionPath: 'none',
        idempotencyKey: cleanIdempotencyKey,
        recoverable: true,
        participant: recipient!,
        participantName: targetRes.contactName,
        recipient: recipient!,
        subject: options.subject,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        threadId: options.threadId,
        provider: 'gmail_api',
        error,
        errorCode: 'GMAIL_AUTH_REQUIRED',
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );
    return {
      success: false,
      status: 'failed',
      deliveryState: 'failed',
      deliveryVerified: false,
      executionPath: 'none',
      recoverable: true,
      attempts: 0,
      judgment,
      messageRecord: record,
      errorCode: 'GMAIL_AUTH_REQUIRED',
      error,
      receipt
    };
  }

  // Record in-flight idempotency state prior to external network call
  const idempMapKey = cleanIdempotencyKey ? `${operationKey}:${cleanIdempotencyKey}` : undefined;
  const setIdempotencyEntry = (patch: Partial<IdempotencyLedgerRecord>) => {
    if (!idempMapKey || !cleanIdempotencyKey) return;
    const store = loadCommunicationsStore(options.customBaseDir);
    store.idempotencyRecords = store.idempotencyRecords || {};
    const prev = store.idempotencyRecords[idempMapKey];
    const now = new Date().toISOString();
    store.idempotencyRecords[idempMapKey] = {
      key: cleanIdempotencyKey,
      channel: 'email',
      operation: operationKey,
      state: 'in_flight',
      attempts: 0,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
      ...prev,
      ...patch
    };
    saveCommunicationsStore(store, options.customBaseDir);
  };

  setIdempotencyEntry({ state: 'in_flight' });

  let executionPath: CommunicationExecutionPath = 'direct_gmail_api';
  let ok = false;
  let statusCode = 0;
  let errorCode = 'GMAIL_API_ERROR';
  let errorMsg = '';
  let recoverable = true;
  let attempts = 0;
  let networkError = false;
  let providerMessageId = '';
  let resolvedThreadId = options.threadId || '';
  let providerStatusRaw = '';

  let resolvedInReplyTo = options.inReplyTo;
  let resolvedReferences = options.references;
  let resolvedSubject = options.subject.trim();

  // Thread reply handling: if threadId is provided and inReplyTo/references are missing, resolve them from the thread
  if (options.threadId && !resolvedInReplyTo && hasToken && options.accessToken) {
    try {
      const threadRes = await readEmailOrThread({
        accessToken: options.accessToken,
        threadId: options.threadId,
        fetchImpl: options.fetchImpl
      });
      if (threadRes.success && threadRes.messages && threadRes.messages.length > 0) {
        const lastMsg = threadRes.messages[threadRes.messages.length - 1];
        if (lastMsg.messageIdHeader) {
          resolvedInReplyTo = lastMsg.messageIdHeader;
          resolvedReferences = resolvedReferences
            ? `${resolvedReferences} ${lastMsg.messageIdHeader}`
            : lastMsg.messageIdHeader;
        }
        if (!resolvedSubject.toLowerCase().startsWith('re: ') && lastMsg.subject) {
          resolvedSubject = lastMsg.subject.toLowerCase().startsWith('re: ')
            ? lastMsg.subject
            : `Re: ${lastMsg.subject}`;
        }
      }
    } catch {
      // Non-fatal, proceed with best effort
    }
  }

  if (hasToken && !options.forceGasRelay) {
    const rawEncoded = buildRawRfc2822Email({
      to: recipient!,
      subject: resolvedSubject,
      body: options.body,
      cc: options.cc,
      inReplyTo: resolvedInReplyTo,
      references: resolvedReferences,
      attachments: options.attachments
    });

    const payload =
      options.mode === 'draft'
        ? { message: { raw: rawEncoded, ...(options.threadId ? { threadId: options.threadId } : {}) } }
        : { raw: rawEncoded, ...(options.threadId ? { threadId: options.threadId } : {}) };

    const res = await gmailApiJson(
      options.mode === 'draft' ? 'drafts' : 'messages/send',
      options.accessToken!,
      {
        method: 'POST',
        body: JSON.stringify(payload)
      },
      options.fetchImpl,
      { maxRetries: options.maxRetries, retryDelayMs: options.retryDelayMs }
    );
    attempts += res.attempts ?? 1;
    statusCode = res.status;
    networkError = Boolean(res.networkError);

    if (res.ok) {
      ok = true;
      executionPath = 'direct_gmail_api';
      providerMessageId = String(res.data?.id || res.data?.message?.id || '');
      resolvedThreadId = String(res.data?.threadId || res.data?.message?.threadId || options.threadId || '');
      providerStatusRaw = options.mode === 'draft' ? 'draft_created' : 'gmail_api_accepted';
    } else {
      const classified = classifyGmailHttpError(res.status, res.error);
      errorCode = classified.errorCode;
      errorMsg = String(res.error || `Gmail API returned HTTP ${res.status}`);
      recoverable = classified.recoverable;

      if (classified.authExpired && gasRelayCfg.configured) {
        const relayRes = await callGasRelay(
          operationKey,
          {
            to: recipient!,
            subject: options.subject.trim(),
            body: options.body,
            cc: options.cc?.trim() || undefined,
            threadId: options.threadId || undefined,
            inReplyTo: options.inReplyTo || undefined
          },
          {
            idempotencyKey: cleanIdempotencyKey,
            fetchImpl: options.fetchImpl,
            maxRetries: options.maxRetries,
            retryDelayMs: options.retryDelayMs,
            allowTestRelayUrl: options.allowTestRelayUrl
          }
        );
        attempts += relayRes.attempts;
        if (relayRes.ok) {
          ok = true;
          executionPath = 'gas_relay';
          providerMessageId = String(relayRes.data?.providerMessageId || relayRes.data?.id || '');
          resolvedThreadId = String(relayRes.data?.threadId || options.threadId || '');
          providerStatusRaw = String(relayRes.data?.deliveryState || 'gas_relay_accepted');
        } else {
          executionPath = 'gas_relay';
          errorCode = relayRes.errorCode || errorCode;
          errorMsg = `Direct Gmail expired (${errorMsg}); GAS relay fallback also failed: ${relayRes.error}`;
          recoverable = relayRes.recoverable;
          networkError = relayRes.networkError;
        }
      }
    }
  } else {
    executionPath = 'gas_relay';
    const relayRes = await callGasRelay(
      operationKey,
      {
        to: recipient!,
        subject: options.subject.trim(),
        body: options.body,
        cc: options.cc?.trim() || undefined,
        threadId: options.threadId || undefined,
        inReplyTo: options.inReplyTo || undefined
      },
      {
        idempotencyKey: cleanIdempotencyKey,
        fetchImpl: options.fetchImpl,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs,
        allowTestRelayUrl: options.allowTestRelayUrl
      }
    );
    attempts += relayRes.attempts;
    statusCode = relayRes.status;
    networkError = relayRes.networkError;
    if (relayRes.ok) {
      ok = true;
      providerMessageId = String(relayRes.data?.providerMessageId || relayRes.data?.id || '');
      resolvedThreadId = String(relayRes.data?.threadId || options.threadId || '');
      providerStatusRaw = String(relayRes.data?.deliveryState || 'gas_relay_accepted');
    } else {
      errorCode = relayRes.errorCode || 'GAS_RELAY_ERROR';
      errorMsg = String(relayRes.error || 'GAS relay rejected email operation');
      recoverable = relayRes.recoverable;
    }
  }

  if (!ok) {
    const failedDeliveryState: CommunicationDeliveryState =
      networkError && options.mode === 'send' ? 'delivery_status_unknown' : 'failed';

    const receipt = recordActionReceipt({
      actionType: operationKey,
      actor: executionPath === 'gas_relay' ? 'larua-gas-relay' : 'larua-gmail',
      capabilityUsed: `communications_engine.draftOrSendEmail (${options.mode}:${executionPath})`,
      riskLevel: options.mode === 'send' ? 'medium' : 'low',
      reversible: options.mode === 'draft',
      rawInput: { to: recipient, subject: options.subject, attempts, executionPath },
      summary: `Email ${options.mode} failed (${errorCode}, status=${statusCode}): ${errorMsg}`,
      outcome: 'failed',
      reasonIfBlocked: errorMsg,
      changedTarget: '.sovereign_state/communications.json',
      provenance: executionPath === 'gas_relay' ? 'Google Apps Script Relay' : 'Gmail REST API'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'email',
        direction: 'outbound',
        status: 'failed',
        deliveryState: failedDeliveryState,
        deliveryVerified: false,
        executionPath,
        idempotencyKey: cleanIdempotencyKey,
        recoverable,
        attempts,
        participant: recipient!,
        participantName: targetRes.contactName,
        recipient: recipient!,
        subject: options.subject,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        threadId: options.threadId,
        provider: executionPath === 'gas_relay' ? 'gas_relay' : 'gmail_api',
        error: errorMsg,
        errorCode,
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );
    setIdempotencyEntry({
      state: 'failed',
      status: 'failed',
      deliveryState: failedDeliveryState,
      deliveryVerified: false,
      executionPath,
      recordId: record.id,
      attempts,
      recoverable,
      errorCode,
      error: errorMsg
    });
    return {
      success: false,
      status: 'failed',
      deliveryState: failedDeliveryState,
      deliveryVerified: false,
      executionPath,
      recoverable,
      attempts,
      judgment,
      messageRecord: record,
      errorCode,
      error: errorMsg,
      receipt
    };
  }

  // Provider accepted the request — note: Gmail API & MailApp/GmailApp do NOT confirm final recipient inbox delivery
  const deliveryState: CommunicationDeliveryState = providerMessageId
    ? 'provider_accepted'
    : 'delivery_status_unknown';
  const deliveryVerified = false;

  const contact = upsertContact(
    { name: targetRes.contactName, email: recipient!, incrementInteraction: options.mode === 'send' },
    options.customBaseDir
  );

  const receipt = recordActionReceipt({
    actionType: operationKey,
    actor: executionPath === 'gas_relay' ? 'larua-gas-relay' : 'larua-gmail',
    capabilityUsed: `communications_engine.draftOrSendEmail (${options.mode}:${executionPath})`,
    riskLevel: options.mode === 'send' ? 'medium' : 'low',
    reversible: options.mode === 'draft',
    rawInput: {
      to: recipient,
      subject: options.subject,
      threadId: resolvedThreadId,
      executionPath,
      idempotencyKey: cleanIdempotencyKey
    },
    summary:
      options.mode === 'draft'
        ? `Created Gmail draft "${options.subject}" for ${recipient} via ${executionPath}`
        : `Provider accepted email "${options.subject}" for ${recipient} via ${executionPath} (unverified final inbox delivery)`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/communications.json',
    provenance:
      executionPath === 'gas_relay'
        ? `GAS Relay ${providerMessageId || 'accepted'}`
        : `Gmail ID ${providerMessageId || 'accepted'}`
  });

  const recordStatus: 'drafted' | 'sent' = options.mode === 'draft' ? 'drafted' : 'sent';
  const record = appendCommunicationRecord(
    {
      channel: 'email',
      direction: 'outbound',
      status: recordStatus,
      deliveryState,
      deliveryVerified,
      executionPath,
      idempotencyKey: cleanIdempotencyKey,
      recoverable: false,
      attempts,
      providerStatusRaw,
      participant: recipient!,
      participantName: contact.name,
      subject: resolvedSubject,
      bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
      threadId: resolvedThreadId || undefined,
      attachments: Array.isArray(options.attachments) && options.attachments.length > 0
        ? options.attachments.map((a) => ({
            filename: a.filename,
            mimeType: a.mimeType || 'application/octet-stream',
            size: Buffer.byteLength(a.dataBase64, 'base64')
          }))
        : undefined,
      provider: executionPath === 'gas_relay' ? 'gas_relay' : 'gmail_api',
      providerMessageId: providerMessageId || undefined,
      judgmentVerdict: judgment.verdict,
      judgmentReason: judgment.reason,
      receiptId: receipt.id
    },
    options.customBaseDir
  );

  setIdempotencyEntry({
    state: 'completed',
    status: recordStatus,
    deliveryState,
    deliveryVerified,
    executionPath,
    recordId: record.id,
    providerMessageId: providerMessageId || undefined,
    threadId: resolvedThreadId || undefined,
    attempts,
    recoverable: false
  });

  try {
    appendHistoricalEntry(
      {
        eventType: 'COMMUNICATION_EVENT',
        actor: executionPath === 'gas_relay' ? 'larua-gas-relay' : 'larua-gmail',
        details: `${options.mode === 'draft' ? 'Drafted' : 'Dispatched'} email "${options.subject}" to ${recipient} via ${executionPath} (${deliveryState})`,
        provenance: `ActionReceipt ${receipt.id}`
      },
      options.customBaseDir
    );
    appendExperientialEntry(
      {
        episodeType: 'tool_execution',
        summary: `${options.mode === 'draft' ? 'Drafted' : 'Sent'} email to ${recipient} ("${options.subject}") [${executionPath}]`,
        outcome: 'success',
        provenance: `${executionPath} ${providerMessageId || 'accepted'}`,
        tags: ['email', options.mode, executionPath]
      },
      options.customBaseDir
    );
  } catch {
    // non-fatal
  }

  return {
    success: true,
    status: recordStatus,
    deliveryState,
    deliveryVerified,
    executionPath,
    deduplicated: false,
    recoverable: false,
    attempts,
    judgment,
    messageRecord: record,
    providerMessageId,
    threadId: resolvedThreadId,
    receipt
  };
}

// ==========================================
// TWILIO SMS & PHONE INTEGRATION (NO MOCKING)
// ==========================================

export async function sendSmsMessage(
  options: {
    to: string;
    body: string;
    authorizedByUser?: boolean;
    explicitUserRequest?: boolean;
    isUrgent?: boolean;
    confidence?: number;
    idempotencyKey?: string;
    maxRetries?: number;
    retryDelayMs?: number;
    forceGasRelay?: boolean;
    allowTestRelayUrl?: boolean;
    fetchImpl?: FetchLike;
    customBaseDir?: string;
  }
): Promise<{
  success: boolean;
  status: 'sent' | 'queued' | 'failed' | 'deferred' | 'declined' | 'needs_clarification';
  deliveryState?: CommunicationDeliveryState;
  deliveryVerified?: boolean;
  executionPath?: CommunicationExecutionPath;
  deduplicated?: boolean;
  recoverable?: boolean;
  attempts?: number;
  judgment: JudgmentEvaluationResult;
  messageRecord?: CommunicationMessageRecord;
  providerMessageId?: string;
  errorCode?: string;
  error?: string;
  receipt?: ActionReceipt;
}> {
  const targetRes = resolveParticipantTarget(options.to, 'sms', options.customBaseDir);
  const recipient = targetRes.resolved;
  const cleanIdempotencyKey = (options.idempotencyKey || '').trim() || undefined;

  if (targetRes.invalidSyntax) {
    const errMsg =
      targetRes.syntaxError ||
      `Invalid phone number recipient: "${options.to}". Provide E.164 (+14155550199) or 10-digit US format.`;
    const judgment = evaluateAssistantActionJudgment({
      actionType: 'sms_send',
      channel: 'sms',
      targetRecipient: options.to,
      recipientResolved: false,
      content: options.body,
      intentClarity: 'clear',
      explicitUserRequest: options.explicitUserRequest ?? true,
      authorizedByUser: options.authorizedByUser ?? true,
      isUrgent: options.isUrgent,
      confidence: options.confidence,
      customBaseDir: options.customBaseDir
    });
    const receipt = recordActionReceipt({
      actionType: 'sms_send',
      actor: 'larua-sms',
      capabilityUsed: 'communications_engine.sendSmsMessage',
      riskLevel: 'medium',
      reversible: false,
      rawInput: { to: options.to },
      summary: `SMS rejected: ${errMsg}`,
      outcome: 'failed',
      reasonIfBlocked: errMsg,
      changedTarget: '.sovereign_state/communications.json',
      provenance: 'Recipient validation'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'sms',
        direction: 'outbound',
        status: 'failed',
        deliveryState: 'failed',
        deliveryVerified: false,
        executionPath: 'none',
        idempotencyKey: cleanIdempotencyKey,
        recoverable: false,
        participant: options.to || 'invalid',
        recipient: options.to,
        bodyPreview: sanitizeCredentialText(options.body || '').slice(0, 220),
        provider: 'twilio_sms',
        error: errMsg,
        errorCode: 'INVALID_RECIPIENT',
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );
    return {
      success: false,
      status: 'failed',
      deliveryState: 'failed',
      deliveryVerified: false,
      executionPath: 'none',
      recoverable: false,
      attempts: 0,
      judgment,
      messageRecord: record,
      errorCode: 'INVALID_RECIPIENT',
      error: errMsg,
      receipt
    };
  }

  // Idempotency check BEFORE duplicate heuristic
  if (cleanIdempotencyKey) {
    const store = loadCommunicationsStore(options.customBaseDir);
    const existing = store.idempotencyRecords?.[`sms_send:${cleanIdempotencyKey}`];
    if (existing && existing.state === 'completed') {
      const existingRecord = existing.recordId
        ? store.messages.find((m) => m.id === existing.recordId)
        : undefined;
      const syntheticJudgment: JudgmentEvaluationResult = {
        verdict: 'act_now',
        riskLevel: 'medium',
        reason: 'Idempotent replay matched previously completed SMS operation; skipped duplicate external send.',
        factors: {
          intentClear: true,
          relevant: true,
          authorized: true,
          confidence: 1,
          timingAppropriate: true,
          privacySafe: true,
          consequenceLevel: 'medium'
        },
        evaluatedAt: new Date().toISOString()
      };
      const receipt = recordActionReceipt({
        actionType: 'sms_send',
        actor: existing.executionPath === 'gas_relay' ? 'larua-gas-relay' : 'larua-sms',
        capabilityUsed: 'communications_engine.sendSmsMessage (idempotent_replay)',
        riskLevel: 'low',
        reversible: true,
        rawInput: { to: recipient || options.to, idempotencyKey: cleanIdempotencyKey },
        summary: `Deduplicated SMS send via idempotency key (${existing.providerMessageId || 'cached'})`,
        outcome: 'executed',
        provenance: `Idempotency ${cleanIdempotencyKey}`
      });
      return {
        success: true,
        status: existing.status === 'sent' ? 'sent' : 'queued',
        deliveryState: existing.deliveryState || 'queued',
        deliveryVerified: Boolean(existing.deliveryVerified),
        executionPath: existing.executionPath || 'direct_twilio_api',
        deduplicated: true,
        recoverable: false,
        attempts: 0,
        judgment: syntheticJudgment,
        messageRecord: existingRecord,
        providerMessageId: existing.providerMessageId,
        receipt
      };
    }
    if (existing && existing.state === 'in_flight' && Date.now() - Date.parse(existing.updatedAt) < 60_000) {
      const syntheticJudgment: JudgmentEvaluationResult = {
        verdict: 'wait_or_defer',
        riskLevel: 'medium',
        reason: 'A matching SMS operation with this idempotencyKey is already in flight.',
        factors: {
          intentClear: true,
          relevant: true,
          authorized: true,
          confidence: 0.9,
          timingAppropriate: true,
          privacySafe: true,
          consequenceLevel: 'medium'
        },
        evaluatedAt: new Date().toISOString()
      };
      return {
        success: false,
        status: 'deferred',
        deliveryState: 'request_accepted',
        deliveryVerified: false,
        executionPath: 'none',
        deduplicated: true,
        recoverable: true,
        attempts: 0,
        judgment: syntheticJudgment,
        errorCode: 'IDEMPOTENCY_IN_FLIGHT',
        error: 'Matching SMS request is already in flight.'
      };
    }
  }

  const dupCount = recipient
    ? countRecentDuplicates('sms', recipient, options.body || '', 5 * 60 * 1000, options.customBaseDir)
    : 0;

  const judgment = evaluateAssistantActionJudgment({
    actionType: 'sms_send',
    channel: 'sms',
    targetRecipient: recipient || options.to,
    recipientResolved: Boolean(recipient),
    ambiguousMatches: targetRes.ambiguousMatches,
    content: options.body,
    intentClarity: options.body?.trim() ? 'clear' : 'missing',
    explicitUserRequest: options.explicitUserRequest ?? true,
    authorizedByUser: options.authorizedByUser ?? true,
    isUrgent: options.isUrgent,
    confidence: options.confidence,
    recentDuplicateCount: dupCount,
    customBaseDir: options.customBaseDir
  });

  if (judgment.verdict !== 'act_now') {
    const mappedStatus =
      judgment.verdict === 'decline'
        ? 'declined'
        : judgment.verdict === 'wait_or_defer'
        ? 'deferred'
        : 'needs_clarification';

    const record = appendCommunicationRecord(
      {
        channel: 'sms',
        direction: 'outbound',
        status: judgment.verdict === 'decline' ? 'declined' : 'deferred',
        deliveryState: 'failed',
        deliveryVerified: false,
        executionPath: 'none',
        idempotencyKey: cleanIdempotencyKey,
        recoverable: judgment.verdict !== 'decline',
        participant: recipient || options.to || 'unresolved',
        participantName: targetRes.contactName,
        recipient: recipient || options.to,
        bodyPreview: sanitizeCredentialText(options.body || '').slice(0, 220),
        provider: 'twilio_sms',
        error: judgment.reason,
        errorCode: `JUDGMENT_${judgment.verdict.toUpperCase()}`,
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: judgment.receiptId
      },
      options.customBaseDir
    );

    return {
      success: false,
      status: mappedStatus,
      deliveryState: 'failed',
      deliveryVerified: false,
      executionPath: 'none',
      recoverable: judgment.verdict !== 'decline',
      attempts: 0,
      judgment,
      messageRecord: record,
      errorCode: `JUDGMENT_${judgment.verdict.toUpperCase()}`,
      error: judgment.clarifyingQuestion || judgment.reason
    };
  }

  const providerStatus = getCommunicationProviderStatus(options.customBaseDir);
  const gasRelayCfg = getGasRelayConfig(Boolean(options.allowTestRelayUrl));
  const hasAndroidCompanion = Boolean(providerStatus.androidCompanion?.configured);

  const shouldRouteViaAndroid =
    options.preferredProvider === 'android' ||
    (hasAndroidCompanion &&
      !options.forceGasRelay &&
      options.preferredProvider !== 'twilio' &&
      (!providerStatus.sms.configured || process.env.LARUA_PREFER_ANDROID_SMS === 'true'));

  if (!providerStatus.sms.configured && !options.forceGasRelay && !gasRelayCfg.configured && !shouldRouteViaAndroid) {
    const error = hasAndroidCompanion
      ? 'No active Android phone companion connected and Twilio SMS is unconfigured.'
      : `SMS gateway is not configured on the server. Connect Twilio or pair an Android phone companion (${providerStatus.sms.missingEnvVars.join(', ')}).`;
    const receipt = recordActionReceipt({
      actionType: 'sms_send',
      actor: 'luna-sms',
      capabilityUsed: 'communications_engine.sendSmsMessage',
      riskLevel: 'medium',
      reversible: false,
      rawInput: { to: recipient, bodyLength: options.body.length },
      summary: `SMS send failed: ${error}`,
      outcome: 'failed',
      reasonIfBlocked: error,
      changedTarget: '.sovereign_state/communications.json',
      provenance: 'SMS Gateway check'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'sms',
        direction: 'outbound',
        status: 'failed',
        deliveryState: 'failed',
        deliveryVerified: false,
        executionPath: 'none',
        idempotencyKey: cleanIdempotencyKey,
        recoverable: true,
        participant: recipient!,
        participantName: targetRes.contactName,
        recipient: recipient!,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        provider: 'none',
        error,
        errorCode: 'UNCONFIGURED_SMS_PROVIDER',
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );
    return {
      success: false,
      status: 'failed',
      deliveryState: 'failed',
      deliveryVerified: false,
      executionPath: 'none',
      recoverable: true,
      attempts: 0,
      judgment,
      messageRecord: record,
      errorCode: 'UNCONFIGURED_SMS_PROVIDER',
      error,
      receipt
    };
  }

  if (shouldRouteViaAndroid) {
    const contact = upsertContact(
      { name: targetRes.contactName, phone: recipient!, incrementInteraction: true },
      options.customBaseDir
    );

    const commsRecord = appendCommunicationRecord(
      {
        channel: 'sms',
        direction: 'outbound',
        status: 'queued',
        deliveryState: 'queued',
        deliveryVerified: false,
        executionPath: 'android_companion',
        idempotencyKey: cleanIdempotencyKey,
        recoverable: true,
        attempts: 1,
        providerStatusRaw: 'queued_in_android_outbox',
        participant: recipient!,
        participantName: contact.name,
        sender: providerStatus.androidCompanion?.primaryPhoneNumber,
        recipient: recipient!,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        threadId: `sms:${recipient}`,
        provider: 'android_bridge',
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason
      },
      options.customBaseDir
    );

    const outboxItem = enqueueAndroidOutboundSms(
      {
        to: recipient!,
        body: options.body,
        commsRecordId: commsRecord.id,
        idempotencyKey: cleanIdempotencyKey
      },
      options.customBaseDir
    );

    commsRecord.providerMessageId = outboxItem.id;

    const receipt = recordActionReceipt({
      actionType: 'sms_send',
      actor: 'luna-android-bridge',
      capabilityUsed: 'communications_engine.sendSmsMessage (android_companion)',
      riskLevel: 'medium',
      reversible: false,
      rawInput: { to: recipient, outboxId: outboxItem.id },
      summary: `Queued SMS to ${recipient} for Android phone companion delivery (${outboxItem.id})`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/android_companion.json',
      provenance: `Android Outbox ${outboxItem.id}`
    });

    commsRecord.receiptId = receipt.id;

    if (cleanIdempotencyKey) {
      const store = loadCommunicationsStore(options.customBaseDir);
      store.idempotencyRecords = store.idempotencyRecords || {};
      store.idempotencyRecords[`sms_send:${cleanIdempotencyKey}`] = {
        key: cleanIdempotencyKey,
        channel: 'sms',
        operation: 'sms_send',
        state: 'completed',
        status: 'queued',
        deliveryState: 'queued',
        deliveryVerified: false,
        executionPath: 'android_companion',
        recordId: commsRecord.id,
        providerMessageId: outboxItem.id,
        attempts: 1,
        recoverable: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      saveCommunicationsStore(store, options.customBaseDir);
    }

    try {
      appendHistoricalEntry(
        {
          eventType: 'COMMUNICATION_EVENT',
          actor: 'luna-android-bridge',
          details: `Queued SMS to ${recipient} via Android Phone Companion (${outboxItem.id})`,
          provenance: `ActionReceipt ${receipt.id}`
        },
        options.customBaseDir
      );
      appendExperientialEntry(
        {
          episodeType: 'tool_execution',
          summary: `Queued SMS to ${recipient} via Android Companion`,
          outcome: 'success',
          provenance: `Android Outbox ${outboxItem.id}`,
          tags: ['sms', 'outbound', 'android_companion']
        },
        options.customBaseDir
      );
    } catch {
      // non-fatal
    }

    return {
      success: true,
      status: 'queued',
      deliveryState: 'queued',
      deliveryVerified: false,
      executionPath: 'android_companion',
      deduplicated: false,
      recoverable: true,
      attempts: 1,
      judgment,
      messageRecord: commsRecord,
      providerMessageId: outboxItem.id,
      receipt
    };
  }

  const idempMapKey = cleanIdempotencyKey ? `sms_send:${cleanIdempotencyKey}` : undefined;
  const setIdempotencyEntry = (patch: Partial<IdempotencyLedgerRecord>) => {
    if (!idempMapKey || !cleanIdempotencyKey) return;
    const store = loadCommunicationsStore(options.customBaseDir);
    store.idempotencyRecords = store.idempotencyRecords || {};
    const prev = store.idempotencyRecords[idempMapKey];
    const now = new Date().toISOString();
    store.idempotencyRecords[idempMapKey] = {
      key: cleanIdempotencyKey,
      channel: 'sms',
      operation: 'sms_send',
      state: 'in_flight',
      attempts: 0,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
      ...prev,
      ...patch
    };
    saveCommunicationsStore(store, options.customBaseDir);
  };

  setIdempotencyEntry({ state: 'in_flight' });

  let executionPath: CommunicationExecutionPath = 'direct_twilio_api';
  let ok = false;
  let statusCode = 0;
  let errorCode = 'TWILIO_API_ERROR';
  let errorMsg = '';
  let recoverable = true;
  let attempts = 0;
  let networkError = false;
  let messageSid = '';
  let carrierStatus = 'queued';
  let fromNumberUsed: string | undefined;

  if (providerStatus.sms.configured && !options.forceGasRelay) {
    const sid = process.env.TWILIO_ACCOUNT_SID!.trim();
    const token = process.env.TWILIO_AUTH_TOKEN!.trim();
    const from =
      normalizePhoneNumber(process.env.TWILIO_FROM_NUMBER!.trim()) || process.env.TWILIO_FROM_NUMBER!.trim();
    fromNumberUsed = from;

    const form = new URLSearchParams({
      From: from,
      To: recipient!,
      Body: options.body
    });
    const basicAuth = Buffer.from(`${sid}:${token}`).toString('base64');

    const res = await fetchWithTransientRetry(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: form.toString()
      },
      {
        fetchImpl: options.fetchImpl,
        maxRetries: options.maxRetries ?? 2,
        retryDelayMs: options.retryDelayMs
      }
    );

    attempts += res.attempts;
    statusCode = res.status;
    networkError = res.networkError;

    if (res.ok) {
      ok = true;
      executionPath = 'direct_twilio_api';
      messageSid = String(res.data?.sid || '');
      carrierStatus = String(res.data?.status || 'queued').toLowerCase();
    } else {
      errorMsg = String(res.error || `Twilio returned HTTP ${res.status}`);
      if (res.networkError) {
        errorCode = 'TWILIO_NETWORK_ERROR';
        recoverable = true;
      } else {
        errorCode = 'TWILIO_API_ERROR';
        recoverable = isTransientHttpStatus(res.status) || res.status === 401 || res.status === 403;
      }
    }
  } else {
    executionPath = 'gas_relay';
    const relayRes = await callGasRelay(
      'sms_send',
      {
        to: recipient!,
        body: options.body
      },
      {
        idempotencyKey: cleanIdempotencyKey,
        fetchImpl: options.fetchImpl,
        maxRetries: options.maxRetries,
        retryDelayMs: options.retryDelayMs,
        allowTestRelayUrl: options.allowTestRelayUrl
      }
    );
    attempts += relayRes.attempts;
    statusCode = relayRes.status;
    networkError = relayRes.networkError;
    if (relayRes.ok) {
      ok = true;
      messageSid = String(relayRes.data?.providerMessageId || relayRes.data?.sid || '');
      carrierStatus = String(relayRes.data?.providerStatusRaw || relayRes.data?.carrierStatus || 'queued').toLowerCase();
      fromNumberUsed = typeof relayRes.data?.from === 'string' ? relayRes.data.from : undefined;
    } else {
      errorCode = relayRes.errorCode || 'GAS_RELAY_ERROR';
      errorMsg = String(relayRes.error || 'GAS relay rejected SMS send');
      recoverable = relayRes.recoverable;
    }
  }

  if (!ok) {
    const failedDeliveryState: CommunicationDeliveryState = networkError ? 'delivery_status_unknown' : 'failed';
    const receipt = recordActionReceipt({
      actionType: 'sms_send',
      actor: executionPath === 'gas_relay' ? 'larua-gas-relay' : 'larua-sms',
      capabilityUsed: `communications_engine.sendSmsMessage (${executionPath})`,
      riskLevel: 'medium',
      reversible: false,
      rawInput: { to: recipient, httpStatus: statusCode, attempts, executionPath },
      summary: `SMS send to ${recipient} failed (${errorCode}): ${errorMsg}`,
      outcome: 'failed',
      reasonIfBlocked: errorMsg,
      changedTarget: '.sovereign_state/communications.json',
      provenance: executionPath === 'gas_relay' ? 'Google Apps Script Relay' : 'Twilio REST API'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'sms',
        direction: 'outbound',
        status: 'failed',
        deliveryState: failedDeliveryState,
        deliveryVerified: false,
        executionPath,
        idempotencyKey: cleanIdempotencyKey,
        recoverable,
        attempts,
        participant: recipient!,
        participantName: targetRes.contactName,
        sender: fromNumberUsed,
        recipient: recipient!,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        provider: executionPath === 'gas_relay' ? 'gas_relay' : 'twilio_sms',
        error: errorMsg,
        errorCode,
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );
    setIdempotencyEntry({
      state: 'failed',
      status: 'failed',
      deliveryState: failedDeliveryState,
      deliveryVerified: false,
      executionPath,
      recordId: record.id,
      attempts,
      recoverable,
      errorCode,
      error: errorMsg
    });
    return {
      success: false,
      status: 'failed',
      deliveryState: failedDeliveryState,
      deliveryVerified: false,
      executionPath,
      recoverable,
      attempts,
      judgment,
      messageRecord: record,
      errorCode,
      error: errorMsg,
      receipt
    };
  }

  const mappedStatus: 'sent' | 'queued' =
    carrierStatus === 'sent' || carrierStatus === 'delivered' ? 'sent' : 'queued';

  let deliveryState: CommunicationDeliveryState = 'delivery_status_unknown';
  let deliveryVerified = false;
  if (carrierStatus === 'delivered') {
    deliveryState = 'delivered';
    deliveryVerified = true;
  } else if (carrierStatus === 'sent') {
    deliveryState = 'provider_accepted';
    deliveryVerified = false;
  } else if (carrierStatus === 'queued' || carrierStatus === 'accepted' || carrierStatus === 'sending') {
    deliveryState = 'queued';
    deliveryVerified = false;
  } else if (carrierStatus === 'failed' || carrierStatus === 'undelivered') {
    deliveryState = 'failed';
    deliveryVerified = false;
  }

  const contact = upsertContact(
    { name: targetRes.contactName, phone: recipient!, incrementInteraction: true },
    options.customBaseDir
  );
  const receipt = recordActionReceipt({
    actionType: 'sms_send',
    actor: executionPath === 'gas_relay' ? 'larua-gas-relay' : 'larua-sms',
    capabilityUsed: `communications_engine.sendSmsMessage (${executionPath})`,
    riskLevel: 'medium',
    reversible: false,
    rawInput: {
      to: recipient,
      sid: messageSid,
      carrierStatus,
      deliveryState,
      executionPath,
      idempotencyKey: cleanIdempotencyKey
    },
    summary: `Dispatched SMS to ${recipient} via ${executionPath} (carrierStatus=${carrierStatus}, deliveryState=${deliveryState})`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/communications.json',
    provenance:
      executionPath === 'gas_relay'
        ? `GAS Relay ${messageSid || 'accepted'}`
        : `Twilio SID ${messageSid || 'accepted'}`
  });
  const record = appendCommunicationRecord(
    {
      channel: 'sms',
      direction: 'outbound',
      status: mappedStatus,
      deliveryState,
      deliveryVerified,
      executionPath,
      idempotencyKey: cleanIdempotencyKey,
      recoverable: false,
      attempts,
      providerStatusRaw: carrierStatus,
      participant: recipient!,
      participantName: contact.name,
      sender: fromNumberUsed,
      recipient: recipient!,
      bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
      threadId: `sms:${recipient}`,
      provider: executionPath === 'gas_relay' ? 'gas_relay' : 'twilio_sms',
      providerMessageId: messageSid || undefined,
      judgmentVerdict: judgment.verdict,
      judgmentReason: judgment.reason,
      receiptId: receipt.id
    },
    options.customBaseDir
  );

  setIdempotencyEntry({
    state: 'completed',
    status: mappedStatus,
    deliveryState,
    deliveryVerified,
    executionPath,
    recordId: record.id,
    providerMessageId: messageSid || undefined,
    attempts,
    recoverable: false
  });

  try {
    appendHistoricalEntry(
      {
        eventType: 'COMMUNICATION_EVENT',
        actor: executionPath === 'gas_relay' ? 'larua-gas-relay' : 'larua-sms',
        details: `Dispatched SMS to ${recipient} via ${executionPath} (carrier=${carrierStatus}, deliveryState=${deliveryState})`,
        provenance: `ActionReceipt ${receipt.id}`
      },
      options.customBaseDir
    );
    appendExperientialEntry(
      {
        episodeType: 'tool_execution',
        summary: `Dispatched SMS to ${recipient} (status=${carrierStatus}, state=${deliveryState})`,
        outcome: 'success',
        provenance: `${executionPath} ${messageSid || 'accepted'}`,
        tags: ['sms', 'outbound', executionPath]
      },
      options.customBaseDir
    );
  } catch {
    // non-fatal
  }

  return {
    success: true,
    status: mappedStatus,
    deliveryState,
    deliveryVerified,
    executionPath,
    deduplicated: false,
    recoverable: false,
    attempts,
    judgment,
    messageRecord: record,
    providerMessageId: messageSid,
    receipt
  };
}

export async function refreshSmsDeliveryStatus(
  recordId: string,
  fetchImpl: FetchLike = fetch,
  customBaseDir?: string
): Promise<{
  success: boolean;
  record?: CommunicationMessageRecord;
  error?: string;
}> {
  const store = loadCommunicationsStore(customBaseDir);
  const idx = store.messages.findIndex((m) => m.id === recordId || m.providerMessageId === recordId);
  if (idx === -1) return { success: false, error: 'SMS record not found' };
  const target = store.messages[idx];
  if (!target.providerMessageId) {
    return { success: false, error: 'Record has no provider message SID to query' };
  }

  const providerStatus = getCommunicationProviderStatus();
  if (!providerStatus.sms.configured) {
    return { success: false, error: 'SMS provider is not configured on the server' };
  }

  const sid = process.env.TWILIO_ACCOUNT_SID!.trim();
  const token = process.env.TWILIO_AUTH_TOKEN!.trim();
  const basicAuth = Buffer.from(`${sid}:${token}`).toString('base64');

  const res = await fetchWithTransientRetry(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages/${encodeURIComponent(target.providerMessageId)}.json`,
    {
      headers: { Authorization: `Basic ${basicAuth}` }
    },
    { fetchImpl, maxRetries: 1 }
  );
  if (!res.ok) {
    return { success: false, error: res.error || `Twilio HTTP ${res.status}` };
  }

  const st = String(res.data?.status || '').toLowerCase();
  target.providerStatusRaw = st || target.providerStatusRaw;
  if (st === 'delivered') {
    target.status = 'delivered';
    target.deliveryState = 'delivered';
    target.deliveryVerified = true;
  } else if (st === 'sent') {
    target.status = 'sent';
    target.deliveryState = 'provider_accepted';
    target.deliveryVerified = false;
  } else if (st === 'queued' || st === 'accepted' || st === 'sending') {
    target.status = 'queued';
    target.deliveryState = 'queued';
    target.deliveryVerified = false;
  } else if (st === 'undelivered' || st === 'failed') {
    target.status = 'failed';
    target.deliveryState = 'failed';
    target.deliveryVerified = false;
    target.error = res.data?.error_message || `Twilio reported status=${st}`;
  } else if (st) {
    target.deliveryState = 'delivery_status_unknown';
    target.deliveryVerified = false;
  }
  target.updatedAt = new Date().toISOString();
  store.messages[idx] = target;
  saveCommunicationsStore(store, customBaseDir);
  return { success: true, record: target };
}

export function verifyTwilioSignature(
  fullUrl: string,
  params: Record<string, any>,
  signatureHeader: string,
  authToken?: string
): boolean {
  const token = (authToken || process.env.TWILIO_WEBHOOK_AUTH_TOKEN || process.env.TWILIO_AUTH_TOKEN || '').trim();
  if (!token || !signatureHeader) return false;
  const sortedKeys = Object.keys(params || {}).sort();
  let data = fullUrl;
  for (const k of sortedKeys) {
    data += k + String(params[k] ?? '');
  }
  const digest = crypto.createHmac('sha1', token).update(data, 'utf8').digest('base64');
  const sigBuf = Buffer.from(signatureHeader.trim());
  const digBuf = Buffer.from(digest);
  if (sigBuf.length !== digBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, digBuf);
}

export function recordInboundSms(
  input: {
    from: string;
    to?: string;
    body: string;
    messageSid?: string;
    senderName?: string;
  },
  customBaseDir?: string
): {
  record: CommunicationMessageRecord;
  contact: AssistantContact;
  receipt: ActionReceipt;
} {
  const normFrom = normalizePhoneNumber(input.from) || input.from.trim();
  const normTo = input.to ? normalizePhoneNumber(input.to) || input.to.trim() : undefined;
  const contact = upsertContact(
    { name: input.senderName, phone: normFrom, incrementInteraction: true },
    customBaseDir
  );

  const receipt = recordActionReceipt({
    actionType: 'sms_receive',
    actor: 'larua-sms-webhook',
    capabilityUsed: 'communications_engine.recordInboundSms',
    riskLevel: 'low',
    reversible: true,
    rawInput: { from: normFrom, messageSid: input.messageSid, bodyLength: (input.body || '').length },
    summary: `Received inbound SMS from ${contact.name} (${normFrom})`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/communications.json',
    provenance: input.messageSid ? `Twilio SID ${input.messageSid}` : 'Inbound SMS webhook'
  });

  const record = appendCommunicationRecord(
    {
      channel: 'sms',
      direction: 'inbound',
      status: 'received',
      deliveryState: 'delivered',
      deliveryVerified: true,
      executionPath: 'direct_twilio_api',
      participant: normFrom,
      participantName: contact.name,
      sender: normFrom,
      recipient: normTo,
      bodyPreview: sanitizeCredentialText(input.body || '').slice(0, 400),
      threadId: `sms:${normFrom}`,
      provider: 'twilio_sms',
      providerMessageId: input.messageSid,
      receiptId: receipt.id
    },
    customBaseDir
  );

  try {
    appendExperientialEntry(
      {
        episodeType: 'user_feedback',
        summary: `Inbound SMS from ${contact.name} (${normFrom}): "${sanitizeCredentialText(input.body || '').slice(0, 140)}"`,
        outcome: 'observed',
        provenance: input.messageSid || 'inbound_sms',
        tags: ['sms', 'inbound']
      },
      customBaseDir
    );
  } catch {
    // non-fatal
  }

  return { record, contact, receipt };
}

export interface ScopedCommunicationContextResult {
  ok: boolean;
  channel: CommunicationChannel;
  action: 'send' | 'reply' | 'draft';
  exactParams: {
    to: string;
    resolvedRecipient?: string;
    recipientName?: string;
    subject?: string;
    body: string;
    threadId?: string;
    inReplyTo?: string;
    attachments: string[];
  };
  contextUsed: {
    contact?: {
      name: string;
      relationship?: string;
      notes?: string;
      interactionCount: number;
    };
    threadMessages: Array<{
      id: string;
      from: string;
      date: string;
      snippet: string;
    }>;
    recentParticipantHistory: Array<{
      direction: 'inbound' | 'outbound';
      timestamp: string;
      status: string;
      preview: string;
    }>;
    relevantMemories: Array<{
      key: string;
      type: string;
      content: string;
      relevanceScore: number;
    }>;
    priorConversationTurns: Array<{
      role: string;
      content: string;
    }>;
    unresolvedQuestions: string[];
    toneHint: string;
  };
  safety: {
    recipientResolved: boolean;
    ambiguousMatches?: string[];
    invalidSyntax?: boolean;
    sensitiveDisclosure: string | null;
    duplicateCount: number;
    warnings: string[];
  };
}

/**
 * Builds bounded, strictly scoped context for outbound Email or SMS approval previews.
 * Never loads the full mailbox or dumps unrelated cross-session memories.
 */
export async function buildScopedCommunicationContext(input: {
  channel: CommunicationChannel;
  action?: 'send' | 'reply' | 'draft';
  to: string;
  subject?: string;
  body: string;
  threadId?: string;
  inReplyTo?: string;
  attachments?: string[];
  accessToken?: string;
  recentConversationMessages?: Array<{ role: string; content: string }>;
  maxMemories?: number;
  customBaseDir?: string;
}): Promise<ScopedCommunicationContextResult> {
  const channel = input.channel;
  const action = input.action || (input.threadId || input.inReplyTo ? 'reply' : 'send');
  const rawTo = String(input.to || '').trim();
  const rawSubject = typeof input.subject === 'string' ? input.subject.trim() : undefined;
  const body = String(input.body || '');
  const attachments = Array.isArray(input.attachments) ? input.attachments.map((a) => String(a)) : [];

  const targetRes = resolveParticipantTarget(rawTo, channel, input.customBaseDir);
  const resolvedRecipient = targetRes.resolved;
  const contactMatches = resolvedRecipient
    ? findContacts(resolvedRecipient, input.customBaseDir)
    : rawTo
    ? findContacts(rawTo, input.customBaseDir)
    : [];
  const primaryContact = contactMatches[0];

  // Bounded current thread context (at most 4 messages)
  const threadMessages: ScopedCommunicationContextResult['contextUsed']['threadMessages'] = [];
  if (channel === 'email' && input.threadId && input.accessToken && input.accessToken.trim()) {
    try {
      const threadRes = await readEmailOrThread({
        accessToken: input.accessToken,
        threadId: input.threadId
      });
      if (threadRes.success && Array.isArray(threadRes.messages)) {
        for (const tm of threadRes.messages.slice(-4)) {
          threadMessages.push({
            id: tm.id,
            from: tm.from,
            date: tm.date,
            snippet: String(tm.bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 320)
          });
        }
      }
    } catch {
      // keep preview resilient if thread lookup is unavailable
    }
  }

  // Bounded local history with ONLY this participant
  const participantQuery = resolvedRecipient || rawTo;
  const participantHist = participantQuery
    ? getCommunicationHistory({
        channel,
        participant: participantQuery,
        limit: 4,
        customBaseDir: input.customBaseDir
      }).messages.map((m) => ({
        direction: m.direction,
        timestamp: m.timestamp,
        status: m.deliveryState || m.status,
        preview: m.bodyPreview.slice(0, 180)
      }))
    : [];

  // Bounded relevant cross-session memories (strictly top 3 matching hits, never full store)
  const maxMemories = Math.max(0, Math.min(input.maxMemories ?? 3, 5));
  const memQuery = [targetRes.contactName || '', resolvedRecipient || rawTo, rawSubject || '', body.slice(0, 120)]
    .filter(Boolean)
    .join(' ')
    .trim();
  let relevantMemories: ScopedCommunicationContextResult['contextUsed']['relevantMemories'] = [];
  if (memQuery.length >= 2 && maxMemories > 0) {
    try {
      const hits = searchMemories({
        query: memQuery,
        status: 'active',
        limit: maxMemories * 2,
        minConfidence: 0.4
      });
      relevantMemories = hits
        .filter((h) => h.relevanceScore > 0 && !detectSensitiveDisclosure(h.item.content))
        .slice(0, maxMemories)
        .map((h) => ({
          key: h.item.key,
          type: h.item.type,
          content: sanitizeCredentialText(h.item.content).slice(0, 220),
          relevanceScore: h.relevanceScore
        }));
    } catch {
      relevantMemories = [];
    }
  }

  // Recent same-conversation context (at most 4 recent messages)
  const priorConversationTurns = Array.isArray(input.recentConversationMessages)
    ? input.recentConversationMessages
        .filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
        .slice(-4)
        .map((m) => ({
          role: m.role,
          content: sanitizeCredentialText(m.content).slice(0, 220)
        }))
    : [];

  // Extract unresolved questions from current thread & recent conversation turns
  const unresolvedSet = new Set<string>();
  const scanQuestionText = (txt: string) => {
    const matches = txt.match(/[^.!?\n]{6,140}\?/g) || [];
    for (const q of matches) {
      const cleanQ = q.replace(/\s+/g, ' ').trim();
      if (cleanQ) unresolvedSet.add(cleanQ);
    }
  };
  for (const tm of threadMessages) scanQuestionText(tm.snippet);
  for (const turn of priorConversationTurns) {
    if (turn.role === 'user') scanQuestionText(turn.content);
  }
  const unresolvedQuestions = Array.from(unresolvedSet).slice(0, 4);

  const sensitiveDisclosure = detectSensitiveDisclosure(`${rawSubject || ''}\n${body}`);
  const duplicateCount = resolvedRecipient
    ? countRecentDuplicates(channel, resolvedRecipient, body, 5 * 60 * 1000, input.customBaseDir)
    : 0;

  const warnings: string[] = [];
  if (targetRes.invalidSyntax) {
    warnings.push(targetRes.syntaxError || `Invalid ${channel} recipient format.`);
  } else if (!resolvedRecipient) {
    warnings.push(
      targetRes.ambiguousMatches?.length
        ? `Multiple contacts matched "${rawTo}": ${targetRes.ambiguousMatches.join(', ')}`
        : `Could not resolve a valid ${channel === 'email' ? 'email address' : 'phone number'} from "${rawTo}".`
    );
  }
  if (sensitiveDisclosure) {
    warnings.push(`Blocked sensitive content detected: ${sensitiveDisclosure}.`);
  }
  if (duplicateCount > 0) {
    warnings.push(`Duplicate-send guard: ${duplicateCount} matching outbound ${channel} message(s) sent in the last 5 minutes.`);
  }

  const toneHint = /\b(urgent|asap|immediately|emergency)\b/i.test(body)
    ? 'urgent / direct'
    : /\b(dear|sincerely|regards|please let me know)\b/i.test(body)
    ? 'polite / formal'
    : body.length <= 140
    ? 'brief / conversational'
    : 'clear / detailed';

  return {
    ok: !targetRes.invalidSyntax && Boolean(resolvedRecipient) && !sensitiveDisclosure,
    channel,
    action,
    exactParams: {
      to: rawTo,
      resolvedRecipient,
      recipientName: targetRes.contactName || primaryContact?.name,
      ...(channel === 'email' ? { subject: rawSubject || '(No Subject)' } : {}),
      body,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      attachments
    },
    contextUsed: {
      ...(primaryContact
        ? {
            contact: {
              name: primaryContact.name,
              relationship: primaryContact.relationship,
              notes: primaryContact.notes,
              interactionCount: primaryContact.interactionCount
            }
          }
        : {}),
      threadMessages,
      recentParticipantHistory: participantHist,
      relevantMemories,
      priorConversationTurns,
      unresolvedQuestions,
      toneHint
    },
    safety: {
      recipientResolved: Boolean(resolvedRecipient),
      ambiguousMatches: targetRes.ambiguousMatches,
      invalidSyntax: targetRes.invalidSyntax,
      sensitiveDisclosure,
      duplicateCount,
      warnings
    }
  };
}

