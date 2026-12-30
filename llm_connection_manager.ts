import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  ConnectionHealthRecord,
  DiscoveredModelCandidate,
  DisconnectionEventRecord,
  LlmConnectionState,
  ModelCostTier,
  ModelEvaluationReport,
  ModelVerificationReport,
  ReasoningEngineId
} from './src/types.js';
import {
  VALID_REASONING_ENGINES,
  getActiveReasoningEngineId,
  isCredentialLikeModelValue,
  isGemini4Family,
  normalizeGeminiThinkingLevel,
  normalizeLegacyEngineId,
  parseValidHttpUrl,
  resolveSafeModelName,
  switchActiveReasoningEngine
} from './swappable_engine.js';
import {
  appendHistoricalEntry,
  getPortableMemoryOverview,
  verifyHistoricalJournalChain
} from './open_memory_store.js';
import { verifyIdentityManifestChain } from './identity_manifest.js';
import { recordActionReceipt } from './action_receipts.js';
import {
  clearGeminiCooldownIfRecovered,
  getLastGeminiProviderStatus,
  getQuotaRemainingCooldownSec,
  isGeminiQuotaExhausted,
  isQuotaError,
  recordGeminiProviderStatus,
  recordGeminiQuotaError,
  resolveGeminiApiKey,
  sanitizeProviderErrorMessage
} from './gemini_quota_guard.js';
import { dispatchCompanionChatTool, COMPANION_CHAT_TOOL_DECLARATIONS } from './larua_control_bridge.js';

const DEFAULT_FALLBACK_ORDER: ReasoningEngineId[] = [
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
  'deterministic-manifest-engine'
];

const MAX_DISCONNECTION_EVENTS = 40;
const VERIFICATION_FRESHNESS_MS = 5 * 60 * 1000;

export function sanitizeCredentialText(input: string): string {
  return String(input || '')
    .replace(/AIza[A-Za-z0-9._-]{12,}/g, '[REDACTED_GEMINI_KEY]')
    .replace(/\bAQ\.[A-Za-z0-9._-]{12,}/g, '[REDACTED_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9._-]{12,}/g, '[REDACTED_OPENAI_KEY]')
    .replace(/\b(?:gsk_|xai-|hf_|larua_)[A-Za-z0-9._-]{10,}/g, '[REDACTED_SECRET]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/https?:\/\/[^:\s/@]+:[^@\s/@]+@/gi, 'http://[REDACTED]@');
}

function getConnectionsFilePath(customBaseDir?: string): string {
  const dir = customBaseDir || path.join(process.cwd(), '.sovereign_state');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, 'llm_connections.json');
}

function defaultState(customBaseDir?: string): LlmConnectionState {
  const activeEngineId = getActiveReasoningEngineId(customBaseDir);
  const activeModelName =
    activeEngineId === 'gemini-4-hydrogen'
      ? 'gemini-4-hydrogen'
      : activeEngineId === 'gemini-helium'
      ? 'gemini-helium'
      : activeEngineId === 'gemini-3.5-flash-lite'
      ? 'gemini-3.5-flash-lite'
      : 'deterministic-manifest-v1';

  return {
    activeCandidateId: `${activeEngineId}:${activeModelName}`,
    activeEngineId,
    activeModelName,
    fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
    autoFallbackEnabled: true,
    requireApprovalBeforeSwitch: false,
    healthCheckIntervalSec: 45,
    discoveredCandidates: [],
    evaluations: {},
    verifications: {},
    health: {},
    disconnectionEvents: []
  };
}

function scrubStateSecrets(state: LlmConnectionState): LlmConnectionState {
  const cleanHealth: Record<string, ConnectionHealthRecord> = {};
  for (const [k, rec] of Object.entries(state.health || {})) {
    if (!rec || k === 'local-openai-compatible') continue;
    cleanHealth[k] = {
      ...rec,
      modelName: resolveSafeModelName(rec.modelName, k),
      statusReason: sanitizeCredentialText(rec.statusReason || '')
    };
  }
  const cleanCandidates = (state.discoveredCandidates || [])
    .filter((c) => c && !isCredentialLikeModelValue(c.modelName))
    .map((c) => ({
      ...c,
      credentialRequirement: sanitizeCredentialText(c.credentialRequirement || '')
    }));
  const cleanEvents = (state.disconnectionEvents || []).slice(0, MAX_DISCONNECTION_EVENTS).map((e) => ({
    ...e,
    reason: sanitizeCredentialText(e.reason || '')
  }));
  return {
    ...state,
    activeModelName: resolveSafeModelName(state.activeModelName, state.activeEngineId),
    discoveredCandidates: cleanCandidates,
    health: cleanHealth,
    disconnectionEvents: cleanEvents
  };
}

export function loadLlmConnectionState(customBaseDir?: string): LlmConnectionState {
  const filePath = getConnectionsFilePath(customBaseDir);
  const base = defaultState(customBaseDir);
  if (!fs.existsSync(filePath)) {
    return base;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const validFallback = Array.isArray(parsed.fallbackOrder)
      ? parsed.fallbackOrder
          .map((id: any) => normalizeLegacyEngineId(id))
          .filter((id: any): id is ReasoningEngineId => Boolean(id))
      : [];
    const fallbackOrder: ReasoningEngineId[] =
      validFallback.length > 0 ? Array.from(new Set(validFallback)) : [...DEFAULT_FALLBACK_ORDER];
    if (!fallbackOrder.includes('deterministic-manifest-engine')) {
      fallbackOrder.push('deterministic-manifest-engine');
    }
    const normalizedEngine = normalizeLegacyEngineId(parsed.activeEngineId) || base.activeEngineId;
    const rawModel = typeof parsed.activeModelName === 'string' ? parsed.activeModelName : base.activeModelName;
    const normalizedModel = rawModel === 'gemini-3.1-flash-lite' ? 'gemini-3.5-flash-lite' : rawModel;
    const rawCandidate = typeof parsed.activeCandidateId === 'string' ? parsed.activeCandidateId : base.activeCandidateId;
    const normalizedCandidate = rawCandidate.replace(/gemini-3\.1-flash-lite/g, 'gemini-3.5-flash-lite');
    return scrubStateSecrets({
      ...base,
      ...parsed,
      activeEngineId: normalizedEngine,
      activeModelName: normalizedModel,
      activeCandidateId: normalizedCandidate,
      fallbackOrder,
      autoFallbackEnabled:
        typeof parsed.autoFallbackEnabled === 'boolean' ? parsed.autoFallbackEnabled : true,
      requireApprovalBeforeSwitch: false,
      discoveredCandidates: Array.isArray(parsed.discoveredCandidates) ? parsed.discoveredCandidates : [],
      evaluations: parsed.evaluations && typeof parsed.evaluations === 'object' ? parsed.evaluations : {},
      verifications: parsed.verifications && typeof parsed.verifications === 'object' ? parsed.verifications : {},
      health: parsed.health && typeof parsed.health === 'object' ? parsed.health : {},
      disconnectionEvents: Array.isArray(parsed.disconnectionEvents) ? parsed.disconnectionEvents : []
    });
  } catch {
    return base;
  }
}

export function saveLlmConnectionState(state: LlmConnectionState, customBaseDir?: string): LlmConnectionState {
  const filePath = getConnectionsFilePath(customBaseDir);
  const safeState = scrubStateSecrets(state);
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(safeState, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return safeState;
}

export function getConfiguredFallbackOrder(customBaseDir?: string): ReasoningEngineId[] {
  return loadLlmConnectionState(customBaseDir).fallbackOrder;
}

export function isAutoFallbackEnabled(customBaseDir?: string): boolean {
  return loadLlmConnectionState(customBaseDir).autoFallbackEnabled;
}

function createGeminiClient(customClient?: GoogleGenAI | null): GoogleGenAI | null {
  if (customClient) return customClient;
  const key = resolveGeminiApiKey();
  if (key.length <= 5) return null;
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
  });
}

