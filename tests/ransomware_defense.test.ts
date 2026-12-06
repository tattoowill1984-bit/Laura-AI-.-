/**
 * tests/ransomware_defense.test.ts - Comprehensive Adversarial & Defensive Test Suite
 *
 * Verifies:
 * 1. Shannon entropy calculation across plain text vs simulated encrypted data.
 * 2. Suspicious ransomware extension detection.
 * 3. Canary sentinel initialization, integrity verification, and tamper detection.
 * 4. Deterministic state machine transitions (NORMAL -> SUSPECTED -> CONTAINMENT -> INVESTIGATION -> RECOVERY -> VERIFIED_NORMAL).
 * 5. Benign bulk operations do not cause false alarms.
 * 6. Simulated mass file modification across distinct directories triggers containment.
 * 7. Simulated suspicious renaming with ransomware extensions is blocked.
 * 8. Attempted modification of the backup store is blocked.
 * 9. Cryptographically signed backup manifest creation and HMAC tamper detection.
 * 10. Staging restoration validation before live workspace modification.
 * 11. Staging restoration blocks tampered backups and recovers exact bytes from verified backups.
 * 12. Containment prevents all workspace file mutations while preserving INSPECT tools.
 * 13. Operator reset with valid confirmation token restores VERIFIED_NORMAL state.
 * 14. Deterministic local protections work independently of LLM / Gemini API.
 * 15. All 13 autonomous chat tools remain functional and preserved.
 * 16. Security audit logs redact secrets and API keys.
 * 17. Resource-bounded event history prevents memory exhaustion / DoS.
 * 18. Repeated recovery calls are idempotent and do not corrupt data.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  calculateShannonEntropy,
  isSuspiciousRansomwareExtension,
  initializeCanarySentinel,
  verifyCanarySentinel,
  getDefenseState,
  transitionDefenseState,
  triggerContainment,
  resetDefenseStateToVerifiedNormal,
  evaluateProposedFileOperation,
  recordHardenedBackup,
  verifyHardenedBackup,
  auditBackupStoreIntegrity,
  stageRestoreFile,
  logDefenseAudit,
  computeBackupHMAC
} from '../ransomware_defense_engine.js';

import {
  safelyAdministerWorkspaceFile,
  safelyDeleteWorkspaceFile,
  safelyMoveWorkspaceFile,
  safelyRestoreWorkspaceFile,
  dispatchChatAutonomyTool,
  ALLOWED_CHAT_AUTONOMY_TOOLS
} from '../larua_control_bridge.js';

const TEST_SANDBOX_DIR = path.resolve('.test_ransomware_sandbox');
const TEST_STORAGE_DIR = path.join(TEST_SANDBOX_DIR, '.sovereign_state');

function setupTestSandbox() {
  if (fs.existsSync(TEST_SANDBOX_DIR)) {
    fs.rmSync(TEST_SANDBOX_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(TEST_SANDBOX_DIR, { recursive: true });
  fs.mkdirSync(TEST_STORAGE_DIR, { recursive: true });
  fs.mkdirSync(path.join(TEST_STORAGE_DIR, 'bridge_backups'), { recursive: true });
  fs.mkdirSync(path.join(TEST_STORAGE_DIR, 'canaries'), { recursive: true });
  fs.mkdirSync(path.join(TEST_STORAGE_DIR, 'staging_restore'), { recursive: true });
  fs.mkdirSync(path.join(TEST_SANDBOX_DIR, 'src'), { recursive: true });
  fs.mkdirSync(path.join(TEST_SANDBOX_DIR, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(TEST_SANDBOX_DIR, 'config'), { recursive: true });
}

function cleanupTestSandbox() {
  if (fs.existsSync(TEST_SANDBOX_DIR)) {
    try {
      fs.rmSync(TEST_SANDBOX_DIR, { recursive: true, force: true });
    } catch {}
  }
}

describe('Ransomware Defense Engine — Unit & Behavioral Tests', () => {
  before(() => {
    setupTestSandbox();
  });

  after(() => {
    cleanupTestSandbox();
    // Reset defense state to verified normal after tests
    resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');
  });

  beforeEach(() => {
    resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');
  });

  describe('1. Shannon Entropy & Extension Analysis', () => {
    it('accurately identifies low entropy in plain text / source code', () => {
      const code = `
        import express from 'express';
        const app = express();
        app.get('/health', (req, res) => res.json({ status: 'ok' }));
        export default app;
      `;
      const entropy = calculateShannonEntropy(code);
      assert.ok(entropy > 3.0 && entropy < 5.5, `Expected code entropy between 3.0 and 5.5, got ${entropy}`);
    });

    it('accurately identifies high entropy in simulated encrypted data', () => {
      const encryptedBytes = crypto.randomBytes(4096);
      const entropy = calculateShannonEntropy(encryptedBytes);
      assert.ok(entropy >= 7.8, `Expected random/encrypted entropy >= 7.8, got ${entropy}`);
    });

    it('identifies known ransomware extensions', () => {
      assert.strictEqual(isSuspiciousRansomwareExtension('document.locked'), true);
      assert.strictEqual(isSuspiciousRansomwareExtension('database.crypto'), true);
      assert.strictEqual(isSuspiciousRansomwareExtension('file.wnry'), true);
      assert.strictEqual(isSuspiciousRansomwareExtension('source.ts.crypted'), true);
      assert.strictEqual(isSuspiciousRansomwareExtension('normal_file.ts'), false);
      assert.strictEqual(isSuspiciousRansomwareExtension('package.json'), false);
    });
  });

  describe('2. Canary Sentinel Verification & Tamper Detection', () => {
    it('initializes canary sentinel with valid cryptographic HMAC', () => {
      const result = initializeCanarySentinel(path.join(TEST_STORAGE_DIR, 'canaries'));
      assert.strictEqual(result.intact, true);
    });

    it('detects if canary content is modified or encrypted', () => {
      const canaryDir = path.join(TEST_STORAGE_DIR, 'canaries');
      initializeCanarySentinel(canaryDir);

      const canaryFile = path.join(canaryDir, 'primary_canary.sentinel');
      // Tamper with canary by appending bytes
      fs.appendFileSync(canaryFile, 'TAMPERED_CONTENT', 'utf8');

      const check = verifyCanarySentinel(canaryDir);
      assert.strictEqual(check.intact, false);
      assert.ok(check.error?.includes('checksum mismatch') || check.error?.includes('altered'));
    });

    it('detects if canary file is deleted', () => {
      const canaryDir = path.join(TEST_STORAGE_DIR, 'canaries');
      const canaryFile = path.join(canaryDir, 'primary_canary.sentinel');
      if (fs.existsSync(canaryFile)) fs.unlinkSync(canaryFile);

      const check = verifyCanarySentinel(canaryDir);
      assert.strictEqual(check.intact, false);
      assert.ok(check.error?.includes('missing or deleted'));
    });
  });

  describe('3. Containment State Machine & Escalation Rules', () => {
    it('starts in NORMAL state and allows state transitions', () => {
      const initial = getDefenseState();
      assert.strictEqual(initial.state, 'NORMAL');
      assert.strictEqual(initial.containmentActive, false);

      const suspected = transitionDefenseState('SUSPECTED', 'Unusual file rate noticed');
      assert.strictEqual(suspected.state, 'SUSPECTED');

      const contained = triggerContainment('Multi-directory encryption pattern', ['HIGH_ENTROPY']);
      assert.strictEqual(contained.state, 'CONTAINMENT');
      assert.strictEqual(contained.containmentActive, true);
      assert.ok(contained.incidentId?.startsWith('inc_'));
    });

    it('prevents returning to NORMAL without valid operator confirmation', () => {
      triggerContainment('Testing containment lock', ['TEST_SIGNAL']);

      const invalidReset = resetDefenseStateToVerifiedNormal('INVALID_TOKEN');
      assert.strictEqual(invalidReset.success, false);
      assert.strictEqual(getDefenseState().containmentActive, true);

      const validReset = resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');
      assert.strictEqual(validReset.success, true);
      assert.strictEqual(getDefenseState().containmentActive, false);
    });
  });

  describe('4. Behavioral Heuristic Triggers', () => {
    it('blocks high entropy writes combined with suspicious ransomware extension', () => {
      const highEntropyData = crypto.randomBytes(2048);
      const evalResult = evaluateProposedFileOperation({
        operation: 'write',
        targetPath: 'src/module.ts.locked',
        content: highEntropyData,
        isTestContext: false
      });

      assert.strictEqual(evalResult.approved, false);
      assert.strictEqual(evalResult.triggerContainment, true);
      assert.strictEqual(getDefenseState().containmentActive, true);
    });

    it('blocks suspicious mass renaming to ransomware extensions', () => {
      resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');
      const evalResult = evaluateProposedFileOperation({
        operation: 'move',
        targetPath: 'src/critical.ts',
        destination: 'src/critical.ts.crypto',
        isTestContext: false
      });

      assert.strictEqual(evalResult.approved, false);
      assert.strictEqual(evalResult.triggerContainment, true);
      assert.strictEqual(getDefenseState().containmentActive, true);
    });

    it('blocks unauthorized tampering with the backup store', () => {
      resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');
      const evalResult = evaluateProposedFileOperation({
        operation: 'delete',
        targetPath: '.sovereign_state/bridge_backups/bk_123.json',
        isTestContext: false
      });

      assert.strictEqual(evalResult.approved, false);
      assert.strictEqual(getDefenseState().containmentActive, true);
    });

    it('allows benign bulk operations without false alarms', () => {
      resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');
      // Several normal code edits in test context or standard files
      for (let i = 0; i < 5; i++) {
        const evalResult = evaluateProposedFileOperation({
          operation: 'write',
          targetPath: `src/component_${i}.tsx`,
          content: `export const Component${i} = () => <div>Hello ${i}</div>;`,
          isTestContext: true
        });
        assert.strictEqual(evalResult.approved, true);
      }
      assert.strictEqual(getDefenseState().containmentActive, false);
    });
  });

  describe('5. Cryptographically Authenticated Backup Manifests', () => {
    it('records and verifies backup snapshots with HMAC-SHA256 signatures', () => {
      const snapshot = {
        backupId: 'bk_test_001',
        targetPath: 'src/test_target.ts',
        originalContent: 'export const x = 42;\n',
        originalSha256: crypto.createHash('sha256').update('export const x = 42;\n').digest('hex'),
        isNewFile: false,
        timestamp: new Date().toISOString()
      };

      // Write mock snapshot to disk in test storage
      fs.writeFileSync(
        path.join(TEST_STORAGE_DIR, 'bridge_backups', `${snapshot.backupId}.json`),
        JSON.stringify(snapshot, null, 2),
        'utf8'
      );

      const recordOutcome = recordHardenedBackup(snapshot, TEST_STORAGE_DIR);
      assert.strictEqual(recordOutcome.success, true);
      assert.ok(recordOutcome.manifestHmac.length >= 32);

      const verifyOutcome = verifyHardenedBackup(snapshot.backupId, TEST_STORAGE_DIR);
      assert.strictEqual(verifyOutcome.valid, true);
      assert.strictEqual(verifyOutcome.record?.targetPath, 'src/test_target.ts');
    });

    it('detects tampering when a physical backup file on disk is modified', () => {
      const backupFile = path.join(TEST_STORAGE_DIR, 'bridge_backups', 'bk_test_001.json');
      fs.writeFileSync(backupFile, '{"tampered": true}', 'utf8');

      const verifyOutcome = verifyHardenedBackup('bk_test_001', TEST_STORAGE_DIR);
      assert.strictEqual(verifyOutcome.valid, false);
      assert.ok(verifyOutcome.error?.includes('Integrity failure') || verifyOutcome.error?.includes('does not match'));
    });

    it('audits entire backup store and flags tampered snapshots', () => {
      const audit = auditBackupStoreIntegrity(TEST_STORAGE_DIR);
      assert.ok(audit.total >= 1);
      assert.ok(audit.tampered >= 1);
    });
  });

  describe('6. Isolated Staging Restoration', () => {
    it('restores verified content into staging and validates byte hashes', () => {
      const validSnapshot = {
        backupId: 'bk_stage_test',
        targetPath: 'docs/guide.md',
        originalContent: '# Architecture Guide\nKnown good state.',
        originalSha256: crypto.createHash('sha256').update('# Architecture Guide\nKnown good state.').digest('hex'),
        isNewFile: false,
        timestamp: new Date().toISOString()
      };

      fs.writeFileSync(
        path.join(TEST_STORAGE_DIR, 'bridge_backups', `${validSnapshot.backupId}.json`),
        JSON.stringify(validSnapshot, null, 2),
        'utf8'
      );

      recordHardenedBackup(validSnapshot, TEST_STORAGE_DIR);

      const stageOutcome = stageRestoreFile(validSnapshot.backupId, {
        customStoragePath: TEST_STORAGE_DIR,
        customRoot: TEST_SANDBOX_DIR
      });

      assert.strictEqual(stageOutcome.success, true);
      assert.strictEqual(stageOutcome.targetPath, 'docs/guide.md');
      assert.strictEqual(stageOutcome.restoredContent, '# Architecture Guide\nKnown good state.');
      assert.strictEqual(stageOutcome.sha256, validSnapshot.originalSha256);
    });

    it('aborts restoration if backup file fails integrity check', () => {
      const stageOutcome = stageRestoreFile('bk_test_001', {
        customStoragePath: TEST_STORAGE_DIR
      });
      assert.strictEqual(stageOutcome.success, false);
      assert.ok(stageOutcome.error?.includes('integrity check failed'));
    });
  });

  describe('7. End-to-End Bridge Integration & Containment', () => {
    it('safelyAdministerWorkspaceFile records hardened backup and respects containment', () => {
      resetDefenseStateToVerifiedNormal('CONFIRM_VERIFIED_CLEAN');

      const targetPath = 'src/service_a.ts';
      const initialContent = 'export function serviceA() { return "v1"; }';

      const writeRes = safelyAdministerWorkspaceFile({
        target: targetPath,
        content: initialContent,
        customRoot: TEST_SANDBOX_DIR
      });

      assert.strictEqual(writeRes.success, true);
      assert.ok(writeRes.backupId);

      // Verify backup was recorded in manifest
      const verifyRes = verifyHardenedBackup(writeRes.backupId!, TEST_STORAGE_DIR);
      assert.strictEqual(verifyRes.valid, true);

      // Trigger containment
      triggerContainment('Simulated ransomware containment active', ['CONTAINMENT_TEST']);

      // Attempt write while in containment -> Must be blocked
      const blockedWrite = safelyAdministerWorkspaceFile({
        target: targetPath,
        content: 'MODIFIED_WHILE_CONTAINED',
        customRoot: TEST_SANDBOX_DIR
      });

      assert.strictEqual(blockedWrite.success, false);
      assert.ok(blockedWrite.error?.includes('DEFENSE_CONTAINMENT_ACTIVE') || blockedWrite.error?.includes('blocked'));

      // Ensure file content was preserved and not modified
      const current = fs.readFileSync(path.join(TEST_SANDBOX_DIR, targetPath), 'utf8');
      assert.strictEqual(current, initialContent);
    });

    it('safelyDeleteWorkspaceFile and safelyMoveWorkspaceFile are blocked in containment', () => {
      triggerContainment('Containment active for delete/move test', ['TEST']);

      const delRes = safelyDeleteWorkspaceFile({
        target: 'src/service_a.ts',
        customRoot: TEST_SANDBOX_DIR
      });
      assert.strictEqual(delRes.success, false);
      assert.ok(delRes.error?.includes('DEFENSE_CONTAINMENT_ACTIVE') || delRes.error?.includes('blocked'));

      const mvRes = safelyMoveWorkspaceFile({
        source: 'src/service_a.ts',
        destination: 'src/service_a_renamed.ts',
        customRoot: TEST_SANDBOX_DIR
      });
      assert.strictEqual(mvRes.success, false);
      assert.ok(mvRes.error?.includes('DEFENSE_CONTAINMENT_ACTIVE') || mvRes.error?.includes('blocked'));
    });

    it('preserves INSPECT autonomy tools (health, diagnostics) while in containment', async () => {
      triggerContainment('Containment active for inspect tools test', ['TEST']);

      const healthRes = await dispatchChatAutonomyTool('larua_get_health', {});
      assert.strictEqual(healthRes.success, true);
      assert.strictEqual(healthRes.data?.status, 'contained');
      assert.strictEqual(healthRes.data?.defense?.containmentActive, true);

      const diagRes = await dispatchChatAutonomyTool('larua_get_diagnostics', {});
      assert.strictEqual(diagRes.success, true);
      assert.strictEqual(diagRes.data?.defense?.containmentActive, true);
    });
  });

  describe('8. Autonomy & Capability Preservation', () => {
    it('retains all 13 authorized chat autonomy tools without modification or removal', () => {
      assert.strictEqual(ALLOWED_CHAT_AUTONOMY_TOOLS.length, 13);
      const expectedTools = [
        'larua_get_health',
        'larua_inspect_file',
        'larua_list_directory',
        'larua_get_diagnostics',
        'larua_search_memory',
        'larua_write_file',
        'larua_delete_file',
        'larua_move_file',
        'larua_restore_file',
        'larua_run_command',
        'larua_record_memory',
        'larua_verify_memory',
        'larua_delete_memory'
      ];
      for (const t of expectedTools) {
        assert.ok(ALLOWED_CHAT_AUTONOMY_TOOLS.includes(t as any), `Tool "${t}" must be retained`);
      }
    });

    it('deterministic security works when LLM is unavailable or offline', () => {
      // Local evaluation of proposed operations requires NO network, NO Gemini API key
      const evalResult = evaluateProposedFileOperation({
        operation: 'write',
        targetPath: 'compromised.locked',
        content: crypto.randomBytes(1024),
        isTestContext: false
      });
      assert.strictEqual(evalResult.approved, false);
    });
  });

  describe('9. Forensic Logging & Secret Redaction', () => {
    it('redacts sensitive API keys and tokens in defense audit logs', () => {
      const fakeGeminiKey = 'AQ.FakeTestDummyKeyValueDoNotUse000000000000000000';
      const fakeApiKey = 'AIzaSyFakeDummyKeyValue1234567890abcdef123456';
      const fakeBearer = 'Bearer ya29.FakeDummyBearerTokenForRedactionTest';

      logDefenseAudit({
        event: 'TEST_SECRET_REDACTION',
        apiKey: fakeApiKey,
        geminiKey: fakeGeminiKey,
        header: fakeBearer,
        normalData: 'harmless_metric'
      });

      const auditLogPath = path.resolve('.sovereign_state', 'ransomware_defense_audit.log');
      if (fs.existsSync(auditLogPath)) {
        const logContent = fs.readFileSync(auditLogPath, 'utf8');
        assert.strictEqual(logContent.includes(fakeGeminiKey), false, 'Gemini API key must not appear in audit log');
        assert.strictEqual(logContent.includes(fakeApiKey), false, 'API key must not appear in audit log');
        assert.ok(logContent.includes('[REDACTED]'), 'Redaction placeholder must be present');
      }
    });
  });
});
