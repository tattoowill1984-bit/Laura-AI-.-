export type NightwatchSeverity = 'low' | 'medium' | 'high' | 'critical';

export type NightwatchCaseStatus = 'open' | 'contained' | 'investigating' | 'resolved';

export type NightwatchSignalKind =
  | 'secret_exfil'
  | 'canary_tamper'
  | 'integrity_compromise'
  | 'frozen_capability_probe'
  | 'burst_deny_pattern'
  | 'egress_blocked'
  | 'prompt_injection_detected'
  | 'lockdown_triggered'
  | 'quarantine_created'
  | 'rollback_executed'
  | 'tool_policy_denied';

export type NightwatchCapability =
  | 'file_write'
  | 'outbound_web'
  | 'external_comms'
  | 'autonomous_tools'
  | 'llm_external';

export type EgressMode = 'allowlist' | 'open' | 'locked';

export type EgressPurpose = 'web' | 'web_discovery' | 'local_llm' | 'external_llm' | 'comms' | 'general';

export interface NightwatchSignal {
  id: string;
  timestamp: string;
  kind: NightwatchSignalKind;
  severity: NightwatchSeverity;
  source: string;
  summary: string;
  target?: string;
  capability?: NightwatchCapability;
  metadata?: Record<string, unknown>;
}

export interface NightwatchCase {
  caseId: string;
  title: string;
  kind: NightwatchSignalKind;
  severity: NightwatchSeverity;
  status: NightwatchCaseStatus;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  resolutionNote?: string;
  signals: NightwatchSignal[];
  containmentActions: string[];
  playbookRuns: string[];
  quarantineIds: string[];
}

export interface NightwatchLedgerEntry {
  seq: number;
  eventId: string;
  timestamp: string;
  eventType: string;
  actor: string;
  caseId?: string;
  summary: string;
  details?: Record<string, unknown>;
  prevHash: string;
  entryHash: string;
}

export interface IntegrityBaselineRecord {
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  capturedAt: string;
}

export interface IntegrityDriftItem {
  relativePath: string;
  status: 'modified' | 'missing' | 'unreadable';
  expectedSha256: string;
  actualSha256: string | null;
}

export interface IntegrityCheckResult {
  checkedAt: string;
  ok: boolean;
  baselineCount: number;
  verifiedCount: number;
  drifts: IntegrityDriftItem[];
}

export interface CanarySentinelRecord {
  canaryId: string;
  filename: string;
  relativePath: string;
  expectedSha256: string;
  hmac: string;
  createdAt: string;
  lastVerifiedAt: string;
}

export interface CanaryVerificationResult {
  checkedAt: string;
  intact: boolean;
  checkedCount: number;
  compromised: Array<{
    canaryId: string;
    relativePath: string;
    reason: 'missing' | 'hash_mismatch' | 'hmac_mismatch';
  }>;
}

export interface FrozenCapabilityRecord {
  capability: NightwatchCapability;
  reason: string;
  frozenAt: string;
  frozenBy: string;
}

export interface HardeningState {
  version: 1;
  updatedAt: string;
  lockdown: {
    active: boolean;
    reason: string | null;
    activatedAt: string | null;
    activatedBy: string | null;
  };
  frozenCapabilities: Partial<Record<NightwatchCapability, FrozenCapabilityRecord>>;
  egress: {
    mode: EgressMode;
    allowlistHosts: string[];
    blockedHosts: string[];
  };
  baselines: Record<string, IntegrityBaselineRecord>;
  canaries: Record<string, CanarySentinelRecord>;
}

export interface EgressEvaluation {
  allowed: boolean;
  mode: EgressMode;
  purpose: EgressPurpose;
  hostname?: string;
  reason: string;
  matchedRule?: string;
}

export interface SecretFinding {
  label: string;
  count: number;
  sampleMasked: string;
}

export interface TrustBoundaryMetadata {
  source: string;
  channel?: 'email' | 'web' | 'upload' | 'tool_output' | 'system' | 'owner';
  referenceId?: string;
  author?: string;
}

export interface IsolatedPayload {
  trustLevel: 'untrusted' | 'trusted';
  source: string;
  channel: string;
  referenceId?: string;
  sha256: string;
  injectionSignalsDetected: string[];
  sanitized: boolean;
  originalLength: number;
  wrappedText: string;
  rawEscapedContent: string;
}

export type PlaybookId =
  | 'playbook_secret_exfil'
  | 'playbook_canary_trip'
  | 'playbook_integrity_compromise'
  | 'playbook_frozen_capability_probe'
  | 'playbook_burst_or_deny_pattern';

export interface PlaybookExecutionRecord {
  runId: string;
  playbookId: PlaybookId;
  triggeredAt: string;
  triggerSignalId: string;
  triggerKind: NightwatchSignalKind;
  caseId?: string;
  actionsTaken: string[];
  frozenCapabilities: NightwatchCapability[];
  lockdownActivated: boolean;
  quarantinedIds: string[];
}

export interface QuarantineArtifactRecord {
  quarantineId: string;
  createdAt: string;
  reason: string;
  targetPath?: string;
  caseId?: string;
  contentPreviewRedacted: string;
  sha256: string;
  released: boolean;
  releasedAt?: string;
}

export interface RollbackSnapshotRecord {
  snapshotId: string;
  relativePath: string;
  originalSha256: string;
  contentBase64: string;
  createdAt: string;
}

export interface NightwatchEvidencePackage {
  schema: 'nightwatch-evidence-v1';
  packageId: string;
  generatedAt: string;
  boundaryStatement: string;
  chainIntegrity: {
    valid: boolean;
    entryCount: number;
    headHash: string;
    brokenAtSeq?: number;
  };
  hardeningSnapshot: {
    lockdownActive: boolean;
    lockdownReason: string | null;
    frozenCapabilities: NightwatchCapability[];
    egressMode: EgressMode;
    allowlistHostCount: number;
    baselineFileCount: number;
    canaryCount: number;
  };
  integrityCheck?: IntegrityCheckResult;
  canaryCheck?: CanaryVerificationResult;
  cases: NightwatchCase[];
  playbookRuns: PlaybookExecutionRecord[];
  quarantine: QuarantineArtifactRecord[];
  ledgerEntries: NightwatchLedgerEntry[];
  packageSha256: string;
}
