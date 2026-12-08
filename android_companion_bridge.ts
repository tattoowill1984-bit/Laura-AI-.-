import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AndroidCompanionBridgeStatus,
  AndroidCompanionDevice,
  CommunicationDeliveryState,
  CommunicationMessageRecord
} from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import {
  loadCommunicationsStore,
  normalizePhoneNumber,
  recordInboundSms,
  saveCommunicationsStore,
  upsertContact
} from './communications_engine.js';
import { sanitizeCredentialText } from './llm_connection_manager.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const ANDROID_STATE_FILE = 'android_companion.json';
const PAIRING_PIN_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEVICE_OFFLINE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const STALE_IN_FLIGHT_MS = 2 * 60 * 1000; // 2 minutes offline recovery threshold
const MAX_OUTBOX_ATTEMPTS = 5;

export interface AndroidDeviceRecord {
  id: string;
  name: string;
  phoneNumber?: string;
  tokenHash: string;
  status: 'active' | 'paired' | 'offline' | 'revoked';
  lastSeenAt: string;
  batteryPercent?: number;
  isCharging?: boolean;
  networkType?: string;
  appVersion?: string;
  capabilities: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PairingSession {
  pin: string;
  name?: string;
  phoneNumber?: string;
  createdAt: string;
  expiresAt: string;
}

export interface AndroidOutboxItem {
  id: string;
  commsRecordId?: string;
  deviceId?: string;
  to: string;
  body: string;
  idempotencyKey?: string;
  status: 'queued' | 'in_flight' | 'sent' | 'delivered' | 'failed';
  attempts: number;
  carrierMessageId?: string;
  error?: string;
  queuedAt: string;
  sentAt?: string;
  deliveredAt?: string;
  updatedAt: string;
}

export interface AndroidCompanionStoreData {
  devices: AndroidDeviceRecord[];
  pairingSessions: PairingSession[];
  outbox: AndroidOutboxItem[];
  updatedAt: string;
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getAndroidStorePath(customBaseDir?: string): string {
  const dir = customBaseDir || DEFAULT_STATE_DIR;
  ensureDir(dir);
  return path.join(dir, ANDROID_STATE_FILE);
}

function safeWriteJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function loadAndroidStore(customBaseDir?: string): AndroidCompanionStoreData {
  const filePath = getAndroidStorePath(customBaseDir);
  if (!fs.existsSync(filePath)) {
    return { devices: [], pairingSessions: [], outbox: [], updatedAt: new Date().toISOString() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      devices: Array.isArray(parsed?.devices) ? parsed.devices : [],
      pairingSessions: Array.isArray(parsed?.pairingSessions) ? parsed.pairingSessions : [],
      outbox: Array.isArray(parsed?.outbox) ? parsed.outbox : [],
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  } catch {
    return { devices: [], pairingSessions: [], outbox: [], updatedAt: new Date().toISOString() };
  }
}

export function saveAndroidStore(store: AndroidCompanionStoreData, customBaseDir?: string): void {
  // Prune expired pairing sessions
  const now = Date.now();
  store.pairingSessions = (store.pairingSessions || []).filter(
    (p) => Date.parse(p.expiresAt) > now
  );
  // Cap outbox to most recent 500 items
  store.outbox = (store.outbox || []).slice(-500);
  store.updatedAt = new Date().toISOString();
  safeWriteJson(getAndroidStorePath(customBaseDir), store);
}

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw.trim(), 'utf8').digest('hex');
}

export function authenticateDeviceToken(
  rawToken: string,
  customBaseDir?: string
): AndroidDeviceRecord | null {
  if (!rawToken || !rawToken.trim()) return null;
  const store = loadAndroidStore(customBaseDir);
  const hashed = hashToken(rawToken);
  const device = store.devices.find((d) => d.tokenHash === hashed);
  if (!device || device.status === 'revoked') return null;
  return device;
}

// ==========================================
// PAIRING & REGISTRATION
// ==========================================

export function generatePairingSession(
  input: { name?: string; phoneNumber?: string } = {},
  customBaseDir?: string
): { pin: string; expiresAt: string; instructions: string } {
  const store = loadAndroidStore(customBaseDir);
  // Generate a cryptographically secure 6-digit numeric PIN
  const pin = (Math.floor(100000 + crypto.randomInt(900000))).toString();
  const now = Date.now();
  const expiresAt = new Date(now + PAIRING_PIN_TTL_MS).toISOString();

  store.pairingSessions.push({
    pin,
    name: input.name?.trim(),
    phoneNumber: input.phoneNumber ? normalizePhoneNumber(input.phoneNumber) || undefined : undefined,
    createdAt: new Date(now).toISOString(),
    expiresAt
  });

  saveAndroidStore(store, customBaseDir);

  recordActionReceipt({
    actionType: 'pairing_generate',
    actor: 'larua-android-bridge',
    capabilityUsed: 'android_companion_bridge.generatePairingSession',
    riskLevel: 'low',
    reversible: true,
    rawInput: { name: input.name, expiresAt },
    summary: `Generated companion pairing code (expires in 15 min)`,
    outcome: 'executed',
    provenance: 'Android Companion Manager'
  });

  return {
    pin,
    expiresAt,
    instructions: `Open the LARUA AI Android Companion on your phone, enter PIN ${pin}, and confirm pairing.`
  };
}

export function completePairing(
  input: {
    pin: string;
    deviceName?: string;
    phoneNumber?: string;
    deviceId?: string;
    appVersion?: string;
    capabilities?: string[];
  },
  customBaseDir?: string
): {
  success: boolean;
  device?: AndroidCompanionDevice;
  deviceToken?: string;
  error?: string;
} {
  const store = loadAndroidStore(customBaseDir);
  const now = Date.now();
  const cleanPin = (input.pin || '').trim();

  const sessionIdx = store.pairingSessions.findIndex(
    (p) => p.pin === cleanPin && Date.parse(p.expiresAt) > now
  );

  if (sessionIdx === -1) {
    return {
      success: false,
      error: 'Invalid or expired pairing code. Please generate a new pairing PIN in the LARUA AI dashboard.'
    };
  }

  const session = store.pairingSessions[sessionIdx];
  store.pairingSessions.splice(sessionIdx, 1); // consume PIN

  const rawToken = `larua_and_${Date.now().toString(36)}_${crypto.randomBytes(24).toString('hex')}`;
  const tokenHash = hashToken(rawToken);
  const id = input.deviceId?.trim() || `and_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const normPhone = input.phoneNumber
    ? normalizePhoneNumber(input.phoneNumber)
    : session.phoneNumber
    ? normalizePhoneNumber(session.phoneNumber)
    : undefined;
  const name = input.deviceName?.trim() || session.name || 'Android Device';

  const newDevice: AndroidDeviceRecord = {
    id,
    name,
    phoneNumber: normPhone || undefined,
    tokenHash,
    status: 'active',
    lastSeenAt: new Date().toISOString(),
    appVersion: input.appVersion || '1.0.0',
    capabilities: Array.isArray(input.capabilities) && input.capabilities.length > 0
      ? input.capabilities
      : ['sms_read', 'sms_send', 'sms_sync', 'mms'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  // Replace existing registration for same deviceId if present, else prepend
  const existingIdx = store.devices.findIndex((d) => d.id === id);
  if (existingIdx !== -1) {
    store.devices[existingIdx] = newDevice;
  } else {
    store.devices.unshift(newDevice);
  }

  saveAndroidStore(store, customBaseDir);

  recordActionReceipt({
    actionType: 'pairing_complete',
    actor: 'larua-android-bridge',
    capabilityUsed: 'android_companion_bridge.completePairing',
    riskLevel: 'medium',
    reversible: true,
    rawInput: { deviceId: id, name, phoneNumber: normPhone },
    summary: `Paired Android device "${name}" (${id}) with LARUA AI communication bridge`,
    outcome: 'executed',
    provenance: 'Android Companion Manager'
  });

  return {
    success: true,
    device: {
      id: newDevice.id,
      name: newDevice.name,
      phoneNumber: newDevice.phoneNumber,
      status: newDevice.status,
      lastSeenAt: newDevice.lastSeenAt,
      appVersion: newDevice.appVersion,
      capabilities: newDevice.capabilities,
      createdAt: newDevice.createdAt
    },
    deviceToken: rawToken
  };
}

export function revokeDevice(
  deviceId: string,
  customBaseDir?: string
): { success: boolean; error?: string } {
  const store = loadAndroidStore(customBaseDir);
  const target = store.devices.find((d) => d.id === deviceId);
  if (!target) {
    return { success: false, error: 'Device not found' };
  }
  target.status = 'revoked';
  target.updatedAt = new Date().toISOString();
  saveAndroidStore(store, customBaseDir);

  recordActionReceipt({
    actionType: 'device_revoke',
    actor: 'larua-android-bridge',
    capabilityUsed: 'android_companion_bridge.revokeDevice',
    riskLevel: 'medium',
    reversible: true,
    rawInput: { deviceId },
    summary: `Revoked paired Android device "${target.name}" (${deviceId})`,
    outcome: 'executed',
    provenance: 'Android Companion Manager'
  });

  return { success: true };
}

export function recordCompanionHeartbeat(
  rawToken: string,
  telemetry: {
    batteryPercent?: number;
    isCharging?: boolean;
    networkType?: string;
    phoneNumber?: string;
    capabilities?: string[];
  } = {},
  customBaseDir?: string
): { success: boolean; device?: AndroidCompanionDevice; error?: string } {
  const store = loadAndroidStore(customBaseDir);
  const hashed = hashToken(rawToken);
  const device = store.devices.find((d) => d.tokenHash === hashed);
  if (!device || device.status === 'revoked') {
    return { success: false, error: 'Unauthorized companion token' };
  }

  device.status = 'active';
  device.lastSeenAt = new Date().toISOString();
  if (typeof telemetry.batteryPercent === 'number') device.batteryPercent = telemetry.batteryPercent;
  if (typeof telemetry.isCharging === 'boolean') device.isCharging = telemetry.isCharging;
  if (typeof telemetry.networkType === 'string') device.networkType = telemetry.networkType;
  if (telemetry.phoneNumber) {
    const norm = normalizePhoneNumber(telemetry.phoneNumber);
    if (norm) device.phoneNumber = norm;
  }
  if (Array.isArray(telemetry.capabilities) && telemetry.capabilities.length > 0) {
    device.capabilities = Array.from(new Set([...device.capabilities, ...telemetry.capabilities.map(String)]));
  }
  device.updatedAt = new Date().toISOString();

  saveAndroidStore(store, customBaseDir);

  return {
    success: true,
    device: {
      id: device.id,
      name: device.name,
      phoneNumber: device.phoneNumber,
      status: device.status,
      lastSeenAt: device.lastSeenAt,
      batteryPercent: device.batteryPercent,
      isCharging: device.isCharging,
      networkType: device.networkType,
      appVersion: device.appVersion,
      capabilities: device.capabilities,
      createdAt: device.createdAt
    }
  };
}

// ==========================================
// OUTBOUND SMS QUEUE (PHONE DISPATCH)
// ==========================================

export function enqueueAndroidOutboundSms(
  input: {
    to: string;
    body: string;
    commsRecordId?: string;
    deviceId?: string;
    idempotencyKey?: string;
  },
  customBaseDir?: string
): AndroidOutboxItem {
  const store = loadAndroidStore(customBaseDir);
  const now = new Date().toISOString();
  const id = `out_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const item: AndroidOutboxItem = {
    id,
    commsRecordId: input.commsRecordId,
    deviceId: input.deviceId,
    to: input.to,
    body: input.body,
    idempotencyKey: input.idempotencyKey,
    status: 'queued',
    attempts: 0,
    queuedAt: now,
    updatedAt: now
  };

  store.outbox.push(item);
  saveAndroidStore(store, customBaseDir);
  return item;
}

export function recoverStaleOutboxItems(
  store: AndroidCompanionStoreData,
  customBaseDir?: string,
  staleThresholdMs = STALE_IN_FLIGHT_MS
): { recoveredCount: number; failedCount: number } {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let recoveredCount = 0;
  let failedCount = 0;
  const failedCommsIds = new Map<string, string>();

  for (const item of store.outbox) {
    if (item.status !== 'in_flight') continue;
    const updatedMs = Date.parse(item.updatedAt || item.queuedAt || '');
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs >= staleThresholdMs) {
      if (item.attempts < MAX_OUTBOX_ATTEMPTS) {
        item.status = 'queued';
        item.error = 'Recovered to queue after companion timeout/offline reconnect';
        item.updatedAt = nowIso;
        recoveredCount += 1;
      } else {
        item.status = 'failed';
        item.error = 'Exceeded maximum Android companion delivery retries';
        item.updatedAt = nowIso;
        failedCount += 1;
        if (item.commsRecordId) {
          failedCommsIds.set(item.commsRecordId, item.error);
        }
      }
    }
  }

