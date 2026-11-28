import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  ActionReceipt,
  AssistantContact,
  CommunicationChannel,
  CommunicationMessageRecord,
  CommunicationProviderStatus,
  CommunicationThreadSummary,
  JudgmentEvaluationResult
} from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { evaluateAssistantActionJudgment } from './assistant_judgment.js';
import { appendExperientialEntry, appendHistoricalEntry } from './open_memory_store.js';
import { sanitizeCredentialText } from './llm_connection_manager.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const COMMS_FILE = 'communications.json';
const MAX_MESSAGES = 300;
const MAX_CONTACTS = 250;

export interface CommunicationsStoreData {
  contacts: AssistantContact[];
  messages: CommunicationMessageRecord[];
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
    return { contacts: [], messages: [], updatedAt: new Date().toISOString() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      contacts: Array.isArray(parsed?.contacts) ? parsed.contacts : [],
      messages: Array.isArray(parsed?.messages) ? parsed.messages : [],
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  } catch {
    return { contacts: [], messages: [], updatedAt: new Date().toISOString() };
  }
}

function saveCommunicationsStore(store: CommunicationsStoreData, customBaseDir?: string): void {
  const safe: CommunicationsStoreData = {
    contacts: store.contacts.slice(0, MAX_CONTACTS),
    messages: store.messages.slice(0, MAX_MESSAGES),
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

export function getCommunicationProviderStatus(): CommunicationProviderStatus {
  const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const fromNum = (process.env.TWILIO_FROM_NUMBER || '').trim();
  const ownerNum = (process.env.LARUA_OWNER_PHONE_NUMBER || '').trim();
  const webhookSecret = (process.env.TWILIO_WEBHOOK_AUTH_TOKEN || token).trim();

  const missingEnvVars: string[] = [];
  if (!sid) missingEnvVars.push('TWILIO_ACCOUNT_SID');
  if (!token) missingEnvVars.push('TWILIO_AUTH_TOKEN');
  if (!fromNum) missingEnvVars.push('TWILIO_FROM_NUMBER');

  return {
    gmail: {
      mode: 'client_oauth_bearer',
      description: 'Gmail API accessed on behalf of the signed-in Google account via in-memory OAuth bearer token.',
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

function buildRawRfc2822Email(input: {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  inReplyTo?: string;
  references?: string;
}): string {
  const headers: string[] = [
    `To: ${stripHeaderInjection(input.to)}`,
    `Subject: ${stripHeaderInjection(input.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"'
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
  return encodeBase64Url(`${headers.join('\r\n')}\r\n\r\n${input.body}`);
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

async function gmailApiJson(
  endpointPath: string,
  accessToken: string,
  init: RequestInit = {},
  fetchImpl: FetchLike = fetch
): Promise<{ ok: boolean; status: number; data: any; error?: string }> {
  if (!accessToken || !accessToken.trim()) {
    return {
      ok: false,
      status: 401,
      data: null,
      error: 'Gmail is not connected for this browser session. Sign in with Google to authorize Gmail access.'
    };
  }
  const url = `https://gmail.googleapis.com/gmail/v1/users/me/${endpointPath.replace(/^\/+/, '')}`;
  try {
    const res = await fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken.trim()}`,
        'Content-Type': 'application/json',
        ...(init.headers || {})
      }
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { raw: text };
    }
    if (!res.ok) {
      const apiMsg =
        parsed?.error?.message ||
        parsed?.error_description ||
        parsed?.error ||
        `Gmail API returned HTTP ${res.status}`;
      return { ok: false, status: res.status, data: parsed, error: String(apiMsg) };
    }
    return { ok: true, status: res.status, data: parsed };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err?.message || 'Network failure contacting Gmail API'
    };
  }
}

export async function listOrSearchEmails(
  options: {
    accessToken: string;
    query?: string;
    maxResults?: number;
    labelIds?: string[];
    fetchImpl?: FetchLike;
    customBaseDir?: string;
  }
): Promise<{
  success: boolean;
  errorCode?: string;
  error?: string;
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
  if (!options.accessToken || !options.accessToken.trim()) {
    return {
      success: false,
      errorCode: 'GMAIL_AUTH_REQUIRED',
      error: 'Gmail is not connected. Sign in with Google first so Larua can read your inbox with permission.'
    };
  }

  const maxResults = Math.max(1, Math.min(options.maxResults || 10, 25));
  const params = new URLSearchParams({ maxResults: String(maxResults) });
  if (options.query?.trim()) params.set('q', options.query.trim());
  if (Array.isArray(options.labelIds) && options.labelIds.length > 0) {
    for (const lid of options.labelIds) params.append('labelIds', lid);
  }

  const listRes = await gmailApiJson(`messages?${params.toString()}`, options.accessToken, {}, options.fetchImpl);
  if (!listRes.ok) {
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
      errorCode: listRes.status === 401 || listRes.status === 403 ? 'GMAIL_AUTH_REQUIRED' : 'GMAIL_API_ERROR',
      error: listRes.error,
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
      options.fetchImpl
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

  return { success: true, messages: detailed, receipt };
}

export async function readEmailOrThread(
  options: {
    accessToken: string;
    messageId?: string;
    threadId?: string;
    fetchImpl?: FetchLike;
  }
): Promise<{
  success: boolean;
  errorCode?: string;
  error?: string;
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
  }>;
  receipt?: ActionReceipt;
}> {
  if (!options.accessToken || !options.accessToken.trim()) {
    return {
      success: false,
      errorCode: 'GMAIL_AUTH_REQUIRED',
      error: 'Gmail is not connected. Sign in with Google to read email content.'
    };
  }
  if (!options.messageId && !options.threadId) {
    return { success: false, errorCode: 'INVALID_ARGUMENTS', error: 'Provide messageId or threadId.' };
  }

  const endpoint = options.threadId
    ? `threads/${encodeURIComponent(options.threadId)}?format=full`
    : `messages/${encodeURIComponent(options.messageId!)}?format=full`;
  const res = await gmailApiJson(endpoint, options.accessToken, {}, options.fetchImpl);
  if (!res.ok) {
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
      errorCode: res.status === 401 || res.status === 403 ? 'GMAIL_AUTH_REQUIRED' : 'GMAIL_API_ERROR',
      error: res.error,
      receipt
    };
  }

  const rawMsgs = Array.isArray(res.data?.messages) ? res.data.messages : [res.data];
  const formatted = rawMsgs.map((m: any) => {
    const hdrs = m?.payload?.headers;
    return {
      id: String(m?.id || ''),
      threadId: String(m?.threadId || options.threadId || ''),
      from: extractEmailHeader(hdrs, 'From'),
      to: extractEmailHeader(hdrs, 'To'),
      subject: extractEmailHeader(hdrs, 'Subject') || '(no subject)',
      date: extractEmailHeader(hdrs, 'Date'),
      messageIdHeader: extractEmailHeader(hdrs, 'Message-ID') || extractEmailHeader(hdrs, 'Message-Id'),
      bodyText: extractPlainTextFromGmailPayload(m?.payload).slice(0, 6000),
      labelIds: Array.isArray(m?.labelIds) ? m.labelIds : []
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
    threadId: formatted[0]?.threadId,
    messages: formatted,
    receipt
  };
}

export async function organizeEmailMessage(
  options: {
    accessToken: string;
    messageId: string;
    operation: 'mark_read' | 'mark_unread' | 'archive' | 'star' | 'unstar' | 'trash' | 'labels';
    addLabelIds?: string[];
    removeLabelIds?: string[];
    fetchImpl?: FetchLike;
  }
): Promise<{
  success: boolean;
  errorCode?: string;
  error?: string;
  labelIds?: string[];
  receipt?: ActionReceipt;
}> {
  if (!options.accessToken || !options.accessToken.trim()) {
    return {
      success: false,
      errorCode: 'GMAIL_AUTH_REQUIRED',
      error: 'Gmail is not connected. Sign in with Google to organize emails.'
    };
  }
  if (!options.messageId?.trim()) {
    return { success: false, errorCode: 'INVALID_ARGUMENTS', error: 'messageId is required.' };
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
    options.fetchImpl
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
    return {
      success: false,
      errorCode: res.status === 401 || res.status === 403 ? 'GMAIL_AUTH_REQUIRED' : 'GMAIL_API_ERROR',
      error: res.error,
      receipt
    };
  }

  return {
    success: true,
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
    authorizedByUser?: boolean;
    explicitUserRequest?: boolean;
    confidence?: number;
    fetchImpl?: FetchLike;
    customBaseDir?: string;
  }
): Promise<{
  success: boolean;
  status: 'drafted' | 'sent' | 'failed' | 'deferred' | 'declined' | 'needs_clarification';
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
      judgment,
      messageRecord: record,
      errorCode: `JUDGMENT_${judgment.verdict.toUpperCase()}`,
      error: judgment.clarifyingQuestion || judgment.reason
    };
  }

  if (!options.accessToken || !options.accessToken.trim()) {
    const error = 'Gmail is not connected. Sign in with Google to authorize sending or saving drafts.';
    const receipt = recordActionReceipt({
      actionType: options.mode === 'draft' ? 'email_draft' : 'email_send',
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
      judgment,
      messageRecord: record,
      errorCode: 'GMAIL_AUTH_REQUIRED',
      error,
      receipt
    };
  }

  const rawEncoded = buildRawRfc2822Email({
    to: recipient!,
    subject: options.subject.trim(),
    body: options.body,
    cc: options.cc,
    inReplyTo: options.inReplyTo,
    references: options.references
  });

  const payload =
    options.mode === 'draft'
      ? { message: { raw: rawEncoded, ...(options.threadId ? { threadId: options.threadId } : {}) } }
      : { raw: rawEncoded, ...(options.threadId ? { threadId: options.threadId } : {}) };

  const res = await gmailApiJson(
    options.mode === 'draft' ? 'drafts' : 'messages/send',
    options.accessToken,
    {
      method: 'POST',
      body: JSON.stringify(payload)
    },
    options.fetchImpl
  );

  if (!res.ok) {
    const receipt = recordActionReceipt({
      actionType: options.mode === 'draft' ? 'email_draft' : 'email_send',
      actor: 'larua-gmail',
      capabilityUsed: `communications_engine.draftOrSendEmail (${options.mode})`,
      riskLevel: options.mode === 'send' ? 'medium' : 'low',
      reversible: options.mode === 'draft',
      rawInput: { to: recipient, subject: options.subject },
      summary: `Gmail ${options.mode} failed (${res.status}): ${res.error}`,
      outcome: 'failed',
      reasonIfBlocked: res.error,
      changedTarget: '.sovereign_state/communications.json',
      provenance: 'Gmail REST API'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'email',
        direction: 'outbound',
        status: 'failed',
        participant: recipient!,
        participantName: targetRes.contactName,
        recipient: recipient!,
        subject: options.subject,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        threadId: options.threadId,
        provider: 'gmail_api',
        error: res.error,
        errorCode: res.status === 401 || res.status === 403 ? 'GMAIL_AUTH_REQUIRED' : 'GMAIL_API_ERROR',
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );
    return {
      success: false,
      status: 'failed',
      judgment,
      messageRecord: record,
      errorCode: record.errorCode,
      error: res.error,
      receipt
    };
  }

  const providerMessageId = String(res.data?.id || res.data?.message?.id || '');
  const resolvedThreadId = String(res.data?.threadId || res.data?.message?.threadId || options.threadId || '');
  const contact = upsertContact(
    { name: targetRes.contactName, email: recipient!, incrementInteraction: options.mode === 'send' },
    options.customBaseDir
  );

  const receipt = recordActionReceipt({
    actionType: options.mode === 'draft' ? 'email_draft' : 'email_send',
    actor: 'larua-gmail',
    capabilityUsed: `communications_engine.draftOrSendEmail (${options.mode})`,
    riskLevel: options.mode === 'send' ? 'medium' : 'low',
    reversible: options.mode === 'draft',
    rawInput: { to: recipient, subject: options.subject, threadId: resolvedThreadId },
    summary:
      options.mode === 'draft'
        ? `Created Gmail draft "${options.subject}" for ${recipient}`
        : `Sent email "${options.subject}" to ${recipient}`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/communications.json',
    provenance: `Gmail ID ${providerMessageId || 'verified'}`
  });

  const record = appendCommunicationRecord(
    {
      channel: 'email',
      direction: 'outbound',
      status: options.mode === 'draft' ? 'drafted' : 'sent',
      participant: recipient!,
      participantName: contact.name,
      recipient: recipient!,
      subject: options.subject.trim(),
      bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
      threadId: resolvedThreadId || undefined,
      provider: 'gmail_api',
      providerMessageId: providerMessageId || undefined,
      judgmentVerdict: judgment.verdict,
      judgmentReason: judgment.reason,
      receiptId: receipt.id
    },
    options.customBaseDir
  );

  try {
    appendHistoricalEntry(
      {
        eventType: 'COMMUNICATION_EVENT',
        actor: 'larua-gmail',
        details: `${options.mode === 'draft' ? 'Drafted' : 'Sent'} email "${options.subject}" to ${recipient}`,
        provenance: `ActionReceipt ${receipt.id}`
      },
      options.customBaseDir
    );
    appendExperientialEntry(
      {
        episodeType: 'tool_execution',
        summary: `${options.mode === 'draft' ? 'Drafted' : 'Sent'} email to ${recipient} ("${options.subject}")`,
        outcome: 'success',
        provenance: `Gmail ${providerMessageId || 'ok'}`,
        tags: ['email', options.mode]
      },
      options.customBaseDir
    );
  } catch {
    // non-fatal
  }

  return {
    success: true,
    status: options.mode === 'draft' ? 'drafted' : 'sent',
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
    fetchImpl?: FetchLike;
    customBaseDir?: string;
  }
): Promise<{
  success: boolean;
  status: 'sent' | 'queued' | 'failed' | 'deferred' | 'declined' | 'needs_clarification';
  judgment: JudgmentEvaluationResult;
  messageRecord?: CommunicationMessageRecord;
  providerMessageId?: string;
  errorCode?: string;
  error?: string;
  receipt?: ActionReceipt;
}> {
  const targetRes = resolveParticipantTarget(options.to, 'sms', options.customBaseDir);
  const recipient = targetRes.resolved;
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
      judgment,
      messageRecord: record,
      errorCode: `JUDGMENT_${judgment.verdict.toUpperCase()}`,
      error: judgment.clarifyingQuestion || judgment.reason
    };
  }

  const providerStatus = getCommunicationProviderStatus();
  if (!providerStatus.sms.configured) {
    const error = `SMS gateway is not configured on the server. Missing environment variable(s): ${providerStatus.sms.missingEnvVars.join(', ')}.`;
    const receipt = recordActionReceipt({
      actionType: 'sms_send',
      actor: 'larua-sms',
      capabilityUsed: 'communications_engine.sendSmsMessage',
      riskLevel: 'medium',
      reversible: false,
      rawInput: { to: recipient, bodyLength: options.body.length },
      summary: `SMS send failed: ${error}`,
      outcome: 'failed',
      reasonIfBlocked: error,
      changedTarget: '.sovereign_state/communications.json',
      provenance: 'Twilio SMS Gateway check'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'sms',
        direction: 'outbound',
        status: 'failed',
        participant: recipient!,
        participantName: targetRes.contactName,
        recipient: recipient!,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        provider: 'twilio_sms',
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
      judgment,
      messageRecord: record,
      errorCode: 'UNCONFIGURED_SMS_PROVIDER',
      error,
      receipt
    };
  }

  const sid = process.env.TWILIO_ACCOUNT_SID!.trim();
  const token = process.env.TWILIO_AUTH_TOKEN!.trim();
  const from = normalizePhoneNumber(process.env.TWILIO_FROM_NUMBER!.trim()) || process.env.TWILIO_FROM_NUMBER!.trim();

  const fetchImpl = options.fetchImpl || fetch;
  const form = new URLSearchParams({
    From: from,
    To: recipient!,
    Body: options.body
  });

  try {
    const basicAuth = Buffer.from(`${sid}:${token}`).toString('base64');
    const res = await fetchImpl(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: form.toString()
      }
    );
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      const apiErr = data?.message || data?.error_message || `Twilio returned HTTP ${res.status}`;
      const receipt = recordActionReceipt({
        actionType: 'sms_send',
        actor: 'larua-sms',
        capabilityUsed: 'communications_engine.sendSmsMessage',
        riskLevel: 'medium',
        reversible: false,
        rawInput: { to: recipient, httpStatus: res.status },
        summary: `SMS send to ${recipient} failed (${res.status}): ${apiErr}`,
        outcome: 'failed',
        reasonIfBlocked: String(apiErr),
        changedTarget: '.sovereign_state/communications.json',
        provenance: 'Twilio REST API'
      });
      const record = appendCommunicationRecord(
        {
          channel: 'sms',
          direction: 'outbound',
          status: 'failed',
          participant: recipient!,
          participantName: targetRes.contactName,
          sender: from,
          recipient: recipient!,
          bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
          provider: 'twilio_sms',
          error: String(apiErr),
          errorCode: 'TWILIO_API_ERROR',
          judgmentVerdict: judgment.verdict,
          judgmentReason: judgment.reason,
          receiptId: receipt.id
        },
        options.customBaseDir
      );
      return {
        success: false,
        status: 'failed',
        judgment,
        messageRecord: record,
        errorCode: 'TWILIO_API_ERROR',
        error: String(apiErr),
        receipt
      };
    }

    const messageSid = String(data?.sid || '');
    const carrierStatus = String(data?.status || 'queued').toLowerCase();
    const mappedStatus: 'sent' | 'queued' =
      carrierStatus === 'sent' || carrierStatus === 'delivered' ? 'sent' : 'queued';

    const contact = upsertContact(
      { name: targetRes.contactName, phone: recipient!, incrementInteraction: true },
      options.customBaseDir
    );
    const receipt = recordActionReceipt({
      actionType: 'sms_send',
      actor: 'larua-sms',
      capabilityUsed: 'communications_engine.sendSmsMessage',
      riskLevel: 'medium',
      reversible: false,
      rawInput: { to: recipient, sid: messageSid, carrierStatus },
      summary: `Dispatched SMS to ${recipient} via Twilio (${carrierStatus})`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/communications.json',
      provenance: `Twilio SID ${messageSid || 'verified'}`
    });
    const record = appendCommunicationRecord(
      {
        channel: 'sms',
        direction: 'outbound',
        status: mappedStatus,
        participant: recipient!,
        participantName: contact.name,
        sender: from,
        recipient: recipient!,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        threadId: `sms:${recipient}`,
        provider: 'twilio_sms',
        providerMessageId: messageSid || undefined,
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );

    try {
      appendHistoricalEntry(
        {
          eventType: 'COMMUNICATION_EVENT',
          actor: 'larua-sms',
          details: `Dispatched SMS to ${recipient} (Twilio status=${carrierStatus})`,
          provenance: `ActionReceipt ${receipt.id}`
        },
        options.customBaseDir
      );
      appendExperientialEntry(
        {
          episodeType: 'tool_execution',
          summary: `Sent SMS to ${recipient} (status=${carrierStatus})`,
          outcome: 'success',
          provenance: `Twilio ${messageSid || 'ok'}`,
          tags: ['sms', 'outbound']
        },
        options.customBaseDir
      );
    } catch {
      // non-fatal
    }

    return {
      success: true,
      status: mappedStatus,
      judgment,
      messageRecord: record,
      providerMessageId: messageSid,
      receipt
    };
  } catch (err: any) {
    const errMsg = err?.message || 'Network failure contacting Twilio API';
    const receipt = recordActionReceipt({
      actionType: 'sms_send',
      actor: 'larua-sms',
      capabilityUsed: 'communications_engine.sendSmsMessage',
      riskLevel: 'medium',
      reversible: false,
      rawInput: { to: recipient },
      summary: `SMS network failure to ${recipient}: ${errMsg}`,
      outcome: 'failed',
      reasonIfBlocked: errMsg,
      changedTarget: '.sovereign_state/communications.json',
      provenance: 'Twilio REST API'
    });
    const record = appendCommunicationRecord(
      {
        channel: 'sms',
        direction: 'outbound',
        status: 'failed',
        participant: recipient!,
        participantName: targetRes.contactName,
        sender: from,
        recipient: recipient!,
        bodyPreview: sanitizeCredentialText(options.body).slice(0, 220),
        provider: 'twilio_sms',
        error: errMsg,
        errorCode: 'TWILIO_NETWORK_ERROR',
        judgmentVerdict: judgment.verdict,
        judgmentReason: judgment.reason,
        receiptId: receipt.id
      },
      options.customBaseDir
    );
    return {
      success: false,
      status: 'failed',
      judgment,
      messageRecord: record,
      errorCode: 'TWILIO_NETWORK_ERROR',
      error: errMsg,
      receipt
    };
  }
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

  const res = await fetchImpl(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages/${encodeURIComponent(target.providerMessageId)}.json`,
    {
      headers: { Authorization: `Basic ${basicAuth}` }
    }
  );
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { success: false, error: data?.message || `Twilio HTTP ${res.status}` };
  }

  const st = String(data?.status || '').toLowerCase();
  if (st === 'delivered') target.status = 'delivered';
  else if (st === 'sent') target.status = 'sent';
  else if (st === 'undelivered' || st === 'failed') {
    target.status = 'failed';
    target.error = data?.error_message || `Twilio reported status=${st}`;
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
