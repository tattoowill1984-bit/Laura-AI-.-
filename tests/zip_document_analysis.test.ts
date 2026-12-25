import assert from 'node:assert/strict';
import { test } from 'node:test';
import zlib from 'node:zlib';

import {
  extractDocumentAttachment,
  extractZipArchiveText,
  isZipBuffer
} from '../document_analyzer.js';

interface TestZipFile {
  name: string;
  content: Buffer | string;
  method?: 0 | 8;
  gpFlags?: number;
  useDataDescriptor?: boolean;
  overrideUncompressedSize?: number;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files: TestZipFile[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const raw = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, 'utf8');
    const method = file.method ?? 8;
    const compressed = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(file.name, 'utf8');
    const sum = crc32(raw);
    const gpFlags = (file.gpFlags ?? 0) | (file.useDataDescriptor ? 0x08 : 0);
    const uncompSize = file.overrideUncompressedSize ?? raw.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(gpFlags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(file.useDataDescriptor ? 0 : sum, 14);
    lfh.writeUInt32LE(file.useDataDescriptor ? 0 : compressed.length, 18);
    lfh.writeUInt32LE(file.useDataDescriptor ? 0 : uncompSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const dd = file.useDataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (file.useDataDescriptor) {
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(sum, 4);
      dd.writeUInt32LE(compressed.length, 8);
      dd.writeUInt32LE(uncompSize, 12);
    }

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(gpFlags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(sum, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncompSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, compressed, dd);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length + dd.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('extractDocumentAttachment extracts ZIP text, code, and nested DOCX while listing nested ZIPs', () => {
  const nestedDocx = buildZip([
    {
      name: 'word/document.xml',
      content: '<w:document><w:body><w:p><w:r><w:t>Hello from inside zipped DOCX</w:t></w:r></w:p></w:body></w:document>',
      method: 8
    }
  ]);

  const archive = buildZip([
    { name: 'notes/readme.md', content: '# Project Notes\nLarua reads ZIP archives.', method: 0 },
    { name: 'src/helper.ts', content: 'export const answer = 42;\n', method: 8 },
    { name: 'docs/report.docx', content: nestedDocx, method: 8 },
    { name: '__MACOSX/._readme.md', content: 'mac metadata noise', method: 0 },
    { name: 'sub/inner.zip', content: buildZip([{ name: 'a.txt', content: 'hidden' }]), method: 0 }
  ]);

  assert.equal(isZipBuffer(archive), true);

  const result = extractDocumentAttachment({
    name: 'bundle.zip',
    mimeType: 'application/zip',
    dataBase64: archive.toString('base64')
  });

  assert.equal(result.kind, 'zip');
  assert.equal(result.textExtracted, true);
  assert.equal(result.metadata.zipExtractedFiles, 3);
  assert.equal(result.metadata.zipSkippedEntries, 1);
  assert.match(result.extractedText, /Larua reads ZIP archives\./);
  assert.match(result.extractedText, /export const answer = 42;/);
  assert.match(result.extractedText, /Hello from inside zipped DOCX/);
  assert.match(result.extractedText, /nested archive not recursively unpacked/);
  assert.doesNotMatch(result.extractedText, /mac metadata noise/);
  assert.match(result.isolationBlock, /NIGHTWATCH_UNTRUSTED_DATA/);
});

test('extractZipArchiveText reads data-descriptor ZIP entries accurately via Central Directory', () => {
  const archive = buildZip([
    {
      name: 'summary.txt',
      content: 'Data descriptor payload verified cleanly!',
      method: 8,
      useDataDescriptor: true
    }
  ]);

  const extracted = extractZipArchiveText(archive);
  assert.equal(extracted.extractedFiles, 1);
  assert.match(extracted.text, /Data descriptor payload verified cleanly!/);
});

test('ZIP extraction enforces zip-slip, sensitive-file, encryption, and zip-bomb guards', () => {
  const archive = buildZip([
    { name: '../escape.txt', content: 'evil traversal', method: 0 },
    { name: '/etc/passwd', content: 'root:x:0:0', method: 0 },
    { name: '.env', content: 'API_KEY=supersecretvalue123', method: 0 },
    { name: '.env.example', content: 'API_KEY=your_key_here', method: 0 },
    { name: 'locked.txt', content: 'secret', method: 0, gpFlags: 0x01 },
    { name: 'bomb.txt', content: 'A'.repeat(100), method: 8, overrideUncompressedSize: 2_000_000 }
  ]);

  const res = extractDocumentAttachment({
    name: 'untrusted.bin',
    mimeType: 'application/octet-stream',
    dataBase64: archive.toString('base64')
  });

  // Detected as zip strictly by PK magic bytes even without .zip extension or MIME
  assert.equal(res.kind, 'zip');
  assert.equal(res.metadata.zipExtractedFiles, 1);
  assert.match(res.extractedText, /API_KEY=your_key_here/);
  assert.doesNotMatch(res.extractedText, /supersecretvalue123/);
  assert.doesNotMatch(res.extractedText, /evil traversal/);
  assert.doesNotMatch(res.extractedText, /root:x:0:0/);
  assert.match(res.extractedText, /unsafe path traversal/);
  assert.match(res.extractedText, /sensitive credential file/);
  assert.match(res.extractedText, /password-protected\/encrypted/);
  assert.match(res.extractedText, /zip-bomb guard/);
});
