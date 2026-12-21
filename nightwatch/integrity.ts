import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  IntegrityBaselineRecord,
  IntegrityCheckResult,
  IntegrityDriftItem,
  NightwatchLedgerEntry
} from './models.js';
import { createEventId } from './ids.js';
import { loadLedgerChain, saveLedgerChain, withNightwatchFileLock } from './storage.js';

export const GENESIS_CHAIN_HASH = '0'.repeat(64);

export const REQUIRED_NIGHTWATCH_SELF_PROTECTION_FILES: string[] = [
  'nightwatch/analyzers.ts',
  'nightwatch/checkpoint.ts',
  'nightwatch/circuit_breaker.ts',
  'nightwatch/core.ts',
  'nightwatch/defense.ts',
  'nightwatch/evidence.ts',
  'nightwatch/hardening.ts',
  'nightwatch/ids.ts',
  'nightwatch/index.ts',
  'nightwatch/integration.ts',
  'nightwatch/integrity.ts',
  'nightwatch/investigator.ts',
  'nightwatch/isolation.ts',
  'nightwatch/models.ts',
  'nightwatch/playbooks.ts',
  'nightwatch/rate_limit.ts',
  'nightwatch/self_protect.ts',
  'nightwatch/storage.ts',
  'nightwatch/threat_intel.ts',
  'nightwatch/vault.ts'
];

export const DEFAULT_CRITICAL_WORKSPACE_FILES: string[] = [
  'server.ts',
  'owner_auth.ts',
  'permission_policy_evaluator.ts',
  'larua_control_bridge.ts',
  'autonomous_web_engine.ts',
  'ransomware_defense_engine.ts',
  'llm_connection_manager.ts',
  'second_opinion.ts',
  'package.json',
  ...REQUIRED_NIGHTWATCH_SELF_PROTECTION_FILES
];

export function computeSha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function computeLedgerEntryHash(entry: Omit<NightwatchLedgerEntry, 'entryHash'>): string {
  const canonicalPayload = JSON.stringify({
    seq: entry.seq,
    eventId: entry.eventId,
    timestamp: entry.timestamp,
    eventType: entry.eventType,
    actor: entry.actor,
    caseId: entry.caseId || null,
    summary: entry.summary,
    details: entry.details || null,
    prevHash: entry.prevHash
  });
  return computeSha256(canonicalPayload);
}

export function appendLedgerEvent(
  input: {
    eventType: string;
    actor: string;
    caseId?: string;
    summary: string;
    details?: Record<string, unknown>;
  },
  customBaseDir?: string
): NightwatchLedgerEntry {
  return withNightwatchFileLock(
    'ledger_chain',
    () => {
      const chain = loadLedgerChain(customBaseDir);
      const prev = chain.length > 0 ? chain[chain.length - 1] : null;
      const seq = prev ? prev.seq + 1 : 1;
      const prevHash = prev ? prev.entryHash : GENESIS_CHAIN_HASH;

      const unsigned: Omit<NightwatchLedgerEntry, 'entryHash'> = {
        seq,
        eventId: createEventId(),
        timestamp: new Date().toISOString(),
        eventType: input.eventType,
        actor: input.actor,
        ...(input.caseId ? { caseId: input.caseId } : {}),
        summary: input.summary,
        ...(input.details ? { details: input.details } : {}),
        prevHash
      };

      const entry: NightwatchLedgerEntry = {
        ...unsigned,
        entryHash: computeLedgerEntryHash(unsigned)
      };

      chain.push(entry);
      saveLedgerChain(chain, customBaseDir);
      return entry;
    },
    { customBaseDir }
  );
}

export function verifyLedgerChainEntries(entries: NightwatchLedgerEntry[]): {
  valid: boolean;
  entryCount: number;
  headHash: string;
  brokenAtSeq?: number;
} {
  if (!Array.isArray(entries) || entries.length === 0) {
    return {
      valid: true,
      entryCount: 0,
      headHash: GENESIS_CHAIN_HASH
    };
  }

  let expectedPrevHash = GENESIS_CHAIN_HASH;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.seq !== i + 1 || entry.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: entries[entries.length - 1]?.entryHash || GENESIS_CHAIN_HASH,
        brokenAtSeq: entry.seq ?? i + 1
      };
    }
    const { entryHash, ...unsigned } = entry;
    const recomputed = computeLedgerEntryHash(unsigned);
    if (recomputed !== entryHash) {
      return {
        valid: false,
        entryCount: entries.length,
        headHash: entries[entries.length - 1]?.entryHash || GENESIS_CHAIN_HASH,
        brokenAtSeq: entry.seq
      };
    }
    expectedPrevHash = entryHash;
  }

  return {
    valid: true,
    entryCount: entries.length,
    headHash: expectedPrevHash
  };
}

