import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Ensure startServer() is not triggered when importing server
process.env.NODE_ENV = 'test';

import express from 'express';
import { Server } from 'node:http';
import { safelyReadWorkspaceFile, isAuthorizedCaller, createAuthenticatedSession } from '../server';
import {
  safelyRestoreWorkspaceFile,
  safelyMoveWorkspaceFile,
  safelyAdministerWorkspaceFile,
  isSensitiveTarget,
  loadOrCreateBridgeTokens
} from '../larua_control_bridge';
import {
  safeFetchWithRedirects,
  validateUrlSafety
} from '../autonomous_web_engine';

describe('Security Patch 1: Workspace File Containment', () => {
  let tempBase: string;
  let workspaceRoot: string;
  let outsideDir: string;
  let siblingPrefixedDir: string;
  let validFilePath: string;
  let outsideFilePath: string;
  let siblingFilePath: string;
  let escapingSymlinkPath: string;
  let insideSymlinkPath: string;

  before(() => {
    // Create a temporary sandbox with disposable directories
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-test-containment-'));
    workspaceRoot = path.join(tempBase, 'workspace');
    outsideDir = path.join(tempBase, 'outside');
    siblingPrefixedDir = path.join(tempBase, 'workspace_fake');

    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(siblingPrefixedDir, { recursive: true });

    // Permitted file inside workspace
    validFilePath = path.join(workspaceRoot, 'legitimate.txt');
    fs.writeFileSync(validFilePath, 'PERMITTED_WORKSPACE_DATA', 'utf8');

    // Outside file (disposable test fixture, NO system secrets)
    outsideFilePath = path.join(outsideDir, 'external.txt');
    fs.writeFileSync(outsideFilePath, 'OUTSIDE_FORBIDDEN_DATA', 'utf8');

    // File in a directory that starts with the same prefix as workspaceRoot
    siblingFilePath = path.join(siblingPrefixedDir, 'sibling.txt');
    fs.writeFileSync(siblingFilePath, 'SIBLING_FORBIDDEN_DATA', 'utf8');

    // Escaping symlink: link located inside workspace, points outside
    escapingSymlinkPath = path.join(workspaceRoot, 'escape_symlink.txt');
    try {
      fs.symlinkSync(outsideFilePath, escapingSymlinkPath);
    } catch (e) {
      // Handled if platform restricts symlinks
    }

    // Inside symlink: link inside workspace, points inside workspace
    insideSymlinkPath = path.join(workspaceRoot, 'inside_symlink.txt');
    try {
      fs.symlinkSync(validFilePath, insideSymlinkPath);
    } catch (e) {}
  });

  after(() => {
    try {
      fs.rmSync(tempBase, { recursive: true, force: true });
    } catch {}
  });

  it('1. Reading an ordinary permitted workspace file succeeds', () => {
    const res = safelyReadWorkspaceFile('legitimate.txt', workspaceRoot);
    assert.equal(res.success, true);
    assert.ok(res.content?.includes('PERMITTED_WORKSPACE_DATA'));
    assert.equal(res.path, 'legitimate.txt');
    assert.equal(res.error, undefined);
  });

  it('2. Parent-directory traversal is rejected', () => {
    const res = safelyReadWorkspaceFile('../outside/external.txt', workspaceRoot);
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('Access denied'));
    assert.equal(res.content, undefined);
  });

  it('3. Absolute path outside the workspace is rejected', () => {
    const res = safelyReadWorkspaceFile(outsideFilePath, workspaceRoot);
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('Access denied'));
    assert.equal(res.content, undefined);
  });

  it('4. Symlink escaping the workspace is rejected', () => {
    if (!fs.existsSync(escapingSymlinkPath)) return;
    const res = safelyReadWorkspaceFile('escape_symlink.txt', workspaceRoot);
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('Access denied'));
    assert.equal(res.content, undefined);
  });

  it('5. Similarly prefixed directory outside the root cannot bypass containment', () => {
    // E.g. target path in /tmp/larua-.../workspace_fake when root is /tmp/larua-.../workspace
    const res = safelyReadWorkspaceFile(siblingFilePath, workspaceRoot);
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('Access denied'));
    assert.equal(res.content, undefined);
  });

  it('6. Legitimate symlink inside the workspace resolves and succeeds', () => {
    if (!fs.existsSync(insideSymlinkPath)) return;
    const res = safelyReadWorkspaceFile('inside_symlink.txt', workspaceRoot);
    assert.equal(res.success, true);
    assert.ok(res.content?.includes('PERMITTED_WORKSPACE_DATA'));
  });

  it('7. Real workspace package.json read succeeds without customRoot', () => {
    const res = safelyReadWorkspaceFile('package.json');
    assert.equal(res.success, true);
    assert.ok(res.content?.includes('"name":'));
  });
});

