import fs from 'node:fs';
import path from 'node:path';
import type {
  NightwatchVerdict,
  PendingApprovalRecord,
  QuarantineArtifactRecord,
  RemediationVerificationReport
} from './models.js';
import { createApprovalId, createQuarantineId, createVerificationId } from './ids.js';
import { appendLedgerEvent, computeSha256, verifyPersistedLedgerChain } from './integrity.js';
import { redactSecrets, verifyCanarySentinels, verifyIntegrityBaselines } from './hardening.js';
import {
  ensureNightwatchDirs,
  loadCases,
  loadPendingApprovals,
  loadQuarantineRecords,
  loadRemediationReports,
  resolveConfinedPath,
  saveCases,
  savePendingApprovals,
  saveQuarantineRecords,
  saveRemediationReports
} from './storage.js';
import { computeFileDigests } from './analyzers.js';

function resolveSafeWorkspaceTarget(targetPath: string, workspaceRoot?: string): { root: string; cleanRel: string; resolved: string } {
  const root = path.resolve(workspaceRoot || process.cwd());
  const cleanRel = targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(root, cleanRel);
  if (resolved === root || !resolved.startsWith(root + path.sep)) {
    throw new Error(`Access denied: path "${targetPath}" escapes allowed workspace boundary.`);
  }
  return { root, cleanRel, resolved };
}

/**
 * Safely isolates a file into Nightwatch's non-executable quarantine vault (0o400 read-only).
 * Reversible by default. Never permanently deletes files!
 * Original file is only removed when moveFile=true AND after vault byte-for-byte SHA-256 verification succeeds.
 */
export function quarantineFileToVault(
  input: {
    targetPath?: string;
    contentBuffer?: Buffer;
    filenameHint?: string;
    reason: string;
    verdict?: NightwatchVerdict;
    caseId?: string;
    actor?: string;
    moveFile?: boolean;
  },
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
  } = {}
): QuarantineArtifactRecord {
  const { quarantineVaultDir } = ensureNightwatchDirs(options.customBaseDir);
  let buf: Buffer;
  let cleanRel: string | undefined;
  let resolvedOriginal: string | undefined;

  if (input.targetPath) {
    const safe = resolveSafeWorkspaceTarget(input.targetPath, options.workspaceRoot);
    cleanRel = safe.cleanRel;
    resolvedOriginal = safe.resolved;
    if (!fs.existsSync(resolvedOriginal)) {
      throw new Error(`Quarantine target does not exist: ${cleanRel}`);
    }
    const stat = fs.statSync(resolvedOriginal);
    if (!stat.isFile()) {
      throw new Error(`Quarantine target is not a regular file: ${cleanRel}`);
    }
    if (stat.size > 50 * 1024 * 1024) {
      throw new Error(`Quarantine target exceeds 50 MB vault limit (${stat.size} bytes).`);
    }
    buf = fs.readFileSync(resolvedOriginal);
  } else if (input.contentBuffer) {
    buf = input.contentBuffer;
    cleanRel = input.filenameHint || 'uploaded_sample.bin';
  } else {
    throw new Error('Either targetPath or contentBuffer is required for vault quarantine.');
  }

  const digests = computeFileDigests(buf);
  const quarantineId = createQuarantineId();
  const vaultFilename = `${quarantineId}.nwq`;
  const vaultPath = resolveConfinedPath(quarantineVaultDir, vaultFilename);

  // Store strictly read-only, non-executable
  fs.writeFileSync(vaultPath, buf, { mode: 0o400 });

  // Verify written vault bytes match before touching the original file
  const verifiedSha = computeSha256(fs.readFileSync(vaultPath));
  if (verifiedSha !== digests.sha256) {
    try { fs.unlinkSync(vaultPath); } catch {}
    throw new Error('Vault quarantine integrity check failed; original file left untouched.');
  }

  let movedFromOriginal = false;
  if (input.moveFile && resolvedOriginal) {
    fs.unlinkSync(resolvedOriginal);
    movedFromOriginal = !fs.existsSync(resolvedOriginal);
  }

  const previewRaw = digests.magicType === 'text_or_script'
    ? buf.subarray(0, 600).toString('utf8')
    : `[Binary ${digests.magicType}, ${digests.sizeBytes} bytes, entropy=${digests.entropy}]`;
  const { redactedText } = redactSecrets(previewRaw);

  const rec: QuarantineArtifactRecord = {
    quarantineId,
    createdAt: new Date().toISOString(),
    reason: input.reason,
    targetPath: cleanRel,
    ...(input.caseId ? { caseId: input.caseId } : {}),
    contentPreviewRedacted: redactedText.slice(0, 600),
    sha256: digests.sha256,
    sha1: digests.sha1,
    md5: digests.md5,
    originalSizeBytes: digests.sizeBytes,
    vaultFilename,
    movedFromOriginal,
    verdict: input.verdict || 'suspicious_indicator',
    status: 'quarantined',
    released: false
  };

  const records = loadQuarantineRecords(options.customBaseDir);
  records.push(rec);
  saveQuarantineRecords(records, options.customBaseDir);

  if (input.caseId) {
    const cases = loadCases(options.customBaseDir);
    const cIdx = cases.findIndex((c) => c.caseId === input.caseId);
    if (cIdx !== -1 && !cases[cIdx].quarantineIds.includes(quarantineId)) {
      cases[cIdx].quarantineIds.push(quarantineId);
      cases[cIdx].containmentActions.push(
        `Isolated ${cleanRel || 'artifact'} into locked quarantine vault (${quarantineId})${movedFromOriginal ? ' [removed from original path]' : ' [copy isolated]'}`
      );
      cases[cIdx].updatedAt = new Date().toISOString();
      saveCases(cases, options.customBaseDir);
    }
  }

  appendLedgerEvent(
    {
      eventType: 'VAULT_QUARANTINED',
      actor: input.actor || 'nightwatch',
      caseId: input.caseId,
      summary: `Vault-quarantined ${cleanRel || 'artifact'} (${quarantineId}, sha256=${digests.sha256.slice(0, 12)}, moved=${movedFromOriginal}).`,
      details: { quarantineId, sha256: digests.sha256, vaultFilename, movedFromOriginal }
    },
    options.customBaseDir
  );

  return rec;
}

