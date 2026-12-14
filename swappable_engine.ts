import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type {
  ReasoningEngineDescriptor,
  ReasoningEngineId,
  SixTierRetrievalResult
} from './src/types.js';
import {
  appendExperientialEntry,
  appendHistoricalEntry,
  getWorkingWindow,
  retrieveSixTierMemorySlice,
  updateWorkingWindow
} from './open_memory_store.js';
import { recordActionReceipt } from './action_receipts.js';
import { sanitizeMemoryContent } from './larua_memory_engine.js';
import {
  classifyProviderError,
  getLastGeminiProviderStatus,
  getModelCooldownRemainingSec,
  getQuotaRemainingCooldownSec,
  isGeminiQuotaExhausted,
  isModelInCooldown,
  isQuotaError,
  recordGeminiProviderStatus,
  recordGeminiQuotaError,
  resolveGeminiApiKey,
  type ClassifiedProviderError,
  type ProviderFailureCategory
} from './gemini_quota_guard.js';

export const VALID_REASONING_ENGINES: ReasoningEngineId[] = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'local-openai-compatible',
  'deterministic-manifest-engine'
];

export function normalizeLegacyEngineId(raw: unknown): ReasoningEngineId | undefined {
  if (raw === 'gemini-3.1-flash-lite') return 'gemini-3.5-flash-lite';
  if (typeof raw === 'string' && VALID_REASONING_ENGINES.includes(raw as ReasoningEngineId)) {
    return raw as ReasoningEngineId;
  }
  return undefined;
}

function normalizeLegacyModelName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed === 'gemini-3.1-flash-lite' ? 'gemini-3.5-flash-lite' : trimmed;
}

function readStoredConnectionPrefs(customBaseDir?: string): {
  fallbackOrder: ReasoningEngineId[];
  autoFallbackEnabled: boolean;
  activeEngineId?: ReasoningEngineId;
  activeModelName?: string;
  activeLocalEndpoint?: string;
} {
  const defaultOrder: ReasoningEngineId[] = [...VALID_REASONING_ENGINES];
  try {
    const filePath = path.join(customBaseDir || path.join(process.cwd(), '.sovereign_state'), 'llm_connections.json');
    if (!fs.existsSync(filePath)) {
      return { fallbackOrder: defaultOrder, autoFallbackEnabled: true };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const validOrder = Array.isArray(parsed.fallbackOrder)
      ? parsed.fallbackOrder
          .map((id: any) => normalizeLegacyEngineId(id))
          .filter((id: any): id is ReasoningEngineId => Boolean(id))
      : [];
    const fallbackOrder: ReasoningEngineId[] =
      validOrder.length > 0 ? Array.from(new Set(validOrder)) : defaultOrder;
    return {
      fallbackOrder,
      autoFallbackEnabled: typeof parsed.autoFallbackEnabled === 'boolean' ? parsed.autoFallbackEnabled : true,
      activeEngineId: normalizeLegacyEngineId(parsed.activeEngineId),
      activeModelName: normalizeLegacyModelName(parsed.activeModelName),
      activeLocalEndpoint: typeof parsed.activeLocalEndpoint === 'string' ? parsed.activeLocalEndpoint : undefined
    };
  } catch {
    return { fallbackOrder: defaultOrder, autoFallbackEnabled: true };
  }
}

export function parseValidHttpUrl(rawUrl: string): URL | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed;
  } catch {
    return null;
  }
}

function sanitizeEndpointForDisplay(rawUrl: string): string {
  const parsed = parseValidHttpUrl(rawUrl);
  if (!parsed) return '';
  if (parsed.username || parsed.password) {
    parsed.username = '[REDACTED]';
    parsed.password = '';
  }
  return parsed.toString().replace(/\/$/, '');
}

function getLocalEndpointApiKey(): string {
  return (process.env.LOCAL_LLM_API_KEY || '').trim();
}

export function hasValidOpenAiCompatibleProvider(): boolean {
  return Boolean(parseValidHttpUrl(process.env.LOCAL_LLM_BASE_URL || ''));
}

export function isCredentialLikeModelValue(val: string): boolean {
  const trimmed = (val || '').trim();
  if (!trimmed) return false;
  return (
    /^AQ\.[A-Za-z0-9._-]{12,}$/.test(trimmed) ||
    /^sk-[A-Za-z0-9._-]{12,}$/.test(trimmed) ||
    /^AIza[A-Za-z0-9._-]{16,}$/.test(trimmed) ||
    /^(gsk_|xai-|hf_|larua_)[A-Za-z0-9._-]{10,}$/.test(trimmed) ||
    trimmed.length >= 48
  );
}

export function resolveSafeModelName(rawModel: string | undefined, fallback: string): string {
  const trimmed = (rawModel || '').trim();
  if (!trimmed || isCredentialLikeModelValue(trimmed)) return fallback;
  return trimmed;
}

