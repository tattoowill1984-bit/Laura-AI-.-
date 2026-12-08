import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  BluetoothAdapterState,
  BluetoothBridgeJob,
  BluetoothBridgeStatus,
  BluetoothDeviceRecord,
  BluetoothGattServiceRecord,
  BluetoothJobAction,
  BluetoothTransport
} from './src/types.js';
import {
  authenticateDeviceToken,
  loadAndroidStore,
  saveAndroidStore
} from './android_companion_bridge.js';
import { recordActionReceipt } from './action_receipts.js';
import { emitRuntimeEvent } from './assistant_runtime_bus.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const BLUETOOTH_STATE_FILE = 'bluetooth_bridge.json';
const MAX_DEVICES_STORED = 250;
const MAX_JOBS_STORED = 300;
const STALE_BT_JOB_MS = 2 * 60 * 1000;
const MAX_BT_JOB_ATTEMPTS = 3;
const DEVICE_ACTIVE_WINDOW_MS = 5 * 60 * 1000;

export interface BluetoothStoreData {
  devices: BluetoothDeviceRecord[];
  jobs: BluetoothBridgeJob[];
  lastScanAt?: string;
  lastResultAt?: string;
  updatedAt: string;
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function getBluetoothStorePath(customBaseDir?: string): string {
  const dir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  ensureDir(dir);
  return path.join(dir, BLUETOOTH_STATE_FILE);
}

function safeWriteJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function loadBluetoothStore(customBaseDir?: string): BluetoothStoreData {
  const filePath = getBluetoothStorePath(customBaseDir);
  if (!fs.existsSync(filePath)) {
    return { devices: [], jobs: [], updatedAt: new Date().toISOString() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      devices: Array.isArray(parsed?.devices) ? parsed.devices : [],
      jobs: Array.isArray(parsed?.jobs) ? parsed.jobs : [],
      lastScanAt: typeof parsed?.lastScanAt === 'string' ? parsed.lastScanAt : undefined,
      lastResultAt: typeof parsed?.lastResultAt === 'string' ? parsed.lastResultAt : undefined,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  } catch {
    return { devices: [], jobs: [], updatedAt: new Date().toISOString() };
  }
}

export function saveBluetoothStore(store: BluetoothStoreData, customBaseDir?: string): void {
  const sortedDevices = [...(store.devices || [])]
    .sort((a, b) => Date.parse(b.lastSeenAt || '') - Date.parse(a.lastSeenAt || ''))
    .slice(0, MAX_DEVICES_STORED);
  const cappedJobs = (store.jobs || []).slice(-MAX_JOBS_STORED);
  const normalized: BluetoothStoreData = {
    devices: sortedDevices,
    jobs: cappedJobs,
    lastScanAt: store.lastScanAt,
    lastResultAt: store.lastResultAt,
    updatedAt: new Date().toISOString()
  };
  safeWriteJson(getBluetoothStorePath(customBaseDir), normalized);
}

export function isValidBluetoothAddress(address: string): boolean {
  const clean = (address || '').trim();
  if (!clean) return false;
  // Classic/Android BLE MAC (AA:BB:CC:DD:EE:FF) or Web Bluetooth opaque base64/device id
  return (
    /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(clean) ||
    /^[A-Za-z0-9:+/_=-]{6,96}$/.test(clean)
  );
}

export function isValidBluetoothUuid(uuid: string): boolean {
  const clean = (uuid || '').trim().replace(/^0x/i, '');
  if (!clean) return false;
  return (
    /^[0-9a-fA-F]{4}$/.test(clean) ||
    /^[0-9a-fA-F]{8}$/.test(clean) ||
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(clean)
  );
}

export function normalizeHexBytes(raw: string): string | null {
  const clean = (raw || '').trim().replace(/^0x/i, '').replace(/[\s:-]+/g, '');
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    return null;
  }
  return clean.toLowerCase();
}

export function decodeHexToUtf8(hex?: string): string | undefined {
  if (!hex) return undefined;
  const normalized = normalizeHexBytes(hex);
  if (!normalized) return undefined;
  try {
    const buf = Buffer.from(normalized, 'hex');
    if (buf.length === 0) return '';
    // Only return UTF-8 string if bytes are predominantly printable ASCII/UTF-8 text
    let printable = 0;
    for (const byte of buf) {
      if ((byte >= 0x20 && byte <= 0x7e) || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
        printable += 1;
      }
    }
    if (printable / buf.length < 0.75) return undefined;
    return buf.toString('utf8').replace(/\0+$/g, '');
  } catch {
    return undefined;
  }
}

export function encodeUtf8ToHex(text: string): string {
  return Buffer.from(text, 'utf8').toString('hex');
}

function sanitizeBluetoothDevices(
  rawDevices: any[],
  sourceDeviceId: string,
  sourceDeviceName: string,
  nowIso: string
): BluetoothDeviceRecord[] {
  const sanitized: BluetoothDeviceRecord[] = [];
  for (const raw of rawDevices.slice(0, 100)) {
    if (!raw || typeof raw !== 'object') continue;
    const addr = String(raw.address || raw.id || '').trim();
    if (!isValidBluetoothAddress(addr)) continue;

    const transportRaw = String(raw.transport || 'ble').toLowerCase();
    const transport: BluetoothTransport =
      transportRaw === 'classic'
        ? 'classic'
        : transportRaw === 'dual'
        ? 'dual'
        : transportRaw === 'web_bluetooth'
        ? 'web_bluetooth'
        : 'ble';

    const gattServices = Array.isArray(raw.gattServices)
      ? sanitizeGattServices(raw.gattServices, nowIso)
      : undefined;

    sanitized.push({
      address: addr,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : undefined,
      rssi: typeof raw.rssi === 'number' && Number.isFinite(raw.rssi) ? Math.round(raw.rssi) : undefined,
      bondState:
        raw.bondState === 'bonded' || raw.bondState === 'bonding' || raw.bondState === 'none'
          ? raw.bondState
          : undefined,
      transport,
      connectable: typeof raw.connectable === 'boolean' ? raw.connectable : undefined,
      manufacturerDataHex:
        typeof raw.manufacturerDataHex === 'string'
          ? normalizeHexBytes(raw.manufacturerDataHex) || undefined
          : undefined,
      advertisedServiceUuids: Array.isArray(raw.advertisedServiceUuids)
        ? raw.advertisedServiceUuids.map((u: unknown) => String(u).trim()).filter(isValidBluetoothUuid).slice(0, 24)
        : undefined,
      sourceDeviceId,
      sourceDeviceName,
      lastSeenAt: typeof raw.lastSeenAt === 'string' ? raw.lastSeenAt : nowIso,
      lastGattInspectedAt: gattServices ? nowIso : undefined,
      gattServices
    });
  }
  return sanitized;
}

function sanitizeGattServices(rawServices: any[], nowIso: string): BluetoothGattServiceRecord[] {
  const out: BluetoothGattServiceRecord[] = [];
  for (const svc of rawServices.slice(0, 64)) {
    if (!svc || typeof svc !== 'object') continue;
    const svcUuid = String(svc.uuid || '').trim();
    if (!isValidBluetoothUuid(svcUuid)) continue;
    const rawChars = Array.isArray(svc.characteristics) ? svc.characteristics : [];
    const characteristics = rawChars
      .slice(0, 64)
      .filter((c: any) => c && typeof c === 'object' && isValidBluetoothUuid(String(c.uuid || '')))
      .map((c: any) => {
        const valueHex =
          typeof c.valueHex === 'string' ? normalizeHexBytes(c.valueHex) || undefined : undefined;
        const valueUtf8 =
          typeof c.valueUtf8 === 'string'
            ? c.valueUtf8.slice(0, 500)
            : valueHex
            ? decodeHexToUtf8(valueHex)
            : undefined;
        return {
          uuid: String(c.uuid).trim(),
          properties: Array.isArray(c.properties)
            ? c.properties.map((p: unknown) => String(p).trim().toLowerCase()).filter(Boolean).slice(0, 12)
            : [],
          descriptors: Array.isArray(c.descriptors)
            ? c.descriptors.map((d: unknown) => String(d).trim()).filter(isValidBluetoothUuid).slice(0, 16)
            : undefined,
          valueHex,
          valueUtf8,
          lastReadAt: valueHex || valueUtf8 ? c.lastReadAt || nowIso : undefined
        };
      });

    out.push({
      uuid: svcUuid,
      serviceType: svc.serviceType === 'secondary' ? 'secondary' : 'primary',
      characteristics
    });
  }
  return out;
}

function mergePeripheralRecord(
  store: BluetoothStoreData,
  incoming: BluetoothDeviceRecord
): void {
  const idx = store.devices.findIndex(
    (d) => d.address.toUpperCase() === incoming.address.toUpperCase()
  );
  if (idx === -1) {
    store.devices.unshift(incoming);
    return;
  }
  const existing = store.devices[idx];
  store.devices[idx] = {
    ...existing,
    name: incoming.name || existing.name,
    rssi: incoming.rssi ?? existing.rssi,
    bondState: incoming.bondState || existing.bondState,
    transport: incoming.transport || existing.transport,
    connectable: incoming.connectable ?? existing.connectable,
    manufacturerDataHex: incoming.manufacturerDataHex || existing.manufacturerDataHex,
    advertisedServiceUuids:
      incoming.advertisedServiceUuids && incoming.advertisedServiceUuids.length > 0
        ? Array.from(new Set([...(existing.advertisedServiceUuids || []), ...incoming.advertisedServiceUuids]))
        : existing.advertisedServiceUuids,
    sourceDeviceId: incoming.sourceDeviceId || existing.sourceDeviceId,
    sourceDeviceName: incoming.sourceDeviceName || existing.sourceDeviceName,
    lastSeenAt: incoming.lastSeenAt,
    lastGattInspectedAt: incoming.lastGattInspectedAt || existing.lastGattInspectedAt,
    gattServices: incoming.gattServices || existing.gattServices
  };
}

export function recoverStaleBluetoothJobs(
  store: BluetoothStoreData,
  staleThresholdMs = STALE_BT_JOB_MS
): { recoveredCount: number; failedCount: number } {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let recoveredCount = 0;
  let failedCount = 0;

  for (const job of store.jobs) {
    if (job.status !== 'in_flight') continue;
    const updatedMs = Date.parse(job.updatedAt || job.startedAt || job.queuedAt || '');
    if (!Number.isFinite(updatedMs) || nowMs - updatedMs >= staleThresholdMs) {
      if (job.attempts < MAX_BT_JOB_ATTEMPTS) {
        job.status = 'queued';
        job.error = 'Recovered to queue after Android companion timeout/disconnect';
        job.updatedAt = nowIso;
        recoveredCount += 1;
      } else {
        job.status = 'failed';
        job.error = 'Exceeded maximum Android Bluetooth execution retries';
        job.completedAt = nowIso;
        job.updatedAt = nowIso;
        failedCount += 1;
      }
    }
  }

  return { recoveredCount, failedCount };
}

// ==========================================
// QUEUE & CONTROL PLANE (FROM LARUA TO ANDROID)
// ==========================================

export function queueBluetoothJob(
  input: {
    action: BluetoothJobAction;
    deviceId?: string;
    targetAddress?: string;
    serviceUuid?: string;
    characteristicUuid?: string;
    writeValueHex?: string;
    writeValueText?: string;
    scanDurationMs?: number;
    nameFilter?: string;
  },
  customBaseDir?: string
): {
  success: boolean;
  job?: BluetoothBridgeJob;
  error?: string;
  errorCode?: string;
} {
  const androidStore = loadAndroidStore(customBaseDir);
  const validDevices = androidStore.devices.filter((d) => d.status !== 'revoked');
  if (validDevices.length === 0) {
    return {
      success: false,
      errorCode: 'ANDROID_COMPANION_NOT_PAIRED',
      error:
        'No Android phone companion is paired with LARUA yet. Pair your phone once via /api/comms/android/pair or the Android Companion panel.'
    };
  }

  if (input.deviceId && !validDevices.some((d) => d.id === input.deviceId)) {
    return {
      success: false,
      errorCode: 'UNKNOWN_ANDROID_DEVICE',
      error: `Paired Android companion "${input.deviceId}" was not found or has been revoked.`
    };
  }

  const action = input.action;
  if (
    action !== 'adapter_status' &&
    action !== 'scan' &&
    action !== 'discover_services' &&
    action !== 'read_characteristic' &&
    action !== 'write_characteristic'
  ) {
    return {
      success: false,
      errorCode: 'INVALID_BT_ACTION',
      error: `Unsupported Bluetooth action "${String(action)}".`
    };
  }

  const targetAddress = input.targetAddress?.trim();
  const serviceUuid = input.serviceUuid?.trim();
  const characteristicUuid = input.characteristicUuid?.trim();

  if (
    (action === 'discover_services' ||
      action === 'read_characteristic' ||
      action === 'write_characteristic') &&
    (!targetAddress || !isValidBluetoothAddress(targetAddress))
  ) {
    return {
      success: false,
      errorCode: 'INVALID_BT_ADDRESS',
      error: `Valid targetAddress (e.g. AA:BB:CC:DD:EE:FF or device ID) is required for ${action}.`
    };
  }

  if (action === 'read_characteristic' || action === 'write_characteristic') {
    if (!serviceUuid || !isValidBluetoothUuid(serviceUuid)) {
      return {
        success: false,
        errorCode: 'INVALID_SERVICE_UUID',
        error: `Valid GATT serviceUuid is required for ${action}.`
      };
    }
    if (!characteristicUuid || !isValidBluetoothUuid(characteristicUuid)) {
      return {
        success: false,
        errorCode: 'INVALID_CHARACTERISTIC_UUID',
        error: `Valid GATT characteristicUuid is required for ${action}.`
      };
    }
  }

  let writeValueHex: string | undefined;
  if (action === 'write_characteristic') {
    if (typeof input.writeValueHex === 'string' && input.writeValueHex.trim()) {
      const normalized = normalizeHexBytes(input.writeValueHex);
      if (!normalized) {
        return {
          success: false,
          errorCode: 'INVALID_WRITE_HEX',
          error: 'writeValueHex must contain an even number of hexadecimal digits.'
        };
      }
      writeValueHex = normalized;
    } else if (typeof input.writeValueText === 'string' && input.writeValueText.length > 0) {
      writeValueHex = encodeUtf8ToHex(input.writeValueText);
    } else {
      return {
        success: false,
        errorCode: 'MISSING_WRITE_PAYLOAD',
        error: 'Either writeValueHex or writeValueText is required for write_characteristic.'
      };
    }
  }

  const store = loadBluetoothStore(customBaseDir);
  const now = new Date().toISOString();
  const jobId = `btjob_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const job: BluetoothBridgeJob = {
    id: jobId,
    deviceId: input.deviceId || undefined,
    action,
    targetAddress,
    serviceUuid,
    characteristicUuid,
    writeValueHex,
    scanDurationMs:
      typeof input.scanDurationMs === 'number'
        ? Math.max(1500, Math.min(20000, Math.round(input.scanDurationMs)))
        : action === 'scan'
        ? 6000
        : undefined,
    nameFilter: input.nameFilter?.trim().slice(0, 64) || undefined,
    status: 'queued',
    attempts: 0,
    queuedAt: now,
    updatedAt: now
  };

  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-bluetooth-bridge',
    capabilityUsed: `bluetooth_bridge.queueBluetoothJob.${action}`,
    riskLevel: action === 'write_characteristic' ? 'medium' : 'low',
    reversible: action !== 'write_characteristic',
    rawInput: {
      jobId,
      action,
      targetAddress,
      serviceUuid,
      characteristicUuid
    },
    summary: `Queued Android Bluetooth ${action} job (${jobId})${targetAddress ? ` for ${targetAddress}` : ''}`,
    outcome: 'proposed',
    provenance: 'LARUA Bluetooth Bridge'
  });
  job.receiptId = receipt.id;

  store.jobs.push(job);
  saveBluetoothStore(store, customBaseDir);

  emitRuntimeEvent(
    {
      type: 'task_lifecycle',
      subtype: 'bluetooth_job_queued',
      source: 'bluetooth_bridge',
      provenance: `Job ${jobId}`,
      executionStatus: 'pending',
      summary: `Queued Android Bluetooth ${action}${targetAddress ? ` on ${targetAddress}` : ''}`,
      payload: { jobId, action, targetAddress, serviceUuid, characteristicUuid }
    },
    customBaseDir
  );

  return { success: true, job };
}

// ==========================================
// AUTHENTICATED ANDROID COMPANION POLL & REPORT
// ==========================================

export function pullPendingBluetoothJobs(
  rawToken: string,
  limit = 5,
  customBaseDir?: string
): {
  success: boolean;
  jobs?: BluetoothBridgeJob[];
  recoveredCount?: number;
  error?: string;
} {
  const device = authenticateDeviceToken(rawToken, customBaseDir);
  if (!device) {
    return { success: false, error: 'Unauthorized companion token' };
  }

  // Keep companion heartbeat fresh and ensure BT capabilities are registered when pulling BT jobs
  const androidStore = loadAndroidStore(customBaseDir);
  const now = new Date().toISOString();
  const storeDev = androidStore.devices.find((d) => d.id === device.id);
  if (storeDev) {
    storeDev.status = 'active';
    storeDev.lastSeenAt = now;
    storeDev.updatedAt = now;
    storeDev.capabilities = Array.from(
      new Set([...storeDev.capabilities, 'bluetooth_scan', 'bluetooth_gatt'])
    );
    saveAndroidStore(androidStore, customBaseDir);
  }

  const btStore = loadBluetoothStore(customBaseDir);
  const recovery = recoverStaleBluetoothJobs(btStore);

  const pending = btStore.jobs
    .filter((j) => j.status === 'queued' && (!j.deviceId || j.deviceId === device.id))
    .slice(0, Math.max(1, Math.min(limit, 20)));

  for (const job of pending) {
    job.status = 'in_flight';
    job.attempts += 1;
    job.startedAt = job.startedAt || now;
    job.updatedAt = now;
  }

  saveBluetoothStore(btStore, customBaseDir);

  return {
    success: true,
    jobs: pending,
    recoveredCount: recovery.recoveredCount
  };
}

export function submitBluetoothJobResult(
  rawToken: string,
  input: {
    jobId: string;
    status: 'completed' | 'failed';
    adapterState?: BluetoothAdapterState;
    discoveredDevices?: any[];
    gattServices?: any[];
    readValueHex?: string;
    readValueUtf8?: string;
    resultSummary?: string;
    error?: string;
  },
  customBaseDir?: string
): {
  success: boolean;
  job?: BluetoothBridgeJob;
  devicesUpserted?: number;
  error?: string;
} {
  const device = authenticateDeviceToken(rawToken, customBaseDir);
  if (!device) {
    return { success: false, error: 'Unauthorized companion token' };
  }

  const btStore = loadBluetoothStore(customBaseDir);
  const job = btStore.jobs.find((j) => j.id === input.jobId);
  if (!job) {
    return { success: false, error: `Bluetooth job not found: ${input.jobId}` };
  }

  const now = new Date().toISOString();
  job.status = input.status === 'failed' ? 'failed' : 'completed';
  job.completedAt = now;
  job.updatedAt = now;
  job.error = input.error ? String(input.error).slice(0, 500) : undefined;

  if (input.adapterState && typeof input.adapterState === 'object') {
    job.adapterState = {
      enabled: Boolean(input.adapterState.enabled),
      adapterName:
        typeof input.adapterState.adapterName === 'string'
          ? input.adapterState.adapterName.slice(0, 80)
          : undefined,
      adapterAddress:
        typeof input.adapterState.adapterAddress === 'string'
          ? input.adapterState.adapterAddress.slice(0, 64)
          : undefined,
      bleSupported:
        typeof input.adapterState.bleSupported === 'boolean'
          ? input.adapterState.bleSupported
          : undefined,
      scanSupported:
        typeof input.adapterState.scanSupported === 'boolean'
          ? input.adapterState.scanSupported
          : undefined,
      bondedDevicesCount:
        typeof input.adapterState.bondedDevicesCount === 'number'
          ? input.adapterState.bondedDevicesCount
          : undefined,
      permissionsGranted: Array.isArray(input.adapterState.permissionsGranted)
        ? input.adapterState.permissionsGranted.map(String).slice(0, 12)
        : undefined
    };
  }

  let devicesUpserted = 0;
  if (Array.isArray(input.discoveredDevices)) {
    const cleanDevs = sanitizeBluetoothDevices(input.discoveredDevices, device.id, device.name, now);
    job.discoveredDevices = cleanDevs;
    for (const dev of cleanDevs) {
      mergePeripheralRecord(btStore, dev);
      devicesUpserted += 1;
    }
    if (cleanDevs.length > 0 || job.action === 'scan') {
      btStore.lastScanAt = now;
    }
  }

  if (Array.isArray(input.gattServices) && job.targetAddress) {
    const cleanServices = sanitizeGattServices(input.gattServices, now);
    job.gattServices = cleanServices;
    mergePeripheralRecord(btStore, {
      address: job.targetAddress,
      transport: 'ble',
      sourceDeviceId: device.id,
      sourceDeviceName: device.name,
      lastSeenAt: now,
      lastGattInspectedAt: now,
      gattServices: cleanServices
    });
    devicesUpserted += 1;
  }

  const normalizedHex =
    typeof input.readValueHex === 'string' ? normalizeHexBytes(input.readValueHex) || undefined : undefined;
  if (normalizedHex !== undefined || typeof input.readValueUtf8 === 'string') {
    job.readValueHex = normalizedHex;
    job.readValueUtf8 =
      typeof input.readValueUtf8 === 'string'
        ? input.readValueUtf8.slice(0, 500)
        : decodeHexToUtf8(normalizedHex);

    // Reflect read value directly into cached GATT characteristic record on the peripheral
    if (job.targetAddress && job.serviceUuid && job.characteristicUuid) {
      const peripheral = btStore.devices.find(
        (d) => d.address.toUpperCase() === job.targetAddress!.toUpperCase()
      );
      if (peripheral?.gattServices) {
        const svc = peripheral.gattServices.find(
          (s) => s.uuid.toLowerCase() === job.serviceUuid!.toLowerCase()
        );
        const char = svc?.characteristics.find(
          (c) => c.uuid.toLowerCase() === job.characteristicUuid!.toLowerCase()
        );
        if (char) {
          char.valueHex = job.readValueHex;
          char.valueUtf8 = job.readValueUtf8;
          char.lastReadAt = now;
        }
      }
    }
  }

  job.resultSummary =
    input.resultSummary?.trim().slice(0, 400) ||
    (job.status === 'failed'
      ? `Bluetooth ${job.action} failed: ${job.error || 'unknown error'}`
      : job.action === 'scan'
      ? `Discovered ${job.discoveredDevices?.length || 0} peripheral(s) via ${device.name}`
      : job.action === 'discover_services'
      ? `Discovered ${job.gattServices?.length || 0} GATT service(s) on ${job.targetAddress}`
      : job.action === 'read_characteristic'
      ? `Read ${job.characteristicUuid} (${job.readValueUtf8 || job.readValueHex || 'empty'})`
      : `Completed Bluetooth ${job.action} via ${device.name}`);

  btStore.lastResultAt = now;
  saveBluetoothStore(btStore, customBaseDir);

  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-android-companion',
    capabilityUsed: `android_bluetooth.${job.action}`,
    riskLevel: job.action === 'write_characteristic' ? 'medium' : 'low',
    reversible: job.action !== 'write_characteristic',
    rawInput: {
      jobId: job.id,
      action: job.action,
      targetAddress: job.targetAddress,
      serviceUuid: job.serviceUuid,
      characteristicUuid: job.characteristicUuid,
      devicesCount: job.discoveredDevices?.length || 0,
      servicesCount: job.gattServices?.length || 0
    },
    summary: job.resultSummary,
    outcome: job.status === 'failed' ? 'failed' : 'executed',
    provenance: `Android Device ${device.name} (${device.id})`
  });
  job.receiptId = receipt.id;

  emitRuntimeEvent(
    {
      type: job.status === 'failed' ? 'execution_failure' : 'task_lifecycle',
      subtype: job.status === 'failed' ? 'bluetooth_operation_failed' : 'bluetooth_result_received',
      source: 'bluetooth_bridge',
      provenance: `Android ${device.name}`,
      executionStatus: job.status === 'failed' ? 'failed' : 'completed',
      summary: job.resultSummary,
      payload: {
        jobId: job.id,
        action: job.action,
        targetAddress: job.targetAddress,
        devicesCount: job.discoveredDevices?.length || 0,
        servicesCount: job.gattServices?.length || 0
      }
    },
    customBaseDir
  );

  return { success: true, job, devicesUpserted };
}

/**
 * Allows an authenticated Android phone companion (Kotlin daemon or Android Chrome Web Bluetooth)
 * to push direct hardware scan or GATT inspection results into LARUA's bridge.
 */
export function ingestBluetoothSnapshot(
  rawToken: string,
  input: {
    devices?: any[];
    peripheral?: {
      address: string;
      name?: string;
      transport?: BluetoothTransport;
      rssi?: number;
      gattServices?: any[];
    };
    adapterState?: BluetoothAdapterState;
    summary?: string;
  },
  customBaseDir?: string
): {
  success: boolean;
  devicesUpserted: number;
  gattServicesRecorded: number;
  receiptId?: string;
  error?: string;
} {
  const device = authenticateDeviceToken(rawToken, customBaseDir);
  if (!device) {
    return { success: false, devicesUpserted: 0, gattServicesRecorded: 0, error: 'Unauthorized companion token' };
  }

  const androidStore = loadAndroidStore(customBaseDir);
  const now = new Date().toISOString();
  const storeDev = androidStore.devices.find((d) => d.id === device.id);
  if (storeDev) {
    storeDev.status = 'active';
    storeDev.lastSeenAt = now;
    storeDev.updatedAt = now;
    storeDev.capabilities = Array.from(
      new Set([...storeDev.capabilities, 'bluetooth_scan', 'bluetooth_gatt'])
    );
    saveAndroidStore(androidStore, customBaseDir);
  }

  const btStore = loadBluetoothStore(customBaseDir);
  let devicesUpserted = 0;
  let gattServicesRecorded = 0;

  if (Array.isArray(input.devices)) {
    const cleanDevs = sanitizeBluetoothDevices(input.devices, device.id, device.name, now);
    for (const d of cleanDevs) {
      mergePeripheralRecord(btStore, d);
      devicesUpserted += 1;
      if (d.gattServices) gattServicesRecorded += d.gattServices.length;
    }
    if (cleanDevs.length > 0) btStore.lastScanAt = now;
  }

  if (input.peripheral && isValidBluetoothAddress(input.peripheral.address)) {
    const cleanServices = Array.isArray(input.peripheral.gattServices)
      ? sanitizeGattServices(input.peripheral.gattServices, now)
      : undefined;
    mergePeripheralRecord(btStore, {
      address: input.peripheral.address.trim(),
      name: input.peripheral.name?.trim(),
      rssi: input.peripheral.rssi,
      transport: input.peripheral.transport || 'ble',
      sourceDeviceId: device.id,
      sourceDeviceName: device.name,
      lastSeenAt: now,
      lastGattInspectedAt: cleanServices ? now : undefined,
      gattServices: cleanServices
    });
    devicesUpserted += 1;
    if (cleanServices) gattServicesRecorded += cleanServices.length;
  }

  btStore.lastResultAt = now;
  saveBluetoothStore(btStore, customBaseDir);

  const summary =
    input.summary?.trim() ||
    `Synced ${devicesUpserted} Bluetooth device(s) & ${gattServicesRecorded} GATT service(s) from ${device.name}`;

  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-android-companion',
    capabilityUsed: 'android_bluetooth.ingestBluetoothSnapshot',
    riskLevel: 'low',
    reversible: true,
    rawInput: {
      sourceDeviceId: device.id,
      devicesUpserted,
      gattServicesRecorded
    },
    summary,
    outcome: 'executed',
    provenance: `Android Device ${device.name} (${device.id})`
  });

  emitRuntimeEvent(
    {
      type: 'observation',
      subtype: 'bluetooth_snapshot_ingested',
      source: 'bluetooth_bridge',
      provenance: `Android ${device.name}`,
      executionStatus: 'completed',
      summary,
      payload: { devicesUpserted, gattServicesRecorded }
    },
    customBaseDir
  );

  return {
    success: true,
    devicesUpserted,
    gattServicesRecorded,
    receiptId: receipt.id
  };
}

export async function waitForBluetoothJobCompletion(
  jobId: string,
  timeoutMs = 5000,
  customBaseDir?: string
): Promise<BluetoothBridgeJob | null> {
  const capped = Math.max(0, Math.min(timeoutMs, 15000));
  const deadline = Date.now() + capped;

  while (true) {
    const store = loadBluetoothStore(customBaseDir);
    const job = store.jobs.find((j) => j.id === jobId) || null;
    if (!job || job.status === 'completed' || job.status === 'failed' || Date.now() >= deadline) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

export function getBluetoothPeripheralProfile(
  address: string,
  customBaseDir?: string
): BluetoothDeviceRecord | null {
  const btStore = loadBluetoothStore(customBaseDir);
  return (
    btStore.devices.find((d) => d.address.toUpperCase() === (address || '').trim().toUpperCase()) ||
    null
  );
}

export function getBluetoothBridgeStatus(customBaseDir?: string): BluetoothBridgeStatus {
  const btStore = loadBluetoothStore(customBaseDir);
  const recovery = recoverStaleBluetoothJobs(btStore);
  if (recovery.recoveredCount > 0 || recovery.failedCount > 0) {
    saveBluetoothStore(btStore, customBaseDir);
  }

  const androidStore = loadAndroidStore(customBaseDir);
  const now = Date.now();
  const nonRevoked = androidStore.devices.filter((d) => d.status !== 'revoked');
  const companionAdapters = nonRevoked.map((d) => {
    const isActive = now - Date.parse(d.lastSeenAt) < DEVICE_ACTIVE_WINDOW_MS;
    return {
      deviceId: d.id,
      name: d.name,
      status: isActive ? 'active' : 'offline',
      capabilities: d.capabilities,
      lastSeenAt: d.lastSeenAt
    };
  });

  const activeAdapters = companionAdapters.filter((a) => a.status === 'active');
  const queuedJobsCount = btStore.jobs.filter((j) => j.status === 'queued').length;
  const inFlightJobsCount = btStore.jobs.filter((j) => j.status === 'in_flight').length;
  const gattProfilesCount = btStore.devices.filter(
    (d) => Array.isArray(d.gattServices) && d.gattServices.length > 0
  ).length;

  return {
    bridgeReady: nonRevoked.length > 0,
    pairedBluetoothDevicesCount: nonRevoked.length,
    activeBluetoothDevicesCount: activeAdapters.length,
    queuedJobsCount,
    inFlightJobsCount,
    discoveredPeripheralsCount: btStore.devices.length,
    gattProfilesCount,
    lastScanAt: btStore.lastScanAt,
    lastResultAt: btStore.lastResultAt,
    devices: btStore.devices,
    recentJobs: [...btStore.jobs].reverse().slice(0, 30),
    companionAdapters
  };
}