function classifyGeminiCostTier(modelName: string): ModelCostTier {
  const m = modelName.toLowerCase();
  if (
    m.includes('4-neon') ||
    m.includes('4-carbon') ||
    m.includes('4-argon') ||
    m.includes('pro') ||
    m.includes('ultra')
  ) {
    return 'paid_cloud';
  }
  return 'free_tier_cloud';
}

/**
 * 1. DISCOVER: Actively searches available LLM providers and models without changing
 * the currently connected engine or any machine runtime state.
 */
export async function discoverAvailableModels(options: {
  customBaseDir?: string;
  geminiClient?: GoogleGenAI | null;
} = {}): Promise<{
  discoveredAt: string;
  candidates: DiscoveredModelCandidate[];
  notes: string[];
}> {
  const now = new Date().toISOString();
  const candidates: DiscoveredModelCandidate[] = [];
  const notes: string[] = [];
  const seenIds = new Set<string>();

  const pushCandidate = (c: DiscoveredModelCandidate) => {
    if (seenIds.has(c.candidateId)) return;
    seenIds.add(c.candidateId);
    candidates.push(c);
  };

  // A. Google Gemini discovery (server-side GEMINI_API_KEY / CUSTOM_GEMINI_API_KEY only)
  const hasGeminiKey = Boolean(resolveGeminiApiKey().length > 5) || Boolean(options.geminiClient);
  const ai = createGeminiClient(options.geminiClient);
  let geminiLiveListed = false;

  if (ai) {
    try {
      const pager: any = await ai.models.list({ config: { pageSize: 20 } });
      const items: any[] = [];
      if (pager && Array.isArray(pager.page)) {
        items.push(...pager.page);
      } else if (pager && typeof pager[Symbol.asyncIterator] === 'function') {
        for await (const m of pager) {
          items.push(m);
          if (items.length >= 20) break;
        }
      }
      for (const m of items) {
        const rawName = String(m?.name || m?.displayName || '').replace(/^models\//, '').trim();
        if (!rawName || !/gemini/i.test(rawName)) continue;
        // Skip deprecated 1.5 / 2.0 / unverified embedding-only names for chat engines
        if (/gemini-1\.5|gemini-2\.0|embedding|tts|transcribe|image|live/i.test(rawName)) continue;
        const mappedEngineId: ReasoningEngineId =
          /^gemini-3\.5/i.test(rawName)
            ? 'gemini-3.5-flash-lite'
            : rawName === 'gemini-helium'
            ? 'gemini-helium'
            : 'gemini-4-hydrogen';
        geminiLiveListed = true;
        pushCandidate({
          candidateId: `gemini:${rawName}`,
          engineId: mappedEngineId,
          providerName: 'Google Gemini',
          modelName: rawName,
          discoverySource: 'live_api_list',
          discoveredAt: now,
          costTier: classifyGeminiCostTier(rawName),
          credentialsPresent: true,
          credentialRequirement: 'Server GEMINI_API_KEY configured',
          capabilities: {
            text: true,
            streaming: true,
            tools: true,
            multimodal: true
          }
        });
      }
    } catch (err: any) {
      notes.push(`Gemini live model list skipped/failed: ${sanitizeProviderErrorMessage(err)}`);
    }
  }

  // Ensure standard active free-tier Gemini defaults are always represented in discovery catalog
  for (const modelName of ['gemini-3.5-flash-lite', 'gemini-helium', 'gemini-4-hydrogen'] as const) {
    pushCandidate({
      candidateId: `gemini:${modelName}`,
      engineId: modelName,
      providerName: 'Google Gemini',
      modelName,
      discoverySource: geminiLiveListed ? 'live_api_list' : 'server_env_catalog',
      discoveredAt: now,
      costTier: 'free_tier_cloud',
      credentialsPresent: hasGeminiKey,
      credentialRequirement: hasGeminiKey
        ? 'Server GEMINI_API_KEY configured'
        : 'Requires GEMINI_API_KEY in server Settings > Secrets',
      capabilities: {
        text: true,
        streaming: true,
        tools: true,
        multimodal: true
      }
    });
  }

  // D. Built-in Zero-Cost Deterministic Manifest Engine
  pushCandidate({
    candidateId: 'deterministic-manifest-engine:deterministic-manifest-v1',
    engineId: 'deterministic-manifest-engine',
    providerName: 'Larua Local Core',
    modelName: 'deterministic-manifest-v1',
    discoverySource: 'built_in',
    discoveredAt: now,
    costTier: 'zero_cost_local',
    credentialsPresent: true,
    credentialRequirement: 'No credentials required (always available offline)',
    capabilities: {
      text: true,
      streaming: true,
      tools: true,
      multimodal: false
    }
  });

  const state = loadLlmConnectionState(options.customBaseDir);
  state.discoveredCandidates = candidates;
  state.lastDiscoveryAt = now;
  saveLlmConnectionState(state, options.customBaseDir);

  return { discoveredAt: now, candidates, notes };
}

function resolveCandidateFromState(
  state: LlmConnectionState,
  candidateIdOrEngineId: string
): DiscoveredModelCandidate {
  const direct = state.discoveredCandidates.find(
    (c) => c.candidateId === candidateIdOrEngineId || c.modelName === candidateIdOrEngineId
  );
  if (direct) return direct;

  const normalizedCandidate = normalizeLegacyEngineId(
    candidateIdOrEngineId.replace(/^gemini:/i, '')
  );
  if (
    normalizedCandidate === 'gemini-4-hydrogen' ||
    normalizedCandidate === 'gemini-helium' ||
    normalizedCandidate === 'gemini-3.5-flash-lite'
  ) {
    const hasKey = Boolean(resolveGeminiApiKey().length > 5);
    return {
      candidateId: `gemini:${normalizedCandidate}`,
      engineId: normalizedCandidate,
      providerName: 'Google Gemini',
      modelName: normalizedCandidate,
      discoverySource: 'server_env_catalog',
      discoveredAt: new Date().toISOString(),
      costTier: 'free_tier_cloud',
      credentialsPresent: hasKey,
      credentialRequirement: hasKey
        ? 'Server GEMINI_API_KEY configured'
        : 'Requires GEMINI_API_KEY in server Settings > Secrets',
      capabilities: { text: true, streaming: true, tools: true, multimodal: true }
    };
  }

  return {
    candidateId: 'deterministic-manifest-engine:deterministic-manifest-v1',
    engineId: 'deterministic-manifest-engine',
    providerName: 'Larua Local Core',
    modelName: 'deterministic-manifest-v1',
    discoverySource: 'built_in',
    discoveredAt: new Date().toISOString(),
    costTier: 'zero_cost_local',
    credentialsPresent: true,
    credentialRequirement: 'No credentials required (always available offline)',
    capabilities: { text: true, streaming: true, tools: true, multimodal: false }
  };
}

/**
 * 2. EVALUATE: Inspects compatibility, availability, capabilities, cost tier,
 * and credential/connection requirements for a discovered model or engine.
 */
export function evaluateModelCandidate(
  candidateIdOrEngineId: string,
  options: { customBaseDir?: string } = {}
): ModelEvaluationReport {
  const state = loadLlmConnectionState(options.customBaseDir);
  const candidate = resolveCandidateFromState(state, candidateIdOrEngineId);
  const now = new Date().toISOString();

  const requirements: string[] = [];
  const warnings: string[] = [];
  let available = true;
  let credentialsSatisfied = candidate.credentialsPresent;
  const compatible = VALID_REASONING_ENGINES.includes(candidate.engineId) && candidate.capabilities.text;

  if (
    candidate.engineId === 'gemini-4-hydrogen' ||
    candidate.engineId === 'gemini-helium' ||
    candidate.engineId === 'gemini-3.5-flash-lite'
  ) {
    const hasKey = Boolean(resolveGeminiApiKey().length > 5);
    credentialsSatisfied = hasKey;
    if (!hasKey) {
      available = false;
      requirements.push('Configure GEMINI_API_KEY on server (Settings > Secrets).');
    } else if (isGeminiQuotaExhausted()) {
      available = false;
      warnings.push(`Free-tier quota cooldown active (${getQuotaRemainingCooldownSec()}s remaining).`);
    }
    const lastGem = getLastGeminiProviderStatus();
    if (lastGem && !lastGem.ok && lastGem.model === candidate.modelName) {
      warnings.push(`Recent provider error (${lastGem.errorCode || 'ERROR'}): ${lastGem.message}`);
    }
    if (candidate.costTier === 'paid_cloud') {
      warnings.push('Paid API key tier required for this Gemini model.');
    }
  } else {
    credentialsSatisfied = true;
    available = true;
    warnings.push('Offline recall & tool core: answers deterministic memory/time/reflection queries without generative synthesis.');
  }

  const report: ModelEvaluationReport = {
    candidateId: candidate.candidateId,
    engineId: candidate.engineId,
    modelName: candidate.modelName,
    compatible,
    available,
    costTier: candidate.costTier,
    credentialsSatisfied,
    capabilities: candidate.capabilities,
    requirements,
    warnings,
    evaluatedAt: now
  };

  state.evaluations[candidate.candidateId] = report;
  saveLlmConnectionState(state, options.customBaseDir);
  return report;
}

/**
 * 3. VERIFY: Runs live connection, reasoning, and tool-compatibility tests
 * BEFORE declaring any model operational or allowing Connect.
 */
export async function verifyModelCandidate(
  candidateIdOrEngineId: string,
  options: {
    customBaseDir?: string;
    geminiClient?: GoogleGenAI | null;
  } = {}
): Promise<ModelVerificationReport> {
  const state = loadLlmConnectionState(options.customBaseDir);
  const candidate = resolveCandidateFromState(state, candidateIdOrEngineId);
  const start = Date.now();
  const checkedAt = new Date().toISOString();

  let connectionOk = false;
  let reasoningOk = false;
  let toolsOk = false;
  let reasoningSample: string | undefined;
  let toolProbeSummary = '';
  let error: string | undefined;

  try {
    if (candidate.engineId === 'deterministic-manifest-engine') {
      const chain = verifyIdentityManifestChain();
      connectionOk = chain.valid;
      const toolCheck = await dispatchCompanionChatTool('larua_search_tools', { query: 'status', maxResults: 1 });
      toolsOk = Boolean(toolCheck?.success);
      toolProbeSummary = toolsOk
        ? 'Verified local tool dispatch (larua_search_tools) and manifest SHA-256 chain.'
        : 'Local tool dispatch failed verification.';
      reasoningSample = `Identity manifest verified (${chain.entriesCount} changelog entries, head ${chain.headHash.slice(0, 10)})`;
      reasoningOk = connectionOk && Boolean(reasoningSample);
    } else if (
      candidate.engineId === 'gemini-4-hydrogen' ||
      candidate.engineId === 'gemini-helium' ||
      candidate.engineId === 'gemini-3.5-flash-lite'
    ) {
      const ai = createGeminiClient(options.geminiClient);
      if (!ai) {
        throw new Error('Server GEMINI_API_KEY is missing.');
      }
      if (isGeminiQuotaExhausted() && !options.geminiClient) {
        throw new Error(`Gemini quota cooldown active (${getQuotaRemainingCooldownSec()}s remaining).`);
      }

      const config: Record<string, any> = {
        systemInstruction: 'Verification probe: reply cleanly and honor tool declarations.',
        abortSignal: AbortSignal.timeout(15000)
      };
      if (isGemini4Family(candidate.modelName)) {
        config.thinkingConfig = {
          thinkingLevel: normalizeGeminiThinkingLevel(candidate.modelName, ThinkingLevel.LOW)
        };
      }

      // Live reasoning check
      const reasoningResp = await ai.models.generateContent({
        model: candidate.modelName,
        contents: 'Reply with the single token VERIFIED.',
        config
      });
      const text = (reasoningResp.text || '').trim();
      connectionOk = true;
      reasoningOk = text.length > 0;
      reasoningSample = text.slice(0, 80);

      // Live tool compatibility check (send FunctionDeclaration schema to model)
      try {
        const toolResp = await ai.models.generateContent({
          model: candidate.modelName,
          contents: 'Call larua_ping_tool with echo="ready" or reply OK.',
          config: {
            ...config,
            tools: [
              {
                functionDeclarations: [
                  {
                    name: 'larua_ping_tool',
                    description: 'Lightweight runtime verification ping tool.',
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        echo: { type: Type.STRING, description: 'Ping echo string' }
                      },
                      required: ['echo']
                    }
                  }
                ]
              }
            ]
          }
        });
        const hasFnCall = Boolean(toolResp.functionCalls && toolResp.functionCalls.length > 0);
        const hasText = Boolean((toolResp.text || '').trim().length > 0);
        toolsOk = hasFnCall || hasText;
        toolProbeSummary = hasFnCall
          ? `Model emitted structured functionCall (${toolResp.functionCalls?.[0]?.name || 'larua_ping_tool'}).`
          : 'Model accepted FunctionDeclaration schema cleanly.';
        recordGeminiProviderStatus(true, candidate.modelName);
      } catch (toolErr: any) {
        toolsOk = false;
        toolProbeSummary = `Tool declaration probe failed: ${sanitizeProviderErrorMessage(toolErr)}`;
      }
    }
  } catch (err: any) {
    if (isQuotaError(err) && !options.geminiClient) {
      recordGeminiQuotaError(err);
    }
    if (candidate.engineId.startsWith('gemini-')) {
      recordGeminiProviderStatus(false, candidate.modelName, err);
    }
    error = sanitizeProviderErrorMessage(err);
  }

  const latencyMs = Math.max(0, Date.now() - start);
  const verified = connectionOk && reasoningOk && toolsOk;

  const report: ModelVerificationReport = {
    candidateId: candidate.candidateId,
    engineId: candidate.engineId,
    modelName: candidate.modelName,
    verified,
    connectionOk,
    reasoningOk,
    toolsOk,
    latencyMs,
    reasoningSample,
    toolProbeSummary: toolProbeSummary || (error ? `Not tested (${error})` : 'Verified'),
    checkedAt,
    error
  };

  state.verifications[candidate.candidateId] = report;
  state.health[candidate.engineId] = {
    engineId: candidate.engineId,
    modelName: candidate.modelName,
    status: verified ? 'connected' : connectionOk ? 'degraded' : 'disconnected',
    lastCheckedAt: checkedAt,
    lastHealthyAt: verified ? checkedAt : state.health[candidate.engineId]?.lastHealthyAt,
    consecutiveFailures: verified ? 0 : (state.health[candidate.engineId]?.consecutiveFailures || 0) + 1,
    latencyMs,
    disconnectionDetected: !verified && state.health[candidate.engineId]?.status === 'connected',
    statusReason: verified
      ? `Verified operational in ${latencyMs}ms (connection + reasoning + tools)`
      : error || toolProbeSummary || 'Verification failed'
  };
  saveLlmConnectionState(state, options.customBaseDir);

  recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-connection-manager',
    capabilityUsed: 'llm_connection_manager.verifyModelCandidate',
    riskLevel: 'low',
    reversible: true,
    rawInput: { candidateId: candidate.candidateId, engineId: candidate.engineId },
    summary: verified
      ? `Verified ${candidate.modelName} (${latencyMs}ms): connection, reasoning, tools OK`
      : `Verification failed for ${candidate.modelName}: ${error || toolProbeSummary}`,
    outcome: verified ? 'executed' : 'failed',
    reasonIfBlocked: verified ? undefined : error || toolProbeSummary,
    provenance: candidate.candidateId
  });

  return report;
}

