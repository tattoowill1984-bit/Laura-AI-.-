import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ReminderItem } from './src/types.js';
import { gatedFetch } from './nightwatch/integration.js';
import { recordActionReceipt } from './action_receipts.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const VAPID_KEYS_FILE = 'vapid_keys.json';
const PUSH_SUBS_FILE = 'push_subscriptions.json';
const MAX_SUBSCRIPTIONS = 50;

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
  subject: string;
  createdAt: string;
}

export interface StoredPushSubscription {
  id: string;
  endpoint: string;
  expirationTime: number | null;
  keys: {
    p256dh: string;
    auth: string;
  };
  userAgent?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  reminderId?: string;
  triggeredAt?: string;
}

export interface PushDispatchSummary {
  attempted: number;
  delivered: number;
  removedExpired: number;
  failed: number;
  errors: string[];
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function resolveStatePath(filename: string, customBaseDir?: string): string {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  ensureDir(baseDir);
  return path.join(baseDir, filename);
}

function atomicWriteJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function generateVapidKeyPair(subject = 'mailto:larua-assistant@localhost.invalid'): VapidKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string };
  const privJwk = privateKey.export({ format: 'jwk' }) as { d?: string };
  const rawPub = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(pubJwk.x || '', 'base64url'),
    Buffer.from(pubJwk.y || '', 'base64url')
  ]);
  const rawPriv = Buffer.from(privJwk.d || '', 'base64url');
  return {
    publicKey: rawPub.toString('base64url'),
    privateKey: rawPriv.toString('base64url'),
    subject,
    createdAt: new Date().toISOString()
  };
}

export function getOrCreateVapidKeys(customBaseDir?: string): VapidKeyPair {
  const envPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPriv = (process.env.VAPID_PRIVATE_KEY || '').trim();
  const envSubject = (process.env.VAPID_SUBJECT || '').trim() || 'mailto:larua-assistant@localhost.invalid';

  if (envPub && envPriv) {
    return {
      publicKey: envPub,
      privateKey: envPriv,
      subject: envSubject,
      createdAt: 'env'
    };
  }

  const keyPath = resolveStatePath(VAPID_KEYS_FILE, customBaseDir);
  if (fs.existsSync(keyPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
      if (
        parsed &&
        typeof parsed.publicKey === 'string' &&
        typeof parsed.privateKey === 'string' &&
        Buffer.from(parsed.publicKey, 'base64url').length === 65 &&
        Buffer.from(parsed.privateKey, 'base64url').length === 32
      ) {
        return {
          publicKey: parsed.publicKey,
          privateKey: parsed.privateKey,
          subject: typeof parsed.subject === 'string' && parsed.subject ? parsed.subject : envSubject,
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString()
        };
      }
    } catch {
      // Regenerate clean keys below
    }
  }

  const created = generateVapidKeyPair(envSubject);
  atomicWriteJson(keyPath, created);
  return created;
}

