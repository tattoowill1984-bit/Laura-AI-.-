import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

process.env.NODE_ENV = 'test';

import {
  isValidPdfBuffer,
  extractDocumentAttachment
} from '../document_analyzer';
import { executeGeminiStreamingTurn } from '../swappable_engine';

let stageBinaryAttachment: typeof import('../server').stageBinaryAttachment;
let resolveStagedAttachment: typeof import('../server').resolveStagedAttachment;
let deleteStagedAttachment: typeof import('../server').deleteStagedAttachment;
let clearStagedAttachmentsForTest: typeof import('../server').clearStagedAttachmentsForTest;

function buildMinimalPdfBuffer(text = 'Quarterly Summary 2026'): Buffer {
  const compressed = zlib.deflateSync(Buffer.from(`BT (${text}) Tj ET`, 'latin1'));
  return Buffer.concat([
    Buffer.from(
      '%PDF-1.4\n' +
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
        '2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n' +
        '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n' +
        `4 0 obj << /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
      'latin1'
    ),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')
  ]);
}

describe('File & PDF Sharing Resilience and Recovery', () => {
  before(async () => {
    const srv = await import('../server');
    stageBinaryAttachment = srv.stageBinaryAttachment;
    resolveStagedAttachment = srv.resolveStagedAttachment;
    deleteStagedAttachment = srv.deleteStagedAttachment;
    clearStagedAttachmentsForTest = srv.clearStagedAttachmentsForTest;
  });

  beforeEach(() => {
    clearStagedAttachmentsForTest();
  });

  it('validates PDF magic headers safely including optional leading whitespace', () => {
    assert.equal(isValidPdfBuffer(buildMinimalPdfBuffer()), true);
    assert.equal(isValidPdfBuffer(Buffer.from('  \n%PDF-1.7\n%%EOF', 'latin1')), true);
    assert.equal(isValidPdfBuffer(Buffer.from('not a pdf file at all', 'utf8')), false);
    assert.equal(isValidPdfBuffer(Buffer.alloc(0)), false);
  });

  it('stages raw binary PDFs with MIME normalization, session isolation, size bounds, and cleanup', () => {
    const pdfBuf = buildMinimalPdfBuffer('Staged PDF Content');
    const staged = stageBinaryAttachment({
      name: '../../evil/path/report.pdf',
      mimeType: 'application/octet-stream',
      buffer: pdfBuf,
      sessionScope: 'session_owner_a'
    });

    assert.ok(staged.id.startsWith('stg_'));
    assert.equal(staged.name, 'report.pdf');
    assert.equal(staged.mimeType, 'application/pdf');
    assert.equal(staged.sizeBytes, pdfBuf.length);

    // Same session can resolve it
    const resolved = resolveStagedAttachment(staged.id, 'session_owner_a');
    assert.ok(resolved);
    assert.equal(resolved.buffer.equals(pdfBuf), true);

    // Different session cannot steal it
    assert.equal(resolveStagedAttachment(staged.id, 'session_other_b'), null);

    // Extraction from staged buffer succeeds
    const extracted = extractDocumentAttachment({
      name: resolved.name,
      mimeType: resolved.mimeType,
      dataBase64: resolved.buffer.toString('base64'),
      size: resolved.sizeBytes
    });
    assert.equal(extracted.kind, 'pdf');
    assert.equal(extracted.textExtracted, true);
    assert.ok(extracted.extractedText.includes('Staged PDF Content'));

    // Cleanup removes staged item
    assert.equal(deleteStagedAttachment(staged.id, 'session_other_b'), false);
    assert.equal(deleteStagedAttachment(staged.id, 'session_owner_a'), true);
    assert.equal(resolveStagedAttachment(staged.id, 'session_owner_a'), null);

    // Empty and oversized files are rejected
    assert.throws(
      () => stageBinaryAttachment({ name: 'empty.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0), sessionScope: 's' }),
      /empty/i
    );
    assert.throws(
      () => stageBinaryAttachment({ name: 'huge.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(13 * 1024 * 1024), sessionScope: 's' }),
      /12 MB/i
    );
  });

  it('retries the SAME Gemini model with extracted text when inlineData triggers HTTP 400 INVALID_ARGUMENT', async () => {
    const calls: Array<{ model: string; hasInline: boolean; texts: string[] }> = [];
    const fakeAi: any = {
      models: {
        generateContentStream: async (req: any) => {
          const parts = req?.contents?.[0]?.parts || [];
          const hasInline = parts.some((p: any) => Boolean(p?.inlineData?.data));
          const texts = parts.filter((p: any) => typeof p?.text === 'string').map((p: any) => p.text);
          calls.push({ model: req.model, hasInline, texts });

          if (hasInline) {
            const err: any = new Error(
              'HTTP 400: { "error": { "code": 400, "message": "Unable to process input: the file or media data is empty, corrupted, or malformed.", "status": "INVALID_ARGUMENT" } }'
            );
            err.status = 400;
            throw err;
          }

          return (async function* () {
            yield { text: 'Extracted summary of your PDF.' };
          })();
        }
      }
    };

    const result = await executeGeminiStreamingTurn({
      ai: fakeAi,
      candidateModels: ['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-3.5-flash'],
      baseContents: [
        {
          role: 'user',
          parts: [
            { text: 'Summarize this PDF' },
            { inlineData: { mimeType: 'application/pdf', data: buildMinimalPdfBuffer().toString('base64') } },
            { text: 'Extracted PDF text: Quarterly Summary 2026' }
          ]
        }
      ],
      systemInstruction: 'Be helpful.',
      temperature: 0.2,
      thinkingLevel: 'LOW' as any,
      isSearchInquiry: false,
      tools: [],
      promptStrategyName: 'test',
      specialistName: 'Document Analyst',
      executeTool: async () => ({ success: false, error: 'none' }),
      recordQuotaCooldownOnExhaustion: false
    });

    assert.equal(result.streamedSuccessfully, true);
    assert.equal(result.successfulEngine, 'gemini-3.5-flash-lite');
    assert.equal(result.accumulatedResponseText, 'Extracted summary of your PDF.');
    // Primary model called twice (first with inlineData -> 400, second stripped -> success); NO cascade to hydrogen/3.5-flash!
    assert.equal(calls.length, 2);
    assert.equal(calls[0].model, 'gemini-3.5-flash-lite');
    assert.equal(calls[0].hasInline, true);
    assert.equal(calls[1].model, 'gemini-3.5-flash-lite');
    assert.equal(calls[1].hasInline, false);
    assert.ok(calls[1].texts.some((t) => t.includes('Quarterly Summary 2026')));
  });

  it('keeps ChatInput file picker outside <form> using native label and disables Vite file watching in server.ts', () => {
    const chatInputSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatInput.tsx'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');

    const inputIdx = chatInputSrc.indexOf('id={fileInputId}');
    const formIdx = chatInputSrc.indexOf('<form\n        onSubmit={handleSubmit}');
    assert.ok(inputIdx > 0 && formIdx > inputIdx, 'Expected file input to live outside <form>');
    assert.ok(chatInputSrc.includes('<label\n              htmlFor={fileInputId}'), 'Expected native <label htmlFor> picker trigger');
    assert.ok(chatInputSrc.includes('/api/files/stage'), 'Expected ChatInput to use binary staging endpoint');
    assert.ok(chatInputSrc.includes('savePendingAttachmentsDraft'), 'Expected IndexedDB pending attachment persistence');

    assert.ok(serverSrc.includes('watch: null'), 'Expected Vite watch: null in server.ts middleware');
    assert.ok(serverSrc.includes("entity.too.large"), 'Expected explicit HTTP 413 JSON error handling');
    assert.equal(serverSrc.includes("status: 'recovered'"), false, 'Must not mask body-parser/upload errors as HTTP 200 recovered');
  });

  it('configures installable Android PWA manifest, PNG icons, and Web Share Target service worker handler', () => {
    const manifestPath = path.join(process.cwd(), 'public/manifest.webmanifest');
    const swSrc = fs.readFileSync(path.join(process.cwd(), 'public/sw.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.id, '/');
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');
    assert.ok(manifest.short_name && manifest.short_name.length <= 12);
    assert.equal(manifest.share_target?.action, '/share-target');
    assert.equal(manifest.share_target?.method, 'POST');
    assert.equal(manifest.share_target?.enctype, 'multipart/form-data');
    assert.ok(Array.isArray(manifest.share_target?.params?.files));

    // Verify real PNG magic signatures & distinct any vs maskable icons
    const hasAny192 = manifest.icons.some((i: any) => i.sizes === '192x192' && i.purpose === 'any');
    const hasAny512 = manifest.icons.some((i: any) => i.sizes === '512x512' && i.purpose === 'any');
    const hasMaskable512 = manifest.icons.some((i: any) => i.sizes === '512x512' && i.purpose === 'maskable');
    assert.equal(hasAny192, true);
    assert.equal(hasAny512, true);
    assert.equal(hasMaskable512, true);

    for (const iconFile of ['public/pwa-192x192.png', 'public/pwa-512x512.png', 'public/pwa-maskable-512x512.png', 'public/apple-touch-icon.png']) {
      const buf = fs.readFileSync(path.join(process.cwd(), iconFile));
      assert.deepEqual(Array.from(buf.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], `Invalid PNG header for ${iconFile}`);
    }

    assert.ok(indexHtml.includes('rel="manifest" href="/manifest.webmanifest"'));
    assert.ok(indexHtml.includes('rel="apple-touch-icon" href="/apple-touch-icon.png"'));
    assert.ok(swSrc.includes("url.pathname !== '/share-target'"));
    assert.ok(swSrc.includes("larua_pending_attachments_v1"));
    assert.ok(swSrc.includes("addEventListener('push'"));
    assert.ok(swSrc.includes("addEventListener('notificationclick'"));
  });
});