export function verifyPersistedLedgerChain(customBaseDir?: string): {
  valid: boolean;
  entryCount: number;
  headHash: string;
  brokenAtSeq?: number;
} {
  const entries = loadLedgerChain(customBaseDir);
  return verifyLedgerChainEntries(entries);
}

export function captureWorkspaceBaselines(
  options: {
    workspaceRoot?: string;
    relativeFiles?: string[];
  } = {}
): Record<string, IntegrityBaselineRecord> {
  const root = path.resolve(options.workspaceRoot || process.cwd());
  const targets = options.relativeFiles && options.relativeFiles.length > 0
    ? options.relativeFiles
    : DEFAULT_CRITICAL_WORKSPACE_FILES;
  const baselines: Record<string, IntegrityBaselineRecord> = {};
  const capturedAt = new Date().toISOString();

  for (const rel of targets) {
    const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+/, '');
    const full = path.resolve(root, cleanRel);
    if (!full.startsWith(root + path.sep) && full !== root) continue;
    if (!fs.existsSync(full)) continue;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      const buf = fs.readFileSync(full);
      baselines[cleanRel] = {
        relativePath: cleanRel,
        sha256: computeSha256(buf),
        sizeBytes: buf.byteLength,
        capturedAt
      };
    } catch {
      // Skip unreadable target during capture
    }
  }

  return baselines;
}

export function checkWorkspaceBaselines(
  baselines: Record<string, IntegrityBaselineRecord>,
  workspaceRoot?: string
): IntegrityCheckResult {
  const root = path.resolve(workspaceRoot || process.cwd());
  const entries = Object.values(baselines || {});
  const drifts: IntegrityDriftItem[] = [];
  let verifiedCount = 0;

  for (const rec of entries) {
    const full = path.resolve(root, rec.relativePath);
    if (!full.startsWith(root + path.sep) && full !== root) {
      drifts.push({
        relativePath: rec.relativePath,
        status: 'unreadable',
        expectedSha256: rec.sha256,
        actualSha256: null
      });
      continue;
    }
    if (!fs.existsSync(full)) {
      drifts.push({
        relativePath: rec.relativePath,
        status: 'missing',
        expectedSha256: rec.sha256,
        actualSha256: null
      });
      continue;
    }
    try {
      const buf = fs.readFileSync(full);
      const actual = computeSha256(buf);
      if (actual !== rec.sha256) {
        drifts.push({
          relativePath: rec.relativePath,
          status: 'modified',
          expectedSha256: rec.sha256,
          actualSha256: actual
        });
      } else {
        verifiedCount++;
      }
    } catch {
      drifts.push({
        relativePath: rec.relativePath,
        status: 'unreadable',
        expectedSha256: rec.sha256,
        actualSha256: null
      });
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    ok: drifts.length === 0,
    baselineCount: entries.length,
    verifiedCount,
    drifts
  };
}

export interface SelfProtectionBaselineStatus {
  ok: boolean;
  requiredCount: number;
  baselinedCount: number;
  verifiedCount: number;
  missingFromBaseline: string[];
  driftedFiles: string[];
}

/**
 * Verifies that every Nightwatch enforcement file is actively tracked in baselines AND unmodified.
 * Prevents Nightwatch from silently dropping its own protections from baseline monitoring.
 */
export function verifySelfProtectionBaselines(
  baselines: Record<string, IntegrityBaselineRecord>,
  workspaceRoot?: string
): SelfProtectionBaselineStatus {
  const root = path.resolve(workspaceRoot || process.cwd());
  const missingFromBaseline: string[] = [];
  const driftedFiles: string[] = [];
  let baselinedCount = 0;
  let verifiedCount = 0;

  for (const rel of REQUIRED_NIGHTWATCH_SELF_PROTECTION_FILES) {
    const rec = baselines?.[rel];
    if (!rec) {
      missingFromBaseline.push(rel);
      continue;
    }
    baselinedCount++;
    const full = path.resolve(root, rel);
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) {
      driftedFiles.push(rel);
      continue;
    }
    try {
      const actual = computeSha256(fs.readFileSync(full));
      if (actual !== rec.sha256) {
        driftedFiles.push(rel);
      } else {
        verifiedCount++;
      }
    } catch {
      driftedFiles.push(rel);
    }
  }

  return {
    ok: missingFromBaseline.length === 0 && driftedFiles.length === 0,
    requiredCount: REQUIRED_NIGHTWATCH_SELF_PROTECTION_FILES.length,
    baselinedCount,
    verifiedCount,
    missingFromBaseline,
    driftedFiles
  };
}

