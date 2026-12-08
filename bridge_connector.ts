/**
 * Larua AI — External Control Bridge Client Connector (SDK)
 * Enables authorized external AI assistants, agent frameworks, or terminal scripts
 * to communicate programmatically with the running Larua instance.
 */

export interface BridgeClientConfig {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}

export class LaruaBridgeClient {
  private baseUrl: string;
  private token: string;
  private timeoutMs: number;

  constructor(config: BridgeClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.token = config.token;
    this.timeoutMs = config.timeoutMs || 30000;
  }

  private async request<T = any>(endpoint: string, options: RequestInit = {}): Promise<T> {
    const url = `${this.baseUrl}/api/bridge/v1${endpoint.startsWith('/') ? endpoint : '/' + endpoint}`;
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${this.token}`);
    headers.set('Content-Type', 'application/json');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url, {
        ...options,
        headers,
        signal: controller.signal
      });
      const data = await response.json();
      if (!response.ok && !data.error) {
        throw new Error(`HTTP Error ${response.status}: ${response.statusText}`);
      }
      return data as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async getHealth() {
    return this.request('/health', { method: 'GET' });
  }

  async getOpenApiSpec() {
    return this.request('/openapi.json', { method: 'GET' });
  }

  async getToolsSchema() {
    return this.request('/tools.json', { method: 'GET' });
  }

  async inspectFile(filePath: string) {
    return this.request('/inspect/file', {
      method: 'POST',
      body: JSON.stringify({ path: filePath })
    });
  }

  async listDirectory(dirPath: string = '.') {
    return this.request('/inspect/list', {
      method: 'POST',
      body: JSON.stringify({ path: dirPath })
    });
  }

  async getDiagnostics() {
    return this.request('/inspect/diagnostics', { method: 'GET' });
  }

  async getAuditTrail(limit: number = 50) {
    return this.request(`/inspect/audit?limit=${limit}`, { method: 'GET' });
  }

  async runCommand(command: 'test' | 'lint' | 'build' | 'git-status' | 'diagnostics', timeoutMs?: number) {
    return this.request('/operate/command', {
      method: 'POST',
      body: JSON.stringify({ command, timeoutMs })
    });
  }

  async writeFile(filePath: string, content: string, explicitApproval: boolean = false) {
    return this.request('/administer/write-file', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, content, explicitApproval })
    });
  }

  async restoreFile(backupId: string) {
    return this.request('/administer/restore', {
      method: 'POST',
      body: JSON.stringify({ backupId })
    });
  }

  async deleteFile(filePath: string, explicitApproval: boolean = false) {
    return this.request('/operate/delete-file', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, explicitApproval })
    });
  }

  async moveFile(source: string, destination: string) {
    return this.request('/operate/move-file', {
      method: 'POST',
      body: JSON.stringify({ source, destination })
    });
  }

  async recordMemory(item: {
    type: string;
    key: string;
    content: string;
    confidence?: number;
    tags?: string[];
    pinned?: boolean;
  }) {
    return this.executeTool('record_memory', item);
  }

  async searchMemory(query?: string, limit?: number, typeFilter?: string) {
    return this.executeTool('search_memory', { query, limit, typeFilter });
  }

  async verifyMemory(key: string, reason: string) {
    return this.executeTool('verify_memory', { key, reason });
  }

  async deleteMemory(key: string, hardDelete: boolean = false) {
    return this.executeTool('delete_memory', { key, hardDelete });
  }

  async getBluetoothStatus() {
    return this.request('/bluetooth/status', { method: 'GET' });
  }

  async getBluetoothPeripheral(address: string) {
    return this.request(`/bluetooth/devices/${encodeURIComponent(address)}`, { method: 'GET' });
  }

  async executeBluetooth(payload: {
    action:
      | 'status'
      | 'list_devices'
      | 'gatt_profile'
      | 'adapter_status'
      | 'scan'
      | 'discover_services'
      | 'read_characteristic'
      | 'write_characteristic';
    deviceId?: string;
    targetAddress?: string;
    serviceUuid?: string;
    characteristicUuid?: string;
    writeValueHex?: string;
    writeValueText?: string;
    scanDurationMs?: number;
    nameFilter?: string;
    waitMs?: number;
  }) {
    return this.request('/bluetooth/execute', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  async executeTool(action: string, params: Record<string, any> = {}) {
    return this.request('/execute', {
      method: 'POST',
      body: JSON.stringify({ action, params })
    });
  }
}
