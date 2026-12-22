// Layer 1 Android companion state store (depends only on stateStore and src/types).
// Extracted from android_companion_bridge.ts to break the android_companion_bridge <-> communications_engine cycle.

import crypto from 'node:crypto';
import type {
  AndroidCompanionBridgeStatus,
  AndroidCompanionDevice
} from '../../src/types.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStatePaths
} from '../core/stateStore.js';

export const ANDROID_STATE_FILE = 'android_companion.json';
export const DEVICE_OFFLINE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
export const STALE_IN_FLIGHT_MS = 2 * 60 * 1000; // 2 minutes offline recovery threshold
export const MAX_OUTBOX_ATTEMPTS = 5;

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

export function getAndroidStorePath(customBaseDir?: string): string {
  const { baseDir, filePath } = resolveStatePaths(ANDROID_STATE_FILE, { customBaseDir });
  ensureDir(baseDir);
  return filePath;
}

export function loadAndroidStore(customBaseDir?: string): AndroidCompanionStoreData {
  const filePath = getAndroidStorePath(customBaseDir);
  const parsed = readJsonSync<Partial<AndroidCompanionStoreData> | null>(filePath, null);
  return {
    devices: Array.isArray(parsed?.devices) ? parsed.devices : [],
    pairingSessions: Array.isArray(parsed?.pairingSessions) ? parsed.pairingSessions : [],
    outbox: Array.isArray(parsed?.outbox) ? parsed.outbox : [],
    updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
  };
}

export function saveAndroidStore(store: AndroidCompanionStoreData, customBaseDir?: string): void {
  const now = Date.now();
  store.pairingSessions = (store.pairingSessions || []).filter(
    (p) => Date.parse(p.expiresAt) > now
  );
  store.outbox = (store.outbox || []).slice(-500);
  store.updatedAt = new Date().toISOString();
  atomicWriteJsonSync(getAndroidStorePath(customBaseDir), store, { spaces: 2, ensureParent: true });
}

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

export function recoverStaleOutboxItemsInStore(
  store: AndroidCompanionStoreData,
  staleThresholdMs = STALE_IN_FLIGHT_MS
): {
  recoveredCount: number;
  failedCount: number;
  failedCommsIds: Map<string, string>;
  nowIso: string;
} {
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

  return { recoveredCount, failedCount, failedCommsIds, nowIso };
}

export function computeAndroidBridgeStatus(
  customBaseDir?: string,
  onFailedCommsIds?: (failedCommsIds: Map<string, string>, nowIso: string) => void
): AndroidCompanionBridgeStatus {
  const store = loadAndroidStore(customBaseDir);
  const recovery = recoverStaleOutboxItemsInStore(store);
  if (recovery.failedCommsIds.size > 0 && onFailedCommsIds) {
    onFailedCommsIds(recovery.failedCommsIds, recovery.nowIso);
  }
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
  const primaryPhone =
    devices.find((d) => d.phoneNumber && d.status === 'active')?.phoneNumber ||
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