export function listReasoningEngines(options: { customLocalUrl?: string } = {}): ReasoningEngineDescriptor[] {
  const hasGeminiKey = Boolean(resolveGeminiApiKey().length > 5);
  const geminiQuotaExhausted = isGeminiQuotaExhausted();
  const cooldownSec = getQuotaRemainingCooldownSec();
  const lastGeminiStatus = getLastGeminiProviderStatus();
  const rawLocalUrl = (options.customLocalUrl || process.env.LOCAL_LLM_BASE_URL || '').trim();
  const safeLocalUrl = sanitizeEndpointForDisplay(rawLocalUrl);
  const hasValidLocalUrl = Boolean(safeLocalUrl);
  const hasInvalidLocalConfig = Boolean(rawLocalUrl && !hasValidLocalUrl);
  const hasLocalKey = Boolean(getLocalEndpointApiKey());
  const rawLocalModel = (process.env.LOCAL_LLM_MODEL || '').trim();
  const hasMaskedModelEnv = isCredentialLikeModelValue(rawLocalModel);
  const localModel = resolveSafeModelName(rawLocalModel, 'llama3.2');

  const isStaleCooldownStatus =
    !geminiQuotaExhausted && lastGeminiStatus && !lastGeminiStatus.ok && lastGeminiStatus.category === 'quota_exhausted';

  const geminiAvailabilityReason = !hasGeminiKey
    ? 'Requires server GEMINI_API_KEY in Settings > Secrets'
    : geminiQuotaExhausted
    ? `Rate-limited (${cooldownSec}s cooldown) — free-tier RPM/quota limit reached`
    : isStaleCooldownStatus
    ? 'GEMINI_API_KEY configured (previous rate-limit cooldown elapsed — ready)'
    : lastGeminiStatus && !lastGeminiStatus.ok
    ? `Configured, last call failed (${lastGeminiStatus.errorCode || 'ERROR'}): ${lastGeminiStatus.message || 'Check provider status'}`
    : lastGeminiStatus?.ok
    ? `Connected & verified (${lastGeminiStatus.model})`
    : 'GEMINI_API_KEY configured on server (free-tier default)';

  return [
    {
      id: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen (Cloud Primary)',
      providerType: 'cloud_gemini',
      modelName: 'gemini-4-hydrogen',
      available: hasGeminiKey && !geminiQuotaExhausted,
      availabilityReason: geminiAvailabilityReason
    },
    {
      id: 'gemini-3.5-flash-lite',
      label: 'Gemini 3.5 Flash Lite (Cloud Fast)',
      providerType: 'cloud_gemini',
      modelName: 'gemini-3.5-flash-lite',
      available: hasGeminiKey && !geminiQuotaExhausted,
      availabilityReason: geminiAvailabilityReason
    },
    {
      id: 'local-openai-compatible',
      label: `Local / OpenAI-Compatible (${localModel})`,
      providerType: 'openai_compatible_local',
      modelName: localModel,
      available: hasValidLocalUrl,
      endpointHint:
        safeLocalUrl ||
        (hasInvalidLocalConfig
          ? 'LOCAL_LLM_BASE_URL is configured with an invalid non-URL value (masked); enter a valid http(s):// URL'
          : hasMaskedModelEnv
          ? 'LOCAL_LLM_MODEL contained a credential-like value (masked); using safe default model'
          : 'Set LOCAL_LLM_BASE_URL in server env (e.g. http://127.0.0.1:11434/v1)'),
      availabilityReason: hasValidLocalUrl
        ? `Server LOCAL_LLM_BASE_URL configured (${safeLocalUrl})${hasLocalKey ? ' · LOCAL_LLM_API_KEY authenticated (server-only)' : ''}`
        : hasInvalidLocalConfig
        ? 'Server LOCAL_LLM_BASE_URL is invalid (masked; must be http(s):// URL)'
        : 'Set LOCAL_LLM_BASE_URL (+ optional LOCAL_LLM_API_KEY) on server'
    },
    {
      id: 'deterministic-manifest-engine',
      label: 'Manifest Recall Engine (Zero-API Local)',
      providerType: 'local_deterministic',
      modelName: 'deterministic-manifest-v1',
      available: true,
      availabilityReason: 'Always available offline using identity_manifest.json + 6-tier open memory store'
    }
  ];
}

export function getActiveReasoningEngineId(customBaseDir?: string): ReasoningEngineId {
  const windowState = getWorkingWindow(customBaseDir);
  const candidate = normalizeLegacyEngineId(windowState.activeEngineId);
  return candidate || 'gemini-4-hydrogen';
}

export function switchActiveReasoningEngine(
  engineId: ReasoningEngineId,
  reason = 'Operator switched active reasoning engine',
  customBaseDir?: string
): { activeEngineId: ReasoningEngineId; switchedAt: string } {
  if (!VALID_REASONING_ENGINES.includes(engineId)) {
    throw new Error(`Unsupported reasoning engine "${engineId}"`);
  }
  const previous = getActiveReasoningEngineId(customBaseDir);
  const updated = updateWorkingWindow(
    {
      activeEngineId: engineId,
      pushNote: `Swapped reasoning CPU: ${previous} -> ${engineId}`
    },
    customBaseDir
  );

  appendHistoricalEntry(
    {
      eventType: 'ENGINE_SWITCH',
      actor: 'swappable_engine.ts',
      details: `Swapped active reasoning engine from "${previous}" to "${engineId}". Reason: ${reason}`,
      provenance: 'Externalized 6-tier memory remained mounted unchanged'
    },
    customBaseDir
  );

  appendExperientialEntry(
    {
      episodeType: 'engine_swap',
      summary: `Executed stateless CPU swap (${previous} -> ${engineId}) while preserving Identity Manifest and 6-tier memory.`,
      outcome: 'success',
      provenance: 'swappable_engine.switchActiveReasoningEngine',
      tags: ['engine-swap', previous, engineId]
    },
    customBaseDir
  );

  recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-engine-orchestrator',
    capabilityUsed: 'swappable_engine.switchActiveReasoningEngine',
    riskLevel: 'low',
    reversible: true,
    rawInput: { previous, next: engineId, reason },
    summary: `Swapped reasoning engine from ${previous} to ${engineId}`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/portable_memory/working_window.json',
    provenance: reason
  });

  return { activeEngineId: engineId, switchedAt: updated.updatedAt };
}

