// capability_providers.ts - Interchangeable Multi-Provider Capability Registry for Larua AI
// Supports pluggable server-side adapters across Text, Vision, Speech-to-Text (STT),
// Neural Text-to-Speech (TTS), and Image Generation without exposing secrets to clients.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { GoogleGenAI, Type } from '@google/genai';

export type ProviderCapability = 'text' | 'vision' | 'stt' | 'tts' | 'image_generation';
export type CapabilityProviderId = 'gemini' | 'local_llm' | 'anthropic' | 'elevenlabs' | 'deepgram';
export type GeminiSpeechVoice = 'Kore' | 'Zephyr' | 'Puck' | 'Charon' | 'Fenrir';

export const GEMINI_SPEECH_VOICES: readonly GeminiSpeechVoice[] = [
  'Kore',
  'Zephyr',
  'Puck',
  'Charon',
  'Fenrir'
] as const;

export const ALLOWED_STT_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/mp3',
  'audio/mpeg',
  'audio/ogg',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/flac'
]);

export const SAFE_VISION_RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp'
]);

export interface CapabilityProviderDescriptor {
  id: CapabilityProviderId;
  displayName: string;
  tier: 'standard' | 'paid_or_custom';
  capabilities: ProviderCapability[];
  envVarsRequired: string[];
  configured: boolean;
  defaultModels: Partial<Record<ProviderCapability, string>>;
  notes: string;
}

export interface CapabilityPreferences {
  version: 1;
  updatedAt: string;
  providers: Partial<Record<ProviderCapability, CapabilityProviderId>>;
  ttsVoice: GeminiSpeechVoice;
  ttsModel: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts';
  ttsStyle?: string;
}

export interface TranscribeAudioInput {
  audioBase64: string;
  mimeType: string;
  languageHint?: string;
  promptHint?: string;
  providerOverride?: CapabilityProviderId;
  customBaseDir?: string;
  geminiClient?: GoogleGenAI | null;
  fetchImpl?: typeof fetch;
}

export interface TranscribeAudioResult {
  text: string;
  provider: CapabilityProviderId;
  modelUsed: string;
  latencyMs: number;
  usedFallback: boolean;
}

export interface SynthesizeSpeechInput {
  text: string;
  voice?: GeminiSpeechVoice | string;
  style?: string;
  model?: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts' | string;
  providerOverride?: CapabilityProviderId;
  customBaseDir?: string;
  ttsGeminiClient?: GoogleGenAI | null;
  fetchImpl?: typeof fetch;
}

export interface SynthesizeSpeechResult {
  audioBase64: string;
  mimeType: 'audio/wav' | 'audio/mpeg';
  provider: CapabilityProviderId;
  modelUsed: string;
  voice: string;
  latencyMs: number;
  usedFallback: boolean;
}

export interface VisionAnalyzeBufferInput {
  base64Data: string;
  mimeType: string;
  sourceLabel: string;
  customPrompt?: string;
  providerOverride?: CapabilityProviderId;
  customBaseDir?: string;
  geminiClient?: GoogleGenAI | null;
  fetchImpl?: typeof fetch;
}

export interface VisionAnalyzeBufferOutput {
  parsed: any;
  provider: CapabilityProviderId;
  modelUsed: string;
  latencyMs: number;
}

export interface GenerateImageProviderInput {
  prompt: string;
  aspectRatio?: '1:1' | '16:9' | '9:16' | '4:3' | '3:4';
  providerOverride?: CapabilityProviderId;
  customBaseDir?: string;
  geminiClient?: GoogleGenAI | null;
  fetchImpl?: typeof fetch;
}

export interface GenerateImageProviderOutput {
  imageBase64: string;
  mimeType: string;
  provider: CapabilityProviderId;
  modelUsed: string;
  latencyMs: number;
}

const DEFAULT_PREFERENCES: CapabilityPreferences = {
  version: 1,
  updatedAt: new Date(0).toISOString(),
  providers: {
    text: 'gemini',
    vision: 'gemini',
    stt: 'gemini',
    tts: 'gemini',
    image_generation: 'gemini'
  },
  ttsVoice: 'Kore',
  ttsModel: 'gemini-3.8-flash-lite-tts',
  ttsStyle: 'Warm, clear, composed personal assistant'
};

let cachedStandardAi: { apiKey: string; client: GoogleGenAI } | null = null;
let cachedTtsAi: { apiKey: string; client: GoogleGenAI } | null = null;

export function getStandardGeminiClient(override?: GoogleGenAI | null): GoogleGenAI | null {
  if (override) return override;
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedStandardAi || cachedStandardAi.apiKey !== apiKey) {
    cachedStandardAi = {
      apiKey,
      client: new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
      })
    };
  }
  return cachedStandardAi.client;
}

/**
 * Dedicated v1beta Gemini client strictly required for Gemini TTS speechConfig & speechMetadata.
 * Kept separate from the default v1 text/chat client per @google/genai 3.x spec.
 */
