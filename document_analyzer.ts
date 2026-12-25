import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { isolateUntrusted } from './nightwatch/isolation.js';
import { screenUntrustedDataQuietly } from './nightwatch/self_protect.js';

export type AnalyzedDocumentKind =
  | 'pdf'
  | 'docx'
  | 'zip'
  | 'text'
  | 'structured_data'
  | 'code'
  | 'svg'
  | 'image'
  | 'audio'
  | 'video'
  | 'binary';

export interface ExtractedDocumentMetadata {
  pageCount?: number;
  encrypted?: boolean;
  isScannedLikely?: boolean;
  lineCount?: number;
  wordCount?: number;
  headers?: string[];
  rowCount?: number;
  jsonTopKeys?: string[];
  documentTitle?: string;
  zipEntryCount?: number;
  zipExtractedFiles?: number;
  zipSkippedEntries?: number;
  note?: string;
}

export interface ExtractedDocumentResult {
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  kind: AnalyzedDocumentKind;
  textExtracted: boolean;
  extractedText: string;
  truncated: boolean;
  originalCharCount: number;
  metadata: ExtractedDocumentMetadata;
  isolationBlock: string;
}

const DEFAULT_MAX_EXTRACTED_CHARS = 28_000;
const MAX_PDF_INFLATE_BYTES = 4 * 1024 * 1024;
const MAX_PDF_STREAMS = 240;
const MAX_ZIP_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_ZIP_TOTAL_EXTRACTED_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 128;
const MAX_ZIP_COMPRESSION_RATIO = 200;
const MAX_ZIP_ENTRY_PREVIEW_CHARS = 8_000;

const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/bmp'
]);

export function isSafeRasterImageMime(mimeType: string): boolean {
  return SAFE_RASTER_IMAGE_MIMES.has(String(mimeType || '').split(';')[0].trim().toLowerCase());
}

export function isValidPdfBuffer(buf: Buffer): boolean {
  if (!buf || buf.length < 5) return false;
  // Allow optional leading whitespace / BOM before %PDF- (some generators prepend bytes within first 1024 bytes per PDF spec)
  const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

export function isProbablyBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  // Known binary file magic signatures
  if (buf.length >= 4) {
    // ELF, MZ/PE, PDF, ZIP/DOCX, PNG, GIF, SQLite
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
    if (buf[0] === 0x4d && buf[1] === 0x5a) return true;
    if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return true;
    if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) return true;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return true;
  }

  const sampleLen = Math.min(buf.length, 4096);
  let controlCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if ((b < 0x09 || (b > 0x0d && b < 0x20)) && b !== 0x1b) {
      controlCount++;
    }
  }
  return controlCount / sampleLen > 0.12;
}

function decodePdfStringLiteral(raw: string): string {
  // Strip outer parentheses if present
  const inner = raw.startsWith('(') && raw.endsWith(')') ? raw.slice(1, -1) : raw;
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i++;
    if (i >= inner.length) break;
    const esc = inner[i];
    switch (esc) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case '(':
      case ')':
      case '\\':
        out += esc;
        break;
      case '\r':
        if (inner[i + 1] === '\n') i++;
        break;
      case '\n':
        break;
      default:
        if (/[0-7]/.test(esc)) {
          let oct = esc;
          if (i + 1 < inner.length && /[0-7]/.test(inner[i + 1])) {
            oct += inner[++i];
            if (i + 1 < inner.length && /[0-7]/.test(inner[i + 1])) {
              oct += inner[++i];
            }
          }
          const code = parseInt(oct, 8);
          if (code >= 0x20 || code === 0x0a || code === 0x09) {
            out += String.fromCharCode(code);
          }
        } else {
          out += esc;
        }
        break;
    }
  }
  return out;
}

function decodePdfHexString(hexRaw: string): string {
  const clean = hexRaw.replace(/[^0-9a-fA-F]/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? clean + '0' : clean;
  const bytes = Buffer.from(padded, 'hex');
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // UTF-16BE
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      if (code >= 0x20 || code === 0x0a || code === 0x09) {
        out += String.fromCharCode(code);
      }
    }
    return out;
  }
  return bytes.toString('latin1').replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\u00ff]/g, '');
}

