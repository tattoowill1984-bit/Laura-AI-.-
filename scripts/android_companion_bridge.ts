/**
 * LARUA AI — Android Companion Phone Bridge Client (Google Messages / Termux SMS)
 * Lightweight runner designed for Android Termux, background Node runtime, or companion daemon.
 * Connects directly to LARUA AI via authenticated device token or interactive PIN pairing.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

export interface BluetoothJobPayload {
  id: string;
  action: 'adapter_status' | 'scan' | 'discover_services' | 'read_characteristic' | 'write_characteristic';
  targetAddress?: string;
  serviceUuid?: string;
  characteristicUuid?: string;
  writeValueHex?: string;
  scanDurationMs?: number;
  nameFilter?: string;
}

export interface BluetoothExecutionResult {
  status: 'completed' | 'failed';
  adapterState?: {
    enabled: boolean;
    adapterName?: string;
    adapterAddress?: string;
    bleSupported?: boolean;
    scanSupported?: boolean;
    bondedDevicesCount?: number;
    permissionsGranted?: string[];
  };
  discoveredDevices?: any[];
  gattServices?: any[];
  readValueHex?: string;
  readValueUtf8?: string;
  resultSummary?: string;
  error?: string;
}

export type BluetoothExecutionHandler = (job: BluetoothJobPayload) => Promise<BluetoothExecutionResult>;

export interface CompanionConfig {
  baseUrl: string;
  deviceToken?: string;
  deviceName?: string;
  phoneNumber?: string;
  pairingPin?: string;
  pollIntervalMs?: number;
}

export class AndroidCompanionClient {
  private baseUrl: string;
  private deviceToken: string;
  private deviceName: string;
  private phoneNumber?: string;
  private pollIntervalMs: number;
  private isRunning: boolean = false;
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(config: CompanionConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.deviceToken = config.deviceToken || '';
    this.deviceName = config.deviceName || 'Android Phone';
    this.phoneNumber = config.phoneNumber;
    this.pollIntervalMs = Math.max(3000, config.pollIntervalMs || 10000);
  }

  private async request<T = any>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}${endpoint.startsWith('/') ? endpoint : '/' + endpoint}`;
    const headers = new Headers(options.headers || {});
    if (this.deviceToken) {
      headers.set('Authorization', `Bearer ${this.deviceToken}`);
      headers.set('x-companion-token', this.deviceToken);
    }
    headers.set('Content-Type', 'application/json');

    const res = await fetch(url, { ...options, headers });
    const data = await res.json();
    if (!res.ok && !data.error) {
      throw new Error(`HTTP Error ${res.status}: ${res.statusText}`);
    }
    return data as T;
  }

  async pairWithPin(pin: string): Promise<{ success: boolean; deviceToken?: string; error?: string }> {
    const res = await this.request('/api/comms/android/pair/complete', {
      method: 'POST',
      body: JSON.stringify({
        pin,
        deviceName: this.deviceName,
        phoneNumber: this.phoneNumber,
        appVersion: '1.1.0',
        capabilities: ['sms_read', 'sms_send', 'sms_sync', 'mms', 'bluetooth_scan', 'bluetooth_gatt']
      })
    });
    if (res.success && res.deviceToken) {
      this.deviceToken = res.deviceToken;
      return { success: true, deviceToken: res.deviceToken };
    }
    return { success: false, error: res.error || 'Pairing failed' };
  }

  async sendHeartbeat(
    telemetry: {
      batteryPercent?: number;
      isCharging?: boolean;
      networkType?: string;
      capabilities?: string[];
    } = {}
  ) {
    return this.request('/api/comms/android/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        ...telemetry,
        phoneNumber: this.phoneNumber
      })
    });
  }

  async pullOutbox(limit = 10) {
    return this.request<{ success: boolean; messages: Array<{ id: string; to: string; body: string }> }>(
      `/api/comms/android/sms/outbox?limit=${limit}`,
      { method: 'GET' }
    );
  }

  async updateMessageStatus(
    outboxId: string,
    status: 'sent' | 'delivered' | 'failed',
    carrierMessageId?: string,
    error?: string
  ) {
    return this.request('/api/comms/android/sms/status-update', {
      method: 'POST',
      body: JSON.stringify({ outboxId, status, carrierMessageId, error })
    });
  }

  async syncInboundMessages(
    messages: Array<{ from: string; to?: string; body: string; timestamp?: string; messageId?: string }>
  ) {
    return this.request<{ success: boolean; syncedCount: number; duplicateCount: number }>(
      '/api/comms/android/sms/sync-inbound',
      {
        method: 'POST',
        body: JSON.stringify({ messages })
      }
    );
  }

  async pullBluetoothJobs(limit = 5) {
    return this.request<{ success: boolean; jobs: BluetoothJobPayload[] }>(
      `/api/comms/android/bluetooth/jobs?limit=${limit}`,
      { method: 'GET' }
    );
  }

  async submitBluetoothResult(jobId: string, result: BluetoothExecutionResult) {
    return this.request('/api/comms/android/bluetooth/result', {
      method: 'POST',
      body: JSON.stringify({
        jobId,
        ...result
      })
    });
  }

  async pushBluetoothSnapshot(snapshot: {
    devices?: any[];
    peripheral?: {
      address: string;
      name?: string;
      transport?: 'ble' | 'classic' | 'dual' | 'web_bluetooth';
      rssi?: number;
      gattServices?: any[];
    };
    adapterState?: BluetoothExecutionResult['adapterState'];
    summary?: string;
  }) {
    return this.request('/api/comms/android/bluetooth/snapshot', {
      method: 'POST',
      body: JSON.stringify(snapshot)
    });
  }

  async dispatchPendingOutbox(
    sendSmsHandler?: (to: string, body: string) => Promise<{ success: boolean; carrierId?: string; error?: string }>
  ) {
    try {
      const outbox = await this.pullOutbox(5);
      if (!outbox.success || !Array.isArray(outbox.messages) || outbox.messages.length === 0) {
        return 0;
      }

      let processed = 0;
      for (const msg of outbox.messages) {
        if (!sendSmsHandler) {
          await this.updateMessageStatus(
            msg.id,
            'failed',
            undefined,
            'No local Android SMS dispatch handler configured on companion client.'
          );
          processed++;
          continue;
        }
        try {
          const outcome = await sendSmsHandler(msg.to, msg.body);
          if (outcome.success) {
            await this.updateMessageStatus(msg.id, 'delivered', outcome.carrierId);
          } else {
            await this.updateMessageStatus(msg.id, 'failed', undefined, outcome.error);
          }
        } catch (err: any) {
          await this.updateMessageStatus(msg.id, 'failed', undefined, err?.message);
        }
        processed++;
      }
      return processed;
    } catch {
      return 0;
    }
  }

  async dispatchPendingBluetoothJobs(bluetoothHandler?: BluetoothExecutionHandler) {
    try {
      const pulled = await this.pullBluetoothJobs(5);
      if (!pulled.success || !Array.isArray(pulled.jobs) || pulled.jobs.length === 0) {
        return 0;
      }

      let processed = 0;
      for (const job of pulled.jobs) {
        if (!bluetoothHandler) {
          await this.submitBluetoothResult(job.id, {
            status: 'failed',
            error: 'No local Android Bluetooth execution handler configured on companion client.'
          });
          processed++;
          continue;
        }
        try {
          const outcome = await bluetoothHandler(job);
          await this.submitBluetoothResult(job.id, outcome);
        } catch (err: any) {
          await this.submitBluetoothResult(job.id, {
            status: 'failed',
            error: err?.message || 'Bluetooth job execution error'
          });
        }
        processed++;
      }
      return processed;
    } catch {
      return 0;
    }
  }

  start(
    sendSmsHandler?: (to: string, body: string) => Promise<{ success: boolean; carrierId?: string; error?: string }>,
    onTick?: () => Promise<void>,
    bluetoothHandler?: BluetoothExecutionHandler
  ) {
    if (this.isRunning) return;
    this.isRunning = true;

    const tick = async () => {
      if (!this.isRunning) return;
      try {
        await this.sendHeartbeat();
        await this.dispatchPendingOutbox(sendSmsHandler);
        await this.dispatchPendingBluetoothJobs(bluetoothHandler);
        if (onTick) await onTick();
      } catch {
        // keep polling
      }
      if (this.isRunning) {
        this.pollTimer = setTimeout(tick, this.pollIntervalMs);
      }
    };

    tick();
  }

  stop() {
    this.isRunning = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }
}

async function sendViaTermuxApi(
  to: string,
  body: string
): Promise<{ success: boolean; carrierId?: string; error?: string }> {
  try {
    await execFileAsync('termux-sms-send', ['-n', to, body], { timeout: 20000 });
    return { success: true, carrierId: `termux_${Date.now()}` };
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return {
        success: false,
        error: 'Termux:API binary "termux-sms-send" not found. Install Termux:API on your Android device.'
      };
    }
    return { success: false, error: err?.message || 'termux-sms-send failed' };
  }
}

async function pollTermuxInbound(client: AndroidCompanionClient): Promise<void> {
  try {
    const { stdout } = await execFileAsync('termux-sms-list', ['-l', '20', '-t', 'inbox'], { timeout: 15000 });
    const parsed = JSON.parse(stdout || '[]');
    if (!Array.isArray(parsed) || parsed.length === 0) return;
    const mapped = parsed
      .filter((m: any) => m && typeof m.number === 'string' && typeof m.body === 'string')
      .map((m: any) => ({
        from: String(m.number),
        body: String(m.body),
        timestamp: m.received ? new Date(m.received).toISOString() : undefined,
        messageId: m._id !== undefined ? `termux_${m._id}` : undefined
      }));
    if (mapped.length > 0) {
      await client.syncInboundMessages(mapped);
    }
  } catch {
    // Ignore if termux-sms-list is unavailable
  }
}

async function executeBluetoothLocally(job: BluetoothJobPayload): Promise<BluetoothExecutionResult> {
  const customBin = (process.env.LARUA_BT_EXEC_BIN || '').trim();
  if (customBin) {
    try {
      const { stdout } = await execFileAsync(customBin, [JSON.stringify(job)], { timeout: 25000 });
      const parsed = JSON.parse(stdout || '{}');
      return {
        status: parsed.status === 'failed' ? 'failed' : 'completed',
        adapterState: parsed.adapterState,
        discoveredDevices: Array.isArray(parsed.discoveredDevices) ? parsed.discoveredDevices : undefined,
        gattServices: Array.isArray(parsed.gattServices) ? parsed.gattServices : undefined,
        readValueHex: parsed.readValueHex,
        readValueUtf8: parsed.readValueUtf8,
        resultSummary: parsed.resultSummary,
        error: parsed.error
      };
    } catch (err: any) {
      return {
        status: 'failed',
        error: `LARUA_BT_EXEC_BIN (${customBin}) execution failed: ${err?.message || 'unknown error'}`
      };
    }
  }

  // Honest probe for Linux BlueZ bluetoothctl when running on a Linux/chroot host with BT hardware
  try {
    if (job.action === 'adapter_status') {
      const { stdout } = await execFileAsync('bluetoothctl', ['show'], { timeout: 6000 });
      const powered = /Powered:\s+yes/i.test(stdout);
      const nameMatch = stdout.match(/Name:\s+(.+)/i);
      const addrMatch = stdout.match(/Controller\s+([0-9A-Fa-f:]{17})/i);
      return {
        status: 'completed',
        adapterState: {
          enabled: powered,
          adapterName: nameMatch?.[1]?.trim(),
          adapterAddress: addrMatch?.[1]?.trim(),
          bleSupported: true,
          scanSupported: powered
        },
        resultSummary: `Local bluetoothctl controller ${addrMatch?.[1] || 'unknown'} (powered=${powered})`
      };
    }
    if (job.action === 'scan') {
      const timeoutSec = Math.max(2, Math.min(12, Math.round((job.scanDurationMs || 5000) / 1000)));
      await execFileAsync('bluetoothctl', ['--timeout', String(timeoutSec), 'scan', 'on'], {
        timeout: (timeoutSec + 4) * 1000
      });
      const { stdout } = await execFileAsync('bluetoothctl', ['devices'], { timeout: 5000 });
      const devices = stdout
        .split('\n')
        .map((line) => line.match(/^Device\s+([0-9A-Fa-f:]{17})\s*(.*)$/))
        .filter((m): m is RegExpMatchArray => Boolean(m))
        .map((m) => ({
          address: m[1],
          name: m[2]?.trim() || undefined,
          transport: 'ble' as const
        }))
        .filter((d) => !job.nameFilter || (d.name || '').toLowerCase().includes(job.nameFilter.toLowerCase()));
      return {
        status: 'completed',
        discoveredDevices: devices,
        resultSummary: `Discovered ${devices.length} Bluetooth device(s) via bluetoothctl`
      };
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      return { status: 'failed', error: err?.message || 'bluetoothctl failed' };
    }
  }

  return {
    status: 'failed',
    error:
      'Native Android Bluetooth hardware access requires the LARUA Android Companion Kotlin app (android_companion/) or Android Chrome Web Bluetooth bridge on your phone.'
  };
}

async function runCli(): Promise<void> {
  const baseUrl = (process.env.LARUA_BASE_URL || process.env.LUNA_BASE_URL || 'http://127.0.0.1:3000').trim();
  const pairingPin = (process.env.LARUA_PAIRING_PIN || process.env.LUNA_PAIRING_PIN || '').trim();
  const deviceToken = (process.env.LARUA_DEVICE_TOKEN || process.env.LUNA_DEVICE_TOKEN || '').trim();
  const deviceName = (process.env.LARUA_DEVICE_NAME || process.env.LUNA_DEVICE_NAME || 'Android Google Messages Companion').trim();
  const phoneNumber = (process.env.LARUA_PHONE_NUMBER || process.env.LUNA_PHONE_NUMBER || '').trim() || undefined;

  const client = new AndroidCompanionClient({
    baseUrl,
    deviceToken,
    deviceName,
    phoneNumber
  });

  if (!deviceToken) {
    if (!pairingPin) {
      console.error(
        'Set LARUA_PAIRING_PIN=<6-digit PIN> (first run) or LARUA_DEVICE_TOKEN=<token> along with LARUA_BASE_URL.'
      );
      process.exit(1);
    }
    const paired = await client.pairWithPin(pairingPin);
    if (!paired.success || !paired.deviceToken) {
      console.error('Android pairing failed:', paired.error);
      process.exit(1);
    }
    console.log('Paired Android Companion successfully. Save LARUA_DEVICE_TOKEN for future runs:');
    console.log(paired.deviceToken);
  }

  console.log(`Starting LARUA Android Companion bridge (SMS + Bluetooth) against ${baseUrl}...`);
  client.start(sendViaTermuxApi, () => pollTermuxInbound(client), executeBluetoothLocally);
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectExecution) {
  runCli().catch((err) => {
    console.error('Android companion fatal error:', err);
    process.exit(1);
  });
}