export function getTtsGeminiClient(override?: GoogleGenAI | null): GoogleGenAI | null {
  if (override) return override;
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedTtsAi || cachedTtsAi.apiKey !== apiKey) {
    cachedTtsAi = {
      apiKey,
      client: new GoogleGenAI({
        apiKey,
        apiVersion: 'v1beta',
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
      })
    };
  }
  return cachedTtsAi.client;
}

function getPrefsFilePath(customBaseDir?: string): string {
  const baseDir = customBaseDir
    ? path.resolve(customBaseDir)
    : path.resolve(process.cwd(), '.sovereign_state');
  return path.join(baseDir, 'capability_providers.json');
}

function safeWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

const VALID_PROVIDER_IDS: ReadonlySet<CapabilityProviderId> = new Set([
  'gemini',
  'local_llm',
  'anthropic',
  'elevenlabs',
  'deepgram'
]);

const VALID_CAPABILITIES: ReadonlySet<ProviderCapability> = new Set([
  'text',
  'vision',
  'stt',
  'tts',
  'image_generation'
]);

export function loadCapabilityPreferences(customBaseDir?: string): CapabilityPreferences {
  const filePath = getPrefsFilePath(customBaseDir);
  let loaded: Partial<CapabilityPreferences> = {};
  if (fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        loaded = parsed;
      }
    } catch {
      loaded = {};
    }
  }

  const mergedProviders: Partial<Record<ProviderCapability, CapabilityProviderId>> = {
    ...DEFAULT_PREFERENCES.providers
  };
  if (loaded.providers && typeof loaded.providers === 'object') {
    for (const [cap, pid] of Object.entries(loaded.providers)) {
      if (VALID_CAPABILITIES.has(cap as ProviderCapability) && VALID_PROVIDER_IDS.has(pid as CapabilityProviderId)) {
        mergedProviders[cap as ProviderCapability] = pid as CapabilityProviderId;
      }
    }
  }

  // Env-level routing overrides take explicit precedence if valid
  const envMap: Array<[ProviderCapability, string | undefined]> = [
    ['text', process.env.LARUA_TEXT_PROVIDER],
    ['vision', process.env.LARUA_VISION_PROVIDER],
    ['stt', process.env.LARUA_STT_PROVIDER],
    ['tts', process.env.LARUA_TTS_PROVIDER],
    ['image_generation', process.env.LARUA_IMAGE_GEN_PROVIDER]
  ];
  for (const [cap, rawEnv] of envMap) {
    const val = (rawEnv || '').trim().toLowerCase() as CapabilityProviderId;
    if (val && VALID_PROVIDER_IDS.has(val)) {
      mergedProviders[cap] = val;
    }
  }

  const rawVoice = typeof loaded.ttsVoice === 'string' ? loaded.ttsVoice : DEFAULT_PREFERENCES.ttsVoice;
  const ttsVoice: GeminiSpeechVoice = (GEMINI_SPEECH_VOICES as readonly string[]).includes(rawVoice)
    ? (rawVoice as GeminiSpeechVoice)
    : DEFAULT_PREFERENCES.ttsVoice;

  const ttsModel: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts' =
    loaded.ttsModel === 'gemini-3.8-flash-tts' ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts';

  return {
    version: 1,
    updatedAt: typeof loaded.updatedAt === 'string' ? loaded.updatedAt : DEFAULT_PREFERENCES.updatedAt,
    providers: mergedProviders,
    ttsVoice,
    ttsModel,
    ttsStyle:
      typeof loaded.ttsStyle === 'string' && loaded.ttsStyle.trim()
        ? loaded.ttsStyle.trim().slice(0, 160)
        : DEFAULT_PREFERENCES.ttsStyle
  };
}