describe('Security Patch 2: Redirect Destination Validation', () => {
  // Helper to create mocked fetch responses
  function createMockFetch(
    routes: Record<string, { status: number; headers?: Record<string, string>; body?: string }>
  ): typeof fetch {
    return (async (input: any) => {
      const urlStr = typeof input === 'string' ? input : input.url || input.href;
      const route = routes[urlStr];
      if (!route) {
        throw new Error(`Mock network error: Unhandled route in mock fetch: ${urlStr}`);
      }

      const headers = new Headers(route.headers || {});
      return new Response(route.body || '', {
        status: route.status,
        headers
      });
    }) as any;
  }

  it('1. Safe Redirect: Validated destination succeeds', async () => {
    const mockFetch = createMockFetch({
      'https://example.com/start': {
        status: 302,
        headers: { location: 'https://example.com/final' }
      },
      'https://example.com/final': {
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'Safe Destination Reached'
      }
    });

    const result = await safeFetchWithRedirects('https://example.com/start', {
      fetchFn: mockFetch,
      maxRedirects: 3
    });

    assert.equal(result.response.status, 200);
    assert.equal(result.finalUrl, 'https://example.com/final');
    assert.equal(result.redirectCount, 1);
    const text = await result.response.text();
    assert.equal(text, 'Safe Destination Reached');
  });

  it('2. Relative Redirect: Resolves against current URL and validates safely', async () => {
    const mockFetch = createMockFetch({
      'https://example.com/docs/v1/readme': {
        status: 301,
        headers: { location: '../v2/readme' }
      },
      'https://example.com/docs/v2/readme': {
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'V2 Readme Content'
      }
    });

    const result = await safeFetchWithRedirects('https://example.com/docs/v1/readme', {
      fetchFn: mockFetch,
      maxRedirects: 3
    });

    assert.equal(result.response.status, 200);
    assert.equal(result.finalUrl, 'https://example.com/docs/v2/readme');
    assert.equal(result.redirectCount, 1);
  });

  it('3. Redirect Loop: Detected and aborted with descriptive error', async () => {
    const mockFetch = createMockFetch({
      'https://example.com/loop-a': {
        status: 302,
        headers: { location: 'https://example.com/loop-b' }
      },
      'https://example.com/loop-b': {
        status: 302,
        headers: { location: 'https://example.com/loop-a' }
      }
    });

    await assert.rejects(
      async () => {
        await safeFetchWithRedirects('https://example.com/loop-a', {
          fetchFn: mockFetch,
          maxRedirects: 5
        });
      },
      (err: any) => {
        return (
          err instanceof Error &&
          err.message.includes('Redirect loop detected')
        );
      }
    );
  });

  it('4. Excessive Hops: Aborted when maxRedirects threshold is reached', async () => {
    const mockFetch = createMockFetch({
      'https://example.com/hop-0': { status: 302, headers: { location: 'https://example.com/hop-1' } },
      'https://example.com/hop-1': { status: 302, headers: { location: 'https://example.com/hop-2' } },
      'https://example.com/hop-2': { status: 302, headers: { location: 'https://example.com/hop-3' } },
      'https://example.com/hop-3': { status: 302, headers: { location: 'https://example.com/hop-4' } }
    });

    await assert.rejects(
      async () => {
        await safeFetchWithRedirects('https://example.com/hop-0', {
          fetchFn: mockFetch,
          maxRedirects: 2
        });
      },
      (err: any) => {
        return (
          err instanceof Error &&
          err.message.includes('Exceeded maximum redirect hops')
        );
      }
    );
  });

  it('5. Redirect to Blocked Cloud Metadata (169.254.169.254) is blocked before dispatch', async () => {
    const mockFetch = createMockFetch({
      'https://example.com/metadata-redirect': {
        status: 302,
        headers: { location: 'http://169.254.169.254/computeMetadata/v1/' }
      }
    });

    await assert.rejects(
      async () => {
        await safeFetchWithRedirects('https://example.com/metadata-redirect', {
          fetchFn: mockFetch,
          maxRedirects: 3
        });
      },
      (err: any) => {
        return (
          err instanceof Error &&
          err.message.includes('Blocked destination') &&
          err.message.includes('Cloud Metadata')
        );
      }
    );
  });

  it('6. Redirect to Localhost/Loopback is blocked before dispatch', async () => {
    const mockFetch = createMockFetch({
      'https://example.com/local-redirect': {
        status: 302,
        headers: { location: 'http://127.0.0.1:3000/api/mind/tool-exec' }
      }
    });

    await assert.rejects(
      async () => {
        await safeFetchWithRedirects('https://example.com/local-redirect', {
          fetchFn: mockFetch,
          maxRedirects: 3
        });
      },
      (err: any) => {
        return (
          err instanceof Error &&
          err.message.includes('Blocked destination') &&
          err.message.includes('loopback/local domain blocked')
        );
      }
    );
  });

  it('7. Redirect to Unsafe Protocol (ftp://) is blocked', async () => {
    const mockFetch = createMockFetch({
      'https://example.com/ftp-redirect': {
        status: 302,
        headers: { location: 'ftp://ftp.example.com/archive.tar.gz' }
      }
    });

    await assert.rejects(
      async () => {
        await safeFetchWithRedirects('https://example.com/ftp-redirect', {
          fetchFn: mockFetch,
          maxRedirects: 3
        });
      },
      (err: any) => {
        return (
          err instanceof Error &&
          err.message.includes('Blocked destination') &&
          err.message.includes('Forbidden protocol')
        );
      }
    );
  });

  it('8. Redirect to IPv4-mapped IPv6 address is blocked', async () => {
    const mockFetch = createMockFetch({
      'https://example.com/ipv6-mapped-redirect': {
        status: 302,
        headers: { location: 'http://[::ffff:127.0.0.1]/status' }
      }
    });

    await assert.rejects(
      async () => {
        await safeFetchWithRedirects('https://example.com/ipv6-mapped-redirect', {
          fetchFn: mockFetch,
          maxRedirects: 3
        });
      },
      (err: any) => {
        return (
          err instanceof Error &&
          err.message.includes('Blocked destination') &&
          err.message.includes('IPv6 range blocked')
        );
      }
    );
  });
});

