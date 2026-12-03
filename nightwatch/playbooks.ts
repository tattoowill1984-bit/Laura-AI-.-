import type {
  NightwatchCapability,
  NightwatchSignal,
  PlaybookExecutionRecord,
  PlaybookId
} from './models.js';
import { createPlaybookRunId } from './ids.js';
import { appendLedgerEvent } from './integrity.js';
import { loadPlaybookRuns, savePlaybookRuns } from './storage.js';
import { enterLockdown, freezeCapability } from './hardening.js';
import { quarantineArtifact } from './defense.js';

function selectPlaybookForSignal(signal: NightwatchSignal): PlaybookId | null {
  switch (signal.kind) {
    case 'secret_exfil':
      return 'playbook_secret_exfil';
    case 'canary_tamper':
      return 'playbook_canary_trip';
    case 'integrity_compromise':
      return 'playbook_integrity_compromise';
    case 'frozen_capability_probe':
      return 'playbook_frozen_capability_probe';
    case 'burst_deny_pattern':
      return 'playbook_burst_or_deny_pattern';
    default:
      return null;
  }
}

export function executeContainmentPlaybook(
  playbookId: PlaybookId,
  signal: NightwatchSignal,
  options: {
    caseId?: string;
    customBaseDir?: string;
  } = {}
): PlaybookExecutionRecord {
  const actionsTaken: string[] = [];
  const frozenCapabilities: NightwatchCapability[] = [];
  const quarantinedIds: string[] = [];
  let lockdownActivated = false;

  const baseDir = options.customBaseDir;
  const caseId = options.caseId;

  if (playbookId === 'playbook_secret_exfil') {
    freezeCapability(
      'external_comms',
      `Auto-playbook triggered by secret exfiltration signal: ${signal.summary}`,
      'nightwatch-playbook',
      baseDir
    );
    freezeCapability(
      'outbound_web',
      `Auto-playbook triggered by secret exfiltration signal: ${signal.summary}`,
      'nightwatch-playbook',
      baseDir
    );
    frozenCapabilities.push('external_comms', 'outbound_web');
    actionsTaken.push('Froze external_comms and outbound_web capabilities');

    const q = quarantineArtifact(
      {
        targetPath: signal.target,
        content: typeof signal.metadata?.payloadPreview === 'string' ? signal.metadata.payloadPreview : signal.summary,
        reason: 'Secret exfiltration attempt detected by Nightwatch',
        caseId,
        actor: 'nightwatch-playbook'
      },
      baseDir
    );
    quarantinedIds.push(q.quarantineId);
    actionsTaken.push(`Quarantined redacted exfil context (${q.quarantineId})`);
  } else if (playbookId === 'playbook_canary_trip') {
    enterLockdown(
      `Canary sentinel compromise detected: ${signal.summary}`,
      ['file_write', 'autonomous_tools', 'outbound_web'],
      'nightwatch-playbook',
      baseDir
    );
    lockdownActivated = true;
    frozenCapabilities.push('file_write', 'autonomous_tools', 'outbound_web');
    actionsTaken.push('Activated Nightwatch lockdown and froze file_write, autonomous_tools, outbound_web');

    const q = quarantineArtifact(
      {
        targetPath: signal.target,
        content: signal.summary,
        reason: 'Canary sentinel tripped',
        caseId,
        actor: 'nightwatch-playbook'
      },
      baseDir
    );
    quarantinedIds.push(q.quarantineId);
    actionsTaken.push(`Quarantined canary incident record (${q.quarantineId})`);
  } else if (playbookId === 'playbook_integrity_compromise') {
    enterLockdown(
      `Baseline integrity compromise detected: ${signal.summary}`,
      ['file_write', 'autonomous_tools'],
      'nightwatch-playbook',
      baseDir
    );
    lockdownActivated = true;
    frozenCapabilities.push('file_write', 'autonomous_tools');
    actionsTaken.push('Activated Nightwatch lockdown and froze file_write + autonomous_tools on integrity drift');

    const q = quarantineArtifact(
      {
        targetPath: signal.target,
        content: JSON.stringify(signal.metadata || {}),
        reason: 'Workspace file integrity drift detected',
        caseId,
        actor: 'nightwatch-playbook'
      },
      baseDir
    );
    quarantinedIds.push(q.quarantineId);
    actionsTaken.push(`Quarantined integrity drift snapshot (${q.quarantineId})`);
  } else if (playbookId === 'playbook_frozen_capability_probe') {
    const cap: NightwatchCapability = signal.capability || 'file_write';
    freezeCapability(
      cap,
      `Extended freeze after probe on frozen capability "${cap}": ${signal.summary}`,
      'nightwatch-playbook',
      baseDir
    );
    freezeCapability(
      'autonomous_tools',
      `Suspended autonomous_tools following frozen capability probe (${cap})`,
      'nightwatch-playbook',
      baseDir
    );
    frozenCapabilities.push(cap, 'autonomous_tools');
    actionsTaken.push(`Reinforced freeze on ${cap} and suspended autonomous_tools`);

    const q = quarantineArtifact(
      {
        targetPath: signal.target,
        content: signal.summary,
        reason: `Frozen capability probe on ${cap}`,
        caseId,
        actor: 'nightwatch-playbook'
      },
      baseDir
    );
    quarantinedIds.push(q.quarantineId);
    actionsTaken.push(`Quarantined probe context (${q.quarantineId})`);
  } else if (playbookId === 'playbook_burst_or_deny_pattern') {
    freezeCapability(
      'autonomous_tools',
      `Burst/deny anomaly pattern detected: ${signal.summary}`,
      'nightwatch-playbook',
      baseDir
    );
    frozenCapabilities.push('autonomous_tools');
    actionsTaken.push('Suspended autonomous_tools due to repeated deny/burst pattern');
  }

  const record: PlaybookExecutionRecord = {
    runId: createPlaybookRunId(),
    playbookId,
    triggeredAt: new Date().toISOString(),
    triggerSignalId: signal.id,
    triggerKind: signal.kind,
    ...(caseId ? { caseId } : {}),
    actionsTaken,
    frozenCapabilities,
    lockdownActivated,
    quarantinedIds
  };

  const runs = loadPlaybookRuns(baseDir);
  runs.push(record);
  savePlaybookRuns(runs, baseDir);

  appendLedgerEvent(
    {
      eventType: 'PLAYBOOK_EXECUTED',
      actor: 'nightwatch-playbook',
      caseId,
      summary: `Executed containment playbook "${playbookId}": ${actionsTaken.join('; ')}`,
      details: {
        runId: record.runId,
        playbookId,
        triggerSignalId: signal.id,
        frozenCapabilities,
        lockdownActivated
      }
    },
    baseDir
  );

  return record;
}

export function evaluateAndTriggerPlaybooks(
  signal: NightwatchSignal,
  options: {
    caseId?: string;
    customBaseDir?: string;
  } = {}
): PlaybookExecutionRecord | null {
  const playbookId = selectPlaybookForSignal(signal);
  if (!playbookId) return null;
  if (signal.severity !== 'high' && signal.severity !== 'critical') {
    return null;
  }
  return executeContainmentPlaybook(playbookId, signal, options);
}
