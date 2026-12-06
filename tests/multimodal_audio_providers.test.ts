import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  getCapabilityRegistryStatus,
  saveCapabilityPreferences,
  transcribeAudioWithProvider,
  synthesizeSpeechWithProvider,
  prepareTextForSpeech
} from '../capability_providers.js';
import { analyzeImageBuffer } from '../visual_multimodal_engine.js';
import { callOpenAiCompatibleEngine } from '../swappable_engine.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'larua-mm-test-'));
}

async function withMockServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Capability registry persists safe preferences without exposing API keys', () => {
  const dir = createTempDir();
  try {
    const saved = saveCapabilityPreferences(
      {
        providers: {
          vision: 'local_llm',
          stt: 'deepgram',
          tts: 'elevenlabs'
        },
        ttsVoice: 'Zephyr',
        ttsModel: 'gemini-3.8-flash-tts'
      },
      dir
    );

    assert.equal(saved.providers.vision, 'local_llm');
    assert.equal(saved.providers.stt, 'deepgram');
    assert.equal(saved.providers.tts, 'elevenlabs');
    assert.equal(saved.ttsVoice, 'Zephyr');
    assert.equal(saved.ttsModel, 'gemini-3.8-flash-tts');

    const status = getCapabilityRegistryStatus(dir);
    assert.equal(status.preferences.ttsVoice, 'Zephyr');
    assert.ok(status.providers.some((p) => p.id === 'elevenlabs' && p.capabilities.includes('tts')));
    assert.ok(status.providers.some((p) => p.id === 'deepgram' && p.capabilities.includes('stt')));
    assert.ok(status.providers.some((p) => p.id === 'anthropic' && p.capabilities.includes('vision')));

    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes('sk-'), false);

    assert.throws(
      () => saveCapabilityPreferences({ providers: { tts: 'deepgram' as any } }, dir),
      /does not implement capability/
    );
    assert.throws(
      () => saveCapabilityPreferences({ ttsVoice: 'InvalidVoice' }, dir),
      /Invalid voice/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Neural listening (STT) validates audio MIME and dispatches to Gemini 3.5 Transcribe and Deepgram', async () => {
  const dir = createTempDir();
  const prevDgKey = process.env.DEEPGRAM_API_KEY;
  const prevDgBase = process.env.DEEPGRAM_BASE_URL;

  try {
    const fakeAudioBase64 = Buffer.from('RIFF....WAVEfmt fake-pcm-bytes-for-transcription-check-1234567890').toString('base64');

    let capturedModel = '';
    let capturedMime = '';
    const mockGeminiClient: any = {
      models: {
        generateContent: async (req: any) => {
          capturedModel = req.model;
          capturedMime = req.contents?.[0]?.parts?.[0]?.inlineData?.mimeType || '';
          return { text: 'Schedule a vet checkup for Friday morning.' };
        }
      }
    };

    const gemRes = await transcribeAudioWithProvider({
      audioBase64: fakeAudioBase64,
      mimeType: 'audio/webm;codecs=opus',
      providerOverride: 'gemini',
      customBaseDir: dir,
      geminiClient: mockGeminiClient
    });

    assert.equal(capturedModel, 'gemini-3.5-transcribe');
    assert.equal(capturedMime, 'audio/webm');
    assert.equal(gemRes.provider, 'gemini');
    assert.equal(gemRes.text, 'Schedule a vet checkup for Friday morning.');

    await assert.rejects(
      () =>
        transcribeAudioWithProvider({
          audioBase64: fakeAudioBase64,
          mimeType: 'text/plain',
          customBaseDir: dir,
          geminiClient: mockGeminiClient
        }),
      /Unsupported audio MIME/
    );

    await withMockServer((req, res) => {
      assert.equal(req.headers.authorization, 'Token test-dg-key');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          results: {
            channels: [{ alternatives: [{ transcript: 'Deepgram transcribed cleanly.' }] }]
          }
        })
      );
    }, async (baseUrl) => {
      process.env.DEEPGRAM_API_KEY = 'test-dg-key';
      process.env.DEEPGRAM_BASE_URL = baseUrl;

      const dgRes = await transcribeAudioWithProvider({
        audioBase64: fakeAudioBase64,
        mimeType: 'audio/wav',
        providerOverride: 'deepgram',
        customBaseDir: dir
      });

      assert.equal(dgRes.provider, 'deepgram');
      assert.equal(dgRes.text, 'Deepgram transcribed cleanly.');
    });
  } finally {
    if (prevDgKey === undefined) delete process.env.DEEPGRAM_API_KEY;
    else process.env.DEEPGRAM_API_KEY = prevDgKey;
    if (prevDgBase === undefined) delete process.env.DEEPGRAM_BASE_URL;
    else process.env.DEEPGRAM_BASE_URL = prevDgBase;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Neural speaking (TTS) formats markdown cleanly and dispatches to Gemini TTS v1beta and ElevenLabs', async () => {
  const dir = createTempDir();
  const prevElKey = process.env.ELEVENLABS_API_KEY;
  const prevElBase = process.env.ELEVENLABS_BASE_URL;

  try {
    const cleaned = prepareTextForSpeech('## Hello!\nSee [guide](https://example.com) and:\n```ts\nconsole.log(1);\n```');
    assert.equal(cleaned.includes('```'), false);
    assert.ok(cleaned.includes('Hello!'));
    assert.ok(cleaned.includes('guide'));

    const fakeWav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ').toString('base64');
    let capturedModel = '';
    let capturedVoice = '';
    let capturedModalities: string[] = [];

    const mockTtsClient: any = {
      models: {
        generateContent: async (req: any) => {
          capturedModel = req.model;
          capturedModalities = req.config?.responseModalities || [];
          capturedVoice = req.config?.speechConfig?.voiceConfig?.prebuiltVoiceConfig?.voiceName || '';
          return {
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'audio/wav', data: fakeWav } }]
                }
              }
            ]
          };
        }
      }
    };

    const ttsRes = await synthesizeSpeechWithProvider({
      text: '**Ready** for your afternoon briefing.',
      voice: 'Zephyr',
      providerOverride: 'gemini',
      customBaseDir: dir,
      ttsGeminiClient: mockTtsClient
    });

    assert.equal(capturedModel, 'gemini-3.8-flash-lite-tts');
    assert.deepEqual(capturedModalities, ['AUDIO']);
    assert.equal(capturedVoice, 'Zephyr');
    assert.equal(ttsRes.mimeType, 'audio/wav');
    assert.equal(ttsRes.audioBase64, fakeWav);

    await withMockServer((req, res) => {
      assert.equal(req.headers['xi-api-key'], 'test-el-key');
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from('ID3-mock-mp3-audio'));
    }, async (baseUrl) => {
      process.env.ELEVENLABS_API_KEY = 'test-el-key';
      process.env.ELEVENLABS_BASE_URL = baseUrl;

      const elRes = await synthesizeSpeechWithProvider({
        text: 'Switched seamlessly to ElevenLabs voice.',
        providerOverride: 'elevenlabs',
        customBaseDir: dir
      });

      assert.equal(elRes.provider, 'elevenlabs');
      assert.equal(elRes.mimeType, 'audio/mpeg');
      assert.equal(Buffer.from(elRes.audioBase64, 'base64').toString('utf8'), 'ID3-mock-mp3-audio');
    });
  } finally {
    if (prevElKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = prevElKey;
    if (prevElBase === undefined) delete process.env.ELEVENLABS_BASE_URL;
    else process.env.ELEVENLABS_BASE_URL = prevElBase;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Snapshot & buffer vision analysis works across Gemini, SVG isolation, and OpenAI multimodal chat attachments', async () => {
  const dir = createTempDir();
  try {
    const pngBase64 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64').toString('base64');

    let sawInlineImage = false;
    const mockGeminiVision: any = {
      models: {
        generateContent: async (req: any) => {
          const parts = req.contents?.[0]?.parts || [];
          sawInlineImage = parts.some((p: any) => p?.inlineData?.mimeType === 'image/png');
          return {
            text: JSON.stringify({
              summary: 'Invoice receipt #4412 from Meadow Vet Clinic totaling $85.00.',
              ocrText: ['Meadow Vet Clinic', 'Total: $85.00'],
              detectedObjects: [{ label: 'paper receipt', confidence: 0.96 }],
              aestheticAndTechnical: {
                visualType: 'photograph',
                dominantColors: ['white', 'slate'],
                compositionNotes: 'Clear overhead snapshot'
              },
              confidenceScore: 0.95
            })
          };
        }
      }
    };

    const snapshotAnalysis = await analyzeImageBuffer({
      base64Data: pngBase64,
      mimeType: 'image/png',
      fileName: 'vet_receipt.png',
      providerOverride: 'gemini',
      customBaseDir: dir,
      aiClient: mockGeminiVision
    });

    assert.equal(sawInlineImage, true);
    assert.ok(snapshotAnalysis.summary.includes('Meadow Vet Clinic'));
    assert.deepEqual(snapshotAnalysis.ocrText, ['Meadow Vet Clinic', 'Total: $85.00']);
    assert.equal(snapshotAnalysis.providerUsed, 'gemini');

    // Verify SVG never sends inlineData binary image payload
    let sawSvgInline = false;
    let sawSvgText = false;
    const mockSvgVision: any = {
      models: {
        generateContent: async (req: any) => {
          const parts = req.contents?.[0]?.parts || [];
          sawSvgInline = parts.some((p: any) => Boolean(p?.inlineData));
          sawSvgText = parts.some((p: any) => typeof p?.text === 'string' && p.text.includes('SVG XML Source'));
          return {
            text: JSON.stringify({
              summary: 'Vector graphic badge.',
              ocrText: [],
              detectedObjects: [],
              aestheticAndTechnical: { visualType: 'diagram', dominantColors: ['blue'], compositionNotes: 'Vector' },
              confidenceScore: 0.9
            })
          };
        }
      }
    };
    await analyzeImageBuffer({
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>'),
      mimeType: 'image/svg+xml',
      fileName: 'badge.svg',
      providerOverride: 'gemini',
      customBaseDir: dir,
      aiClient: mockSvgVision
    });
    assert.equal(sawSvgInline, false);
    assert.equal(sawSvgText, true);

    // Verify OpenAI-compatible engine forwards raster attachments as image_url content blocks
    let receivedOpenAiUserContent: any = null;
    await withMockServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        const userMsg = Array.isArray(body.messages) ? body.messages[body.messages.length - 1] : null;
        receivedOpenAiUserContent = userMsg?.content;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Observed attached snapshot cleanly.' } }]
          })
        );
      });
    }, async (baseUrl) => {
      const openAiRes = await callOpenAiCompatibleEngine('What is in this photo?', 'You are Larua.', {
        localEndpointOverride: baseUrl,
        localModelOverride: 'gpt-4o-mini',
        attachments: [{ name: 'photo.png', mimeType: 'image/png', data: pngBase64 }]
      });
      assert.equal(openAiRes?.text, 'Observed attached snapshot cleanly.');
      assert.ok(Array.isArray(receivedOpenAiUserContent));
      assert.equal(receivedOpenAiUserContent[0].type, 'text');
      assert.equal(receivedOpenAiUserContent[1].type, 'image_url');
      assert.ok(String(receivedOpenAiUserContent[1].image_url.url).startsWith('data:image/png;base64,'));
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