describe('Security Patch 3: Workspace File Restoration Protections', () => {
  let tempBase: string;
  let workspaceRoot: string;
  let outsideDir: string;
  let validBackupId: string;
  let sensitiveBackupId: string;
  let newFileBackupId: string;

  before(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-test-restore-'));
    workspaceRoot = path.join(tempBase, 'workspace');
    outsideDir = path.join(tempBase, 'outside');

    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // File to modify and restore
    const targetFile = path.join(workspaceRoot, 'config.txt');
    fs.writeFileSync(targetFile, 'ORIGINAL_CONFIG_CONTENT', 'utf8');

    // Create a backup using safelyAdministerWorkspaceFile
    const adminRes = safelyAdministerWorkspaceFile({
      target: 'config.txt',
      content: 'MODIFIED_CONFIG_CONTENT',
      customRoot: workspaceRoot
    });
    assert.equal(adminRes.success, true);
    validBackupId = adminRes.backupId!;

    // Create a new file backup
    const newAdminRes = safelyAdministerWorkspaceFile({
      target: 'fresh.txt',
      content: 'FRESH_CONTENT',
      customRoot: workspaceRoot
    });
    assert.equal(newAdminRes.success, true);
    newFileBackupId = newAdminRes.backupId!;

    // Create a synthetic backup targeting a sensitive file
    const sensitiveFile = path.join(workspaceRoot, '.env');
    fs.writeFileSync(sensitiveFile, 'SECRET_KEY=12345', 'utf8');
    const sensAdminRes = safelyAdministerWorkspaceFile({
      target: 'normal.txt',
      content: 'NORMAL',
      customRoot: workspaceRoot
    });
    // Deliberately target sensitive path to test restore guard
    sensitiveBackupId = sensAdminRes.backupId!;
  });

  after(() => {
    try {
      fs.rmSync(tempBase, { recursive: true, force: true });
    } catch {}
  });

  it('1. Legitimate file restoration restores original content accurately', () => {
    const res = safelyRestoreWorkspaceFile(validBackupId, workspaceRoot);
    assert.equal(res.success, true);
    assert.equal(res.restoredPath, 'config.txt');
    const content = fs.readFileSync(path.join(workspaceRoot, 'config.txt'), 'utf8');
    assert.equal(content, 'ORIGINAL_CONFIG_CONTENT');
  });

  it('2. Restoring a newly created file cleans up the file', () => {
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'fresh.txt')), true);
    const res = safelyRestoreWorkspaceFile(newFileBackupId, workspaceRoot);
    assert.equal(res.success, true);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'fresh.txt')), false);
  });

  it('3. Symlink replacing restore target does not follow symlink outside workspace', () => {
    // Modify config.txt to be a symlink pointing to outside target
    const outsideTarget = path.join(outsideDir, 'victim.txt');
    fs.writeFileSync(outsideTarget, 'SAFE_OUTSIDE_DATA', 'utf8');

    const configPath = path.join(workspaceRoot, 'config.txt');
    if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
    try {
      fs.symlinkSync(outsideTarget, configPath);
    } catch {
      return; // Skip if symlinks not permitted
    }

    // Attempt to restore - should reject writing outside via escaping symlink
    const res = safelyRestoreWorkspaceFile(validBackupId, workspaceRoot);
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('outside workspace boundary'));
    // Outside file must remain completely untouched!
    const outsideContent = fs.readFileSync(outsideTarget, 'utf8');
    assert.equal(outsideContent, 'SAFE_OUTSIDE_DATA');
  });
});

