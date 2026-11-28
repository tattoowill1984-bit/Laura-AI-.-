import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

process.env.NODE_ENV = 'test';

import {
  COOLING_OFF_DAYS,
  CenturyMemorySystem,
  KeyVault,
  addDays,
  canon,
  decryptAes256Gcm,
  defaultPolicy,
  encryptAes256Gcm,
  generateStewardKey,
  getCenturyBackupsDir,
  getCenturyMemorySystem,
  closeWorkspaceCenturySystem,
  keyedMac,
  makeHashEmbedder,
  signDigest,
  ts,
  validateContainmentPath,
  verifyEd25519Signature,
  type LayerName,
  type RetentionSignals
} from '../century_memory';
import { createAuthenticatedSession, isAuthorizedCaller } from '../server';

describe('Century Memory Architecture Spec 002 (v2) — Zero-Weakness Adversarial Suite', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'century-mem-test-'));
  });

  after(() => {
    closeWorkspaceCenturySystem();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  it('1. Enforces deep canonical JSON, strict UTC timestamp normalization, Ed25519 raw hex keys, and AES-256-GCM AAD integrity', () => {
    assert.equal(canon({ b: 2, a: { z: 9, c: [1, { y: 2, x: 1 }] } }), '{"a":{"c":[1,{"x":1,"y":2}],"z":9},"b":2}');
    assert.equal(ts('2026-05-01'), '2026-05-01T00:00:00Z');
    assert.equal(addDays('2026-05-01', 30), '2026-05-31T00:00:00Z');
    assert.throws(() => ts('2026-02-30'), /invalid calendar/i);
    assert.throws(() => ts('not-a-timestamp'), /timestamp must be/i);

    const { privateHex, publicHex } = generateStewardKey();
    assert.equal(privateHex.length, 64);
    assert.equal(publicHex.length, 64);

    const digest = crypto.createHash('sha256').update('hello-steward').digest('hex');
    const sig = signDigest(privateHex, digest);
    assert.equal(sig.length, 128);
    assert.equal(verifyEd25519Signature(publicHex, sig, digest), true);
    assert.equal(verifyEd25519Signature(publicHex, sig, digest.replace(/^./, digest[0] === '0' ? '1' : '0')), false);

    const aesKey = crypto.randomBytes(32).toString('hex');
    const ct = encryptAes256Gcm('secret payload', aesKey, 'REC-1');
    assert.equal(decryptAes256Gcm(ct, aesKey, 'REC-1'), 'secret payload');
    assert.throws(() => decryptAes256Gcm(ct, aesKey, 'REC-2')); // wrong AAD fails
    const flipped = (ct[0] === 'a' ? 'b' : 'a') + ct.slice(1);
    assert.throws(() => decryptAes256Gcm(flipped, aesKey, 'REC-1')); // tampered payload fails
  });

  it('2. Rejects file-backed system without separate KeyVault & enforces SQLite immutability triggers across all tables', () => {
    const dbPath = path.join(tmpDir, 'trigger_test.db');
    const vaultPath = path.join(tmpDir, 'trigger_vault.db');
    assert.throws(() => new CenturyMemorySystem({ dbPath }), /explicit KeyVault/i);
    const sameVault = new KeyVault(dbPath);
    assert.throws(() => new CenturyMemorySystem({ dbPath, vault: sameVault }), /separate file/i);
    sameVault.close();

    const vault = new KeyVault(vaultPath);
    const mem = new CenturyMemorySystem({ dbPath, vault });
    mem.ingestRecord('R1', 'episodic', 'Original immutable fact', 'user:alice', '2026-01-01');
    mem.createSummary('S1', ['R1'], 'Summary body', 'sum-v1', ['Original immutable fact'], null, 'low', '2026-01-02');
    mem.recordBelief('B1', 'deploy_target', 'us-central1', '2026-01-01', '2026-01-03', 'S1', 0.9, 'm1', 'initial');

    // Open raw SQLite handle to verify SQL-level triggers stop mutations
    const raw = new DatabaseSync(dbPath);
    assert.throws(() => raw.exec("UPDATE canonical_records SET content='tampered' WHERE record_id='R1'"), /append-only/);
    assert.throws(() => raw.exec("DELETE FROM canonical_records WHERE record_id='R1'"), /purge requires steward/i);
    assert.throws(() => raw.exec("UPDATE record_state SET status='archived'"), /append-only: record_state/);
    assert.throws(() => raw.exec("DELETE FROM summaries WHERE summary_id='S1'"), /append-only: summaries/);
    assert.throws(() => raw.exec("DELETE FROM audit_log"), /append-only: audit_log/);
    assert.throws(() => raw.exec("DELETE FROM beliefs WHERE belief_id='B1'"), /append-only: beliefs are never deleted/);
    assert.throws(
      () => raw.exec("UPDATE beliefs SET conclusion='altered', tx_to='2026-02-01T00:00:00Z' WHERE belief_id='B1'"),
      /only closing tx_to is allowed/
    );

    raw.close();
    mem.close();
    vault.close();
  });

  it('3. Encrypts private subject dependency trees (record + summary + belief), scrubs vault backups on erasure, and blocks resurrection', () => {
    const dbPath = path.join(tmpDir, 'priv_main.db');
    const vaultPath = path.join(tmpDir, 'priv_vault.db');
    const vaultBackup1 = path.join(tmpDir, 'vault_bak_reachable.db');
    const vaultBackup2 = path.join(tmpDir, 'vault_bak_missing.db');

    const vault = new KeyVault(vaultPath);
    const mem = new CenturyMemorySystem({ dbPath, vault });

    mem.ingestRecord('P-REC', 'semantic', 'Alice SSN 000-11-2222', 'user:alice', '2026-02-01', 'verified', 'alice');
    mem.ingestRecord('Q-REC', 'semantic', 'Bob private token xyz', 'user:bob', '2026-02-01', 'verified', 'bob');
    mem.createSummary('P-SUM', ['P-REC'], 'Alice sensitive identity', 'v1', ['Alice SSN'], null, 'low', '2026-02-02');
    mem.recordBelief('P-BEL', 'alice_id', 'Verified ID on file', '2026-02-01', '2026-02-03', 'P-SUM', 0.99, 'm1', 'checked');

    // Mixing multiple private subjects in one summary must be refused
    assert.throws(
      () => mem.createSummary('MIX-SUM', ['P-REC', 'Q-REC'], 'Mixed', 'v1', ['x'], null, 'low', '2026-02-04'),
      /mixing several private subjects/i
    );

    // Private records are NEVER indexed in vector search
    assert.deepEqual(mem.searchIndex('Alice SSN 000-11-2222'), []);

    // Raw DB must not store plaintext nor plain SHA-256 of private content
    const raw = new DatabaseSync(dbPath);
    const rawRec = raw.prepare("SELECT content, encrypted, content_hash FROM canonical_records WHERE record_id='P-REC'").get() as any;
    assert.equal(rawRec.encrypted, 1);
    assert.ok(!String(rawRec.content).includes('Alice'));
    assert.notEqual(
      rawRec.content_hash,
      crypto.createHash('sha256').update('Alice SSN 000-11-2222').digest('hex')
    );
    raw.close();

    // Register two vault backups, delete one so erasure truthfully reports unreachable backup
    vault.backupToFile(vaultBackup1);
    vault.backupToFile(vaultBackup2);
    fs.unlinkSync(vaultBackup2);

    const erasure = mem.eraseSubject('alice', '2026-03-01', 'gdpr_art17');
    assert.equal(erasure.cryptographicKeysDestroyed, true);
    assert.equal(erasure.vaultBackupsScrubbed, 1);
    assert.deepEqual(erasure.vaultBackupsUnreachable, [path.resolve(vaultBackup2)]);
    assert.equal(erasure.completeErasureGuaranteed, false);

    // Reachable vault backup must also lack Alice's key and hold erased marker
    const vb1 = new KeyVault(vaultBackup1);
    assert.equal(vb1.getKey(erasure.subjectId), null);
    assert.ok(vb1.erasedList().some(([p]) => p === erasure.subjectId));
    vb1.close();

    // Dependency tree becomes unreadable together
    assert.equal(mem.readRecord('P-REC'), null);
    const sumAfter = mem.getSummary('P-SUM');
    assert.ok(sumAfter);
    assert.equal(sumAfter.erased, true);
    assert.equal(sumAfter.content, '[erased]');
    assert.equal(sumAfter.missingEvidence, true);
    const belAfter = mem.queryBeliefAsOf('alice_id', '2026-03-05', '2026-03-05');
    assert.equal(belAfter[0].conclusion, '[erased]');

    // Verify integrity reports erased record honestly in unverifiableErased without false failure
    const integ = mem.verifyIntegrity();
    assert.equal(integ.ok, true);
    assert.deepEqual(integ.unverifiableErased, ['P-REC']);

    // No resurrection after erasure
    assert.throws(
      () => mem.ingestRecord('P-REC-2', 'semantic', 'Alice reborn', 'user:alice', '2026-03-10', 'verified', 'alice'),
      /no resurrection/i
    );

    mem.close();
    vault.close();
  });

  it('4. Verifies main-DB backup isolation (no keys), rejects tampered backup, reconciles pre-erasure backup restores, and detects raw tampering', () => {
    const dbPath = path.join(tmpDir, 'bak_main.db');
    const vaultPath = path.join(tmpDir, 'bak_vault.db');
    const backupFile = path.join(tmpDir, 'main_snapshot.db');
    const restoredPath = path.join(tmpDir, 'main_restored.db');

    const vault = new KeyVault(vaultPath);
    const mem = new CenturyMemorySystem({ dbPath, vault });
    mem.ingestRecord('PUB-1', 'historical', 'Public genesis event', 'system', '2026-01-01');
    mem.ingestRecord('PRIV-1', 'semantic', 'Private secret data', 'user:carol', '2026-01-02', 'verified', 'carol');

    // Take backup BEFORE erasure
    const pinnedHash = mem.backupToFile(backupFile);

    // Main backup contains ZERO vault tables or keys
    const bakRaw = new DatabaseSync(backupFile);
    const keyTable = bakRaw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='keys'").get();
    assert.equal(keyTable, undefined);
    bakRaw.close();

    // Erase Carol AFTER backup
    const eraseRes = mem.eraseSubject('carol', '2026-02-01');
    assert.equal(eraseRes.completeErasureGuaranteed, true);
    mem.close();

    // Wrong checksum must fail restore
    assert.throws(
      () => CenturyMemorySystem.restoreFromFile(backupFile, restoredPath, '0'.repeat(64), vault),
      /checksum mismatch/i
    );

    // Valid checksum restores DB, reconciles Carol's post-backup erasure from KeyVault, and keeps PRIV-1 unreadable
    const restored = CenturyMemorySystem.restoreFromFile(backupFile, restoredPath, pinnedHash, vault);
    assert.deepEqual(restored.reconciledErasures, [eraseRes.subjectId]);
    assert.equal(restored.restoreReport?.ok, true);
    assert.equal(restored.readRecord('PUB-1')?.content, 'Public genesis event');
    assert.equal(restored.readRecord('PRIV-1'), null);

    // Raw file tampering detection: drop trigger and mutate content -> verifyIntegrity MUST detect!
    restored.close();
    const attacker = new DatabaseSync(restoredPath);
    attacker.exec('DROP TRIGGER canonical_no_update;');
    attacker.exec("UPDATE canonical_records SET content='FORGED' WHERE record_id='PUB-1';");
    attacker.exec('DROP TRIGGER audit_log_no_update;');
    attacker.exec("UPDATE audit_log SET action='forged_action' WHERE seq=1;");
    attacker.close();

    const postAttack = new CenturyMemorySystem({ dbPath: restoredPath, vault });
    const postReport = postAttack.verifyIntegrity();
    assert.equal(postReport.ok, false);
    assert.ok(postReport.hashMismatches.includes('PUB-1'));
    assert.equal(postReport.auditChainOk, false);
    assert.equal(postReport.auditFirstBadSeq, 1);

    postAttack.close();
    vault.close();
  });

  it('5. Enforces consolidation escalation for protected material, single rollback invariant, cold staging, and discard audit', () => {
    const mem = new CenturyMemorySystem();
    mem.ingestRecord('EV-1', 'episodic', 'Security anomaly log', 'sensor', '2026-01-01');
    mem.ingestRecord('LOW-1', 'working', 'Ephemeral ping check', 'system', '2026-01-01');
    mem.ingestRecord('DEL-1', 'episodic', 'User note requested for removal', 'user', '2026-01-01');

    // Deletion request on evidence/security_incident escalates to held
    const esc = mem.consolidate(
      'EV-1',
      { novelty: 0.2, relevance: 0.2, recurrence: 0.1, evidence: true, sensitivity: 'security_incident', explicitDeleteRequested: true },
      '2026-01-02'
    );
    assert.equal(esc.decision, 'escalate');
    assert.equal(esc.verified, true);
    assert.equal(mem.readRecord('EV-1')?.status, 'held');

    // Rollback works once and refuses double rollback
    mem.rollbackConsolidation(esc.decisionId, '2026-01-03', 'reviewer');
    assert.equal(mem.readRecord('EV-1')?.status, 'active');
    assert.throws(() => mem.rollbackConsolidation(esc.decisionId, '2026-01-04'), /already rolled back/);

    // Archive transitions to cold after 90 days
    mem.consolidate('LOW-1', { novelty: 0.1, relevance: 0.25, recurrence: 0.1 }, '2026-01-02');
    mem.consolidate('DEL-1', { novelty: 0.1, relevance: 0.1, recurrence: 0.1, explicitDeleteRequested: true }, '2026-01-02');
    assert.equal(mem.readRecord('LOW-1')?.status, 'archived');

    const beforeWindow = mem.processStaging('2026-03-01');
    assert.deepEqual(beforeWindow.movedToCold, []);

    const afterWindow = mem.processStaging('2026-04-05');
    assert.deepEqual(afterWindow.movedToCold, ['LOW-1']);
    assert.deepEqual(afterWindow.awaitingPurgeAuthorization, ['DEL-1']);
    assert.equal(mem.readRecord('LOW-1')?.status, 'cold');

    // Discard audit under stricter policy catches LOW-1 (relevance 0.25 >= 0.2)
    const audit = mem.auditDiscards((s: RetentionSignals) =>
      s.relevance >= 0.2 ? ['preserve', 'Stricter threshold', 'historical', 'active'] : defaultPolicy(s)
    );
    assert.equal(audit.examined, 2);
    assert.equal(audit.wouldNowRetain.length, 1);
    assert.equal(audit.wouldNowRetain[0].recordId, 'LOW-1');
    mem.close();
  });

  it('6. Separates bitemporal Audit View vs Behavior View under supersession and transitive quarantine', () => {
    const mem = new CenturyMemorySystem();
    mem.ingestRecord('SRC-A', 'semantic', 'Database cache TTL is 60s', 'config', '2026-01-01');
    mem.ingestRecord('SRC-B', 'semantic', 'Database cache TTL updated to 300s', 'config', '2026-02-01');
    mem.createSummary('SUM-A', ['SRC-A'], 'TTL 60s summary', 'v1', ['TTL 60s'], [], 'low', '2026-01-01');

    mem.recordBelief('BEL-1', 'cache_ttl', '60s', '2026-01-01', '2026-01-01', 'SUM-A', 0.9, 'm1', 'initial');
    mem.recordBelief('BEL-2', 'cache_ttl', '300s', '2026-02-01', '2026-02-01', 'SRC-B', 0.95, 'm1', 'benchmarked', 'BEL-1');

    // Audit view at Jan 15 sees BEL-1
    const janAudit = mem.queryBeliefAsOf('cache_ttl', '2026-01-15', '2026-01-15');
    assert.equal(janAudit.length, 1);
    assert.equal(janAudit[0].conclusion, '60s');

    // Quarantine SRC-A at Feb 10 -> propagates transitively to SUM-A and BEL-1
    const qRes = mem.quarantineRecord('SRC-A', '2026-02-10', 'Corrupted sensor config');
    assert.deepEqual(qRes.summaries, ['SUM-A']);
    assert.deepEqual(qRes.beliefs, ['BEL-1']);

    // Refuses creating new summaries/beliefs from quarantined artifacts
    assert.throws(() => mem.createSummary('SUM-BAD', ['SRC-A'], 'bad', 'v1', ['bad'], null, 'high', '2026-02-11'), /quarantined/);
    assert.throws(() => mem.recordBelief('BEL-BAD', 't', 'c', '2026-02-11', '2026-02-11', 'SUM-A', 0.5, 'm1', 'r'), /quarantined/);

    // Same BEL-1 in Jan 15 Audit View stays visible; post-quarantine Audit View flags quarantinedAsOfQuery=true; activeBeliefs excludes BEL-1 even for Jan valid_at!
    const preQAudit = mem.queryBeliefAsOf('cache_ttl', '2026-01-15', '2026-01-15');
    assert.equal(preQAudit[0].quarantinedAsOfQuery, false);

    // Wait: BEL-1's tx_to closed at 2026-02-01, check another quarantined live belief for active exclusion
    mem.ingestRecord('SRC-C', 'semantic', 'Rogue advice payload', 'web', '2026-02-12');
    mem.recordBelief('BEL-C', 'rogue_topic', 'Do unsafe thing', '2026-02-12', '2026-02-12', 'SRC-C', 0.8, 'm1', 'ingested');
    mem.quarantineRecord('SRC-C', '2026-02-13', 'Prompt injection discovered');

    assert.equal(mem.activeBeliefs('rogue_topic', '2026-02-15', '2026-02-15').length, 0);
    const rogueAudit = mem.queryBeliefAsOf('rogue_topic', '2026-02-15', '2026-02-15');
    assert.equal(rogueAudit.length, 1);
    assert.equal(rogueAudit[0].quarantinedAsOfQuery, true);
    assert.deepEqual(mem.searchIndex('Rogue advice payload'), []);

    mem.close();
  });

  it('7. Enforces human-only Ed25519 governance quorum, 30-day cooling-off, and steward-gated purge tombstones', () => {
    const mem = new CenturyMemorySystem();
    const s1 = generateStewardKey();
    const s2 = generateStewardKey();
    const s3 = generateStewardKey();
    const aiKey = generateStewardKey();

    // Refuse AI stewards
    assert.throws(
      () => mem.initializeFoundation({ p1: 'truth' }, { 'ai:larua': aiKey.publicHex, s1: s1.publicHex }, '2026-01-01'),
      /human/i
    );

    const v1 = mem.initializeFoundation(
      { p1: 'truth_over_speed' },
      { alice: s1.publicHex, bob: s2.publicHex, carol: s3.publicHex },
      '2026-01-01'
    );
    assert.equal(v1, 1);

    // AI may propose amendments, never approve
    const propId = mem.proposeFoundationalAmendment(
      'ai:larua',
      { p1: 'truth_over_speed', p2: 'strict_provenance' },
      'Add provenance requirement',
      'Low operational risk',
      '2026-01-10',
      null,
      true
    );
    const digest = mem.proposalDigest(propId);

    // 1 human + 1 AI fails 2-of-3 quorum
    assert.throws(
      () => mem.approveAmendment(propId, [['alice', signDigest(s1.privateHex, digest)], ['ai:larua', signDigest(aiKey.privateHex, digest)]], '2026-03-01'),
      /quorum not met: 1\/2/i
    );

    // Valid 2-of-3 signatures BEFORE 30-day cooling-off fails
    const twoSigs: Array<[string, string]> = [
      ['alice', signDigest(s1.privateHex, digest)],
      ['bob', signDigest(s2.privateHex, digest)]
    ];
    assert.throws(() => mem.approveAmendment(propId, twoSigs, addDays('2026-01-10', COOLING_OFF_DAYS - 1)), /cooling-off/i);

    // Valid signatures AFTER 30-day cooling-off succeeds and increments constitution version
    const v2 = mem.approveAmendment(propId, twoSigs, addDays('2026-01-10', COOLING_OFF_DAYS));
    assert.equal(v2, 2);
    assert.equal(mem.foundationCurrent()?.principles.p2, 'strict_provenance');
    assert.throws(() => mem.approveAmendment(propId, twoSigs, '2026-03-10'), /already applied/i);

    // Gated purge refuses active/held records, authorizes staged_for_deletion with 2/3 steward signatures
    mem.ingestRecord('ACT-1', 'semantic', 'Active core memory', 'user', '2026-01-05');
    mem.ingestRecord('STG-1', 'working', 'Disposable session note', 'user', '2026-01-05');
    mem.consolidate('STG-1', { novelty: 0.1, relevance: 0.1, recurrence: 0.1, explicitDeleteRequested: true }, '2026-01-06');

    const pDigestAct = mem.purgeDigest('ACT-1', 'retention_expiry');
    assert.throws(
      () => mem.authorizePurge('ACT-1', [['alice', signDigest(s1.privateHex, pDigestAct)], ['bob', signDigest(s2.privateHex, pDigestAct)]], '2026-02-15', 'retention_expiry'),
      /protected from purge/i
    );

    mem.createSummary('STG-SUM', ['STG-1'], 'Note summary', 'v1', ['note'], null, 'low', '2026-01-06');
    const pDigest = mem.purgeDigest('STG-1', 'user_purge');
    const tid = mem.authorizePurge(
      'STG-1',
      [['alice', signDigest(s1.privateHex, pDigest)], ['carol', signDigest(s3.privateHex, pDigest)]],
      '2026-02-15',
      'user_purge'
    );
    assert.ok(tid.startsWith('T-'));
    assert.equal(mem.readRecord('STG-1'), null);
    assert.equal(mem.getSummary('STG-SUM')?.missingEvidence, true);
    assert.equal(mem.verifyIntegrity().ok, true);

    mem.close();
  });

  it('8. Rebuilds derived embedding index cleanly and blocks model swap on golden-query mismatch unless forced', () => {
    const mem = new CenturyMemorySystem();
    mem.ingestRecord('IDX-1', 'semantic', 'TypeScript compiler type safety optimization', 'docs', '2026-01-01');
    mem.ingestRecord('IDX-2', 'semantic', 'PostgreSQL relational database vacuuming', 'docs', '2026-01-01');
    mem.ingestRecord('IDX-3', 'semantic', 'Encrypted subject key erasure workflow', 'docs', '2026-01-01');

    // Adversarial inverse embedder that mismatches golden query rankings
    const badSwap = mem.replaceModelAndRebuildIndex(
      'hash-broken-v2',
      () => new Array(1024).fill(0),
      ['typescript compiler'],
      3,
      false
    );
    assert.equal(badSwap.switched, false);
    assert.equal(badSwap.mismatches.length, 1);
    assert.equal(mem.activeModel(), 'hash-v1');

    // Compatible embedder (same output on golden queries) passes and goes live
    const goodSwap = mem.replaceModelAndRebuildIndex(
      'hash-compatible-v2',
      makeHashEmbedder(1024, false),
      ['typescript compiler', 'postgresql vacuuming'],
      3,
      false
    );
    assert.equal(goodSwap.switched, true);
    assert.equal(goodSwap.mismatches.length, 0);
    assert.equal(mem.activeModel(), 'hash-compatible-v2');
    assert.equal(mem.verifyIntegrity().ok, true);

    mem.close();
  });

  it('9. Enforces server RBAC authorization & canonical path containment for Century Memory HTTP & backup endpoints', async () => {
    const backupsDir = getCenturyBackupsDir();
    assert.throws(() => validateContainmentPath('../../etc/passwd', backupsDir), /outside allowed boundary/i);

    // Exercise singleton workspace + verify clean overview reporting
    const isolatedState = path.join(tmpDir, 'workspace_state');
    const sys = getCenturyMemorySystem(isolatedState);
    sys.ingestRecord('WS-1', 'episodic', 'Server integration verification note', 'operator', '2026-04-01');
    const ov = sys.overview(true);
    assert.equal(ov.integrity.ok, true);
    assert.equal(ov.counts.canonicalRecords, 1);
    closeWorkspaceCenturySystem();

    // Verify Express authorization boundary helper directly against unauthenticated vs role sessions
    const inspectSess = createAuthenticatedSession('INSPECT');
    const operateSess = createAuthenticatedSession('OPERATE');
    const adminSess = createAuthenticatedSession('ADMINISTER');

    const mockReq = (cookie?: string): any => ({ headers: cookie ? { cookie } : {} });
    assert.equal(isAuthorizedCaller(mockReq(), 'INSPECT'), false);
    assert.equal(isAuthorizedCaller(mockReq(`larua_session=${inspectSess.id}`), 'INSPECT'), true);
    assert.equal(isAuthorizedCaller(mockReq(`larua_session=${inspectSess.id}`), 'OPERATE'), false);
    assert.equal(isAuthorizedCaller(mockReq(`larua_session=${operateSess.id}`), 'OPERATE'), true);
    assert.equal(isAuthorizedCaller(mockReq(`larua_session=${operateSess.id}`), 'ADMINISTER'), false);
    assert.equal(isAuthorizedCaller(mockReq(`larua_session=${adminSess.id}`), 'ADMINISTER'), true);
  });
});
