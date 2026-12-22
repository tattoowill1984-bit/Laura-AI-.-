import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  atomicWriteJsonSync,
  atomicWriteTextSync,
  createJsonStateStore,
  ensureDir,
  readJsonSync,
  resolveStateBaseDir,
  resolveStatePaths
} from '../server/core/stateStore.js';

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-statestore-'));
  return Promise.resolve(fn(dir)).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('ensureDir creates nested directories idempotently', async () => {
  await withTempDir((dir) => {
    const nested = path.join(dir, 'a', 'b', 'c');
    assert.equal(ensureDir(nested), path.resolve(nested));
    assert.equal(fs.existsSync(nested), true);
    // Idempotent second call
    assert.equal(ensureDir(nested), path.resolve(nested));
  });
});

test('resolveStateBaseDir and resolveStatePaths honor precedence and block traversal', async () => {
  await withTempDir((dir) => {
    const customRoot = path.join(dir, 'root');
    const customBase = path.join(dir, 'explicit');

    assert.equal(
      resolveStateBaseDir({ customBaseDir: customBase, customRoot }),
      path.resolve(customBase)
    );
    assert.equal(
      resolveStateBaseDir({ customRoot }),
      path.join(path.resolve(customRoot), '.sovereign_state')
    );

    const resolved = resolveStatePaths('items.json', {
      customBaseDir: customBase,
      lockFilename: 'items.lock'
    });
    assert.equal(resolved.filePath, path.join(path.resolve(customBase), 'items.json'));
    assert.equal(resolved.lockPath, path.join(path.resolve(customBase), 'items.lock'));

    assert.throws(
      () => resolveStatePaths('../escape.json', { customBaseDir: customBase }),
      /STATE_PATH_ISOLATION_VIOLATION/
    );
    assert.throws(
      () => resolveStatePaths('ok.json', { customBaseDir: customBase, lockFilename: '../escape.lock' }),
      /STATE_PATH_ISOLATION_VIOLATION/
    );
  });
});

test('atomicWriteJsonSync persists cleanly, honors mode 0o600, supports fsync, and leaves no temp files', async () => {
  await withTempDir((dir) => {
    const secretPath = path.join(dir, 'nested', 'secret.json');
    atomicWriteJsonSync(secretPath, { token: 'redacted-test' }, { mode: 0o600, fsync: true });

    const raw = fs.readFileSync(secretPath, 'utf8');
    assert.deepEqual(JSON.parse(raw), { token: 'redacted-test' });
    if (process.platform !== 'win32') {
      const mode = fs.statSync(secretPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const leftovers = fs.readdirSync(path.dirname(secretPath)).filter((f) => f.includes('.tmp.'));
    assert.deepEqual(leftovers, []);

    // Non-serializable input throws without creating target or temp files
    const badPath = path.join(dir, 'nested', 'bad.json');
    assert.throws(() => atomicWriteJsonSync(badPath, undefined), /STATE_SERIALIZATION_ERROR/);
    assert.equal(fs.existsSync(badPath), false);

    // Circular object leaves no temp file either
    const circ: any = {};
    circ.self = circ;
    assert.throws(() => atomicWriteJsonSync(badPath, circ));
    assert.equal(fs.existsSync(badPath), false);
    const leftoversAfter = fs.readdirSync(path.dirname(secretPath)).filter((f) => f.includes('.tmp.'));
    assert.deepEqual(leftoversAfter, []);
  });
});

test('atomicWriteTextSync handles repeated overwrites without corruption', async () => {
  await withTempDir((dir) => {
    const target = path.join(dir, 'text.txt');
    for (let i = 0; i < 20; i++) {
      atomicWriteTextSync(target, `iteration-${i}`);
    }
    assert.equal(fs.readFileSync(target, 'utf8'), 'iteration-19');
  });
});

test('readJsonSync handles missing, corrupt, and schema-invalid files safely', async () => {
  await withTempDir((dir) => {
    const missing = path.join(dir, 'missing.json');
    assert.deepEqual(readJsonSync(missing, () => ({ count: 0 })), { count: 0 });

    const corrupt = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corrupt, '{ not valid json', 'utf8');
    assert.deepEqual(readJsonSync(corrupt, { ok: false }), { ok: false });

    const wrongShape = path.join(dir, 'shape.json');
    fs.writeFileSync(wrongShape, JSON.stringify({ wrong: true }), 'utf8');
    const validated = readJsonSync<Array<string>>(wrongShape, ['fallback'], {
      validate: (v): v is Array<string> => Array.isArray(v)
    });
    assert.deepEqual(validated, ['fallback']);
  });
});

test('createJsonStateStore isolates distinct stores and customBaseDir overrides', async () => {
  await withTempDir((dir) => {
    const dirA = path.join(dir, 'a');
    const dirB = path.join(dir, 'b');

    const storeOne = createJsonStateStore<{ items: string[] }>({
      filename: 'one.json',
      fallback: () => ({ items: [] })
    });
    const storeTwo = createJsonStateStore<{ count: number }>({
      filename: 'two.json',
      fallback: () => ({ count: 0 })
    });

    assert.equal(storeOne.exists({ customBaseDir: dirA }), false);
    storeOne.save({ items: ['alpha'] }, { customBaseDir: dirA });
    storeTwo.save({ count: 7 }, { customBaseDir: dirA });

    assert.deepEqual(storeOne.load({ customBaseDir: dirA }), { items: ['alpha'] });
    assert.deepEqual(storeTwo.load({ customBaseDir: dirA }), { count: 7 });
    // Isolated directory sees fresh fallback
    assert.deepEqual(storeOne.load({ customBaseDir: dirB }), { items: [] });
  });
});

test('migrated secret-bearing modules preserve mode 0o600 via stateStore', async () => {
  const { saveTelegramConfig, loadTelegramConfig, saveTelegramState, loadTelegramState } =
    await import('../telegram_bridge.js');
  const { getOrCreateVapidKeys } = await import('../push_notifications_engine.js');

  await withTempDir((dir) => {
    saveTelegramConfig({ defaultChatId: '123456789' }, dir);
    saveTelegramState(
      { lastUpdateId: 42, processedUpdateIds: [41, 42], updatedAt: new Date().toISOString() },
      dir
    );
    const cfgPath = path.join(dir, 'telegram_config.json');
    const statePath = path.join(dir, 'telegram_state.json');
    assert.equal(loadTelegramConfig(dir).defaultChatId, '123456789');
    assert.equal(loadTelegramState(dir).lastUpdateId, 42);

    const vapid = getOrCreateVapidKeys(dir);
    assert.ok(vapid.publicKey.length > 20);
    const vapidPath = path.join(dir, 'vapid_keys.json');

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(vapidPath).mode & 0o777, 0o600);
    }

    const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp.'));
    assert.deepEqual(leftovers, []);
  });
});