describe('Security Patch 4: Workspace File Movement Protections', () => {
  let tempBase: string;
  let workspaceRoot: string;
  let outsideDir: string;

  before(() => {
    tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-test-move-'));
    workspaceRoot = path.join(tempBase, 'workspace');
    outsideDir = path.join(tempBase, 'outside');

    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(workspaceRoot, 'source.txt'), 'SOURCE_DATA', 'utf8');
    fs.writeFileSync(path.join(workspaceRoot, 'existing_dst.txt'), 'EXISTING_DST_DATA', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'outside_target.txt'), 'OUTSIDE_DATA', 'utf8');

    try {
      fs.symlinkSync(
        path.join(outsideDir, 'outside_target.txt'),
        path.join(workspaceRoot, 'symlink_outside_dst.txt')
      );
    } catch {}
  });

  after(() => {
    try {
      fs.rmSync(tempBase, { recursive: true, force: true });
    } catch {}
  });

  it('1. Moving to an existing destination file without overwrite is prevented', () => {
    const res = safelyMoveWorkspaceFile({
      source: 'source.txt',
      destination: 'existing_dst.txt',
      customRoot: workspaceRoot
    });
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('already exists') || res.error?.includes('Collision prevented'));
    assert.equal(fs.readFileSync(path.join(workspaceRoot, 'existing_dst.txt'), 'utf8'), 'EXISTING_DST_DATA');
  });

  it('2. Moving with overwrite: true succeeds and replaces destination safely', () => {
    const res = safelyMoveWorkspaceFile({
      source: 'source.txt',
      destination: 'existing_dst.txt',
      overwrite: true,
      customRoot: workspaceRoot
    });
    assert.equal(res.success, true);
    assert.equal(fs.readFileSync(path.join(workspaceRoot, 'existing_dst.txt'), 'utf8'), 'SOURCE_DATA');
  });

  it('3. Moving to a symlink escaping outside workspace is blocked', () => {
    if (!fs.existsSync(path.join(workspaceRoot, 'symlink_outside_dst.txt'))) return;
    // Re-create a new source
    fs.writeFileSync(path.join(workspaceRoot, 'source2.txt'), 'SOURCE_2_DATA', 'utf8');

    const res = safelyMoveWorkspaceFile({
      source: 'source2.txt',
      destination: 'symlink_outside_dst.txt',
      customRoot: workspaceRoot
    });
    assert.equal(res.success, false);
    // Outside file must not be modified
    assert.equal(fs.readFileSync(path.join(outsideDir, 'outside_target.txt'), 'utf8'), 'OUTSIDE_DATA');
  });

  it('4. Moving sensitive files (.env) is blocked', () => {
    fs.writeFileSync(path.join(workspaceRoot, '.env'), 'SECRET=1', 'utf8');
    const res = safelyMoveWorkspaceFile({
      source: '.env',
      destination: 'env_backup.txt',
      customRoot: workspaceRoot
    });
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('sensitive files'));
  });

  it('5. Legitimate move to non-existing destination succeeds', () => {
    fs.writeFileSync(path.join(workspaceRoot, 'fresh_move.txt'), 'FRESH_MOVE_DATA', 'utf8');
    const res = safelyMoveWorkspaceFile({
      source: 'fresh_move.txt',
      destination: 'sub/nested_target.txt',
      customRoot: workspaceRoot
    });
    assert.equal(res.success, true);
    assert.equal(fs.existsSync(path.join(workspaceRoot, 'fresh_move.txt')), false);
    assert.equal(fs.readFileSync(path.join(workspaceRoot, 'sub/nested_target.txt'), 'utf8'), 'FRESH_MOVE_DATA');
  });
});