function extractTextTokensFromPdfContentStream(streamText: string): string[] {
  const chunks: string[] = [];
  // Prefer BT ... ET blocks, or scan whole content stream if operators appear directly
  const btBlocks = streamText.match(/BT[\s\S]*?ET/g);
  const targets = btBlocks && btBlocks.length > 0 ? btBlocks : [streamText];

  for (const block of targets) {
    const lineParts: string[] = [];
    // Match TJ arrays [(...) -20 (...)] TJ or single literal/hex strings followed by Tj / ' / "
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === '(') {
        // Scan balanced parentheses respecting escapes
        let depth = 1;
        const start = i;
        i++;
        while (i < block.length && depth > 0) {
          if (block[i] === '\\') {
            i += 2;
            continue;
          }
          if (block[i] === '(') depth++;
          else if (block[i] === ')') depth--;
          i++;
        }
        const literal = block.slice(start, i);
        // Confirm it's followed relatively closely by text/array operator or inside TJ array
        const decoded = decodePdfStringLiteral(literal);
        if (decoded.trim().length > 0 || decoded === ' ') {
          lineParts.push(decoded);
        }
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end !== -1 && end - i < 2048) {
          const innerHex = block.slice(i + 1, end);
          // Only decode hex strings followed by Tj, TJ context
          const lookAhead = block.slice(end + 1, end + 16);
          if (/^\s*(Tj|'|")|^\s*[\]\-\d.]/.test(lookAhead)) {
            const decoded = decodePdfHexString(innerHex);
            if (decoded.trim().length > 0) {
              lineParts.push(decoded);
            }
          }
          i = end + 1;
          continue;
        }
      }
      if (ch === 'T' && (block[i + 1] === 'd' || block[i + 1] === 'D' || block[i + 1] === '*')) {
        if (lineParts.length > 0 && !lineParts[lineParts.length - 1].endsWith('\n')) {
          lineParts.push(' ');
        }
      }
      i++;
    }

    const joined = lineParts.join('').replace(/[ \t]{2,}/g, ' ').trim();
    // Filter noise from non-text binary streams if BT wasn't matched cleanly
    if (joined && (btBlocks !== null || /[a-zA-Z0-9]{2,}/.test(joined))) {
      chunks.push(joined);
    }
  }
  return chunks;
}

export function extractPdfText(buf: Buffer): {
  text: string;
  pageCount: number;
  encrypted: boolean;
  isScannedLikely: boolean;
  title?: string;
} {
  const latin = buf.toString('latin1');
  const encrypted = /\/Encrypt\b/.test(latin);
  const pageMatches = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  const pagesCountMatch = latin.match(/\/Type\s*\/Pages\b[\s\S]{0,120}?\/Count\s+(\d+)/);
  const parsedCount = pagesCountMatch?.[1] ? parseInt(pagesCountMatch[1], 10) : 0;
  const pageCount = Math.max(pageMatches ? pageMatches.length : 0, Number.isFinite(parsedCount) ? parsedCount : 0, 1);

  let title: string | undefined;
  const titleMatch = latin.match(/\/Title\s*\(([^()\\]{1,200})\)/);
  if (titleMatch?.[1]) {
    title = titleMatch[1].trim();
  }

  const collected: string[] = [];
  let searchIdx = 0;
  let streamCount = 0;

  while (streamCount < MAX_PDF_STREAMS) {
    const streamTokenIdx = latin.indexOf('stream', searchIdx);
    if (streamTokenIdx === -1) break;

    // Ensure token boundary before 'stream'
    const prevCh = streamTokenIdx > 0 ? latin[streamTokenIdx - 1] : '\n';
    if (!/[\s>\]\)]/.test(prevCh)) {
      searchIdx = streamTokenIdx + 6;
      continue;
    }

    let dataStart = streamTokenIdx + 6;
    if (latin[dataStart] === '\r' && latin[dataStart + 1] === '\n') {
      dataStart += 2;
    } else if (latin[dataStart] === '\n' || latin[dataStart] === '\r') {
      dataStart += 1;
    } else {
      searchIdx = streamTokenIdx + 6;
      continue;
    }

    const endStreamIdx = latin.indexOf('endstream', dataStart);
    if (endStreamIdx === -1) break;

    streamCount++;
    const dictSlice = latin.slice(Math.max(0, streamTokenIdx - 512), streamTokenIdx);
    let dataEnd = endStreamIdx;
    if (latin[dataEnd - 1] === '\n') dataEnd--;
    if (latin[dataEnd - 1] === '\r') dataEnd--;

    if (dataEnd > dataStart && dataEnd <= buf.length) {
      const rawStream = buf.subarray(dataStart, dataEnd);
      const isFlate = /\/FlateDecode\b|\/Fl\b/.test(dictSlice);
      const isImage = /\/Subtype\s*\/Image\b/.test(dictSlice);

      if (!isImage) {
        let decodedStream: string | null = null;
        if (isFlate) {
          try {
            const inflated = zlib.inflateSync(rawStream, { maxOutputLength: MAX_PDF_INFLATE_BYTES });
            decodedStream = inflated.toString('latin1');
          } catch {
            try {
              const inflatedRaw = zlib.inflateRawSync(rawStream, { maxOutputLength: MAX_PDF_INFLATE_BYTES });
              decodedStream = inflatedRaw.toString('latin1');
            } catch {
              decodedStream = null;
            }
          }
        } else {
          decodedStream = rawStream.toString('latin1');
        }

        if (decodedStream && (decodedStream.includes('BT') || /\)\s*(Tj|'|")|\]\s*TJ/.test(decodedStream))) {
          const textChunks = extractTextTokensFromPdfContentStream(decodedStream);
          for (const chunk of textChunks) {
            if (chunk.length > 0) collected.push(chunk);
          }
        }
      }
    }

    searchIdx = endStreamIdx + 9;
  }

  const combined = collected
    .join('\n')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const isScannedLikely = !encrypted && combined.length < 24 && /\/Subtype\s*\/Image\b/.test(latin);
  return {
    text: combined,
    pageCount,
    encrypted,
    isScannedLikely,
    title
  };
}