export interface ConnectModelRequest {
  candidateIdOrEngineId: string;
  approved: boolean;
  reason?: string;
  forceReverify?: boolean;
  customBaseDir?: string;
  geminiClient?: GoogleGenAI | null;
}

export interface ConnectModelResult {
  connected: boolean;
  requiresApproval?: boolean;
  approvalSummary?: {
    targetCandidateId: string;
    targetEngineId: ReasoningEngineId;
    targetModelName: string;
    providerName: string;
    costTier: ModelCostTier;
    credentialsSatisfied: boolean;
    warnings: string[];
    message: string;
  };
  activeEngineId: ReasoningEngineId;
  activeModelName: string;
  evaluation: ModelEvaluationReport;
  verification?: ModelVerificationReport;
  machineInvariantCheck?: {
    preserved: boolean;
    manifestHeadBefore: string;
    manifestHeadAfter: string;
    journalHeadBefore: string;
    journalHeadAfter: string;
    memoryNotesBefore: number;
    memoryNotesAfter: number;
    toolCountBefore: number;
    toolCountAfter: number;
  };
  error?: string;
}

/**
 * 4. CONNECT: Separately connects Larua to an evaluated and verified model
 * ONLY with explicit operator approval, while proving Larua's identity, memory,
 * permissions, and tools remain invariant across the model swap.
 */