export function saveCapabilityPreferences(
  updates: {
    providers?: Partial<Record<ProviderCapability, CapabilityProviderId>>;
    ttsVoice?: string;
    ttsModel?: string;
    ttsStyle?: string;
  },
  customBaseDir?: string
): CapabilityPreferences {
  const current = loadCapabilityPreferences(customBaseDir);
  const nextProviders = { ...current.providers };

  if (updates.providers && typeof updates.providers === 'object') {
    for (const [cap, pid] of Object.entries(updates.providers)) {
      if (!VALID_CAPABILITIES.has(cap as ProviderCapability)) {
        throw new Error(`Unsupported capability: "${cap}"`);
      }
      if (!VALID_PROVIDER_IDS.has(pid as CapabilityProviderId)) {
        throw new Error(`Unsupported provider ID: "${pid}"`);
      }
      const catalog = listCapabilityProviders();
      const desc = catalog.find((p) => p.id === pid);
      if (!desc || !desc.capabilities.includes(cap as ProviderCapability)) {
        throw new Error(`Provider "${pid}" does not implement capability "${cap}"`);
      }
      nextProviders[cap as ProviderCapability] = pid as CapabilityProviderId;
    }
  }

  let nextVoice = current.ttsVoice;
  if (typeof updates.ttsVoice === 'string' && updates.ttsVoice.trim()) {
    const cleanVoice = updates.ttsVoice.trim();
    if (!(GEMINI_SPEECH_VOICES as readonly string[]).includes(cleanVoice)) {
      throw new Error(`Invalid voice "${cleanVoice}". Supported voices: ${GEMINI_SPEECH_VOICES.join(', ')}`);
    }
    nextVoice = cleanVoice as GeminiSpeechVoice;
  }

  let nextModel = current.ttsModel;
  if (typeof updates.ttsModel === 'string' && updates.ttsModel.trim()) {
    if (updates.ttsModel === 'gemini-3.8-flash-tts' || updates.ttsModel === 'gemini-3.8-flash-lite-tts') {
      nextModel = updates.ttsModel;
    } else {
      throw new Error(`Unsupported Gemini TTS model: "${updates.ttsModel}"`);
    }
  }

  const nextStyle =
    typeof updates.ttsStyle === 'string' ? updates.ttsStyle.trim().slice(0, 160) : current.ttsStyle;

  const saved: CapabilityPreferences = {
    version: 1,
    updatedAt: new Date().toISOString(),
    providers: nextProviders,
    ttsVoice: nextVoice,
    ttsModel: nextModel,
    ttsStyle: nextStyle
  };

  safeWriteJson(getPrefsFilePath(customBaseDir), saved);
  return saved;
}

