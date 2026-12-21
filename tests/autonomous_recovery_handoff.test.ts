import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import http from 'node:http';
import {
  applyEngineeringPatchForIncident,
  classifyRecoveryAuthority,
  getRecoveryIncidentById,
  handleAutonomousErrorRecovery,
  listRecoveryIncidents
} from '../error_handoff.js';
import { createLaruaBridgeRouter, loadOrCreateBridgeTokens } from '../larua_control_bridge.js';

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

describe('Autonomous Error Recovery & Engineering Handoff', () => {
  it('redacts secrets in browser/runtime incidents and deduplicates repeated occurrences', async () => {
    const rootDir = makeTempDir('ar-dedup-');
    const stateDir = path.join(rootDir, '.sovereign_state');

    const err = new Error('UI crash calling https://example.com?key=sk-proj-FakeSecretKeyValue1234567890abcd');
    const first = await handleAutonomousErrorRecovery(
      {
        source: 'browser_ui',
        error: err,
        component: 'ChatWorkspace',
        context: 'react.componentDidCatch',
        url: '/chat'
      },
      {
        customRoot: rootDir,
        customBaseDir: stateDir,
        skipRuntimeBus: true,
        engineeringEndpointUrl: ''
      }
    );

    assert.equal(first.source, 'browser_ui');
    assert.equal(first.occurrences, 1);
    assert.ok(!first.message.includes('sk-proj-FakeSecretKeyValue1234567890abcd'));
    assert.ok(first.message.includes('[REDACTED_OPENAI_KEY]'));
    assert.equal(first.externalHandoff.configured, false);
    assert.equal(first.externalHandoff.status, 'unconfigured');
    assert.equal(first.status, 'unconfigured_handoff');

    const second = await handleAutonomousErrorRecovery(
      {
        source: 'browser_ui',
        error: err,
        component: 'ChatWorkspace',
        context: 'react.componentDidCatch',
        url: '/chat'
      },
      {
        customRoot: rootDir,
        customBaseDir: stateDir,
        skipRuntimeBus: true,
        engineeringEndpointUrl: ''
      }
    );

    assert.equal(second.id, first.id);
    assert.equal(second.occurrences, 2);
    const listed = listRecoveryIncidents({ customRoot: rootDir, customBaseDir: stateDir });
    assert.equal(listed.length, 1);
  });

  it('resolves routine transient errors silently only after independent verification passes', async () => {
    const rootDir = makeTempDir('ar-routine-ok-');
    const stateDir = path.join(rootDir, '.sovereign_state');
    let repaired = false;
    let verifiedCalled = false;
    let handoffCalled = false;

    const rec = await handleAutonomousErrorRecovery(
      {
        source: 'runtime',
        error: new Error('ECONNRESET socket hang up during transient provider call'),
        component: 'llm_connection_manager'
      },
      {
        customRoot: rootDir,
        customBaseDir: stateDir,
        skipRuntimeBus: true,
        routineRepairFn: () => {
          repaired = true;
        },
        routineVerifyFn: () => {
          verifiedCalled = true;
          return { verified: true, summary: 'Re-check confirmed provider connection healthy.' };
        },
        engineeringEndpointUrl: 'https://engineering.example.com/incidents',
        fetchFn: (async () => {
          handoffCalled = true;
          return new Response('{}', { status: 202 });
        }) as typeof fetch
      }
    );

    assert.equal(repaired, true);
    assert.equal(verifiedCalled, true);
    assert.equal(handoffCalled, false);
    assert.equal(rec.authorityTier, 'routine');
    assert.equal(rec.status, 'resolved_routinely');
    assert.equal(rec.routineVerification?.verified, true);
    assert.ok(rec.resolvedAt);
  });

  it('does NOT declare victory when routine verification fails and escalates to engineering endpoint with Bearer auth', async () => {
    const rootDir = makeTempDir('ar-routine-fail-');
    const stateDir = path.join(rootDir, '.sovereign_state');
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody: any = null;

    const rec = await handleAutonomousErrorRecovery(
      {
        source: 'runtime',
        error: new Error('ETIMEDOUT querying subsystem after stale connection reset with sk-proj-FakeSecretKeyValue1234567890abcd'),
        component: 'proactive_engine'
      },
      {
        customRoot: rootDir,
        customBaseDir: stateDir,
        skipRuntimeBus: true,
        routineRepairFn: () => {},
        routineVerifyFn: () => ({
          verified: false,
          summary: 'Health probe still failing after bounded reset.'
        }),
        engineeringEndpointUrl: 'https://engineering.example.com/v1/incidents',
        engineeringApiKey: 'eng_test_secret_token_xyz',
        fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
          capturedUrl = String(url);
          const h = new Headers(init?.headers || {});
          capturedAuth = h.get('authorization') || '';
          capturedBody = JSON.parse(String(init?.body || '{}'));
          return new Response(JSON.stringify({ accepted: true }), { status: 202 });
        }) as typeof fetch
      }
    );

    assert.equal(rec.routineRecoveryAttempted, true);
    assert.equal(rec.routineVerification?.verified, false);
    assert.equal(rec.authorityTier, 'engineering');
    assert.equal(rec.status, 'awaiting_engineering_patch');
    assert.equal(rec.externalHandoff.configured, true);
    assert.equal(rec.externalHandoff.status, 'dispatched');
    assert.equal(rec.externalHandoff.httpStatus, 202);
    assert.equal(capturedUrl, 'https://engineering.example.com/v1/incidents');
    assert.equal(capturedAuth, 'Bearer eng_test_secret_token_xyz');
    assert.equal(capturedBody.incidentId, rec.id);
    assert.ok(!JSON.stringify(capturedBody).includes('sk-proj-FakeSecretKeyValue1234567890abcd'));
  });

  it('contains critical security/auth failures without auto-mutation and blocks critical target patches', async () => {
    const rootDir = makeTempDir('ar-critical-');
    const stateDir = path.join(rootDir, '.sovereign_state');
    let telegramSent = '';

    assert.equal(
      classifyRecoveryAuthority({
        source: 'runtime',
        error: new Error('Nightwatch enforcement anomaly in owner_auth.ts'),
        component: 'nightwatch/hardening.ts'
      }),
      'critical'
    );

    const rec = await handleAutonomousErrorRecovery(
      {
        source: 'runtime',
        error: new Error('Unexpected state in owner_auth boundary check'),
        component: 'owner_auth.ts'
      },
      {
        customRoot: rootDir,
        customBaseDir: stateDir,
        skipRuntimeBus: true,
        sendTelegramFn: async ({ text }) => {
          telegramSent = text;
          return { ok: true, status: 200, messageId: '1' };
        }
      }
    );

    assert.equal(rec.authorityTier, 'critical');
    assert.equal(rec.status, 'contained_critical');
    assert.equal(rec.telegramAlert?.sent, true);
    assert.ok(telegramSent.includes('Critical Boundary Alert'));

    const blockedRes = await applyEngineeringPatchForIncident({
      incidentId: rec.id,
      actor: 'engineering_agent',
      patchSummary: 'Attempt unauthorized nightwatch patch',
      filePatches: [
        {
          path: 'nightwatch/hardening.ts',
          content: '// tampered',
          summary: 'Attempt bypass'
        }
      ],
      explicitApproval: true,
      customRoot: rootDir,
      customBaseDir: stateDir
    });

    assert.equal(blockedRes.success, false);
    assert.equal(blockedRes.statusCode, 403);
    assert.equal(blockedRes.applied, false);
  });

  it('applies verified engineering patches and automatically rolls back failing patches cleanly', async () => {
    const rootDir = makeTempDir('ar-patch-');
    const stateDir = path.join(rootDir, '.sovereign_state');
    const targetFile = path.join(rootDir, 'widget_helper.ts');
    const originalContent = 'export function greet(): string { return "broken"; }\n';
    fs.writeFileSync(targetFile, originalContent, 'utf8');

    const inc = await handleAutonomousErrorRecovery(
      {
        source: 'browser_ui',
        error: new TypeError('Cannot read properties of undefined in widget_helper.ts'),
        component: 'widget_helper.ts'
      },
      {
        customRoot: rootDir,
        customBaseDir: stateDir,
        skipRuntimeBus: true
      }
    );

    // 1. Failing verification MUST automatically roll back original file bytes
    const failedPatch = await applyEngineeringPatchForIncident({
      incidentId: inc.id,
      actor: 'engineering_agent',
      patchSummary: 'Broken patch attempt',
      filePatches: [
        {
          path: 'widget_helper.ts',
          content: 'export function greet(): string { return "bad_syntax"; }\n',
          summary: 'Test regression rollback'
        }
      ],
      customRoot: rootDir,
      customBaseDir: stateDir,
      verifier: {
        captureBaseline: () => ({ passed: true, errorCount: 0, summary: 'clean', checks: [] }),
        verifyPostChange: () => ({
          passed: false,
          errorCount: 1,
          summary: 'Unit test still failed after patch'
        })
      }
    });

    assert.equal(failedPatch.success, false);
    assert.equal(failedPatch.statusCode, 422);
    assert.equal(failedPatch.rolledBack, true);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), originalContent);
    assert.equal(
      getRecoveryIncidentById(inc.id, { customRoot: rootDir, customBaseDir: stateDir })?.status,
      'patch_reverted_on_failure'
    );

    // 2. Passing verification keeps patch and marks incident resolved
    const fixedContent = 'export function greet(): string { return "fixed"; }\n';
    const goodPatch = await applyEngineeringPatchForIncident({
      incidentId: inc.id,
      actor: 'engineering_agent',
      patchSummary: 'Verified fix for widget_helper',
      filePatches: [
        {
          path: 'widget_helper.ts',
          content: fixedContent,
          summary: 'Return verified value'
        }
      ],
      customRoot: rootDir,
      customBaseDir: stateDir,
      verifier: {
        captureBaseline: () => ({ passed: true, errorCount: 0, summary: 'clean', checks: [] }),
        verifyPostChange: () => ({
          passed: true,
          errorCount: 0,
          summary: 'All widget_helper checks passed'
        })
      }
    });

    assert.equal(goodPatch.success, true);
    assert.equal(goodPatch.statusCode, 200);
    assert.equal(goodPatch.verified, true);
    assert.equal(goodPatch.rolledBack, false);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), fixedContent);
    const reloaded = getRecoveryIncidentById(inc.id, { customRoot: rootDir, customBaseDir: stateDir });
    assert.equal(reloaded?.status, 'patch_verified_applied');
    assert.equal(reloaded?.patchHistory.length, 2);
  });

  it('enforces Bearer token auth on /api/bridge/v1/incidents routes', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/bridge/v1', createLaruaBridgeRouter());

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}/api/bridge/v1`;

    try {
      const unauthRes = await fetch(`${baseUrl}/incidents`);
      assert.equal(unauthRes.status, 401);

      const tokens = loadOrCreateBridgeTokens();
      const inspectTok = tokens.find((t) => t.role === 'INSPECT' || t.role === 'ADMINISTER')!;
      const authRes = await fetch(`${baseUrl}/incidents`, {
        headers: { Authorization: `Bearer ${inspectTok.token}` }
      });
      assert.equal(authRes.status, 200);
      const body = await authRes.json();
      assert.equal(body.success, true);
      assert.ok(Array.isArray(body.incidents));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