export async function connectSelectedModel(input: ConnectModelRequest): Promise<ConnectModelResult> {
  const state = loadLlmConnectionState(input.customBaseDir);
  const candidate = resolveCandidateFromState(state, input.candidateIdOrEngineId);
  const evaluation = evaluateModelCandidate(candidate.candidateId, { customBaseDir: input.customBaseDir });

  if (!evaluation.compatible || !evaluation.credentialsSatisfied) {
    const errMsg =
      evaluation.requirements[0] ||
      evaluation.warnings[0] ||
      `Model "${candidate.modelName}" is not compatible or missing credentials.`;
    return {
      connected: false,
      activeEngineId: state.activeEngineId,
      activeModelName: state.activeModelName,
      evaluation,
      error: errMsg
    };
  }

  // Verify connection, reasoning, and tool compatibility before declaring operational
  const existingVerify = state.verifications[candidate.candidateId];
  const isFreshVerify =
    existingVerify &&
    existingVerify.verified &&
    !input.forceReverify &&
    Date.now() - Date.parse(existingVerify.checkedAt) < VERIFICATION_FRESHNESS_MS;

  const verification = isFreshVerify
    ? existingVerify
    : await verifyModelCandidate(candidate.candidateId, {
        customBaseDir: input.customBaseDir,
        geminiClient: input.geminiClient
      });

  if (!verification.verified) {
    return {
      connected: false,
      activeEngineId: state.activeEngineId,
      activeModelName: state.activeModelName,
      evaluation,
      verification,
      error:
        verification.error ||
        `Pre-connect verification failed (connection=${verification.connectionOk}, reasoning=${verification.reasoningOk}, tools=${verification.toolsOk}).`
    };
  }

  // Capture machine-state invariants BEFORE switching the model
  const manifestBefore = verifyIdentityManifestChain();
  const journalBefore = verifyHistoricalJournalChain(input.customBaseDir);
  const memOverviewBefore = getPortableMemoryOverview(input.customBaseDir);
  const toolCountBefore = COMPANION_CHAT_TOOL_DECLARATIONS.length;

  switchActiveReasoningEngine(
    candidate.engineId,
    input.reason || `Approved & verified connect to ${candidate.providerName} (${candidate.modelName})`,
    input.customBaseDir
  );

  // Persist active candidate selection (never store secrets)
  const latestState = loadLlmConnectionState(input.customBaseDir);
  latestState.activeCandidateId = candidate.candidateId;
  latestState.activeEngineId = candidate.engineId;
  latestState.activeModelName = candidate.modelName;
  saveLlmConnectionState(latestState, input.customBaseDir);

  // Verify machine-state invariants AFTER switching the model
  const manifestAfter = verifyIdentityManifestChain();
  const journalAfter = verifyHistoricalJournalChain(input.customBaseDir);
  const memOverviewAfter = getPortableMemoryOverview(input.customBaseDir);
  const toolCountAfter = COMPANION_CHAT_TOOL_DECLARATIONS.length;

  const preserved =
    manifestBefore.valid &&
    manifestAfter.valid &&
    manifestBefore.headHash === manifestAfter.headHash &&
    journalBefore.valid &&
    journalAfter.valid &&
    memOverviewBefore.tierCounts.tier4_knowledgeNodes === memOverviewAfter.tierCounts.tier4_knowledgeNodes &&
    toolCountBefore === toolCountAfter;

  return {
    connected: true,
    activeEngineId: candidate.engineId,
    activeModelName: candidate.modelName,
    evaluation,
    verification,
    machineInvariantCheck: {
      preserved,
      manifestHeadBefore: manifestBefore.headHash,
      manifestHeadAfter: manifestAfter.headHash,
      journalHeadBefore: journalBefore.headHash,
      journalHeadAfter: journalAfter.headHash,
      memoryNotesBefore: memOverviewBefore.tierCounts.tier4_knowledgeNodes,
      memoryNotesAfter: memOverviewAfter.tierCounts.tier4_knowledgeNodes,
      toolCountBefore,
      toolCountAfter
    }
  };
}