function getLocalLlmBaseUrl(): string {
  return (process.env.LOCAL_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
}

function getLocalLlmAuthToken(): string {
  return (process.env.LOCAL_LLM_API_KEY || '').trim();
}

function isLocalLlmConfigured(): boolean {
  return Boolean(getLocalLlmBaseUrl());
}

/**
 * Returns non-secret provider metadata and readiness booleans for server/UI inspection.
 */
export function listCapabilityProviders(): CapabilityProviderDescriptor[] {
  const hasGemini = Boolean((process.env.GEMINI_API_KEY || '').trim());
  const hasLocalLlm = isLocalLlmConfigured();
  const hasAnthropic = Boolean((process.env.ANTHROPIC_API_KEY || '').trim());
  const hasElevenLabs = Boolean((process.env.ELEVENLABS_API_KEY || '').trim());
  const hasDeepgram = Boolean((process.env.DEEPGRAM_API_KEY || '').trim());

  return [
    {
      id: 'gemini',
      displayName: 'Google Gemini (Built-In Neural Multimodal)',
      tier: 'standard',
      capabilities: ['text', 'vision', 'stt', 'tts', 'image_generation'],
      envVarsRequired: ['GEMINI_API_KEY'],
      configured: hasGemini,
      defaultModels: {
        text: 'gemini-4-hydrogen',
        vision: 'gemini-4-hydrogen',
        stt: 'gemini-3.5-transcribe',
        tts: 'gemini-3.8-flash-lite-tts',
        image_generation: 'gemini-3-pro-image'
      },
      notes: 'Active primary multimodal suite (Gemini text/vision, 3.5-transcribe STT, 3.8 TTS via v1beta).'
    },
    {
      id: 'local_llm',
      displayName: 'Local OpenAI-Compatible Server (Ollama / vLLM / LM Studio)',
      tier: 'standard',
      capabilities: ['text', 'vision', 'stt', 'tts'],
      envVarsRequired: ['LOCAL_LLM_BASE_URL'],
      configured: hasLocalLlm,
      defaultModels: {
        text: (process.env.LOCAL_LLM_MODEL || 'llama3.2').trim(),
        vision: (process.env.LOCAL_LLM_MODEL || 'llava').trim(),
        stt: 'whisper-1',
        tts: 'kokoro'
      },
      notes: 'Self-hosted OpenAI-compatible local server (zero paid API key required).'
    },
    {
      id: 'anthropic',
      displayName: 'Anthropic Claude API',
      tier: 'paid_or_custom',
      capabilities: ['text', 'vision'],
      envVarsRequired: ['ANTHROPIC_API_KEY'],
      configured: hasAnthropic,
      defaultModels: {
        text: (process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514').trim(),
        vision: (process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514').trim()
      },
      notes: 'Ready when ANTHROPIC_API_KEY is configured in server environment.'
    },
    {
      id: 'elevenlabs',
      displayName: 'ElevenLabs Neural Voice API',
      tier: 'paid_or_custom',
      capabilities: ['tts'],
      envVarsRequired: ['ELEVENLABS_API_KEY'],
      configured: hasElevenLabs,
      defaultModels: {
        tts: (process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2').trim()
      },
      notes: 'Ready when ELEVENLABS_API_KEY (and optional ELEVENLABS_VOICE_ID) is configured.'
    },
    {
      id: 'deepgram',
      displayName: 'Deepgram Nova Speech-to-Text API',
      tier: 'paid_or_custom',
      capabilities: ['stt'],
      envVarsRequired: ['DEEPGRAM_API_KEY'],
      configured: hasDeepgram,
      defaultModels: {
        stt: (process.env.DEEPGRAM_MODEL || 'nova-3').trim()
      },
      notes: 'Ready when DEEPGRAM_API_KEY is configured in server environment.'
    }
  ];
}

export function getCapabilityRegistryStatus(customBaseDir?: string) {
  return {
    preferences: loadCapabilityPreferences(customBaseDir),
    providers: listCapabilityProviders(),
    voices: [...GEMINI_SPEECH_VOICES]
  };
}

function resolveCandidateProviders(
  capability: ProviderCapability,
  preferred: CapabilityProviderId | undefined,
  customBaseDir?: string
): CapabilityProviderId[] {
  const prefs = loadCapabilityPreferences(customBaseDir);
  const catalog = listCapabilityProviders();
  const configuredCapable = catalog
    .filter((p) => p.capabilities.includes(capability) && p.configured)
    .map((p) => p.id);

  const primary = preferred || prefs.providers[capability] || 'gemini';
  const order: CapabilityProviderId[] = [];
  if (VALID_PROVIDER_IDS.has(primary)) order.push(primary);
  for (const id of configuredCapable) {
    if (!order.includes(id)) order.push(id);
  }
  return order;
}

export function normalizeBase64Payload(raw: string): string {
  const trimmed = (raw || '').trim();
  const idx = trimmed.indexOf('base64,');
  const clean = idx >= 0 ? trimmed.slice(idx + 7) : trimmed;
  return clean.replace(/\s+/g, '');
}

export function sanitizeAudioMimeType(rawMime: string): string {
  const base = (rawMime || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_STT_AUDIO_MIMES.has(base)) {
    throw new Error(
      `Unsupported audio MIME type "${base || 'empty'}". Supported types: audio/webm, audio/wav, audio/mp3, audio/ogg, audio/mp4.`
    );
  }
  return base === 'audio/mp3' ? 'audio/mpeg' : base === 'audio/m4a' || base === 'audio/x-m4a' ? 'audio/mp4' : base;
}

export function prepareTextForSpeech(rawText: string, maxChars = 4200): string {
  let clean = (rawText || '')
    // Convert fenced code blocks into brief spoken notice rather than reading syntax punctuation
    .replace(/```[\s\S]*?```/g, ' [code block omitted] ')
    // Strip markdown image syntax, preserve link labels
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    // Strip markdown heading / formatting symbols
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[`*_~>|]/g, '')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (clean.length > maxChars) {
    clean = `${clean.slice(0, maxChars).trimEnd()}...`;
  }
  return clean;
}

// ============================================================================
// 1. SPEECH-TO-TEXT (NEURAL LISTENING) DISPATCH
// ============================================================================

export async function transcribeAudioWithProvider(
  input: TranscribeAudioInput
): Promise<TranscribeAudioResult> {
  const startedAt = Date.now();
  const cleanBase64 = normalizeBase64Payload(input.audioBase64);
  if (!cleanBase64) {
    throw new Error('Audio payload is empty.');
  }
  const cleanMime = sanitizeAudioMimeType(input.mimeType);
  const byteSize = Buffer.from(cleanBase64, 'base64').length;
  if (byteSize < 64) {
    throw new Error('Audio recording is too short to transcribe.');
  }
  if (byteSize > 12 * 1024 * 1024) {
    throw new Error('Audio recording exceeds 12 MB transcription limit.');
  }

  const fetchFn = input.fetchImpl || fetch;
  const candidates = resolveCandidateProviders('stt', input.providerOverride, input.customBaseDir);
  if (candidates.length === 0) {
    candidates.push('gemini');
  }

  let lastError: unknown = null;

  for (let idx = 0; idx < candidates.length; idx++) {
    const providerId = candidates[idx];
    try {
      if (providerId === 'gemini') {
        const ai = getStandardGeminiClient(input.geminiClient);
        if (!ai) {
          throw new Error('GEMINI_API_KEY is not configured on the server.');
        }
        const promptParts = [
          'Transcribe the spoken words accurately in clean, natural punctuation.',
          input.languageHint ? `Language hint: ${input.languageHint}.` : '',
          input.promptHint ? `Context hint: ${input.promptHint}.` : '',
          'Return only the transcript text. If no intelligible speech is present, return an empty string.'
        ]
          .filter(Boolean)
          .join(' ');

        const response = await ai.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: cleanMime,
                    data: cleanBase64
                  }
                },
                { text: promptParts }
              ]
            }
          ]
        });

        const transcript = (response.text || '').trim();
        return {
          text: transcript,
          provider: 'gemini',
          modelUsed: 'gemini-3.5-transcribe',
          latencyMs: Date.now() - startedAt,
          usedFallback: idx > 0
        };
      }

      if (providerId === 'local_llm') {
        const baseUrl = getLocalLlmBaseUrl();
        if (!baseUrl) {
          throw new Error('LOCAL_LLM_BASE_URL is not configured.');
        }
        const token = getLocalLlmAuthToken();
        const model = (process.env.LOCAL_LLM_STT_MODEL || 'whisper-1').trim();
        const ext =
          cleanMime === 'audio/wav' || cleanMime === 'audio/x-wav' || cleanMime === 'audio/wave'
            ? 'wav'
            : cleanMime === 'audio/mpeg'
            ? 'mp3'
            : cleanMime === 'audio/ogg'
            ? 'ogg'
            : cleanMime === 'audio/mp4'
            ? 'm4a'
            : 'webm';
        const form = new FormData();
        const buf = Buffer.from(cleanBase64, 'base64');
        form.append('file', new Blob([buf], { type: cleanMime }), `speech.${ext}`);
        form.append('model', model);
        if (input.languageHint) {
          form.append('language', input.languageHint.split('-')[0]);
        }

        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;

        const resp = await fetchFn(`${baseUrl}/audio/transcriptions`, {
          method: 'POST',
          headers,
          body: form,
          signal: AbortSignal.timeout(30000)
        });
        if (!resp.ok) {
          throw new Error(`Local OpenAI-compatible STT endpoint returned HTTP ${resp.status}`);
        }
        const json: any = await resp.json();
        return {
          text: String(json?.text || '').trim(),
          provider: 'local_llm',
          modelUsed: model,
          latencyMs: Date.now() - startedAt,
          usedFallback: idx > 0
        };
      }

      if (providerId === 'deepgram') {
        const dgKey = (process.env.DEEPGRAM_API_KEY || '').trim();
        if (!dgKey) {
          throw new Error('DEEPGRAM_API_KEY is not configured.');
        }
        const model = (process.env.DEEPGRAM_MODEL || 'nova-3').trim();
        const baseUrl = (process.env.DEEPGRAM_BASE_URL || 'https://api.deepgram.com').replace(/\/+$/, '');
        const dgUrl = `${baseUrl}/v1/listen?model=${encodeURIComponent(model)}&smart_format=true`;
        const resp = await fetchFn(dgUrl, {
          method: 'POST',
          headers: {
            Authorization: `Token ${dgKey}`,
            'Content-Type': cleanMime
          },
          body: Buffer.from(cleanBase64, 'base64'),
          signal: AbortSignal.timeout(30000)
        });
        if (!resp.ok) {
          throw new Error(`Deepgram STT endpoint returned HTTP ${resp.status}`);
        }
        const json: any = await resp.json();
        const transcript = String(
          json?.results?.channels?.[0]?.alternatives?.[0]?.transcript || ''
        ).trim();
        return {
          text: transcript,
          provider: 'deepgram',
          modelUsed: model,
          latencyMs: Date.now() - startedAt,
          usedFallback: idx > 0
        };
      }
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Speech transcription failed across configured providers.');
}

// ============================================================================
// 2. NEURAL TEXT-TO-SPEECH (SPEAKING) DISPATCH
// ============================================================================

const ELEVENLABS_VOICE_FALLBACK_ID = '21m00Tcm4TlvDq8ikWAM'; // Rachel

export async function synthesizeSpeechWithProvider(
  input: SynthesizeSpeechInput
): Promise<SynthesizeSpeechResult> {
  const startedAt = Date.now();
  const prefs = loadCapabilityPreferences(input.customBaseDir);
  const spokenText = prepareTextForSpeech(input.text);
  if (!spokenText) {
    throw new Error('Text for speech synthesis is empty after formatting cleanup.');
  }

  const requestedVoiceRaw = typeof input.voice === 'string' && input.voice.trim() ? input.voice.trim() : prefs.ttsVoice;
  const resolvedGeminiVoice: GeminiSpeechVoice = (GEMINI_SPEECH_VOICES as readonly string[]).includes(
    requestedVoiceRaw
  )
    ? (requestedVoiceRaw as GeminiSpeechVoice)
    : prefs.ttsVoice;

  const requestedModel =
    input.model === 'gemini-3.8-flash-tts' || input.model === 'gemini-3.8-flash-lite-tts'
      ? input.model
      : prefs.ttsModel;

  const fetchFn = input.fetchImpl || fetch;
  const candidates = resolveCandidateProviders('tts', input.providerOverride, input.customBaseDir);
  if (candidates.length === 0) {
    candidates.push('gemini');
  }

  let lastError: unknown = null;

  for (let idx = 0; idx < candidates.length; idx++) {
    const providerId = candidates[idx];
    try {
      if (providerId === 'gemini') {
        const ttsAi = getTtsGeminiClient(input.ttsGeminiClient);
        if (!ttsAi) {
          throw new Error('GEMINI_API_KEY is not configured on the server.');
        }

        const modelsToTry =
          requestedModel === 'gemini-3.8-flash-tts'
            ? (['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'] as const)
            : (['gemini-3.8-flash-lite-tts'] as const);

        let modelErr: unknown = null;
        for (const ttsModel of modelsToTry) {
          try {
            const generationConfig: Record<string, any> = {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: resolvedGeminiVoice
                  }
                }
              }
            };

            if (ttsModel === 'gemini-3.8-flash-tts' && (input.style || prefs.ttsStyle)) {
              generationConfig.speechMetadata = {
                style: input.style || prefs.ttsStyle
              };
            }

            const response = await ttsAi.models.generateContent({
              model: ttsModel,
              contents: [{ role: 'user', parts: [{ text: spokenText }] }],
              config: generationConfig
            });

            const audioPart = response.candidates?.[0]?.content?.parts?.find(
              (p: any) => p?.inlineData?.data && String(p.inlineData.mimeType || '').startsWith('audio/')
            );
            const audioBase64 = audioPart?.inlineData?.data;
            if (!audioBase64) {
              throw new Error(`Gemini TTS (${ttsModel}) returned no audio payload.`);
            }

            return {
              audioBase64,
              mimeType: 'audio/wav',
              provider: 'gemini',
              modelUsed: ttsModel,
              voice: resolvedGeminiVoice,
              latencyMs: Date.now() - startedAt,
              usedFallback: idx > 0 || ttsModel !== requestedModel
            };
          } catch (err) {
            modelErr = err;
          }
        }
        throw modelErr instanceof Error ? modelErr : new Error('Gemini TTS synthesis failed');
      }

      if (providerId === 'local_llm') {
        const baseUrl = getLocalLlmBaseUrl();
        if (!baseUrl) {
          throw new Error('LOCAL_LLM_BASE_URL is not configured.');
        }
        const token = getLocalLlmAuthToken();
        const model = (process.env.LOCAL_LLM_TTS_MODEL || 'kokoro').trim();
        const localVoiceMap: Record<GeminiSpeechVoice, string> = {
          Kore: 'nova',
          Zephyr: 'alloy',
          Puck: 'echo',
          Charon: 'onyx',
          Fenrir: 'fable'
        };
        const voice = localVoiceMap[resolvedGeminiVoice] || 'alloy';
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;

        const resp = await fetchFn(`${baseUrl}/audio/speech`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            voice,
            input: spokenText,
            response_format: 'wav'
          }),
          signal: AbortSignal.timeout(30000)
        });
        if (!resp.ok) {
          throw new Error(`Local OpenAI-compatible TTS endpoint returned HTTP ${resp.status}`);
        }
        const arrBuf = await resp.arrayBuffer();
        return {
          audioBase64: Buffer.from(arrBuf).toString('base64'),
          mimeType: 'audio/wav',
          provider: 'local_llm',
          modelUsed: model,
          voice,
          latencyMs: Date.now() - startedAt,
          usedFallback: idx > 0
        };
      }

      if (providerId === 'elevenlabs') {
        const elKey = (process.env.ELEVENLABS_API_KEY || '').trim();
        if (!elKey) {
          throw new Error('ELEVENLABS_API_KEY is not configured.');
        }
        const voiceId = (process.env.ELEVENLABS_VOICE_ID || ELEVENLABS_VOICE_FALLBACK_ID).trim();
        const modelId = (process.env.ELEVENLABS_MODEL_ID || 'eleven_multilingual_v2').trim();
        const baseUrl = (process.env.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io').replace(/\/+$/, '');
        const resp = await fetchFn(`${baseUrl}/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
          method: 'POST',
          headers: {
            'xi-api-key': elKey,
            'Content-Type': 'application/json',
            Accept: 'audio/mpeg'
          },
          body: JSON.stringify({
            text: spokenText,
            model_id: modelId
          }),
          signal: AbortSignal.timeout(30000)
        });
        if (!resp.ok) {
          throw new Error(`ElevenLabs TTS endpoint returned HTTP ${resp.status}`);
        }
        const arrBuf = await resp.arrayBuffer();
        return {
          audioBase64: Buffer.from(arrBuf).toString('base64'),
          mimeType: 'audio/mpeg',
          provider: 'elevenlabs',
          modelUsed: modelId,
          voice: voiceId,
          latencyMs: Date.now() - startedAt,
          usedFallback: idx > 0
        };
      }
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Neural speech synthesis failed across configured providers.');
}

// ============================================================================
// 3. INTERCHANGEABLE VISION BUFFER ANALYSIS (FOR SNAPSHOTS & IMAGE UPLOADS)
// ============================================================================

const VISION_JSON_INSTRUCTION = `Return strictly valid JSON with keys:
{
  "summary": string,
  "ocrText": string[],
  "detectedObjects": [{"label": string, "confidence": number, "locationDescription": string}],
  "diagramAnalysis": {"isDiagramOrChart": boolean, "chartType": string, "keyDataPoints": string[], "structuralRelationships": string[]},
  "aestheticAndTechnical": {"visualType": "photograph"|"diagram"|"chart"|"screenshot"|"artwork"|"ui"|"unknown", "dominantColors": string[], "compositionNotes": string},
  "confidenceScore": number
}`;

export async function analyzeImageBufferWithProvider(
  input: VisionAnalyzeBufferInput
): Promise<VisionAnalyzeBufferOutput> {
  const startedAt = Date.now();
  const cleanBase64 = normalizeBase64Payload(input.base64Data);
  const rawMime = (input.mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase();
  const normalizedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const isSvg = normalizedMime === 'image/svg+xml' || normalizedMime.includes('svg');

  if (!isSvg && !SAFE_VISION_RASTER_MIMES.has(normalizedMime)) {
    throw new Error(`Unsupported image MIME type "${normalizedMime}".`);
  }

  const promptText = input.customPrompt
    ? `Analyze this image ("${input.sourceLabel}") focusing on: "${input.customPrompt}". Identify objects, extract visible text (OCR), analyze diagrams/charts, and summarize accurately.`
    : `Perform thorough visual inspection of "${input.sourceLabel}". Identify objects, extract all readable OCR text, analyze diagrams/charts or UI screens, note composition/colors, and summarize accurately.`;

  const fetchFn = input.fetchImpl || fetch;
  const candidates = resolveCandidateProviders('vision', input.providerOverride, input.customBaseDir);
  if (candidates.length === 0) {
    candidates.push('gemini');
  }

  let lastError: unknown = null;

  for (const providerId of candidates) {
    try {
      if (providerId === 'gemini') {
        const ai = getStandardGeminiClient(input.geminiClient);
        if (!ai) {
          throw new Error('GEMINI_API_KEY is not configured.');
        }

        const geminiModels = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const;
        let gemErr: unknown = null;

        for (const model of geminiModels) {
          try {
            const parts: any[] = isSvg
              ? [
                  {
                    text: `SVG XML Source (${input.sourceLabel}):\n${Buffer.from(cleanBase64, 'base64')
                      .toString('utf8')
                      .slice(0, 120_000)}`
                  }
                ]
              : [
                  {
                    inlineData: {
                      mimeType: normalizedMime,
                      data: cleanBase64
                    }
                  }
                ];
            parts.push({ text: promptText });

            const response = await ai.models.generateContent({
              model,
              contents: [{ role: 'user', parts }],
              config: {
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    summary: { type: Type.STRING },
                    ocrText: { type: Type.ARRAY, items: { type: Type.STRING } },
                    detectedObjects: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          label: { type: Type.STRING },
                          confidence: { type: Type.NUMBER },
                          locationDescription: { type: Type.STRING }
                        },
                        required: ['label', 'confidence']
                      }
                    },
                    diagramAnalysis: {
                      type: Type.OBJECT,
                      properties: {
                        isDiagramOrChart: { type: Type.BOOLEAN },
                        chartType: { type: Type.STRING },
                        keyDataPoints: { type: Type.ARRAY, items: { type: Type.STRING } },
                        structuralRelationships: { type: Type.ARRAY, items: { type: Type.STRING } }
                      },
                      required: ['isDiagramOrChart']
                    },
                    aestheticAndTechnical: {
                      type: Type.OBJECT,
                      properties: {
                        visualType: {
                          type: Type.STRING,
                          enum: ['photograph', 'diagram', 'chart', 'screenshot', 'artwork', 'ui', 'unknown']
                        },
                        dominantColors: { type: Type.ARRAY, items: { type: Type.STRING } },
                        compositionNotes: { type: Type.STRING }
                      },
                      required: ['visualType', 'dominantColors', 'compositionNotes']
                    },
                    confidenceScore: { type: Type.NUMBER }
                  },
                  required: ['summary', 'ocrText', 'detectedObjects', 'aestheticAndTechnical', 'confidenceScore']
                }
              }
            });

            let parsed: any = {};
            try {
              parsed = JSON.parse(response.text || '{}');
            } catch {
              parsed = { summary: response.text || 'Visual analysis completed.' };
            }

            return {
              parsed,
              provider: 'gemini',
              modelUsed: model,
              latencyMs: Date.now() - startedAt
            };
          } catch (err) {
            gemErr = err;
          }
        }
        throw gemErr instanceof Error ? gemErr : new Error('Gemini vision analysis failed');
      }

      if (providerId === 'local_llm') {
        const baseUrl = getLocalLlmBaseUrl();
        if (!baseUrl) {
          throw new Error('LOCAL_LLM_BASE_URL is not configured.');
        }
        const token = getLocalLlmAuthToken();
        const model = (process.env.LOCAL_LLM_MODEL || 'llava').trim();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;

        const userContent: any[] = isSvg
          ? [
              {
                type: 'text',
                text: `${promptText}\n\n${VISION_JSON_INSTRUCTION}\n\nSVG Source:\n${Buffer.from(
                  cleanBase64,
                  'base64'
                )
                  .toString('utf8')
                  .slice(0, 60_000)}`
              }
            ]
          : [
              { type: 'text', text: `${promptText}\n\n${VISION_JSON_INSTRUCTION}` },
              {
                type: 'image_url',
                image_url: { url: `data:${normalizedMime};base64,${cleanBase64}` }
              }
            ];

        const resp = await fetchFn(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            temperature: 0.1,
            max_tokens: 1500,
            messages: [{ role: 'user', content: userContent }]
          }),
          signal: AbortSignal.timeout(30000)
        });
        if (!resp.ok) {
          throw new Error(`Local OpenAI-compatible vision endpoint returned HTTP ${resp.status}`);
        }
        const json: any = await resp.json();
        const rawText = String(json?.choices?.[0]?.message?.content || '').trim();
        const cleanedJson = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        let parsed: any = {};
        try {
          parsed = JSON.parse(cleanedJson);
        } catch {
          parsed = { summary: rawText || 'Visual analysis completed.' };
        }
        return {
          parsed,
          provider: 'local_llm',
          modelUsed: model,
          latencyMs: Date.now() - startedAt
        };
      }

      if (providerId === 'anthropic') {
        const key = (process.env.ANTHROPIC_API_KEY || '').trim();
        if (!key) throw new Error('ANTHROPIC_API_KEY is not configured.');
        const model = (process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-20250514').trim();
        const baseUrl = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
        const mediaType = normalizedMime === 'image/bmp' ? 'image/png' : normalizedMime;

        const contentBlocks: any[] = isSvg
          ? [
              {
                type: 'text',
                text: `${promptText}\n\n${VISION_JSON_INSTRUCTION}\n\nSVG Source:\n${Buffer.from(
                  cleanBase64,
                  'base64'
                )
                  .toString('utf8')
                  .slice(0, 60_000)}`
              }
            ]
          : [
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: mediaType,
                  data: cleanBase64
                }
              },
              { type: 'text', text: `${promptText}\n\n${VISION_JSON_INSTRUCTION}` }
            ];

        const resp = await fetchFn(`${baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'x-api-key': key,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            model,
            max_tokens: 1500,
            messages: [{ role: 'user', content: contentBlocks }]
          }),
          signal: AbortSignal.timeout(30000)
        });
        if (!resp.ok) {
          throw new Error(`Anthropic vision endpoint returned HTTP ${resp.status}`);
        }
        const json: any = await resp.json();
        const rawText = String(json?.content?.[0]?.text || '').trim();
        const cleanedJson = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        let parsed: any = {};
        try {
          parsed = JSON.parse(cleanedJson);
        } catch {
          parsed = { summary: rawText || 'Visual analysis completed.' };
        }
        return {
          parsed,
          provider: 'anthropic',
          modelUsed: model,
          latencyMs: Date.now() - startedAt
        };
      }
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Visual analysis failed across configured providers.');
}

// ============================================================================
// 4. INTERCHANGEABLE IMAGE GENERATION CONNECTOR (FUTURE PAID SERVICE READY)
// ============================================================================

export async function generateImageWithProvider(
  input: GenerateImageProviderInput
): Promise<GenerateImageProviderOutput> {
  const startedAt = Date.now();
  const prompt = (input.prompt || '').trim();
  if (!prompt) {
    throw new Error('Image generation prompt is required.');
  }
  const fetchFn = input.fetchImpl || fetch;
  const candidates = resolveCandidateProviders('image_generation', input.providerOverride, input.customBaseDir);
  if (candidates.length === 0) {
    candidates.push('gemini');
  }

  let lastError: unknown = null;
  for (const providerId of candidates) {
    try {

      if (providerId === 'gemini') {
        const ai = getStandardGeminiClient(input.geminiClient);
        if (!ai) {
          throw new Error('GEMINI_API_KEY is not configured.');
        }
        const model = 'gemini-3-pro-image';
        const response = await ai.models.generateContent({
          model,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          config: {
            responseModalities: ['IMAGE'],
            imageConfig: { aspectRatio: input.aspectRatio || '1:1' }
          }
        });
        const imgPart = response.candidates?.[0]?.content?.parts?.find((p: any) => p?.inlineData?.data);
        if (!imgPart?.inlineData?.data) {
          throw new Error('Gemini image generation returned no image payload.');
        }
        return {
          imageBase64: imgPart.inlineData.data,
          mimeType: imgPart.inlineData.mimeType || 'image/png',
          provider: 'gemini',
          modelUsed: model,
          latencyMs: Date.now() - startedAt
        };
      }
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Image generation failed across configured providers.');
}
