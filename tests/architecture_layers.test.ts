import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  getLocalDateParts,
  isValidIanaTimezone,
  parseExplicitCalendarDate,
  resolveLocalCalendarToUtcMs,
  resolveLocalDayOffsetToUtcMs
} from '../server/core/temporalMath.js';
import {
  computeAndroidBridgeStatus,
  enqueueAndroidOutboundSms,
  loadAndroidStore,
  MAX_OUTBOX_ATTEMPTS,
  saveAndroidStore
} from '../server/comms/androidStore.js';

function collectAppModules(rootDir: string): string[] {
  const skip = new Set([
    'node_modules',
    '.git',
    'dist',
    'src',
    'tests',
    'scripts',
    'nightwatch',
    '.sovereign_state',
    'public',
    '.aistudio'
  ]);
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.name.endsWith('.ts') && ent.name !== 'vite.config.ts') {
        out.push(path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(rootDir);
  return out;
}

function extractRelativeImports(source: string): string[] {
  const results: string[] = [];
  const re = /from\s+['"](\.[^'"]+?)(?:\.(?:js|ts))?['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    results.push(m[1]);
  }
  return results;
}

test('application modules (root + server/) have zero circular imports', () => {
  const rootDir = process.cwd();
  const files = collectAppModules(rootDir);
  const modSet = new Set(files.map((f) => f.replace(/\.ts$/, '')));
  const graph = new Map<string, string[]>();

  for (const rel of files) {
    const mod = rel.replace(/\.ts$/, '');
    const base = path.dirname(rel);
    const src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    const deps = new Set<string>();
    for (const spec of extractRelativeImports(src)) {
      const resolved = path.normalize(path.join(base, spec)).replace(/\\/g, '/').replace(/^\.\//, '');
      if (modSet.has(resolved) && resolved !== mod) {
        deps.add(resolved);
      }
    }
    graph.set(mod, [...deps]);
  }

  const cycles = new Set<string>();
  const dfs = (node: string, stack: string[]) => {
    const idx = stack.indexOf(node);
    if (idx !== -1) {
      const cyc = stack.slice(idx);
      let best = cyc.join(' -> ');
      for (let i = 1; i < cyc.length; i++) {
        const rot = cyc.slice(i).concat(cyc.slice(0, i)).join(' -> ');
        if (rot < best) best = rot;
      }
      cycles.add(best);
      return;
    }
    if (stack.length > 12) return;
    for (const dep of graph.get(node) || []) {
      dfs(dep, stack.concat(node));
    }
  };

  for (const key of graph.keys()) {
    dfs(key, []);
  }

  assert.deepEqual([...cycles], []);
});

test('Layer 0 server/core modules have zero internal app or nightwatch dependencies', () => {
  const coreDir = path.join(process.cwd(), 'server', 'core');
  const coreFiles = fs.readdirSync(coreDir).filter((f) => f.endsWith('.ts'));
  assert.ok(coreFiles.includes('stateStore.ts'));
  assert.ok(coreFiles.includes('temporalMath.ts'));

  for (const file of coreFiles) {
    const src = fs.readFileSync(path.join(coreDir, file), 'utf8');
    const imports = extractRelativeImports(src);
    assert.deepEqual(
      imports,
      [],
      `Expected Layer 0 file server/core/${file} to have zero relative imports, found: ${imports.join(', ')}`
    );
  }
});

test('server/comms/androidStore.ts stays isolated below root comms and bridge modules', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server', 'comms', 'androidStore.ts'), 'utf8');
  const imports = extractRelativeImports(src);
  for (const spec of imports) {
    assert.ok(
      spec === '../core/stateStore' || spec === '../../src/types',
      `Unexpected upward dependency in androidStore.ts: ${spec}`
    );
  }
});

test('server/core/temporalMath.ts preserves timezone, DST, and calendar parsing contracts', () => {
  assert.equal(isValidIanaTimezone('America/Los_Angeles'), true);
  assert.equal(isValidIanaTimezone('Invalid/NotATimezone'), false);

  const utcMs = resolveLocalCalendarToUtcMs(
    { year: 2026, month: 12, day: 25, hour: 9, minute: 30 },
    'America/Los_Angeles'
  );
  const parts = getLocalDateParts(utcMs, 'America/Los_Angeles');
  assert.equal(parts.year, 2026);
  assert.equal(parts.month, 12);
  assert.equal(parts.day, 25);
  assert.equal(parts.hour, 9);
  assert.equal(parts.minute, 30);

  const nextDayMs = resolveLocalDayOffsetToUtcMs(utcMs, 1, 8, 0, 'America/Los_Angeles');
  const nextParts = getLocalDateParts(nextDayMs, 'America/Los_Angeles');
  assert.equal(nextParts.day, 26);
  assert.equal(nextParts.hour, 8);

  const parsedIso = parseExplicitCalendarDate('Meet on 2026-12-31', utcMs, 'America/Los_Angeles');
  assert.deepEqual(parsedIso, { year: 2026, month: 12, day: 31, phrase: '2026-12-31' });
});

test('server/comms/androidStore.ts enqueues SMS and notifies callback on exhausted retries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-android-store-'));
  try {
    const queued = enqueueAndroidOutboundSms(
      { to: '+15551234567', body: 'ping', commsRecordId: 'msg_1' },
      dir
    );
    assert.equal(queued.status, 'queued');

    const store = loadAndroidStore(dir);
    store.outbox[0].status = 'in_flight';
    store.outbox[0].attempts = MAX_OUTBOX_ATTEMPTS;
    store.outbox[0].updatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    saveAndroidStore(store, dir);

    const notified: string[] = [];
    const status = computeAndroidBridgeStatus(dir, (failedIds) => {
      for (const id of failedIds.keys()) notified.push(id);
    });
    assert.equal(status.outboxQueuedCount, 0);
    assert.deepEqual(notified, ['msg_1']);
    assert.equal(loadAndroidStore(dir).outbox[0].status, 'failed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server.ts preserves all 269 Express route registrations', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
  const matches = src.match(/app\.(get|post|put|patch|delete)\(/g) || [];
  assert.equal(matches.length, 269);
});