test('migrated locked & stateful modules persist cleanly with corrupt-JSON recovery', async () => {
  const { createOrGetEverydayList, listAllEverydayLists } = await import('../everyday_lists.js');
  const { saveUserTemporalProfile, loadUserTemporalProfile } = await import('../temporal_context.js');
  const { loadTurnReflections } = await import('../reflection_engine.js');
  const { loadAllActionReceipts } = await import('../action_receipts.js');
  const { loadAndroidStore, saveAndroidStore } = await import('../android_companion_bridge.js');
  const { loadBluetoothStore, saveBluetoothStore } = await import('../bluetooth_bridge.js');
  const { loadFollowUpStore, saveFollowUpStore } = await import('../assistant_followup_engine.js');

  await withTempDir((dir) => {
    const list = createOrGetEverydayList('Groceries', 'groceries', dir);
    assert.equal(list.slug, 'groceries');
    assert.equal(listAllEverydayLists(dir).length, 1);

    const profile = saveUserTemporalProfile(
      { timezone: 'America/Los_Angeles', source: 'test' },
      dir
    );
    assert.equal(profile?.timezone, 'America/Los_Angeles');
    assert.equal(loadUserTemporalProfile(dir)?.timezone, 'America/Los_Angeles');

    // Corrupt JSON files recover safely to module fallbacks
    fs.writeFileSync(path.join(dir, 'turn_reflections.json'), '{bad', 'utf8');
    assert.deepEqual(loadTurnReflections(dir), []);
    fs.writeFileSync(path.join(dir, 'action_receipts.json'), '"not-an-array"', 'utf8');
    assert.deepEqual(loadAllActionReceipts(dir), []);

    // Round-trip migrated comms/device/followup stores
    saveAndroidStore({ devices: [], pairingSessions: [], outbox: [], updatedAt: '' }, dir);
    assert.deepEqual(loadAndroidStore(dir).devices, []);
    saveBluetoothStore({ devices: [], jobs: [], updatedAt: '' }, dir);
    assert.deepEqual(loadBluetoothStore(dir).devices, []);
    saveFollowUpStore({ notices: [], commitments: [] }, dir);
    assert.deepEqual(loadFollowUpStore(dir).notices, []);

    const leftovers = fs.readdirSync(dir).filter((f) => f.includes('.tmp.'));
    assert.deepEqual(leftovers, []);
  });
});

