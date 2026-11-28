/**
 * tests/security_remediation.test.ts
 *
 * Dedicated verification test suite for Phase 2 & Phase 3 remediations:
 * - CRIT-01: Hardened Backup Restoration & Manifest Authenticity
 * - CRIT-02: Containment State Persistence Across Restarts & Self-Healing Governance
 * - CRIT-03: Real Authenticated Credentials & Session Enforcement (No Header Forgery)
 * - HIGH-01/02: In-place Encryption Detection & Single-Directory Mass Deletion Trips
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

import {
  calculateShannonEntropy,
  getDefenseState,
  transitionDefenseState,
  triggerContainment,
  resetDefenseStateToVerifiedNormal,
  evaluateProposedFileOperation,
  recordHardenedBackup,
  verifyHardenedBackup,
  savePersistedDefenseState,
  loadPersistedDefenseState,
  stageRestoreFile,
  computeBackupHMAC,
  initializeCanarySentinel
} from '../ransomware_defense_engine.js';

import {
  safelyAdministerWorkspaceFile,
  safelyRestoreWorkspaceFile,
  loadOrCreateBridgeTokens,
  authenticateToken
} from '../larua_control_bridge.js';

import {
  selfHealCycle,
  getSelfState,
  saveSelfState
} from '../sovereign_spine.js';

import {
  createAuthenticatedSession,
  validateSession,
  isAuthorizedCaller
} from '../server.js';

describe('CRIT-03: Authentication Boundary Challenge & Verification', () => {
  it('1. Rejects request with forged x-confirm-action: true without valid token/session', () => {
    const fakeReq: any = {
      headers: {
        'x-confirm-action': 'true',
        'content-type': 'application/json'
      }
    };
    const authorized = isAuthorizedCaller(fakeReq, 'OPERATE');
    assert.equal(authorized, false, 'Forged x-confirm-action must not authorize');
  });

  it('2. Rejects request with forged x-confirm-destructive: true without valid token/session', () => {
    const fakeReq: any = {
      headers: {
        'x-confirm-destructive': 'true'
      }
    };
    const authorized = isAuthorizedCaller(fakeReq, 'ADMINISTER');
    assert.equal(authorized, false, 'Forged x-confirm-destructive must not authorize');
  });

  it('3. Rejects request with forged x-larua-client: web-ui or sec-fetch-site: same-origin', () => {
    const fakeReq: any = {
      headers: {
        'x-larua-client': 'web-ui',
        'sec-fetch-site': 'same-origin'
      }
    };
    const authorized = isAuthorizedCaller(fakeReq, 'OPERATE');
    assert.equal(authorized, false, 'Forged client identification headers must not authorize');
  });

  it('4. Rejects invalid bridge token', () => {
    const fakeReq: any = {
      headers: {
        authorization: 'Bearer larua_oper_invalid_token_1234567890'
      }
    };
    const authorized = isAuthorizedCaller(fakeReq, 'OPERATE');
    assert.equal(authorized, false, 'Invalid bridge token must not authorize');
  });

  it('5. Accepts valid provisioned bridge token with appropriate role', () => {
    const tokens = loadOrCreateBridgeTokens();
    const operToken = tokens.find(t => t.role === 'OPERATE')?.token;
    assert.ok(operToken, 'Operator token should exist');

    const validReq: any = {
      headers: {
        authorization: `Bearer ${operToken}`
      }
    };
    assert.equal(isAuthorizedCaller(validReq, 'OPERATE'), true, 'Valid operator token should authorize OPERATE');
    assert.equal(isAuthorizedCaller(validReq, 'INSPECT'), true, 'Valid operator token should authorize INSPECT');
    assert.equal(isAuthorizedCaller(validReq, 'ADMINISTER'), false, 'Operator token must NOT authorize ADMINISTER');
  });

  it('6. Accepts valid authenticated session token in x-larua-session', () => {
    const session = createAuthenticatedSession('OPERATE');
    const validReq: any = {
      headers: {
        'x-larua-session': session.id
      }
    };
    assert.equal(isAuthorizedCaller(validReq, 'OPERATE'), true, 'Valid session should authorize OPERATE');
    assert.equal(isAuthorizedCaller(validReq, 'ADMINISTER'), false, 'OPERATE session must not authorize ADMINISTER');
  });

  it('7. Rejects expired session token', () => {
    const expiredSession = createAuthenticatedSession('OPERATE', -1000); // Expired 1 second ago
    const req: any = {
      headers: {
        'x-larua-session': expiredSession.id
      }
    };
    assert.equal(isAuthorizedCaller(req, 'OPERATE'), false, 'Expired session must not authorize');
  });
});

describe('CRIT-01: Hardened Backup Restoration & Manifest Verification', () => {
  let tempBase: string;
  let workspaceRoot: string;
  let storageRoot: string;

  before(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-test-crit01-'));
    workspaceRoot = path.join(tempBase, 'workspace');
    storageRoot = path.join(workspaceRoot, '.sovereign_state');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(storageRoot, { recursive: true });
    fs.mkdirSync(path.join(storageRoot, 'bridge_backups'), { recursive: true });
    fs.mkdirSync(path.join(storageRoot, 'canaries'), { recursive: true });
    fs.mkdirSync(path.join(storageRoot, 'staging_restore'), { recursive: true });
    initializeCanarySentinel(storageRoot);
  });

  after(() => {
    try {
      fs.rmSync(tempBase, { recursive: true, force: true });
    } catch {}
  });

  beforeEach(() => {
    resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN', { customStoragePath: storageRoot });
  });

  it('1. Legitimate file change creates authenticated backup and restores accurately', () => {
    const filePath = 'hello.txt';
    const originalContent = 'Hello World - Original Content';
    fs.writeFileSync(path.join(workspaceRoot, filePath), originalContent, 'utf8');

    // Administer modification
    const modResult = safelyAdministerWorkspaceFile({
      target: filePath,
      content: 'Hello World - Modified Content',
      customRoot: workspaceRoot
    });
    assert.equal(modResult.success, true);
    assert.ok(modResult.backupId);

    // Restore modification
    const restoreResult = safelyRestoreWorkspaceFile(modResult.backupId, workspaceRoot);
    assert.equal(restoreResult.success, true);
    const restoredContent = fs.readFileSync(path.join(workspaceRoot, filePath), 'utf8');
    assert.equal(restoredContent, originalContent, 'Restored content should match original');
  });

  it('2. Restore is rejected when backupId has no recorded manifest entry', () => {
    // Write fake unrecorded backup file directly to disk
    const fakeBackupId = 'bk_unregistered_' + Date.now();
    const fakeBackupPath = path.join(storageRoot, 'bridge_backups', `${fakeBackupId}.json`);
    fs.writeFileSync(fakeBackupPath, JSON.stringify({
      backupId: fakeBackupId,
      targetPath: 'fake.txt',
      originalContent: 'pwned',
      originalSha256: crypto.createHash('sha256').update('pwned').digest('hex'),
      isNewFile: false,
      timestamp: new Date().toISOString()
    }));

    const result = safelyRestoreWorkspaceFile(fakeBackupId, workspaceRoot);
    assert.equal(result.success, false);
    assert.ok(result.error?.includes('Backup integrity verification failed') || result.error?.includes('no recorded cryptographic manifest entry'));
  });

  it('3. Restore is rejected when manifest HMAC is altered/tampered', () => {
    const filePath = 'tamper_test.txt';
    fs.writeFileSync(path.join(workspaceRoot, filePath), 'Original before tamper', 'utf8');
    const mod = safelyAdministerWorkspaceFile({
      target: filePath,
      content: 'Modified version',
      customRoot: workspaceRoot
    });
    assert.ok(mod.backupId);

    // Tamper with manifest HMAC
    const manifestPath = path.join(storageRoot, 'backup_manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest[mod.backupId].manifestHmac = '0000000000000000000000000000000000000000000000000000000000000000';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const result = safelyRestoreWorkspaceFile(mod.backupId, workspaceRoot);
    assert.equal(result.success, false);
    assert.ok(result.error?.includes('Tampered manifest HMAC') || result.error?.includes('Backup integrity verification failed'));
  });

  it('4. Restore is rejected when physical backup payload content is altered on disk', () => {
    const filePath = 'payload_tamper.txt';
    fs.writeFileSync(path.join(workspaceRoot, filePath), 'Initial content', 'utf8');
    const mod = safelyAdministerWorkspaceFile({
      target: filePath,
      content: 'Second version',
      customRoot: workspaceRoot
    });
    assert.ok(mod.backupId);

    // Alter physical backup payload content
    const backupFilePath = path.join(storageRoot, 'bridge_backups', `${mod.backupId}.json`);
    const backupObj = JSON.parse(fs.readFileSync(backupFilePath, 'utf8'));
    backupObj.originalContent = 'TAMPERED MALICIOUS CONTENT';
    fs.writeFileSync(backupFilePath, JSON.stringify(backupObj, null, 2), 'utf8');

    const result = safelyRestoreWorkspaceFile(mod.backupId, workspaceRoot);
    assert.equal(result.success, false);
    assert.ok(result.error?.includes('Integrity failure') || result.error?.includes('Backup integrity verification failed'));
  });

  it('5. Restore is blocked when active containment is engaged', () => {
    const filePath = 'containment_restore.txt';
    fs.writeFileSync(path.join(workspaceRoot, filePath), 'Valid content', 'utf8');
    const mod = safelyAdministerWorkspaceFile({
      target: filePath,
      content: 'Modified',
      customRoot: workspaceRoot
    });
    assert.ok(mod.backupId);

    // Engage containment
    triggerContainment('Testing containment blockage on restore', ['TEST_SIGNAL'], storageRoot);

    const result = safelyRestoreWorkspaceFile(mod.backupId, workspaceRoot);
    assert.equal(result.success, false);
    assert.ok(result.error?.includes('DEFENSE_CONTAINMENT_ACTIVE'), 'Restore must be blocked during active containment');
  });
});

describe('CRIT-02: Containment Persistence Across Restarts & Routine Self-Healing', () => {
  let tempBase: string;
  let storageRoot: string;

  before(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-test-crit02-'));
    storageRoot = path.join(tempBase, '.sovereign_state');
    fs.mkdirSync(storageRoot, { recursive: true });
    fs.mkdirSync(path.join(storageRoot, 'defense'), { recursive: true });
    fs.mkdirSync(path.join(storageRoot, 'canaries'), { recursive: true });
    initializeCanarySentinel(storageRoot);
  });

  after(() => {
    try {
      fs.rmSync(tempBase, { recursive: true, force: true });
    } catch {}
    resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');
  });

  beforeEach(() => {
    resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN', { customStoragePath: storageRoot });
  });

  it('1. Active containment state is persisted to disk and survives simulated process restart', () => {
    triggerContainment('Simulated attack before restart', ['SUSPICIOUS_ENCRYPTION'], storageRoot);
    const stateBefore = getDefenseState(storageRoot);
    assert.equal(stateBefore.state, 'CONTAINMENT');
    assert.equal(stateBefore.containmentActive, true);

    // Simulate process restart by reloading persisted defense state from disk
    const stateAfterReload = loadPersistedDefenseState(storageRoot);
    assert.equal(stateAfterReload.state, 'CONTAINMENT', 'State after restart must remain CONTAINMENT');
    assert.equal(stateAfterReload.containmentActive, true, 'Containment must remain active after restart');
  });

  it('2. Corrupted or malformed defense_state.json fails closed into CONTAINMENT', () => {
    const stateFile = path.join(storageRoot, 'defense', 'defense_state.json');
    // Write malformed JSON
    fs.writeFileSync(stateFile, '{ corrupt_json: [invalid', 'utf8');

    const state = loadPersistedDefenseState(storageRoot);
    assert.equal(state.state, 'CONTAINMENT', 'Corrupt state file must fail closed into CONTAINMENT');
    assert.equal(state.containmentActive, true);
    assert.ok(state.stateReason.includes('PERSISTENCE_INTEGRITY_FAILURE'));
  });

  it('3. Routine selfHealCycle cannot overwrite CRITICAL_HALT posture during active containment', () => {
    // Set CRITICAL_HALT posture
    const selfState = getSelfState();
    selfState.posture = 'CRITICAL_HALT';
    saveSelfState(selfState);

    // Trigger containment
    triggerContainment('Incident active', ['ATTACK_ACTIVE'], storageRoot);

    // Execute routine selfHealCycle
    const healedState = selfHealCycle();
    assert.equal(healedState.posture, 'CRITICAL_HALT', 'Self-healing must NOT overwrite CRITICAL_HALT during incident');
  });

  it('4. Routine selfHealCycle sets OPTIMAL posture when no security incident is active', () => {
    resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN', { customStoragePath: storageRoot });
    const selfState = getSelfState();
    selfState.posture = 'RECOVERED';
    saveSelfState(selfState);

    const healedState = selfHealCycle();
    assert.equal(healedState.posture, 'OPTIMAL', 'Routine self-healing should set OPTIMAL when nominal');
  });

  it('5. Operator reset requires ADMINISTER role and CONFIRM_VERIFIED_CLEAN token', () => {
    triggerContainment('Emergency test', ['MANUAL_CONTAIN'], storageRoot);

    // Attempt reset without ADMINISTER role
    const failedRoleReset = resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN', {
      customStoragePath: storageRoot,
      operatorRole: 'OPERATE'
    });
    assert.equal(failedRoleReset.success, false, 'OPERATE role cannot reset containment');

    // Attempt reset with invalid token
    const failedTokenReset = resetDefenseStateToVerifiedNormal('INVALID_CONFIRMATION', {
      customStoragePath: storageRoot,
      operatorRole: 'ADMINISTER'
    });
    assert.equal(failedTokenReset.success, false, 'Invalid token cannot reset containment');

    // Authorized reset
    const successReset = resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN', {
      customStoragePath: storageRoot,
      operatorRole: 'ADMINISTER',
      operatorIdentity: 'lead_secops'
    });
    assert.equal(successReset.success, true);
    assert.equal(successReset.info.state, 'NORMAL');
  });
});

describe('Phase 3: Behavioral Detection Hardening & Benign False Positive Checks', () => {
  afterEach(() => {
    resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');
  });

  it('1. Detects in-place encryption on source file (.ts) with high entropy', () => {
    // Generate pseudo-encrypted high entropy payload (~7.9 bits/byte)
    const highEntropyBytes = crypto.randomBytes(4096);
    const evalResult = evaluateProposedFileOperation({
      operation: 'write',
      targetPath: 'src/core/controller.ts',
      content: highEntropyBytes
    });

    assert.equal(evalResult.approved, false, 'In-place high entropy write to .ts must be blocked');
    assert.equal(evalResult.triggerContainment, true);
    assert.ok(evalResult.reason?.includes('In-place encryption detected'));
  });

  it('2. Detects rapid mass deletion burst in a single directory', () => {
    for (let i = 1; i <= 4; i++) {
      evaluateProposedFileOperation({
        operation: 'delete',
        targetPath: `src/file_${i}.ts`
      });
    }

    // 5th deletion in window triggers containment
    const fifth = evaluateProposedFileOperation({
      operation: 'delete',
      targetPath: 'src/file_5.ts'
    });

    assert.equal(fifth.approved, false);
    assert.equal(fifth.triggerContainment, true);
    assert.ok(fifth.reason?.includes('mass deletion burst'));
  });

  it('3. Benign build outputs and compressed media assets do not trigger false positives', () => {
    const highEntropyBinary = crypto.randomBytes(4096);

    // Build artifact in dist/
    const distResult = evaluateProposedFileOperation({
      operation: 'write',
      targetPath: 'dist/assets/index-Bx19a.js',
      content: highEntropyBinary
    });
    assert.equal(distResult.approved, true, 'dist/ files should be exempt from false alarms');

    // Image file .png
    const pngResult = evaluateProposedFileOperation({
      operation: 'write',
      targetPath: 'public/hero_banner.png',
      content: highEntropyBinary
    });
    assert.equal(pngResult.approved, true, 'Binary image assets should not trigger in-place encryption alerts');
  });
});
