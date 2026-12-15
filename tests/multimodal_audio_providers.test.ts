import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getCapabilityRegistryStatus,
  saveCapabilityPreferences,
  transcribeAudioWithProvider,
  synthesizeSpeechWithProvider,
  prepareTextForSpeech
} from '../capability_providers.js';
import { analyzeImageBuffer } from '../visual_multimodal_engine.js';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'larua-mm-test-'));
}

test('Capability registry persists safe Gemini preferences without exposing API keys', () => {
  const dir = createTempDir();
  try {
    const saved = saveCapabilityPreferences(
      {
        providers: {
          vision: 'gemini',
          stt: 'gemini',
          tts: 'gemini'
        },
        ttsVoice: 'Zephyr',
        ttsModel: 'gemini-3.8-flash-tts'
      },
      dir
    );

    assert.equal(saved.providers.vision, 'gemini');
    assert.equal(saved.providers.stt, 'gemini');
    assert.equal(saved.providers.tts, 'gemini');
    assert.equal(saved.ttsVoice, 'Zephyr');
    assert.equal(saved.ttsModel, 'gemini-3.8-flash-tts');

    const status = getCapabilityRegistryStatus(dir);
    assert.equal(status.preferences.ttsVoice, 'Zephyr');
    assert.ok(
      status.providers.some(
        (p) => p.id === 'gemini' && p.capabilities.includes('tts') && p.capabilities.includes('stt') && p.capabilities.includes('vision')
      )
    );

    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes('sk-'), false);

    assert.throws(
      () => saveCapabilityPreferences({ providers: { tts: 'elevenlabs' as any } }, dir),
      /Unsupported provider ID/
    );
    assert.throws(
      () => saveCapabilityPreferences({ ttsVoice: 'InvalidVoice' }, dir),
      /Invalid voice/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Neural listening (STT) validates audio MIME and dispatches to Gemini 3.5 Transcribe', async () => {
  const dir = createTempDir();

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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Neural speaking (TTS) formats markdown cleanly and dispatches to Gemini TTS v1beta', async () => {
  const dir = createTempDir();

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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Snapshot & buffer vision analysis works cleanly with Gemini raster and SVG isolation', async () => {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
