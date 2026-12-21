import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { computeSha256, GENESIS_CHAIN_HASH, verifyLedgerChainEntries } from './integrity.js';
import { atomicWriteJson, loadLedgerChain, readJsonSafe } from './storage.js';
import { gatedFetch } from './integration.js';

export interface EvidenceCheckpointRecord {
  seq: number;
  ledgerEntryCount: number;
  headHash: string;
  prevCheckpointHash: string;
  checkpointHash: string;
  anchoredAt: string;
  algorithm: 'ed25519';
  publicKeySha256: string;
  signatureBase64: string;
  externalAnchor: {
    configured: boolean;
    status: 'unconfigured' | 'pushed' | 'failed';
    detail: string;
    pushedAt?: string;
  };
}

export interface CheckpointVerificationResult {
  checkedAt: string;
  ok: boolean;
  checkpointCount: number;
  latestCheckpointSeq: number | null;
  latestAnchoredEntryCount: number;
  currentEntryCount: number;
  externalAnchorConfigured: boolean;
  trustBoundaryNote: string;
  issues: string[];
}

function resolveCheckpointDir(customBaseDir?: string): string {
  const stateRoot = customBaseDir
    ? path.resolve(customBaseDir)
    : path.resolve(process.cwd(), '.sovereign_state');
  // Stored in a sibling directory outside .sovereign_state/nightwatch/
  return path.join(stateRoot, 'nightwatch_checkpoints');
}

