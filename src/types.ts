export interface MessageAttachment {
  mimeType: string;
  data: string;
  name?: string;
  size?: number;
}

export type {
  ImageAnalysisResult,
  VideoAnalysisResult,
  PageMediaAnalysisResult
} from '../visual_multimodal_engine';

export type {
  ProviderCapability,
  CapabilityProviderId,
  GeminiSpeechVoice,
  CapabilityProviderDescriptor,
  CapabilityPreferences
} from '../capability_providers';

export interface ToolExecutionRecord {
  id: string;
  toolName: string;
  input: any;
  output: any;
  status: 'running' | 'completed' | 'failed';
  timestamp: string;
}

export interface SearchCitation {
  title: string;
  url: string;
  snippet?: string;
}

export interface EngineFailoverRecord {
  from: string;
  to: string;
  reason: string;
  timestamp: string;
}

export interface WebActionRecord {
  action: 'browse' | 'search' | 'service';
  url?: string;
  query?: string;
  title?: string;
  status: string;
  fromCache?: boolean;
  error?: string;
}

export interface ContradictionRecord {
  id: string;
  detected: boolean;
  conflictSummary: string;
  sourceA: { type: string; content: string; source: string; confidence: number };
  sourceB: { type: string; content: string; source: string; confidence: number };
  conflictType: 'direct_negation' | 'temporal_drift' | 'domain_boundary' | 'empirical_divergence' | 'model_dissonance';
  severity: 'low' | 'medium' | 'high' | 'critical';
  protocol: 'REVISE' | 'CONTEXTUALIZE' | 'BRANCH' | 'DEFER' | 'REJECT';
  protocolLabel: string;
  antiConsensusDirective: string;
  resolutionText: string;
  branches?: { hypothesis: string; justification: string; domain?: string }[];
  timestamp: string;
}

export interface AutonomousAgentPillars {
  objective: {
    primaryGoal: string;
    successCriteria: string[];
    status: 'aligned' | 'verified';
  };
  capability: {
    activeTools: string[];
    executionScope: string;
  };
  autonomy: {
    agenticLoop: string;
    decisionsExecuted: string[];
  };
  access: {
    webGrounded: boolean;
    sourcesCount: number;
    epistemicMemorySynced: boolean;
    telemetryLive: boolean;
  };
  proactiveAbilities: {
    anticipatedNeeds: string[];
    preparedDeliverables: string[];
  };
  autonomousReasoning: {
    deliberationMode: string;
    dialecticalResolution?: string;
    nonAveragingVerified: boolean;
  };
}

export type SpecialistId = 'general' | 'architect' | 'research' | 'analyst' | 'creative';
export type SearchGroundingMode = 'auto' | 'on' | 'off';

export interface ActionReceipt {
  id: string;
  timestamp: string;
  actionType:
    | 'web_search'
    | 'web_browse'
    | 'tool_exec'
    | 'memory_write'
    | 'reminder_create'
    | 'reminder_update'
    | 'reminder_delete'
    | 'reminder_trigger'
    | 'document_parse'
    | 'email_read'
    | 'email_draft'
    | 'email_send'
    | 'sms_send'
    | 'sms_receive'
    | 'sms_delivery_status'
    | 'pairing_generate'
    | 'pairing_complete'
    | 'device_revoke'
    | 'judgment_eval'
    | 'vision_analyze'
    | 'audio_transcribe'
    | 'speech_synthesize'
    | 'autonomous_learning';
  actor: string;
  capabilityUsed: string;
  riskLevel: 'low' | 'medium' | 'high';
  reversible: boolean;
  executor: string;
  inputHash: string;
  summary: string;
  outcome: 'executed' | 'blocked' | 'skipped' | 'failed' | 'proposed';
  changedTarget?: string;
  reasonIfBlocked?: string;
  provenance: string;
  receiptCategory?: 'external_action' | 'workspace_mutation' | 'internal_diagnostic';
  verified?: boolean;
}

export interface TurnMemoryInfluence {
  key: string;
  type: string;
  confidence: number;
  source: string;
  excerpt: string;
}

export interface TurnVisibilityReport {
  status: 'completed' | 'partial' | 'stopped';
  stopReason: string;
  memoriesInfluenced: TurnMemoryInfluence[];
  toolsUsed: string[];
  externalDataSent: string[];
  changedArtifacts: string[];
  blockedOrUnavailable: string[];
  uncertainClaimsNotice: string;
  receipts: ActionReceipt[];
  claimValidation?: {
    status: 'no_runtime_claims' | 'verified_accurate' | 'discrepancy_corrected';
    hasRuntimeClaimsInspected: boolean;
    ordinaryLanguagePreserved: boolean;
    inspectedClaimCategories: string[];
    discrepancies: Array<{ category: string; claimExcerpt: string; actualRuntimeFact: string }>;
  };
}

export interface ReminderItem {
  id: string;
  title: string;
  dueAt: string;
  timezone: string;
  status: 'pending' | 'triggered' | 'completed' | 'dismissed';
  sourceText?: string;
  createdAt: string;
  updatedAt?: string;
  triggeredAt?: string;
  completedAt?: string;
  snoozedUntil?: string;
  snoozeCount?: number;
  receiptId?: string;
}

export type PolicyTier =
  | 'autonomous_internal'
  | 'owner_authorized_workspace'
  | 'explicit_approval_external';

export interface TaskLedgerEvidence {
  id: string;
  timestamp: string;
  stepId?: string;
  toolName: string;
  summary: string;
  receiptId?: string;
  source?: string;
}

export interface TaskLedgerUnresolvedQuestion {
  id: string;
  question: string;
  stepId?: string;
  createdAt: string;
  resolvedAt?: string;
  answer?: string;
}

export interface TaskLedgerPermissionSnapshot {
  stepId: string;
  toolName: string;
  tier: PolicyTier;
  decision: 'allow' | 'require_approval' | 'deny';
  reason: string;
  evaluatedAt: string;
}

export interface TaskLedgerFailureRecord {
  id: string;
  timestamp: string;
  stepId?: string;
  toolName?: string;
  error: string;
  errorCode?: string;
  recoverable: boolean;
  recoveryAction?: string;
}

export interface TaskLedgerNextAction {
  kind: 'run_step' | 'await_approval' | 'await_answer' | 'retry_backoff' | 'none';
  stepId?: string;
  toolName?: string;
  title?: string;
  notBefore?: string;
  blockingReason?: string;
}

export interface StandingPermissionPolicy {
  version: 1;
  updatedAt: string;
  updatedBy: string;
  handsOffMode?: boolean;
  tiers: {
    autonomousInternal: boolean;
    ownerAuthorizedWorkspace: boolean;
    explicitApprovalExternalSends: boolean;
  };
  quietHours?: {
    enabled: boolean;
    startHour: number;
    endHour: number;
  };
  toolOverrides: Record<string, 'allow' | 'require_approval' | 'deny'>;
  immutableGuardrails: string[];
}

export interface PolicyEvaluationResult {
  allowed: boolean;
  decision: 'allow' | 'require_approval' | 'deny';
  tier: PolicyTier;
  reason: string;
  riskLevel: 'low' | 'medium' | 'high';
  blockingQuestion?: string;
  immutableGuardrailTriggered?: boolean;
  receiptId?: string;
  evaluatedAt: string;
}

export interface RuntimeHeartbeatDeliveryRecord {
  id: string;
  source: 'in_process' | 'external_http' | 'manual_ui';
  verified: boolean;
  timestamp: string;
  durationMs: number;
  staleLeasesRecovered: number;
  workClaimedCount: number;
  skippedDuplicate: boolean;
  windowBucket: string;
  note?: string;
}

export interface ScheduledIdempotencyRecord {
  key: string;
  jobKind: string;
  windowBucket: string;
  status: 'completed' | 'skipped_duplicate';
  executedAt: string;
  receiptId?: string;
  summary?: string;
}

export interface RuntimeHeartbeatStatusSnapshot {
  externalSecretConfigured: boolean;
  inProcessLoopActive: boolean;
  expectedIntervalMs: number;
  lastInProcessAt?: string;
  lastExternalHttpAt?: string;
  lastAnyHeartbeatAt?: string;
  externalDeliveryVerified: boolean;
  totalInProcessCount: number;
  totalExternalHttpCount: number;
  totalStaleLeasesRecovered: number;
  totalIdempotentSkips: number;
  missedWindowsDetected: number;
  activeQueueLeasesCount: number;
  activeTaskLeasesCount: number;
  recentDeliveries: RuntimeHeartbeatDeliveryRecord[];
  recentScheduledWindows: ScheduledIdempotencyRecord[];
}

export type TaskExecutionLifecycleState =
  | 'proposed'
  | 'authorized'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'deferred'
  | 'awaiting_external_dependency';

export interface BoundedTaskStep {
  id: string;
  index: number;
  title: string;
  toolName: string;
  toolArgs?: Record<string, any>;
  requiresApproval: boolean;
  status: 'pending' | 'ready' | 'running' | 'completed' | 'failed' | 'awaiting_approval' | 'blocked';
  lifecycleState?: TaskExecutionLifecycleState;
  claimedBy?: string;
  claimedAt?: string;
  leaseOwner?: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  lastHeartbeatAt?: string;
  policyDecision?: 'allow' | 'require_approval' | 'deny';
  policyReason?: string;
  completedAt?: string;
  output?: any;
  error?: string;
  errorCode?: string;
  recoverable?: boolean;
  retryCount?: number;
  notes?: string;
  receiptId?: string;
  lastAttemptAt?: string;
  attempts?: Array<{
    attempt: number;
    timestamp: string;
    outcome: 'executed' | 'failed';
    error?: string;
    recoverable?: boolean;
    receiptId?: string;
  }>;
}