  if (failedCommsIds.size > 0) {
    const commsStore = loadCommunicationsStore(customBaseDir);
    let dirty = false;
    for (const msg of commsStore.messages) {
      const errMsg = failedCommsIds.get(msg.id);
      if (errMsg) {
        msg.status = 'failed';
        msg.deliveryState = 'failed';
        msg.deliveryVerified = false;
        msg.error = errMsg;
        msg.updatedAt = nowIso;
        dirty = true;
      }
    }
    if (dirty) {
      saveCommunicationsStore(commsStore, customBaseDir);
    }
  }

  return { recoveredCount, failedCount };
}

export function pullPendingOutboxMessages(
  rawToken: string,
  limit = 10,
  customBaseDir?: string
): { success: boolean; messages?: AndroidOutboxItem[]; recoveredCount?: number; error?: string } {
  const device = authenticateDeviceToken(rawToken, customBaseDir);
  if (!device) {
    return { success: false, error: 'Unauthorized companion token' };
  }

  const store = loadAndroidStore(customBaseDir);
  const now = new Date().toISOString();
  const storeDevice = store.devices.find((d) => d.id === device.id);
  if (storeDevice) {
    storeDevice.status = 'active';
    storeDevice.lastSeenAt = now;
    storeDevice.updatedAt = now;
  }

  const recovery = recoverStaleOutboxItems(store, customBaseDir);

  const pending = store.outbox.filter(
    (item) => item.status === 'queued' && (!item.deviceId || item.deviceId === device.id)
  ).slice(0, Math.max(1, Math.min(limit, 50)));

  for (const item of pending) {
    item.status = 'in_flight';
    item.attempts += 1;
    item.updatedAt = now;
  }

  saveAndroidStore(store, customBaseDir);

  return { success: true, messages: pending, recoveredCount: recovery.recoveredCount };
}