interface ParsedZipEntry {
  name: string;
  gpFlags: number;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  dataStart: number;
  dataEnd: number;
}

export function isZipBuffer(buf: Buffer): boolean {
  if (!buf || buf.length < 4) return false;
  return (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) ||
      (buf[2] === 0x05 && buf[3] === 0x06) ||
      (buf[2] === 0x07 && buf[3] === 0x08))
  );
}

function isSafeZipEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes('\0')) return false;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(entryName)) return false;
  const normalized = entryName.replace(/\\/g, '/');
  const segments = normalized.split('/');
  return !segments.some((seg) => seg === '..');
}

function isSensitiveZipEntry(entryName: string): boolean {
  const base = entryName.split('/').pop()?.toLowerCase() || '';
  if (!base) return false;
  if (base === '.env.example' || base === '.env.sample' || base === '.env.template') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore)$/i.test(base)) return true;
  if (base === 'id_rsa' || base === 'id_ed25519' || base === 'id_ecdsa' || base === '.npmrc' || base === '.netrc') {
    return true;
  }
  return false;
}

function readZipEntries(buf: Buffer): { entries: ParsedZipEntry[]; truncatedEntries: boolean } {
  const entries: ParsedZipEntry[] = [];
  let truncatedEntries = false;

  // Prefer End of Central Directory (PK\x05\x06) so data-descriptor ZIPs have exact sizes
  const minEocdOffset = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocdOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset !== -1 && eocdOffset + 22 <= buf.length) {
    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);

    if (cdOffset + cdSize <= buf.length) {
      let ptr = cdOffset;
      let count = 0;
      while (ptr + 46 <= buf.length && ptr < cdOffset + cdSize && count < totalEntries) {
        if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
        if (entries.length >= MAX_ZIP_ENTRIES) {
          truncatedEntries = true;
          break;
        }
        const gpFlags = buf.readUInt16LE(ptr + 8);
        const compressionMethod = buf.readUInt16LE(ptr + 10);
        const compressedSize = buf.readUInt32LE(ptr + 20);
        const uncompressedSize = buf.readUInt32LE(ptr + 24);
        const nameLen = buf.readUInt16LE(ptr + 28);
        const extraLen = buf.readUInt16LE(ptr + 30);
        const commentLen = buf.readUInt16LE(ptr + 32);
        const localHeaderOffset = buf.readUInt32LE(ptr + 42);

        const cdNameStart = ptr + 46;
        const cdNameEnd = cdNameStart + nameLen;
        if (cdNameEnd > buf.length) break;
        const name = buf.subarray(cdNameStart, cdNameEnd).toString('utf8');

        let dataStart = -1;
        let dataEnd = -1;
        if (localHeaderOffset + 30 <= buf.length && buf.readUInt32LE(localHeaderOffset) === 0x04034b50) {
          const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
          const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
          dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
          dataEnd = dataStart + compressedSize;
        }

        if (dataStart >= 0 && dataEnd >= dataStart && dataEnd <= buf.length) {
          entries.push({
            name,
            gpFlags,
            compressionMethod,
            compressedSize,
            uncompressedSize,
            dataStart,
            dataEnd
          });
        }

        ptr = cdNameEnd + extraLen + commentLen;
        count++;
      }

      if (entries.length > 0 || totalEntries === 0) {
        return { entries, truncatedEntries };
      }
    }
  }

  // Fallback: scan Local File Headers (PK\x03\x04) sequentially
  let offset = 0;
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break;
    if (entries.length >= MAX_ZIP_ENTRIES) {
      truncatedEntries = true;
      break;
    }
    const gpFlags = buf.readUInt16LE(offset + 6);
    const compressionMethod = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const uncompressedSize = buf.readUInt32LE(offset + 22);
    const fileNameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);

    const nameStart = offset + 30;
    const nameEnd = nameStart + fileNameLen;
    const dataStart = nameEnd + extraLen;
    if (nameEnd > buf.length || dataStart > buf.length) break;

    const entryName = buf.subarray(nameStart, nameEnd).toString('utf8');
    let actualCompressedSize = compressedSize;
    if (actualCompressedSize === 0 && (gpFlags & 0x08) !== 0) {
      const nextSig = buf.indexOf(Buffer.from([0x50, 0x4b]), dataStart);
      if (nextSig !== -1) {
        actualCompressedSize = Math.max(0, nextSig - dataStart);
      }
    }

    const dataEnd = dataStart + actualCompressedSize;
    if (dataEnd > buf.length || actualCompressedSize > MAX_ZIP_ENTRY_BYTES * 2) break;

    entries.push({
      name: entryName,
      gpFlags,
      compressionMethod,
      compressedSize: actualCompressedSize,
      uncompressedSize,
      dataStart,
      dataEnd
    });

    offset = dataEnd;
    if ((gpFlags & 0x08) !== 0) {
      if (offset + 4 <= buf.length && buf.readUInt32LE(offset) === 0x08074b50) {
        offset += 16;
      } else if (offset + 12 <= buf.length) {
        offset += 12;
      }
    }
  }

  return { entries, truncatedEntries };
}

