import fs from 'node:fs';
import path from 'node:path';
import type {
  CanaryVerificationResult,
  IntegrityCheckResult,
  QuarantineArtifactRecord,
  RollbackSnapshotRecord
} from './models.js';
import { createQuarantineId, createSnapshotId } from './ids.js';
import {
  appendLedgerEvent,
  computeSha256,
  verifySelfProtectionBaselines,
  type SelfProtectionBaselineStatus
} from './integrity.js';
import {
  loadHardeningState,
  loadQuarantineRecords,
  loadRollbackSnapshots,
  saveQuarantineRecords,
  saveRollbackSnapshots
} from './storage.js';
import {
  freezeCapability,
  redactSecrets,
  unfreezeCapability,
  verifyCanarySentinels,
  verifyIntegrityBaselines
} from './hardening.js';
import { verifyEvidenceCheckpoints, type CheckpointVerificationResult } from './checkpoint.js';
import { listCircuitBreakers } from './circuit_breaker.js';
import { getDefenseState } from '../ransomware_defense_engine.js';

export function quarantineArtifact(
  input: {
    targetPath?: string;
    content?: string;
    reason: string;
    caseId?: string;
    actor?: string;
  },
  customBaseDir?: string
): QuarantineArtifactRecord {
  const records = loadQuarantineRecords(customBaseDir);
  const rawContent = input.content || '';
  const { redactedText } = redactSecrets(rawContent);
  const rec: QuarantineArtifactRecord = {
    quarantineId: createQuarantineId(),
    createdAt: new Date().toISOString(),
    reason: input.reason,
    ...(input.targetPath ? { targetPath: input.targetPath } : {}),
    ...(input.caseId ? { caseId: input.caseId } : {}),
    contentPreviewRedacted: redactedText.slice(0, 600),
    sha256: computeSha256(rawContent || input.targetPath || input.reason),
    released: false
  };
  records.push(rec);
  saveQuarantineRecords(records, customBaseDir);

  appendLedgerEvent(
    {
      eventType: 'ARTIFACT_QUARANTINED',
      actor: input.actor || 'nightwatch',
      caseId: input.caseId,
      summary: `Quarantined artifact (${rec.quarantineId}): ${input.reason}`,
      details: { quarantineId: rec.quarantineId, targetPath: input.targetPath || null }
    },
    customBaseDir
  );

  return rec;
}

export function listQuarantinedArtifacts(customBaseDir?: string): QuarantineArtifactRecord[] {
  return loadQuarantineRecords(customBaseDir);
}

export function releaseQuarantineArtifact(
  quarantineId: string,
  actor = 'owner',
  customBaseDir?: string
): QuarantineArtifactRecord | null {
  const records = loadQuarantineRecords(customBaseDir);
  const idx = records.findIndex((r) => r.quarantineId === quarantineId);
  if (idx === -1) return null;
  records[idx] = {
    ...records[idx],
    released: true,
    releasedAt: new Date().toISOString()
  };
  saveQuarantineRecords(records, customBaseDir);
  appendLedgerEvent(
    {
      eventType: 'QUARANTINE_RELEASED',
      actor,
      caseId: records[idx].caseId,
      summary: `Released quarantine artifact ${quarantineId}.`,
      details: { quarantineId }
    },
    customBaseDir
  );
  return records[idx];
}

export function createDefenseRollbackPoint(
  relativePath: string,
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
    actor?: string;
  } = {}
): RollbackSnapshotRecord {
  const root = path.resolve(options.workspaceRoot || process.cwd());
  const cleanRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(root, cleanRel);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Access denied: rollback target resolves outside workspace boundary');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`Rollback source file does not exist: ${cleanRel}`);
  }

  const buf = fs.readFileSync(resolved);
  const snap: RollbackSnapshotRecord = {
    snapshotId: createSnapshotId(),
    relativePath: cleanRel,
    originalSha256: computeSha256(buf),
    contentBase64: buf.toString('base64'),
    createdAt: new Date().toISOString()
  };

  const snapshots = loadRollbackSnapshots(options.customBaseDir);
  snapshots.push(snap);
  saveRollbackSnapshots(snapshots, options.customBaseDir);

  appendLedgerEvent(
    {
      eventType: 'ROLLBACK_SNAPSHOT_CREATED',
      actor: options.actor || 'nightwatch',
      summary: `Captured rollback snapshot ${snap.snapshotId} for ${cleanRel}.`,
      details: { snapshotId: snap.snapshotId, relativePath: cleanRel, sha256: snap.originalSha256 }
    },
    options.customBaseDir
  );

  return snap;
}