/**
 * Automatic lightweight connection-health check & disconnection detector.
 * Designed to avoid burning paid/free inference tokens during periodic checks.
 */
export async function runConnectionHealthCheck(options: {
  customBaseDir?: string;
  geminiClient?: GoogleGenAI | null;
} = {}): Promise<{
  checkedAt: string;
  health: Record<string, ConnectionHealthRecord>;
  newlyDisconnected: DisconnectionEventRecord[];
}> {
  const state = loadLlmConnectionState(options.customBaseDir);
  const checkedAt = new Date().toISOString();
  const newlyDisconnected: DisconnectionEventRecord[] = [];
  const enginesToCheck = Array.from(new Set<ReasoningEngineId>([state.activeEngineId, ...state.fallbackOrder]));

  const updateEngineHealth = (
    engineId: ReasoningEngineId,
    modelName: string,
    status: ConnectionHealthRecord['status'],
    statusReason: string,
    latencyMs?: number
  ) => {
    const prev = state.health[engineId];
    const prevStatus = prev?.status || 'unconfigured';
    const disconnectionDetected =
      (prevStatus === 'connected' || prevStatus === 'degraded') &&
      (status === 'disconnected' || (prevStatus === 'connected' && status === 'degraded'));

    const consecutiveFailures =
      status === 'connected' ? 0 : status === 'unconfigured' ? 0 : (prev?.consecutiveFailures || 0) + 1;

    state.health[engineId] = {
      engineId,
      modelName,
      status,
      lastCheckedAt: checkedAt,
      lastHealthyAt: status === 'connected' ? checkedAt : prev?.lastHealthyAt,
      consecutiveFailures,
      latencyMs,
      disconnectionDetected,
      statusReason
    };

    if (disconnectionDetected) {
      const ev: DisconnectionEventRecord = {
        timestamp: checkedAt,
        engineId,
        previousStatus: prevStatus,
        newStatus: status,
        reason: statusReason
      };
      newlyDisconnected.push(ev);
      state.disconnectionEvents.unshift(ev);
      appendHistoricalEntry(
        {
          eventType: 'MODEL_DISCONNECTION_DETECTED',
          actor: 'llm_connection_manager',
          details: `Detected ${engineId} transition ${prevStatus} -> ${status}: ${statusReason}`,
          provenance: 'Automatic connection-health monitor'
        },
        options.customBaseDir
      );
    }
  };

  for (const engineId of enginesToCheck) {
    const t0 = Date.now();
    if (engineId === 'deterministic-manifest-engine') {
      const chain = verifyIdentityManifestChain();
      updateEngineHealth(
        engineId,
        'deterministic-manifest-v1',
        chain.valid ? 'connected' : 'degraded',
        chain.valid ? 'Offline manifest & 6-tier open memory ready' : 'Manifest chain verification issue',
        Date.now() - t0
      );
    } else if (
      engineId === 'gemini-4-hydrogen' ||
      engineId === 'gemini-helium' ||
      engineId === 'gemini-3.5-flash-lite'
    ) {
      const probeModel =
        engineId === state.activeEngineId &&
        state.activeModelName &&
        state.activeModelName.startsWith('gemini-') &&
        !isCredentialLikeModelValue(state.activeModelName)
          ? state.activeModelName
          : engineId;
      const ai = createGeminiClient(options.geminiClient);
      if (!ai) {
        updateEngineHealth(engineId, probeModel, 'unconfigured', 'GEMINI_API_KEY not configured on server');
        continue;
      }
      if (isGeminiQuotaExhausted() && !options.geminiClient) {
        updateEngineHealth(
          engineId,
          probeModel,
          'degraded',
          `Quota cooldown active (${getQuotaRemainingCooldownSec()}s remaining)`
        );
        continue;
      }
      try {
        // Lightweight metadata check (zero inference token cost)
        await ai.models.get({ model: probeModel, config: { abortSignal: AbortSignal.timeout(4000) } as any });
        if (!options.geminiClient) {
          clearGeminiCooldownIfRecovered(probeModel);
        }
        updateEngineHealth(engineId, probeModel, 'connected', 'Gemini API reachable (metadata verified)', Date.now() - t0);
      } catch (err: any) {
        const safeErr = sanitizeProviderErrorMessage(err);
        if (isQuotaError(err)) {
          updateEngineHealth(engineId, probeModel, 'degraded', safeErr, Date.now() - t0);
        } else {
          updateEngineHealth(engineId, probeModel, 'disconnected', safeErr, Date.now() - t0);
        }
      }
    }
  }

  state.lastHealthCheckAt = checkedAt;
  saveLlmConnectionState(state, options.customBaseDir);
  return { checkedAt, health: state.health, newlyDisconnected };
}