function inflateZipEntry(
  buf: Buffer,
  entry: ParsedZipEntry,
  maxBytes: number
): { ok: boolean; data?: Buffer; reason?: string } {
  if ((entry.gpFlags & 0x01) !== 0) {
    return { ok: false, reason: 'encrypted' };
  }
  const effectiveMax = Math.min(maxBytes, MAX_ZIP_ENTRY_BYTES);
  if (entry.uncompressedSize > effectiveMax) {
    return { ok: false, reason: `exceeds ${effectiveMax} byte entry limit` };
  }
  if (entry.compressedSize > effectiveMax * 2) {
    return { ok: false, reason: 'compressed entry too large' };
  }
  if (
    entry.compressedSize > 0 &&
    entry.uncompressedSize > 256 * 1024 &&
    entry.uncompressedSize / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO
  ) {
    return { ok: false, reason: 'suspicious compression ratio (zip-bomb guard)' };
  }
  const slice = buf.subarray(entry.dataStart, entry.dataEnd);
  try {
    if (entry.compressionMethod === 0) {
      if (slice.length > effectiveMax) {
        return { ok: false, reason: `exceeds ${effectiveMax} byte entry limit` };
      }
      return { ok: true, data: slice };
    }
    if (entry.compressionMethod === 8) {
      const inflated = zlib.inflateRawSync(slice, { maxOutputLength: effectiveMax });
      return { ok: true, data: inflated };
    }
    return { ok: false, reason: `unsupported compression method ${entry.compressionMethod}` };
  } catch {
    return { ok: false, reason: 'decompress failed or exceeded safety limit' };
  }
}