function runDeterministicManifestSynthesis(
  prompt: string,
  retrieval: SixTierRetrievalResult,
  manifestContext: string,
  attachments?: OpenAiAttachmentInput[]
): string {
  const sections: string[] = [];
  sections.push(
    `Response from Larua (Engine: deterministic-manifest-engine, grounded strictly in externalized Identity Manifest & 6-tier open memory — not live generative inference):`
  );
  if (Array.isArray(attachments) && attachments.some((att) => /^image\//i.test(String(att?.mimeType || '')))) {
    sections.push(
      `Visual Limitation: ${attachments.filter((att) => /^image\//i.test(String(att?.mimeType || ''))).length} image attachment(s) received, but Larua Local Core (deterministic-manifest-engine) cannot inspect pixel contents because multimodal cloud/local vision engines were unavailable for this turn.`
    );
  }

  const lower = prompt.toLowerCase();
  if (/who are you|identity|what are you|name/i.test(lower)) {
    sections.push(
      `Identity: I am Larua, a persistent, permission-controlled AI assistant & cognitive research partner. My identity is stored outside model weights in identity_manifest.json.`
    );
  }
  if (/philosophy|section 2|principles|changelog|external/i.test(lower)) {
    sections.push(
      `Philosophy & Continuity: Models are stateless inference CPUs; continuity of identity, values, provenance, and 6-tier memory lives in open plain-text files (JSON, JSONL, Markdown) with an append-only SHA-256 changelog.`
    );
  }

  if (retrieval.experientialHits.length > 0) {
    sections.push(
      'Experiential Log Recall (JSONL):\n' +
        retrieval.experientialHits
          .map((e) => `- ${e.summary} [Provenance: ${e.provenance} | Hash: ${e.entryHash.slice(0, 12)}]`)
          .join('\n')
    );
  }

  if (retrieval.historicalHits.length > 0) {
    sections.push(
      'Historical Provenance Ledger (JSONL):\n' +
        retrieval.historicalHits
          .map((h) => `- #${h.seq} [${h.eventType}] ${h.details} [Provenance: ${h.provenance}]`)
          .join('\n')
    );
  }

  if (retrieval.semanticKnowledgeHits.length > 0) {
    sections.push(
      'Semantic Knowledge (Markdown & Graph):\n' +
        retrieval.semanticKnowledgeHits
          .map((k) => `- ${k.key} (${k.title}): ${k.summary} [Provenance: ${k.provenance} | File: ${k.markdownFile}]`)
          .join('\n')
    );
  }

  if (retrieval.beliefRevisions.length > 0) {
    sections.push(
      'Belief Revisions & Preserved Historical Evidence:\n' +
        retrieval.beliefRevisions
          .map(
            (r) =>
              `- [${r.protocol}] ${r.key}: "${r.previousSummary}" -> "${r.newSummary}" [Reason: ${r.reason} | Snapshot: ${r.previousSnapshotFile}]`
          )
          .join('\n')
    );
  }

  if (retrieval.accountabilityEntries.length > 0) {
    sections.push(
      'Remembering & Forgetting Accountability:\n' +
        retrieval.accountabilityEntries
          .map(
            (a) =>
              `- [${a.action.toUpperCase()}] ${a.targetKey}: ${a.summaryPreview} [Reason: ${a.reason} | Digest: ${a.summaryDigest.slice(0, 12)}]`
          )
          .join('\n')
    );
  }

  if (retrieval.proceduralHits.length > 0 || retrieval.mandates.length > 0) {
    sections.push(
      'Procedural & Mandate Anchors:\n' +
        retrieval.proceduralHits.map((p) => `- Runbook: ${p.name} — ${p.goal}`).join('\n') +
        (retrieval.mandates.length > 0 ? '\n' + retrieval.mandates.map((m) => `- Mandate: ${m}`).join('\n') : '')
    );
  }

  if (sections.length === 1 && manifestContext) {
    sections.push(manifestContext.slice(0, 600));
  }

  return sections.join('\n\n');
}

export interface SwappableTurnInput {
  prompt: string;
  engineId?: ReasoningEngineId;
  customBaseDir?: string;
  manifestPaths?: { jsonPath?: string; mdPath?: string };
  geminiClient?: GoogleGenAI | null;
  localEndpointOverride?: string;
  localModelOverride?: string;
  localApiKeyOverride?: string;
  history?: Array<{ role: string; content: string }>;
  attachments?: OpenAiAttachmentInput[];
  systemInstructionOverride?: string;
  allowFallback?: boolean;
}

export interface SwappableTurnOutput {
  engineId: ReasoningEngineId;
  modelUsed: string;
  responseText: string;
  retrieval: SixTierRetrievalResult;
  latencyMs: number;
  usedFallback: boolean;
  fallbackChain?: string[];
  failureCategory?: ProviderFailureCategory;
  diagnosticFailures?: ClassifiedProviderError[];
}

export function resolveGeminiCandidateModels(options: {
  activeEngineProfile: ReasoningEngineId;
  activeModelName?: string;
  fallbackOrder?: ReasoningEngineId[];
  autoFallbackEnabled?: boolean;
  nasTopModel?: string;
  requestedEngineId?: string;
  discoveredModels?: string[];
}): string[] {
  const defaultModels = [
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.6-flash'
  ];
  const isValidGeminiModel = (m?: string): m is string =>
    Boolean(
      m &&
        m.startsWith('gemini-') &&
        !isCredentialLikeModelValue(m) &&
        !/gemini-1\.5|gemini-2\.0|gemini-2\.5-flash|gemini-3\.1-flash-lite/i.test(m)
    );

  const normalizedRequested = normalizeLegacyEngineId(options.requestedEngineId);
  const normalizedActiveModel = normalizeLegacyModelName(options.activeModelName);
  const primaryList: string[] = [];
  if (
    normalizedRequested === 'gemini-3.5-flash-lite' ||
    normalizedRequested === 'gemini-4-hydrogen'
  ) {
    primaryList.push(normalizedRequested);
  } else if (
    (options.activeEngineProfile === 'gemini-4-hydrogen' ||
      options.activeEngineProfile === 'gemini-3.5-flash-lite') &&
    isValidGeminiModel(normalizedActiveModel)
  ) {
    primaryList.push(normalizedActiveModel);
  } else if (
    options.activeEngineProfile === 'gemini-4-hydrogen' ||
    options.activeEngineProfile === 'gemini-3.5-flash-lite'
  ) {
    primaryList.push(options.activeEngineProfile);
  }

  if (options.autoFallbackEnabled === false) {
    return primaryList.length > 0 ? Array.from(new Set(primaryList)) : ['gemini-4-hydrogen'];
  }

  const configuredGeminiFallbacks = (options.fallbackOrder || [])
    .map((id) => normalizeLegacyEngineId(id))
    .filter(
      (id): id is 'gemini-4-hydrogen' | 'gemini-3.5-flash-lite' =>
        id === 'gemini-4-hydrogen' || id === 'gemini-3.5-flash-lite'
    );
  const validDiscovered = Array.isArray(options.discoveredModels)
    ? options.discoveredModels.map((m) => normalizeLegacyModelName(m)).filter((m): m is string => isValidGeminiModel(m))
    : [];
  const validNas = isValidGeminiModel(options.nasTopModel) ? [options.nasTopModel] : [];

  return Array.from(
    new Set([...primaryList, ...configuredGeminiFallbacks, ...defaultModels, ...validDiscovered, ...validNas])
  );
}

function cloneGeminiContents(contents: any[]): any[] {
  return contents.map((item) => ({
    ...item,
    parts: Array.isArray(item?.parts) ? item.parts.map((p: any) => ({ ...p })) : []
  }));
}

export interface GeminiStreamingTurnOptions {
  ai: GoogleGenAI;
  candidateModels: string[];
  baseContents: any[];
  systemInstruction: string;
  temperature: number;
  thinkingLevel: ThinkingLevel;
  isSearchInquiry: boolean;
  tools: any[];
  executeTool: (fc: {
    id?: string;
    name: string;
    args?: Record<string, unknown>;
  }) => Promise<{ success: boolean; data?: any; error?: string }>;
  isClientDisconnected?: () => boolean;
  onText?: (text: string, meta: { engine: string; mode: string }) => boolean | void;
  onCitations?: (citations: Array<{ title: string; url: string; snippet?: string }>) => void;
  onFailover?: (ev: { from: string; to: string; reason: string }) => void;
  onModelSuccess?: (meta: { model: string; latencyMs: number; mode: string }) => void;
  hasOpenAiCompatibleConfigured?: boolean;
  promptStrategyName?: string;
  specialistName?: string;
  recordQuotaCooldownOnExhaustion?: boolean;
}

export interface GeminiStreamingTurnResult {
  streamedSuccessfully: boolean;
  successfulEngine: string;
  accumulatedResponseText: string;
  accumulatedCitations: Array<{ title: string; url: string; snippet?: string }>;
  failures: ClassifiedProviderError[];
  turnBlocked: string[];
}

export async function executeGeminiStreamingTurn(
  options: GeminiStreamingTurnOptions
): Promise<GeminiStreamingTurnResult> {
  const {
    ai,
    candidateModels,
    baseContents,
    systemInstruction,
    temperature,
    thinkingLevel,
    isSearchInquiry,
    tools,
    executeTool,
    isClientDisconnected,
    onText,
    onCitations,
    onFailover,
    onModelSuccess,
    hasOpenAiCompatibleConfigured = false,
    promptStrategyName = 'Adaptive Synthesis',
    specialistName = 'Larua Core',
    recordQuotaCooldownOnExhaustion = true
  } = options;

  let streamedSuccessfully = false;
  let successfulEngine = '';
  let accumulatedResponseText = '';
  const accumulatedCitations: Array<{ title: string; url: string; snippet?: string }> = [];
  const failures: ClassifiedProviderError[] = [];
  const turnBlocked: string[] = [];
  const quotaFailedModels = new Set<string>();
  let lastQuotaErr: unknown = null;

  const uniqueModels = Array.from(new Set(candidateModels));
  const cooledOut: string[] = [];
  const activeCandidates: string[] = [];
  for (const m of uniqueModels) {
    if (isModelInCooldown(m)) {
      cooledOut.push(m);
      failures.push({
        category: 'temporary_outage',
        provider: 'Google Gemini',
        model: m,
        summary: `Skipped ${m} during active per-model cooldown (${getModelCooldownRemainingSec(m)}s remaining).`,
        retryable: true,
        retryAfterSec: getModelCooldownRemainingSec(m)
      });
    } else {
      activeCandidates.push(m);
    }
  }
  const modelsToRun = activeCandidates.length > 0 ? activeCandidates : cooledOut;

  for (let i = 0; i < modelsToRun.length; i++) {
    if (isClientDisconnected?.() || streamedSuccessfully) break;

    const model = modelsToRun[i];
    const stepStart = Date.now();
    const useModelConfig: Record<string, any> = model.startsWith('gemini-4-')
      ? { thinkingConfig: { thinkingLevel } }
      : { temperature };
    const nextFallbackTarget =
      modelsToRun[i + 1] ||
      (hasOpenAiCompatibleConfigured ? 'local-openai-compatible' : 'Larua Local Core');

    // Step A: Attempt with Google Search Grounding if appropriate
    let skipDirectAttempt = false;
    let abortAllGeminiModels = false;
    if (isSearchInquiry) {
      try {
        const responseStream = await ai.models.generateContentStream({
          model,
          contents: cloneGeminiContents(baseContents),
          config: {
            systemInstruction,
            ...useModelConfig,
            tools: [{ googleSearch: {} }],
            abortSignal: AbortSignal.timeout(30000)
          }
        });

        for await (const chunk of responseStream) {
          if (isClientDisconnected?.()) break;

          const textChunk = chunk.text;
          if (textChunk) {
            const keepGoing = onText?.(textChunk, {
              engine: model,
              mode: 'Google Search Grounding'
            });
            if (keepGoing === false) break;
            accumulatedResponseText += textChunk;
            streamedSuccessfully = true;
            successfulEngine = model;
          }

          const groundingChunks = chunk.candidates?.[0]?.groundingMetadata?.groundingChunks;
          if (Array.isArray(groundingChunks) && groundingChunks.length > 0) {
            const citations = groundingChunks
              .map((gc: any) => ({
                title: gc.web?.title || 'Web Reference',
                url: gc.web?.uri || ''
              }))
              .filter((c: any) => Boolean(c.url));
            if (citations.length > 0) {
              accumulatedCitations.push(...citations);
              onCitations?.(citations);
            }
          }
        }

        if (streamedSuccessfully) {
          recordGeminiProviderStatus(true, model);
          onModelSuccess?.({
            model,
            latencyMs: Date.now() - stepStart,
            mode: 'Google Search Grounding'
          });
          break;
        }
      } catch (searchErr: any) {
        recordGeminiProviderStatus(false, model, searchErr);
        const classified = classifyProviderError(searchErr, 'Google Gemini', model);
        failures.push(classified);

        if (classified.category === 'quota_exhausted') {
          skipDirectAttempt = true;
          quotaFailedModels.add(model);
          lastQuotaErr = searchErr;
          turnBlocked.push(`Gemini (${model}) quota rate-limit: ${classified.summary}`);
          onFailover?.({
            from: model,
            to: nextFallbackTarget,
            reason: 'Quota rate-limit: engaging next tier'
          });
        } else if (classified.category === 'auth_failure') {
          skipDirectAttempt = true;
          abortAllGeminiModels = true;
          turnBlocked.push(`Gemini (${model}) authentication failure: ${classified.summary}`);
          onFailover?.({
            from: model,
            to: hasOpenAiCompatibleConfigured ? 'local-openai-compatible' : 'Larua Local Core',
            reason: 'Provider authentication failure'
          });
        } else if (classified.category === 'model_unavailable') {
          skipDirectAttempt = true;
          turnBlocked.push(`Gemini (${model}) unavailable: ${classified.summary}`);
          onFailover?.({
            from: model,
            to: nextFallbackTarget,
            reason: 'Requested model unavailable on provider'
          });
        } else if (classified.category === 'temporary_outage') {
          skipDirectAttempt = true;
          turnBlocked.push(`Gemini (${model}) temporary service outage: ${classified.summary}`);
          onFailover?.({
            from: model,
            to: nextFallbackTarget,
            reason: 'Service unavailable / high demand: engaging next tier'
          });
        }
      }
    }

    if (abortAllGeminiModels) break;
    if (skipDirectAttempt) continue;
    if (isClientDisconnected?.() || streamedSuccessfully) break;

    // Step B: Direct model generation with standing autonomous INSPECT & OPERATE tools
    try {
      const MAX_AUTONOMOUS_CYCLES = 10;
      let cycleCount = 0;
      const attemptContents = cloneGeminiContents(baseContents);

      while (cycleCount < MAX_AUTONOMOUS_CYCLES && !isClientDisconnected?.()) {
        cycleCount++;
        const roundModelParts: any[] = [];
        const roundToolCalls: Array<{ id?: string; name: string; args?: Record<string, unknown> }> = [];

        const activeStream = await ai.models.generateContentStream({
          model,
          contents: attemptContents,
          config: {
            systemInstruction,
            ...useModelConfig,
            ...(tools.length > 0 ? { tools } : {}),
            abortSignal: AbortSignal.timeout(40000)
          }
        });

        for await (const chunk of activeStream) {
          if (isClientDisconnected?.()) break;

          const candidateParts = chunk.candidates?.[0]?.content?.parts;
          const seenChunkFnKeys = new Set<string>();

          if (Array.isArray(candidateParts) && candidateParts.length > 0) {
            for (const part of candidateParts) {
              if (!part) continue;
              if (part.functionCall || part.thought || part.thoughtSignature) {
                roundModelParts.push(part);
              }
              if (part.functionCall?.name) {
                const fnKey = `${part.functionCall.id || ''}:${part.functionCall.name}:${JSON.stringify(part.functionCall.args || {})}`;
                seenChunkFnKeys.add(fnKey);
                roundToolCalls.push({
                  id: part.functionCall.id,
                  name: part.functionCall.name,
                  args: part.functionCall.args
                });
              }
            }
          }

          if (Array.isArray(chunk.functionCalls) && chunk.functionCalls.length > 0) {
            for (const fc of chunk.functionCalls) {
              if (!fc?.name) continue;
              const fnKey = `${fc.id || ''}:${fc.name}:${JSON.stringify(fc.args || {})}`;
              if (!seenChunkFnKeys.has(fnKey)) {
                seenChunkFnKeys.add(fnKey);
                roundModelParts.push({ functionCall: fc });
                roundToolCalls.push({
                  id: fc.id,
                  name: fc.name,
                  args: fc.args
                });
              }
            }
          }

          const textChunk = chunk.text;
          if (textChunk) {
            const modeLabel =
              cycleCount > 1
                ? 'Autonomous Execution'
                : specialistName !== 'Larua Core'
                ? specialistName
                : promptStrategyName;
            const keepGoing = onText?.(textChunk, { engine: model, mode: modeLabel });
            if (keepGoing === false) break;
            accumulatedResponseText += textChunk;
            streamedSuccessfully = true;
            successfulEngine = model;
          }
        }

        if (roundToolCalls.length === 0 || isClientDisconnected?.()) {
          break;
        }

        if (roundModelParts.length > 0) {
          attemptContents.push({
            role: 'model',
            parts: roundModelParts
          });
        }

        const functionResponseParts: any[] = [];
        for (const fc of roundToolCalls) {
          const dispatchRes = await executeTool(fc);
          functionResponseParts.push({
            functionResponse: {
              ...(fc.id ? { id: fc.id } : {}),
              name: fc.name,
              response: dispatchRes.success ? { output: dispatchRes.data } : { error: dispatchRes.error }
            }
          });
        }

        // @google/genai strictly accepts only 'user' or 'model' roles on Content items
        attemptContents.push({
          role: 'user',
          parts: functionResponseParts
        });
      }

      if (streamedSuccessfully) {
        recordGeminiProviderStatus(true, model);
        onModelSuccess?.({
          model,
          latencyMs: Date.now() - stepStart,
          mode: 'Autonomous Direct'
        });
        break;
      }

      failures.push({
        category: 'temporary_outage',
        provider: 'Google Gemini',
        model,
        summary: `Model "${model}" completed without streaming text output.`,
        retryable: true
      });
    } catch (directErr: any) {
      recordGeminiProviderStatus(false, model, directErr);
      const classified = classifyProviderError(directErr, 'Google Gemini', model);
      failures.push(classified);

      const canRetryToolFree =
        classified.category !== 'quota_exhausted' &&
        classified.category !== 'auth_failure' &&
        classified.category !== 'model_unavailable' &&
        classified.category !== 'temporary_outage' &&
        classified.category !== 'unconfigured' &&
        !streamedSuccessfully &&
        !isClientDisconnected?.();

      if (canRetryToolFree) {
        try {
          if (classified.category === 'temporary_outage') {
            await new Promise((r) => setTimeout(r, 750));
          }
          if (isClientDisconnected?.()) break;
          const plainStream = await ai.models.generateContentStream({
            model,
            contents: cloneGeminiContents(baseContents),
            config: {
              systemInstruction,
              ...useModelConfig,
              abortSignal: AbortSignal.timeout(30000)
            }
          });
          for await (const chunk of plainStream) {
            if (isClientDisconnected?.()) break;
            const textChunk = chunk.text;
            if (textChunk) {
              const modeLabel = specialistName !== 'Larua Core' ? specialistName : promptStrategyName;
              const keepGoing = onText?.(textChunk, { engine: model, mode: modeLabel });
              if (keepGoing === false) break;
              accumulatedResponseText += textChunk;
              streamedSuccessfully = true;
              successfulEngine = model;
            }
          }
          if (streamedSuccessfully) {
            recordGeminiProviderStatus(true, model);
            onModelSuccess?.({
              model,
              latencyMs: Date.now() - stepStart,
              mode: 'Tool-Free Fallback'
            });
            break;
          }
        } catch (plainErr: any) {
          recordGeminiProviderStatus(false, model, plainErr);
          const plainClassified = classifyProviderError(plainErr, 'Google Gemini', model);
          failures.push(plainClassified);
          if (plainClassified.category === 'quota_exhausted') {
            quotaFailedModels.add(model);
            lastQuotaErr = plainErr;
            turnBlocked.push(`Gemini (${model}) quota rate-limit: ${plainClassified.summary}`);
          } else {
            turnBlocked.push(`Gemini (${model}) error: ${plainClassified.summary}`);
          }
        }
      } else if (classified.category === 'quota_exhausted') {
        quotaFailedModels.add(model);
        lastQuotaErr = directErr;
        turnBlocked.push(`Gemini (${model}) quota rate-limit: ${classified.summary}`);
      } else {
        turnBlocked.push(`Gemini (${model}) ${classified.category.replace(/_/g, ' ')}: ${classified.summary}`);
      }

      if (classified.category === 'auth_failure') {
        onFailover?.({
          from: model,
          to: hasOpenAiCompatibleConfigured ? 'local-openai-compatible' : 'Larua Local Core',
          reason: 'Provider authentication failure'
        });
        break;
      }

      onFailover?.({
        from: model,
        to: nextFallbackTarget,
        reason:
          classified.category === 'quota_exhausted'
            ? 'Quota rate-limit: engaging resilient fallback'
            : classified.summary.slice(0, 80) || 'Engine failover'
      });
    }
  }

  if (
    recordQuotaCooldownOnExhaustion &&
    !streamedSuccessfully &&
    quotaFailedModels.size >= candidateModels.length &&
    candidateModels.length > 0 &&
    lastQuotaErr
  ) {
    recordGeminiQuotaError(lastQuotaErr);
  }

  return {
    streamedSuccessfully,
    successfulEngine,
    accumulatedResponseText,
    accumulatedCitations,
    failures,
    turnBlocked
  };
}

function buildGeminiUserParts(prompt: string, attachments?: OpenAiAttachmentInput[]): any[] {
  const parts: any[] = [];
  if (Array.isArray(attachments)) {
    for (const att of attachments.slice(0, 8)) {
      if (!att || !att.data || !att.mimeType) continue;
      const cleanMime = String(att.mimeType).split(';')[0].trim().toLowerCase();
      const normalizedMime = cleanMime === 'image/jpg' ? 'image/jpeg' : cleanMime;
      const cleanBase64 = att.data.includes('base64,') ? att.data.split('base64,')[1] : att.data;
      if (!cleanBase64 || cleanBase64.length > 14 * 1024 * 1024) continue;
      if (
        SAFE_OPENAI_RASTER_MIMES.has(normalizedMime) ||
        normalizedMime.startsWith('audio/') ||
        normalizedMime === 'application/pdf'
      ) {
        parts.push({
          inlineData: {
            mimeType: normalizedMime,
            data: cleanBase64.trim()
          }
        });
      } else if (
        normalizedMime.startsWith('text/') ||
        normalizedMime === 'application/json' ||
        normalizedMime === 'image/svg+xml'
      ) {
        try {
          const decoded = Buffer.from(cleanBase64.trim(), 'base64').toString('utf8').slice(0, 12000);
          parts.push({ text: `[Attached file "${att.name || 'document'}" (${normalizedMime})]\n${decoded}` });
        } catch {
          // ignore undecodable attachment
        }
      }
    }
  }
  parts.push({ text: prompt });
  return parts;
}

async function callGeminiWithFallback(
  geminiCandidates: string[],
  prompt: string,
  systemInstruction: string,
  geminiClient?: GoogleGenAI | null,
  history?: Array<{ role: string; content: string }>,
  attachments?: OpenAiAttachmentInput[]
): Promise<{
  result: { modelUsed: string; text: string } | null;
  failures: ClassifiedProviderError[];
}> {
  if (!geminiClient && isGeminiQuotaExhausted()) {
    return {
      result: null,
      failures: [
        {
          category: 'quota_exhausted',
          httpStatus: 429,
          provider: 'Google Gemini',
          model: geminiCandidates[0],
          summary: `Gemini free-tier quota cooldown active (${getQuotaRemainingCooldownSec()}s remaining).`,
          retryable: true,
          retryAfterSec: getQuotaRemainingCooldownSec()
        }
      ]
    };
  }

  const resolvedGeminiKey = resolveGeminiApiKey();
  const ai =
    geminiClient ||
    (resolvedGeminiKey
      ? new GoogleGenAI({
          apiKey: resolvedGeminiKey,
          httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
        })
      : null);
  if (!ai) {
    return {
      result: null,
      failures: [
        {
          category: 'unconfigured',
          provider: 'Google Gemini',
          model: geminiCandidates[0],
          summary: 'Server GEMINI_API_KEY is missing.',
          retryable: false
        }
      ]
    };
  }

  const userParts = buildGeminiUserParts(prompt, attachments);
  const hasHistory = Array.isArray(history) && history.length > 0;
  const contents = hasHistory
    ? [
        ...history
          .filter((m) => m && typeof m.content === 'string' && m.content.trim().length > 0)
          .slice(-12)
          .map((m) => ({
            role: m.role === 'model' || m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }]
          })),
        { role: 'user', parts: userParts }
      ]
    : userParts.length > 1
    ? [{ role: 'user', parts: userParts }]
    : prompt;

  const quotaFailures: unknown[] = [];
  const failures: ClassifiedProviderError[] = [];
  const uniqueCandidates = Array.from(new Set(geminiCandidates));
  const runnable = uniqueCandidates.filter((m) => geminiClient || !isModelInCooldown(m));
  for (const skipped of uniqueCandidates) {
    if (!geminiClient && isModelInCooldown(skipped)) {
      failures.push({
        category: 'temporary_outage',
        provider: 'Google Gemini',
        model: skipped,
        summary: `Skipped ${skipped} during active per-model cooldown (${getModelCooldownRemainingSec(skipped)}s remaining).`,
        retryable: true,
        retryAfterSec: getModelCooldownRemainingSec(skipped)
      });
    }
  }

  for (const model of runnable) {
    try {
      const config: Record<string, any> = {
        systemInstruction,
        abortSignal: AbortSignal.timeout(30000)
      };
      if (model.startsWith('gemini-4-')) {
        config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
      }
      const resp = await ai.models.generateContent({
        model,
        contents,
        config
      });
      const text = resp.text?.trim() || '';
      if (text) {
        recordGeminiProviderStatus(true, model);
        return { result: { modelUsed: model, text }, failures };
      }
      failures.push({
        category: 'temporary_outage',
        provider: 'Google Gemini',
        model,
        summary: `Model "${model}" returned an empty response body.`,
        retryable: true
      });
    } catch (err) {
      recordGeminiProviderStatus(false, model, err);
      const classified = classifyProviderError(err, 'Google Gemini', model);
      failures.push(classified);
      if (classified.category === 'quota_exhausted') {
        quotaFailures.push(err);
      }
      if (classified.category === 'auth_failure') {
        break;
      }
      // Cascade cleanly to next Gemini model tier
    }
  }

  if (!geminiClient && runnable.length > 0 && quotaFailures.length >= runnable.length && quotaFailures.length > 0) {
    recordGeminiQuotaError(quotaFailures[quotaFailures.length - 1]);
  }
  return { result: null, failures };
}

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, any>;
  };
}