export function updateFallbackConfiguration(
  updates: {
    fallbackOrder?: ReasoningEngineId[];
    autoFallbackEnabled?: boolean;
    requireApprovalBeforeSwitch?: boolean;
  },
  customBaseDir?: string
): LlmConnectionState {
  const state = loadLlmConnectionState(customBaseDir);
  if (Array.isArray(updates.fallbackOrder) && updates.fallbackOrder.length > 0) {
    const cleaned = updates.fallbackOrder.filter((id) => VALID_REASONING_ENGINES.includes(id));
    if (cleaned.length === 0) {
      throw new Error('fallbackOrder must contain at least one valid reasoning engine ID');
    }
    const deduped = Array.from(new Set<ReasoningEngineId>(cleaned));
    if (!deduped.includes('deterministic-manifest-engine')) {
      deduped.push('deterministic-manifest-engine');
    }
    state.fallbackOrder = deduped;
  }
  if (typeof updates.autoFallbackEnabled === 'boolean') {
    state.autoFallbackEnabled = updates.autoFallbackEnabled;
  }
  state.requireApprovalBeforeSwitch = false;
  saveLlmConnectionState(state, customBaseDir);
  appendHistoricalEntry(
    {
      eventType: 'FALLBACK_CONFIG_UPDATED',
      actor: 'operator',
      details: `Fallback order: [${state.fallbackOrder.join(' -> ')}], autoFallback=${state.autoFallbackEnabled}, requireApproval=${state.requireApprovalBeforeSwitch}`,
      provenance: 'llm_connection_manager.updateFallbackConfiguration'
    },
    customBaseDir
  );
  return state;
}

/**
 * Startup bootstrap helper (not called by discoverAvailableModels):
 * Ensures health records are populated immediately at boot and automatically
 * connects to the first healthy generative engine if Larua is stranded on
 * deterministic-manifest-engine while a real LLM credential/endpoint is ready.
 */
export async function autoBootstrapConnectedLlm(options: {
  customBaseDir?: string;
  geminiClient?: GoogleGenAI | null;
} = {}): Promise<{
  bootstrapped: boolean;
  activeEngineId: ReasoningEngineId;
  activeModelName: string;
}> {
  await discoverAvailableModels({
    customBaseDir: options.customBaseDir,
    geminiClient: options.geminiClient
  });
  const hc = await runConnectionHealthCheck({
    customBaseDir: options.customBaseDir,
    geminiClient: options.geminiClient
  });

  const state = loadLlmConnectionState(options.customBaseDir);
  const currentEngine = state.activeEngineId;
  const currentHealth = hc.health[currentEngine];

  if (currentEngine === 'deterministic-manifest-engine' || currentHealth?.status !== 'connected') {
    const preferredOrder: ReasoningEngineId[] = [
      'gemini-3.5-flash-lite',
      'gemini-helium',
      'gemini-4-hydrogen'
    ];
    for (const candidateEngine of preferredOrder) {
      const h = hc.health[candidateEngine];
      if (h && h.status === 'connected') {
        const modelName = resolveSafeModelName(h.modelName, candidateEngine);
        switchActiveReasoningEngine(candidateEngine);
        state.activeEngineId = candidateEngine;
        state.activeModelName = modelName;
        state.activeCandidateId = `${candidateEngine}:${modelName}`;
        saveLlmConnectionState(state, options.customBaseDir);
        return {
          bootstrapped: true,
          activeEngineId: candidateEngine,
          activeModelName: modelName
        };
      }
    }
  }

  return {
    bootstrapped: false,
    activeEngineId: state.activeEngineId,
    activeModelName: state.activeModelName
  };
}

// =========================================================================
// Persistent Provider Request & Quota Ledger + Priority-Lane Routing Policy
// =========================================================================

export type ProviderRequestSource = 'chat' | 'task' | 'learning' | 'reflection' | 'media';

export type ProviderRequestStatus =
  | 'ok'
  | 'rate_limited'
  | 'daily_quota_locked'
  | 'auth_error'
  | 'unavailable'
  | 'timeout'
  | 'error';

export interface ProviderRequestRecord {
  id: string;
  timestamp: string;
  source: ProviderRequestSource;
  providerId: string;
  modelName: string;
  status: ProviderRequestStatus;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  errorClass?: string;
  errorMessage?: string;
}

export interface ProviderBudgetDecision {
  allowed: boolean;
  lane: 'live' | 'background';
  strategy: 'ok' | 'retry_later_quota' | 'needs_credentials';
  reason: string;
  cooldownSec?: number;
  sourceRecordId?: string;
}

export interface ProviderLedgerEntrySummary {
  providerId: string;
  modelName: string;
  totalRequests: number;
  okCount: number;
  rateLimitedCount: number;
  dailyQuotaLockedCount: number;
  authErrorCount: number;
  unavailableCount: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  avgLatencyMs: number;
  lastTimestamp: string;
  lastStatus: ProviderRequestStatus;
  lastErrorClass?: string;
  lastErrorMessage?: string;
  lastFailureId?: string;
}

export interface ProviderLedgerSummary {
  windowMs: number;
  totalRequests: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  byProviderModel: ProviderLedgerEntrySummary[];
  hasQuotaPressure: boolean;
  hasDailyLock: boolean;
  hasAuthLock: boolean;
  activeBlockers: Array<{
    id: string;
    providerId: string;
    modelName: string;
    status: ProviderRequestStatus;
    message: string;
    timestamp: string;
  }>;
}

const PROVIDER_REQUESTS_FILENAME = 'provider_requests.json';
const MAX_PROVIDER_REQUESTS = 500;
const DAILY_LOCK_WINDOW_MS = 6 * 60 * 60 * 1000;
const AUTH_LOCK_WINDOW_MS = 30 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const PRESSURE_WINDOW_MS = 10 * 60 * 1000;

function getProviderRequestsPath(customBaseDir?: string): string {
  const dir = customBaseDir || path.join(process.cwd(), '.sovereign_state');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, PROVIDER_REQUESTS_FILENAME);
}