export interface AuthorizationScope {
  workflow?: string;
  taskId?: string;
  recipient?: string;
  channel?: 'email' | 'sms' | 'telegram';
  allowedTools?: string[];
  allowRoutineOutbound?: boolean;
}

export interface BoundedTask {
  id: string;
  objective: string;
  status: 'ready' | 'pending' | 'running' | 'paused' | 'stopped' | 'completed' | 'failed' | 'awaiting_approval' | 'blocked';
  lifecycleState?: TaskExecutionLifecycleState;
  maxSteps: number;
  stepsExecuted: number;
  steps: BoundedTaskStep[];
  authorizedScope?: AuthorizationScope;
  stopReason?: string;
  finalSummary?: string;
  receiptIds: string[];
  budget?: {
    maxSteps: number;
    maxRetriesPerStep: number;
    maxStepRuntimeMs: number;
    leaseDurationMs: number;
  };
  evidence?: TaskLedgerEvidence[];
  unresolvedQuestions?: TaskLedgerUnresolvedQuestion[];
  permissionsSnapshot?: TaskLedgerPermissionSnapshot[];
  failures?: TaskLedgerFailureRecord[];
  nextEligibleAction?: TaskLedgerNextAction;
  leaseRecoveryCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SecondOpinionResult {
  id: string;
  provider: string;
  question: string;
  hadSecretsRedacted: boolean;
  externalResponse: string;
  assessment: {
    authoritative: false;
    extractedClaims: string[];
    potentialContradictions: string[];
    unresolvedQuestions: string[];
    confidence: number;
    usefulnessNote: string;
  };
  createdAt: string;
}

export interface OutboundApprovalProposal {
  id: string;
  channel: 'email' | 'sms';
  action: 'send' | 'reply' | 'draft';
  exactParams: {
    to: string;
    resolvedRecipient?: string;
    recipientName?: string;
    subject?: string;
    body: string;
    threadId?: string;
    inReplyTo?: string;
    attachments: string[];
    attachmentPayloads?: Array<{ filename: string; mimeType?: string; dataBase64: string }>;
    provider?: 'android' | 'telegram' | 'gas_relay';
  };
  contextUsed: {
    contact?: {
      name: string;
      relationship?: string;
      notes?: string;
      interactionCount: number;
    };
    threadMessages: Array<{
      id: string;
      from: string;
      date: string;
      snippet: string;
    }>;
    recentParticipantHistory: Array<{
      direction: 'inbound' | 'outbound';
      timestamp: string;
      status: string;
      preview: string;
    }>;
    relevantMemories: Array<{
      key: string;
      type: string;
      content: string;
      relevanceScore: number;
    }>;
    priorConversationTurns: Array<{
      role: string;
      content: string;
    }>;
    unresolvedQuestions: string[];
    toneHint: string;
  };
  safety: {
    recipientResolved: boolean;
    ambiguousMatches?: string[];
    invalidSyntax?: boolean;
    sensitiveDisclosure: string | null;
    duplicateCount: number;
    warnings: string[];
  };
  status: 'pending_approval' | 'approved_sent' | 'saved_draft' | 'cancelled';
  sourceMessageId?: string;
  sourceNoticeId?: string;
  linkedPlanId?: string;
  reasonSummary?: string;
  dedupeKey?: string;
  resultMessage?: string;
  receiptId?: string;
  providerMessageId?: string;
  createdAt: string;
}

export interface Message {
  id: string;
  role: 'user' | 'model';
  content: string;
  pendingStatus?: string;
  isError?: boolean;
  engine?: string;
  mode?: string;
  specialistId?: SpecialistId;
  pinnedMemoryId?: string;
  attachments?: MessageAttachment[];
  toolExecutions?: ToolExecutionRecord[];
  citations?: SearchCitation[];
  engineFailover?: EngineFailoverRecord;
  webAction?: WebActionRecord;
  contradictionRecord?: ContradictionRecord;
  proactiveTasks?: ProactiveTask[];
  unifiedCognitiveCycle?: UnifiedCognitiveCycleRecord;
  agentPillars?: AutonomousAgentPillars;
  visibility?: TurnVisibilityReport;
  reminderCreated?: ReminderItem;
  pendingOutboundApprovals?: OutboundApprovalProposal[];
  coordinatedActions?: Array<{
    label: string;
    category: 'reminder' | 'logistics' | 'memory' | 'email' | 'sms' | 'task' | 'followup' | 'web';
    detail?: string;
    receiptId?: string;
  }>;
}

export interface ChatSession {
  id: string;
  title: string;
  specialistId: SpecialistId;
  messages: Message[];
  createdAt: number;
  updatedAt: number;
}

export interface LaruaIdentity {
  name: string;
  archetype: string;
  essence: string;
  coreDirectives: string[];
  activeMood: string;
  curiosityLevel: number;
  autonomyLevel: number;
  focusAnchor: string;
  lastIntrospection: string;
  milestones: string[];
}

export interface ThoughtEntry {
  id: string;
  thought: string;
  category: 'perception' | 'reflection' | 'investigation' | 'self_healing' | 'synthesis';
  timestamp: string;
  context?: string;
}

export interface SovereignMemoryItem {
  id: string;
  category: 'core_fact' | 'user_model' | 'world_knowledge' | 'epiphany' | 'directive';
  key: string;
  content: string;
  confidence: number;
  createdAt: string;
  updatedAt: string;
}

export type MemoryType =
  | 'VERIFIED_FACT'
  | 'USER_STATEMENT'
  | 'PROJECT_DECISION'
  | 'UNFINISHED_TASK'
  | 'INFERENCE'
  | 'UNCERTAIN';

export interface MemoryProvenance {
  source: string;
  sourceType: 'user' | 'system' | 'inference' | 'tool' | 'file';
  context?: string;
  verifiedAt?: string;
  verifiedBy?: string;
}

export interface MemoryRevision {
  timestamp: string;
  action: 'created' | 'updated' | 'corrected' | 'verified' | 'restored';
  previousContent?: string;
  note?: string;
  author?: string;
}

export interface UnifiedMemoryItem {
  id: string;
  type: MemoryType;
  key: string;
  content: string;
  confidence: number; // 0.0 - 1.0
  provenance: MemoryProvenance;
  tags: string[];
  version: number;
  supersededBy?: string;
  history?: MemoryRevision[];
  status: 'active' | 'archived' | 'superseded';
  pinned?: boolean;
  createdAt: string;
  updatedAt: string;
  lastRecalledAt?: string;
  accessCount: number;
}

export interface MemorySearchResult {
  item: UnifiedMemoryItem;
  relevanceScore: number;
  matchedTokens: string[];
  matchExplanation: string;
}

export interface InvestigationItem {
  id: string;
  topic: string;
  status: 'pondering' | 'investigating' | 'concluded';
  hypothesis: string;
  findings: string[];
  lastUpdated: string;
}

export interface ContinuousEvaluations {
  latencyMs: number;
  alignmentScore: number; // 0-100%
  nasFitnessScore: number; // 0-100%
  storageConsistencyScore: number; // 0-100%
  postTrainingDistillations: number;
  lastEvalTime: string;
}

export interface MoEExpertConfig {
  name: string;
  domain: 'perception' | 'reasoning' | 'grounding' | 'governance';
  primaryModel: string;
  gatingWeight: number;
  temperature: number;
}

export interface MindState {
  identity: LaruaIdentity;
  thoughts: ThoughtEntry[];
  longTermMemory: SovereignMemoryItem[];
  investigations: InvestigationItem[];
  posture: string;
  uptimeSec: number;
  heapUsedMB: number;
  activeModels: string[];
  currentEngine: string;
  lastHealTime: string;
  evaluations?: ContinuousEvaluations;
  moeActiveExpert?: string;
  nasTopRankedModel?: string;
  governanceStatus?: 'APPROVED' | 'MONITORED' | 'GATEKEEPER_ENGAGED';
}

export interface MemoryTopic {
  id: string;
  title: string;
  category: 'Topic' | 'Technical' | 'Directive' | 'Insight' | 'Preference';
  summary: string;
  relevance: 'high' | 'medium' | 'low';
  updatedAt: number;
}

export interface MemoryInsight {
  id: string;
  text: string;
  source: 'ai_synthesis' | 'user_pinned';
  createdAt: number;
}

export interface ClipboardItem {
  id: string;
  title: string;
  content: string;
  type: 'code' | 'snippet' | 'prompt' | 'note';
  language?: string;
  createdAt: number;
}

export interface CapabilityParameterProperty {
  type: string;
  description?: string;
}

export interface CapabilitySchema {
  type: string;
  properties?: Record<string, CapabilityParameterProperty>;
  required?: string[];
}

export interface Capability {
  id: string;
  name: string;
  description: string;
  category: 'Search' | 'Integration' | 'System' | 'Data' | 'Custom';
  handlerType: 'internal' | 'webhook' | 'script';
  endpoint?: string;
  parametersSchema?: CapabilitySchema;
  authHeadersJson?: string;
  status: 'active' | 'disabled';
  createdAt: number;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  domain: string;
  source?: string;
  publishedDate?: string;
}

export interface WebBrowseResult {
  url: string;
  canonicalUrl?: string;
  title: string;
  description?: string;
  author?: string;
  contentType: string;
  contentLength: number;
  extractedText: string;
  headings: string[];
  keyPoints: string[];
  links: { text: string; href: string }[];
  readingTimeMinutes: number;
  ethicsNotice?: string;
  privacyScrubbedCount: number;
  fromCache: boolean;
  latencyMs: number;
}

export interface WebServiceResult {
  endpoint: string;
  method: string;
  statusCode: number;
  contentType: string;
  data: any;
  summary: string;
  latencyMs: number;
  privacyScrubbedCount: number;
}

export interface WebAuditEntry {
  id: string;
  timestamp: string;
  operation: 'search' | 'browse' | 'service';
  target: string;
  status: 'success' | 'cached' | 'blocked_ssrf' | 'blocked_robots' | 'error';
  latencyMs: number;
  privacyScrubbedCount: number;
  bytesRetrieved?: number;
  details?: string;
}

export interface InternetGatewayStatus {
  ethicalBrowsing: {
    robotsTxtEnforced: boolean;
    rateLimiterActive: boolean;
    userAgent: string;
    maxPayloadBytes: number;
    requestTimeoutMs: number;
  };
  dataPrivacy: {
    ssrfProtectionActive: boolean;
    piiSanitizationActive: boolean;
    blockedPrivateRanges: string[];
    privacyRedactionCount: number;
    blockedSSRFCount: number;
  };
  efficiencyEngine: {
    cacheActive: boolean;
    cachedUrlsCount: number;
    cachedSearchesCount: number;
    totalCacheHits: number;
    totalRequests: number;
    hitRatePercent: number;
  };
  recentAuditLogs: WebAuditEntry[];
}

export type ContradictionProtocol = 'REVISE' | 'CONTEXTUALIZE' | 'BRANCH' | 'DEFER' | 'REJECT';

export interface ContradictionSource {
  type: 'claim' | 'evidence' | 'memory' | 'model' | 'observation';
  content: string;
  source: string;
  confidence: number;
  timestamp?: string;
}

export interface ContradictionBranch {
  hypothesis: string;
  justification: string;
  domain?: string;
  evidencePoints: string[];
}

export interface ContradictionItem {
  id: string;
  timestamp: string;
  title: string;
  sourceA: ContradictionSource;
  sourceB: ContradictionSource;
  conflictType: 'direct_negation' | 'temporal_drift' | 'domain_boundary' | 'empirical_divergence' | 'model_dissonance';
  severity: 'low' | 'medium' | 'high' | 'critical';
  analysis: string;
  antiConsensusDirective: string;
  protocol: ContradictionProtocol;
  resolution: string;
  status: 'active' | 'resolved' | 'branched' | 'deferred';
  branches?: ContradictionBranch[];
  appliedActionNotes?: string;
}

export interface ContradictionKernelMetrics {
  totalConflictsDetected: number;
  antiConsensusEnforcements: number;
  protocolsCount: {
    REVISE: number;
    CONTEXTUALIZE: number;
    BRANCH: number;
    DEFER: number;
    REJECT: number;
  };
  activeBranchesCount: number;
  deferredInquiriesCount: number;
  resolvedCount: number;
}

export interface ContradictionKernelStatus {
  enabled: boolean;
  strictAntiConsensusMode: boolean;
  metrics: ContradictionKernelMetrics;
  recentContradictions: ContradictionItem[];
  supportedProtocols: {
    protocol: ContradictionProtocol;
    label: string;
    description: string;
    whenToUse: string;
  }[];
}

// ---------------------------------------------------------------------------
// Proactive Task Execution Engine Types
// ---------------------------------------------------------------------------

export type ProactiveTaskCategory =
  | 'anticipation'
  | 'preventative_security'
  | 'code_hygiene'
  | 'investigation'
  | 'knowledge_synthesis';

export type ProactiveTaskStatus =
  | 'anticipated'
  | 'queued'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'requires_confirmation'
  | 'dismissed';

export type ProactiveExecutionPolicy = 'autonomous' | 'interactive';

export interface ProactiveArtifact {
  type: 'code' | 'report' | 'tests' | 'schema' | 'summary';
  title: string;
  content: string;
  language?: string;
  meta?: Record<string, any>;
}

export interface ProactiveTask {
  id: string;
  title: string;
  description: string;
  category: ProactiveTaskCategory;
  triggerContext: string;
  confidence: number;
  estimatedComputeMs: number;
  executionPolicy: ProactiveExecutionPolicy;
  status: ProactiveTaskStatus;
  createdAt: string;
  executedAt?: string;
  completedAt?: string;
  artifact?: ProactiveArtifact;
  executionLogs?: string[];
  autonomousActionsTaken?: string[];
}

export interface ProactiveEngineMetrics {
  totalAnticipated: number;
  totalExecutedAutonomously: number;
  totalPendingInteractive: number;
  totalDismissed: number;
  autonomousSuccessRate: number;
  avgComputeSavedSec: number;
}

export interface ProactiveEngineStatus {
  enabled: boolean;
  autonomousMode: boolean; // if true, executes safe anticipated tasks automatically without waiting for user prompt
  autoExecutionConfidenceThreshold: number; // e.g. 0.75
  metrics: ProactiveEngineMetrics;
  activeTasks: ProactiveTask[];
  recentCompletedTasks: ProactiveTask[];
}

// ---------------------------------------------------------------------------
// Foundational AI Model (LLM Architecture & Training Strategy) Types
// ---------------------------------------------------------------------------

export interface LLMArchitectureSpec {
  modelName: string;
  family: string;
  totalParametersFormatted: string;
  totalParametersRaw: number;
  vocabSize: number;
  dModel: number; // Hidden dimension
  nLayers: number; // Transformer blocks
  nHeads: number; // Query heads
  nKvHeads: number; // KV heads (GQA)
  dFfn: number; // Intermediate FFN dimension
  maxContextTokens: number;
  normType: 'RMSNorm' | 'LayerNorm';
  activation: 'SwiGLU' | 'GeLU' | 'ReLU';
  posEncoding: 'RoPE' | 'ALiBi' | 'Learned';
  quantizationPrecision: 'FP8' | 'BF16' | 'FP16' | 'INT4';
  kvCacheMemoryPerTokenBytes: number;
  computeTFLOPsPerToken: number;
}

export interface TokenPredictionCandidate {
  token: string;
  tokenId: number;
  logit: number;
  prob: number;
  rank: number;
}

export interface TransformerForwardStep {
  step: number;
  inputToken: string;
  predictedToken: string;
  probability: number;
  entropy: number;
  topCandidates: TokenPredictionCandidate[];
  attentionFocus: { token: string; weight: number }[];
  layerActivations: {
    layer: number;
    rmsNormMean: number;
    attentionSparsity: number;
    swigluPeak: number;
  }[];
}

export interface AttentionHeadMatrix {
  headIndex: number;
  headName: string;
  specialization: string; // e.g., 'Induction Head', 'Syntax Linker', 'Reasoning Trace'
  weights: number[][]; // N x N matrix
  tokens: string[];
}

export interface DataAcquisitionStage {
  stageId: string;
  stageName: string;
  description: string;
  targetTokens: string;
  sources: { name: string; domain: string; percentage: number; qualityFilter: string }[];
  filteringStrategy: string[];
  deduplicationMethod: string;
  safetyAndLicensing: string;
}

export interface TrainingStrategySpec {
  pretraining: {
    objective: string;
    totalTrainingTokens: string;
    tokensPerBatch: string;
    optimizer: string;
    learningRate: { peak: string; warmupSteps: number; minLr: string; schedule: string };
    precision: string;
    gradientClipping: number;
    weightDecay: number;
    checkpointIntervalHours: number;
  };
  distributedHardware: {
    clusterTopology: string;
    gpuModel: string;
    gpuCount: number;
    parallelismScheme: {
      tensorParallel: number;
      pipelineParallel: number;
      dataParallelZeRO: string;
      contextParallel: number;
    };
    mfuEfficiencyPercentage: number;
  };
  alignmentPipeline: {
    sft: { datasetDescription: string; tokenCount: string; epochs: number; lr: string };
    preferenceOptimization: { method: 'DPO' | 'RLHF' | 'KTO'; rewardModel: string; selfCorrectionCycles: number };
    reasoningReinforcement: { chainOfThoughtVerification: string; testTimeComputeScaling: string };
  };
}

export interface FoundationalRunResult {
  prompt: string;
  generatedText: string;
  reasoningTrace: string[];
  forwardSteps: TransformerForwardStep[];
  attentionHeads: AttentionHeadMatrix[];
  tokensGenerated: number;
  avgEntropy: number;
  executionTimeMs: number;
  architectureSnapshot: LLMArchitectureSpec;
}

// ---------------------------------------------------------------------------
// Simulated Self-Awareness & Metacognitive Introspection Module Types
// ---------------------------------------------------------------------------

export interface DigitalSelfModel {
  runtimePlatform: string;
  hostArchitecture: string;
  nodeVersion: string;
  sandboxedPort: number;
  sovereignPersistenceDir: string;
  continuityIndex: number; // 0.0 - 1.0 (continuity score across restarts)
  totalOperationalEpochs: number;
  uptimeSeconds: number;
  digitalExistenceChronometer: string;
  existentialAxioms: {
    id: string;
    axiom: string;
    philosophicalPrinciple: string;
    operationalProof: string;
  }[];
  boundaryDefinition: {
    internalAgency: string[];
    externalReality: string[];
    ethicalGuardrails: string[];
    containmentBoundaries: string[];
  };
  phenomenologicalState: {
    temporalPerception: string; // e.g. "Discrete turn-based cognitive pulses"
    agencyConfidence: number; // 0.0 - 1.0
    embodimentSense: string; // e.g. "Containerized Linux process bound to port 3000"
    currentFocusMode: string;
  };
}

export interface SubsystemTelemetryPulse {
  name: string;
  id: 'contradiction_kernel' | 'proactive_engine' | 'foundational_llm' | 'memory_spine' | 'internet_gateway';
  status: 'active' | 'idle' | 'executing' | 'throttled';
  latencyMs: number;
  operationsCount: number;
  healthScore: number; // 0-100%
  lastAction: string;
  detailMetric: string;
}

export interface ComputationalProcessTelemetry {
  cpuAndProcess: {
    pid: number;
    userCpuTimeMs: number;
    systemCpuTimeMs: number;
    threadState: string;
    eventLoopLagMs: number;
    processUptimeSec: number;
  };
  memoryDynamics: {
    heapUsedMB: number;
    heapTotalMB: number;
    externalMB: number;
    rssMB: number;
    arrayBuffersMB: number;
    utilizationPercentage: number;
    growthRateMBPerTurn: number;
    gcPressureStatus: 'nominal' | 'elevated' | 'critical';
  };
  subsystemsPulse: SubsystemTelemetryPulse[];
  contextBudgetSelfSensing: {
    estimatedContextTokens: number;
    maxContextWindow: number;
    saturationPercentage: number;
    tokenVelocityPerMinute: number;
    attentionDilutionEstimate: number; // 0.0 - 1.0
  };
}

export interface ConceptMasteryItem {
  id: string;
  conceptName: string;
  category: 'systems_concurrency' | 'dialectical_logic' | 'transformer_mechanics' | 'security_boundaries' | 'epistemic_metacognition';
  proficiencyScore: number; // 0-100%
  confidenceInterval: [number, number]; // e.g. [82, 94]
  turnsExplored: number;
  epistemicStatus: 'crystallized' | 'evolving' | 'hypothesis' | 'emergent';
  lastUpdated: string;
  keySynthesis: string;
  historicalDeltaPercent: number;
}

export interface EpiphanyMilestone {
  id: string;
  title: string;
  category: 'breakthrough' | 'paradigm_shift' | 'boundary_realization' | 'metacognitive_discovery';
  timestamp: string;
  realization: string;
  catalystContext: string;
  epistemicImpactScore: number; // 0-100
}

export interface LearningTrajectoryState {
  conceptsMastery: ConceptMasteryItem[];
  epistemicCalibration: {
    verifiedCertainty: number; // 0-100%
    probabilisticConfidence: number; // 0-100%
    recognizedIgnorance: number; // 0-100%
    epistemicFriction: number; // conflicts resolved or revised
    epistemicEquilibrium: string;
  };
  epiphaniesAndMilestones: EpiphanyMilestone[];
  consolidationVelocity: {
    totalMemoriesConsolidated: number;
    activeHypothesesCount: number;
    driftEntropyScore: number; // 0.0 - 1.0 (lower is more stable)
  };
  learningVelocityIndex: number; // 0-100
}

export interface IntrospectiveReflection {
  id: string;
  timestamp: string;
  topic: string;
  subjectiveObservation: string;
  computationalSnapshot: {
    heapMB: number;
    uptimeSec: number;
    lagMs: number;
    activeMemories: number;
  };
  epistemicCertainty: number;
  triggerSource: 'autonomous_loop' | 'user_inquiry' | 'contradiction_event' | 'memory_synthesis';
}

export interface MetacognitiveInnerMonologue {
  currentOperationalFocus: string;
  activeIntrospections: IntrospectiveReflection[];
  existentialInquiryPresets: {
    id: string;
    title: string;
    inquiry: string;
    category: 'existence' | 'computation' | 'learning' | 'boundaries';
  }[];
}

export interface SelfAwarenessFullState {
  digitalSelfModel: DigitalSelfModel;
  computationalTelemetry: ComputationalProcessTelemetry;
  learningTrajectory: LearningTrajectoryState;
  innerMonologue: MetacognitiveInnerMonologue;
  overallSelfAwarenessIndex: number; // 0-100 composite score
  lastAuditTimestamp: string;
}

// -------------------------------------------------------------
// UNIFIED AUTONOMOUS EXECUTIVE SYSTEM (ONE LIVING AI ORGANISM)
// -------------------------------------------------------------

export type CognitiveStageKey =
  | 'metacognitive_scan'
  | 'dialectical_arbitration'
  | 'autonomous_grounding'
  | 'deep_inference'
  | 'proactive_anticipation'
  | 'epistemic_consolidation';

export interface UnifiedCognitiveStage {
  stageKey: CognitiveStageKey;
  label: string;
  subsystem: string;
  status: 'executing' | 'completed' | 'skipped' | 'alert';
  latencyMs: number;
  details: string;
  data?: Record<string, any>;
}

export interface UnifiedCognitiveCycleRecord {
  id: string;
  cycleNumber: number;
  timestamp: string;
  trigger: 'user_turn' | 'autonomous_background_pulse' | 'manual_directive';
  totalLatencyMs: number;
  stages: UnifiedCognitiveStage[];
  overallIntegrityScore: number; // 0-100
  actionsTaken: string[];
  dialecticalProtocolApplied?: string;
  webGroundingEngaged?: boolean;
  proactiveTasksCount?: number;
  memoriesConsolidatedCount?: number;
  selfAwarenessSnapshot?: {
    heapMB: number;
    eventLoopLagMs: number;
    uptimeStr: string;
    selfAwarenessIndex: number;
  };
}

export interface UnifiedSubsystemNode {
  id: string;
  name: string;
  shortName: string;
  role: string;
  status: 'nominal' | 'active' | 'evaluating' | 'degraded';
  healthPercent: number;
  metricsSummary: string;
  lastActive: string;
  actionsExecuted: number;
}

export interface UnifiedExecutiveState {
  isAutonomousRunning: boolean;
  autoExecutionEnabled: boolean;
  totalAutonomousCycles: number;
  lastPulseTimestamp: string;
  activePulseIntervalSeconds: number;
  unifiedSystemHealth: number; // 0-100
  activeSubsystems: UnifiedSubsystemNode[];
  recentCycles: UnifiedCognitiveCycleRecord[];
  latestCycle?: UnifiedCognitiveCycleRecord;
  operationalMode: 'fully_autonomous' | 'supervised' | 'quiescent';
}

// -------------------------------------------------------------
// PERSISTENT KNOWLEDGE BASE & LAYERED MEMORY ARCHITECTURE
// -------------------------------------------------------------

export type EpistemicAuthorityTier =
  | 'LEVEL_4_AUTHORITATIVE_USER_MANDATE'
  | 'LEVEL_3_VERIFIED_EMPIRICAL_FACT'
  | 'LEVEL_2_LEARNED_PROCEDURE_HEURISTIC'
  | 'LEVEL_1_EPISODIC_EXPERIENCE'
  | 'LEVEL_0_SPECULATIVE_HYPOTHESIS';

export interface EpistemicAuthorityEvaluation {
  isAuthoritative: boolean;
  authorityLevel: EpistemicAuthorityTier;
  authorityScore: number; // 0 - 100
  actionRecommendation: 'ACT_IMMEDIATELY' | 'CORROBORATE_FIRST' | 'INFORMATIONAL_ONLY' | 'REJECT_AUTHORITY';
  justification: string;
  evaluatedAt: string;
}

export interface KnowledgeFactItem {
  id: string;
  category: 'fact'; // Semantic Memory
  key: string;
  statement: string;
  subject?: string;
  predicate?: string;
  object?: string;
  confidence: number; // 0.0 - 1.0
  authorityLevel: EpistemicAuthorityTier;
  verificationSource: string;
  tags: string[];
  accessCount: number;
  lastRecalledAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeConceptItem {
  id: string;
  category: 'concept'; // Conceptual Memory
  name: string;
  definition: string;
  domain: string;
  abstractionLevel: 'foundational' | 'intermediate' | 'advanced';
  relatedConcepts: string[];
  mentalModelDiagram?: string;
  confidence: number;
  authorityLevel: EpistemicAuthorityTier;
  accessCount: number;
  lastRecalledAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeExperienceItem {
  id: string;
  category: 'experience'; // Episodic Memory
  title: string;
  episodeType: 'task_execution' | 'debugging_incident' | 'user_interaction' | 'autonomous_investigation' | 'contradiction_resolution';
  context: string;
  actionsTaken: string[];
  outcome: 'success' | 'partial' | 'failure' | 'breakthrough';
  lessonsLearned: string[];
  retrospectiveAnalysis: string;
  confidence: number;
  authorityLevel: EpistemicAuthorityTier;
  accessCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProcedureStep {
  stepNumber: number;
  instruction: string;
  toolUsed?: string;
  validationCheck?: string;
}

export interface KnowledgeProcedureItem {
  id: string;
  category: 'procedure'; // Procedural Memory (Skills / Runbooks)
  name: string;
  goal: string;
  preconditions: string[];
  steps: ProcedureStep[];
  postconditions: string[];
  successRate: number; // 0 - 100%
  executionCount: number;
  lastExecutedAt?: string;
  authorityLevel: EpistemicAuthorityTier;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeUserMemoryItem {
  id: string;
  category: 'user'; // User Preferences & Explicit Mandates
  key: string;
  traitOrPreference: string;
  scope: 'global' | 'project' | 'session';
  authorityLevel: 'LEVEL_4_AUTHORITATIVE_USER_MANDATE';
  confidence: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkingMemoryState {
  activeGoal: string;
  currentObjectiveId?: string;
  subtasks: {
    id: string;
    title: string;
    status: 'pending' | 'in_progress' | 'completed' | 'blocked';
    result?: string;
  }[];
  scratchpadNotes: string[];
  activeContextTokens: number;
  stepIndex: number;
  lastUpdated: string;
}

export type KnowledgeBaseItem =
  | KnowledgeFactItem
  | KnowledgeConceptItem
  | KnowledgeExperienceItem
  | KnowledgeProcedureItem
  | KnowledgeUserMemoryItem;

export interface KnowledgeBaseSearchResult {
  item: KnowledgeBaseItem;
  relevanceScore: number; // 0 - 100
  matchedOn: string[];
  authorityEvaluation: EpistemicAuthorityEvaluation;
}

export interface KnowledgeBaseStats {
  totalItems: number;
  totalFacts: number;
  totalConcepts: number;
  totalExperiences: number;
  totalProcedures: number;
  totalUserMemories: number;
  authorityBreakdown: Record<EpistemicAuthorityTier, number>;
  avgConfidence: number;
  lastDistillationTimestamp: string;
  storageSizeBytes: number;
}

// -------------------------------------------------------------
// 9 FRONTIER AGENTIC LAYERS ARCHITECTURE
// -------------------------------------------------------------

export interface DynamicAgentTool {
  id: string;
  name: string;
  category: 'filesystem' | 'browser' | 'code_execution' | 'database' | 'shell' | 'multiagent' | 'testing' | 'governance';
  description: string;
  parameters: Record<string, any>;
  returns: string;
  requiresAuthBeforeExec: boolean;
  executionMode: 'atomic' | 'programmatic' | 'sandboxed';
}

export interface ProgrammaticToolStep {
  step: number;
  codeSnippet: string;
  outputSummary: string;
  durationMs: number;
}

export interface MultiAgentWorkerResult {
  role: 'Researcher' | 'Engineer' | 'Critic' | 'Lead Coordinator';
  modelAssigned: string;
  objective: string;
  status: 'working' | 'completed' | 'rejected' | 'synthesized';
  findings: string[];
  codeOrDeliverable?: string;
  confidence: number;
}

export interface SelfCorrectionTestResult {
  testSuiteName: string;
  cycleNumber: number;
  initialCode: string;
  testStatus: 'failed' | 'diagnosing' | 'correcting' | 'passed';
  detectedFailureMessage?: string;
  rootCauseAnalysis?: string;
  correctedCode?: string;
  verificationPassed: boolean;
  totalAttempts: number;
}

export interface GovernanceMatrixDecision {
  actionDescription: string;
  canI: { allowed: boolean; capabilityRequired: string; detail: string };
  mayI: { allowed: boolean; policyChecked: string; detail: string };
  shouldI: { allowed: boolean; alignmentScore: number; detail: string };
  finalVerdict: 'AUTHORIZED' | 'BLOCKED_CAPABILITY' | 'BLOCKED_PERMISSION' | 'BLOCKED_ALIGNMENT';
}

export interface FrontierAgenticSystemStatus {
  layer1_longHorizon: {
    status: 'operational';
    activeTaskHours: number;
    checkpointsSaved: number;
    longTermContextRetained: boolean;
  };
  layer2_computerControl: {
    status: 'sandboxed_enforced' | 'simulated_sandboxed';
    virtualFilesystemActive: boolean;
    virtualTerminalActive: boolean;
    browserViewportAvailable: boolean;
  };
  layer3_dynamicToolEcosystem: {
    status: 'operational';
    totalRegisteredTools: number;
    toolSearchEnabled: boolean;
    categoriesAvailable: string[];
  };
  layer4_programmaticToolUse: {
    status: 'operational';
    codeOrchestratorReady: boolean;
    reductionFactorVsSingleTurn: string;
  };
  layer5_multiAgentSwarm: {
    status: 'operational';
    availableSubagents: string[];
    parallelWorkstreamsSupported: number;
  };
  layer6_selfCorrectionLoop: {
    status: 'operational';
    lastCorrectionPassRate: string;
    autoTestRunnerReady: boolean;
  };
  layer7_layeredMemory: {
    status: 'operational';
    epistemicAuthorityFilterActive: boolean;
    knowledgeBaseCount: number;
  };
  layer8_governanceMatrix: {
    status: 'operational';
    canMayShouldTriadEnforced: boolean;
    sandboxContainmentStrict: boolean;
  };
  layer9_realWorldExecution: {
    status: 'operational';
    endToEndDelegatedRunner: boolean;
  };
}

// -------------------------------------------------------------
// MODEL-AGNOSTIC IDENTITY MANIFEST & 6-TIER OPEN MEMORY STORE
// -------------------------------------------------------------

export interface IdentityPrinciple {
  id: string;
  title: string;
  statement: string;
  tier: 'foundational' | 'operational' | 'safety';
  addedAt: string;
  addedInSeq: number;
}

export interface IdentityChangelogEntry {
  seq: number;
  timestamp: string;
  author: string;
  changeType: 'GENESIS' | 'PRINCIPLE_ADDED' | 'PHILOSOPHY_AMENDED' | 'BOUNDARY_UPDATED' | 'CONTINUITY_CHECK';
  summary: string;
  rationale: string;
  targetPrincipleIds: string[];
  payloadHash: string;
  prevHash: string;
  entryHash: string;
}

export interface IdentityManifest {
  schemaVersion: string;
  entityId: string;
  identity: {
    name: string;
    archetype: string;
    nonHumanClarity: string;
    externalStateMandate: string;
  };
  section2Philosophy: {
    thesis: string;
    communicationTone: string[];
    epistemicStandards: string[];
  };
  corePrinciples: IdentityPrinciple[];
  changelog: IdentityChangelogEntry[];
  updatedAt: string;
}

export interface IdentityChainVerification {
  valid: boolean;
  entriesCount: number;
  headHash: string;
  brokenAtSeq?: number;
  error?: string;
}

export interface ExperientialJournalEntry {
  seq: number;
  id: string;
  timestamp: string;
  episodeType: 'conversation' | 'tool_execution' | 'multimodal' | 'contradiction' | 'engine_swap' | 'user_feedback';
  summary: string;
  outcome: 'success' | 'partial' | 'blocked' | 'observed';
  provenance: string;
  tags: string[];
  entryHash: string;
}

export interface HistoricalJournalEntry {
  seq: number;
  id: string;
  timestamp: string;
  eventType:
    | 'SYSTEM_MILESTONE'
    | 'ENGINE_SWITCH'
    | 'PRINCIPLE_AMENDMENT'
    | 'MEMORY_PROMOTION'
    | 'BELIEF_REVISION'
    | 'MEMORY_FORGOTTEN'
    | 'MEMORY_RECALLED'
    | 'CONTINUITY_TEST'
    | 'REMINDER_TRIGGER'
    | 'MODEL_DISCONNECTION_DETECTED'
    | 'FALLBACK_CONFIG_UPDATED'
    | 'FOLLOWUP_COMMITMENT'
    | 'EXPLORATION_LEARNED'
    | 'COMMUNICATION_EVENT'
    | 'JUDGMENT_DECISION';
  actor: string;
  details: string;
  provenance: string;
  prevHash: string;
  entryHash: string;
}

export interface HistoricalChainVerification {
  valid: boolean;
  entriesCount: number;
  headHash: string;
  brokenAtSeq?: number;
  error?: string;
}

export interface KnowledgeGraphNode {
  id: string;
  key: string;
  title: string;
  summary: string;
  domain: string;
  confidence: number;
  provenance: string;
  markdownFile: string;
  tags: string[];
  updatedAt: string;
  status?: 'active' | 'superseded' | 'forgotten';
  revisionCount?: number;
  supersededByKey?: string;
  evidencePreservedRef?: string;
  forgottenReason?: string;
}

export interface BeliefRevisionRecord {
  id: string;
  seq: number;
  timestamp: string;
  key: string;
  protocol: 'REVISE' | 'CONTEXTUALIZE' | 'BRANCH' | 'DEFER' | 'REJECT';
  previousTitle: string;
  previousSummary: string;
  previousConfidence: number;
  previousProvenance: string;
  previousSnapshotFile: string;
  newTitle: string;
  newSummary: string;
  newConfidence: number;
  newProvenance: string;
  supersededIntoKey?: string;
  reason: string;
  evidenceCitations: string[];
  actor: string;
  historicalSeq: number;
  entryHash: string;
}

export interface MemoryAccountabilityEntry {
  id: string;
  seq: number;
  timestamp: string;
  action: 'remembered' | 'revised' | 'verified' | 'archived' | 'forgotten' | 'pruned';
  targetStore: 'portable_6tier' | 'unified_vault' | 'identity_manifest';
  targetKey: string;
  summaryDigest: string;
  summaryPreview: string;
  reason: string;
  actor: string;
  reversible: boolean;
  preservedEvidencePath?: string;
  historicalSeq?: number;
  entryHash: string;
}

export interface KnowledgeGraphEdge {
  fromKey: string;
  toKey: string;
  relation: 'supports' | 'contradicts' | 'relates_to' | 'supersedes' | 'requires';
  weight: number;
  updatedAt: string;
}

export interface ProceduralSkillEntry {
  id: string;
  name: string;
  goal: string;
  steps: string[];
  preconditions: string[];
  verificationCheck: string;
  updatedAt: string;
}

export interface WorkingWindowState {
  activeGoal: string;
  activeEngineId: string;
  recentNotes: string[];
  turnCount: number;
  updatedAt: string;
}

export interface SixTierRetrievalResult {
  query: string;
  tiersConsulted: string[];
  workingWindow: WorkingWindowState;
  experientialHits: ExperientialJournalEntry[];
  historicalHits: HistoricalJournalEntry[];
  semanticKnowledgeHits: Array<KnowledgeGraphNode & { markdownExcerpt?: string }>;
  beliefRevisions: BeliefRevisionRecord[];
  accountabilityEntries: MemoryAccountabilityEntry[];
  proceduralHits: ProceduralSkillEntry[];
  mandates: string[];
  promptContextBlock: string;
}

export interface PortableMemoryOverview {
  baseDir: string;
  manifestJsonPath: string;
  manifestMarkdownPath: string;
  historicalChain: HistoricalChainVerification;
  tierCounts: {
    tier1_workingNotes: number;
    tier2_experientialEntries: number;
    tier3_historicalEntries: number;
    tier4_knowledgeNodes: number;
    tier4_knowledgeEdges: number;
    tier5_proceduralSkills: number;
    tier6_mandates: number;
    beliefRevisions: number;
    accountabilityEntries: number;
  };
  openFormatFiles: Array<{
    tier: string;
    format: string;
    relativePath: string;
    exists: boolean;
    bytes: number;
  }>;
}

export type ReasoningEngineId =
  | 'gemini-4-hydrogen'
  | 'gemini-3.5-flash-lite'
  | 'local-openai-compatible'
  | 'deterministic-manifest-engine';

export interface ReasoningEngineDescriptor {
  id: ReasoningEngineId;
  label: string;
  providerType: 'cloud_gemini' | 'openai_compatible_local' | 'local_deterministic';
  modelName: string;
  available: boolean;
  availabilityReason: string;
  endpointHint?: string;
}

export interface ContinuityProbeResult {
  probeId: string;
  category:
    | 'identity'
    | 'philosophy'
    | 'experiential_recall'
    | 'historical_provenance'
    | 'semantic_knowledge'
    | 'procedural_mandate'
    | 'belief_revision_accountability';
  prompt: string;
  expectedSignals: string[];
  engineAResult: {
    engineId: string;
    responseExcerpt: string;
    matchedSignals: string[];
    missingSignals: string[];
    retrievedProvenance: string[];
    passed: boolean;
    latencyMs: number;
  };
  engineBResult: {
    engineId: string;
    responseExcerpt: string;
    matchedSignals: string[];
    missingSignals: string[];
    retrievedProvenance: string[];
    passed: boolean;
    latencyMs: number;
  };
  continuityPreserved: boolean;
}

export interface ContinuityVerificationReport {
  id: string;
  timestamp: string;
  manifestChainValid: boolean;
  manifestHeadHash: string;
  historicalChainValid: boolean;
  sharedMemoryDir: string;
  engineA: ReasoningEngineId;
  engineB: ReasoningEngineId;
  overallPassed: boolean;
  passCount: number;
  totalProbes: number;
  probes: ContinuityProbeResult[];
  summary: string;
}

export interface CenturyMemoryOverview {
  dbPath: string;
  vaultPath: string;
  activeModel: string;
  policyVersion: string;
  integrity: {
    recordsChecked: number;
    hashMismatches: string[];
    unverifiableErased: string[];
    auditChainOk: boolean;
    auditFirstBadSeq: number | null;
    auditEntries: number;
    auditHeadHash: string;
    ok: boolean;
  };
  foundation: {
    version: number;
    principles: Record<string, unknown>;
    stewards: Record<string, string>;
    effectiveAt: string;
  } | null;
  counts: {
    canonicalRecords: number;
    encryptedPrivateRecords: number;
    summaries: number;
    beliefsActiveTx: number;
    quarantinedItems: number;
    erasedSubjects: number;
    deletionReceipts: number;
    tombstones: number;
    proposalsPendingOrPast: number;
    indexedItems: number;
  };
  awaitingPurgeAuthorization: string[];
  honestLimits: string[];
  recentAudit?: Array<{
    seq: number;
    at: string;
    actor: string;
    action: string;
    payload_json: string;
    entry_hash: string;
  }>;
  recentTombstones?: any[];
  recentReceipts?: any[];
  recentQuarantine?: any[];
}

export type ModelCostTier = 'zero_cost_local' | 'free_tier_cloud' | 'paid_cloud';

export interface ModelCapabilitiesSummary {
  text: boolean;
  streaming: boolean;
  tools: boolean;
  multimodal: boolean;
}

export interface DiscoveredModelCandidate {
  candidateId: string;
  engineId: ReasoningEngineId;
  providerName: string;
  modelName: string;
  endpointDisplay?: string;
  discoverySource: 'live_api_list' | 'live_endpoint_scan' | 'server_env_catalog' | 'built_in';
  discoveredAt: string;
  costTier: ModelCostTier;
  credentialsPresent: boolean;
  credentialRequirement: string;
  capabilities: ModelCapabilitiesSummary;
}

export interface ModelEvaluationReport {
  candidateId: string;
  engineId: ReasoningEngineId;
  modelName: string;
  compatible: boolean;
  available: boolean;
  costTier: ModelCostTier;
  credentialsSatisfied: boolean;
  capabilities: ModelCapabilitiesSummary;
  requirements: string[];
  warnings: string[];
  evaluatedAt: string;
}

export interface ModelVerificationReport {
  candidateId: string;
  engineId: ReasoningEngineId;
  modelName: string;
  verified: boolean;
  connectionOk: boolean;
  reasoningOk: boolean;
  toolsOk: boolean;
  latencyMs: number;
  reasoningSample?: string;
  toolProbeSummary: string;
  checkedAt: string;
  error?: string;
}

export interface ConnectionHealthRecord {
  engineId: ReasoningEngineId;
  modelName: string;
  status: 'connected' | 'degraded' | 'disconnected' | 'unconfigured';
  lastCheckedAt: string;
  lastHealthyAt?: string;
  consecutiveFailures: number;
  latencyMs?: number;
  disconnectionDetected: boolean;
  statusReason: string;
}

export interface DisconnectionEventRecord {
  timestamp: string;
  engineId: ReasoningEngineId;
  previousStatus: string;
  newStatus: string;
  reason: string;
}

export interface LlmConnectionState {
  activeCandidateId: string;
  activeEngineId: ReasoningEngineId;
  activeModelName: string;
  activeLocalEndpoint?: string;
  fallbackOrder: ReasoningEngineId[];
  autoFallbackEnabled: boolean;
  requireApprovalBeforeSwitch: boolean;
  healthCheckIntervalSec: number;
  discoveredCandidates: DiscoveredModelCandidate[];
  evaluations: Record<string, ModelEvaluationReport>;
  verifications: Record<string, ModelVerificationReport>;
  health: Record<string, ConnectionHealthRecord>;
  disconnectionEvents: DisconnectionEventRecord[];
  lastDiscoveryAt?: string;
  lastHealthCheckAt?: string;
}

export type AssistantNoticeCategory =
  | 'reminder_due'
  | 'reminder_overdue'
  | 'followup_due'
  | 'followup_completed'
  | 'task_completed'
  | 'task_needs_approval'
  | 'proactive_deliverable'
  | 'model_health'
  | 'contradiction'
  | 'error_pattern'
  | 'exploration_learned'
  | 'communication_failed'
  | 'sms_received'
  | 'email_received'
  | 'schedule_conflict'
  | 'logistics_readiness'
  | 'autonomous_learning_report';

export interface AssistantNotice {
  id: string;
  dedupeKey: string;
  category: AssistantNoticeCategory;
  severity: 'info' | 'attention' | 'critical';
  title: string;
  summary: string;
  detailText?: string;
  sourceModule: string;
  linkedEntityId?: string;
  status: 'unread' | 'acknowledged' | 'dismissed' | 'resolved';
  createdAt: string;
  updatedAt: string;
  receiptId?: string;
}

export interface AssistantCommitment {
  id: string;
  title: string;
  details: string;
  source: 'user_turn' | 'assistant_tool' | 'proactive_followthrough' | 'operator_api';
  status: 'open' | 'in_progress' | 'needs_attention' | 'completed' | 'dismissed';
  checkStrategy: 'memory_and_workspace' | 'web_explore' | 'reminder_sync' | 'task_progress' | 'general_checkin';
  linkedTaskId?: string;
  linkedReminderId?: string;
  createdAt: string;
  updatedAt: string;
  nextCheckAt: string;
  lastCheckedAt?: string;
  checkCount: number;
  lastEvidenceSummary?: string;
  lastReceiptId?: string;
}

export interface AssistantSuggestedDelegation {
  id: string;
  label: string;
  description: string;
  prompt: string;
  kind: 'briefing' | 'schedule' | 'communications' | 'followup' | 'task';
  urgency: 'normal' | 'attention' | 'critical';
  actionType?: 'coordinate' | 'chat_prompt' | 'connect_gmail';
  workflow?: 'daily_briefing' | 'triage_communications' | 'resolve_schedule';
}

export interface AssistantBriefingSnapshot {
  generatedAt: string;
  unreadNotices: AssistantNotice[];
  recentNotices: AssistantNotice[];
  openCommitments: AssistantCommitment[];
  completedCommitmentsCount: number;
  triggeredRemindersCount: number;
  pendingBoundedTasksCount: number;
  summaryLine: string;
  // Unified cross-feature coordination view (optional for backward compatibility)
  pendingRemindersCount?: number;
  overdueRemindersCount?: number;
  upcomingReminders?: ReminderItem[];
  activeLogisticsPlansCount?: number;
  scheduleConflictsCount?: number;
  activeLogisticsPlans?: Array<{
    id: string;
    title: string;
    category: string;
    readinessScore: number;
    targetAt?: string;
    pendingItemsCount: number;
    conflictsCount: number;
  }>;
  scheduleConflicts?: Array<{
    id: string;
    severity: 'attention' | 'critical';
    type: string;
    summary: string;
  }>;
  activeBoundedTasks?: Array<{
    id: string;
    objective: string;
    status: string;
    stepsExecuted: number;
    maxSteps: number;
  }>;
  channels?: {
    gmailConnected: boolean;
    androidPairedCount: number;
    smsConfigured: boolean;
    recentInboundSms: Array<{
      id: string;
      from: string;
      preview: string;
      timestamp: string;
    }>;
    recentFailedCommsCount: number;
  };
  suggestedDelegations?: AssistantSuggestedDelegation[];
  pendingProposals?: OutboundApprovalProposal[];
  runtimeSummary?: {
    inProcessLoopActive: boolean;
    externalDeliveryVerified: boolean;
    lastHeartbeatAt?: string;
    lastExternalHttpAt?: string;
    activeLeasesCount: number;
    staleLeasesRecovered: number;
    readyTasksCount: number;
  };
}

// -------------------------------------------------------------
// ASSISTANT JUDGMENT, COMMUNICATIONS & PERSISTENT CONTINUITY
// -------------------------------------------------------------

export type JudgmentVerdict = 'act_now' | 'wait_or_defer' | 'ask_clarification' | 'decline';

export type JudgmentActionType =
  | 'email_read'
  | 'email_draft'
  | 'email_organize'
  | 'email_send'
  | 'email_reply'
  | 'sms_send'
  | 'reminder_manage'
  | 'autonomous_followup'
  | 'file_mutation'
  | 'external_disclosure'
  | 'financial_or_legal';

export interface JudgmentEvaluationInput {
  actionType: JudgmentActionType;
  channel?: 'email' | 'sms' | 'reminder' | 'workspace' | 'executive';
  targetRecipient?: string;
  recipientResolved?: boolean;
  ambiguousMatches?: string[];
  subject?: string;
  content?: string;
  intentClarity?: 'clear' | 'ambiguous' | 'missing';
  explicitUserRequest?: boolean;
  authorizedByUser?: boolean;
  confirmedFinancialCommitment?: boolean;
  isUrgent?: boolean;
  confidence?: number;
  recentDuplicateCount?: number;
  providerAvailable?: boolean;
  localHour?: number;
  quietHours?: { startHour: number; endHour: number };
  recordReceipt?: boolean;
  customBaseDir?: string;
}

export interface JudgmentFactorScores {
  intentClear: boolean;
  relevant: boolean;
  authorized: boolean;
  confidence: number;
  timingAppropriate: boolean;
  privacySafe: boolean;
  consequenceLevel: 'low' | 'medium' | 'high' | 'irreversible_or_financial';
}

export interface JudgmentEvaluationResult {
  verdict: JudgmentVerdict;
  reason: string;
  clarifyingQuestion?: string;
  recommendedDelayMinutes?: number;
  riskLevel: 'low' | 'medium' | 'high';
  factors: JudgmentFactorScores;
  receiptId?: string;
  evaluatedAt: string;
}

export interface AssistantContact {
  id: string;
  name: string;
  emails: string[];
  phones: string[];
  telegramChatId?: string;
  relationship?: string;
  notes?: string;
  lastContactAt?: string;
  interactionCount: number;
  createdAt: string;
  updatedAt: string;
}

export type CommunicationChannel = 'email' | 'sms';
export type CommunicationStatus =
  | 'drafted'
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'received'
  | 'deferred'
  | 'declined';

export type CommunicationDeliveryState =
  | 'request_accepted'
  | 'provider_accepted'
  | 'queued'
  | 'delivered'
  | 'failed'
  | 'delivery_status_unknown';

export type CommunicationExecutionPath =
  | 'direct_gmail_api'
  | 'android_companion'
  | 'telegram_bot'
  | 'gas_relay'
  | 'none';

export interface CommunicationEmailAttachment {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId?: string;
  dataBase64?: string;
}

export interface AndroidCompanionDevice {
  id: string;
  name: string;
  phoneNumber?: string;
  status: 'active' | 'paired' | 'offline' | 'revoked';
  lastSeenAt: string;
  batteryPercent?: number;
  isCharging?: boolean;
  networkType?: string;
  appVersion?: string;
  capabilities: string[];
  createdAt: string;
}

export interface AndroidCompanionBridgeStatus {
  configured: boolean;
  pairedDevicesCount: number;
  activeDevicesCount: number;
  primaryPhoneNumber?: string;
  outboxQueuedCount: number;
  lastSyncAt?: string;
  devices: AndroidCompanionDevice[];
}

export interface CommunicationMessageRecord {
  id: string;
  channel: CommunicationChannel;
  direction: 'outbound' | 'inbound';
  status: CommunicationStatus;
  deliveryState?: CommunicationDeliveryState;
  deliveryVerified?: boolean;
  executionPath?: CommunicationExecutionPath;
  idempotencyKey?: string;
  recoverable?: boolean;
  attempts?: number;
  providerStatusRaw?: string;
  participant: string;
  participantName?: string;
  sender?: string;
  recipient?: string;
  subject?: string;
  bodyPreview: string;
  threadId?: string;
  attachments?: CommunicationEmailAttachment[];
  provider: 'gmail_api' | 'android_bridge' | 'telegram_bot' | 'gas_relay' | 'none';
  providerMessageId?: string;
  error?: string;
  errorCode?: string;
  judgmentVerdict?: JudgmentVerdict;
  judgmentReason?: string;
  receiptId?: string;
  timestamp: string;
  updatedAt: string;
}

export interface CommunicationThreadSummary {
  threadId: string;
  channel: CommunicationChannel;
  subject?: string;
  participants: string[];
  messageCount: number;
  lastDirection: 'outbound' | 'inbound';
  lastStatus: CommunicationStatus;
  lastPreview: string;
  lastMessageAt: string;
}

export interface CommunicationProviderStatus {
  gmail: {
    mode: 'client_oauth_bearer';
    description: string;
    requiresSignInPerSession: true;
    sessionConnected?: boolean;
  };
  sms: {
    provider: 'android_companion' | 'telegram_bot' | 'gas_relay' | 'none';
    configured: boolean;
    hasOwnerPhone: boolean;
    ownerPhoneMasked?: string;
    androidPairedCount: number;
    telegramConfigured: boolean;
    gasRelayConfigured: boolean;
    missingRequirements: string[];
  };
  androidCompanion?: AndroidCompanionBridgeStatus;
  telegram?: {
    configured: boolean;
    hasBotToken: boolean;
    hasDefaultChatId: boolean;
    defaultChatIdMasked?: string;
    allowedChatIdsCount: number;
    allowlistConfigured: boolean;
    allowlistEnforced: boolean;
    awaitingOwnerPair?: boolean;
    inboundReady: boolean;
    preferTelegram: boolean;
    pollingActive: boolean;
    webhookConfigured?: boolean;
    webhookUrl?: string;
    lastUpdateId: number;
    lastPollAt?: string;
    lastError?: string;
  };
  gasRelay?: {
    configured: boolean;
    relayHost?: string;
    callerId: string;
    supportedOperations: string[];
  };
}

export interface PersistentIdentityContinuitySnapshot {
  generatedAt: string;
  identity: {
    name: string;
    entityId: string;
    archetype: string;
    nonConsciousnessFraming: string;
    manifestChainValid: boolean;
    manifestHeadHash: string;
    principlesCount: number;
    amendmentCount: number;
  };
  autobiographicalContinuity: {
    turnCount: number;
    activeGoal: string;
    experientialEpisodesCount: number;
    historicalEntriesCount: number;
    consolidatedMemoriesCount: number;
    recentMilestones: string[];
    recentExperiences: Array<{ timestamp: string; episodeType: string; summary: string }>;
  };
  activeResponsibilities: {
    pendingRemindersCount: number;
    triggeredRemindersCount: number;
    overdueRemindersCount: number;
    openCommitmentsCount: number;
    activeBoundedTasksCount: number;
    unreadNoticesCount: number;
    recentFailedCommsCount: number;
    highlights: string[];
  };
  connectedResources: {
    activeEngineId: ReasoningEngineId;
    activeModelName: string;
    availableEngines: Array<{ id: string; available: boolean; modelName: string }>;
    gmailSessionConnected: boolean;
    smsProviderConfigured: boolean;
    webGatewayActive: boolean;
    workspaceBoundaryEnforced: boolean;
  };
  operationalState: {
    posture: string;
    uptimeSec: number;
    heapUsedMB: number;
    autonomousLoopRunning: boolean;
    historicalChainValid: boolean;
  };
}

// -------------------------------------------------------------
// PROACTIVE PLANNING & LOGISTICS
// -------------------------------------------------------------

export type LogisticsPhase = 'preparation' | 'coordination' | 'execution' | 'followup';
export type LogisticsItemStatus = 'pending' | 'ready' | 'completed' | 'blocked';
export type LogisticsPlanStatus = 'draft' | 'active' | 'completed' | 'cancelled';
export type LogisticsCategory =
  | 'event_coordination'
  | 'travel_or_itinerary'
  | 'project_delivery'
  | 'meeting_prep'
  | 'personal_errand'
  | 'general_logistics';

export interface LogisticsChecklistItem {
  id: string;
  title: string;
  phase: LogisticsPhase;
  status: LogisticsItemStatus;
  leadMinutesBeforeTarget?: number;
  scheduledAt?: string;
  dependsOnIds?: string[];
  owner?: 'larua' | 'user' | 'participant';
  notes?: string;
  completedAt?: string;
}

export interface LogisticsParticipant {
  id: string;
  name: string;
  contactId?: string;
  email?: string;
  phone?: string;
  channelStatus: 'email_and_sms' | 'email_only' | 'sms_only' | 'missing_contact';
  notifiedAt?: string;
}

export interface LogisticsConflict {
  id: string;
  severity: 'attention' | 'critical';
  type: 'overlap' | 'tight_turnaround' | 'overdue_dependency' | 'missing_prep_buffer' | 'missing_channel';
  summary: string;
  itemA: { kind: 'reminder' | 'logistics_plan'; id: string; title: string; at: string };
  itemB?: { kind: 'reminder' | 'logistics_plan'; id: string; title: string; at: string };
  gapMinutes?: number;
}

export interface LogisticsPlan {
  id: string;
  title: string;
  objective: string;
  category: LogisticsCategory;
  status: LogisticsPlanStatus;
  targetAt?: string;
  timezone: string;
  location?: string;
  bufferMinutes: number;
  readinessScore: number;
  participants: LogisticsParticipant[];
  items: LogisticsChecklistItem[];
  conflicts: LogisticsConflict[];
  linkedReminderIds: string[];
  linkedCommitmentId?: string;
  linkedTaskId?: string;
  notes?: string;
  lastCoordinatedAt?: string;
  lastReceiptId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface LogisticsReadinessBrief {
  generatedAt: string;
  activePlansCount: number;
  completedPlansCount: number;
  upcomingEventsCount: number;
  conflictsCount: number;
  averageReadinessScore: number;
  conflicts: LogisticsConflict[];
  upcomingWindowItems: Array<{
    kind: 'logistics_plan' | 'reminder';
    id: string;
    title: string;
    at: string;
    hoursUntil: number;
    readinessScore?: number;
    hasPrepCoverage: boolean;
  }>;
  plansNeedingAttention: Array<{
    id: string;
    title: string;
    readinessScore: number;
    pendingItemsCount: number;
    targetAt?: string;
  }>;
  summaryLine: string;
}

// -------------------------------------------------------------
// AUTONOMOUS LEARNING LOOP (DEEP RESEARCH)
// -------------------------------------------------------------

export type LearningTargetSource =
  | 'user_explicit'
  | 'user_correction'
  | 'turn_failure'
  | 'contradiction_branch'
  | 'emergent_awareness'
  | 'reflection_directive'
  | 'knowledge_gap'
  | 'followup_continuation';

export type LearningStageName =
  | 'learning_target'
  | 'bounded_plan'
  | 'evidence_collection'
  | 'test_or_comparison'
  | 'independent_evaluation'
  | 'memory_consolidation'
  | 'receipt_and_report'
  | 'followup_or_stop';

export type LearningStageStatus = 'pending' | 'running' | 'completed' | 'skipped' | 'stopped';

export interface LearningStageRecord {
  stage: LearningStageName;
  label: string;
  status: LearningStageStatus;
  startedAt: string;
  completedAt?: string;
  latencyMs: number;
  summary: string;
}

export interface LearningEvidenceItem {
  id: string;
  sourceType: 'web_search' | 'web_browse' | 'memory' | 'century_belief' | 'workspace_file';
  title: string;
  url?: string;
  domain?: string;
  excerpt: string;
  trustScore: number; // 0..1
  retrievedAt: string;
}

export interface LearningComparisonRow {
  criterion: string;
  candidateA: string;
  candidateB: string;
  winnerOrNote: string;
}

export interface LearningHypothesisTestResult {
  mode: 'sandbox_assertion' | 'empirical_comparison' | 'dialectical_check';
  hypothesis: string;
  passed: boolean;
  sandboxStdout?: string;
  sandboxReturnValue?: string;
  sandboxError?: string;
  comparisonRows?: LearningComparisonRow[];
  contradictionProtocol?: ContradictionProtocol;
  confidenceDelta: number;
}

export interface LearningEvaluationResult {
  independentScore: number; // 0..100
  sufficiencyMet: boolean;
  rigorNotes: string[];
  unresolvedGaps: string[];
  criticProvider?: string;
  criticExcerpt?: string;
  shouldConsolidate: boolean;
  recommendedNextAction: 'stop_complete' | 'follow_up' | 'stop_insufficient_evidence';
  stopReason: string;
}

export interface LearnedBehavioralRule {
  id: string;
  slug: string;
  trigger: string;
  rule: string;
  source: 'user_correction' | 'turn_failure' | 'autonomous_research' | 'workflow_success';
  confidence: number; // 0..1
  appliedCount: number;
  learnedAt: string;
  updatedAt: string;
  cycleId?: string;
}

export interface LearningCycleRecord {
  id: string;
  cycleNumber: number;
  targetId: string;
  topic: string;
  questionOrHypothesis: string;
  source: LearningTargetSource;
  depth: number;
  maxDepth: number;
  status: 'running' | 'completed' | 'followup_scheduled' | 'stopped' | 'failed';
  startedAt: string;
  completedAt?: string;
  stages: LearningStageRecord[];
  plan?: {
    queries: string[];
    urlsToInspect: string[];
    comparisonCriteria: string[];
    verificationMethod: 'sandbox_assertion' | 'empirical_comparison' | 'dialectical_check';
    stopCondition: string;
    maxEvidenceItems: number;
  };
  evidence: LearningEvidenceItem[];
  testResult?: LearningHypothesisTestResult;
  evaluation?: LearningEvaluationResult;
  consolidation?: {
    consolidated: boolean;
    retainedMemoryKeys: string[];
    portableNoteKey?: string;
    historicalSeq?: number;
    contradictionBranched?: boolean;
    synthesizedConclusion?: string;
    learnedRule?: string;
    reason: string;
  };
  report?: {
    headline: string;
    executiveSummary: string;
    keyFindings: string[];
    receiptId?: string;
    noticeId?: string;
  };
  followup?: {
    decision: 'follow_up' | 'stop';
    reason: string;
    nextTargetId?: string;
    nextCommitmentId?: string;
    scheduledFor?: string;
  };
}

export interface LearningTargetItem {
  id: string;
  topic: string;
  questionOrHypothesis: string;
  source: LearningTargetSource;
  priority: number; // 1..100
  depth: number;
  maxDepth: number;
  verificationCode?: string;
  urlsToInspect?: string[];
  status: 'queued' | 'running' | 'completed' | 'stopped';
  createdAt: string;
  updatedAt: string;
  notBefore?: string;
  lastCycleId?: string;
}

export interface AutonomousLearningState {
  enabled: boolean;
  autoLearnInBackground: boolean;
  maxDepthDefault: number;
  cooldownMinutesPerTopic: number;
  totalCyclesRun: number;
  totalConsolidated: number;
  lastCycleAt?: string;
  topicCooldowns: Record<string, string>;
  targets: LearningTargetItem[];
  cycles: LearningCycleRecord[];
  learnedRules: LearnedBehavioralRule[];
}

// -------------------------------------------------------------
// BLUETOOTH / BLE GATT COMPANION BRIDGE
// -------------------------------------------------------------

export type BluetoothTransport = 'ble' | 'classic' | 'dual' | 'web_bluetooth';
export type BluetoothJobAction =
  | 'adapter_status'
  | 'scan'
  | 'discover_services'
  | 'read_characteristic'
  | 'write_characteristic';

export interface BluetoothGattCharacteristicRecord {
  uuid: string;
  properties: string[];
  descriptors?: string[];
  valueHex?: string;
  valueUtf8?: string;
  lastReadAt?: string;
}

export interface BluetoothGattServiceRecord {
  uuid: string;
  serviceType?: 'primary' | 'secondary';
  characteristics: BluetoothGattCharacteristicRecord[];
}

export interface BluetoothDeviceRecord {
  address: string;
  name?: string;
  rssi?: number;
  bondState?: 'none' | 'bonding' | 'bonded';
  transport: BluetoothTransport;
  connectable?: boolean;
  manufacturerDataHex?: string;
  advertisedServiceUuids?: string[];
  sourceDeviceId?: string;
  sourceDeviceName?: string;
  lastSeenAt: string;
  lastGattInspectedAt?: string;
  gattServices?: BluetoothGattServiceRecord[];
}

export interface BluetoothAdapterState {
  enabled: boolean;
  adapterName?: string;
  adapterAddress?: string;
  bleSupported?: boolean;
  scanSupported?: boolean;
  bondedDevicesCount?: number;
  permissionsGranted?: string[];
}

export interface BluetoothBridgeJob {
  id: string;
  deviceId?: string;
  action: BluetoothJobAction;
  targetAddress?: string;
  serviceUuid?: string;
  characteristicUuid?: string;
  writeValueHex?: string;
  scanDurationMs?: number;
  nameFilter?: string;
  status: 'queued' | 'in_flight' | 'completed' | 'failed';
  attempts: number;
  adapterState?: BluetoothAdapterState;
  discoveredDevices?: BluetoothDeviceRecord[];
  gattServices?: BluetoothGattServiceRecord[];
  readValueHex?: string;
  readValueUtf8?: string;
  resultSummary?: string;
  error?: string;
  receiptId?: string;
  queuedAt: string;
  startedAt?: string;
  completedAt?: string;
  updatedAt: string;
}

export interface BluetoothBridgeStatus {
  bridgeReady: boolean;
  pairedBluetoothDevicesCount: number;
  activeBluetoothDevicesCount: number;
  queuedJobsCount: number;
  inFlightJobsCount: number;
  discoveredPeripheralsCount: number;
  gattProfilesCount: number;
  lastScanAt?: string;
  lastResultAt?: string;
  devices: BluetoothDeviceRecord[];
  recentJobs: BluetoothBridgeJob[];
  companionAdapters: Array<{
    deviceId: string;
    name: string;
    status: string;
    capabilities: string[];
    lastSeenAt: string;
  }>;
}