export interface OpenAiAttachmentInput {
  name?: string;
  mimeType: string;
  data: string;
  size?: number;
}

const SAFE_OPENAI_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp'
]);

export async function callOpenAiCompatibleEngine(
  prompt: string,
  systemInstruction: string,
  options: {
    localEndpointOverride?: string;
    localModelOverride?: string;
    localApiKeyOverride?: string;
    history?: Array<{ role: string; content: string }>;
    attachments?: OpenAiAttachmentInput[];
    tools?: OpenAiToolDefinition[];
    executeTool?: (call: {
      id?: string;
      name: string;
      args: Record<string, unknown>;
    }) => Promise<{ success: boolean; data?: any; error?: string }>;
    maxToolTurns?: number;
  } = {}
): Promise<{ modelUsed: string; text: string; toolsUsed?: string[] } | null> {
  const overrideRaw = (options.localEndpointOverride || '').trim();
  const envLocalRaw = (process.env.LOCAL_LLM_BASE_URL || '').trim();

  const validOverrideUrl = overrideRaw ? parseValidHttpUrl(overrideRaw) : null;
  if (overrideRaw && !validOverrideUrl) {
    throw new Error('Invalid local endpoint override URL (must be http:// or https://)');
  }

  const validEnvLocalUrl = !overrideRaw && envLocalRaw ? parseValidHttpUrl(envLocalRaw) : null;
  const localApiKey = (options.localApiKeyOverride || getLocalEndpointApiKey()).trim();

  const baseMessages: Array<Record<string, any>> = [
    { role: 'system', content: systemInstruction }
  ];
  if (Array.isArray(options.history)) {
    for (const m of options.history.slice(-12)) {
      if (m && typeof m.content === 'string' && m.content.trim().length > 0) {
        baseMessages.push({
          role: m.role === 'model' || m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content
        });
      }
    }
  }

  const rasterImageParts: Array<{ type: 'image_url'; image_url: { url: string } }> = [];
  if (Array.isArray(options.attachments)) {
    for (const att of options.attachments.slice(0, 6)) {
      if (!att || !att.data || !att.mimeType) continue;
      const cleanMime = String(att.mimeType).split(';')[0].trim().toLowerCase();
      if (!SAFE_OPENAI_RASTER_MIMES.has(cleanMime)) continue;
      const normalizedMime = cleanMime === 'image/jpg' ? 'image/jpeg' : cleanMime;
      const cleanBase64 = att.data.includes('base64,') ? att.data.split('base64,')[1] : att.data;
      if (!cleanBase64 || cleanBase64.length > 14 * 1024 * 1024) continue;
      rasterImageParts.push({
        type: 'image_url',
        image_url: { url: `data:${normalizedMime};base64,${cleanBase64.trim()}` }
      });
    }
  }

  if (rasterImageParts.length > 0) {
    baseMessages.push({
      role: 'user',
      content: [{ type: 'text', text: prompt }, ...rasterImageParts]
    });
  } else {
    baseMessages.push({ role: 'user', content: prompt });
  }

  const invokeChatCompletions = async (
    baseUrl: string,
    modelName: string,
    authToken?: string
  ): Promise<{ modelUsed: string; text: string; toolsUsed?: string[] }> => {
    const normalizedUrl = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }

    const messages = baseMessages.map((m) => ({ ...m }));
    const hasTools = Array.isArray(options.tools) && options.tools.length > 0 && typeof options.executeTool === 'function';
    const maxTurns = hasTools ? Math.max(1, Math.min(options.maxToolTurns ?? 8, 12)) : 1;
    const toolsUsed: string[] = [];

    for (let turn = 0; turn < maxTurns; turn++) {
      const payload: Record<string, any> = {
        model: modelName,
        messages,
        temperature: 0.2,
        max_tokens: 2048
      };
      if (hasTools) {
        payload.tools = options.tools;
      }

      const res = await fetch(normalizedUrl, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        throw new Error(sanitizeMemoryContent(`OpenAI-compatible engine returned HTTP ${res.status}`));
      }
      const json: any = await res.json();
      const msg = json?.choices?.[0]?.message;
      if (!msg) {
        throw new Error('OpenAI-compatible engine returned empty choice message');
      }

      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (toolCalls.length === 0 || !hasTools || !options.executeTool) {
        const content = typeof msg.content === 'string' ? msg.content.trim() : '';
        if (!content) {
          throw new Error('OpenAI-compatible engine returned empty content');
        }
        return {
          modelUsed: modelName,
          text: content,
          ...(toolsUsed.length > 0 ? { toolsUsed } : {})
        };
      }

      messages.push(msg);
      for (const call of toolCalls) {
        const fnName = call?.function?.name;
        if (!fnName || typeof fnName !== 'string') continue;
        let parsedArgs: Record<string, unknown> = {};
        if (typeof call.function?.arguments === 'string' && call.function.arguments.trim()) {
          try {
            parsedArgs = JSON.parse(call.function.arguments);
          } catch {
            parsedArgs = {};
          }
        } else if (call.function?.arguments && typeof call.function.arguments === 'object') {
          parsedArgs = call.function.arguments;
        }

        const toolResult = await options.executeTool({
          id: call.id,
          name: fnName,
          args: parsedArgs
        });
        toolsUsed.push(fnName);
        messages.push({
          role: 'tool',
          tool_call_id: call.id || `${fnName}_${turn}`,
          name: fnName,
          content: JSON.stringify(toolResult)
        });
      }
    }

    if (toolsUsed.length > 0) {
      try {
        const summaryRes = await fetch(normalizedUrl, {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(20000),
          body: JSON.stringify({
            model: modelName,
            messages: [
              ...messages,
              {
                role: 'user',
                content: 'Summarize the actions completed and results observed from the tool executions above clearly and concisely.'
              }
            ],
            temperature: 0.2,
            max_tokens: 1024
          })
        });
        if (summaryRes.ok) {
          const summaryJson: any = await summaryRes.json();
          const summaryContent = typeof summaryJson?.choices?.[0]?.message?.content === 'string'
            ? summaryJson.choices[0].message.content.trim()
            : '';
          if (summaryContent) {
            return {
              modelUsed: modelName,
              text: summaryContent,
              toolsUsed
            };
          }
        }
      } catch {
        // Fall through to deterministic summary of toolsUsed
      }
      return {
        modelUsed: modelName,
        text: `Completed ${toolsUsed.length} tool execution(s): ${Array.from(new Set(toolsUsed)).join(', ')}.`,
        toolsUsed
      };
    }

    throw new Error('OpenAI-compatible tool loop reached maximum turns without final text');
  };

  // 1. Explicit test/caller override endpoint
  if (validOverrideUrl) {
    const modelName = resolveSafeModelName(options.localModelOverride || process.env.LOCAL_LLM_MODEL, 'llama3.2');
    return invokeChatCompletions(
      validOverrideUrl.toString().replace(/\/+$/, ''),
      modelName,
      localApiKey || undefined
    );
  }

  // 2. Validly configured LOCAL_LLM_BASE_URL
  if (validEnvLocalUrl) {
    const localModel = resolveSafeModelName(options.localModelOverride || process.env.LOCAL_LLM_MODEL, 'llama3.2');
    return await invokeChatCompletions(
      validEnvLocalUrl.toString().replace(/\/+$/, ''),
      localModel,
      localApiKey || undefined
    );
  }

  return null;
}

