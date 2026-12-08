import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import type { Server } from 'node:http';

process.env.NODE_ENV = 'test';

import {
  completePairing,
  generatePairingSession,
  pullPendingOutboxMessages,
  ackOutboxMessage,
  recordCompanionHeartbeat,
  revokeDevice
} from '../android_companion_bridge.js';
import { sendSmsMessage } from '../communications_engine.js';
import {
  decodeHexToUtf8,
  encodeUtf8ToHex,
  getBluetoothBridgeStatus,
  getBluetoothPeripheralProfile,
  ingestBluetoothSnapshot,
  isValidBluetoothAddress,
  isValidBluetoothUuid,
  loadBluetoothStore,
  normalizeHexBytes,
  pullPendingBluetoothJobs,
  queueBluetoothJob,
  recoverStaleBluetoothJobs,
  saveBluetoothStore,
  submitBluetoothJobResult
} from '../bluetooth_bridge.js';
import {
  BLUETOOTH_TOOL_DECLARATIONS,
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  createLaruaBridgeRouter,
  dispatchCompanionChatTool,
  loadOrCreateBridgeTokens
} from '../larua_control_bridge.js';
import { LaruaBridgeClient } from '../bridge_connector.js';
import { evaluateToolExecutionPolicy, classifyToolTier } from '../permission_policy_evaluator.js';
import { AndroidCompanionClient } from '../scripts/android_companion_bridge.js';

