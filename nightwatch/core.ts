import type {
  HardeningState,
  NightwatchCase,
  NightwatchSignal,
  NightwatchSignalKind,
  PlaybookExecutionRecord
} from './models.js';
import { createCaseId, createSignalId } from './ids.js';
import { appendLedgerEvent, verifyPersistedLedgerChain } from './integrity.js';
import { loadCases, loadHardeningState, loadPlaybookRuns, saveCases } from './storage.js';
import {
  ensureCanarySentinels,
  initializeIntegrityBaselines,
  verifyCanarySentinels,
  verifyIntegrityBaselines
} from './hardening.js';
import { runDefensiveEnvironmentScan, type DefenseScanReport } from './defense.js';
import { evaluateAndTriggerPlaybooks } from './playbooks.js';

export interface ReportSignalInput {
  kind: NightwatchSignalKind;
  severity: NightwatchSignal['severity'];
  source: string;
  summary: string;
  target?: string;
  capability?: NightwatchSignal['capability'];
  metadata?: Record<string, unknown>;
  autoPlaybook?: boolean;
}

export interface ReportSignalOutcome {
  signal: NightwatchSignal;
  caseRecord: NightwatchCase;
  playbookRun: PlaybookExecutionRecord | null;
}

export function reportNightwatchSignal(
  input: ReportSignalInput,
  customBaseDir?: string
): ReportSignalOutcome {
  const signal: NightwatchSignal = {
    id: createSignalId(),
    timestamp: new Date().toISOString(),
    kind: input.kind,
    severity: input.severity,
    source: input.source,
    summary: input.summary,
    ...(input.target ? { target: input.target } : {}),
    ...(input.capability ? { capability: input.capability } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {})
  };

  const cases = loadCases(customBaseDir);
  let targetCase = cases.find(
    (c) =>
      c.status !== 'resolved' &&
      c.kind === signal.kind &&
      Date.now() - Date.parse(c.updatedAt) < 15 * 60 * 1000
  );

  const now = new Date().toISOString();
  if (!targetCase) {
    targetCase = {
      caseId: createCaseId(),
      title: `${signal.kind.replace(/_/g, ' ')}: ${signal.summary.slice(0, 90)}`,
      kind: signal.kind,
      severity: signal.severity,
      status: 'open',
      createdAt: now,
      updatedAt: now,
      signals: [signal],
      containmentActions: [],
      playbookRuns: [],
      quarantineIds: []
    };
    cases.push(targetCase);
  } else {
    targetCase.signals = [...targetCase.signals.slice(-49), signal];
    targetCase.updatedAt = now;
    if (signal.severity === 'critical') {
      targetCase.severity = 'critical';
    }
  }

  saveCases(cases, customBaseDir);

  appendLedgerEvent(
    {
      eventType: 'SIGNAL_REPORTED',
      actor: signal.source,
      caseId: targetCase.caseId,
      summary: `[${signal.severity.toUpperCase()}] ${signal.kind}: ${signal.summary}`,
      details: {
        signalId: signal.id,
        kind: signal.kind,
        severity: signal.severity,
        target: signal.target || null
      }
    },
    customBaseDir
  );

  let playbookRun: PlaybookExecutionRecord | null = null;
  if (input.autoPlaybook !== false) {
    playbookRun = evaluateAndTriggerPlaybooks(signal, {
      caseId: targetCase.caseId,
      customBaseDir
    });
    if (playbookRun) {
      const updatedCases = loadCases(customBaseDir);
      const idx = updatedCases.findIndex((c) => c.caseId === targetCase!.caseId);
      if (idx !== -1) {
        updatedCases[idx].status = 'contained';
        updatedCases[idx].updatedAt = new Date().toISOString();
        updatedCases[idx].containmentActions.push(...playbookRun.actionsTaken);
        updatedCases[idx].playbookRuns.push(playbookRun.runId);
        updatedCases[idx].quarantineIds.push(...playbookRun.quarantinedIds);
        saveCases(updatedCases, customBaseDir);
        targetCase = updatedCases[idx];
      }
    }
  }

  return {
    signal,
    caseRecord: targetCase,
    playbookRun
  };
}

export function listNightwatchCases(customBaseDir?: string): NightwatchCase[] {
  return loadCases(customBaseDir);
}