/**
 * Orchestrates one reasoning turn through whichever inference engine is attached,
 * loading the Identity Manifest and 6-tier open memory slices first on every turn,
 * then cascading cleanly through the full fallback chain if a tier is unavailable.
 */
export async function executeSwappableReasoningTurn(
  input: SwappableTurnInput
): Promise<SwappableTurnOutput> {
  const start = Date.now();
  const prefs = readStoredConnectionPrefs(input.customBaseDir);
  const targetEngine = normalizeLegacyEngineId(input.engineId) || getActiveReasoningEngineId(input.customBaseDir);
  const allowFallback = typeof input.allowFallback === 'boolean' ? input.allowFallback : prefs.autoFallbackEnabled;
  const effectiveLocalEndpoint =
    input.localEndpointOverride ||
    (targetEngine === 'local-openai-compatible' && prefs.activeEngineId === 'local-openai-compatible'
      ? prefs.activeLocalEndpoint
      : undefined);
  const effectiveLocalModel =
    input.localModelOverride ||
    (targetEngine === 'local-openai-compatible' && prefs.activeEngineId === 'local-openai-compatible'
      ? prefs.activeModelName
      : undefined);

  const retrieval = retrieveSixTierMemorySlice(input.prompt, {
    customBaseDir: input.customBaseDir,
    manifestPaths: input.manifestPaths,
    limitPerTier: 4
  });

  const systemInstruction =
    input.systemInstructionOverride ||
    [
      'You are executing as Larua AI.',
      'Follow the Identity Manifest and rely strictly on the retrieved 6-tier open memory context below.',
      'Cite exact provenance, keys, or file sources when answering recall questions, and never fabricate execution.',
      '',
      retrieval.promptContextBlock
    ].join('\n');

  const candidateSequence: ReasoningEngineId[] = allowFallback
    ? Array.from(new Set<ReasoningEngineId>([targetEngine, ...prefs.fallbackOrder]))
    : [targetEngine];
  const fallbackChain: string[] = [targetEngine];
  const diagnosticFailures: ClassifiedProviderError[] = [];

  for (const engineCandidate of candidateSequence) {
    if (engineCandidate === 'deterministic-manifest-engine') {
      if (engineCandidate !== targetEngine) {
        fallbackChain.push('deterministic-manifest-engine');
      }
      const baseSynthesis = runDeterministicManifestSynthesis(
        input.prompt,
        retrieval,
        retrieval.promptContextBlock,
        input.attachments
      );
      const failureCategory: ProviderFailureCategory =
        targetEngine === 'deterministic-manifest-engine'
          ? 'local_deterministic'
          : diagnosticFailures[0]?.category || 'disconnected';
      return {
        engineId: targetEngine === 'deterministic-manifest-engine' ? 'deterministic-manifest-engine' : targetEngine,
        modelUsed:
          targetEngine === 'deterministic-manifest-engine'
            ? 'deterministic-manifest-v1'
            : `${targetEngine} (offline-manifest-fallback:${failureCategory})`,
        responseText: baseSynthesis,
        retrieval,
        latencyMs: Date.now() - start,
        usedFallback: targetEngine !== 'deterministic-manifest-engine',
        fallbackChain,
        failureCategory,
        diagnosticFailures: diagnosticFailures.length > 0 ? diagnosticFailures : undefined
      };
    }

    if (engineCandidate === 'gemini-4-hydrogen' || engineCandidate === 'gemini-3.5-flash-lite') {
      const preferredModel =
        engineCandidate === prefs.activeEngineId &&
        prefs.activeModelName &&
        prefs.activeModelName.startsWith('gemini-') &&
        !isCredentialLikeModelValue(prefs.activeModelName)
          ? prefs.activeModelName
          : engineCandidate;
      const geminiModels: string[] =
        preferredModel !== engineCandidate ? [preferredModel, engineCandidate] : [engineCandidate];
      if (allowFallback && engineCandidate === 'gemini-3.5-flash-lite') {
        for (const extraModel of ['gemini-3.5-flash', 'gemini-3.6-flash']) {
          if (!geminiModels.includes(extraModel)) {
            geminiModels.push(extraModel);
          }
        }
      }
      const gemAttempt = await callGeminiWithFallback(
        geminiModels,
        input.prompt,
        systemInstruction,
        input.geminiClient,
        input.history,
        input.attachments
      );
      if (gemAttempt.failures.length > 0) {
        diagnosticFailures.push(...gemAttempt.failures);
      }
      const gemRes = gemAttempt.result;
      if (gemRes) {
        const resolvedEngineId: ReasoningEngineId =
          gemRes.modelUsed === 'gemini-3.5-flash-lite' ? 'gemini-3.5-flash-lite' : 'gemini-4-hydrogen';
        if (resolvedEngineId !== targetEngine) fallbackChain.push(resolvedEngineId);
        return {
          engineId: resolvedEngineId,
          modelUsed:
            resolvedEngineId !== targetEngine && targetEngine === 'local-openai-compatible'
              ? `${gemRes.modelUsed} (cloud-fallback)`
              : gemRes.modelUsed,
          responseText: gemRes.text,
          retrieval,
          latencyMs: Date.now() - start,
          usedFallback: resolvedEngineId !== targetEngine || gemRes.modelUsed !== preferredModel,
          fallbackChain,
          diagnosticFailures: diagnosticFailures.length > 0 ? diagnosticFailures : undefined
        };
      }
      if (engineCandidate !== targetEngine && !fallbackChain.includes(engineCandidate)) {
        fallbackChain.push(engineCandidate);
      }
      continue;
    }

    if (engineCandidate === 'local-openai-compatible') {
      try {
        const localRes = await callOpenAiCompatibleEngine(input.prompt, systemInstruction, {
          localEndpointOverride: effectiveLocalEndpoint,
          localModelOverride: effectiveLocalModel,
          localApiKeyOverride: input.localApiKeyOverride,
          history: input.history,
          attachments: input.attachments
        });
        if (localRes) {
          if (targetEngine !== 'local-openai-compatible') {
            fallbackChain.push('local-openai-compatible');
          }
          return {
            engineId: 'local-openai-compatible',
            modelUsed:
              targetEngine !== 'local-openai-compatible'
                ? `${localRes.modelUsed} (local-fallback)`
                : localRes.modelUsed,
            responseText: localRes.text,
            retrieval,
            latencyMs: Date.now() - start,
            usedFallback: targetEngine !== 'local-openai-compatible',
            fallbackChain,
            diagnosticFailures: diagnosticFailures.length > 0 ? diagnosticFailures : undefined
          };
        }
        diagnosticFailures.push({
          category: 'unconfigured',
          provider: 'Local / OpenAI-Compatible',
          summary: 'No LOCAL_LLM_BASE_URL configured.',
          retryable: false
        });
      } catch (localErr) {
        diagnosticFailures.push(
          classifyProviderError(localErr, 'Local / OpenAI-Compatible', effectiveLocalModel)
        );
        if (!allowFallback) throw localErr;
      }
    }
  }

  if (targetEngine !== 'deterministic-manifest-engine') {
    fallbackChain.push('deterministic-manifest-engine');
  }

  // Deterministic Manifest Recall Engine (or sovereign offline fallback when external model tiers are absent)
  const responseText = runDeterministicManifestSynthesis(
    input.prompt,
    retrieval,
    retrieval.promptContextBlock,
    input.attachments
  );
  const failureCategory: ProviderFailureCategory =
    targetEngine === 'deterministic-manifest-engine'
      ? 'local_deterministic'
      : diagnosticFailures[0]?.category || 'disconnected';
  return {
    engineId: targetEngine === 'deterministic-manifest-engine' ? 'deterministic-manifest-engine' : targetEngine,
    modelUsed:
      targetEngine === 'deterministic-manifest-engine'
        ? 'deterministic-manifest-v1'
        : `${targetEngine} (offline-manifest-fallback:${failureCategory})`,
    responseText,
    retrieval,
    latencyMs: Date.now() - start,
    usedFallback: targetEngine !== 'deterministic-manifest-engine',
    fallbackChain,
    failureCategory,
    diagnosticFailures: diagnosticFailures.length > 0 ? diagnosticFailures : undefined
  };
}