export function restoreFromQuarantineVault(
  quarantineId: string,
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
    actor?: string;
  } = {}
): { success: boolean; restoredPath?: string; sha256?: string; error?: string } {
  const { quarantineVaultDir } = ensureNightwatchDirs(options.customBaseDir);
  const records = loadQuarantineRecords(options.customBaseDir);
  const idx = records.findIndex((r) => r.quarantineId === quarantineId);
  if (idx === -1) return { success: false, error: `Quarantine record not found: ${quarantineId}` };

  const rec = records[idx];
  if (!rec.vaultFilename || !rec.targetPath) {
    return { success: false, error: 'Quarantine entry is metadata-only and has no vault file to restore.' };
  }

  const vaultPath = resolveConfinedPath(quarantineVaultDir, rec.vaultFilename);
  if (!fs.existsSync(vaultPath)) {
    return { success: false, error: `Vault payload missing for ${quarantineId}` };
  }

  const buf = fs.readFileSync(vaultPath);
  const actualSha = computeSha256(buf);
  if (actualSha !== rec.sha256) {
    return { success: false, error: 'Vault SHA-256 verification failed before restore.' };
  }

  const safeTarget = resolveSafeWorkspaceTarget(rec.targetPath, options.workspaceRoot);
  const dir = path.dirname(safeTarget.resolved);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(safeTarget.resolved, buf);

  records[idx] = {
    ...rec,
    status: 'restored',
    released: true,
    releasedAt: new Date().toISOString()
  };
  saveQuarantineRecords(records, options.customBaseDir);

  appendLedgerEvent(
    {
      eventType: 'VAULT_RESTORED',
      actor: options.actor || 'owner',
      caseId: rec.caseId,
      summary: `Restored ${safeTarget.cleanRel} from verified quarantine vault entry ${quarantineId}.`,
      details: { quarantineId, sha256: actualSha }
    },
    options.customBaseDir
  );

  return { success: true, restoredPath: safeTarget.cleanRel, sha256: actualSha };
}

