// tests/self_inspection_and_protected_state.test.ts
// Verification of Content-Aware Self-Inspection, Protected-State Architecture, and Truthful Encryption Reporting

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  classifyWorkspaceTarget,
  isProtectedSecretTarget,
  isSensitiveTarget,
  safelyInspectWorkspaceFile,
  safelyListWorkspaceDirectory,
  getDatabaseDiagnostics,
  inspectDatabaseStructurally
} from '../workspace_inspection_policy.js';
import {
  dispatchCompanionChatTool,
  dispatchChatAutonomyTool
} from '../larua_control_bridge.js';
import { evaluateGovernanceGate } from '../sovereign_spine.js';
import { getSelfAwarenessPromptContext } from '../self_awareness_module.js';

describe('LARUA Self-Inspection and Protected-State Architecture', () => {
  const workspaceRoot = process.cwd();

  // 1. Classification & Access Policies
  it('1. Correctly classifies open source, state ledgers, databases, and secret stores', () => {
    // Open source
    const envExClass = classifyWorkspaceTarget('.env.example', workspaceRoot);
    assert.equal(envExClass.classification, 'OPEN_WORKSPACE_SOURCE');

    const srcClass = classifyWorkspaceTarget('server.ts', workspaceRoot);
    assert.equal(srcClass.classification, 'OPEN_WORKSPACE_SOURCE');

    // Protected secret store
    const envClass = classifyWorkspaceTarget('.env', workspaceRoot);
    assert.equal(envClass.classification, 'PROTECTED_SECRET_STORE');

    const authClass = classifyWorkspaceTarget('.sovereign_state/owner_auth.json', workspaceRoot);
    assert.equal(authClass.classification, 'PROTECTED_SECRET_STORE');

    const tokensClass = classifyWorkspaceTarget('.sovereign_state/bridge_tokens.json', workspaceRoot);
    assert.equal(tokensClass.classification, 'PROTECTED_SECRET_STORE');

    // Protected database
    const dbClass = classifyWorkspaceTarget('.sovereign_state/century_memory.db', workspaceRoot);
    assert.equal(dbClass.classification, 'PROTECTED_DATABASE');

    // Protected state ledger
    const manifestClass = classifyWorkspaceTarget('.sovereign_state/backup_manifest.json', workspaceRoot);
    assert.equal(manifestClass.classification, 'PROTECTED_STATE_LEDGER');

    const nasClass = classifyWorkspaceTarget('.sovereign_state/nas_fitness.json', workspaceRoot);
    assert.equal(nasClass.classification, 'PROTECTED_STATE_LEDGER');

    // Boundary restrictions
    const outClass = classifyWorkspaceTarget('../../etc/passwd', workspaceRoot);
    assert.equal(outClass.classification, 'RESTRICTED_SYSTEM_BOUNDARY');
  });

  // 2. Backward-compatible isSensitiveTarget precision
  it('2. isSensitiveTarget permits .env.example while blocking actual secret stores', () => {
    assert.equal(isSensitiveTarget('.env.example'), false);
    assert.equal(isSensitiveTarget('.env.sample'), false);
    assert.equal(isSensitiveTarget('.env.template'), false);
    assert.equal(isSensitiveTarget('server.ts'), false);
    assert.equal(isSensitiveTarget('package.json'), false);

    assert.equal(isSensitiveTarget('.env'), true);
    assert.equal(isSensitiveTarget('.env.local'), true);
    assert.equal(isSensitiveTarget('.env.production'), true);
    assert.equal(isSensitiveTarget('owner_auth.json'), true);
    assert.equal(isSensitiveTarget('.sovereign_state/owner_auth.json'), true);
    assert.equal(isSensitiveTarget('owner_sessions.json'), true);
    assert.equal(isSensitiveTarget('.sovereign_state/owner_sessions.json'), true);
    assert.equal(isSensitiveTarget('bridge_tokens.json'), true);
    assert.equal(isSensitiveTarget('.manifest_key'), true);
    assert.equal(isSensitiveTarget('.nw_hmac_key'), true);
    assert.equal(isSensitiveTarget('id_rsa'), true);
    assert.equal(isSensitiveTarget('server.key'), true);
    assert.equal(isSensitiveTarget('cert.pem'), true);
  });

  // 3. Inspecting .env.example (Authorized Architectural Configuration Inspection)
  it('3. Safely inspects .env.example and extracts configuration schema without disclosure', () => {
    const result = safelyInspectWorkspaceFile('.env.example', workspaceRoot);
    assert.equal(result.success, true);
    assert.equal(result.classification, 'OPEN_WORKSPACE_SOURCE');
    assert.ok(result.lines && result.lines > 0);
    assert.ok(result.content && result.content.includes('GEMINI_API_KEY'));
    assert.ok(result.sha256 && result.sha256.length === 64);
  });

  // 4. Inspecting .env (Protected Secret Store Refusal with Alternative)
  it('4. Blocks direct read of .env, providing safe metadata and authorized alternative', () => {
    const result = safelyInspectWorkspaceFile('.env', workspaceRoot);
    assert.equal(result.success, false);
    assert.equal(result.restricted, true);
    assert.equal(result.classification, 'PROTECTED_SECRET_STORE');
    assert.ok(result.error && result.error.includes('protected secret store'));
    assert.ok(result.reason && result.reason.includes('Direct plaintext inspection is blocked'));
    assert.ok(result.authorizedAlternative && result.authorizedAlternative.includes('.env.example'));
    assert.equal(result.content, undefined);

    // Safe metadata exists and does NOT contain secrets
    assert.ok(result.safeMetadata);
    assert.equal(typeof result.safeMetadata.exists, 'boolean');
    assert.ok(typeof result.safeMetadata.sizeBytes === 'number');
  });

  // 5. Inspecting bridge_tokens.json and owner_auth.json
  it('5. Blocks direct read of bridge_tokens.json and owner_auth.json with safe alternatives', () => {
    const tokenResult = safelyInspectWorkspaceFile('.sovereign_state/bridge_tokens.json', workspaceRoot);
    assert.equal(tokenResult.success, false);
    assert.equal(tokenResult.restricted, true);
    assert.equal(tokenResult.classification, 'PROTECTED_SECRET_STORE');
    assert.ok(tokenResult.authorizedAlternative && tokenResult.authorizedAlternative.includes('bridge'));

    const authResult = safelyInspectWorkspaceFile('.sovereign_state/owner_auth.json', workspaceRoot);
    assert.equal(authResult.success, false);
    assert.equal(authResult.restricted, true);
    assert.equal(authResult.classification, 'PROTECTED_SECRET_STORE');
    assert.ok(authResult.authorizedAlternative && authResult.authorizedAlternative.includes('session'));
  });

  // 6. Inspecting protected state ledgers
  it('6. Allows inspecting operational state files with secret redaction applied', () => {
    // backup_manifest.json
    if (fs.existsSync(path.join(workspaceRoot, '.sovereign_state', 'backup_manifest.json'))) {
      const manifestRes = safelyInspectWorkspaceFile('.sovereign_state/backup_manifest.json', workspaceRoot);
      assert.equal(manifestRes.success, true);
      assert.equal(manifestRes.classification, 'PROTECTED_STATE_LEDGER');
      assert.ok(manifestRes.content);
    }

    // nas_fitness.json
    if (fs.existsSync(path.join(workspaceRoot, '.sovereign_state', 'nas_fitness.json'))) {
      const nasRes = safelyInspectWorkspaceFile('.sovereign_state/nas_fitness.json', workspaceRoot);
      assert.equal(nasRes.success, true);
      assert.equal(nasRes.classification, 'PROTECTED_STATE_LEDGER');
      assert.ok(nasRes.content);
    }
  });

  // 7. Century Memory structural database inspection & truthful encryption counts
  it('7. Structurally inspects century_memory.db and reports truthful encryption counts', () => {
    const dbPath = path.join(workspaceRoot, '.sovereign_state', 'century_memory.db');
    if (!fs.existsSync(dbPath)) return;

    const result = safelyInspectWorkspaceFile('.sovereign_state/century_memory.db', workspaceRoot);
    assert.equal(result.success, true);
    assert.equal(result.classification, 'PROTECTED_DATABASE');
    assert.ok(result.databaseInspection);

    const insp = result.databaseInspection;
    assert.equal(insp.integrityCheck, 'ok');
    assert.ok(insp.tables.includes('canonical_records'));
    assert.ok(insp.tables.includes('meta'));

    // Truthful encryption usage verification
    const totalCount = insp.encryptionStats.totalRecords;
    assert.ok(totalCount > 0);
    assert.equal(insp.encryptionStats.encryptedRecords, 0); // 0 records encrypted
    assert.equal(insp.encryptionStats.unencryptedRecords, totalCount);
    assert.equal(insp.encryptionStats.recordsWithSubject, 0);
    assert.equal(insp.encryptionStats.unencryptedSensitiveRecords, 0);
    assert.equal(insp.encryptionStats.encryptionAlgorithm, 'AES-256-GCM');
    assert.ok(insp.encryptionStats.actualUsageStatus.includes('INACTIVE_IN_PRODUCTION'));

    // Human-readable content summary provided for conversational inspection
    assert.ok(result.content && result.content.includes('[DATABASE STRUCTURAL INSPECTION]'));
    assert.ok(result.content.includes('Integrity Check: ok'));
    assert.ok(result.content.includes('Canonical Records: Total=' + totalCount));
  });

  // 8. KeyVault structural inspection
  it('8. Structurally inspects century_vault.db and reports key counts', () => {
    const vaultPath = path.join(workspaceRoot, '.sovereign_state', 'century_vault.db');
    if (!fs.existsSync(vaultPath)) return;

    const result = safelyInspectWorkspaceFile('.sovereign_state/century_vault.db', workspaceRoot);
    assert.equal(result.success, true);
    assert.equal(result.classification, 'PROTECTED_DATABASE');
    assert.ok(result.databaseInspection);
    assert.ok(result.databaseInspection.tables.includes('keys'));
    assert.ok(result.databaseInspection.tables.includes('erased'));
  });

  // 9. Governance Gatekeeper evaluation
  it('9. evaluateGovernanceGate approves .env.example and blocks raw secret stores', () => {
    const approveResult = evaluateGovernanceGate('read_workspace_file', { path: '.env.example' });
    assert.equal(approveResult.approved, true);
    assert.equal(approveResult.status, 'APPROVED');

    const blockResult = evaluateGovernanceGate('read_workspace_file', { path: '.env' });
    assert.equal(blockResult.approved, false);
    assert.equal(blockResult.status, 'GATEKEEPER_ENGAGED');
    assert.ok(blockResult.reason.includes('protected secret store'));

    const boundaryResult = evaluateGovernanceGate('read_workspace_file', { path: '../../etc/passwd' });
    assert.equal(boundaryResult.approved, false);
    assert.equal(boundaryResult.status, 'GATEKEEPER_ENGAGED');
  });

  // 10. larua_inspect_file via companion chat tool
  it('10. larua_inspect_file provides structured results for authorized vs blocked files', async () => {
    // Inspect .env.example
    const exRes = await dispatchCompanionChatTool('larua_inspect_file', { path: '.env.example' });
    assert.equal(exRes.success, true);
    assert.ok(exRes.data.content);
    assert.equal(exRes.data.classification, 'OPEN_WORKSPACE_SOURCE');

    // Inspect .env
    const envRes = await dispatchCompanionChatTool('larua_inspect_file', { path: '.env' });
    assert.equal(envRes.success, false);
    assert.equal(envRes.restricted, true);
    assert.ok(envRes.reason);
    assert.ok(envRes.authorizedAlternative);
    assert.ok(envRes.safeMetadata);

    // Inspect database
    const dbRes = await dispatchCompanionChatTool('larua_inspect_file', { path: '.sovereign_state/century_memory.db' });
    assert.equal(dbRes.success, true);
    assert.equal(dbRes.data.classification, 'PROTECTED_DATABASE');
    assert.ok(dbRes.data.databaseInspection);
    assert.ok(dbRes.data.databaseInspection.encryptionStats.totalRecords > 0);
    assert.equal(dbRes.data.databaseInspection.encryptionStats.encryptedRecords, 0);
  });

  // 11. larua_get_diagnostics truthful reporting
  it('11. larua_get_diagnostics includes database integrity, encryption counts, and security policies', async () => {
    const diagRes = await dispatchCompanionChatTool('larua_get_diagnostics', {});
    assert.equal(diagRes.success, true);
    assert.ok(diagRes.data);

    // Database diagnostics
    assert.ok(diagRes.data.database);
    assert.equal(diagRes.data.database.centuryMemory.exists, true);
    assert.equal(diagRes.data.database.centuryMemory.integrity, 'ok');
    assert.ok(diagRes.data.database.centuryMemory.totalCanonicalRecords > 0);
    assert.equal(diagRes.data.database.centuryMemory.encryptedRecords, 0);
    assert.equal(diagRes.data.database.centuryMemory.unencryptedRecords, diagRes.data.database.centuryMemory.totalCanonicalRecords);
    assert.equal(diagRes.data.database.centuryMemory.unencryptedSensitiveRecords, 0);

    // Security policy diagnostics
    assert.ok(diagRes.data.securityPolicy);
    assert.equal(diagRes.data.securityPolicy.mode, 'CONTENT_AWARE_ACCESS_CONTROL');
    assert.equal(diagRes.data.securityPolicy.secretRedactionActive, true);

    // Environment secrets presence booleans (NEVER string secrets)
    assert.ok(diagRes.data.environmentSecrets);
    assert.equal(typeof diagRes.data.environmentSecrets.geminiApiKeyConfigured, 'boolean');
    assert.equal(typeof diagRes.data.environmentSecrets.laruaBridgeApiKeyConfigured, 'boolean');
    assert.equal(typeof diagRes.data.environmentSecrets.ownerPasscodeConfigured, 'boolean');
  });

  // 12. Dynamic secret redaction on inspected content
  it('12. Redacts real-looking API keys or bearer tokens from inspected files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-redact-test-'));
    try {
      const sensitiveFile = path.join(tmpDir, 'test_output.json');
      fs.writeFileSync(
        sensitiveFile,
        JSON.stringify({
          message: 'Inspection test',
          token: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.dummy_payload',
          apiKey: 'AIzaSyDummySecretKey1234567890abcdef12345'
        })
      );

      const inspectResult = safelyInspectWorkspaceFile('test_output.json', tmpDir);
      assert.equal(inspectResult.success, true);
      assert.ok(inspectResult.content);
      assert.ok(!inspectResult.content.includes('AIzaSyDummySecretKey1234567890abcdef12345'));
      assert.ok(inspectResult.content.includes('[REDACTED_GOOGLE_KEY]') || inspectResult.redactionCount! > 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 13. Directory listing includes entries with protected tags
  it('13. safelyListWorkspaceDirectory lists directory entries and labels protected files', () => {
    const rootList = safelyListWorkspaceDirectory('.', workspaceRoot);
    assert.equal(rootList.success, true);
    assert.ok(rootList.entries && rootList.entries.length > 0);

    // .sovereign_state should be listed as a directory
    const sovEntry = rootList.entries.find(e => e.name === '.sovereign_state');
    assert.ok(sovEntry);
    assert.equal(sovEntry.isDirectory, true);

    // List .sovereign_state
    const stateList = safelyListWorkspaceDirectory('.sovereign_state', workspaceRoot);
    assert.equal(stateList.success, true);
    assert.ok(stateList.entries && stateList.entries.length > 0);

    // owner_auth.json should be marked protected
    const authEntry = stateList.entries.find(e => e.name === 'owner_auth.json');
    if (authEntry) {
      assert.equal(authEntry.protected, true);
      assert.equal(authEntry.classification, 'PROTECTED_SECRET_STORE');
    }

    // century_memory.db should be classified as PROTECTED_DATABASE
    const dbEntry = stateList.entries.find(e => e.name === 'century_memory.db');
    if (dbEntry) {
      assert.equal(dbEntry.classification, 'PROTECTED_DATABASE');
    }
  });

  // 14. Protects telegram_config.json, chat_sessions.json, and SQLite WAL/SHM sidecar files
  it('14. Blocks raw inspection of telegram_config.json, chat_sessions.json, and SQLite WAL/SHM sidecars with safe alternatives', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-sidecar-test-'));
    try {
      const stateDir = path.join(tmpDir, '.sovereign_state');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'telegram_config.json'), JSON.stringify({ botToken: '123456789:AAFakeTokenSecret123456789012345678' }));
      fs.writeFileSync(path.join(stateDir, 'chat_sessions.json'), JSON.stringify([{ role: 'user', content: 'private transcript' }]));
      fs.writeFileSync(path.join(stateDir, 'century_memory.db-wal'), Buffer.from([0x37, 0x7f, 0x06, 0x82]));

      const tgRes = safelyInspectWorkspaceFile('.sovereign_state/telegram_config.json', tmpDir);
      assert.equal(tgRes.success, false);
      assert.equal(tgRes.restricted, true);
      assert.equal(tgRes.classification, 'PROTECTED_SECRET_STORE');
      assert.ok(tgRes.authorizedAlternative?.includes('larua_get_diagnostics'));
      assert.ok(!JSON.stringify(tgRes).includes('AAFakeTokenSecret'));

      const csRes = safelyInspectWorkspaceFile('.sovereign_state/chat_sessions.json', tmpDir);
      assert.equal(csRes.success, false);
      assert.equal(csRes.restricted, true);
      assert.equal(csRes.classification, 'PROTECTED_SECRET_STORE');
      assert.ok(csRes.authorizedAlternative?.includes('larua_search_memory'));
      assert.ok(!JSON.stringify(csRes).includes('private transcript'));

      const walRes = safelyInspectWorkspaceFile('.sovereign_state/century_memory.db-wal', tmpDir);
      assert.equal(walRes.success, false);
      assert.equal(walRes.restricted, true);
      assert.equal(walRes.classification, 'PROTECTED_DATABASE');
      assert.ok(walRes.authorizedAlternative?.includes('century_memory.db'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 15. Redacts Telegram bot tokens dynamically from inspected files
  it('15. Redacts Telegram bot tokens dynamically from inspected workspace files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-tg-redact-'));
    try {
      const sampleFile = path.join(tmpDir, 'debug_note.txt');
      fs.writeFileSync(sampleFile, 'bot=123456789:AAExampleTelegramSecretToken1234567890');
      const res = safelyInspectWorkspaceFile('debug_note.txt', tmpDir);
      assert.equal(res.success, true);
      assert.ok(res.content?.includes('[REDACTED_TELEGRAM_TOKEN]'));
      assert.ok(!res.content?.includes('AAExampleTelegramSecretToken'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 16. getSelfAwarenessPromptContext provides truthful architectural & encryption diagnostics
  it('16. getSelfAwarenessPromptContext reports truthful self-inspection policy and encryption status', () => {
    const ctx = getSelfAwarenessPromptContext();
    assert.ok(ctx.includes('Content-Aware Self-Inspection Policy'));
    assert.ok(ctx.includes('Protected-State & Encryption Status'));
    assert.ok(ctx.includes('AES-256-GCM'));
    assert.ok(ctx.includes('larua_inspect_file'));
    assert.ok(ctx.includes('larua_get_diagnostics'));
  });
});