export function extractZipArchiveText(
  buf: Buffer,
  options: { maxChars?: number } = {}
): {
  text: string;
  entryCount: number;
  extractedFiles: number;
  skippedEntries: number;
  note?: string;
} {
  const maxChars = options.maxChars ?? DEFAULT_MAX_EXTRACTED_CHARS;
  const { entries, truncatedEntries } = readZipEntries(buf);
  if (entries.length === 0) {
    return {
      text: '',
      entryCount: 0,
      extractedFiles: 0,
      skippedEntries: 0,
      note: 'ZIP archive appears empty, corrupted, or uses an unsupported ZIP64/encrypted directory.'
    };
  }

  const manifestLines: string[] = [];
  const extractedSections: string[] = [];
  let totalDecompressedBytes = 0;
  let extractedCharsUsed = 0;
  let extractedFiles = 0;
  let skippedEntries = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/\\/g, '/');
    if (cleanName.endsWith('/') || cleanName.startsWith('__MACOSX/')) {
      continue;
    }
    if (!isSafeZipEntryPath(entry.name)) {
      skippedEntries++;
      manifestLines.push(`- ${cleanName} [skipped: unsafe path traversal]`);
      continue;
    }
    if (isSensitiveZipEntry(cleanName)) {
      skippedEntries++;
      manifestLines.push(`- ${cleanName} (${entry.uncompressedSize} bytes) [skipped: sensitive credential file]`);
      continue;
    }
    const lower = cleanName.toLowerCase();
    if (lower.endsWith('.zip') || lower.endsWith('.tar') || lower.endsWith('.gz') || lower.endsWith('.7z') || lower.endsWith('.rar')) {
      skippedEntries++;
      manifestLines.push(`- ${cleanName} (${entry.uncompressedSize} bytes) [listed: nested archive not recursively unpacked]`);
      continue;
    }
    if ((entry.gpFlags & 0x01) !== 0) {
      skippedEntries++;
      manifestLines.push(`- ${cleanName} (${entry.uncompressedSize} bytes) [skipped: password-protected/encrypted]`);
      continue;
    }

    const remainingTotalBytes = MAX_ZIP_TOTAL_EXTRACTED_BYTES - totalDecompressedBytes;
    if (remainingTotalBytes <= 0) {
      skippedEntries++;
      manifestLines.push(`- ${cleanName} (${entry.uncompressedSize} bytes) [skipped: archive extraction byte limit reached]`);
      continue;
    }

    const remainingTextChars = maxChars - extractedCharsUsed;
    if (remainingTextChars < 200) {
      skippedEntries++;
      manifestLines.push(`- ${cleanName} (${entry.uncompressedSize} bytes) [listed: text budget reached]`);
      continue;
    }

    const inflated = inflateZipEntry(buf, entry, remainingTotalBytes);
    if (!inflated.ok || !inflated.data) {
      skippedEntries++;
      manifestLines.push(`- ${cleanName} (${entry.uncompressedSize} bytes) [skipped: ${inflated.reason || 'decompress failed'}]`);
      continue;
    }

    totalDecompressedBytes += inflated.data.length;
    let entryText = '';

    if (lower.endsWith('.docx')) {
      const nestedDocx = extractDocxText(inflated.data);
      entryText = nestedDocx.text;
      if (!entryText) {
        skippedEntries++;
        manifestLines.push(`- ${cleanName} (${inflated.data.length} bytes) [docx: no readable body text]`);
        continue;
      }
    } else if (lower.endsWith('.pdf')) {
      const nestedPdf = extractPdfText(inflated.data);
      if (nestedPdf.encrypted) {
        skippedEntries++;
        manifestLines.push(`- ${cleanName} (${inflated.data.length} bytes) [skipped: encrypted PDF]`);
        continue;
      }
      entryText = nestedPdf.text;
      if (!entryText) {
        skippedEntries++;
        manifestLines.push(`- ${cleanName} (${inflated.data.length} bytes) [pdf: no embedded text layer]`);
        continue;
      }
    } else if (isProbablyBinaryBuffer(inflated.data)) {
      skippedEntries++;
      manifestLines.push(`- ${cleanName} (${inflated.data.length} bytes) [binary: raw text skipped]`);
      continue;
    } else {
      entryText = inflated.data.toString('utf8').replace(/\0/g, '').trim();
    }

    if (!entryText) {
      manifestLines.push(`- ${cleanName} (${inflated.data.length} bytes) [empty text file]`);
      continue;
    }

    const entryCap = Math.min(MAX_ZIP_ENTRY_PREVIEW_CHARS, remainingTextChars);
    const entryTruncated = entryText.length > entryCap;
    const bounded = entryTruncated
      ? `${entryText.slice(0, entryCap)}\n...[TRUNCATED ${entryText.length - entryCap} chars]`
      : entryText;

    extractedFiles++;
    extractedCharsUsed += bounded.length;
    manifestLines.push(`- ${cleanName} (${inflated.data.length} bytes) [extracted${entryTruncated ? ', truncated' : ''}]`);
    extractedSections.push(`=== ZIP ENTRY: ${cleanName} ===\n${bounded}`);
  }

  const realFileCount = manifestLines.length;
  const manifestHeader = [
    `ZIP Archive Contents (${realFileCount} file(s)${truncatedEntries ? `, capped at ${MAX_ZIP_ENTRIES} entries` : ''}, ${extractedFiles} extracted, ${skippedEntries} skipped/listed):`,
    ...manifestLines
  ].join('\n');

  const combined =
    extractedSections.length > 0
      ? `${manifestHeader}\n\n${extractedSections.join('\n\n')}`
      : manifestHeader;

  const notes: string[] = [];
  if (truncatedEntries) notes.push(`Archive exceeded ${MAX_ZIP_ENTRIES} entry limit; remaining entries omitted.`);
  if (extractedFiles === 0 && skippedEntries > 0) {
    notes.push('No readable UTF-8, DOCX, or PDF entries could be extracted from this archive.');
  }

  return {
    text: combined,
    entryCount: realFileCount,
    extractedFiles,
    skippedEntries,
    note: notes.length > 0 ? notes.join(' ') : undefined
  };
}

