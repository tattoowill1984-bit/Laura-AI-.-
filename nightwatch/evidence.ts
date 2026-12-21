import fs from 'node:fs';
import path from 'node:path';
import type { NightwatchCapability, NightwatchEvidencePackage } from './models.js';
import { createPackageId } from './ids.js';
import {
  appendLedgerEvent,
  computeSha256,
  verifyLedgerChainEntries,
  verifyPersistedLedgerChain
} from './integrity.js';
import {
  ensureNightwatchDirs,
  loadCases,
  loadHardeningState,
  loadInvestigationFindings,
  loadLedgerChain,
  loadPendingApprovals,
  loadPlaybookRuns,
  loadQuarantineRecords,
  loadRemediationReports,
  resolveConfinedPath
} from './storage.js';

const DEFENSIVE_BOUNDARY_STATEMENT =
  'Nightwatch Defensive Evidence Package (nightwatch-evidence-v1). Strictly defensive containment, integrity verification, and forensic ledger on owner-governed systems.';

export function buildEvidencePackage(
  options: {
    caseId?: string;
    customBaseDir?: string;
    limitLedgerEntries?: number;
  } = {}
): NightwatchEvidencePackage {
  const customBaseDir = options.customBaseDir;
  const chainIntegrity = verifyPersistedLedgerChain(customBaseDir);
  const hardening = loadHardeningState(customBaseDir);
  const allCases = loadCases(customBaseDir);
  const cases = options.caseId
    ? allCases.filter((c) => c.caseId === options.caseId)
    : allCases;

  const allRuns = loadPlaybookRuns(customBaseDir);
  const playbookRuns = options.caseId
    ? allRuns.filter((r) => r.caseId === options.caseId)
    : allRuns;

  const allQuarantine = loadQuarantineRecords(customBaseDir);
  const quarantine = options.caseId
    ? allQuarantine.filter((q) => q.caseId === options.caseId)
    : allQuarantine;

  const allLedger = loadLedgerChain(customBaseDir);
  const ledgerEntries = options.limitLedgerEntries
    ? allLedger.slice(-Math.max(1, options.limitLedgerEntries))
    : allLedger;

  const allFindings = loadInvestigationFindings(customBaseDir);
  const findings = options.caseId
    ? allFindings.filter((f) => f.caseId === options.caseId)
    : allFindings;

  const allApprovals = loadPendingApprovals(customBaseDir);
  const approvals = options.caseId
    ? allApprovals.filter((a) => a.caseId === options.caseId)
    : allApprovals;

  const allReports = loadRemediationReports(customBaseDir);
  const remediationReports = options.caseId
    ? allReports.filter((r) => r.caseId === options.caseId)
    : allReports;

  const unsignedBody = {
    schema: 'nightwatch-evidence-v1' as const,
    packageId: createPackageId(),
    generatedAt: new Date().toISOString(),
    boundaryStatement: DEFENSIVE_BOUNDARY_STATEMENT,
    chainIntegrity,
    hardeningSnapshot: {
      lockdownActive: hardening.lockdown.active,
      lockdownReason: hardening.lockdown.reason,
      frozenCapabilities: Object.keys(hardening.frozenCapabilities) as NightwatchCapability[],
      egressMode: hardening.egress.mode,
      allowlistHostCount: hardening.egress.allowlistHosts.length,
      baselineFileCount: Object.keys(hardening.baselines).length,
      canaryCount: Object.keys(hardening.canaries).length
    },
    cases,
    playbookRuns,
    quarantine,
    findings,
    approvals,
    remediationReports,
    ledgerEntries
  };

  const packageSha256 = computeSha256(JSON.stringify(unsignedBody));

  return {
    ...unsignedBody,
    packageSha256
  };
}

export function writeEvidencePackage(
  pkg: NightwatchEvidencePackage,
  options: {
    customBaseDir?: string;
    filename?: string;
    actor?: string;
  } = {}
): { filePath: string; packageId: string; packageSha256: string } {
  const { evidenceDir } = ensureNightwatchDirs(options.customBaseDir);
  const safeName = (options.filename || `${pkg.packageId}.json`).replace(/[^a-zA-Z0-9._-]/g, '_');
  const finalName = safeName.endsWith('.json') ? safeName : `${safeName}.json`;
  const targetPath = resolveConfinedPath(evidenceDir, finalName);

  fs.writeFileSync(targetPath, JSON.stringify(pkg, null, 2), { encoding: 'utf8', mode: 0o600 });

  appendLedgerEvent(
    {
      eventType: 'EVIDENCE_EXPORTED',
      actor: options.actor || 'nightwatch',
      summary: `Exported nightwatch-evidence-v1 package ${pkg.packageId} (${path.basename(targetPath)}).`,
      details: {
        packageId: pkg.packageId,
        packageSha256: pkg.packageSha256,
        file: path.basename(targetPath),
        casesCount: pkg.cases.length,
        ledgerEntriesCount: pkg.ledgerEntries.length
      }
    },
    options.customBaseDir
  );

  return {
    filePath: targetPath,
    packageId: pkg.packageId,
    packageSha256: pkg.packageSha256
  };
}

export function verifyEvidencePackage(pkg: NightwatchEvidencePackage): {
  valid: boolean;
  schemaValid: boolean;
  digestValid: boolean;
  chainValid: boolean;
  reason?: string;
} {
  if (!pkg || pkg.schema !== 'nightwatch-evidence-v1') {
    return {
      valid: false,
      schemaValid: false,
      digestValid: false,
      chainValid: false,
      reason: 'Invalid or missing nightwatch-evidence-v1 schema'
    };
  }

  const { packageSha256, ...unsigned } = pkg;
  const recomputedDigest = computeSha256(JSON.stringify(unsigned));
  const digestValid = recomputedDigest === packageSha256;

  // Verify ledger chain when ledger contains the full sequence starting at seq 1
  const isFullPrefix = pkg.ledgerEntries.length === 0 || pkg.ledgerEntries[0]?.seq === 1;
  const chainCheck = isFullPrefix
    ? verifyLedgerChainEntries(pkg.ledgerEntries)
    : { valid: true };
  const chainValid = chainCheck.valid;

  const valid = digestValid && chainValid;
  return {
    valid,
    schemaValid: true,
    digestValid,
    chainValid,
    ...(valid
      ? {}
      : {
          reason: !digestValid
            ? 'Package SHA-256 digest mismatch'
            : 'Embedded ledger hash chain verification failed'
        })
  };
}
