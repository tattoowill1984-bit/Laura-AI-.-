import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.NODE_ENV = 'test';

import {
  createAuthenticatedSession,
  validateSession,
  revokeSession,
  clearInMemorySessionsForTesting,
  getOwnerAuthStatus,
  claimOwnerPasscode,
  verifyOwnerPasscode,
  isTrustedDevWorkspaceRequest
} from '../owner_auth.js';
import { isAuthorizedCaller } from '../server.js';
import {
  isSensitiveTarget,
  APPROVED_COMMAND_REGISTRY,
  dispatchChatAutonomyTool
} from '../larua_control_bridge.js';

describe('Owner Persistent Sessions & First-Run Passcode Claim', () => {
  let tempDir: string;
  let origSessionsFile: string | undefined;
  let origOwnerAuthFile: string | undefined;
  let origEnvPasscode: string | undefined;
  let origNodeEnv: string | undefined;
  let origAppUrl: string | undefined;
  let origKService: string | undefined;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-owner-auth-test-'));
    origSessionsFile = process.env.LARUA_SESSIONS_FILE;
    origOwnerAuthFile = process.env.LARUA_OWNER_AUTH_FILE;
    origEnvPasscode = process.env.LARUA_OWNER_PASSCODE;
    origNodeEnv = process.env.NODE_ENV;
    origAppUrl = process.env.APP_URL;
    origKService = process.env.K_SERVICE;
  });

  beforeEach(() => {
    clearInMemorySessionsForTesting();
    process.env.LARUA_SESSIONS_FILE = path.join(tempDir, `sessions_${Date.now()}_${Math.random().toString(16).slice(2)}.json`);
    process.env.LARUA_OWNER_AUTH_FILE = path.join(tempDir, `owner_${Date.now()}_${Math.random().toString(16).slice(2)}.json`);
    delete process.env.LARUA_OWNER_PASSCODE;
    process.env.NODE_ENV = origNodeEnv || 'test';
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    if (origKService !== undefined) process.env.K_SERVICE = origKService;
    else delete process.env.K_SERVICE;
  });

  after(() => {
    clearInMemorySessionsForTesting();
    if (origSessionsFile !== undefined) process.env.LARUA_SESSIONS_FILE = origSessionsFile;
    else delete process.env.LARUA_SESSIONS_FILE;
    if (origOwnerAuthFile !== undefined) process.env.LARUA_OWNER_AUTH_FILE = origOwnerAuthFile;
    else delete process.env.LARUA_OWNER_AUTH_FILE;
    if (origEnvPasscode !== undefined) process.env.LARUA_OWNER_PASSCODE = origEnvPasscode;
    else delete process.env.LARUA_OWNER_PASSCODE;
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
    else delete process.env.NODE_ENV;
    if (origAppUrl !== undefined) process.env.APP_URL = origAppUrl;
    else delete process.env.APP_URL;
    if (origKService !== undefined) process.env.K_SERVICE = origKService;
    else delete process.env.K_SERVICE;
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it('1. Marks owner_auth.json and owner_sessions.json as sensitive targets', () => {
    assert.equal(isSensitiveTarget('.sovereign_state/owner_auth.json'), true);
    assert.equal(isSensitiveTarget('.sovereign_state/owner_sessions.json'), true);
    assert.equal(isSensitiveTarget('owner_auth.json'), true);
    assert.equal(isSensitiveTarget('owner_sessions.json'), true);
  });

  it('2. Persisted sessions survive simulated server restart (clearing in-memory map) and store only hashes on disk', () => {
    const sess = createAuthenticatedSession('ADMINISTER');
    assert.ok(sess.id.startsWith('larua_sess_'));

    const diskRaw = fs.readFileSync(process.env.LARUA_SESSIONS_FILE!, 'utf8');
    assert.equal(diskRaw.includes(sess.id), false, 'Raw session token must never be stored in plaintext on disk');

    clearInMemorySessionsForTesting();

    const reloaded = validateSession(sess.id);
    assert.ok(reloaded, 'Session must validate after simulated server restart');
    assert.equal(reloaded?.role, 'ADMINISTER');

    assert.equal(revokeSession(sess.id), true);
    clearInMemorySessionsForTesting();
    assert.equal(validateSession(sess.id), null, 'Revoked session must stay invalid after restart');
  });

  it('3. First-run owner claim hashes passcode via scrypt, locks after claim, and verifies correctly', () => {
    const initial = getOwnerAuthStatus();
    assert.equal(initial.needsFirstRunClaim, true);
    assert.equal(initial.ownerClaimed, false);

    const tooShort = claimOwnerPasscode('123');
    assert.equal(tooShort.ok, false);
    assert.equal(tooShort.status, 400);

    const claimed = claimOwnerPasscode('my-secret-owner-pass');
    assert.equal(claimed.ok, true);

    const afterClaim = getOwnerAuthStatus();
    assert.equal(afterClaim.needsFirstRunClaim, false);
    assert.equal(afterClaim.ownerClaimed, true);

    const authDiskRaw = fs.readFileSync(process.env.LARUA_OWNER_AUTH_FILE!, 'utf8');
    assert.equal(authDiskRaw.includes('my-secret-owner-pass'), false);
    assert.ok(authDiskRaw.includes('"scrypt"'));

    const secondClaim = claimOwnerPasscode('attacker-passcode');
    assert.equal(secondClaim.ok, false);
    assert.equal(secondClaim.status, 409);
    assert.equal(secondClaim.error, 'ALREADY_CLAIMED');

    assert.equal(verifyOwnerPasscode('my-secret-owner-pass'), true);
    assert.equal(verifyOwnerPasscode('wrong-passcode'), false);
  });

  it('4. Configured LARUA_OWNER_PASSCODE overrides claimed hash and disables first-run claim', () => {
    const claimed = claimOwnerPasscode('claimed-local-pass');
    assert.equal(claimed.ok, true);

    process.env.LARUA_OWNER_PASSCODE = 'env-override-passcode';
    const status = getOwnerAuthStatus();
    assert.equal(status.envPasscodeConfigured, true);
    assert.equal(status.needsFirstRunClaim, false);

    assert.equal(verifyOwnerPasscode('claimed-local-pass'), false, 'Env passcode must override claimed hash');
    assert.equal(verifyOwnerPasscode('env-override-passcode'), true);
  });

  it('5. Cookie-authenticated mutations require X-Requested-With or same-origin Origin header (CSRF guard)', () => {
    const sess = createAuthenticatedSession('ADMINISTER');

    const csrfPostReq: any = {
      method: 'POST',
      headers: {
        cookie: `larua_session=${sess.id}`,
        host: 'larua.example.com',
        origin: 'https://evil.attacker.test'
      }
    };
    assert.equal(isAuthorizedCaller(csrfPostReq, 'OPERATE'), false);

    const uiPostReq: any = {
      method: 'POST',
      headers: {
        cookie: `larua_session=${sess.id}`,
        host: 'larua.example.com',
        'x-requested-with': 'LaruaUI'
      }
    };
    assert.equal(isAuthorizedCaller(uiPostReq, 'ADMINISTER'), true);

    const sameOriginPostReq: any = {
      method: 'POST',
      headers: {
        cookie: `larua_session=${sess.id}`,
        host: 'larua.example.com',
        origin: 'https://larua.example.com'
      }
    };
    assert.equal(isAuthorizedCaller(sameOriginPostReq, 'ADMINISTER'), true);

    const getReq: any = {
      method: 'GET',
      headers: {
        cookie: `larua_session=${sess.id}`
      }
    };
    assert.equal(isAuthorizedCaller(getReq, 'INSPECT'), true);
  });

  it('6. Dev-workspace auto-connect strictly permits only ais-dev/local UI in development and rejects ais-pre/test/prod/external', () => {
    const devHost = 'ais-dev-example123.us-west1.run.app';
    process.env.APP_URL = `https://${devHost}`;
    process.env.K_SERVICE = 'ais-dev-example123';

    // Rejected in test mode
    process.env.NODE_ENV = 'test';
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: devHost, 'x-requested-with': 'LaruaUI' }
      }),
      false
    );

    // Rejected in production mode
    process.env.NODE_ENV = 'production';
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: devHost, 'x-requested-with': 'LaruaUI' }
      }),
      false
    );

    // Allowed in development mode for matching ais-dev UI host + X-Requested-With: LaruaUI
    process.env.NODE_ENV = 'development';
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: devHost, 'x-requested-with': 'LaruaUI', origin: `https://${devHost}` }
      }),
      true
    );

    // Rejected without LaruaUI header or with mismatched Origin
    assert.equal(isTrustedDevWorkspaceRequest({ headers: { host: devHost } }), false);
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: devHost, 'x-requested-with': 'LaruaUI', origin: 'https://evil.example.com' }
      }),
      false
    );

    // Rejected for shared ais-pre-* host or K_SERVICE=ais-pre-*
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: 'ais-pre-example123.us-west1.run.app', 'x-requested-with': 'LaruaUI' }
      }),
      false
    );
    process.env.K_SERVICE = 'ais-pre-example123';
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: devHost, 'x-requested-with': 'LaruaUI' }
      }),
      false
    );
    process.env.K_SERVICE = 'ais-dev-example123';

    // Rejected if manual sign-out cookie is active
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: devHost, 'x-requested-with': 'LaruaUI', cookie: 'larua_manual_signout=1' }
      }),
      false
    );

    // Owner on trusted ais-dev workspace still auto-connects even when LARUA_OWNER_PASSCODE is set for external/shared access
    process.env.LARUA_OWNER_PASSCODE = 'locked-passcode';
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: devHost, 'x-requested-with': 'LaruaUI' }
      }),
      true
    );
    // Shared ais-pre-* remains strictly blocked even with LARUA_OWNER_PASSCODE set
    assert.equal(
      isTrustedDevWorkspaceRequest({
        headers: { host: 'ais-pre-example123.us-west1.run.app', 'x-requested-with': 'LaruaUI' }
      }),
      false
    );

    // isAuthorizedCaller itself must still reject anonymous callers even in dev
    delete process.env.LARUA_OWNER_PASSCODE;
    assert.equal(
      isAuthorizedCaller({ headers: { host: devHost, 'x-requested-with': 'LaruaUI' } } as any, 'INSPECT'),
      false
    );
  });

  it('7. Expanded APPROVED_COMMAND_REGISTRY includes safe workspace commands and env-check hides secret values', async () => {
    assert.ok(APPROVED_COMMAND_REGISTRY['git-diff']);
    assert.ok(APPROVED_COMMAND_REGISTRY['git-log']);
    assert.ok(APPROVED_COMMAND_REGISTRY['typecheck']);
    assert.ok(APPROVED_COMMAND_REGISTRY['env-check']);

    const sentinelSecret = 'AIzaSyFakeSecretSentinelValueDoNotLeak123';
    const prevGem = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = sentinelSecret;
    try {
      const res = await dispatchChatAutonomyTool('larua_run_command', { command: 'env-check' });
      assert.equal(res.success, true);
      assert.equal(res.data.exitCode, 0);
      assert.equal(res.data.stdout.includes(sentinelSecret), false, 'env-check must never print actual secret values');
      const parsed = JSON.parse(res.data.stdout.trim());
      assert.equal(parsed.hasGeminiKey, true);
    } finally {
      if (prevGem !== undefined) process.env.GEMINI_API_KEY = prevGem;
      else delete process.env.GEMINI_API_KEY;
    }
  });
});
