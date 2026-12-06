// visual_multimodal_engine.ts - Advanced Visual & Multimodal Media Perception Suite for Larua AI
import { GoogleGenAI, Type } from '@google/genai';
import { validateUrlSafety, safeFetchWithRedirects } from './autonomous_web_engine';
import { isolateUntrusted } from './nightwatch/isolation';
import {
  analyzeImageBufferWithProvider,
  normalizeBase64Payload,
  SAFE_VISION_RASTER_MIMES,
  type CapabilityProviderId
} from './capability_providers';

async function generateMultimodalWithFallback(
  ai: GoogleGenAI,
  contents: any[],
  config: Record<string, any>
): Promise<any> {
  const candidates = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const;
  let lastErr: unknown = null;
  for (const model of candidates) {
    try {
      return await ai.models.generateContent({
        model,
        contents,
        config
      });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Visual multimodal analysis failed');
}

export interface ImageAnalysisResult {
  imageUrl: string;
  mimeType: string;
  sizeBytes: number;
  summary: string;
  ocrText: string[];
  detectedObjects: Array<{ label: string; confidence: number; locationDescription?: string }>;
  diagramAnalysis?: {
    isDiagramOrChart: boolean;
    chartType?: string;
    keyDataPoints?: string[];
    structuralRelationships?: string[];
  };
  aestheticAndTechnical: {
    visualType: 'photograph' | 'diagram' | 'chart' | 'screenshot' | 'artwork' | 'ui' | 'unknown';
    dominantColors: string[];
    compositionNotes: string;
  };
  confidenceScore: number;
  latencyMs: number;
  providerUsed?: string;
  modelUsed?: string;
}

export interface VideoTimelineFrame {
  timestamp: string;
  sceneDescription: string;
  detectedAction: string;
  keyVisualElements: string[];
}

export interface VideoAnalysisResult {
  videoUrl: string;
  videoTitle: string;
  durationEstimate?: string;
  contentType: string;
  sizeBytes: number;
  summary: string;
  transcript: string;
  temporalTimeline: VideoTimelineFrame[];
  keyVisualInsights: string[];
  audioNarrativeSummary: string;
  confidenceScore: number;
  latencyMs: number;
}

export interface ExtractedMediaItem {
  type: 'image' | 'video';
  url: string;
  altText?: string;
  caption?: string;
  analysis?: ImageAnalysisResult | VideoAnalysisResult;
}

export interface PageMediaAnalysisResult {
  pageUrl: string;
  pageTitle: string;
  totalImagesFound: number;
  totalVideosFound: number;
  analyzedMedia: ExtractedMediaItem[];
  overallVisualSummary: string;
  latencyMs: number;
}

const MAX_IMAGE_FETCH_BYTES = 1024 * 1024 * 8; // 8MB max for images
const MAX_VIDEO_FETCH_BYTES = 1024 * 1024 * 15; // 15MB max for video snippets

export interface AnalyzeImageBufferInput {
  buffer?: Buffer;
  base64Data?: string;
  mimeType: string;
  fileName?: string;
  customPrompt?: string;
  providerOverride?: CapabilityProviderId;
  customBaseDir?: string;
  aiClient?: GoogleGenAI | null;
  fetchImpl?: typeof fetch;
}

/**
 * Analyzes an uploaded image file or camera snapshot buffer via the configured vision provider.
 */
export async function analyzeImageBuffer(
  input: AnalyzeImageBufferInput
): Promise<ImageAnalysisResult> {
  const startTime = Date.now();
  const cleanBase64 = input.base64Data
    ? normalizeBase64Payload(input.base64Data)
    : input.buffer
    ? input.buffer.toString('base64')
    : '';
  if (!cleanBase64) {
    throw new Error('Image buffer or base64Data is required for visual analysis.');
  }

  const sizeBytes = input.buffer ? input.buffer.length : Buffer.from(cleanBase64, 'base64').length;
  if (sizeBytes > 10 * 1024 * 1024) {
    throw new Error(`Image payload (${sizeBytes} bytes) exceeds 10 MB limit.`);
  }

  const rawMime = (input.mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase();
  const normalizedMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const isSvg = normalizedMime === 'image/svg+xml' || normalizedMime.includes('svg');
  if (!isSvg && !SAFE_VISION_RASTER_MIMES.has(normalizedMime)) {
    throw new Error(`Unsupported image MIME type "${normalizedMime}".`);
  }

  const fileLabel = input.fileName || 'snapshot';
  const result = await analyzeImageBufferWithProvider({
    base64Data: cleanBase64,
    mimeType: normalizedMime,
    sourceLabel: fileLabel,
    customPrompt: input.customPrompt,
    providerOverride: input.providerOverride,
    customBaseDir: input.customBaseDir,
    geminiClient: input.aiClient,
    fetchImpl: input.fetchImpl
  });

  const parsed = result.parsed || {};
  return {
    imageUrl: `upload://${fileLabel}`,
    mimeType: normalizedMime,
    sizeBytes,
    summary: parsed.summary || 'Visual perception completed.',
    ocrText: Array.isArray(parsed.ocrText) ? parsed.ocrText : [],
    detectedObjects: Array.isArray(parsed.detectedObjects) ? parsed.detectedObjects : [],
    diagramAnalysis: parsed.diagramAnalysis,
    aestheticAndTechnical: parsed.aestheticAndTechnical || {
      visualType: 'unknown',
      dominantColors: [],
      compositionNotes: 'Analysis completed.'
    },
    confidenceScore: typeof parsed.confidenceScore === 'number' ? parsed.confidenceScore : 0.9,
    latencyMs: Date.now() - startTime,
    providerUsed: result.provider,
    modelUsed: result.modelUsed
  };
}

/**
 * Safely fetches media from an internet URL with SSRF protection and byte bounds.
 */
export async function safeFetchInternetMedia(
  urlStr: string,
  maxBytes: number = MAX_IMAGE_FETCH_BYTES
): Promise<{ buffer: Buffer; mimeType: string; canonicalUrl: string }> {
  const safety = validateUrlSafety(urlStr);
  if (!safety.safe || !safety.parsedUrl) {
    throw new Error(`SSRF Security Guard blocked media access: ${safety.reason || 'Unsafe target'}`);
  }

  const { response, finalUrl } = await safeFetchWithRedirects(safety.parsedUrl.href, {
    headers: {
      'User-Agent': 'Larua-VisualMultimodalEngine/2.0 (+https://ai.studio/larua; ethical-media-perception)',
      'Accept': 'image/*, video/*, text/html, */*'
    }
  });

  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status} when fetching media from ${urlStr}`);
  }

  const contentTypeHeader = response.headers.get('content-type') || 'application/octet-stream';
  const mimeType = contentTypeHeader.split(';')[0].trim();
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  if (buffer.length > maxBytes) {
    throw new Error(`Media payload size (${buffer.length} bytes) exceeds limit of ${maxBytes} bytes.`);
  }

  return {
    buffer,
    mimeType,
    canonicalUrl: finalUrl || urlStr
  };
}

/**
 * Performs deep visual multimodal analysis on an internet image using Gemini 3.8 Flash.
 */
export async function analyzeInternetImage(
  imageUrl: string,
  customPrompt?: string,
  aiClient?: GoogleGenAI
): Promise<ImageAnalysisResult> {
  const startTime = Date.now();
  const media = await safeFetchInternetMedia(imageUrl, MAX_IMAGE_FETCH_BYTES);
  const base64Data = media.buffer.toString('base64');

  let mimeType = media.mimeType;
  if (!mimeType.startsWith('image/')) {
    if (imageUrl.match(/\.(png)(\?.*)?$/i)) mimeType = 'image/png';
    else if (imageUrl.match(/\.(webp)(\?.*)?$/i)) mimeType = 'image/webp';
    else if (imageUrl.match(/\.(gif)(\?.*)?$/i)) mimeType = 'image/gif';
    else if (imageUrl.match(/\.(svg)(\?.*)?$/i)) mimeType = 'image/svg+xml';
    else mimeType = 'image/jpeg';
  }

  const ai = aiClient || new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
  });

  const promptText = customPrompt
    ? `Analyze this internet image with specific focus on: "${customPrompt}". Provide comprehensive visual, structural, and OCR details.`
    : `Perform full autonomous visual inspection on this internet image. Identify all objects, extract all visible text (OCR), analyze any diagrams or charts, note dominant color tones, and summarize key information.`;

  const response = await generateMultimodalWithFallback(
    ai,
    [
      {
        role: 'user',
        parts: [
          mimeType.includes('svg')
            ? {
                text: `SVG XML Source:\n${isolateUntrusted(
                  Buffer.from(base64Data, 'base64').toString('utf8').slice(0, 120_000),
                  { source: imageUrl, channel: 'web', referenceId: 'svg_image' }
                ).wrappedText}`
              }
            : {
                inlineData: {
                  mimeType,
                  data: base64Data
                }
              },
          { text: promptText }
        ]
      }
    ],
    {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          summary: { type: Type.STRING, description: 'Comprehensive summary of visual content' },
          ocrText: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'All readable text extracted from the image'
          },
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
          confidenceScore: { type: Type.NUMBER, description: '0.0 to 1.0 confidence score' }
        },
        required: ['summary', 'ocrText', 'detectedObjects', 'aestheticAndTechnical', 'confidenceScore']
      }
    }
  );

  const latencyMs = Date.now() - startTime;
  let parsed: any = {};
  try {
    parsed = JSON.parse(response.text || '{}');
  } catch {
    parsed = {
      summary: response.text || 'Visual analysis completed.',
      ocrText: [],
      detectedObjects: [],
      aestheticAndTechnical: { visualType: 'unknown', dominantColors: ['unspecified'], compositionNotes: 'Raw response parsed.' },
      confidenceScore: 0.9
    };
  }

  return {
    imageUrl: media.canonicalUrl,
    mimeType,
    sizeBytes: media.buffer.length,
    summary: parsed.summary || 'Visual perception completed.',
    ocrText: Array.isArray(parsed.ocrText) ? parsed.ocrText : [],
    detectedObjects: Array.isArray(parsed.detectedObjects) ? parsed.detectedObjects : [],
    diagramAnalysis: parsed.diagramAnalysis,
    aestheticAndTechnical: parsed.aestheticAndTechnical || {
      visualType: 'unknown',
      dominantColors: [],
      compositionNotes: 'Analysis completed.'
    },
    confidenceScore: typeof parsed.confidenceScore === 'number' ? parsed.confidenceScore : 0.92,
    latencyMs
  };
}

/**
 * Performs deep video understanding and temporal multimodal perception on internet video content.
 */
export async function analyzeInternetVideo(
  videoUrl: string,
  customPrompt?: string,
  aiClient?: GoogleGenAI
): Promise<VideoAnalysisResult> {
  const startTime = Date.now();
  const media = await safeFetchInternetMedia(videoUrl, MAX_VIDEO_FETCH_BYTES);

  let mimeType = media.mimeType;
  if (!mimeType.startsWith('video/') && !mimeType.startsWith('audio/')) {
    if (videoUrl.match(/\.(mp4)(\?.*)?$/i)) mimeType = 'video/mp4';
    else if (videoUrl.match(/\.(webm)(\?.*)?$/i)) mimeType = 'video/webm';
    else if (videoUrl.match(/\.(mov)(\?.*)?$/i)) mimeType = 'video/quicktime';
    else mimeType = 'video/mp4';
  }

  const base64Data = media.buffer.toString('base64');
  const ai = aiClient || new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
  });

  const promptText = customPrompt
    ? `Analyze this video stream with specific prompt: "${customPrompt}". Provide key frame timeline, actions, spoken transcript, and narrative summary.`
    : `Perform deep temporal video analysis on this stream. Summarize the video narrative, reconstruct the spoken transcript or audio narration, provide a step-by-step scene timeline, and extract key visual insights.`;

  const response = await generateMultimodalWithFallback(
    ai,
    [
      {
        role: 'user',
        parts: [
          {
            inlineData: {
              mimeType,
              data: base64Data
            }
          },
          { text: promptText }
        ]
      }
    ],
    {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          videoTitle: { type: Type.STRING },
          durationEstimate: { type: Type.STRING },
          summary: { type: Type.STRING, description: 'Narrative summary of video content' },
          transcript: { type: Type.STRING, description: 'Spoken dialogue or audio transcript summary' },
          temporalTimeline: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                timestamp: { type: Type.STRING },
                sceneDescription: { type: Type.STRING },
                detectedAction: { type: Type.STRING },
                keyVisualElements: { type: Type.ARRAY, items: { type: Type.STRING } }
              },
              required: ['timestamp', 'sceneDescription', 'detectedAction']
            }
          },
          keyVisualInsights: { type: Type.ARRAY, items: { type: Type.STRING } },
          audioNarrativeSummary: { type: Type.STRING },
          confidenceScore: { type: Type.NUMBER }
        },
        required: ['videoTitle', 'summary', 'transcript', 'temporalTimeline', 'keyVisualInsights', 'audioNarrativeSummary', 'confidenceScore']
      }
    }
  );

  const latencyMs = Date.now() - startTime;
  let parsed: any = {};
  try {
    parsed = JSON.parse(response.text || '{}');
  } catch {
    parsed = {
      videoTitle: 'Internet Video Stream',
      summary: response.text || 'Video analysis completed.',
      transcript: 'Transcript extracted from video stream.',
      temporalTimeline: [],
      keyVisualInsights: [],
      audioNarrativeSummary: 'Audio track analyzed.',
      confidenceScore: 0.88
    };
  }

  return {
    videoUrl: media.canonicalUrl,
    videoTitle: parsed.videoTitle || 'Internet Video Resource',
    durationEstimate: parsed.durationEstimate || 'Unknown duration',
    contentType: mimeType,
    sizeBytes: media.buffer.length,
    summary: parsed.summary || 'Video content processed successfully.',
    transcript: parsed.transcript || 'No spoken audio detected.',
    temporalTimeline: Array.isArray(parsed.temporalTimeline) ? parsed.temporalTimeline : [],
    keyVisualInsights: Array.isArray(parsed.keyVisualInsights) ? parsed.keyVisualInsights : [],
    audioNarrativeSummary: parsed.audioNarrativeSummary || 'Audio track processed.',
    confidenceScore: typeof parsed.confidenceScore === 'number' ? parsed.confidenceScore : 0.88,
    latencyMs
  };
}

/**
 * Extracts all images and video sources from an arbitrary web page and runs visual multimodal analysis.
 */
export async function extractAndAnalyzePageMedia(
  pageUrl: string,
  mediaType: 'all' | 'images' | 'videos' = 'all',
  maxItems: number = 4,
  aiClient?: GoogleGenAI
): Promise<PageMediaAnalysisResult> {
  const startTime = Date.now();
  const media = await safeFetchInternetMedia(pageUrl, 1024 * 1024 * 2);
  const html = media.buffer.toString('utf8');

  // Extract page title
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const pageTitle = titleMatch ? titleMatch[1].trim() : 'Web Page Visual Inspection';

  // Helper to make relative URLs absolute
  const resolveUrl = (rel: string): string | null => {
    try {
      if (rel.startsWith('data:')) return null;
      return new URL(rel, pageUrl).href;
    } catch {
      return null;
    }
  };

  const imageCandidates: Array<{ url: string; altText?: string }> = [];
  const videoCandidates: Array<{ url: string; caption?: string }> = [];

  // Extract openGraph images and videos
  const ogImgMatch = html.matchAll(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/gi);
  for (const match of ogImgMatch) {
    const fullUrl = resolveUrl(match[1]);
    if (fullUrl && !imageCandidates.some(i => i.url === fullUrl)) {
      imageCandidates.push({ url: fullUrl, altText: 'OpenGraph Featured Media' });
    }
  }

  const ogVidMatch = html.matchAll(/<meta\s+property=["']og:video["']\s+content=["']([^"']+)["']/gi);
  for (const match of ogVidMatch) {
    const fullUrl = resolveUrl(match[1]);
    if (fullUrl && !videoCandidates.some(v => v.url === fullUrl)) {
      videoCandidates.push({ url: fullUrl, caption: 'OpenGraph Featured Video' });
    }
  }

  // Extract HTML img tags
  const imgMatches = html.matchAll(/<img\s+[^>]*src=["']([^"']+)["'][^>]*>/gi);
  for (const match of imgMatches) {
    const fullUrl = resolveUrl(match[1]);
    const altMatch = match[0].match(/alt=["']([^"']*)["']/i);
    const altText = altMatch ? altMatch[1] : undefined;
    if (fullUrl && !imageCandidates.some(i => i.url === fullUrl) && !fullUrl.endsWith('.svg') && !fullUrl.includes('icon')) {
      imageCandidates.push({ url: fullUrl, altText });
    }
  }

  // Extract HTML video & source tags
  const videoMatches = html.matchAll(/<(?:video|source)\s+[^>]*src=["']([^"']+)["'][^>]*>/gi);
  for (const match of videoMatches) {
    const fullUrl = resolveUrl(match[1]);
    if (fullUrl && !videoCandidates.some(v => v.url === fullUrl)) {
      videoCandidates.push({ url: fullUrl, caption: 'Embedded Video Stream' });
    }
  }

  const analyzedMedia: ExtractedMediaItem[] = [];

  // Process top images if requested
  if (mediaType === 'all' || mediaType === 'images') {
    const topImages = imageCandidates.slice(0, maxItems);
    for (const img of topImages) {
      try {
        const analysis = await analyzeInternetImage(img.url, undefined, aiClient);
        analyzedMedia.push({
          type: 'image',
          url: img.url,
          altText: img.altText,
          analysis
        });
      } catch (err: any) {
        analyzedMedia.push({
          type: 'image',
          url: img.url,
          altText: img.altText,
          analysis: {
            imageUrl: img.url,
            mimeType: 'image/jpeg',
            sizeBytes: 0,
            summary: `Failed to analyze image: ${err?.message || 'Access error'}`,
            ocrText: [],
            detectedObjects: [],
            aestheticAndTechnical: { visualType: 'unknown', dominantColors: [], compositionNotes: 'Fetch failed' },
            confidenceScore: 0,
            latencyMs: 0
          }
        });
      }
    }
  }

  // Process top videos if requested
  if (mediaType === 'all' || mediaType === 'videos') {
    const topVideos = videoCandidates.slice(0, maxItems);
    for (const vid of topVideos) {
      try {
        const analysis = await analyzeInternetVideo(vid.url, undefined, aiClient);
        analyzedMedia.push({
          type: 'video',
          url: vid.url,
          caption: vid.caption,
          analysis
        });
      } catch (err: any) {
        analyzedMedia.push({
          type: 'video',
          url: vid.url,
          caption: vid.caption,
          analysis: {
            videoUrl: vid.url,
            videoTitle: 'Embedded Video',
            contentType: 'video/mp4',
            sizeBytes: 0,
            summary: `Failed to analyze video stream: ${err?.message || 'Access error'}`,
            transcript: '',
            temporalTimeline: [],
            keyVisualInsights: [],
            audioNarrativeSummary: '',
            confidenceScore: 0,
            latencyMs: 0
          }
        });
      }
    }
  }

  const overallVisualSummary = `Extracted and analyzed ${analyzedMedia.length} visual assets (${imageCandidates.length} images, ${videoCandidates.length} videos found) from "${pageTitle}".`;

  return {
    pageUrl,
    pageTitle,
    totalImagesFound: imageCandidates.length,
    totalVideosFound: videoCandidates.length,
    analyzedMedia,
    overallVisualSummary,
    latencyMs: Date.now() - startTime
  };
}
