import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSanitizedErrorHandoffMessage,
  dispatchErrorHandoffToTelegram
} from '../error_handoff.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Telegram Error Handoff', () => {
  it('redacts secrets and labels messages clearly for owner review', () => {
    const err = new Error('Crash using key sk-proj-FakeSecretKeyValue1234567890abcd');
    const built = buildSanitizedErrorHandoffMessage({
      source: 'express_error',
      error: err,
      context: 'POST /api/chat'
    });
    assert.ok(!built.text.includes('sk-proj-FakeSecretKeyValue1234567890abcd'));
    assert.ok(built.text.includes('[REDACTED_OPENAI_KEY]'));
    assert.ok(built.text.includes('LARUA Error Handoff'));
    assert.ok(built.text.includes('Request from LARUA AI'));
  });

  it('enforces per-signature cooldown and global hourly cap across persistent rate limits', async () => {
    const stateDir = makeTempDir('eh-rl-');
    const sentMessages: string[] = [];
    const mockSend = async (opts: { text: string }) => {
      sentMessages.push(opts.text);
      return { ok: true, status: 200, messageId: String(sentMessages.length) };
    };
    const t0 = Date.now();

    const errA = new Error('Boom A');
    const first = await dispatchErrorHandoffToTelegram(
      { source: 'express_error', error: errA, context: 'GET /a' },
      { customBaseDir: stateDir, sendFn: mockSend, nowMs: t0 }
    );
    assert.equal(first.sent, true);

    const dup = await dispatchErrorHandoffToTelegram(
      { source: 'express_error', error: errA, context: 'GET /a' },
      { customBaseDir: stateDir, sendFn: mockSend, nowMs: t0 + 1000 }
    );
    assert.equal(dup.sent, false);
    assert.equal(dup.reason, 'signature_cooldown');

    // Fill remaining 4 global hourly slots
    for (let i = 2; i <= 5; i++) {
      const r = await dispatchErrorHandoffToTelegram(
        { source: 'express_error', error: new Error(`Boom ${i}`), context: `GET /${i}` },
        { customBaseDir: stateDir, sendFn: mockSend, nowMs: t0 + i * 1000 }
      );
      assert.equal(r.sent, true);
    }

    // 6th distinct error within 1 hour must be throttled
    const capped = await dispatchErrorHandoffToTelegram(
      { source: 'express_error', error: new Error('Boom 6'), context: 'GET /6' },
      { customBaseDir: stateDir, sendFn: mockSend, nowMs: t0 + 10_000 }
    );
    assert.equal(capped.sent, false);
    assert.equal(capped.reason, 'global_hourly_cap');
    assert.equal(sentMessages.length, 5);
  });

  it('skips recursive Telegram transport errors without sending an alert loop', async () => {
    const stateDir = makeTempDir('eh-rec-');
    let called = false;
    const res = await dispatchErrorHandoffToTelegram(
      { source: 'unhandledRejection', error: new Error('Connection reset to https://api.telegram.org/bot123') },
      {
        customBaseDir: stateDir,
        sendFn: async () => {
          called = true;
          return { ok: true, status: 200 };
        }
      }
    );
    assert.equal(res.sent, false);
    assert.equal(res.reason, 'skipped_telegram_self_error');
    assert.equal(called, false);
  });
});