export function listPendingApprovals(customBaseDir?: string): PendingApprovalRecord[] {
  return loadPendingApprovals(customBaseDir);
}

/**
 * Queues a destructive deletion request for explicit owner approval. Never deletes immediately!
 */
export function requestPermanentDeletionApproval(
  quarantineId: string,
  reason: string,
  options: {
    requestedBy?: string;
    customBaseDir?: string;
  } = {}
): PendingApprovalRecord {
  const records = loadQuarantineRecords(options.customBaseDir);
  const idx = records.findIndex((r) => r.quarantineId === quarantineId);
  if (idx === -1) {
    throw new Error(`Quarantine record not found: ${quarantineId}`);
  }
  const rec = records[idx];
  if (rec.status === 'deleted_verified') {
    throw new Error(`Artifact ${quarantineId} is already deleted and verified.`);
  }

  const approvals = loadPendingApprovals(options.customBaseDir);
  const existing = approvals.find((a) => a.quarantineId === quarantineId && a.status === 'pending');
  if (existing) return existing;

  const now = new Date().toISOString();
  const approval: PendingApprovalRecord = {
    approvalId: createApprovalId(),
    createdAt: now,
    updatedAt: now,
    actionType: 'permanent_delete_quarantine',
    target: rec.targetPath || rec.quarantineId,
    quarantineId: rec.quarantineId,
    caseId: rec.caseId,
    reason: reason.trim() || 'Owner review requested for permanent removal of quarantined artifact',
    evidenceSummary: `sha256=${rec.sha256.slice(0, 16)} | verdict=${rec.verdict || 'suspicious_indicator'} | reason=${rec.reason}`,
    requestedBy: options.requestedBy || 'nightwatch',
    status: 'pending'
  };

  approvals.push(approval);
  savePendingApprovals(approvals, options.customBaseDir);

  records[idx] = { ...rec, status: 'pending_delete', approvalId: approval.approvalId };
  saveQuarantineRecords(records, options.customBaseDir);

  appendLedgerEvent(
    {
      eventType: 'APPROVAL_REQUESTED',
      actor: approval.requestedBy,
      caseId: rec.caseId,
      summary: `Queued permanent deletion approval ${approval.approvalId} for ${approval.target} (${quarantineId}).`,
      details: { approvalId: approval.approvalId, quarantineId, actionType: approval.actionType }
    },
    options.customBaseDir
  );

  return approval;
}

/**
 * Mandatory post-remediation verification gate.
 * Never marks a threat removed/verified unless original path absence, vault state,
 * integrity baselines, canary sentinels, and ledger chain ALL pass.
 */
