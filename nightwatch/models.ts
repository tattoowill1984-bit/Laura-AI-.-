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
  | 'tool_policy_denied'
  | 'malware_indicator'
  | 'threat_intel_hit'
  | 'suspicious_url'
  | 'apk_risk_detected'
  | 'vulnerability_found'
  | 'behavioral_anomaly'
  | 'approval_requested'
  | 'remediation_verified'
  | 'remediation_unverified';

export type NightwatchVerdict =
  | 'confirmed_threat'
  | 'suspicious_indicator'
  | 'inconclusive'
  | 'false_positive';

export type EvidenceSourceKind =
  | 'external_av'
  | 'malware_db'
  | 'local_signature'
  | 'ast_behavior'
  | 'apk_static'
  | 'url_heuristic'
  | 'vuln_audit'
  | 'prompt_injection'
  | 'behavioral_anomaly'
  | 'integrity_monitor'
  | 'ransomware_defense';

export type ThreatIntelProviderId =
  | 'virustotal'
  | 'malwarebazaar'
  | 'urlhaus'
  | 'abuseipdb'
  | 'osv';

export type ThreatIntelLookupStatus =
  | 'hit'
  | 'clean'
  | 'unknown'
  | 'unconfigured'
  | 'error'
  | 'skipped_egress';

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

export type NightwatchClassification =
  | 'informational'
  | 'anomaly'
  | 'suspicious'
  | 'high_risk'
  | 'confirmed_threat'
  | 'contained'
  | 'resolved';

export interface NightwatchCase {
  caseId: string;
  title: string;
  kind: NightwatchSignalKind;
  severity: NightwatchSeverity;
  status: NightwatchCaseStatus;
  classification?: NightwatchClassification;
  verdict?: NightwatchVerdict;
  verdictReason?: string;
  confidence?: 'high' | 'medium' | 'low';
  evidenceSources?: EvidenceSourceKind[];
  findingIds?: string[];
  remediationReportIds?: string[];
  workingHypotheses?: string[];
  alternativeExplanations?: string[];
  remainingQuestions?: string[];
  provenanceNote?: string;
  aiSynthesis?: string;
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

export type QuarantineStatus =
  | 'metadata_only'
  | 'quarantined'
  | 'restored'
  | 'pending_delete'
  | 'deleted_verified'
  | 'delete_failed';

export interface QuarantineArtifactRecord {
  quarantineId: string;
  createdAt: string;
  reason: string;
  targetPath?: string;
  caseId?: string;
  contentPreviewRedacted: string;
  sha256: string;
  sha1?: string;
  md5?: string;
  originalSizeBytes?: number;
  vaultFilename?: string;
  movedFromOriginal?: boolean;
  verdict?: NightwatchVerdict;
  status?: QuarantineStatus;
  approvalId?: string;
  verificationReportId?: string;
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

export interface ProviderReadinessItem {
  provider: ThreatIntelProviderId;
  displayName: string;
  configured: boolean;
  requiresKey: boolean;
  envVarName: string | null;
  host: string;
  allowlisted: boolean;
  statusNote: string;
  capabilities: string[];
}

export interface ThreatIntelLookupResult {
  provider: ThreatIntelProviderId;
  indicator: string;
  indicatorType: 'sha256' | 'url' | 'domain' | 'ip' | 'package';
  status: ThreatIntelLookupStatus;
  maliciousCount?: number;
  suspiciousCount?: number;
  totalEngines?: number;
  summary: string;
  rawTags?: string[];
  referenceUrl?: string;
  cached?: boolean;
  checkedAt: string;
}

export interface ThreatIntelCacheEntry {
  cacheKey: string;
  result: ThreatIntelLookupResult;
  expiresAtMs: number;
}

export interface InvestigationFindingRecord {
  findingId: string;
  caseId?: string;
  createdAt: string;
  target: string;
  artifactType: 'file' | 'script' | 'apk' | 'url' | 'text' | 'workspace_audit' | 'behavioral';
  evidenceSource: EvidenceSourceKind;
  verdict: NightwatchVerdict;
  severity: NightwatchSeverity;
  confidence: 'high' | 'medium' | 'low';
  title: string;
  summary: string;
  matchedIndicators: string[];
  digests?: {
    sha256: string;
    sha1?: string;
    md5?: string;
  };
  details?: Record<string, unknown>;
}

export interface PendingApprovalRecord {
  approvalId: string;
  createdAt: string;
  updatedAt: string;
  actionType: 'permanent_delete_quarantine' | 'permanent_delete_file';
  target: string;
  quarantineId?: string;
  caseId?: string;
  reason: string;
  evidenceSummary: string;
  requestedBy: string;
  status: 'pending' | 'approved' | 'rejected' | 'executed' | 'failed';
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  verificationReportId?: string;
}

export interface RemediationVerificationReport {
  verificationId: string;
  verifiedAt: string;
  caseId?: string;
  quarantineId?: string;
  approvalId?: string;
  actionDescription: string;
  originalPathChecked?: string;
  originalPathAbsent: boolean;
  vaultPayloadAbsent?: boolean;
  baselineIntegrityOk: boolean;
  canariesIntact: boolean;
  ledgerChainValid: boolean;
  verified: boolean;
  blockers: string[];
  summary: string;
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
  findings?: InvestigationFindingRecord[];
  approvals?: PendingApprovalRecord[];
  remediationReports?: RemediationVerificationReport[];
  ledgerEntries: NightwatchLedgerEntry[];
  packageSha256: string;
}