export function rollbackFileFromSnapshot(
  snapshotId: string,
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
    actor?: string;
  } = {}
): { success: boolean; relativePath?: string; restoredSha256?: string; error?: string } {
  const snapshots = loadRollbackSnapshots(options.customBaseDir);
  const snap = snapshots.find((s) => s.snapshotId === snapshotId);
  if (!snap) {
    return { success: false, error: `Rollback snapshot not found: ${snapshotId}` };
  }

  const root = path.resolve(options.workspaceRoot || process.cwd());
  const resolved = path.resolve(root, snap.relativePath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return { success: false, error: 'Access denied: snapshot path escapes workspace boundary' };
  }

  const buf = Buffer.from(snap.contentBase64, 'base64');
  const actualSha = computeSha256(buf);
  if (actualSha !== snap.originalSha256) {
    return { success: false, error: 'Snapshot integrity verification failed before restore' };
  }

  const dir = path.dirname(resolved);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(resolved, buf);

  appendLedgerEvent(
    {
      eventType: 'ROLLBACK_EXECUTED',
      actor: options.actor || 'nightwatch',
      summary: `Restored ${snap.relativePath} from verified snapshot ${snap.snapshotId}.`,
      details: { snapshotId: snap.snapshotId, relativePath: snap.relativePath, restoredSha256: actualSha }
    },
    options.customBaseDir
  );

  return {
    success: true,
    relativePath: snap.relativePath,
    restoredSha256: actualSha
  };
}

export function suspendAutonomousExecution(
  reason: string,
  actor = 'nightwatch',
  customBaseDir?: string
): void {
  freezeCapability('autonomous_tools', reason, actor, customBaseDir);
}

export function resumeAutonomousExecution(
  reason: string,
  actor = 'owner',
  customBaseDir?: string
): void {
  unfreezeCapability('autonomous_tools', reason, actor, customBaseDir);
}

export interface DefenseScanReport {
  scannedAt: string;
  healthy: boolean;
  integrityCheck: IntegrityCheckResult;
  selfProtectionCheck: SelfProtectionBaselineStatus;
  checkpointCheck: CheckpointVerificationResult;
  canaryCheck: CanaryVerificationResult;
  egressMode: string;
  openCircuitBreakers: string[];
  ransomwareDefenseState: string;
  findings: string[];
}

export function runDefensiveEnvironmentScan(
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
  } = {}
): DefenseScanReport {
  const hardening = loadHardeningState(options.customBaseDir);
  const integrityCheck = verifyIntegrityBaselines({
    workspaceRoot: options.workspaceRoot,
    customBaseDir: options.customBaseDir
  });
  const selfProtectionCheck = verifySelfProtectionBaselines(hardening.baselines, options.workspaceRoot);
  const checkpointCheck = verifyEvidenceCheckpoints(options.customBaseDir);
  const canaryCheck = verifyCanarySentinels(options.customBaseDir);
  const breakers = listCircuitBreakers(options.customBaseDir);
  const openCircuitBreakers = breakers
    .filter((b) => b.state === 'open' || b.state === 'recovery_exhausted')
    .map((b) => b.subsystem);
  const rwState = getDefenseState(options.customBaseDir);
  const findings: string[] = [];

  if (!integrityCheck.ok) {
    for (const d of integrityCheck.drifts) {
      findings.push(`Integrity drift [${d.status}]: ${d.relativePath}`);
    }
  }
  if (!selfProtectionCheck.ok) {
    for (const missing of selfProtectionCheck.missingFromBaseline) {
      findings.push(`Nightwatch self-protection missing from baseline: ${missing}`);
    }
    for (const drifted of selfProtectionCheck.driftedFiles) {
      findings.push(`Nightwatch self-protection file drifted: ${drifted}`);
    }
  }
  if (hardening.egress.mode === 'open') {
    findings.push('Nightwatch egress policy weakened: mode is "open" (allowlist disabled).');
  }
  if (!checkpointCheck.ok) {
    for (const issue of checkpointCheck.issues) {
      findings.push(`Evidence checkpoint warning: ${issue}`);
    }
  }
  if (!canaryCheck.intact) {
    for (const c of canaryCheck.compromised) {
      findings.push(`Canary compromised [${c.reason}]: ${c.relativePath}`);
    }
  }
  if (openCircuitBreakers.length > 0) {
    findings.push(`Circuit breaker(s) open/exhausted: ${openCircuitBreakers.join(', ')}`);
  }
  if (rwState.containmentActive || rwState.state === 'CRITICAL_EMERGENCY') {
    findings.push(`Ransomware Defense containment active (${rwState.state}: ${rwState.stateReason})`);
  }

  return {
    scannedAt: new Date().toISOString(),
    healthy: findings.length === 0,
    integrityCheck,
    selfProtectionCheck,
    checkpointCheck,
    canaryCheck,
    egressMode: hardening.egress.mode,
    openCircuitBreakers,
    ransomwareDefenseState: rwState.state,
    findings
  };
}