export function verifyRemediationOutcome(
  input: {
    actionDescription: string;
    caseId?: string;
    quarantineId?: string;
    approvalId?: string;
    originalRelativePath?: string;
    expectVaultPayloadAbsent?: boolean;
  },
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
    actor?: string;
  } = {}
): RemediationVerificationReport {
  const { quarantineVaultDir } = ensureNightwatchDirs(options.customBaseDir);
  const blockers: string[] = [];

  let originalPathAbsent = true;
  if (input.originalRelativePath) {
    try {
      const safe = resolveSafeWorkspaceTarget(input.originalRelativePath, options.workspaceRoot);
      if (fs.existsSync(safe.resolved)) {
        originalPathAbsent = false;
        blockers.push(`Original path still exists on disk: ${safe.cleanRel}`);
      }
    } catch (err: any) {
      originalPathAbsent = false;
      blockers.push(err?.message || 'Unable to verify original path boundary');
    }
  }

  let vaultPayloadAbsent: boolean | undefined;
  if (input.expectVaultPayloadAbsent && input.quarantineId) {
    const qRec = loadQuarantineRecords(options.customBaseDir).find((r) => r.quarantineId === input.quarantineId);
    if (qRec?.vaultFilename) {
      const vaultPath = resolveConfinedPath(quarantineVaultDir, qRec.vaultFilename);
      vaultPayloadAbsent = !fs.existsSync(vaultPath);
      if (!vaultPayloadAbsent) {
        blockers.push(`Vault payload still present: ${qRec.vaultFilename}`);
      }
    } else {
      vaultPayloadAbsent = true;
    }
  }

  const baseline = verifyIntegrityBaselines({
    workspaceRoot: options.workspaceRoot,
    customBaseDir: options.customBaseDir
  });
  if (!baseline.ok) {
    blockers.push(`Baseline integrity drift in: ${baseline.drifts.map((d) => d.relativePath).join(', ')}`);
  }

  const canaries = verifyCanarySentinels(options.customBaseDir);
  if (!canaries.intact) {
    blockers.push(`Canary sentinel compromise: ${canaries.compromised.map((c) => c.relativePath).join(', ')}`);
  }

  const chain = verifyPersistedLedgerChain(options.customBaseDir);
  if (!chain.valid) {
    blockers.push(`Nightwatch ledger hash chain invalid at seq ${chain.brokenAtSeq ?? '?'}`);
  }

  const verified = blockers.length === 0;
  const report: RemediationVerificationReport = {
    verificationId: createVerificationId(),
    verifiedAt: new Date().toISOString(),
    ...(input.caseId ? { caseId: input.caseId } : {}),
    ...(input.quarantineId ? { quarantineId: input.quarantineId } : {}),
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
    actionDescription: input.actionDescription,
    ...(input.originalRelativePath ? { originalPathChecked: input.originalRelativePath } : {}),
    originalPathAbsent,
    ...(vaultPayloadAbsent !== undefined ? { vaultPayloadAbsent } : {}),
    baselineIntegrityOk: baseline.ok,
    canariesIntact: canaries.intact,
    ledgerChainValid: chain.valid,
    verified,
    blockers,
    summary: verified
      ? `VERIFIED: ${input.actionDescription}. Original path absent=${originalPathAbsent}, baselines OK, canaries intact, ledger valid.`
      : `UNVERIFIED: ${input.actionDescription}. Blockers: ${blockers.join('; ')}`
  };

  const reports = loadRemediationReports(options.customBaseDir);
  reports.push(report);
  saveRemediationReports(reports, options.customBaseDir);

  if (input.caseId) {
    const cases = loadCases(options.customBaseDir);
    const cIdx = cases.findIndex((c) => c.caseId === input.caseId);
    if (cIdx !== -1) {
      cases[cIdx].remediationReportIds = [
        ...(cases[cIdx].remediationReportIds || []),
        report.verificationId
      ];
      cases[cIdx].updatedAt = new Date().toISOString();
      saveCases(cases, options.customBaseDir);
    }
  }

  appendLedgerEvent(
    {
      eventType: verified ? 'REMEDIATION_VERIFIED' : 'REMEDIATION_UNVERIFIED',
      actor: options.actor || 'nightwatch-verifier',
      caseId: input.caseId,
      summary: report.summary,
      details: { verificationId: report.verificationId, verified, blockers }
    },
    options.customBaseDir
  );

  return report;
}

/**
 * Owner approves or rejects a pending permanent deletion request.
 * On approve: deletes vault payload + original file (if still present), then ALWAYS runs post-remediation verification!
 */
