import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  getSavedChatSessions,
  saveChatSessions,
  deleteSavedChatSession
} from '../sovereign_spine';
import { getSpecialistProfile, SPECIALIST_PROFILES } from '../src/lib/specialists';
import { fetchWithRetry } from '../src/lib/fetchWithRetry';

describe('Multi-Session Persistence, Specialist Profiles, and Fetch Retry', () => {
  const sessionsFile = path.resolve(process.cwd(), '.sovereign_state', 'chat_sessions.json');
  let originalSessionsRaw: string | null = null;

  before(() => {
    if (fs.existsSync(sessionsFile)) {
      originalSessionsRaw = fs.readFileSync(sessionsFile, 'utf8');
    }
  });

  after(() => {
    try {
      if (originalSessionsRaw !== null) {
        fs.writeFileSync(sessionsFile, originalSessionsRaw, 'utf8');
      } else if (fs.existsSync(sessionsFile)) {
        fs.unlinkSync(sessionsFile);
      }
    } catch {}
  });

  it('1. Saves, retrieves, sanitizes oversized attachments, and deletes chat sessions', () => {
    const bigBase64 = 'A'.repeat(10000);
    const saved = saveChatSessions([
      {
        id: 'sess_alpha',
        title: 'Architecture Review',
        specialistId: 'architect',
        createdAt: 1700000000000,
        updatedAt: 1700000001000,
        messages: [
          {
            id: 'msg_1',
            role: 'user',
            content: 'Inspect this diagram',
            attachments: [{ mimeType: 'image/png', name: 'diagram.png', size: 10000, data: bigBase64 }]
          }
        ]
      },
      {
        id: 'sess_beta',
        title: 'Research Brief',
        specialistId: 'research',
        createdAt: 1700000002000,
        updatedAt: 1700000003000,
        messages: []
      }
    ]);

    assert.equal(saved, true);
    const loaded = getSavedChatSessions();
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].id, 'sess_alpha');
    assert.equal(loaded[0].specialistId, 'architect');
    // Oversized base64 attachment data should be stripped on disk
    assert.equal(loaded[0].messages[0].attachments[0].data, '');

    const deleted = deleteSavedChatSession('sess_alpha');
    assert.equal(deleted, true);
    const afterDelete = getSavedChatSessions();
    assert.equal(afterDelete.length, 1);
    assert.equal(afterDelete[0].id, 'sess_beta');
  });

  it('2. Resolves specialist profiles cleanly with safe fallback', () => {
    assert.equal(SPECIALIST_PROFILES.length, 5);
    assert.equal(getSpecialistProfile('architect').name, 'Systems & Code');
    assert.equal(getSpecialistProfile('research').name, 'Deep Research');
    assert.equal(getSpecialistProfile('analyst').name, 'Document Analyst');
    assert.equal(getSpecialistProfile('creative').name, 'Creative Studio');
    assert.equal(getSpecialistProfile(undefined).id, 'general');
  });

  it('3. fetchWithRetry retries transient 503 responses and succeeds when upstream recovers', async () => {
    const originalFetch = globalThis.fetch;
    let callCount = 0;

    globalThis.fetch = (async () => {
      callCount++;
      if (callCount === 1) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await fetchWithRetry('http://localhost/test', undefined, {
        maxRetries: 2,
        baseDelayMs: 5
      });
      assert.equal(res.status, 200);
      assert.equal(callCount, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