describe('LARUA Dedicated Bluetooth Module & Authenticated Companion Extension', () => {
  let tmpBaseDir = '';
  let httpServer: Server;
  let baseUrl = '';
  let inspectToken = '';
  let operateToken = '';

  const stateFilesToSnapshot = [
    path.resolve(process.cwd(), '.sovereign_state', 'bluetooth_bridge.json'),
    path.resolve(process.cwd(), '.sovereign_state', 'android_companion.json'),
    path.resolve(process.cwd(), '.sovereign_state', 'action_receipts.json'),
    path.resolve(process.cwd(), '.sovereign_state', 'runtime_events.json'),
    path.resolve(process.cwd(), '.sovereign_state', 'bridge_audit.json')
  ];
  const fileSnapshots = new Map<string, string | null>();

  before(async () => {
    tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-bluetooth-test-'));
    for (const filePath of stateFilesToSnapshot) {
      fileSnapshots.set(filePath, fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null);
    }

    const tokens = loadOrCreateBridgeTokens();
    inspectToken = tokens.find((t) => t.role === 'INSPECT')!.token;
    operateToken = tokens.find((t) => t.role === 'OPERATE')!.token;

    // Spin up an in-process Express server mounting both the Control Bridge and Android Companion Bluetooth endpoints
    const app = express();
    app.use(express.json());
    app.use('/api/bridge/v1', createLaruaBridgeRouter());

    app.post('/api/comms/android/pair/complete', (req, res) => {
      const result = completePairing(req.body || {});
      res.status(result.success ? 200 : 400).json(result);
    });
    app.post('/api/comms/android/heartbeat', (req, res) => {
      const token =
        (typeof req.headers['x-companion-token'] === 'string' ? req.headers['x-companion-token'] : '') ||
        (req.headers.authorization?.toLowerCase().startsWith('bearer ')
          ? req.headers.authorization.slice(7).trim()
          : '');
      const result = recordCompanionHeartbeat(token, req.body || {});
      res.status(result.success ? 200 : 401).json(result);
    });
    app.get('/api/comms/android/bluetooth/jobs', (req, res) => {
      const token =
        (typeof req.headers['x-companion-token'] === 'string' ? req.headers['x-companion-token'] : '') ||
        (req.headers.authorization?.toLowerCase().startsWith('bearer ')
          ? req.headers.authorization.slice(7).trim()
          : '');
      const result = pullPendingBluetoothJobs(token, Number(req.query.limit) || 5);
      res.status(result.success ? 200 : 401).json(result);
    });
    app.post('/api/comms/android/bluetooth/result', (req, res) => {
      const token =
        (typeof req.headers['x-companion-token'] === 'string' ? req.headers['x-companion-token'] : '') ||
        (req.headers.authorization?.toLowerCase().startsWith('bearer ')
          ? req.headers.authorization.slice(7).trim()
          : '');
      const result = submitBluetoothJobResult(token, req.body || {});
      res.status(result.success ? 200 : 401).json(result);
    });
    app.post('/api/comms/android/bluetooth/snapshot', (req, res) => {
      const token =
        (typeof req.headers['x-companion-token'] === 'string' ? req.headers['x-companion-token'] : '') ||
        (req.headers.authorization?.toLowerCase().startsWith('bearer ')
          ? req.headers.authorization.slice(7).trim()
          : '');
      const result = ingestBluetoothSnapshot(token, req.body || {});
      res.status(result.success ? 200 : 401).json(result);
    });

    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(() => {
    httpServer?.close();
    for (const [filePath, snapshot] of fileSnapshots.entries()) {
      if (snapshot !== null) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, snapshot, 'utf8');
      } else if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
    if (tmpBaseDir && fs.existsSync(tmpBaseDir)) {
      fs.rmSync(tmpBaseDir, { recursive: true, force: true });
    }
  });

  it('preserves existing declaration counts and classifies Bluetooth tool policy safely', () => {
    assert.equal(CHAT_AUTONOMOUS_TOOL_DECLARATIONS.length, 13);
    assert.equal(COMPANION_CHAT_TOOL_DECLARATIONS.length, 9);
    assert.equal(BLUETOOTH_TOOL_DECLARATIONS.length, 1);
    assert.equal(BLUETOOTH_TOOL_DECLARATIONS[0].name, 'larua_bluetooth_manage');

    assert.equal(classifyToolTier('larua_bluetooth_manage', { action: 'scan' }), 'autonomous_internal');
    assert.equal(
      classifyToolTier('larua_bluetooth_manage', { action: 'write_characteristic' }),
      'owner_authorized_workspace'
    );
    const readEval = evaluateToolExecutionPolicy({
      toolName: 'larua_bluetooth_manage',
      toolArgs: { action: 'read_characteristic' },
      customBaseDir: tmpBaseDir
    });
    assert.equal(readEval.allowed, true);
  });

  it('validates BT addresses, UUIDs, hex payloads and rejects queueing when no Android phone is paired', () => {
    assert.equal(isValidBluetoothAddress('AA:BB:CC:DD:EE:FF'), true);
    assert.equal(isValidBluetoothAddress('webbt_AbCdEf1234=='), true);
    assert.equal(isValidBluetoothAddress('invalid addr!!'), false);
    assert.equal(isValidBluetoothUuid('180f'), true);
    assert.equal(isValidBluetoothUuid('0000180f-0000-1000-8000-00805f9b34fb'), true);
    assert.equal(isValidBluetoothUuid('not-a-uuid'), false);
    assert.equal(normalizeHexBytes('0x4c 61-72:75 61'), '4c61727561');
    assert.equal(decodeHexToUtf8('4c61727561'), 'Larua');
    assert.equal(encodeUtf8ToHex('Larua'), '4c61727561');

    const unpaired = queueBluetoothJob({ action: 'scan' }, tmpBaseDir);
    assert.equal(unpaired.success, false);
    assert.equal(unpaired.errorCode, 'ANDROID_COMPANION_NOT_PAIRED');
  });

  it('preserves Android SMS outbox flows while adding Bluetooth job execution & GATT inspection', async () => {
    const pairing = generatePairingSession({ name: 'Pixel 9 Pro', phoneNumber: '+14155550100' }, tmpBaseDir);
    const paired = completePairing(
      { pin: pairing.pin, capabilities: ['sms_send', 'sms_read'] },
      tmpBaseDir
    );
    assert.equal(paired.success, true);
    const token = paired.deviceToken!;

    // Existing SMS flow works identically
    const sms = await sendSmsMessage({
      to: '+14155550155',
      body: 'Bluetooth check starting',
      preferredProvider: 'android',
      customBaseDir: tmpBaseDir
    });
    assert.equal(sms.success, true);
    assert.equal(sms.executionPath, 'android_companion');
    const outbox = pullPendingOutboxMessages(token, 5, tmpBaseDir);
    assert.equal(outbox.success, true);
    assert.equal(outbox.messages?.length, 1);
    const ack = ackOutboxMessage(token, { outboxId: outbox.messages![0].id, status: 'delivered' }, tmpBaseDir);
    assert.equal(ack.success, true);

    // Unauthorized token rejected for BT poll/submit/snapshot
    assert.equal(pullPendingBluetoothJobs('bad-token', 5, tmpBaseDir).success, false);
    assert.equal(submitBluetoothJobResult('bad-token', { jobId: 'x', status: 'completed' }, tmpBaseDir).success, false);
    assert.equal(ingestBluetoothSnapshot('bad-token', { devices: [] }, tmpBaseDir).success, false);

    // Invalid job params rejected
    const badMac = queueBluetoothJob({ action: 'discover_services', targetAddress: 'bad mac' }, tmpBaseDir);
    assert.equal(badMac.errorCode, 'INVALID_BT_ADDRESS');
    const badUuid = queueBluetoothJob(
      {
        action: 'read_characteristic',
        targetAddress: 'AA:BB:CC:DD:EE:01',
        serviceUuid: 'not_valid',
        characteristicUuid: '2a19'
      },
      tmpBaseDir
    );
    assert.equal(badUuid.errorCode, 'INVALID_SERVICE_UUID');

    // Queue scan -> Android companion pulls & reports BLE peripheral discovery
    const scanQ = queueBluetoothJob({ action: 'scan', scanDurationMs: 4000 }, tmpBaseDir);
    assert.equal(scanQ.success, true);
    const pulledScan = pullPendingBluetoothJobs(token, 5, tmpBaseDir);
    assert.equal(pulledScan.success, true);
    assert.equal(pulledScan.jobs?.length, 1);
    assert.equal(pulledScan.jobs?.[0].status, 'in_flight');

    const scanReport = submitBluetoothJobResult(
      token,
      {
        jobId: pulledScan.jobs![0].id,
        status: 'completed',
        adapterState: { enabled: true, adapterName: 'Pixel 9 Pro', bleSupported: true, scanSupported: true },
        discoveredDevices: [
          {
            address: 'AA:BB:CC:DD:EE:01',
            name: 'Larua Sensor Tag',
            rssi: -52,
            transport: 'ble',
            connectable: true,
            advertisedServiceUuids: ['180f', '180a']
          }
        ]
      },
      tmpBaseDir
    );
    assert.equal(scanReport.success, true);
    assert.equal(scanReport.devicesUpserted, 1);

    // Pulling BT jobs automatically adds BT capabilities onto existing companion without overwriting SMS caps
    const hbRes = recordCompanionHeartbeat(token, { batteryPercent: 90, capabilities: ['bluetooth_gatt'] }, tmpBaseDir);
    assert.equal(hbRes.success, true);
    assert.ok(hbRes.device?.capabilities.includes('sms_send'));
    assert.ok(hbRes.device?.capabilities.includes('bluetooth_scan'));
    assert.ok(hbRes.device?.capabilities.includes('bluetooth_gatt'));

    // Queue GATT discover_services + read_characteristic via companion tool dispatcher
    const discTool = await dispatchCompanionChatTool(
      'larua_bluetooth_manage',
      { action: 'discover_services', targetAddress: 'AA:BB:CC:DD:EE:01', waitMs: 0 },
      { customBaseDir: tmpBaseDir }
    );
    assert.equal(discTool.success, true);
    const discJobId = discTool.data.job.id;

    const pulledDisc = pullPendingBluetoothJobs(token, 5, tmpBaseDir);
    assert.equal(pulledDisc.jobs?.length, 1);
    assert.equal(pulledDisc.jobs?.[0].id, discJobId);

    submitBluetoothJobResult(
      token,
      {
        jobId: discJobId,
        status: 'completed',
        gattServices: [
          {
            uuid: '180a',
            serviceType: 'primary',
            characteristics: [
              {
                uuid: '2a29',
                properties: ['read'],
                descriptors: ['2901']
              }
            ]
          },
          {
            uuid: '180f',
            serviceType: 'primary',
            characteristics: [
              {
                uuid: '2a19',
                properties: ['read', 'notify'],
                valueHex: '58'
              }
            ]
          }
        ]
      },
      tmpBaseDir
    );

    const readTool = await dispatchCompanionChatTool(
      'larua_bluetooth_manage',
      {
        action: 'read_characteristic',
        targetAddress: 'AA:BB:CC:DD:EE:01',
        serviceUuid: '180a',
        characteristicUuid: '2a29',
        waitMs: 0
      },
      { customBaseDir: tmpBaseDir }
    );
    assert.equal(readTool.success, true);
    const pulledRead = pullPendingBluetoothJobs(token, 5, tmpBaseDir);
    submitBluetoothJobResult(
      token,
      {
        jobId: pulledRead.jobs![0].id,
        status: 'completed',
        readValueHex: '4c61727561'
      },
      tmpBaseDir
    );

    const profile = getBluetoothPeripheralProfile('aa:bb:cc:dd:ee:01', tmpBaseDir);
    assert.ok(profile);
    assert.equal(profile?.name, 'Larua Sensor Tag');
    const devInfo = profile?.gattServices?.find((s) => s.uuid === '180a');
    assert.equal(devInfo?.characteristics[0].valueHex, '4c61727561');
    assert.equal(devInfo?.characteristics[0].valueUtf8, 'Larua');

    const status = getBluetoothBridgeStatus(tmpBaseDir);
    assert.equal(status.bridgeReady, true);
    assert.equal(status.discoveredPeripheralsCount, 1);
    assert.equal(status.gattProfilesCount, 1);

    // Revoking device blocks further Bluetooth poll/snapshot access
    revokeDevice(paired.device!.id, tmpBaseDir);
    assert.equal(pullPendingBluetoothJobs(token, 5, tmpBaseDir).success, false);
  });

  it('recovers stale in-flight Bluetooth jobs and fails them after max retries', () => {
    const recDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-bt-recovery-'));
    try {
      const pairing = generatePairingSession({ name: 'Recovery Phone' }, recDir);
      const paired = completePairing({ pin: pairing.pin }, recDir);
      const token = paired.deviceToken!;

      const q = queueBluetoothJob({ action: 'scan' }, recDir);
      assert.equal(q.success, true);

      const p1 = pullPendingBluetoothJobs(token, 5, recDir);
      assert.equal(p1.jobs?.length, 1);
      assert.equal(p1.jobs?.[0].attempts, 1);

      const store = loadBluetoothStore(recDir);
      store.jobs[0].updatedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      saveBluetoothStore(store, recDir);

      const p2 = pullPendingBluetoothJobs(token, 5, recDir);
      assert.equal(p2.recoveredCount, 1);
      assert.equal(p2.jobs?.length, 1);
      assert.equal(p2.jobs?.[0].attempts, 2);

      const store2 = loadBluetoothStore(recDir);
      store2.jobs[0].attempts = 3;
      store2.jobs[0].updatedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      const rec = recoverStaleBluetoothJobs(store2);
      saveBluetoothStore(store2, recDir);
      assert.equal(rec.failedCount, 1);
      assert.equal(store2.jobs[0].status, 'failed');
    } finally {
      fs.rmSync(recDir, { recursive: true, force: true });
    }
  });

  it('runs end-to-end HTTP roundtrip through LaruaBridgeClient, /execute, and AndroidCompanionClient', async () => {
    const pairing = generatePairingSession({ name: 'Live Android Test Phone' });
    const companion = new AndroidCompanionClient({ baseUrl, deviceName: 'Live Android Test Phone' });
    const pairOutcome = await companion.pairWithPin(pairing.pin);
    assert.equal(pairOutcome.success, true);
    assert.ok(pairOutcome.deviceToken);

    const inspectClient = new LaruaBridgeClient({ baseUrl, token: inspectToken });
    const operateClient = new LaruaBridgeClient({ baseUrl, token: operateToken });

    // INSPECT cannot execute OPERATE Bluetooth actions
    const deniedInspect = await inspectClient.executeBluetooth({ action: 'scan' });
    assert.equal(deniedInspect.success, false);

    // OPERATE queues scan via /api/bridge/v1/bluetooth/execute
    const queuedScan = await operateClient.executeBluetooth({
      action: 'scan',
      nameFilter: 'Beacon',
      scanDurationMs: 3000
    });
    assert.equal(queuedScan.success, true);
    assert.ok(queuedScan.job?.id);

    // Android companion client polls & executes the scan job
    const handledCount = await companion.dispatchPendingBluetoothJobs(async (job) => {
      assert.equal(job.action, 'scan');
      return {
        status: 'completed',
        discoveredDevices: [
          {
            address: '11:22:33:44:55:66',
            name: 'Larua Beacon BLE',
            rssi: -41,
            transport: 'ble'
          }
        ]
      };
    });
    assert.equal(handledCount, 1);

    // Companion also pushes a live GATT snapshot directly (like Kotlin/Web Bluetooth live inspection)
    const snapRes = await companion.pushBluetoothSnapshot({
      peripheral: {
        address: '11:22:33:44:55:66',
        name: 'Larua Beacon BLE',
        transport: 'ble',
        rssi: -40,
        gattServices: [
          {
            uuid: '0000180f-0000-1000-8000-00805f9b34fb',
            characteristics: [
              {
                uuid: '00002a19-0000-1000-8000-00805f9b34fb',
                properties: ['read', 'notify'],
                valueHex: '64'
              }
            ]
          }
        ]
      }
    });
    assert.equal(snapRes.success, true);
    assert.equal(snapRes.gattServicesRecorded, 1);

    // Inspect via LaruaBridgeClient & unified /execute endpoint
    const statusRes = await inspectClient.getBluetoothStatus();
    assert.equal(statusRes.success, true);
    assert.ok(statusRes.devices.some((d: any) => d.address === '11:22:33:44:55:66'));

    const periphRes = await inspectClient.getBluetoothPeripheral('11:22:33:44:55:66');
    assert.equal(periphRes.success, true);
    assert.equal(periphRes.device.gattServices[0].characteristics[0].valueUtf8, 'd');

    const execStatus = await inspectClient.executeTool('bluetooth_status');
    assert.equal(execStatus.success, true);
  });
});
