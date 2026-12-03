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
  sanitizeProviderErrorMessage
} from './gemini_quota_guard.js';
import { dispatchCompanionChatTool, COMPANION_CHAT_TOOL_DECLARATIONS } from './larua_control_bridge.js';
import { gatedFetch } from './nightwatch/integration.js';

const DEFAULT_FALLBACK_ORDER: ReasoningEngineId[] = [
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'local-openai-compatible',
  'deterministic-manifest-engine'
];

const DEFAULT_LOCAL_PROBE_URLS = [
  'http://127.0.0.1:11434/v1', // Ollama OpenAI-compatible
  'http://127.0.0.1:1234/v1',  // LM Studio
  'http://127.0.0.1:8000/v1'   // vLLM / LocalAI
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
      : activeEngineId === 'gemini-3.1-flash-lite'
      ? 'gemini-3.1-flash-lite'
      : activeEngineId === 'local-openai-compatible'
      ? resolveSafeModelName(process.env.LOCAL_LLM_MODEL, 'llama3.2')
      : 'deterministic-manifest-v1';

  return {
    activeCandidateId: `${activeEngineId}:${activeModelName}`,
    activeEngineId,
    activeModelName,
    fallbackOrder: [...DEFAULT_FALLBACK_ORDER],
    autoFallbackEnabled: true,
    requireApprovalBeforeSwitch: true,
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
    if (!rec) continue;
    cleanHealth[k] = {
      ...rec,
      modelName: resolveSafeModelName(rec.modelName, k === 'local-openai-compatible' ? 'llama3.2' : k),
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
      ? parsed.fallbackOrder.filter((id: any) => VALID_REASONING_ENGINES.includes(id))
      : [];
    const fallbackOrder: ReasoningEngineId[] =
      validFallback.length > 0 ? Array.from(new Set(validFallback)) : [...DEFAULT_FALLBACK_ORDER];
    if (!fallbackOrder.includes('deterministic-manifest-engine')) {
      fallbackOrder.push('deterministic-manifest-engine');
    }
    return scrubStateSecrets({
      ...base,
      ...parsed,
      activeEngineId: VALID_REASONING_ENGINES.includes(parsed.activeEngineId)
        ? parsed.activeEngineId
        : base.activeEngineId,
      fallbackOrder,
      autoFallbackEnabled:
        typeof parsed.autoFallbackEnabled === 'boolean' ? parsed.autoFallbackEnabled : true,
      requireApprovalBeforeSwitch:
        typeof parsed.requireApprovalBeforeSwitch === 'boolean' ? parsed.requireApprovalBeforeSwitch : true,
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

function getSafeEnvLocalBaseUrl(): string | undefined {
  const raw = (process.env.LOCAL_LLM_BASE_URL || '').trim();
  const parsed = parseValidHttpUrl(raw);
  if (!parsed) return undefined;
  if (parsed.username || parsed.password) {
    parsed.username = '[REDACTED]';
    parsed.password = '';
  }
  return parsed.toString().replace(/\/+$/, '');
}

function isLoopbackUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

function createGeminiClient(customClient?: GoogleGenAI | null): GoogleGenAI | null {
  if (customClient) return customClient;
  const key = (process.env.GEMINI_API_KEY || '').trim();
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

async function fetchJsonSafe(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 1200
): Promise<{ ok: boolean; status: number; data?: any; error?: string }> {
  try {
    const res = await gatedFetch(
      url,
      {
        method: 'GET',
        headers
      },
      {
        purpose: 'local_llm',
        timeoutMs
      }
    );
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      error: sanitizeCredentialText(err?.message || 'Connection refused or timed out')
    };
  }
}

/**
 * 1. DISCOVER: Actively searches available LLM providers and models without changing
 * the currently connected engine or any machine runtime state.
 */
export async function discoverAvailableModels(options: {
  customBaseDir?: string;
  geminiClient?: GoogleGenAI | null;
  probeLocalEndpoints?: string[];
  skipDefaultLoopbackScan?: boolean;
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

  // A. Google Gemini discovery (server-side GEMINI_API_KEY only)
  const hasGeminiKey = Boolean((process.env.GEMINI_API_KEY || '').trim().length > 5) || Boolean(options.geminiClient);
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
          rawName === 'gemini-3.1-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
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
  for (const modelName of ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const) {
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

  // B. OpenAI Cloud discovery (if server OPENAI_API_KEY exists)
  const openAiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (openAiKey.length > 5) {
    const res = await fetchJsonSafe(
      'https://api.openai.com/v1/models',
      { Authorization: `Bearer ${openAiKey}` },
      2500
    );
    if (res.ok && Array.isArray(res.data?.data)) {
      const chatModels = res.data.data
        .map((m: any) => String(m?.id || '').trim())
        .filter((id: string) => /^(gpt-4o|gpt-4\.1|o3|o4)/.test(id))
        .slice(0, 5);
      for (const modelName of chatModels) {
        pushCandidate({
          candidateId: `openai:${modelName}`,
          engineId: 'local-openai-compatible',
          providerName: 'OpenAI API',
          modelName,
          endpointDisplay: 'https://api.openai.com/v1',
          discoverySource: 'live_api_list',
          discoveredAt: now,
          costTier: 'paid_cloud',
          credentialsPresent: true,
          credentialRequirement: 'Server OPENAI_API_KEY configured',
          capabilities: {
            text: true,
            streaming: true,
            tools: true,
            multimodal: /gpt-4o|gpt-4\.1/.test(modelName)
          }
        });
      }
    } else {
      notes.push(`OpenAI API discovery failed: ${res.error || 'unknown error'}`);
      pushCandidate({
        candidateId: 'openai:gpt-4o-mini',
        engineId: 'local-openai-compatible',
        providerName: 'OpenAI API',
        modelName: 'gpt-4o-mini',
        endpointDisplay: 'https://api.openai.com/v1',
        discoverySource: 'server_env_catalog',
        discoveredAt: now,
        costTier: 'paid_cloud',
        credentialsPresent: true,
        credentialRequirement: 'Server OPENAI_API_KEY configured (endpoint check failed)',
        capabilities: { text: true, streaming: true, tools: true, multimodal: true }
      });
    }
  }

  // C. Local / OpenAI-Compatible endpoint scan (server LOCAL_LLM_BASE_URL + safe loopback probes)
  const probeUrls: string[] = [];
  const envLocal = getSafeEnvLocalBaseUrl();
  if (envLocal) probeUrls.push(envLocal);
  if (Array.isArray(options.probeLocalEndpoints)) {
    for (const u of options.probeLocalEndpoints) {
      const parsed = parseValidHttpUrl(u);
      if (parsed && isLoopbackUrl(parsed)) {
        probeUrls.push(parsed.toString().replace(/\/+$/, ''));
      }
    }
  } else if (!options.skipDefaultLoopbackScan) {
    probeUrls.push(...DEFAULT_LOCAL_PROBE_URLS);
  }

  const localKey = (process.env.LOCAL_LLM_API_KEY || '').trim();
  const localHeaders: Record<string, string> = {};
  if (localKey) localHeaders.Authorization = `Bearer ${localKey}`;

  for (const baseUrl of Array.from(new Set(probeUrls))) {
    const modelsRes = await fetchJsonSafe(`${baseUrl}/models`, localHeaders, 1000);
    if (modelsRes.ok && Array.isArray(modelsRes.data?.data)) {
      for (const item of modelsRes.data.data.slice(0, 8)) {
        const modelName = String(item?.id || '').trim();
        if (!modelName || isCredentialLikeModelValue(modelName)) continue;
        pushCandidate({
          candidateId: `local:${baseUrl}::${modelName}`,
          engineId: 'local-openai-compatible',
          providerName: 'Local OpenAI-Compatible',
          modelName,
          endpointDisplay: baseUrl,
          discoverySource: 'live_endpoint_scan',
          discoveredAt: now,
          costTier: 'zero_cost_local',
          credentialsPresent: true,
          credentialRequirement: localKey
            ? 'Local endpoint reachable + server LOCAL_LLM_API_KEY configured'
            : 'Local endpoint reachable (no API key required)',
          capabilities: {
            text: true,
            streaming: true,
            tools: true,
            multimodal: /llava|vision|qwen2\.5-vl|gemma3/i.test(modelName)
          }
        });
      }
    } else if (baseUrl === envLocal) {
      notes.push(`Configured LOCAL_LLM_BASE_URL (${baseUrl}) unreachable: ${modelsRes.error}`);
    }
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

  if (candidateIdOrEngineId === 'gemini-4-hydrogen' || candidateIdOrEngineId === 'gemini-3.1-flash-lite') {
    const hasKey = Boolean((process.env.GEMINI_API_KEY || '').trim().length > 5);
    return {
      candidateId: `gemini:${candidateIdOrEngineId}`,
      engineId: candidateIdOrEngineId,
      providerName: 'Google Gemini',
      modelName: candidateIdOrEngineId,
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

  if (candidateIdOrEngineId === 'local-openai-compatible') {
    const endpoint = getSafeEnvLocalBaseUrl();
    const hasOpenAiKey = Boolean((process.env.OPENAI_API_KEY || '').trim().length > 5);
    const modelName = resolveSafeModelName(
      process.env.LOCAL_LLM_MODEL,
      hasOpenAiKey && !endpoint ? 'gpt-4o-mini' : 'llama3.2'
    );
    return {
      candidateId: endpoint ? `local:${endpoint}::${modelName}` : `openai:${modelName}`,
      engineId: 'local-openai-compatible',
      providerName: endpoint ? 'Local OpenAI-Compatible' : 'OpenAI API',
      modelName,
      endpointDisplay: endpoint || (hasOpenAiKey ? 'https://api.openai.com/v1' : undefined),
      discoverySource: 'server_env_catalog',
      discoveredAt: new Date().toISOString(),
      costTier: endpoint ? 'zero_cost_local' : 'paid_cloud',
      credentialsPresent: Boolean(endpoint) || hasOpenAiKey,
      credentialRequirement: endpoint
        ? `Server LOCAL_LLM_BASE_URL configured (${endpoint})`
        : hasOpenAiKey
        ? 'Server OPENAI_API_KEY configured'
        : 'Requires running local OpenAI endpoint (LOCAL_LLM_BASE_URL) or server OPENAI_API_KEY',
      capabilities: { text: true, streaming: true, tools: true, multimodal: false }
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

  if (candidate.engineId === 'gemini-4-hydrogen' || candidate.engineId === 'gemini-3.1-flash-lite') {
    const hasKey = Boolean((process.env.GEMINI_API_KEY || '').trim().length > 5);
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
  } else if (candidate.engineId === 'local-openai-compatible') {
    const hasLocalUrl = Boolean(candidate.endpointDisplay && candidate.endpointDisplay !== 'https://api.openai.com/v1');
    const hasOpenAiKey = Boolean((process.env.OPENAI_API_KEY || '').trim().length > 5);
    credentialsSatisfied = hasLocalUrl || hasOpenAiKey;
    if (!credentialsSatisfied) {
      available = false;
      requirements.push('Start a local OpenAI-compatible daemon (e.g. Ollama/LM Studio) or configure OPENAI_API_KEY on server.');
    }
    if (candidate.costTier === 'paid_cloud') {
      warnings.push('Uses paid OpenAI API credits when invoked.');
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
    localEndpointOverride?: string;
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
    } else if (candidate.engineId === 'gemini-4-hydrogen' || candidate.engineId === 'gemini-3.1-flash-lite') {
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
      if (candidate.modelName.startsWith('gemini-4-')) {
        config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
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
    } else {
      // OpenAI-Compatible / Local endpoint verification
      const rawOverride = (options.localEndpointOverride || '').trim();
      let endpoint = candidate.endpointDisplay || getSafeEnvLocalBaseUrl() || '';
      if (rawOverride) {
        const parsedOverride = parseValidHttpUrl(rawOverride);
        if (!parsedOverride || !isLoopbackUrl(parsedOverride)) {
          throw new Error('localEndpointOverride must be a valid local loopback http(s):// URL.');
        }
        endpoint = parsedOverride.toString().replace(/\/+$/, '');
      }
      const openAiKey = (process.env.OPENAI_API_KEY || '').trim();
      const localKey = (process.env.LOCAL_LLM_API_KEY || '').trim();

      if (!endpoint && openAiKey.length > 5) {
        endpoint = 'https://api.openai.com/v1';
      }
      if (!endpoint) {
        throw new Error('No local OpenAI-compatible endpoint or OPENAI_API_KEY configured.');
      }

      const authToken = endpoint === 'https://api.openai.com/v1' ? openAiKey : localKey;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;

      // 1 & 2: Connection + Reasoning probe
      const chatRes = await gatedFetch(
        `${endpoint}/chat/completions`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: candidate.modelName,
            messages: [{ role: 'user', content: 'Reply with OK_VERIFIED.' }],
            max_tokens: 24,
            temperature: 0
          })
        },
        { purpose: 'local_llm', timeoutMs: 10000 }
      );
      if (!chatRes.ok) {
        throw new Error(`Endpoint returned HTTP ${chatRes.status} on reasoning probe`);
      }
      const chatJson: any = await chatRes.json();
      const content = String(chatJson?.choices?.[0]?.message?.content || '').trim();
      connectionOk = true;
      reasoningOk = content.length > 0;
      reasoningSample = content.slice(0, 80);

      // 3: OpenAI tool-schema compatibility probe
      try {
        const toolRes = await gatedFetch(
          `${endpoint}/chat/completions`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: candidate.modelName,
              messages: [{ role: 'user', content: 'Ping check.' }],
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'larua_ping_tool',
                    description: 'Runtime tool compatibility check',
                    parameters: {
                      type: 'object',
                      properties: { echo: { type: 'string' } }
                    }
                  }
                }
              ],
              max_tokens: 24,
              temperature: 0
            })
          },
          { purpose: 'local_llm', timeoutMs: 10000 }
        );
        toolsOk = toolRes.ok;
        toolProbeSummary = toolRes.ok
          ? 'OpenAI-compatible endpoint accepted tools array schema.'
          : `Endpoint rejected tools parameter (HTTP ${toolRes.status}).`;
      } catch (toolErr: any) {
        toolsOk = false;
        toolProbeSummary = `Tools probe error: ${sanitizeCredentialText(toolErr?.message || 'failed')}`;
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
  localEndpointOverride?: string;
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

  // Enforce explicit operator approval before switching providers/models
  if (state.requireApprovalBeforeSwitch && !input.approved) {
    return {
      connected: false,
      requiresApproval: true,
      activeEngineId: state.activeEngineId,
      activeModelName: state.activeModelName,
      evaluation,
      approvalSummary: {
        targetCandidateId: candidate.candidateId,
        targetEngineId: candidate.engineId,
        targetModelName: candidate.modelName,
        providerName: candidate.providerName,
        costTier: candidate.costTier,
        credentialsSatisfied: evaluation.credentialsSatisfied,
        warnings: evaluation.warnings,
        message: `Explicit approval required before switching from [${state.activeEngineId}] to [${candidate.providerName}: ${candidate.modelName}] (tier: ${candidate.costTier}).`
      }
    };
  }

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
        geminiClient: input.geminiClient,
        localEndpointOverride: input.localEndpointOverride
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
  latestState.activeLocalEndpoint =
    candidate.engineId === 'local-openai-compatible' ? candidate.endpointDisplay : undefined;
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
    } else if (engineId === 'gemini-4-hydrogen' || engineId === 'gemini-3.1-flash-lite') {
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
    } else if (engineId === 'local-openai-compatible') {
      const endpoint = state.activeLocalEndpoint || getSafeEnvLocalBaseUrl();
      const openAiKey = (process.env.OPENAI_API_KEY || '').trim();
      const localKey = (process.env.LOCAL_LLM_API_KEY || '').trim();
      const modelName =
        state.activeEngineId === 'local-openai-compatible'
          ? resolveSafeModelName(state.activeModelName, openAiKey && !endpoint ? 'gpt-4o-mini' : 'llama3.2')
          : resolveSafeModelName(
              process.env.LOCAL_LLM_MODEL,
              openAiKey && !endpoint ? 'gpt-4o-mini' : 'llama3.2'
            );

      if (!endpoint && openAiKey.length <= 5) {
        updateEngineHealth(
          engineId,
          modelName,
          'unconfigured',
          'No LOCAL_LLM_BASE_URL or OPENAI_API_KEY configured'
        );
        continue;
      }

      const targetBase = endpoint || 'https://api.openai.com/v1';
      const headers: Record<string, string> = {};
      if (targetBase === 'https://api.openai.com/v1' && openAiKey) {
        headers.Authorization = `Bearer ${openAiKey}`;
      } else if (localKey) {
        headers.Authorization = `Bearer ${localKey}`;
      }

      const probe = await fetchJsonSafe(`${targetBase}/models`, headers, 1500);
      if (probe.ok) {
        updateEngineHealth(
          engineId,
          modelName,
          'connected',
          `Endpoint reachable (${targetBase})`,
          Date.now() - t0
        );
      } else if (probe.status === 401 || (targetBase === 'https://api.openai.com/v1' && probe.status === 401)) {
        updateEngineHealth(
          engineId,
          modelName,
          'unconfigured',
          `OpenAI API key invalid or unauthenticated (HTTP 401)`,
          Date.now() - t0
        );
      } else {
        updateEngineHealth(
          engineId,
          modelName,
          'disconnected',
          `Endpoint unreachable (${targetBase}): ${probe.error || 'failed'}`,
          Date.now() - t0
        );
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
  if (typeof updates.requireApprovalBeforeSwitch === 'boolean') {
    state.requireApprovalBeforeSwitch = updates.requireApprovalBeforeSwitch;
  }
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
    geminiClient: options.geminiClient,
    skipDefaultLoopbackScan: false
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
      'gemini-4-hydrogen',
      'gemini-3.1-flash-lite',
      'local-openai-compatible'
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

