import type {
  HardeningState,
  NightwatchCase,
  NightwatchClassification,
  NightwatchSignal,
  NightwatchSignalKind,
  PlaybookExecutionRecord
} from './models.js';
import { createCaseId, createSignalId } from './ids.js';
import {
  appendLedgerEvent,
  verifyPersistedLedgerChain,
  verifySelfProtectionBaselines
} from './integrity.js';
import { loadCases, loadHardeningState, loadPlaybookRuns, saveCases } from './storage.js';
import {
  ensureCanarySentinels,
  initializeIntegrityBaselines,
  verifyCanarySentinels,
  verifyIntegrityBaselines
} from './hardening.js';
import { runDefensiveEnvironmentScan, type DefenseScanReport } from './defense.js';
import { evaluateAndTriggerPlaybooks } from './playbooks.js';
import { verifyEvidenceCheckpoints } from './checkpoint.js';
import { hasNonClosedBreaker } from './circuit_breaker.js';
import { getGatedFetchDnsPinningMode } from './integration.js';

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

function defaultClassification(kind: NightwatchSignalKind, severity: NightwatchSignal['severity']): NightwatchClassification {
  if (kind === 'canary_tamper' || kind === 'secret_exfil') {
    return severity === 'critical' ? 'confirmed_threat' : 'high_risk';
  }
  if (kind === 'integrity_compromise') {
    return severity === 'critical' ? 'high_risk' : 'anomaly';
  }
  if (severity === 'critical' || severity === 'high') return 'high_risk';
  if (severity === 'medium') return 'suspicious';
  if (kind === 'egress_blocked' || kind === 'tool_policy_denied') return 'anomaly';
  return 'informational';
}

function defaultReasoning(kind: NightwatchSignalKind): {
  workingHypotheses: string[];
  alternativeExplanations: string[];
  remainingQuestions: string[];
  provenanceNote: string;
} {
  switch (kind) {
    case 'prompt_injection_detected':
      return {
        workingHypotheses: ['External text contains instruction-like directives attempting to steer assistant behavior.'],
        alternativeExplanations: ['Quoted security example, documentation text, or benign testing.'],
        remainingQuestions: ['Did this come from an untrusted web, document, or email source?'],
        provenanceNote: 'Observed by Nightwatch untrusted-content boundary scanner (zero execution).'
      };
    case 'integrity_compromise':
      return {
        workingHypotheses: ['A protected file changed relative to its known-good SHA-256 baseline.'],
        alternativeExplanations: ['Intentional owner edit or routine maintenance update.'],
        remainingQuestions: ['Does the change match expected owner activity?'],
        provenanceNote: 'Observed by Nightwatch baseline hash verifier.'
      };
    case 'egress_blocked':
      return {
        workingHypotheses: ['An outbound request targeted a host outside the approved allowlist or a private network address.'],
        alternativeExplanations: ['Legitimate service whose hostname has not been added to the allowlist yet.'],
        remainingQuestions: ['Should this destination stay blocked or be approved?'],
        provenanceNote: 'Observed by Nightwatch egress gate.'
      };
    case 'secret_exfil':
      return {
        workingHypotheses: ['An outbound payload contained credential-shaped material.'],
        alternativeExplanations: ['Placeholder example string or accidental paste.'],
        remainingQuestions: ['Was the matched string a live credential that needs rotation?'],
        provenanceNote: 'Observed by Nightwatch secret scanner before transmission.'
      };
    default:
      return {
        workingHypotheses: [`Recorded "${kind.replace(/_/g, ' ')}" event for quiet correlation.`],
        alternativeExplanations: ['Benign operational edge case or transient retry.'],
        remainingQuestions: ['Does this correlate with any other recent events?'],
        provenanceNote: 'Observed by Nightwatch defensive runtime monitor.'
      };
  }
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
    const reasoning = defaultReasoning(signal.kind);
    targetCase = {
      caseId: createCaseId(),
      title: `${signal.kind.replace(/_/g, ' ')}: ${signal.summary.slice(0, 90)}`,
      kind: signal.kind,
      severity: signal.severity,
      status: 'open',
      classification: defaultClassification(signal.kind, signal.severity),
      workingHypotheses: reasoning.workingHypotheses,
      alternativeExplanations: reasoning.alternativeExplanations,
      remainingQuestions: reasoning.remainingQuestions,
      provenanceNote: reasoning.provenanceNote,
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
      if (targetCase.status !== 'contained') {
        targetCase.classification = defaultClassification(signal.kind, 'critical');
      }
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
        updatedCases[idx].classification = 'contained';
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
    classification: 'resolved',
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

export function getNightwatchStatus(customBaseDir?: string, workspaceRoot?: string): {
  healthy: boolean;
  lockdownActive: boolean;
  lockdownReason: string | null;
  frozenCapabilities: string[];
  egressMode: HardeningState['egress']['mode'];
  dnsPinningMode: ReturnType<typeof getGatedFetchDnsPinningMode>;
  allowlistHostCount: number;
  baselineCount: number;
  canaryCount: number;
  openCasesCount: number;
  totalCasesCount: number;
  playbookRunsCount: number;
  chainIntegrity: ReturnType<typeof verifyPersistedLedgerChain>;
  selfProtectionIntegrity: ReturnType<typeof verifySelfProtectionBaselines>;
  checkpoints: ReturnType<typeof verifyEvidenceCheckpoints>;
  openCircuitBreakers: string[];
} {
  const hardening = loadHardeningState(customBaseDir);
  const cases = loadCases(customBaseDir);
  const runs = loadPlaybookRuns(customBaseDir);
  const chainIntegrity = verifyPersistedLedgerChain(customBaseDir);
  const selfProtectionIntegrity = verifySelfProtectionBaselines(hardening.baselines, workspaceRoot);
  const checkpoints = verifyEvidenceCheckpoints(customBaseDir);
  const openCircuitBreakers = hasNonClosedBreaker(['integrity_verifier'], customBaseDir).subsystems;
  const dnsPinningMode = getGatedFetchDnsPinningMode();

  const healthy =
    chainIntegrity.valid &&
    selfProtectionIntegrity.ok &&
    checkpoints.ok &&
    hardening.egress.mode !== 'open' &&
    openCircuitBreakers.length === 0;

  return {
    healthy,
    lockdownActive: hardening.lockdown.active,
    lockdownReason: hardening.lockdown.reason,
    frozenCapabilities: Object.keys(hardening.frozenCapabilities),
    egressMode: hardening.egress.mode,
    dnsPinningMode,
    allowlistHostCount: hardening.egress.allowlistHosts.length,
    baselineCount: Object.keys(hardening.baselines).length,
    canaryCount: Object.keys(hardening.canaries).length,
    openCasesCount: cases.filter((c) => c.status !== 'resolved').length,
    totalCasesCount: cases.length,
    playbookRunsCount: runs.length,
    chainIntegrity,
    selfProtectionIntegrity,
    checkpoints,
    openCircuitBreakers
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