export function ackOutboxMessage(
  rawToken: string,
  input: {
    outboxId: string;
    status: 'sent' | 'delivered' | 'failed';
    carrierMessageId?: string;
    error?: string;
  },
  customBaseDir?: string
): { success: boolean; error?: string } {
  const device = authenticateDeviceToken(rawToken, customBaseDir);
  if (!device) {
    return { success: false, error: 'Unauthorized companion token' };
  }

  const store = loadAndroidStore(customBaseDir);
  const item = store.outbox.find((o) => o.id === input.outboxId);
  if (!item) {
    return { success: false, error: 'Outbox message not found' };
  }

  const now = new Date().toISOString();
  item.status = input.status;
  item.carrierMessageId = input.carrierMessageId || item.carrierMessageId;
  item.error = input.error;
  item.updatedAt = now;
  if (input.status === 'sent') item.sentAt = now;
  if (input.status === 'delivered') item.deliveredAt = now;

  saveAndroidStore(store, customBaseDir);

  // Sync back to communications.json store if linked
  if (item.commsRecordId) {
    const commsStore = loadCommunicationsStore(customBaseDir);
    const commsIdx = commsStore.messages.findIndex((m) => m.id === item.commsRecordId);
    if (commsIdx !== -1) {
      const target = commsStore.messages[commsIdx];
      if (input.status === 'delivered') {
        target.status = 'delivered';
        target.deliveryState = 'delivered';
        target.deliveryVerified = true;
      } else if (input.status === 'sent') {
        target.status = 'sent';
        target.deliveryState = 'provider_accepted';
        target.deliveryVerified = false;
      } else if (input.status === 'failed') {
        target.status = 'failed';
        target.deliveryState = 'failed';
        target.deliveryVerified = false;
        target.error = input.error || 'Android SMS send failed';
      }
      target.providerMessageId = input.carrierMessageId || target.providerMessageId;
      target.updatedAt = now;
      commsStore.messages[commsIdx] = target;

      // Also update idempotency ledger if present
      if (target.idempotencyKey && commsStore.idempotencyRecords) {
        const idempKey = `sms_send:${target.idempotencyKey}`;
        if (commsStore.idempotencyRecords[idempKey]) {
          commsStore.idempotencyRecords[idempKey].status = target.status;
          commsStore.idempotencyRecords[idempKey].deliveryState = target.deliveryState;
          commsStore.idempotencyRecords[idempKey].deliveryVerified = target.deliveryVerified;
          commsStore.idempotencyRecords[idempKey].providerMessageId = target.providerMessageId;
          commsStore.idempotencyRecords[idempKey].updatedAt = now;
        }
      }

      saveCommunicationsStore(commsStore, customBaseDir);
    }
  }

  recordActionReceipt({
    actionType: 'sms_delivery_status',
    actor: 'larua-android-companion',
    capabilityUsed: 'android_companion_bridge.ackOutboxMessage',
    riskLevel: 'low',
    reversible: true,
    rawInput: { outboxId: input.outboxId, status: input.status, carrierId: input.carrierMessageId },
    summary: `Android companion confirmed SMS ${input.outboxId} status: ${input.status}`,
    outcome: input.status === 'failed' ? 'failed' : 'executed',
    provenance: `Android Device ${device.name}`
  });

  return { success: true };
}

