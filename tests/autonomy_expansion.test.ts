import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  dispatchChatAutonomyTool,
  safelyAdministerWorkspaceFile,
  safelyDeleteWorkspaceFile,
  safelyMoveWorkspaceFile,
  safelyRestoreWorkspaceFile,
  ALLOWED_CHAT_AUTONOMY_TOOLS,
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS
} from '../larua_control_bridge.js';
import {
  loadUnifiedMemoryStore,
  searchMemories,
  recordUnifiedMemory
} from '../larua_memory_engine.js';
import {
  autonomousSearch,
  validateUrlSafety
} from '../autonomous_web_engine.js';

describe('Larua AI — Autonomous Agent Expansion & Standing Authority Suite', () => {
  let tempDir: string;
  let tempWorkspace: string;
  let outsideDir: string;

  const stateDir = path.resolve(process.cwd(), '.sovereign_state');
  const trackedStateFiles = ['unified_memory.json', 'long_term_memory.json', 'memory_accountability_tombstones.json'];
  const stateBackups = new Map<string, string | null>();

  before(() => {
    for (const f of trackedStateFiles) {
      const p = path.join(stateDir, f);
      stateBackups.set(p, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
    }

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-autonomy-test-'));
    tempWorkspace = path.join(tempDir, 'workspace');
    outsideDir = path.join(tempDir, 'outside');

    fs.mkdirSync(tempWorkspace, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // Seed test files
    fs.writeFileSync(path.join(tempWorkspace, 'existing.txt'), 'ORIGINAL_CONTENT_V1', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'forbidden.txt'), 'OUTSIDE_FORBIDDEN_DATA', 'utf8');

    // Escaping symlink
    try {
      fs.symlinkSync(path.join(outsideDir, 'forbidden.txt'), path.join(tempWorkspace, 'symlink_escape.txt'));
    } catch {}
  });

  after(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
    for (const [p, backup] of stateBackups.entries()) {
      try {
        if (backup !== null) {
          fs.writeFileSync(p, backup, 'utf8');
        } else if (fs.existsSync(p)) {
          fs.unlinkSync(p);
        }
      } catch {}
    }
  });

  // ==========================================
  // SUITE 1: STANDING INSPECT PERMISSION CHECKS
  // ==========================================
  describe('1. Standing INSPECT Tier Capabilities', () => {
    it('executes larua_get_health with standing authority', async () => {
      const res = await dispatchChatAutonomyTool('larua_get_health', {});
      assert.equal(res.success, true);
      assert.equal(res.data.status, 'operational');
      assert.equal(res.data.permissionMode, 'STANDING_INSPECT_OPERATE');
      assert.ok(typeof res.data.uptimeSec === 'number');
    });

    it('executes larua_inspect_file within workspace boundary', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_inspect_file',
        { path: 'existing.txt' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, true);
      assert.equal(res.data.content, 'ORIGINAL_CONTENT_V1');
      assert.ok(res.data.sha256);
    });

    it('executes larua_list_directory within workspace boundary', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_list_directory',
        { path: '.' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, true);
      const names = res.data.entries.map((e: any) => e.name);
      assert.ok(names.includes('existing.txt'));
    });

    it('executes larua_get_diagnostics with memory and CPU telemetry', async () => {
      const res = await dispatchChatAutonomyTool('larua_get_diagnostics', {});
      assert.equal(res.success, true);
      assert.ok(typeof res.data.uptimeSec === 'number');
      assert.ok(typeof res.data.memory.heapUsedMB === 'number');
    });
  });

  // ==========================================
  // SUITE 2: STANDING OPERATE WORKSPACE FILE CONTROLS
  // ==========================================
  describe('2. Standing OPERATE Workspace File Modification, Deletion & Recovery', () => {
    let createdBackupId: string;
    let modifiedBackupId: string;

    it('creates a new workspace file with atomic backup snapshot', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_write_file',
        {
          path: 'src/generated_module.ts',
          content: 'export const AUTONOMOUS_FLAG = true;\n'
        },
        { customRoot: tempWorkspace }
      );

      assert.equal(res.success, true);
      assert.ok(res.data.backupId);
      createdBackupId = res.data.backupId;
      assert.ok(res.data.bytesWritten > 0);

      // Verify file exists on disk
      const fullPath = path.join(tempWorkspace, 'src', 'generated_module.ts');
      assert.ok(fs.existsSync(fullPath));
      assert.equal(fs.readFileSync(fullPath, 'utf8'), 'export const AUTONOMOUS_FLAG = true;\n');
    });

    it('edits an existing file and saves prior version in backup snapshot', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_write_file',
        {
          path: 'existing.txt',
          content: 'MODIFIED_CONTENT_V2'
        },
        { customRoot: tempWorkspace }
      );

      assert.equal(res.success, true);
      assert.ok(res.data.backupId);
      modifiedBackupId = res.data.backupId;

      const fullPath = path.join(tempWorkspace, 'existing.txt');
      assert.equal(fs.readFileSync(fullPath, 'utf8'), 'MODIFIED_CONTENT_V2');
    });

    it('restores previous file version using backup snapshot ID', async () => {
      const restoreRes = await dispatchChatAutonomyTool(
        'larua_restore_file',
        { backupId: modifiedBackupId },
        { customRoot: tempWorkspace }
      );

      assert.equal(restoreRes.success, true);
      const fullPath = path.join(tempWorkspace, 'existing.txt');
      assert.equal(fs.readFileSync(fullPath, 'utf8'), 'ORIGINAL_CONTENT_V1');
    });

    it('safely deletes a file with pre-deletion backup snapshot', async () => {
      const fileToDelete = 'temp_scratch.txt';
      fs.writeFileSync(path.join(tempWorkspace, fileToDelete), 'SCRATCH_DATA', 'utf8');

      const delRes = await dispatchChatAutonomyTool(
        'larua_delete_file',
        { path: fileToDelete },
        { customRoot: tempWorkspace }
      );

      assert.equal(delRes.success, true);
      assert.ok(delRes.data.backupId);
      assert.equal(fs.existsSync(path.join(tempWorkspace, fileToDelete)), false);

      // Restore deleted file using backup
      const restoreRes = await dispatchChatAutonomyTool(
        'larua_restore_file',
        { backupId: delRes.data.backupId },
        { customRoot: tempWorkspace }
      );
      assert.equal(restoreRes.success, true);
      assert.equal(fs.existsSync(path.join(tempWorkspace, fileToDelete)), true);
      assert.equal(fs.readFileSync(path.join(tempWorkspace, fileToDelete), 'utf8'), 'SCRATCH_DATA');
    });

    it('moves a workspace file safely to a new destination', async () => {
      const src = 'file_to_move.txt';
      const dst = 'moved/nested_file.txt';
      fs.writeFileSync(path.join(tempWorkspace, src), 'MOVE_TEST_DATA', 'utf8');

      const mvRes = await dispatchChatAutonomyTool(
        'larua_move_file',
        { source: src, destination: dst },
        { customRoot: tempWorkspace }
      );

      assert.equal(mvRes.success, true);
      assert.equal(fs.existsSync(path.join(tempWorkspace, src)), false);
      assert.equal(fs.existsSync(path.join(tempWorkspace, dst)), true);
      assert.equal(fs.readFileSync(path.join(tempWorkspace, dst), 'utf8'), 'MOVE_TEST_DATA');
    });
  });

  // ==========================================
  // SUITE 3: BOUNDARY CONTAINMENT & CREDENTIAL PROTECTION
  // ==========================================
  describe('3. Strict Boundary Containment & Anti-Escalation Safeguards', () => {
    it('blocks writing outside workspace boundary via path traversal', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_write_file',
        { path: '../../outside/hacked.txt', content: 'MALICIOUS' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, false);
      assert.ok(res.error?.includes('outside workspace boundary'));
    });

    it('blocks deleting outside workspace boundary', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_delete_file',
        { path: '../../outside/forbidden.txt' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, false);
      assert.ok(res.error?.includes('outside workspace boundary'));
    });

    it('blocks writing to sensitive environment or credential files', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_write_file',
        { path: '.env', content: 'SECRET=exposed' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, false);
      assert.ok(res.error?.includes('sensitive credentials'));
    });

    it('blocks writing to bridge token storage file', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_write_file',
        { path: '.sovereign_state/bridge_tokens.json', content: '[]' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, false);
      assert.ok(res.error?.includes('sensitive credentials'));
    });

    it('blocks deleting sensitive files (.env)', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_delete_file',
        { path: '.env' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, false);
      assert.ok(res.error?.includes('sensitive credentials'));
    });

    it('rejects critical system file modification without explicitApproval', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_write_file',
        { path: 'package.json', content: '{}' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, false);
      assert.ok(res.error?.includes('Explicit approval'));
    });

    it('rejects null byte injections in file paths', async () => {
      const res = await dispatchChatAutonomyTool(
        'larua_write_file',
        { path: 'safe\0.txt', content: 'bad' },
        { customRoot: tempWorkspace }
      );
      assert.equal(res.success, false);
      assert.ok(res.error?.includes('INVALID_ARGUMENTS'));
    });
  });

  // ==========================================
  // SUITE 4: APPROVED DEVELOPMENT COMMANDS
  // ==========================================
  describe('4. Approved Development Command Execution (OPERATE)', () => {
    it('executes approved "diagnostics" command without shell interpretation', async () => {
      const res = await dispatchChatAutonomyTool('larua_run_command', { command: 'diagnostics' });
      assert.equal(res.success, true);
      assert.equal(res.data.exitCode, 0);
      assert.ok(res.data.stdout.includes('uptime'));
      assert.ok(res.data.durationMs >= 0);
    });

    it('rejects unapproved arbitrary shell commands (rm, bash, cat, curl)', async () => {
      const res1 = await dispatchChatAutonomyTool('larua_run_command', { command: 'bash' });
      assert.equal(res1.success, false);
      assert.ok(res1.error?.includes('DISALLOWED_COMMAND'));

      const res2 = await dispatchChatAutonomyTool('larua_run_command', { command: 'rm -rf /' });
      assert.equal(res2.success, false);
      assert.ok(res2.error?.includes('DISALLOWED_COMMAND'));
    });

    it('rejects arbitrary tool names outside autonomy allowlist', async () => {
      const res = await dispatchChatAutonomyTool('larua_grant_admin_token', { role: 'ADMINISTER' });
      assert.equal(res.success, false);
      assert.ok(res.error?.includes('PERMISSION_DENIED'));
    });
  });

  // ==========================================
  // SUITE 5: DELIBERATE EPISTEMIC MEMORY VAULT OPERATIONS
  // ==========================================
  describe('5. Deliberate Epistemic Memory Vault Operations (OPERATE & INSPECT)', () => {
    const runId = Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const testFactKey = 'autonomous_fact_' + runId;

    it('calibrates unverified memory writes below certainty while deliberately recording into unified vault', async () => {
      const recordRes = await dispatchChatAutonomyTool('larua_record_memory', {
        type: 'VERIFIED_FACT',
        key: testFactKey,
        content: `Autonomous engine recorded standing OPERATE observation for session ${runId}.`,
        confidence: 1.0,
        tags: ['autonomy', 'verification'],
        pinned: true
      });

      assert.equal(recordRes.success, true);
      assert.ok(recordRes.data.item);
      assert.equal(recordRes.data.item.key, testFactKey);
      assert.equal(recordRes.data.item.type, 'VERIFIED_FACT');
      assert.ok(recordRes.data.item.confidence <= 0.78, 'Unverified write must not auto-assign certainty 1.0');
    });

    it('deliberately queries and retrieves recorded memory via larua_search_memory', async () => {
      const searchRes = await dispatchChatAutonomyTool('larua_search_memory', {
        query: testFactKey,
        limit: 5
      });

      assert.equal(searchRes.success, true);
      assert.ok(searchRes.data.count > 0);
      const found = searchRes.data.results.find((r: any) => r.item.key === testFactKey);
      assert.ok(found, 'Recorded memory must be retrievable by key query');
      assert.ok(found.relevanceScore > 50);
    });

    it('records and then verifies/promotes an INFERENCE to VERIFIED_FACT', async () => {
      const inferenceId = Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      const inferenceKey = 'autonomous_inference_' + inferenceId;

      // 1. Record tentative inference
      const recRes = await dispatchChatAutonomyTool('larua_record_memory', {
        type: 'INFERENCE',
        key: inferenceKey,
        content: `Initial hypothesis on memory durability for run ${inferenceId}.`,
        confidence: 0.65
      });
      assert.equal(recRes.success, true);
      assert.equal(recRes.data.item.type, 'INFERENCE');

      // 2. Deliberately promote to VERIFIED_FACT
      const verRes = await dispatchChatAutonomyTool('larua_verify_memory', {
        key: inferenceKey,
        reason: 'Empirical multi-run test verification completed with 100% pass.'
      });
      assert.equal(verRes.success, true);
      assert.equal(verRes.data.item.type, 'VERIFIED_FACT');
      assert.equal(verRes.data.item.confidence, 1.0);
    });

    it('archives or deletes memory via larua_delete_memory', async () => {
      const ephemeralKey = 'ephemeral_mem_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);

      await dispatchChatAutonomyTool('larua_record_memory', {
        type: 'UNFINISHED_TASK',
        key: ephemeralKey,
        content: `Temporary task ${ephemeralKey} to verify deletion lifecycle.`
      });

      const delRes = await dispatchChatAutonomyTool('larua_delete_memory', {
        key: ephemeralKey,
        hardDelete: true
      });

      assert.equal(delRes.success, true);
      assert.equal(delRes.data.deletedCount, 1);
    });

    it('rejects invalid memory types or missing keys', async () => {
      const invalidTypeRes = await dispatchChatAutonomyTool('larua_record_memory', {
        type: 'UNSUPPORTED_TYPE',
        key: 'bad_type',
        content: 'data'
      });
      assert.equal(invalidTypeRes.success, false);
      assert.ok(invalidTypeRes.error?.includes('INVALID_ARGUMENTS'));

      const emptyKeyRes = await dispatchChatAutonomyTool('larua_record_memory', {
        type: 'VERIFIED_FACT',
        key: '',
        content: 'data'
      });
      assert.equal(emptyKeyRes.success, false);
      assert.ok(emptyKeyRes.error?.includes('INVALID_ARGUMENTS'));
    });
  });

  // ==========================================
  // SUITE 6: TOOL DECLARATIONS CONFORMANCE
  // ==========================================
  describe('6. Tool Declarations Schema & Conformance', () => {
    it('exposes all 13 autonomous tools in CHAT_AUTONOMOUS_TOOL_DECLARATIONS', () => {
      assert.equal(CHAT_AUTONOMOUS_TOOL_DECLARATIONS.length, 13);
      const names = CHAT_AUTONOMOUS_TOOL_DECLARATIONS.map(d => d.name);
      for (const expected of ALLOWED_CHAT_AUTONOMY_TOOLS) {
        assert.ok(names.includes(expected), `Missing declaration for ${expected}`);
      }
    });

    it('all tool declarations have valid parameter objects and descriptions', () => {
      for (const decl of CHAT_AUTONOMOUS_TOOL_DECLARATIONS) {
        assert.ok(decl.name, 'Tool must have name');
        assert.ok(decl.description, `Tool ${decl.name} must have description`);
        assert.equal(decl.parameters.type, 'OBJECT');
        assert.ok(typeof decl.parameters.properties === 'object');
      }
    });
  });

  // ==========================================
  // SUITE 7: SURGICAL PATCH 01 REGRESSION TESTS
  // ==========================================
  describe('7. Surgical Patch 01: Honest Search Reporting & Manifest Validation', () => {
    const originalFetch = globalThis.fetch;

    after(() => {
      globalThis.fetch = originalFetch;
    });

    it('1. When both real search providers fail, reports failure without fabricated sources', async () => {
      // Mock failing primary (Gemini client throws)
      const mockGemini = {
        models: {
          generateContent: async () => {
            throw new Error('Google grounding connection timeout');
          }
        }
      };

      // Mock failing secondary (network fetch throws)
      globalThis.fetch = async () => {
        throw new Error('DuckDuckGo crawler network unreachable');
      };

      const result = await autonomousSearch('unreachable_query_' + Date.now(), 6, mockGemini);

      // Must explicitly report failure
      assert.equal(result.success, false);
      assert.ok(result.error?.includes('failed'));
      // Must contain ZERO fabricated results (no Wikipedia, no DuckDuckGo fake URL)
      assert.equal(result.results.length, 0);
      assert.equal(Array.isArray(result.results), true);
      // Summary must not claim sources were retrieved
      assert.ok(!result.summary.toLowerCase().includes('wikipedia'));
      assert.ok(!result.summary.includes('Grounded in live internet crawl'));
      assert.ok(result.summary.includes('Search execution failed'));
    });

    it('2. When primary provider fails but secondary provider returns genuine results, results remain usable', async () => {
      const mockGemini = {
        models: {
          generateContent: async () => {
            throw new Error('Google Grounding unavailable');
          }
        }
      };

      const sampleHtml = `
        <html><body>
          <div class="result">
            <a class="result__url" href="https://example.org/genuine-doc"></a>
            <a class="result__snippet" href="https://example.org/genuine-doc">Authentic extracted documentation snippet for research.</a>
          </div>
        </body></html>
      `;

      globalThis.fetch = async () => {
        return new Response(sampleHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
      };

      const result = await autonomousSearch('quantum_algorithms_' + Date.now(), 5, mockGemini);

      assert.equal(result.success, true);
      assert.equal(result.source, 'autonomous_crawler');
      assert.equal(result.results.length, 1);
      assert.equal(result.results[0].url, 'https://example.org/genuine-doc');
      assert.equal(result.results[0].snippet, 'Authentic extracted documentation snippet for research.');
      assert.equal(result.results[0].domain, 'example.org');
      assert.ok(result.summary.includes('retrieved 1 verified listings'));
    });

    it('3. A successful search with zero results is distinguishable from a provider failure', async () => {
      const mockGeminiEmpty = {
        models: {
          generateContent: async () => {
            return {
              text: 'Search executed thoroughly, but no web documentation matches query.',
              candidates: [{ groundingMetadata: { groundingChunks: [] } }]
            };
          }
        }
      };

      const result = await autonomousSearch('obscure_unique_term_' + Date.now(), 6, mockGeminiEmpty);

      // Search completed successfully with 0 results
      assert.equal(result.success, true);
      assert.equal(result.error, undefined);
      assert.equal(result.results.length, 0);
      assert.equal(result.source, 'google_grounding');
      assert.ok(result.summary.includes('Search executed thoroughly'));
    });

    it('4. Genuine search results retain expected response structure and citation behavior', async () => {
      const mockGeminiWithResults = {
        models: {
          generateContent: async () => {
            return {
              text: 'Foundational review of autonomous cognitive architectures in 2026.',
              candidates: [
                {
                  groundingMetadata: {
                    groundingChunks: [
                      {
                        web: {
                          title: 'Autonomous AI Survey 2026',
                          uri: 'https://research.ai/survey-2026.pdf'
                        }
                      }
                    ]
                  }
                }
              ]
            };
          }
        }
      };

      const result = await autonomousSearch('autonomous_survey_' + Date.now(), 6, mockGeminiWithResults);

      assert.equal(result.success, true);
      assert.equal(result.source, 'google_grounding');
      assert.equal(result.results.length, 1);
      assert.equal(result.results[0].title, 'Autonomous AI Survey 2026');
      assert.equal(result.results[0].url, 'https://research.ai/survey-2026.pdf');
      assert.equal(result.results[0].domain, 'research.ai');
      assert.equal(result.results[0].source, 'Google Search');
      assert.equal(result.summary, 'Foundational review of autonomous cognitive architectures in 2026.');
    });

    it('5. Existing SSRF and network-safety protections remain intact', () => {
      // Cloud metadata IP blocked
      assert.equal(validateUrlSafety('http://169.254.169.254/computeMetadata/v1/').safe, false);
      // Loopback blocked
      assert.equal(validateUrlSafety('http://127.0.0.1:3000/api/mind/state').safe, false);
      assert.equal(validateUrlSafety('http://localhost/admin').safe, false);
      // Private RFC 1918 ranges blocked
      assert.equal(validateUrlSafety('http://10.0.0.1/private').safe, false);
      assert.equal(validateUrlSafety('http://192.168.1.1/router').safe, false);
      assert.equal(validateUrlSafety('http://172.20.0.5/internal').safe, false);
      // Unsafe protocols blocked
      assert.equal(validateUrlSafety('ftp://files.example.com/archive.zip').safe, false);
      assert.equal(validateUrlSafety('file:///etc/passwd').safe, false);
      // Legitimate public HTTPS URL allowed
      assert.equal(validateUrlSafety('https://en.wikipedia.org/wiki/Robotics').safe, true);
    });

    it('6. metadata.json remains valid and all unrelated fields remain unchanged', () => {
      const metadataRaw = fs.readFileSync(path.join(process.cwd(), 'metadata.json'), 'utf8');
      const metadata = JSON.parse(metadataRaw);

      // Verify name and description intact
      assert.equal(metadata.name, 'LARUA AI');
      assert.ok(typeof metadata.description === 'string' && metadata.description.includes('Personal AI Assistant'));
      // Verify microphone permission removed
      assert.equal(Array.isArray(metadata.requestFramePermissions), true);
      assert.equal(metadata.requestFramePermissions.length, 0);
      assert.ok(!metadata.requestFramePermissions.includes('microphone'));
      // Verify majorCapabilities preserved
      assert.ok(Array.isArray(metadata.majorCapabilities));
      assert.ok(metadata.majorCapabilities.includes('MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API'));
    });
  });
});
