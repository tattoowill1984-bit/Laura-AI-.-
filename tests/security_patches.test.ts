import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Ensure startServer() is not triggered when importing server
process.env.NODE_ENV = 'test';

import { safelyReadWorkspaceFile } from '../server';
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
