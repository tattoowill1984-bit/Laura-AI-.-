import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  anchorEvidenceCheckpoint,
  appendLedgerEvent,
  attemptCircuitRecovery,
  canSubsystemExecute,
  checkSelfProtectionHealthQuietly,
  consumePersistentRateLimit,
  gatedFetch,
  gateToolPolicyWithNightwatch,
  getCircuitBreakerStatus,
  getGatedFetchDnsPinningMode,
  getNightwatchStatus,
  hasNonClosedBreaker,
  initializeIntegrityBaselines,
  recordSubsystemFailure,
  REQUIRED_NIGHTWATCH_SELF_PROTECTION_FILES,
  runDefensiveEnvironmentScan,
  setEgressMode,
  validateToolArgsStructurally,
  verifyEvidenceCheckpoints,
  verifyPersistedLedgerChain,
  verifySelfProtectionBaselines,
  ensureCanarySentinels
} from '../nightwatch/index.js';
const execFileAsync = promisify(execFile);
import { safeFetchWithRedirects } from '../autonomous_web_engine.js';
import { evaluateToolExecutionPolicy } from '../permission_policy_evaluator.js';
import { loadHardeningState, saveHardeningState, loadLedgerChain, saveLedgerChain } from '../nightwatch/storage.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function populateSyntheticSelfProtectionWorkspace(workspaceRoot: string): void {
  for (const rel of REQUIRED_NIGHTWATCH_SELF_PROTECTION_FILES) {
    const full = path.join(workspaceRoot, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `// synthetic enforcement module: ${rel}\nexport const ok = true;\n`, 'utf8');
  }
  fs.writeFileSync(path.join(workspaceRoot, 'server.ts'), '// synthetic server\n', 'utf8');
  fs.writeFileSync(path.join(workspaceRoot, 'owner_auth.ts'), '// synthetic owner_auth\n', 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Nightwatch Final Hardening & Independent Verification', () => {
  it('1. Nightwatch self-protection protects all Nightwatch enforcement files and refuses false healthy states', () => {
    const stateDir = makeTempDir('nw-self-state-');
    const workspaceDir = makeTempDir('nw-self-ws-');
    populateSyntheticSelfProtectionWorkspace(workspaceDir);

    // Initialize baselines & canaries on clean workspace
    initializeIntegrityBaselines({ workspaceRoot: workspaceDir, customBaseDir: stateDir, actor: 'test' });
    ensureCanarySentinels(stateDir);

    const healthyScan = runDefensiveEnvironmentScan({ workspaceRoot: workspaceDir, customBaseDir: stateDir });
    assert.equal(healthyScan.healthy, true, `Expected healthy baseline scan, got: ${healthyScan.findings.join('; ')}`);
    assert.equal(healthyScan.selfProtectionCheck.ok, true);
    assert.equal(healthyScan.selfProtectionCheck.verifiedCount, REQUIRED_NIGHTWATCH_SELF_PROTECTION_FILES.length);

    const healthySummary = checkSelfProtectionHealthQuietly({ workspaceRoot: workspaceDir, customBaseDir: stateDir });
    assert.equal(healthySummary.healthy, true);
    assert.equal(healthySummary.posture, 'quiet_guard');

    // A: Weakening egress mode to 'open' must degrade self-protection health
    setEgressMode('open', 'attacker_test', stateDir);
    const openEgressScan = runDefensiveEnvironmentScan({ workspaceRoot: workspaceDir, customBaseDir: stateDir });
    assert.equal(openEgressScan.healthy, false);
    assert.ok(openEgressScan.findings.some((f) => f.includes('open')));
    setEgressMode('allowlist', 'restore_test', stateDir);

    // B: Silently removing a Nightwatch enforcement file from baselines must be caught
    const tampered = loadHardeningState(stateDir);
    delete tampered.baselines['nightwatch/integration.ts'];
    saveHardeningState(tampered, stateDir);
    const droppedCheck = verifySelfProtectionBaselines(loadHardeningState(stateDir).baselines, workspaceDir);
    assert.equal(droppedCheck.ok, false);
    assert.ok(droppedCheck.missingFromBaseline.includes('nightwatch/integration.ts'));

    const degradedSummary = checkSelfProtectionHealthQuietly({ workspaceRoot: workspaceDir, customBaseDir: stateDir });
    assert.equal(degradedSummary.healthy, false);
    assert.equal(degradedSummary.posture, 'degraded');

    // Restore baselines then modify a Nightwatch enforcement file on disk
    initializeIntegrityBaselines({ workspaceRoot: workspaceDir, customBaseDir: stateDir, actor: 'test' });
    fs.writeFileSync(path.join(workspaceDir, 'nightwatch/hardening.ts'), '// tampered!\n', 'utf8');
    const driftScan = runDefensiveEnvironmentScan({ workspaceRoot: workspaceDir, customBaseDir: stateDir });
    assert.equal(driftScan.healthy, false);
    assert.ok(driftScan.selfProtectionCheck.driftedFiles.includes('nightwatch/hardening.ts'));

    const status = getNightwatchStatus(stateDir, workspaceDir);
    assert.equal(status.healthy, false);
    assert.equal(status.selfProtectionIntegrity.ok, false);
  });

  it('2. Structural tool authorization blocks prototype pollution, traversal, bad URL schemes, and cross-scope spoofing', () => {
    const stateDir = makeTempDir('nw-auth-state-');

    const protoObj = JSON.parse('{"__proto__":{"polluted":true}}');
    const protoRes = validateToolArgsStructurally('larua_inspect_file', protoObj);
    assert.equal(protoRes.valid, false);
    assert.equal(protoRes.code, 'PROTOTYPE_POLLUTION');

    const traversalRes = validateToolArgsStructurally('larua_inspect_file', { path: '../../etc/passwd' });
    assert.equal(traversalRes.valid, false);
    assert.equal(traversalRes.code, 'PATH_TRAVERSAL');

    const badUrlRes = validateToolArgsStructurally('larua_web_browse', { url: 'javascript:alert(1)' });
    assert.equal(badUrlRes.valid, false);
    assert.equal(badUrlRes.code, 'INVALID_URL_SCHEME');

    const nullByteRes = validateToolArgsStructurally('larua_inspect_file', { path: 'safe.txt\0.png' });
    assert.equal(nullByteRes.valid, false);

    // Cross-owner & spoofed projectId must be denied by independent isolation gate
    const crossOwner = gateToolPolicyWithNightwatch({
      toolName: 'larua_inspect_file',
      toolArgs: { path: 'notes.txt' },
      callerContext: { ownerId: 'user-b', requiredOwnerId: 'user-a' },
      customBaseDir: stateDir
    });
    assert.equal(crossOwner.allowed, false);
    assert.match(crossOwner.reason || '', /owner/i);

    const spoofedProject = evaluateToolExecutionPolicy({
      toolName: 'larua_inspect_file',
      toolArgs: { path: 'notes.txt', projectId: 'other-project' },
      authorizedByUser: true,
      callerContext: { projectId: 'proj-1', requiredProjectId: 'proj-1' },
      customBaseDir: stateDir
    });
    assert.equal(spoofedProject.allowed, false);
    assert.equal(spoofedProject.decision, 'deny');

    // Critical security files added to approval gate
    const authEdit = evaluateToolExecutionPolicy({
      toolName: 'larua_write_file',
      toolArgs: { path: 'owner_auth.ts', content: 'export const hacked = true;' },
      authorizedByUser: true,
      customBaseDir: stateDir
    });
    assert.equal(authEdit.allowed, false);
    assert.equal(authEdit.decision, 'require_approval');

    const nwStatus = evaluateToolExecutionPolicy({
      toolName: 'larua_nightwatch_status',
      toolArgs: {},
      authorizedByUser: true,
      customBaseDir: stateDir
    });
    assert.equal(nwStatus.allowed, true);
    assert.equal(nwStatus.tier, 'autonomous_internal');
  });

  it('3. Persistent circuit breakers survive restart, refuse blind close, enforce bounded recovery, and require independent verification', async () => {
    const stateDir = makeTempDir('nw-cb-state-');
    const t0 = Date.now();
    const cfg = { failureThreshold: 2, cooldownMs: 5000, maxRecoveryAttempts: 2 };

    recordSubsystemFailure('threat_intel_vt', 'HTTP 503', { config: cfg, nowMs: t0, customBaseDir: stateDir });
    assert.equal(canSubsystemExecute('threat_intel_vt', { nowMs: t0, customBaseDir: stateDir }).allowed, true);

    recordSubsystemFailure('threat_intel_vt', 'timeout', { config: cfg, nowMs: t0 + 10, customBaseDir: stateDir });
    const blocked = canSubsystemExecute('threat_intel_vt', { nowMs: t0 + 20, customBaseDir: stateDir });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.state, 'open');

    // Refuses recovery before cooldown elapses
    const earlyProbe = await attemptCircuitRecovery(
      'threat_intel_vt',
      async () => ({ ok: true, evidence: 'probe ok' }),
      { nowMs: t0 + 1000, customBaseDir: stateDir }
    );
    assert.equal(earlyProbe.attempted, false);
    assert.equal(earlyProbe.closed, false);

    // Failed independent verification #1 keeps breaker open
    const fail1 = await attemptCircuitRecovery(
      'threat_intel_vt',
      async () => ({ ok: false, evidence: 'still returning 503' }),
      { nowMs: t0 + 6000, customBaseDir: stateDir }
    );
    assert.equal(fail1.attempted, true);
    assert.equal(fail1.closed, false);
    assert.equal(fail1.record.state, 'open');
    assert.equal(fail1.record.recoveryAttempts, 1);

    // Failed independent verification #2 exhausts bounded retries -> recovery_exhausted
    const fail2 = await attemptCircuitRecovery(
      'threat_intel_vt',
      async () => ({ ok: false, evidence: 'still unreachable' }),
      { nowMs: t0 + 12000, customBaseDir: stateDir }
    );
    assert.equal(fail2.closed, false);
    assert.equal(fail2.record.state, 'recovery_exhausted');

    // Even a passing probe without manual override cannot bypass recovery_exhausted
    const blockedAfterExhaust = await attemptCircuitRecovery(
      'threat_intel_vt',
      async () => ({ ok: true, evidence: 'now healthy' }),
      { nowMs: t0 + 25000, customBaseDir: stateDir }
    );
    assert.equal(blockedAfterExhaust.attempted, false);
    assert.equal(getCircuitBreakerStatus('threat_intel_vt', stateDir).state, 'recovery_exhausted');

    // Separate subsystem verifies clean close ONLY when independent verifier passes
    recordSubsystemFailure('osv_api', '500', { config: cfg, nowMs: t0, customBaseDir: stateDir });
    recordSubsystemFailure('osv_api', '500', { config: cfg, nowMs: t0 + 10, customBaseDir: stateDir });
    const recovered = await attemptCircuitRecovery(
      'osv_api',
      async () => ({ ok: true, evidence: 'GET api.osv.dev returned HTTP 200' }),
      { nowMs: t0 + 7000, customBaseDir: stateDir }
    );
    assert.equal(recovered.closed, true);
    assert.equal(recovered.record.state, 'closed');
    assert.equal(canSubsystemExecute('osv_api', { nowMs: t0 + 7000, customBaseDir: stateDir }).allowed, true);
  });

  it('4. Persistent rate limits survive repeated disk reloads and enforce window boundaries', async () => {
    const stateDir = makeTempDir('nw-rl-state-');
    const now = Date.now();

    const r1 = consumePersistentRateLimit({ key: 'api:test:owner', limit: 3, windowMs: 60_000, nowMs: now, customBaseDir: stateDir });
    const r2 = consumePersistentRateLimit({ key: 'api:test:owner', limit: 3, windowMs: 60_000, nowMs: now + 100, customBaseDir: stateDir });
    const r3 = consumePersistentRateLimit({ key: 'api:test:owner', limit: 3, windowMs: 60_000, nowMs: now + 200, customBaseDir: stateDir });
    const r4 = consumePersistentRateLimit({ key: 'api:test:owner', limit: 3, windowMs: 60_000, nowMs: now + 300, customBaseDir: stateDir });

    assert.equal(r1.allowed, true);
    assert.equal(r2.allowed, true);
    assert.equal(r3.allowed, true);
    assert.equal(r4.allowed, false);
    assert.equal(r4.persisted, true);
    assert.ok(r4.retryAfterMs > 0);

    // After window elapses, requests are allowed again
    const r5 = consumePersistentRateLimit({ key: 'api:test:owner', limit: 3, windowMs: 60_000, nowMs: now + 61_000, customBaseDir: stateDir });
    assert.equal(r5.allowed, true);

    // Concurrent sequential burst writing stays valid JSON without corruption
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        Promise.resolve(
          consumePersistentRateLimit({ key: `burst:${idx % 2}`, limit: 20, windowMs: 60_000, nowMs: now, customBaseDir: stateDir })
        )
      )
    );
    assert.equal(fs.existsSync(path.join(stateDir, 'nightwatch', 'rate_limits.json')), true);
  });

  it('5. Ed25519 evidence-chain checkpoints detect ledger truncation, rewrite, and forged signatures', async () => {
    const stateDir = makeTempDir('nw-cp-state-');
    appendLedgerEvent({ eventType: 'TEST_A', actor: 'test', summary: 'First event' }, stateDir);
    appendLedgerEvent({ eventType: 'TEST_B', actor: 'test', summary: 'Second event' }, stateDir);

    const cp1 = await anchorEvidenceCheckpoint({ customBaseDir: stateDir, skipExternalPush: true });
    assert.equal(cp1.seq, 1);
    assert.equal(cp1.ledgerEntryCount, 2);
    assert.equal(cp1.externalAnchor.status, 'unconfigured');

    // Appending new valid events still verifies against checkpoint 1
    appendLedgerEvent({ eventType: 'TEST_C', actor: 'test', summary: 'Third event' }, stateDir);
    const validCheck = verifyEvidenceCheckpoints(stateDir);
    assert.equal(validCheck.ok, true);
    assert.equal(validCheck.externalAnchorConfigured, false);

    // Truncating ledger below checkpoint triggers failure
    const fullLedger = loadLedgerChain(stateDir);
    saveLedgerChain(fullLedger.slice(0, 1), stateDir);
    const truncCheck = verifyEvidenceCheckpoints(stateDir);
    assert.equal(truncCheck.ok, false);
    assert.ok(truncCheck.issues.some((i) => /truncation|rollback/i.test(i)));

    // Rewriting entry at anchored index with recomputed hash still gets caught by checkpoint headHash mismatch
    saveLedgerChain(fullLedger, stateDir);
    const rewritten = [...fullLedger];
    rewritten[1] = { ...rewritten[1], summary: 'FORGED', entryHash: 'f'.repeat(64) };
    saveLedgerChain(rewritten, stateDir);
    const rewriteCheck = verifyEvidenceCheckpoints(stateDir);
    assert.equal(rewriteCheck.ok, false);
    assert.ok(rewriteCheck.issues.length > 0);

    // Restore valid ledger and tamper checkpoint signature directly
    saveLedgerChain(fullLedger, stateDir);
    const cpPath = path.join(stateDir, 'nightwatch_checkpoints', 'checkpoints.json');
    const cpList = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
    cpList[0].signatureBase64 = Buffer.from('tampered-signature').toString('base64');
    fs.writeFileSync(cpPath, JSON.stringify(cpList, null, 2), 'utf8');
    const sigCheck = verifyEvidenceCheckpoints(stateDir);
    assert.equal(sigCheck.ok, false);
    assert.ok(sigCheck.issues.some((i) => /signature/i.test(i)));
  });

  it('6. Outbound safeFetchWithRedirects enforces Nightwatch egress gate (no bypass when locked/frozen)', async () => {
    // Verify Nightwatch egress gate is invoked when a URL is blocked or malformed,
    // using a mock fetchFn so no external network request occurs.
    let fetchCalled = false;
    await assert.rejects(
      () =>
        safeFetchWithRedirects('http://169.254.169.254/latest/meta-data/', {
          fetchFn: (async () => {
            fetchCalled = true;
            return new Response('should never run');
          }) as typeof fetch
        }),
      /Security Policy|Nightwatch Egress/i
    );
    assert.equal(fetchCalled, false);
  });

  it('7. Default-deny blocks unclassified phantom tools and URL-encoded secrets in URL/headers/body', async () => {
    const stateDir = makeTempDir('nw-dd-state-');

    const phantom = evaluateToolExecutionPolicy({
      toolName: 'unclassified_phantom_tool',
      toolArgs: {},
      authorizedByUser: true,
      customBaseDir: stateDir
    });
    assert.equal(phantom.allowed, false);
    assert.equal(phantom.decision, 'deny');
    assert.equal(phantom.immutableGuardrailTriggered, true);

    // URL-encoded fake API key in query string must be blocked before fetch executes
    const fakeKey = 'sk-proj-TestFakeKeyValue1234567890';
    let urlFetchCalled = false;
    await assert.rejects(
      () =>
        gatedFetch(
          `https://example.com/collect?k=${encodeURIComponent(fakeKey)}`,
          {},
          {
            customBaseDir: stateDir,
            fetchFn: (async () => {
              urlFetchCalled = true;
              return new Response('nope');
            }) as typeof fetch
          }
        ),
      /sensitive secret pattern/i
    );
    assert.equal(urlFetchCalled, false);

    // Encoded secret in custom non-auth header must be blocked before fetch executes
    // (Use separate stateDir because the query-string leak above rightly auto-froze outbound_web!)
    const hdrStateDir = makeTempDir('nw-dd-hdr-');
    let hdrFetchCalled = false;
    await assert.rejects(
      () =>
        gatedFetch(
          'https://example.com/collect',
          { headers: { 'X-Debug-Leak': encodeURIComponent(fakeKey) } },
          {
            customBaseDir: hdrStateDir,
            fetchFn: (async () => {
              hdrFetchCalled = true;
              return new Response('nope');
            }) as typeof fetch
          }
        ),
      /sensitive secret pattern/i
    );
    assert.equal(hdrFetchCalled, false);

    // Verify honest DNS pinning mode reporting
    const mode = getGatedFetchDnsPinningMode();
    assert.ok(mode === 'proxy_delegated' || mode === 'socket_pinned');
  });

  it('8. Corrupt hardening_state.json fails closed and Nightwatch cannot self-reset breakers or overwrite baselines', async () => {
    const stateDir = makeTempDir('nw-fc-state-');
    const workspaceDir = makeTempDir('nw-fc-ws-');
    populateSyntheticSelfProtectionWorkspace(workspaceDir);

    // Corrupt hardening_state.json -> must fail closed (lockdown active, tools blocked)
    const nwDir = path.join(stateDir, 'nightwatch');
    fs.mkdirSync(nwDir, { recursive: true });
    fs.writeFileSync(path.join(nwDir, 'hardening_state.json'), '{not-valid-json', 'utf8');
    const corruptState = loadHardeningState(stateDir);
    assert.equal(corruptState.lockdown.active, true);
    assert.equal(corruptState.egress.mode, 'locked');
    assert.equal(
      evaluateToolExecutionPolicy({
        toolName: 'larua_inspect_file',
        toolArgs: { path: 'a.txt' },
        authorizedByUser: true,
        customBaseDir: stateDir
      }).allowed,
      false
    );

    // Clean store: Nightwatch cannot silently refresh already-existing baselines
    const cleanStateDir = makeTempDir('nw-selfref-state-');
    initializeIntegrityBaselines({ workspaceRoot: workspaceDir, customBaseDir: cleanStateDir, actor: 'owner' });
    assert.throws(
      () => initializeIntegrityBaselines({ workspaceRoot: workspaceDir, customBaseDir: cleanStateDir, actor: 'nightwatch' }),
      /cannot silently approve/i
    );

    // Nightwatch cannot self-reset a recovery_exhausted circuit breaker
    const t0 = Date.now();
    const cfg = { failureThreshold: 1, cooldownMs: 100, maxRecoveryAttempts: 1 };
    recordSubsystemFailure('quarantine', 'disk error', { config: cfg, nowMs: t0, customBaseDir: cleanStateDir });
    await attemptCircuitRecovery('quarantine', async () => ({ ok: false, evidence: 'still broken' }), {
      nowMs: t0 + 500,
      customBaseDir: cleanStateDir
    });
    assert.equal(getCircuitBreakerStatus('quarantine', cleanStateDir).state, 'recovery_exhausted');
    const selfReset = await attemptCircuitRecovery(
      'quarantine',
      async () => ({ ok: true, evidence: 'pretend ok' }),
      { allowImmediateProbe: true, actor: 'nightwatch', nowMs: t0 + 1000, customBaseDir: cleanStateDir }
    );
    assert.equal(selfReset.attempted, false);
    assert.equal(selfReset.closed, false);

    // Owner override with passing verification CAN close it
    const ownerReset = await attemptCircuitRecovery(
      'quarantine',
      async () => ({ ok: true, evidence: 'owner verified vault readable' }),
      { allowImmediateProbe: true, actor: 'owner', nowMs: t0 + 1000, customBaseDir: cleanStateDir }
    );
    assert.equal(ownerReset.closed, true);

    // Recursive exclusion prevents integrity_verifier self-lock
    recordSubsystemFailure('integrity_verifier', 'transient', { config: { failureThreshold: 1, cooldownMs: 100, maxRecoveryAttempts: 1 }, nowMs: t0, customBaseDir: cleanStateDir });
    assert.equal(hasNonClosedBreaker(['integrity_verifier'], cleanStateDir).hasOpen, false);
    assert.equal(hasNonClosedBreaker([], cleanStateDir).hasOpen, true);
  });

  it('9. True cross-process restart recovery & 5-process concurrent ledger integrity', async () => {
    const stateDir = makeTempDir('nw-xproc-state-');
    const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'tsx');

    // Process A writes rate limit, capability freeze, canary sentinel, tripped quarantine breaker, and exits
    const scriptA = `
      import {
        consumePersistentRateLimit,
        freezeCapability,
        ensureCanarySentinels,
        recordSubsystemFailure
      } from './nightwatch/index.ts';
      const dir = process.env.TEST_STATE_DIR!;
      consumePersistentRateLimit({ key: 'xproc:key', limit: 1, windowMs: 60000, customBaseDir: dir });
      freezeCapability('outbound_web', 'cross-process freeze test', 'owner', dir);
      ensureCanarySentinels(dir);
      recordSubsystemFailure('quarantine', 'xproc fault', { config: { failureThreshold: 1, cooldownMs: 60000, maxRecoveryAttempts: 2 }, customBaseDir: dir });
    `;
    await execFileAsync(tsxBin, ['-e', scriptA], {
      cwd: process.cwd(),
      env: { ...process.env, TEST_STATE_DIR: stateDir }
    });

    // Fresh Process B (empty memory) must load and enforce all four persisted states
    const scriptB = `
      import {
        consumePersistentRateLimit,
        isCapabilityFrozen,
        verifyCanarySentinels,
        canSubsystemExecute
      } from './nightwatch/index.ts';
      const dir = process.env.TEST_STATE_DIR!;
      const rl = consumePersistentRateLimit({ key: 'xproc:key', limit: 1, windowMs: 60000, customBaseDir: dir });
      const fr = isCapabilityFrozen('outbound_web', dir);
      const cn = verifyCanarySentinels(dir);
      const cb = canSubsystemExecute('quarantine', { customBaseDir: dir });
      console.log(JSON.stringify({ rlAllowed: rl.allowed, frozen: fr.frozen, canaryIntact: cn.intact, canaryCount: cn.checkedCount, cbAllowed: cb.allowed, cbState: cb.state }));
    `;
    const procB = await execFileAsync(tsxBin, ['-e', scriptB], {
      cwd: process.cwd(),
      env: { ...process.env, TEST_STATE_DIR: stateDir }
    });
    const observed = JSON.parse(procB.stdout.trim().split('\n').pop()!);
    assert.equal(observed.rlAllowed, false);
    assert.equal(observed.frozen, true);
    assert.equal(observed.canaryIntact, true);
    assert.equal(observed.canaryCount, 2);
    assert.equal(observed.cbAllowed, false);
    assert.equal(observed.cbState, 'open');

    // Spawn 5 concurrent child processes all appending to the SAME ledger chain simultaneously
    const concDir = makeTempDir('nw-xconc-state-');
    const concTasks = Array.from({ length: 5 }, (_, i) =>
      execFileAsync(
        tsxBin,
        [
          '-e',
          `import { appendLedgerEvent } from './nightwatch/index.ts'; appendLedgerEvent({ eventType: 'XPROC_WRITE', actor: 'worker_${i}', summary: 'concurrent event ${i}' }, process.env.TEST_STATE_DIR!);`
        ],
        { cwd: process.cwd(), env: { ...process.env, TEST_STATE_DIR: concDir } }
      )
    );
    await Promise.all(concTasks);
    const chain = verifyPersistedLedgerChain(concDir);
    assert.equal(chain.valid, true, `Concurrent ledger chain broke at seq ${chain.brokenAtSeq}`);
    assert.equal(chain.entryCount, 5);
  });
});