function ensureCheckpointDir(customBaseDir?: string): string {
  const dir = resolveCheckpointDir(customBaseDir);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

interface Ed25519KeyMaterial {
  privateKeyPem: string;
  publicKeyPem: string;
  publicKeySha256: string;
  source: 'env' | 'local_file';
}

function getOrCreateSigningKeys(customBaseDir?: string): Ed25519KeyMaterial {
  const envPriv = String(process.env.NIGHTWATCH_CHECKPOINT_SIGNING_KEY_PEM || '').trim();
  if (envPriv.includes('BEGIN PRIVATE KEY')) {
    const normalized = envPriv.replace(/\\n/g, '\n');
    const privObj = crypto.createPrivateKey(normalized);
    const pubObj = crypto.createPublicKey(privObj);
    const publicKeyPem = pubObj.export({ type: 'spki', format: 'pem' }).toString();
    return {
      privateKeyPem: normalized,
      publicKeyPem,
      publicKeySha256: computeSha256(publicKeyPem),
      source: 'env'
    };
  }

  const dir = ensureCheckpointDir(customBaseDir);
  const privPath = path.join(dir, '.checkpoint_ed25519.key');
  const pubPath = path.join(dir, '.checkpoint_ed25519.pub');

  if (fs.existsSync(privPath) && fs.existsSync(pubPath)) {
    const privateKeyPem = fs.readFileSync(privPath, 'utf8');
    const publicKeyPem = fs.readFileSync(pubPath, 'utf8');
    return {
      privateKeyPem,
      publicKeyPem,
      publicKeySha256: computeSha256(publicKeyPem),
      source: 'local_file'
    };
  }

  const pair = crypto.generateKeyPairSync('ed25519');
  const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  fs.writeFileSync(privPath, privateKeyPem, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(pubPath, publicKeyPem, { encoding: 'utf8', mode: 0o644 });

  return {
    privateKeyPem,
    publicKeyPem,
    publicKeySha256: computeSha256(publicKeyPem),
    source: 'local_file'
  };
}

function loadCheckpoints(customBaseDir?: string): EvidenceCheckpointRecord[] {
  const dir = ensureCheckpointDir(customBaseDir);
  const loaded = readJsonSafe<EvidenceCheckpointRecord[]>(path.join(dir, 'checkpoints.json'), []);
  return Array.isArray(loaded) ? loaded : [];
}

function saveCheckpoints(records: EvidenceCheckpointRecord[], customBaseDir?: string): void {
  const dir = ensureCheckpointDir(customBaseDir);
  atomicWriteJson(path.join(dir, 'checkpoints.json'), records);
}

function computeCheckpointPayloadHash(payload: {
  seq: number;
  ledgerEntryCount: number;
  headHash: string;
  prevCheckpointHash: string;
  anchoredAt: string;
  algorithm: 'ed25519';
  publicKeySha256: string;
}): string {
  return computeSha256(JSON.stringify(payload));
}

export function isExternalAnchorConfigured(): boolean {
  return Boolean(
    String(process.env.NIGHTWATCH_CHECKPOINT_ANCHOR_URL || '').trim() &&
      String(process.env.NIGHTWATCH_CHECKPOINT_ANCHOR_TOKEN || '').trim()
  );
}

/**
 * Anchors the current evidence-ledger head hash into an Ed25519-signed append-only checkpoint
 * in a sibling directory outside .sovereign_state/nightwatch/.
 * If NIGHTWATCH_CHECKPOINT_ANCHOR_URL and NIGHTWATCH_CHECKPOINT_ANCHOR_TOKEN are configured,
 * also pushes the signed checkpoint over HTTPS via gatedFetch.
 */
export async function anchorEvidenceCheckpoint(
  options: { customBaseDir?: string; skipExternalPush?: boolean } = {}
): Promise<EvidenceCheckpointRecord> {
  const entries = loadLedgerChain(options.customBaseDir);
  const chainCheck = verifyLedgerChainEntries(entries);
  if (!chainCheck.valid) {
    throw new Error(
      `Refusing to anchor corrupted ledger chain (broken at seq ${chainCheck.brokenAtSeq ?? 'unknown'}).`
    );
  }

  const keys = getOrCreateSigningKeys(options.customBaseDir);
  const existing = loadCheckpoints(options.customBaseDir);
  const prev = existing.length > 0 ? existing[existing.length - 1] : null;
  const seq = prev ? prev.seq + 1 : 1;
  const prevCheckpointHash = prev ? prev.checkpointHash : GENESIS_CHAIN_HASH;
  const anchoredAt = new Date().toISOString();

  const payload = {
    seq,
    ledgerEntryCount: chainCheck.entryCount,
    headHash: chainCheck.headHash,
    prevCheckpointHash,
    anchoredAt,
    algorithm: 'ed25519' as const,
    publicKeySha256: keys.publicKeySha256
  };
  const checkpointHash = computeCheckpointPayloadHash(payload);
  const signatureBase64 = crypto
    .sign(null, Buffer.from(checkpointHash, 'utf8'), crypto.createPrivateKey(keys.privateKeyPem))
    .toString('base64');

  const anchorUrl = String(process.env.NIGHTWATCH_CHECKPOINT_ANCHOR_URL || '').trim();
  const anchorToken = String(process.env.NIGHTWATCH_CHECKPOINT_ANCHOR_TOKEN || '').trim();
  const externalConfigured = Boolean(anchorUrl && anchorToken);

  let externalAnchor: EvidenceCheckpointRecord['externalAnchor'] = {
    configured: externalConfigured,
    status: 'unconfigured',
    detail: 'No external off-host WORM/anchor URL configured (local sibling Ed25519 checkpoint only).'
  };

  if (externalConfigured && !options.skipExternalPush) {
    try {
      const res = await gatedFetch(
        anchorUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${anchorToken}`
          },
          body: JSON.stringify({ ...payload, checkpointHash, signatureBase64 })
        },
        { purpose: 'general', customBaseDir: options.customBaseDir, timeoutMs: 8000 }
      );
      if (res.ok) {
        externalAnchor = {
          configured: true,
          status: 'pushed',
          detail: `Signed checkpoint pushed to external anchor endpoint (HTTP ${res.status}).`,
          pushedAt: new Date().toISOString()
        };
      } else {
        externalAnchor = {
          configured: true,
          status: 'failed',
          detail: `External anchor endpoint rejected checkpoint (HTTP ${res.status}).`
        };
      }
    } catch (err: any) {
      externalAnchor = {
        configured: true,
        status: 'failed',
        detail: `External anchor push failed: ${err?.message || 'network error'}`
      };
    }
  }

  const record: EvidenceCheckpointRecord = {
    ...payload,
    checkpointHash,
    signatureBase64,
    externalAnchor
  };

  existing.push(record);
  saveCheckpoints(existing, options.customBaseDir);
  return record;
}

/**
 * Verifies Ed25519 checkpoint signatures, hash-chain continuity, and detects ledger truncation,
 * rewrite, or rollback against the latest anchored checkpoint.
 */
export function verifyEvidenceCheckpoints(customBaseDir?: string): CheckpointVerificationResult {
  const issues: string[] = [];
  const entries = loadLedgerChain(customBaseDir);
  const chainCheck = verifyLedgerChainEntries(entries);
  const checkpoints = loadCheckpoints(customBaseDir);
  const externalAnchorConfigured = isExternalAnchorConfigured();

  const trustBoundaryNote = externalAnchorConfigured
    ? 'External anchor endpoint configured; verify remote WORM retention independently.'
    : 'Local sibling-directory Ed25519 checkpoints detect ledger-only rewrites/truncation, but share the same host filesystem as the app.';

  if (!chainCheck.valid) {
    issues.push(`Evidence ledger hash chain is broken at seq ${chainCheck.brokenAtSeq ?? '?'}.`);
  }

  if (checkpoints.length === 0) {
    return {
      checkedAt: new Date().toISOString(),
      ok: issues.length === 0,
      checkpointCount: 0,
      latestCheckpointSeq: null,
      latestAnchoredEntryCount: 0,
      currentEntryCount: chainCheck.entryCount,
      externalAnchorConfigured,
      trustBoundaryNote,
      issues
    };
  }

  let keys: Ed25519KeyMaterial | null = null;
  try {
    const dir = resolveCheckpointDir(customBaseDir);
    const pubPath = path.join(dir, '.checkpoint_ed25519.pub');
    const envPriv = String(process.env.NIGHTWATCH_CHECKPOINT_SIGNING_KEY_PEM || '').trim();
    if (envPriv.includes('BEGIN PRIVATE KEY')) {
      keys = getOrCreateSigningKeys(customBaseDir);
    } else if (fs.existsSync(pubPath)) {
      const publicKeyPem = fs.readFileSync(pubPath, 'utf8');
      keys = {
        privateKeyPem: '',
        publicKeyPem,
        publicKeySha256: computeSha256(publicKeyPem),
        source: 'local_file'
      };
    } else {
      issues.push('Checkpoint Ed25519 public key is missing; signatures cannot be verified.');
    }
  } catch (err: any) {
    issues.push(`Failed to load checkpoint verification key: ${err?.message || 'error'}`);
  }

  let expectedPrevHash = GENESIS_CHAIN_HASH;
  for (let i = 0; i < checkpoints.length; i++) {
    const cp = checkpoints[i];
    if (cp.seq !== i + 1) {
      issues.push(`Checkpoint sequence gap/mismatch at index ${i} (seq=${cp.seq}).`);
    }
    if (cp.prevCheckpointHash !== expectedPrevHash) {
      issues.push(`Checkpoint chain break at seq ${cp.seq}.`);
    }

    const recomputedHash = computeCheckpointPayloadHash({
      seq: cp.seq,
      ledgerEntryCount: cp.ledgerEntryCount,
      headHash: cp.headHash,
      prevCheckpointHash: cp.prevCheckpointHash,
      anchoredAt: cp.anchoredAt,
      algorithm: cp.algorithm,
      publicKeySha256: cp.publicKeySha256
    });
    if (recomputedHash !== cp.checkpointHash) {
      issues.push(`Checkpoint payload digest tampered at seq ${cp.seq}.`);
    }

    if (keys) {
      if (cp.publicKeySha256 !== keys.publicKeySha256) {
        issues.push(`Checkpoint seq ${cp.seq} was signed by an unrecognized key fingerprint.`);
      } else {
        try {
          const validSig = crypto.verify(
            null,
            Buffer.from(cp.checkpointHash, 'utf8'),
            crypto.createPublicKey(keys.publicKeyPem),
            Buffer.from(cp.signatureBase64, 'base64')
          );
          if (!validSig) {
            issues.push(`Checkpoint Ed25519 signature verification failed at seq ${cp.seq}.`);
          }
        } catch {
          issues.push(`Checkpoint Ed25519 signature format invalid at seq ${cp.seq}.`);
        }
      }
    }

    expectedPrevHash = cp.checkpointHash;
  }

  const latest = checkpoints[checkpoints.length - 1];
  if (chainCheck.entryCount < latest.ledgerEntryCount) {
    issues.push(
      `Ledger truncation/rollback detected: current entryCount=${chainCheck.entryCount} is less than anchored checkpoint entryCount=${latest.ledgerEntryCount}.`
    );
  } else if (latest.ledgerEntryCount > 0) {
    const anchoredEntry = entries[latest.ledgerEntryCount - 1];
    if (!anchoredEntry || anchoredEntry.entryHash !== latest.headHash) {
      issues.push(
        `Ledger rewrite detected at seq ${latest.ledgerEntryCount}: current hash does not match anchored checkpoint headHash.`
      );
    }
  } else if (latest.headHash !== GENESIS_CHAIN_HASH) {
    issues.push('Genesis checkpoint headHash mismatch.');
  }

  return {
    checkedAt: new Date().toISOString(),
    ok: issues.length === 0,
    checkpointCount: checkpoints.length,
    latestCheckpointSeq: latest.seq,
    latestAnchoredEntryCount: latest.ledgerEntryCount,
    currentEntryCount: chainCheck.entryCount,
    externalAnchorConfigured,
    trustBoundaryNote,
    issues
  };
}