export function resolveNightwatchCase(
  caseId: string,
  resolutionNote: string,
  actor = 'owner',
  customBaseDir?: string
): NightwatchCase | null {
  const cases = loadCases(customBaseDir);
  const idx = cases.findIndex((c) => c.caseId === caseId);
  if (idx === -1) return null;

  const now = new Date().toISOString();
  cases[idx] = {
    ...cases[idx],
    status: 'resolved',
    updatedAt: now,
    resolvedAt: now,
    resolutionNote
  };
  saveCases(cases, customBaseDir);

  appendLedgerEvent(
    {
      eventType: 'CASE_RESOLVED',
      actor,
      caseId,
      summary: `Resolved Nightwatch case ${caseId}: ${resolutionNote}`,
      details: { resolutionNote }
    },
    customBaseDir
  );

  return cases[idx];
}

export function getNightwatchStatus(customBaseDir?: string): {
  lockdownActive: boolean;
  lockdownReason: string | null;
  frozenCapabilities: string[];
  egressMode: HardeningState['egress']['mode'];
  allowlistHostCount: number;
  baselineCount: number;
  canaryCount: number;
  openCasesCount: number;
  totalCasesCount: number;
  playbookRunsCount: number;
  chainIntegrity: ReturnType<typeof verifyPersistedLedgerChain>;
} {
  const hardening = loadHardeningState(customBaseDir);
  const cases = loadCases(customBaseDir);
  const runs = loadPlaybookRuns(customBaseDir);
  const chainIntegrity = verifyPersistedLedgerChain(customBaseDir);

  return {
    lockdownActive: hardening.lockdown.active,
    lockdownReason: hardening.lockdown.reason,
    frozenCapabilities: Object.keys(hardening.frozenCapabilities),
    egressMode: hardening.egress.mode,
    allowlistHostCount: hardening.egress.allowlistHosts.length,
    baselineCount: Object.keys(hardening.baselines).length,
    canaryCount: Object.keys(hardening.canaries).length,
    openCasesCount: cases.filter((c) => c.status !== 'resolved').length,
    totalCasesCount: cases.length,
    playbookRunsCount: runs.length,
    chainIntegrity
  };
}

export function runFullDefensiveCycle(
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
    autoContain?: boolean;
  } = {}
): {
  scanReport: DefenseScanReport;
  chainIntegrity: ReturnType<typeof verifyPersistedLedgerChain>;
  containmentTriggered: boolean;
  triggeredSignals: ReportSignalOutcome[];
} {
  const customBaseDir = options.customBaseDir;
  const autoContain = options.autoContain !== false;
  const triggeredSignals: ReportSignalOutcome[] = [];

  // Ensure baselines/canaries exist if caller invokes a full cycle on fresh store
  const state = loadHardeningState(customBaseDir);
  if (Object.keys(state.baselines).length === 0) {
    initializeIntegrityBaselines({
      workspaceRoot: options.workspaceRoot,
      customBaseDir
    });
  }
  if (Object.keys(state.canaries).length === 0) {
    ensureCanarySentinels(customBaseDir);
  }

  const integrityCheck = verifyIntegrityBaselines({
    workspaceRoot: options.workspaceRoot,
    customBaseDir
  });
  const canaryCheck = verifyCanarySentinels(customBaseDir);
  const scanReport = runDefensiveEnvironmentScan({
    workspaceRoot: options.workspaceRoot,
    customBaseDir
  });
  const chainIntegrity = verifyPersistedLedgerChain(customBaseDir);

  if (autoContain && !integrityCheck.ok) {
    triggeredSignals.push(
      reportNightwatchSignal(
        {
          kind: 'integrity_compromise',
          severity: 'critical',
          source: 'nightwatch-integrity-monitor',
          summary: `Baseline integrity mismatch detected in ${integrityCheck.drifts.map((d) => d.relativePath).join(', ')}`,
          target: integrityCheck.drifts[0]?.relativePath,
          capability: 'file_write',
          metadata: { drifts: integrityCheck.drifts }
        },
        customBaseDir
      )
    );
  }

  if (autoContain && !canaryCheck.intact) {
    triggeredSignals.push(
      reportNightwatchSignal(
        {
          kind: 'canary_tamper',
          severity: 'critical',
          source: 'nightwatch-canary-monitor',
          summary: `Canary sentinel compromised: ${canaryCheck.compromised.map((c) => `${c.relativePath} (${c.reason})`).join(', ')}`,
          target: canaryCheck.compromised[0]?.relativePath,
          capability: 'file_write',
          metadata: { compromised: canaryCheck.compromised }
        },
        customBaseDir
      )
    );
  }

  return {
    scanReport,
    chainIntegrity,
    containmentTriggered: triggeredSignals.length > 0,
    triggeredSignals
  };
}