// ==========================================
// INBOUND SMS SYNCHRONIZATION (FROM PHONE)
// ==========================================

export function syncInboundSmsBatch(
  rawToken: string,
  messages: Array<{
    from: string;
    to?: string;
    body: string;
    timestamp?: string;
    messageId?: string;
    threadId?: string;
  }>,
  customBaseDir?: string
): {
  success: boolean;
  syncedCount: number;
  duplicateCount: number;
  error?: string;
} {
  const device = authenticateDeviceToken(rawToken, customBaseDir);
  if (!device) {
    return { success: false, syncedCount: 0, duplicateCount: 0, error: 'Unauthorized companion token' };
  }

  const store = loadAndroidStore(customBaseDir);
  const storeDevice = store.devices.find((d) => d.id === device.id);
  const nowIso = new Date().toISOString();
  if (storeDevice) {
    storeDevice.status = 'active';
    storeDevice.lastSeenAt = nowIso;
    storeDevice.updatedAt = nowIso;
    saveAndroidStore(store, customBaseDir);
  }

  const commsStore = loadCommunicationsStore(customBaseDir);
  let syncedCount = 0;
  let duplicateCount = 0;
  const seenInBatch = new Set<string>();

  for (const msg of messages) {
    const rawFrom = String(msg.from || '').trim();
    const rawBody = String(msg.body || '').trim();
    if (!rawFrom || !rawBody) continue;

    const normFrom = normalizePhoneNumber(rawFrom) || rawFrom;
    const normTo = msg.to ? normalizePhoneNumber(msg.to) || msg.to.trim() : device.phoneNumber;
    const batchKey = msg.messageId
      ? `id:${msg.messageId}`
      : `body:${normFrom}:${rawBody.slice(0, 220)}:${msg.timestamp || ''}`;
    if (seenInBatch.has(batchKey)) {
      duplicateCount += 1;
      continue;
    }

    // Check for duplicate in recent communications store
    const isDup = commsStore.messages.some((m) => {
      if (m.channel !== 'sms' || m.direction !== 'inbound') return false;
      if (msg.messageId && m.providerMessageId === msg.messageId) return true;
      if (m.participant !== normFrom) return false;
      if (m.bodyPreview.trim() !== rawBody.slice(0, 220).trim()) return false;
      // If timestamps match within 2 minutes
      if (msg.timestamp && m.timestamp) {
        const diff = Math.abs(Date.parse(msg.timestamp) - Date.parse(m.timestamp));
        if (diff < 120_000) return true;
      }
      return false;
    });

    if (isDup) {
      duplicateCount += 1;
      seenInBatch.add(batchKey);
      continue;
    }

    seenInBatch.add(batchKey);
    // Ingest the message via recordInboundSms
    recordInboundSms(
      {
        from: normFrom,
        to: normTo,
        body: rawBody,
        messageSid: msg.messageId || `and_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        provider: 'android_bridge',
        executionPath: 'android_companion'
      },
      customBaseDir
    );
    syncedCount += 1;
  }

  return { success: true, syncedCount, duplicateCount };
}

// ==========================================
// STATUS & DIAGNOSTICS
// ==========================================

export function getAndroidBridgeStatus(customBaseDir?: string): AndroidCompanionBridgeStatus {
  const store = loadAndroidStore(customBaseDir);
  const recovery = recoverStaleOutboxItems(store, customBaseDir);
  if (recovery.recoveredCount > 0 || recovery.failedCount > 0) {
    saveAndroidStore(store, customBaseDir);
  }
  const now = Date.now();

  const devices: AndroidCompanionDevice[] = store.devices.map((d) => {
    const isRecentlyActive = now - Date.parse(d.lastSeenAt) < DEVICE_OFFLINE_THRESHOLD_MS;
    const computedStatus: AndroidCompanionDevice['status'] =
      d.status === 'revoked' ? 'revoked' : isRecentlyActive ? 'active' : 'offline';

    return {
      id: d.id,
      name: d.name,
      phoneNumber: d.phoneNumber,
      status: computedStatus,
      lastSeenAt: d.lastSeenAt,
      batteryPercent: d.batteryPercent,
      isCharging: d.isCharging,
      networkType: d.networkType,
      appVersion: d.appVersion,
      capabilities: d.capabilities,
      createdAt: d.createdAt
    };
  });

  const activeCount = devices.filter((d) => d.status === 'active').length;
  const pairedCount = devices.filter((d) => d.status !== 'revoked').length;
  const queuedCount = store.outbox.filter((o) => o.status === 'queued' || o.status === 'in_flight').length;
  const primaryPhone = devices.find((d) => d.phoneNumber && d.status === 'active')?.phoneNumber ||
    devices.find((d) => d.phoneNumber)?.phoneNumber;

  return {
    configured: pairedCount > 0,
    pairedDevicesCount: pairedCount,
    activeDevicesCount: activeCount,
    primaryPhoneNumber: primaryPhone,
    outboxQueuedCount: queuedCount,
    lastSyncAt: devices[0]?.lastSeenAt,
    devices
  };
}