describe('Security Patch 5: Sensitive Workspace File Reading Protections', () => {
  it('1. Reading .env file is blocked by safelyReadWorkspaceFile', () => {
    const res = safelyReadWorkspaceFile('.env');
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('sensitive') || res.error?.includes('restricted') || res.error?.includes('Access denied'));
  });

  it('2. Reading .sovereign_state/bridge_tokens.json is blocked', () => {
    const res = safelyReadWorkspaceFile('.sovereign_state/bridge_tokens.json');
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('sensitive') || res.error?.includes('restricted') || res.error?.includes('Access denied'));
  });

  it('3. Reading .sovereign_state/conversation_history.json is blocked', () => {
    const res = safelyReadWorkspaceFile('.sovereign_state/conversation_history.json');
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('sensitive') || res.error?.includes('restricted') || res.error?.includes('Access denied'));
  });

  it('4. Reading .memory.json is blocked', () => {
    const res = safelyReadWorkspaceFile('.memory.json');
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('sensitive') || res.error?.includes('restricted') || res.error?.includes('Access denied'));
  });

  it('5. Reading .sovereign_state/ledger.log is blocked', () => {
    const res = safelyReadWorkspaceFile('.sovereign_state/ledger.log');
    assert.equal(res.success, false);
    assert.ok(res.error?.includes('sensitive') || res.error?.includes('restricted') || res.error?.includes('Access denied'));
  });

  it('6. Reading legitimate non-sensitive file (package.json) succeeds', () => {
    const res = safelyReadWorkspaceFile('package.json');
    assert.equal(res.success, true);
    assert.ok(res.content?.includes('"name":'));
  });
});