export function listPushSubscriptions(customBaseDir?: string): StoredPushSubscription[] {
  const subPath = resolveStatePath(PUSH_SUBS_FILE, customBaseDir);
  if (!fs.existsSync(subPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(subPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveAllPushSubscriptions(subs: StoredPushSubscription[], customBaseDir?: string): void {
  const subPath = resolveStatePath(PUSH_SUBS_FILE, customBaseDir);
  atomicWriteJson(subPath, subs.slice(-MAX_SUBSCRIPTIONS));
}

export function validatePushSubscriptionInput(raw: any): {
  valid: boolean;
  error?: string;
  endpoint?: string;
  expirationTime?: number | null;
  keys?: { p256dh: string; auth: string };
} {
  if (!raw || typeof raw !== 'object') {
    return { valid: false, error: 'Push subscription object is required' };
  }
  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : '';
  if (!endpoint) {
    return { valid: false, error: 'Subscription endpoint URL is required' };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    return { valid: false, error: 'Invalid subscription endpoint URL' };
  }
  if (parsedUrl.protocol !== 'https:') {
    return { valid: false, error: 'Subscription endpoint must use HTTPS' };
  }
  const host = parsedUrl.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\.|^10\.|^192\.168\.|^169\.254\.|^0\.|^172\.(1[6-9]|2\d|3[0-1])\.|^\[::1\]$/i.test(host)
  ) {
    return { valid: false, error: 'Subscription endpoint cannot target local or private addresses' };
  }
  const p256dh = typeof raw.keys?.p256dh === 'string' ? raw.keys.p256dh.trim() : '';
  const auth = typeof raw.keys?.auth === 'string' ? raw.keys.auth.trim() : '';
  if (!p256dh || !auth) {
    return { valid: false, error: 'Subscription keys.p256dh and keys.auth are required' };
  }
  const pubBuf = Buffer.from(p256dh, 'base64url');
  const authBuf = Buffer.from(auth, 'base64url');
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    return { valid: false, error: 'Invalid p256dh key (expected 65-byte uncompressed EC point)' };
  }
  if (authBuf.length !== 16) {
    return { valid: false, error: 'Invalid auth secret (expected 16 bytes)' };
  }
  return {
    valid: true,
    endpoint: parsedUrl.href,
    expirationTime: typeof raw.expirationTime === 'number' ? raw.expirationTime : null,
    keys: { p256dh, auth }
  };
}

export function savePushSubscription(
  raw: any,
  userAgent?: string,
  customBaseDir?: string
): StoredPushSubscription {
  const checked = validatePushSubscriptionInput(raw);
  if (!checked.valid || !checked.endpoint || !checked.keys) {
    throw new Error(checked.error || 'Invalid push subscription');
  }

  const subs = listPushSubscriptions(customBaseDir);
  const now = new Date().toISOString();
  const idx = subs.findIndex((s) => s.endpoint === checked.endpoint);

  if (idx !== -1) {
    subs[idx] = {
      ...subs[idx],
      expirationTime: checked.expirationTime ?? null,
      keys: checked.keys,
      ...(userAgent ? { userAgent } : {}),
      updatedAt: now
    };
    saveAllPushSubscriptions(subs, customBaseDir);
    return subs[idx];
  }

  const created: StoredPushSubscription = {
    id: `psub_${crypto.createHash('sha256').update(checked.endpoint).digest('hex').slice(0, 12)}`,
    endpoint: checked.endpoint,
    expirationTime: checked.expirationTime ?? null,
    keys: checked.keys,
    ...(userAgent ? { userAgent } : {}),
    createdAt: now,
    updatedAt: now
  };
  subs.push(created);
  saveAllPushSubscriptions(subs, customBaseDir);
  return created;
}

export function removePushSubscription(endpoint: string, customBaseDir?: string): boolean {
  const clean = (endpoint || '').trim();
  if (!clean) return false;
  const subs = listPushSubscriptions(customBaseDir);
  const filtered = subs.filter((s) => s.endpoint !== clean);
  if (filtered.length === subs.length) return false;
  saveAllPushSubscriptions(filtered, customBaseDir);
  return true;
}

export function signVapidJwt(
  audience: string,
  keys: VapidKeyPair,
  ttlSeconds = 12 * 60 * 60
): string {
  const rawPub = Buffer.from(keys.publicKey, 'base64url');
  const x = rawPub.subarray(1, 33).toString('base64url');
  const y = rawPub.subarray(33, 65).toString('base64url');
  const privateKeyObj = crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x,
      y,
      d: keys.privateKey
    },
    format: 'jwk'
  });

  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const nowSec = Math.floor(Date.now() / 1000);
  const claimsB64 = Buffer.from(
    JSON.stringify({
      aud: audience,
      exp: nowSec + ttlSeconds,
      sub: keys.subject
    })
  ).toString('base64url');
  const signingInput = `${headerB64}.${claimsB64}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyObj,
    dsaEncoding: 'ieee-p1363'
  });
  return `${signingInput}.${sig.toString('base64url')}`;
}

/**
 * RFC 8291 Web Push payload encryption (`aes128gcm`) using Node's built-in crypto.
 */
export function encryptWebPushPayload(
  payloadText: string,
  subscriptionKeys: { p256dh: string; auth: string }
): Buffer {
  const uaPublic = Buffer.from(subscriptionKeys.p256dh, 'base64url');
  const authSecret = Buffer.from(subscriptionKeys.auth, 'base64url');

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey(undefined, 'uncompressed'); // 65 bytes
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    uaPublic,
    asPublic
  ]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));

  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12)
  );

  const plaintextPadded = Buffer.concat([Buffer.from(payloadText, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintextPadded), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted, authTag]);
}

export async function sendWebPushToSubscription(
  sub: StoredPushSubscription,
  payload: PushNotificationPayload,
  options: {
    customBaseDir?: string;
    fetchFn?: typeof fetch;
    ttlSeconds?: number;
  } = {}
): Promise<{ ok: boolean; status: number; expired?: boolean; error?: string }> {
  const keys = getOrCreateVapidKeys(options.customBaseDir);
  const endpointUrl = new URL(sub.endpoint);
  const jwt = signVapidJwt(endpointUrl.origin, keys);
  const bodyBuffer = encryptWebPushPayload(JSON.stringify(payload), sub.keys);
  const bodyBytes = new Uint8Array(bodyBuffer);

  try {
    const res = await gatedFetch(
      sub.endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          TTL: String(options.ttlSeconds ?? 3600),
          Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
          'Crypto-Key': `p256ecdsa=${keys.publicKey}`
        },
        body: bodyBytes
      },
      {
        purpose: 'comms',
        customBaseDir: options.customBaseDir,
        fetchFn: options.fetchFn,
        allowBodySecrets: true,
        timeoutMs: 8000
      }
    );

    if (res.status === 404 || res.status === 410) {
      return { ok: false, status: res.status, expired: true, error: `Push subscription expired (HTTP ${res.status})` };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: `Push service returned HTTP ${res.status}` };
    }
    return { ok: true, status: res.status };
  } catch (err: any) {
    return { ok: false, status: 0, error: err?.message || 'Web Push request failed' };
  }
}

export async function sendPushNotificationToAll(
  payload: PushNotificationPayload,
  options: {
    customBaseDir?: string;
    fetchFn?: typeof fetch;
  } = {}
): Promise<PushDispatchSummary> {
  const subs = listPushSubscriptions(options.customBaseDir);
  const summary: PushDispatchSummary = {
    attempted: subs.length,
    delivered: 0,
    removedExpired: 0,
    failed: 0,
    errors: []
  };

  for (const sub of subs) {
    const res = await sendWebPushToSubscription(sub, payload, options);
    if (res.ok) {
      summary.delivered++;
    } else if (res.expired) {
      removePushSubscription(sub.endpoint, options.customBaseDir);
      summary.removedExpired++;
    } else {
      summary.failed++;
      if (res.error) summary.errors.push(res.error);
    }
  }

  return summary;
}

export async function dispatchReminderPushNotifications(
  triggeredReminders: ReminderItem[],
  options: {
    customBaseDir?: string;
    fetchFn?: typeof fetch;
  } = {}
): Promise<PushDispatchSummary> {
  if (!Array.isArray(triggeredReminders) || triggeredReminders.length === 0) {
    return { attempted: 0, delivered: 0, removedExpired: 0, failed: 0, errors: [] };
  }

  const subs = listPushSubscriptions(options.customBaseDir);
  if (subs.length === 0) {
    return { attempted: 0, delivered: 0, removedExpired: 0, failed: 0, errors: [] };
  }

  const aggregate: PushDispatchSummary = {
    attempted: 0,
    delivered: 0,
    removedExpired: 0,
    failed: 0,
    errors: []
  };

  for (const reminder of triggeredReminders) {
    const res = await sendPushNotificationToAll(
      {
        title: `Larua Reminder: ${reminder.title}`,
        body: reminder.sourceText || `Due now (${reminder.dueAt})`,
        tag: `larua-reminder-${reminder.id}`,
        url: '/',
        reminderId: reminder.id,
        triggeredAt: reminder.triggeredAt || new Date().toISOString()
      },
      options
    );
    aggregate.attempted += res.attempted;
    aggregate.delivered += res.delivered;
    aggregate.removedExpired += res.removedExpired;
    aggregate.failed += res.failed;
    aggregate.errors.push(...res.errors);
  }

  if (aggregate.delivered > 0) {
    recordActionReceipt({
      actionType: 'reminder_trigger',
      actor: 'larua-web-push',
      capabilityUsed: 'push_notifications_engine.dispatchReminderPushNotifications',
      riskLevel: 'low',
      reversible: true,
      rawInput: {
        remindersCount: triggeredReminders.length,
        delivered: aggregate.delivered
      },
      summary: `Delivered ${aggregate.delivered} Web Push notification(s) for ${triggeredReminders.length} triggered reminder(s).`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/push_subscriptions.json',
      provenance: 'Reminder monitor push dispatch'
    });
  }

  return aggregate;
}