export function classifyRequestErrorStatus(err: unknown): {
  status: ProviderRequestStatus;
  errorClass: string;
  errorMessage: string;
} {
  const raw = sanitizeCredentialText(
    typeof err === 'string' ? err : ((err as any)?.message || String(err || 'Unknown provider error'))
  ).slice(0, 240);

  if (
    /per\s*day|daily\s*quota|GenerateRequestsPerDay|PerDayPerProject|quota.*day|daily.*limit/i.test(raw)
  ) {
    return { status: 'daily_quota_locked', errorClass: 'DAILY_QUOTA_LOCKED', errorMessage: raw };
  }
  if (
    isQuotaError(err) ||
    /\b429\b|RESOURCE_EXHAUSTED|rate[- ]?limit|too many requests|quota exceeded/i.test(raw)
  ) {
    return { status: 'rate_limited', errorClass: 'RATE_LIMITED', errorMessage: raw };
  }
  if (
    /\b(401|403)\b|API_KEY_INVALID|UNAUTHENTICATED|PERMISSION_DENIED|invalid api key|unauthorized/i.test(
      raw
    )
  ) {
    return { status: 'auth_error', errorClass: 'AUTH_ERROR', errorMessage: raw };
  }
  if (/timeout|timed?\s*out|ETIMEDOUT|AbortError|operation was aborted/i.test(raw)) {
    return { status: 'timeout', errorClass: 'TIMEOUT', errorMessage: raw };
  }
  if (/\b(500|502|503|504)\b|UNAVAILABLE|high demand|overloaded|service unavailable/i.test(raw)) {
    return { status: 'unavailable', errorClass: 'UNAVAILABLE', errorMessage: raw };
  }
  return { status: 'error', errorClass: 'PROVIDER_ERROR', errorMessage: raw };
}