export function decideApprovalRequest(
  approvalId: string,
  decision: 'approve' | 'reject',
  options: {
    decidedBy?: string;
    decisionNote?: string;
    workspaceRoot?: string;
    customBaseDir?: string;
  } = {}
): {
  approval: PendingApprovalRecord;
  verificationReport?: RemediationVerificationReport;
} {
  const approvals = loadPendingApprovals(options.customBaseDir);
  const aIdx = approvals.findIndex((a) => a.approvalId === approvalId);
  if (aIdx === -1) {
    throw new Error(`Approval request not found: ${approvalId}`);
  }
  const approval = approvals[aIdx];
  if (approval.status !== 'pending') {
    throw new Error(`Approval request ${approvalId} is already "${approval.status}".`);
  }

  const now = new Date().toISOString();
  const decidedBy = options.decidedBy || 'owner';

  if (decision === 'reject') {
    approvals[aIdx] = {
      ...approval,
      status: 'rejected',
      decidedBy,
      decidedAt: now,
      decisionNote: options.decisionNote || 'Owner rejected permanent deletion; item remains safely quarantined.'
    };
    savePendingApprovals(approvals, options.customBaseDir);

    if (approval.quarantineId) {
      const qRecords = loadQuarantineRecords(options.customBaseDir);
      const qIdx = qRecords.findIndex((r) => r.quarantineId === approval.quarantineId);
      if (qIdx !== -1 && qRecords[qIdx].status === 'pending_delete') {
        qRecords[qIdx].status = 'quarantined';
        saveQuarantineRecords(qRecords, options.customBaseDir);
      }
    }

    appendLedgerEvent(
      {
        eventType: 'APPROVAL_REJECTED',
        actor: decidedBy,
        caseId: approval.caseId,
        summary: `Rejected permanent deletion approval ${approvalId} (${approval.target}).`,
        details: { approvalId, decisionNote: approvals[aIdx].decisionNote }
      },
      options.customBaseDir
    );
    return { approval: approvals[aIdx] };
  }

  // Approved: execute permanent removal safely inside confined paths
  const { quarantineVaultDir } = ensureNightwatchDirs(options.customBaseDir);
  const qRecords = loadQuarantineRecords(options.customBaseDir);
  const qIdx = approval.quarantineId
    ? qRecords.findIndex((r) => r.quarantineId === approval.quarantineId)
    : -1;
  const qRec = qIdx !== -1 ? qRecords[qIdx] : undefined;

  let executionError: string | null = null;
  try {
    if (qRec?.vaultFilename) {
      const vaultPath = resolveConfinedPath(quarantineVaultDir, qRec.vaultFilename);
      if (fs.existsSync(vaultPath)) {
        fs.chmodSync(vaultPath, 0o600);
        fs.unlinkSync(vaultPath);
      }
    }
    if (qRec?.targetPath && qRec.movedFromOriginal) {
      try {
        const safe = resolveSafeWorkspaceTarget(qRec.targetPath, options.workspaceRoot);
        if (fs.existsSync(safe.resolved)) {
          fs.unlinkSync(safe.resolved);
        }
      } catch {}
    }
  } catch (err: any) {
    executionError = err?.message || 'Permanent deletion failed';
  }

  const verificationReport = verifyRemediationOutcome(
    {
      actionDescription: `Permanent deletion of quarantined artifact ${approval.target} (approval ${approvalId})`,
      caseId: approval.caseId,
      quarantineId: approval.quarantineId,
      approvalId,
      originalRelativePath: qRec?.movedFromOriginal ? qRec.targetPath : undefined,
      expectVaultPayloadAbsent: Boolean(qRec?.vaultFilename)
    },
    {
      workspaceRoot: options.workspaceRoot,
      customBaseDir: options.customBaseDir,
      actor: decidedBy
    }
  );

  if (executionError) {
    verificationReport.verified = false;
    verificationReport.blockers.push(executionError);
  }

  approvals[aIdx] = {
    ...approval,
    status: verificationReport.verified ? 'executed' : 'failed',
    updatedAt: new Date().toISOString(),
    decidedBy,
    decidedAt: now,
    decisionNote: options.decisionNote || (verificationReport.verified ? 'Approved, deleted, and verified.' : 'Approved, deletion verification flagged blockers.'),
    verificationReportId: verificationReport.verificationId
  };
  savePendingApprovals(approvals, options.customBaseDir);

  if (qIdx !== -1) {
    qRecords[qIdx] = {
      ...qRecords[qIdx],
      status: verificationReport.verified ? 'deleted_verified' : 'delete_failed',
      verificationReportId: verificationReport.verificationId,
      released: verificationReport.verified,
      ...(verificationReport.verified ? { releasedAt: new Date().toISOString() } : {})
    };
    saveQuarantineRecords(qRecords, options.customBaseDir);
  }

  return { approval: approvals[aIdx], verificationReport };
}