export function extractDocxText(buf: Buffer): {
  text: string;
  note?: string;
} {
  // Parse ZIP entries (Central Directory first, Local File Header fallback) and extract Word XML
  const { entries } = readZipEntries(buf);
  const xmlFragments: Array<{ name: string; xml: string }> = [];

  for (const entry of entries) {
    const isWordXml =
      entry.name === 'word/document.xml' ||
      /^word\/(?:header|footer)\d*\.xml$/.test(entry.name) ||
      entry.name === 'word/footnotes.xml';

    if (!isWordXml) continue;
    const inflated = inflateZipEntry(buf, entry, MAX_ZIP_ENTRY_BYTES);
    if (inflated.ok && inflated.data) {
      xmlFragments.push({ name: entry.name, xml: inflated.data.toString('utf8') });
    }
  }

  if (xmlFragments.length === 0) {
    return {
      text: '',
      note: 'DOCX archive did not contain a readable word/document.xml body (or uses encryption).'
    };
  }

  // Order document.xml first
  xmlFragments.sort((a, b) => {
    if (a.name === 'word/document.xml') return -1;
    if (b.name === 'word/document.xml') return 1;
    return a.name.localeCompare(b.name);
  });

  const paragraphs: string[] = [];
  for (const frag of xmlFragments) {
    const withBreaks = frag.xml
      .replace(/<\/w:p>/g, '\n')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<\/w:tc>/g, ' | ')
      .replace(/<[^>]+>/g, '');
    const decoded = decodeXmlEntities(withBreaks)
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (decoded) paragraphs.push(decoded);
  }

  return {
    text: paragraphs.join('\n\n')
  };
}

