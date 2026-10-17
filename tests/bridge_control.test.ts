import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import { Server } from 'node:http';
import {
  createLaruaBridgeRouter,
  loadOrCreateBridgeTokens,
  safelyInspectWorkspaceFile,
  safelyAdministerWorkspaceFile,
  safelyRestoreWorkspaceFile,
  executeApprovedBridgeCommand,
  getBridgeAuditLogs,
  APPROVED_COMMAND_REGISTRY,
  BridgeToken,
  dispatchChatInspectTool,
  CHAT_INSPECT_TOOL_DECLARATIONS,
  ALLOWED_CHAT_INSPECT_TOOLS
} from '../larua_control_bridge.js';
import { LaruaBridgeClient } from '../bridge_connector.js';

describe('Larua AI — Direct Control Bridge Verification Suite', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;

  let adminToken: string;
  let operatorToken: string;
  let inspectorToken: string;

  let tempDir: string;
  let tempWorkspace: string;
  let outsideDir: string;

  before(async () => {
    // 1. Setup isolated directories for path containment verification
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-bridge-test-'));
    tempWorkspace = path.join(tempDir, 'workspace');
    outsideDir = path.join(tempDir, 'outside');

    fs.mkdirSync(tempWorkspace, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Permitted file
    fs.writeFileSync(path.join(tempWorkspace, 'allowed.txt'), 'PERMITTED_CONTENT', 'utf8');
    // Forbidden outside file
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'SUPER_SECRET_OUTSIDE_DATA', 'utf8');

    // Escaping file symlink
    try {
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(tempWorkspace, 'symlink_escape.txt'));
    } catch {}

    // Escaping directory symlink
    try {
      fs.symlinkSync(outsideDir, path.join(tempWorkspace, 'symlink_escape_dir'));
    } catch {}

    // 2. Initialize bridge tokens
    const tokens = loadOrCreateBridgeTokens();
    const admin = tokens.find(t => t.role === 'ADMINISTER');
    const oper = tokens.find(t => t.role === 'OPERATE');
    const insp = tokens.find(t => t.role === 'INSPECT');

    assert.ok(admin, 'Administer token must be initialized');
    assert.ok(oper, 'Operate token must be initialized');
    assert.ok(insp, 'Inspect token must be initialized');

    adminToken = admin.token;
    operatorToken = oper.token;
    inspectorToken = insp.token;

    // 3. Spin up an in-process Express HTTP server with the bridge router
    const app = express();
    app.use(express.json());
    app.use('/api/bridge/v1', createLaruaBridgeRouter());

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server.address() as any;
        port = address.port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(() => {
    if (server) {
      server.close();
    }
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  // ==========================================
  // SUITE 1: AUTHENTICATION
  // ==========================================
  describe('1. Authentication Boundary Enforcement', () => {
    it('rejects unauthenticated requests with 401 UNAUTHORIZED', async () => {
      const res = await fetch(`${baseUrl}/api/bridge/v1/health`);
      assert.equal(res.status, 401);
      const data = await res.json();
      assert.equal(data.error, 'UNAUTHORIZED');
    });

    it('rejects invalid or forged tokens with 401 INVALID_TOKEN', async () => {
      const res = await fetch(`${baseUrl}/api/bridge/v1/health`, {
        headers: { Authorization: 'Bearer forged_token_12345' }
      });
      assert.equal(res.status, 401);
      const data = await res.json();
      assert.equal(data.error, 'INVALID_TOKEN');
    });

    it('accepts valid Bearer token', async () => {
      const res = await fetch(`${baseUrl}/api/bridge/v1/health`, {
        headers: { Authorization: `Bearer ${inspectorToken}` }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.status, 'operational');
      assert.equal(data.activeRole, 'INSPECT');
    });

    it('accepts valid X-Bridge-Key header', async () => {
      const res = await fetch(`${baseUrl}/api/bridge/v1/health`, {
        headers: { 'X-Bridge-Key': operatorToken }
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.success, true);
      assert.equal(data.activeRole, 'OPERATE');
    });
  });

  // ==========================================
  // SUITE 2: PERMISSION TIERS
  // ==========================================
  describe('2. Tiered Permission Enforcement (INSPECT, OPERATE, ADMINISTER)', () => {
    it('INSPECT client can retrieve health and diagnostics', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: inspectorToken });
      const health = await client.getHealth();
      assert.equal(health.success, true);
      assert.equal(health.activeRole, 'INSPECT');

      const diag = await client.getDiagnostics();
      assert.equal(diag.success, true);
      assert.ok(typeof diag.diagnostics.uptimeSec === 'number');
    });

    it('INSPECT client is FORBIDDEN (403) from running commands', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: inspectorToken });
      const res = await client.runCommand('test');
      assert.equal((res as any).error, 'FORBIDDEN');
    });

    it('INSPECT client is FORBIDDEN (403) from writing files', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: inspectorToken });
      const res = await client.writeFile('test.txt', 'forbidden content');
      assert.equal((res as any).error, 'FORBIDDEN');
    });

    it('OPERATE client can execute approved diagnostic command', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: operatorToken });
      const res = await client.runCommand('diagnostics');
      assert.equal(res.success, true);
      assert.equal(res.exitCode, 0);
      assert.ok(res.stdout.includes('uptime'));
    });

    it('OPERATE client is FORBIDDEN (403) from writing files', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: operatorToken });
      const res = await client.writeFile('test.txt', 'forbidden content');
      assert.equal((res as any).error, 'FORBIDDEN');
    });

    it('ADMINISTER client can access inspect, operate, and administer endpoints', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: adminToken });
      const health = await client.getHealth();
      assert.equal(health.success, true);
      assert.equal(health.activeRole, 'ADMINISTER');

      const diagCmd = await client.runCommand('diagnostics');
      assert.equal(diagCmd.success, true);
    });
  });

  // ==========================================
  // SUITE 3: PATH CONTAINMENT & SENSITIVE FILES
  // ==========================================
  describe('3. Path Containment and Sensitive Target Boundaries', () => {
    it('inspects a permitted file inside the workspace', () => {
      const result = safelyInspectWorkspaceFile('allowed.txt', tempWorkspace);
      assert.equal(result.success, true);
      assert.equal(result.content, 'PERMITTED_CONTENT');
      assert.ok(result.sha256);
    });

    it('rejects parent-directory traversal (../../outside/secret.txt)', () => {
      const result = safelyInspectWorkspaceFile('../../outside/secret.txt', tempWorkspace);
      assert.equal(result.success, false);
      assert.ok(result.error?.includes('outside workspace boundary'));
    });

    it('rejects absolute path outside workspace root', () => {
      const result = safelyInspectWorkspaceFile(path.join(outsideDir, 'secret.txt'), tempWorkspace);
      assert.equal(result.success, false);
      assert.ok(result.error?.includes('outside workspace boundary'));
    });

    it('rejects symlink escaping the workspace root', () => {
      const result = safelyInspectWorkspaceFile('symlink_escape.txt', tempWorkspace);
      assert.equal(result.success, false);
      assert.ok(result.error?.includes('outside workspace boundary'));
    });

    it('blocks access to sensitive credential files (.env, bridge_tokens.json)', () => {
      const result = safelyInspectWorkspaceFile('.env', process.cwd());
      assert.equal(result.success, false);
      assert.ok(result.error?.includes('sensitive file is restricted'));

      const resultTokens = safelyInspectWorkspaceFile('.sovereign_state/bridge_tokens.json', process.cwd());
      assert.equal(resultTokens.success, false);
      assert.ok(resultTokens.error?.includes('sensitive file is restricted'));
    });
  });

  // ==========================================
  // SUITE 4: COMMAND ALLOWLIST & DISALLOWED ATTEMPTS
  // ==========================================
  describe('4. Command Allowlist and Rejection of Arbitrary Shell Invocations', () => {
    it('disallows arbitrary shell commands with 403 DISALLOWED_COMMAND', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: operatorToken });
      const res = await client.runCommand('rm -rf /' as any);
      assert.equal((res as any).error, 'DISALLOWED_COMMAND');
    });

    it('disallows non-approved utility commands (curl, sh, bash)', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: operatorToken });
      const res = await client.runCommand('curl' as any);
      assert.equal((res as any).error, 'DISALLOWED_COMMAND');
    });

    it('runs approved git-status command safely', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: operatorToken });
      const res = await client.runCommand('git-status');
      // If .git doesn't exist, git returns exit code 128 with fatal message, but cleanly captured
      assert.ok(typeof res.exitCode === 'number');
      assert.ok(res.durationMs > 0);
    });
  });

  // ==========================================
  // SUITE 5: REVERSIBLE ADMINISTRATIVE FILE CHANGES
  // ==========================================
  describe('5. Reversible Administrative Changes with Snapshot & Rollback', () => {
    const testRelPath = 'tests/bridge_test_reversible.txt';
    const initialContent = 'VERSION_1_ORIGINAL_BRIDGE_TEST_DATA';
    const updatedContent = 'VERSION_2_UPDATED_BY_EXTERNAL_ASSISTANT';

    it('requires explicit approval for critical files (package.json)', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: adminToken });
      const res = await client.writeFile('package.json', '{}', false);
      assert.equal((res as any).error?.includes('Explicit approval'), true);
    });

    it('performs an authorized file change, creates snapshot, and allows full rollback', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: adminToken });

      // Step 1: Create initial test file
      const step1 = await client.writeFile(testRelPath, initialContent, false);
      assert.equal(step1.success, true);
      assert.ok(step1.backupId);
      assert.ok(step1.newSha256);

      // Verify file on disk
      const inspect1 = await client.inspectFile(testRelPath);
      assert.equal(inspect1.success, true);
      assert.equal(inspect1.content, initialContent);

      // Step 2: Make reversible modification (Version 2)
      const step2 = await client.writeFile(testRelPath, updatedContent, false);
      assert.equal(step2.success, true);
      const backupIdV2 = step2.backupId;
      assert.ok(backupIdV2);

      // Verify modification is present
      const inspect2 = await client.inspectFile(testRelPath);
      assert.equal(inspect2.success, true);
      assert.equal(inspect2.content, updatedContent);

      // Step 3: Rollback / Restore using backupIdV2
      const restoreResult = await client.restoreFile(backupIdV2);
      assert.equal(restoreResult.success, true);
      assert.equal(restoreResult.restoredPath, testRelPath);

      // Step 4: Verify original content restored
      const inspectRestored = await client.inspectFile(testRelPath);
      assert.equal(inspectRestored.success, true);
      assert.equal(inspectRestored.content, initialContent);

      // Clean up test file
      try {
        fs.unlinkSync(path.resolve(process.cwd(), testRelPath));
      } catch {}
    });
  });

  // ==========================================
  // SUITE 6: OPENAPI & ASSISTANT TOOL SCHEMAS
  // ==========================================
  describe('6. Assistant Connectors: OpenAPI 3.0 & Function Calling Tool Schema', () => {
    it('serves valid OpenAPI 3.0.3 specification at /openapi.json without auth', async () => {
      const res = await fetch(`${baseUrl}/api/bridge/v1/openapi.json`);
      assert.equal(res.status, 200);
      const spec = await res.json();
      assert.equal(spec.openapi, '3.0.3');
      assert.equal(spec.info.title, 'Larua AI Autonomous Control Bridge API');
      assert.ok(spec.paths['/health']);
      assert.ok(spec.paths['/operate/command']);
      assert.ok(spec.paths['/administer/write-file']);
      assert.ok(spec.components.securitySchemes.BearerAuth);
    });

    it('serves valid AI Tool Calling function schemas at /tools.json without auth', async () => {
      const res = await fetch(`${baseUrl}/api/bridge/v1/tools.json`);
      assert.equal(res.status, 200);
      const tools = await res.json();
      assert.ok(Array.isArray(tools));
      const toolNames = tools.map((t: any) => t.function.name);
      assert.ok(toolNames.includes('larua_get_health'));
      assert.ok(toolNames.includes('larua_inspect_file'));
      assert.ok(toolNames.includes('larua_run_command'));
      assert.ok(toolNames.includes('larua_write_file'));
    });
  });

  // ==========================================
  // SUITE 7: AUDIT TRAIL LOGGING
  // ==========================================
  describe('7. Audit Trail & Decision Logging', () => {
    it('records permission decisions (GRANTED and DENIED) with timing and metadata', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: inspectorToken });
      const auditRes = await client.getAuditTrail(20);
      assert.equal(auditRes.success, true);
      assert.ok(Array.isArray(auditRes.records));
      assert.ok(auditRes.records.length > 0);

      // Check structure of latest record
      const latest = auditRes.records[0];
      assert.ok(latest.id.startsWith('audit_'));
      assert.ok(latest.timestamp);
      assert.ok(latest.clientIdentity);
      assert.ok(latest.requestedOperation);
      assert.ok(['GRANTED', 'DENIED'].includes(latest.decision));
      assert.ok(typeof latest.durationMs === 'number');
    });
  });

  // ==========================================
  // SUITE 8: UNIFIED DISPATCHER (AI FUNCTION CALLING)
  // ==========================================
  describe('8. Universal AI Tool Dispatcher (/execute)', () => {
    it('dispatches health action successfully', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: adminToken });
      const res = await client.executeTool('health');
      assert.equal(res.success, true);
      assert.equal(res.status, 'operational');
    });

    it('dispatches inspect_file action successfully', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: adminToken });
      const res = await client.executeTool('inspect_file', { path: 'package.json' });
      assert.equal(res.success, true);
      assert.ok(res.content.includes('react-example'));
    });

    it('enforces permission tiers via dispatcher (INSPECT attempting write_file)', async () => {
      const client = new LaruaBridgeClient({ baseUrl, token: inspectorToken });
      const res = await client.executeTool('write_file', { path: 'any.txt', content: 'test' });
      assert.equal(res.error, 'FORBIDDEN');
    });
  });

  // ==========================================
  // SUITE 9: PARENT-DIRECTORY SYMLINK CONTAINMENT
  // ==========================================
  describe('9. Parent-Directory Symlink Containment for New File Creation', () => {
    it('rejects new-file creation through an escaping parent-directory symlink', () => {
      const result = safelyAdministerWorkspaceFile({
        target: 'symlink_escape_dir/new_file.txt',
        content: 'MALICIOUS_ESCAPE_DATA',
        customRoot: tempWorkspace
      });

      assert.equal(result.success, false);
      assert.ok(result.error?.includes('outside workspace boundary'));
      // Verify no file was written to the escaping directory outside workspace
      assert.equal(fs.existsSync(path.join(outsideDir, 'new_file.txt')), false);
    });

    it('rejects new-file creation through nested escaping parent-directory symlink', () => {
      const result = safelyAdministerWorkspaceFile({
        target: 'symlink_escape_dir/nested/deep_file.txt',
        content: 'MALICIOUS_NESTED_ESCAPE_DATA',
        customRoot: tempWorkspace
      });

      assert.equal(result.success, false);
      assert.ok(result.error?.includes('outside workspace boundary'));
      assert.equal(fs.existsSync(path.join(outsideDir, 'nested/deep_file.txt')), false);
    });

    it('preserves legitimate in-workspace new file creation in nested directories', () => {
      const result = safelyAdministerWorkspaceFile({
        target: 'nested/legit_dir/created.txt',
        content: 'LEGIT_NESTED_CONTENT',
        customRoot: tempWorkspace
      });

      assert.equal(result.success, true);
      assert.ok(result.newSha256);
      const onDisk = fs.readFileSync(path.join(tempWorkspace, 'nested/legit_dir/created.txt'), 'utf8');
      assert.equal(onDisk, 'LEGIT_NESTED_CONTENT');
    });
  });

  // ==========================================
  // SUITE 10: CHAT-MODEL CONTROLLED INSPECT TOOLS & SERVER-SIDE AUTHORIZATION
  // ==========================================
  describe('10. Chat-Model Controlled Inspect Tools & Server-Side Security Enforcement', () => {
    it('rejects unauthorized tool calls server-side (privileged write, restore, command, shell)', async () => {
      // Model attempts write tool
      const writeAttempt = await dispatchChatInspectTool('larua_write_file', {
        path: 'src/App.tsx',
        content: '// hacked'
      });
      assert.equal(writeAttempt.success, false);
      assert.ok(writeAttempt.error?.includes('PERMISSION_DENIED'));

      // Model attempts restore tool
      const restoreAttempt = await dispatchChatInspectTool('larua_restore_file', {
        backupId: 'bk_fake_123'
      });
      assert.equal(restoreAttempt.success, false);
      assert.ok(restoreAttempt.error?.includes('PERMISSION_DENIED'));

      // Model attempts command execution
      const commandAttempt = await dispatchChatInspectTool('larua_run_command', {
        command: 'test'
      });
      assert.equal(commandAttempt.success, false);
      assert.ok(commandAttempt.error?.includes('PERMISSION_DENIED'));

      // Model attempts arbitrary shell command
      const shellAttempt = await dispatchChatInspectTool('sh', {
        command: 'whoami'
      });
      assert.equal(shellAttempt.success, false);
      assert.ok(shellAttempt.error?.includes('PERMISSION_DENIED'));
    });

    it('rejects invalid tool arguments (missing path, empty string, null bytes)', async () => {
      // Missing path
      const missingPath = await dispatchChatInspectTool('larua_inspect_file', {});
      assert.equal(missingPath.success, false);
      assert.ok(missingPath.error?.includes('INVALID_ARGUMENTS'));

      // Empty string path
      const emptyPath = await dispatchChatInspectTool('larua_inspect_file', { path: '   ' });
      assert.equal(emptyPath.success, false);
      assert.ok(emptyPath.error?.includes('INVALID_ARGUMENTS'));

      // Null byte in file path
      const nullByteFile = await dispatchChatInspectTool('larua_inspect_file', { path: 'package\0.json' });
      assert.equal(nullByteFile.success, false);
      assert.ok(nullByteFile.error?.includes('INVALID_ARGUMENTS'));

      // Null byte in directory path
      const nullByteDir = await dispatchChatInspectTool('larua_list_directory', { path: 'src\0' });
      assert.equal(nullByteDir.success, false);
      assert.ok(nullByteDir.error?.includes('INVALID_ARGUMENTS'));
    });

    it('executes permitted INSPECT tools safely and accurately', async () => {
      // 1. Health
      const health = await dispatchChatInspectTool('larua_get_health', {});
      assert.equal(health.success, true);
      assert.equal(health.data.status, 'operational');
      assert.equal(health.data.permissionMode, 'INSPECT_READ_ONLY');

      // 2. Inspect File
      const fileRes = await dispatchChatInspectTool(
        'larua_inspect_file',
        { path: 'allowed.txt' },
        { customRoot: tempWorkspace }
      );
      assert.equal(fileRes.success, true);
      assert.equal(fileRes.data.content, 'PERMITTED_CONTENT');
      assert.ok(fileRes.data.sha256);

      // 3. List Directory
      const listRes = await dispatchChatInspectTool(
        'larua_list_directory',
        { path: '.' },
        { customRoot: tempWorkspace }
      );
      assert.equal(listRes.success, true);
      assert.ok(Array.isArray(listRes.data.entries));
      const entryNames = listRes.data.entries.map((e: any) => e.name);
      assert.ok(entryNames.includes('allowed.txt'));

      // 4. Diagnostics
      const diag = await dispatchChatInspectTool('larua_get_diagnostics', {});
      assert.equal(diag.success, true);
      assert.ok(typeof diag.data.uptimeSec === 'number');
      assert.ok(typeof diag.data.memory.heapUsedMB === 'number');
    });

    it('verifies that CHAT_INSPECT_TOOL_DECLARATIONS exposes only read-only INSPECT tools', () => {
      const declaredNames = CHAT_INSPECT_TOOL_DECLARATIONS.map(d => d.name);
      assert.deepEqual(
        declaredNames.slice().sort(),
        ALLOWED_CHAT_INSPECT_TOOLS.slice().sort()
      );

      // Privileged operations must NOT be declared
      assert.equal(declaredNames.includes('larua_write_file'), false);
      assert.equal(declaredNames.includes('larua_restore_file'), false);
      assert.equal(declaredNames.includes('larua_run_command'), false);
      assert.equal(declaredNames.includes('tokens'), false);
    });
  });
});