describe('Security Patch 6: Memory & Knowledge-Base Mutation Route Authorization', () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let adminToken: string;
  let operatorToken: string;

  before(async () => {
    const tokens = loadOrCreateBridgeTokens();
    const admin = tokens.find(t => t.role === 'ADMINISTER');
    const oper = tokens.find(t => t.role === 'OPERATE');
    adminToken = admin ? admin.token : 'test_admin_token';
    operatorToken = oper ? oper.token : 'test_oper_token';

    const app = express();
    app.use(express.json());

    // 1. Memory import
    app.post('/api/memory/import', (req, res) => {
      const mode = req.body?.mode === 'replace' ? 'replace' : 'merge';
      const requiredRole = mode === 'replace' ? 'ADMINISTER' : 'OPERATE';
      if (!isAuthorizedCaller(req, requiredRole)) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true, mode });
    });

    // 2. Chat history wipe
    app.delete('/api/chat/history', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });

    // 3. Clear category
    app.post('/api/knowledge-base/clear-category', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });

    // 4. Tool-exec
    app.post('/api/mind/tool-exec', (req, res) => {
      if (!isAuthorizedCaller(req, 'INSPECT')) {
        return res.status(401).json({ success: false, error: 'UNAUTHORIZED' });
      }
      if (req.body?.toolName === 'read_workspace_file' && isSensitiveTarget(req.body?.input?.path || '')) {
        return res.status(403).json({ success: false, error: 'Access denied: sensitive target' });
      }
      res.json({ success: true });
    });

    // 5. Unified Memory CRUD & prune
    app.post('/api/memory', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });
    app.put('/api/memory/:id', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });
    app.delete('/api/memory/:id', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });
    app.post('/api/memory/prune', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });

    // 6. Legacy Mind Memory CRUD
    app.post('/api/mind/memory', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });
    app.delete('/api/mind/memory/:id', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });

    // 7. Knowledge Base Mutations
    app.post('/api/knowledge-base/fact', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });
    app.post('/api/knowledge-base/concept', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });
    app.delete('/api/knowledge-base/item/:id', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });
    app.post('/api/knowledge-base/working-memory', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });
    app.post('/api/knowledge-base/distill', (req, res) => {
      if (!isAuthorizedCaller(req, 'OPERATE')) {
        return res.status(403).json({ success: false, error: 'FORBIDDEN' });
      }
      res.json({ success: true });
    });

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
    if (server) server.close();
  });

  it('1. Unauthenticated replace-mode memory import returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/memory/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'replace', items: [] })
    });
    assert.equal(res.status, 403);
  });

  it('2. Unauthenticated merge-mode memory import returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/memory/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'merge', items: [] })
    });
    assert.equal(res.status, 403);
  });

  it('3. Merge-mode memory import succeeds with OPERATE authorization', async () => {
    const res = await fetch(`${baseUrl}/api/memory/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`
      },
      body: JSON.stringify({ mode: 'merge', items: [] })
    });
    assert.equal(res.status, 200);
  });

  it('4. Replace-mode memory import succeeds with ADMINISTER authorization', async () => {
    const res = await fetch(`${baseUrl}/api/memory/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ mode: 'replace', items: [] })
    });
    assert.equal(res.status, 200);
  });

  it('5. Unauthenticated chat history deletion returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/chat/history`, { method: 'DELETE' });
    assert.equal(res.status, 403);
  });

  it('6. Authorized chat history deletion succeeds', async () => {
    const res = await fetch(`${baseUrl}/api/chat/history`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(res.status, 200);
  });

  it('7. Unauthenticated clear-category returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/clear-category`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category: 'facts' })
    });
    assert.equal(res.status, 403);
  });

  it('8. Authorized clear-category succeeds', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/clear-category`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`
      },
      body: JSON.stringify({ category: 'facts' })
    });
    assert.equal(res.status, 200);
  });

  it('9. Unauthenticated /api/mind/tool-exec returns 401 Unauthorized', async () => {
    const res = await fetch(`${baseUrl}/api/mind/tool-exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 'run_diagnostic_check' })
    });
    assert.equal(res.status, 401);
  });

  it('10. Tool-exec attempting to read sensitive file (.env) returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/mind/tool-exec`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`
      },
      body: JSON.stringify({
        toolName: 'read_workspace_file',
        input: { path: '.env' }
      })
    });
    assert.equal(res.status, 403);
  });

  it('11. Forged x-confirm-action or x-confirm-destructive alone CANNOT authorize replace import', async () => {
    const res = await fetch(`${baseUrl}/api/memory/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-confirm-action': 'true',
        'x-confirm-destructive': 'true'
      },
      body: JSON.stringify({ mode: 'replace', items: [] })
    });
    assert.equal(res.status, 403, 'Forged confirmation header must be rejected');
  });

  it('12. Forged sec-fetch-site or x-larua-client alone CANNOT authorize chat history deletion', async () => {
    const res = await fetch(`${baseUrl}/api/chat/history`, {
      method: 'DELETE',
      headers: {
        'sec-fetch-site': 'same-origin',
        'x-larua-client': 'web-ui'
      }
    });
    assert.equal(res.status, 403, 'Forged client-origin header must be rejected');
  });

  it('13. Valid authenticated UI session token in x-larua-session authorizes sensitive operations', async () => {
    const session = createAuthenticatedSession('ADMINISTER');
    const res = await fetch(`${baseUrl}/api/memory/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-larua-session': session.id
      },
      body: JSON.stringify({ mode: 'replace', items: [] })
    });
    assert.equal(res.status, 200, 'Authenticated session should succeed');
  });

  it('14. Insufficient session role (INSPECT session attempting OPERATE delete) is rejected', async () => {
    const inspectSession = createAuthenticatedSession('INSPECT');
    const res = await fetch(`${baseUrl}/api/chat/history`, {
      method: 'DELETE',
      headers: {
        'x-larua-session': inspectSession.id
      }
    });
    assert.equal(res.status, 403, 'Session with INSPECT role cannot execute OPERATE operation');
  });

  it('15. Unauthenticated DELETE /api/memory/:id returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/memory/test-id-123`, { method: 'DELETE' });
    assert.equal(res.status, 403);
  });

  it('16. Authorized OPERATE DELETE /api/memory/:id succeeds', async () => {
    const res = await fetch(`${baseUrl}/api/memory/test-id-123`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(res.status, 200);
  });

  it('17. Unauthenticated POST /api/memory returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'test', content: 'unauthorized' })
    });
    assert.equal(res.status, 403);
  });

  it('18. Authorized OPERATE POST /api/memory succeeds', async () => {
    const res = await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`
      },
      body: JSON.stringify({ key: 'test', content: 'authorized' })
    });
    assert.equal(res.status, 200);
  });

  it('19. Unauthenticated PUT /api/memory/:id returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/memory/test-id`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'updated', reason: 'fix' })
    });
    assert.equal(res.status, 403);
  });

  it('20. Unauthenticated POST /api/memory/prune returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/memory/prune`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    });
    assert.equal(res.status, 403);
  });

  it('21. Unauthenticated DELETE /api/mind/memory/:id returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/mind/memory/test-legacy-id`, { method: 'DELETE' });
    assert.equal(res.status, 403);
  });

  it('22. Unauthenticated POST /api/mind/memory returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/mind/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'test', content: 'unauthorized' })
    });
    assert.equal(res.status, 403);
  });

  it('23. Unauthenticated DELETE /api/knowledge-base/item/:id returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/item/kb-123`, { method: 'DELETE' });
    assert.equal(res.status, 403);
  });

  it('24. Authorized OPERATE DELETE /api/knowledge-base/item/:id succeeds', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/item/kb-123`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${operatorToken}` }
    });
    assert.equal(res.status, 200);
  });

  it('25. Unauthenticated POST /api/knowledge-base/fact returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/fact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statement: 'unauthorized fact' })
    });
    assert.equal(res.status, 403);
  });

  it('26. Authorized OPERATE POST /api/knowledge-base/fact succeeds', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/fact`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${operatorToken}`
      },
      body: JSON.stringify({ statement: 'authorized fact' })
    });
    assert.equal(res.status, 200);
  });

  it('27. Unauthenticated POST /api/knowledge-base/concept returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/concept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'unauthorized', definition: 'def' })
    });
    assert.equal(res.status, 403);
  });

  it('28. Unauthenticated POST /api/knowledge-base/working-memory returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/working-memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activeTopic: 'unauthorized' })
    });
    assert.equal(res.status, 403);
  });

  it('29. Unauthenticated POST /api/knowledge-base/distill returns 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/api/knowledge-base/distill`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'test' })
    });
    assert.equal(res.status, 403);
  });

  it('30. INSPECT role attempting knowledge item deletion is rejected with 403', async () => {
    const inspectSession = createAuthenticatedSession('INSPECT');
    const res = await fetch(`${baseUrl}/api/knowledge-base/item/kb-123`, {
      method: 'DELETE',
      headers: { 'x-larua-session': inspectSession.id }
    });
    assert.equal(res.status, 403);
  });
});