function extractCsvSummary(text: string): { headers: string[]; rowCount: number } {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { headers: [], rowCount: 0 };
  const headers = lines[0]
    .split(',')
    .map((h) => h.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
    .slice(0, 30);
  return {
    headers,
    rowCount: Math.max(0, lines.length - 1)
  };
}

function classifyDocumentKind(name: string, mimeType: string, buf?: Buffer): AnalyzedDocumentKind {
  const mime = mimeType.split(';')[0].trim().toLowerCase();
  const lowerName = (name || '').toLowerCase();

  if (mime === 'application/pdf' || lowerName.endsWith('.pdf')) return 'pdf';
  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    lowerName.endsWith('.docx')
  ) {
    return 'docx';
  }
  if (
    mime === 'application/zip' ||
    mime === 'application/x-zip-compressed' ||
    mime === 'multipart/x-zip' ||
    lowerName.endsWith('.zip') ||
    (buf && isZipBuffer(buf) && !lowerName.endsWith('.xlsx') && !lowerName.endsWith('.pptx') && !lowerName.endsWith('.jar'))
  ) {
    return 'zip';
  }
  if (mime === 'image/svg+xml' || lowerName.endsWith('.svg')) return 'svg';
  if (isSafeRasterImageMime(mime) || mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (
    mime === 'application/json' ||
    mime === 'text/csv' ||
    /\.(json|csv|tsv)$/i.test(lowerName)
  ) {
    return 'structured_data';
  }
  if (
    mime.includes('javascript') ||
    mime.includes('python') ||
    /\.(ts|tsx|js|jsx|py|java|go|rs|c|cpp|h|cs|sql|sh|html|css|yml|yaml|xml)$/i.test(lowerName)
  ) {
    return 'code';
  }
  if (mime.startsWith('text/') || /\.(txt|md|markdown|log|ini|conf|env\.example)$/i.test(lowerName)) {
    return 'text';
  }
  return 'binary';
}

export function extractDocumentAttachment(
  input: {
    name?: string;
    mimeType?: string;
    dataBase64: string;
    size?: number;
  },
  options: { maxChars?: number } = {}
): ExtractedDocumentResult {
  const maxChars = options.maxChars ?? DEFAULT_MAX_EXTRACTED_CHARS;
  const name = (input.name || 'attachment').trim().slice(0, 200);
  const mimeType = (input.mimeType || 'application/octet-stream').trim();
  const cleanB64 = input.dataBase64.includes('base64,')
    ? input.dataBase64.split('base64,')[1] || ''
    : input.dataBase64;
  const buf = Buffer.from(cleanB64, 'base64');
  const sizeBytes = typeof input.size === 'number' && input.size > 0 ? input.size : buf.length;
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  const kind = classifyDocumentKind(name, mimeType, buf);
  const metadata: ExtractedDocumentMetadata = {};
  let rawExtracted = '';
  let textExtracted = false;

  if (kind === 'pdf') {
    const pdf = extractPdfText(buf);
    metadata.pageCount = pdf.pageCount;
    metadata.encrypted = pdf.encrypted;
    metadata.isScannedLikely = pdf.isScannedLikely;
    if (pdf.title) metadata.documentTitle = pdf.title;

    if (pdf.encrypted) {
      metadata.note = 'PDF is password-protected/encrypted; text streams could not be decrypted.';
    } else if (pdf.text.length > 0) {
      rawExtracted = pdf.text;
      textExtracted = true;
    } else if (pdf.isScannedLikely) {
      metadata.note = 'PDF appears to contain scanned image pages with no embedded text layer (Gemini multimodal recommended for OCR).';
    } else {
      metadata.note = 'PDF parsed, but no plain text operators or FlateDecode text streams were found.';
    }
  } else if (kind === 'docx') {
    const docx = extractDocxText(buf);
    if (docx.note) metadata.note = docx.note;
    if (docx.text.length > 0) {
      rawExtracted = docx.text;
      textExtracted = true;
    }
  } else if (kind === 'zip') {
    const zip = extractZipArchiveText(buf, { maxChars });
    metadata.zipEntryCount = zip.entryCount;
    metadata.zipExtractedFiles = zip.extractedFiles;
    metadata.zipSkippedEntries = zip.skippedEntries;
    if (zip.note) metadata.note = zip.note;
    if (zip.text.length > 0) {
      rawExtracted = zip.text;
      textExtracted = zip.extractedFiles > 0;
    }
  } else if (kind === 'svg') {
    const decoded = buf.toString('utf8');
    const visibleText = Array.from(decoded.matchAll(/<(?:text|tspan|title|desc)\b[^>]*>([\s\S]*?)<\/(?:text|tspan|title|desc)>/gi))
      .map((m) => decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')).trim())
      .filter(Boolean);
    rawExtracted = visibleText.length > 0
      ? `SVG Visible Text Labels:\n${visibleText.join('\n')}\n\nSVG Source Excerpt:\n${decoded.slice(0, 6000)}`
      : decoded.slice(0, 8000);
    textExtracted = rawExtracted.length > 0;
    metadata.note = 'SVG handled safely as structured XML text (not passed as active raster image markup).';
  } else if (kind === 'image' || kind === 'audio' || kind === 'video') {
    metadata.note = `Binary ${kind} media (${mimeType}, ${sizeBytes} bytes).`;
  } else {
    // Check binary vs UTF-8 text cleanly before decoding
    if (isProbablyBinaryBuffer(buf)) {
      return {
        name,
        mimeType,
        sizeBytes,
        sha256,
        kind: 'binary',
        textExtracted: false,
        extractedText: '',
        truncated: false,
        originalCharCount: 0,
        metadata: {
          note: `Binary payload detected (${mimeType}, ${sizeBytes} bytes). Direct UTF-8 decoding skipped to prevent corrupted bytes.`
        },
        isolationBlock: isolateUntrusted(
          `Binary attachment "${name}" (${mimeType}, ${sizeBytes} bytes, sha256:${sha256.slice(0, 12)}) — binary payload skipped for raw text decoding.`,
          {
            source: name,
            channel: 'upload',
            referenceId: sha256.slice(0, 12)
          }
        ).wrappedText
      };
    }

    rawExtracted = buf.toString('utf8').replace(/\0/g, '');
    textExtracted = rawExtracted.length > 0;

    if (kind === 'structured_data') {
      if (mimeType.includes('json') || name.toLowerCase().endsWith('.json')) {
        try {
          const parsed = JSON.parse(rawExtracted);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            metadata.jsonTopKeys = Object.keys(parsed).slice(0, 25);
          } else if (Array.isArray(parsed)) {
            metadata.rowCount = parsed.length;
          }
          rawExtracted = JSON.stringify(parsed, null, 2);
        } catch {
          metadata.note = 'Malformed JSON syntax; preserved raw text for inspection.';
        }
      } else if (mimeType.includes('csv') || name.toLowerCase().endsWith('.csv')) {
        const csvMeta = extractCsvSummary(rawExtracted);
        metadata.headers = csvMeta.headers;
        metadata.rowCount = csvMeta.rowCount;
      }
    }
  }

  const originalCharCount = rawExtracted.length;
  if (rawExtracted) {
    metadata.lineCount = rawExtracted.split(/\r?\n/).length;
    metadata.wordCount = rawExtracted.trim().split(/\s+/).filter(Boolean).length;
  }

  const truncated = originalCharCount > maxChars;
  const boundedText = truncated
    ? `${rawExtracted.slice(0, maxChars)}\n...[TRUNCATED ${originalCharCount - maxChars} chars]`
    : rawExtracted;

  const headerLine = [
    `File: ${name}`,
    `MIME: ${mimeType}`,
    `Kind: ${kind}`,
    `Size: ${sizeBytes} bytes`,
    metadata.pageCount ? `Pages: ${metadata.pageCount}` : '',
    metadata.zipEntryCount !== undefined ? `ZIP Entries: ${metadata.zipEntryCount} (${metadata.zipExtractedFiles ?? 0} extracted, ${metadata.zipSkippedEntries ?? 0} skipped)` : '',
    metadata.lineCount ? `Lines: ${metadata.lineCount}` : '',
    metadata.rowCount !== undefined ? `Rows: ${metadata.rowCount}` : '',
    metadata.headers?.length ? `Columns: ${metadata.headers.join(', ')}` : '',
    metadata.note ? `Note: ${metadata.note}` : ''
  ]
    .filter(Boolean)
    .join(' | ');

  const isolationBody = textExtracted
    ? `${headerLine}\n\n${boundedText}`
    : headerLine;

  return {
    name,
    mimeType,
    sizeBytes,
    sha256,
    kind,
    textExtracted,
    extractedText: boundedText,
    truncated,
    originalCharCount,
    metadata,
    isolationBlock: screenUntrustedDataQuietly(isolationBody, {
      source: name,
      channel: 'upload',
      referenceId: sha256.slice(0, 12)
    }).isolatedText
  };
}
