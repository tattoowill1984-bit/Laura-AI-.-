/**
 * LUNA AI — Android Companion Phone Bridge Client
 * Lightweight runner designed for Android Termux, background Node runtime, or companion daemon.
 * Connects directly to LUNA AI via authenticated device token or interactive PIN pairing.
 */

import http from 'node:http';
import https from 'node:https';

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
        appVersion: '1.0.0',
        capabilities: ['sms_read', 'sms_send', 'sms_sync', 'mms']
      })
    });
    if (res.success && res.deviceToken) {
      this.deviceToken = res.deviceToken;
      return { success: true, deviceToken: res.deviceToken };
    }
    return { success: false, error: res.error || 'Pairing failed' };
  }

  async sendHeartbeat(telemetry: { batteryPercent?: number; isCharging?: boolean; networkType?: string } = {}) {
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

  async updateMessageStatus(outboxId: string, status: 'sent' | 'delivered' | 'failed', carrierMessageId?: string, error?: string) {
    return this.request('/api/comms/android/sms/status-update', {
      method: 'POST',
      body: JSON.stringify({ outboxId, status, carrierMessageId, error })
    });
  }

  async syncInboundMessages(messages: Array<{ from: string; to?: string; body: string; timestamp?: string; messageId?: string }>) {
    return this.request<{ success: boolean; syncedCount: number; duplicateCount: number }>(
      '/api/comms/android/sms/sync-inbound',
      {
        method: 'POST',
        body: JSON.stringify({ messages })
      }
    );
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
        if (sendSmsHandler) {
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
        } else {
          // Default: mark delivered
          await this.updateMessageStatus(msg.id, 'delivered', `sim_${Date.now()}`);
        }
        processed++;
      }
      return processed;
    } catch {
      return 0;
    }
  }

  start(sendSmsHandler?: (to: string, body: string) => Promise<{ success: boolean; carrierId?: string; error?: string }>) {
    if (this.isRunning) return;
    this.isRunning = true;

    const tick = async () => {
      if (!this.isRunning) return;
      try {
        await this.sendHeartbeat();
        await this.dispatchPendingOutbox(sendSmsHandler);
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
