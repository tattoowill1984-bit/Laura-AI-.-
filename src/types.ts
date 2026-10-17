export interface MessageAttachment {
  mimeType: string;
  data: string;
  name?: string;
  size?: number;
}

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

export interface Message {
  id: string;
  role: 'user' | 'model';
  content: string;
  isError?: boolean;
  engine?: string;
  mode?: string;
  attachments?: MessageAttachment[];
  toolExecutions?: ToolExecutionRecord[];
  citations?: SearchCitation[];
  engineFailover?: EngineFailoverRecord;
  webAction?: WebActionRecord;
  contradictionRecord?: ContradictionRecord;
  proactiveTasks?: ProactiveTask[];
  unifiedCognitiveCycle?: UnifiedCognitiveCycleRecord;
  agentPillars?: AutonomousAgentPillars;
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
    status: 'simulated_sandboxed';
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