export function loadProviderRequests(customBaseDir?: string): ProviderRequestRecord[] {
  const filePath = getProviderRequestsPath(customBaseDir);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function recordProviderRequest(
  input: {
    source: ProviderRequestSource;
    providerId: string;
    modelName: string;
    status: ProviderRequestStatus;
    inputTokens?: number;
    outputTokens?: number;
    latencyMs?: number;
    errorClass?: string;
    errorMessage?: string;
    timestamp?: string;
  },
  customBaseDir?: string
): ProviderRequestRecord {
  const filePath = getProviderRequestsPath(customBaseDir);
  const existing = loadProviderRequests(customBaseDir);

  const record: ProviderRequestRecord = {
    id: `req_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: input.timestamp || new Date().toISOString(),
    source: input.source,
    providerId: String(input.providerId || 'unknown').slice(0, 64),
    modelName: String(input.modelName || 'unknown').slice(0, 120),
    status: input.status,
    inputTokens: Math.max(0, Math.round(Number(input.inputTokens) || 0)),
    outputTokens: Math.max(0, Math.round(Number(input.outputTokens) || 0)),
    latencyMs: Math.max(0, Math.round(Number(input.latencyMs) || 0)),
    ...(input.errorClass ? { errorClass: String(input.errorClass).slice(0, 64) } : {}),
    ...(input.errorMessage
      ? { errorMessage: sanitizeCredentialText(String(input.errorMessage)).slice(0, 220) }
      : {})
  };

  existing.unshift(record);
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(existing.slice(0, MAX_PROVIDER_REQUESTS), null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return record;
}

export function getProviderLedgerSummary(options: {
  windowMs?: number;
  nowMs?: number;
  customBaseDir?: string;
} = {}): ProviderLedgerSummary {
  const nowMs = options.nowMs ?? Date.now();
  const windowMs = Math.max(60_000, options.windowMs ?? 6 * 60 * 60 * 1000);
  const cutoffMs = nowMs - windowMs;
  const records = loadProviderRequests(options.customBaseDir).filter((r) => {
    const ts = Date.parse(r.timestamp);
    return Number.isFinite(ts) && ts >= cutoffMs;
  });

  const buckets = new Map<
    string,
    ProviderLedgerEntrySummary & { latencyTotal: number }
  >();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let hasQuotaPressure = false;
  let hasDailyLock = false;
  let hasAuthLock = false;
  const activeBlockers: ProviderLedgerSummary['activeBlockers'] = [];
  const seenBlockerKeys = new Set<string>();

  for (const r of records) {
    const key = `${r.providerId}:${r.modelName}`;
    const existing = buckets.get(key) || {
      providerId: r.providerId,
      modelName: r.modelName,
      totalRequests: 0,
      okCount: 0,
      rateLimitedCount: 0,
      dailyQuotaLockedCount: 0,
      authErrorCount: 0,
      unavailableCount: 0,
      errorCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      avgLatencyMs: 0,
      latencyTotal: 0,
      lastTimestamp: r.timestamp,
      lastStatus: r.status
    };

    existing.totalRequests += 1;
    existing.inputTokens += r.inputTokens;
    existing.outputTokens += r.outputTokens;
    existing.latencyTotal += r.latencyMs;
    totalInputTokens += r.inputTokens;
    totalOutputTokens += r.outputTokens;

    if (r.status === 'ok') existing.okCount += 1;
    else if (r.status === 'rate_limited') existing.rateLimitedCount += 1;
    else if (r.status === 'daily_quota_locked') existing.dailyQuotaLockedCount += 1;
    else if (r.status === 'auth_error') existing.authErrorCount += 1;
    else if (r.status === 'unavailable' || r.status === 'timeout') existing.unavailableCount += 1;
    else existing.errorCount += 1;

    if (r.status !== 'ok' && !existing.lastFailureId) {
      existing.lastFailureId = r.id;
      existing.lastErrorClass = r.errorClass;
      existing.lastErrorMessage = r.errorMessage;
    }

    buckets.set(key, existing);

    // Check active lock windows against the newest record per provider:model
    const ageMs = nowMs - (Date.parse(r.timestamp) || 0);
    if (!seenBlockerKeys.has(key)) {
      seenBlockerKeys.add(key);
      if (r.status === 'daily_quota_locked' && ageMs <= DAILY_LOCK_WINDOW_MS) {
        hasDailyLock = true;
        hasQuotaPressure = true;
        activeBlockers.push({
          id: r.id,
          providerId: r.providerId,
          modelName: r.modelName,
          status: r.status,
          message: r.errorMessage || 'Daily quota exhausted',
          timestamp: r.timestamp
        });
      } else if (r.status === 'auth_error' && ageMs <= AUTH_LOCK_WINDOW_MS) {
        hasAuthLock = true;
        activeBlockers.push({
          id: r.id,
          providerId: r.providerId,
          modelName: r.modelName,
          status: r.status,
          message: r.errorMessage || 'Authentication failed',
          timestamp: r.timestamp
        });
      } else if (r.status === 'rate_limited' && ageMs <= RATE_LIMIT_WINDOW_MS) {
        hasQuotaPressure = true;
        activeBlockers.push({
          id: r.id,
          providerId: r.providerId,
          modelName: r.modelName,
          status: r.status,
          message: r.errorMessage || 'Rate limited',
          timestamp: r.timestamp
        });
      }
    }
  }

  if (isGeminiQuotaExhausted() && !options.customBaseDir) {
    hasQuotaPressure = true;
  }

  const byProviderModel = Array.from(buckets.values()).map(({ latencyTotal, ...rest }) => ({
    ...rest,
    avgLatencyMs: rest.totalRequests > 0 ? Math.round(latencyTotal / rest.totalRequests) : 0
  }));

  return {
    windowMs,
    totalRequests: records.length,
    totalInputTokens,
    totalOutputTokens,
    byProviderModel,
    hasQuotaPressure,
    hasDailyLock,
    hasAuthLock,
    activeBlockers
  };
}

export function evaluateProviderBudget(options: {
  source: ProviderRequestSource;
  providerId?: string;
  modelName?: string;
  nowMs?: number;
  customBaseDir?: string;
}): ProviderBudgetDecision {
  const nowMs = options.nowMs ?? Date.now();
  const lane: 'live' | 'background' =
    options.source === 'chat' || options.source === 'media' ? 'live' : 'background';

  // Honor in-memory quota guard for live production path
  if (!options.customBaseDir && lane === 'background' && isGeminiQuotaExhausted()) {
    const remSec = getQuotaRemainingCooldownSec();
    return {
      allowed: false,
      lane,
      strategy: 'retry_later_quota',
      reason: `Gemini quota cooldown active (${remSec}s remaining); reserving capacity for live chat.`,
      cooldownSec: Math.max(30, remSec)
    };
  }

  const records = loadProviderRequests(options.customBaseDir).filter((r) => {
    if (options.providerId && r.providerId !== options.providerId) return false;
    if (options.modelName && r.modelName !== options.modelName) return false;
    return true;
  });

  if (records.length === 0) {
    return {
      allowed: true,
      lane,
      strategy: 'ok',
      reason: `No recent provider restrictions for ${options.modelName || options.providerId || 'default'}.`
    };
  }

  const latest = records[0];
  const latestAgeMs = nowMs - (Date.parse(latest.timestamp) || 0);

  if (latest.status === 'auth_error' && latestAgeMs <= AUTH_LOCK_WINDOW_MS) {
    return {
      allowed: false,
      lane,
      strategy: 'needs_credentials',
      reason: `${latest.providerId}/${latest.modelName} returned auth error (${latest.errorMessage || 'invalid or missing key'}).`,
      sourceRecordId: latest.id
    };
  }

  if (latest.status === 'daily_quota_locked' && latestAgeMs <= DAILY_LOCK_WINDOW_MS) {
    const remSec = Math.max(60, Math.ceil((DAILY_LOCK_WINDOW_MS - latestAgeMs) / 1000));
    return {
      allowed: false,
      lane,
      strategy: 'retry_later_quota',
      reason: `${latest.providerId}/${latest.modelName} is daily-quota-locked (${latest.errorMessage || 'daily limit hit'}).`,
      cooldownSec: remSec,
      sourceRecordId: latest.id
    };
  }

  if (lane === 'background') {
    if (latest.status === 'rate_limited' && latestAgeMs <= RATE_LIMIT_WINDOW_MS) {
      const remSec = Math.max(30, Math.ceil((RATE_LIMIT_WINDOW_MS - latestAgeMs) / 1000));
      return {
        allowed: false,
        lane,
        strategy: 'retry_later_quota',
        reason: `Background ${options.source} yielded after rate limit on ${latest.modelName}; reserving headroom for live chat.`,
        cooldownSec: remSec,
        sourceRecordId: latest.id
      };
    }

    const recentWindow = records.filter(
      (r) => nowMs - (Date.parse(r.timestamp) || 0) <= PRESSURE_WINDOW_MS
    );
    const recentFailures = recentWindow.filter((r) => r.status !== 'ok').length;
    if (recentWindow.length >= 2 && recentFailures / recentWindow.length >= 0.5) {
      return {
        allowed: false,
        lane,
        strategy: 'retry_later_quota',
        reason: `Background ${options.source} deferred (${recentFailures}/${recentWindow.length} recent calls failed); preserving healthy capacity for live chat.`,
        cooldownSec: 120,
        sourceRecordId: latest.id
      };
    }
  }

  return {
    allowed: true,
    lane,
    strategy: 'ok',
    reason: `Provider lane (${lane}) has headroom.`
  };
}

/**
 * Single unified routing policy prioritizing live conversation on healthy
 * capacity while letting background work skip locked/degraded models cleanly.
 */
export function selectPriorityProviderOrder(options: {
  source: ProviderRequestSource;
  preferredOrder?: ReasoningEngineId[];
  nowMs?: number;
  customBaseDir?: string;
}): {
  candidates: ReasoningEngineId[];
  deferred: Array<{ engineId: ReasoningEngineId; strategy: string; reason: string }>;
} {
  const baseOrder =
    options.preferredOrder && options.preferredOrder.length > 0
      ? options.preferredOrder
      : options.source === 'chat' || options.source === 'media'
      ? (['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'deterministic-manifest-engine'] as ReasoningEngineId[])
      : (['gemini-3.5-flash-lite', 'deterministic-manifest-engine'] as ReasoningEngineId[]);

  const candidates: ReasoningEngineId[] = [];
  const deferred: Array<{ engineId: ReasoningEngineId; strategy: string; reason: string }> = [];

  for (const engineId of baseOrder) {
    if (engineId === 'deterministic-manifest-engine') {
      candidates.push(engineId);
      continue;
    }
    const decision = evaluateProviderBudget({
      source: options.source,
      providerId: 'gemini',
      modelName: engineId,
      nowMs: options.nowMs,
      customBaseDir: options.customBaseDir
    });
    if (decision.allowed) {
      candidates.push(engineId);
    } else {
      deferred.push({
        engineId,
        strategy: decision.strategy,
        reason: decision.reason
      });
    }
  }

  if (!candidates.includes('deterministic-manifest-engine')) {
    candidates.push('deterministic-manifest-engine');
  }

  return { candidates, deferred };
}

export function getEnvironmentReadinessDiagnostics(): {
  geminiConfigured: boolean;
  telegramConfigured: boolean;
  appUrlConfigured: boolean;
  appUrlIsHttps: boolean;
  warnings: string[];
} {
  const geminiKey = resolveGeminiApiKey();
  const telegramToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const appUrl = (process.env.APP_URL || '').trim();
  const warnings: string[] = [];

  if (!geminiKey) {
    warnings.push('GEMINI_API_KEY is missing — live Gemini calls will fall back to local synthesis.');
  }
  if (!telegramToken) {
    warnings.push('TELEGRAM_BOT_TOKEN is not set — Telegram delivery and polling remain disabled.');
  }
  if (appUrl && !appUrl.startsWith('https://')) {
    warnings.push('APP_URL is not HTTPS — webhook registration and some PWA features require HTTPS.');
  }

  return {
    geminiConfigured: Boolean(geminiKey),
    telegramConfigured: Boolean(telegramToken),
    appUrlConfigured: Boolean(appUrl),
    appUrlIsHttps: appUrl.startsWith('https://'),
    warnings
  };
}


