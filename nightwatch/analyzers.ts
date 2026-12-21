import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import * as acorn from 'acorn';
import type {
  EvidenceSourceKind,
  NightwatchSeverity,
  NightwatchVerdict
} from './models.js';
import { scanTextForSecrets } from './hardening.js';
import { calculateShannonEntropy, isSuspiciousRansomwareExtension } from '../ransomware_defense_engine.js';
import type { PackageDependencySpec } from './threat_intel.js';

export interface AnalyzerFinding {
  evidenceSource: EvidenceSourceKind;
  verdict: NightwatchVerdict;
  severity: NightwatchSeverity;
  confidence: 'high' | 'medium' | 'low';
  title: string;
  summary: string;
  matchedIndicators: string[];
  details?: Record<string, unknown>;
}

export interface FileDigestsResult {
  sha256: string;
  sha1: string;
  md5: string;
  sizeBytes: number;
  entropy: number;
  magicType: string;
}

const MAX_APK_ENTRIES = 600;
const MAX_APK_ENTRY_INFLATE_BYTES = 8 * 1024 * 1024;
const MAX_AST_NODES = 12_000;

export function computeFileDigests(buf: Buffer): FileDigestsResult {
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
  const md5 = crypto.createHash('md5').update(buf).digest('hex');
  const entropy = calculateShannonEntropy(buf.subarray(0, Math.min(buf.length, 65_536)));

  let magicType = 'unknown/data';
  if (buf.length >= 4) {
    if (buf[0] === 0x4d && buf[1] === 0x5a) magicType = 'pe_executable (MZ)';
    else if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) magicType = 'elf_binary';
    else if (
      (buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && (buf[3] === 0xce || buf[3] === 0xcf)) ||
      (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe)
    ) magicType = 'mach_o_binary';
    else if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) magicType = 'zip_archive';
    else if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) magicType = 'pdf_document';
    else if (buf[0] === 0x64 && buf[1] === 0x65 && buf[2] === 0x78 && buf[3] === 0x0a) magicType = 'android_dex';
    else if (buf[0] === 0x23 && buf[1] === 0x21) magicType = 'script_shebang';
    else if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) magicType = 'png_image';
    else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) magicType = 'jpeg_image';
    else if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) magicType = 'gif_image';
  }
  if (magicType === 'unknown/data' && buf.length > 0) {
    const sample = buf.subarray(0, Math.min(buf.length, 2048));
    let nonPrintable = 0;
    for (const b of sample) {
      if (b === 0 || (b < 0x09 || (b > 0x0d && b < 0x20))) nonPrintable++;
    }
    if (nonPrintable / sample.length < 0.05) magicType = 'text_or_script';
  }

  return { sha256, sha1, md5, sizeBytes: buf.length, entropy: Number(entropy.toFixed(3)), magicType };
}

interface StaticSignatureRule {
  id: string;
  family: 'ransomware' | 'keylogger' | 'spyware' | 'backdoor' | 'trojan' | 'persistence' | 'obfuscation' | 'cred_harvester';
  severity: NightwatchSeverity;
  description: string;
  regex: RegExp;
}

const STATIC_MALWARE_SIGNATURES: StaticSignatureRule[] = [
  {
    id: 'sig_ransom_note',
    family: 'ransomware',
    severity: 'high',
    description: 'Contains ransom-demand note phrasing',
    regex: /\b(?:your\s+files\s+(?:have\s+been|are)\s+encrypted|decrypt\s+your\s+files|pay\s+(?:the\s+)?ransom|bitcoin\s+wallet|tor\s+browser[\s\S]{0,80}decrypt|README_DECRYPT|HELP_DECRYPT)\b/i
  },
  {
    id: 'sig_ransom_shadow_delete',
    family: 'ransomware',
    severity: 'high',
    description: 'References backup/shadow-copy deletion commands typical of ransomware',
    regex: /\b(?:vssadmin\s+delete\s+shadows|wbadmin\s+delete\s+catalog|bcdedit[^\n]{0,60}recoveryenabled\s+no|wmic\s+shadowcopy\s+delete)\b/i
  },
  {
    id: 'sig_keylogger_api',
    family: 'keylogger',
    severity: 'high',
    description: 'References low-level keyboard-hooking / keylogging APIs',
    regex: /\b(?:SetWindowsHookEx[AW]?|GetAsyncKeyState|GetKeyState|WH_KEYBOARD_LL|pynput\.keyboard|xinput\s+test|evdev\.InputDevice|CGEventTapCreate|addEventListener\s*\(\s*['"]keydown['"][\s\S]{0,160}fetch\s*\()\b/i
  },
  {
    id: 'sig_spyware_capture',
    family: 'spyware',
    severity: 'medium',
    description: 'References stealth screen, audio, or clipboard harvesting APIs',
    regex: /\b(?:ImageGrab\.grab|mss\.mss|getDisplayMedia|BitBlt|OpenClipboard|GetClipboardData|pbpaste|xclip\s+-o|keychain|Login\s+Data|Web\s+Data|Cookies\.sqlite|logins\.json)\b/i
  },
  {
    id: 'sig_reverse_shell',
    family: 'backdoor',
    severity: 'high',
    description: 'Contains reverse-shell or bind-shell execution patterns',
    regex: /(?:\/bin\/(?:ba)?sh\s+-i\s*>&?\s*\/dev\/tcp\/|nc(?:\.traditional)?\s+(?:-[el]+\s+)?[^\n]{0,80}\s+-e\s+\/bin\/(?:ba)?sh|powershell(?:\.exe)?[^\n]{0,80}-enc(?:odedcommand)?\s+[A-Za-z0-9+/=]{20,}|pty\.spawn\s*\(\s*['"]\/bin\/(?:ba)?sh['"])/i
  },
  {
    id: 'sig_persistence_hook',
    family: 'persistence',
    severity: 'medium',
    description: 'References OS startup/persistence locations',
    regex: /(?:CurrentVersion\\Run\b|LaunchAgents\/|LaunchDaemons\/|\/etc\/cron\.|crontab\s+-e|systemctl\s+enable\b|schtasks\s+\/create\b|\.bashrc\b.*\.sh)/i
  },
  {
    id: 'sig_cred_harvester',
    family: 'cred_harvester',
    severity: 'high',
    description: 'References credential store or wallet theft targets',
    regex: /(?:AppData\\Local\\Google\\Chrome\\User\s+Data|\/\.ssh\/id_rsa|\/\.aws\/credentials|wallet\.dat|MetaMask|exodus\.wallet|SEED_PHRASE|mnemonic[^\n]{0,80}fetch)/i
  },
  {
    id: 'sig_obfuscated_loader',
    family: 'trojan',
    severity: 'medium',
    description: 'Contains staged dynamic download-and-execute pattern',
    regex: /\b(?:curl\s+-[fsSL]+[^\n]{0,160}\|\s*(?:ba)?sh|wget\s+-qO-?[^\n]{0,160}\|\s*(?:ba)?sh|Invoke-Expression\s*\(\s*\(?New-Object\s+Net\.WebClient|certutil\s+-urlcache\s+-split\s+-f)\b/i
  },
  {
    id: 'sig_encoded_exec',
    family: 'obfuscation',
    severity: 'medium',
    description: 'Combines decoding with dynamic code evaluation',
    regex: /\b(?:eval\s*\(\s*(?:atob|Buffer\.from|base64\.b64decode|unescape|decodeURIComponent)|exec\s*\(\s*base64\.b64decode)\b/i
  }
];

function extractPrintableAsciiStrings(buf: Buffer, maxLen = 80_000): string {
  const sample = buf.subarray(0, Math.min(buf.length, maxLen));
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if (b >= 0x20 && b <= 0x7e || b === 0x0a || b === 0x09) {
      current += String.fromCharCode(b);
    } else {
      if (current.length >= 4) out.push(current);
      current = '';
    }
  }
  if (current.length >= 4) out.push(current);
  return out.join('\n');
}

/**
 * Local static indicator scanner. Never executes sample content.
 * Always labels heuristic hits as "suspicious_indicator" (never confirmed malware without authoritative DB/AV evidence).
 */
export function analyzeStaticMalwareIndicators(buf: Buffer, filename: string): {
  digests: FileDigestsResult;
  findings: AnalyzerFinding[];
} {
  const digests = computeFileDigests(buf);
  const findings: AnalyzerFinding[] = [];
  const lowerName = (filename || '').toLowerCase();

  // Double extension / executable disguise check
  if (/\.(?:pdf|docx?|xlsx?|png|jpe?g|txt|zip|mp3|mp4)\.(?:exe|scr|bat|cmd|ps1|vbs|js|jar|apk|elf|sh)$/i.test(lowerName)) {
    findings.push({
      evidenceSource: 'local_signature',
      verdict: 'suspicious_indicator',
      severity: 'high',
      confidence: 'medium',
      title: 'Suspicious double file extension',
      summary: `Filename "${filename}" disguises an executable or script suffix behind a document/media extension.`,
      matchedIndicators: ['double_extension_disguise']
    });
  }

  // Extension vs magic mismatch
  if (
    /\.(?:txt|md|pdf|jpg|jpeg|png|gif|csv|json)$/i.test(lowerName) &&
    (digests.magicType.startsWith('pe_executable') || digests.magicType === 'elf_binary' || digests.magicType === 'mach_o_binary')
  ) {
    findings.push({
      evidenceSource: 'local_signature',
      verdict: 'suspicious_indicator',
      severity: 'high',
      confidence: 'high',
      title: 'Executable magic bytes disguised as document/media',
      summary: `File "${filename}" claims a non-executable extension but starts with ${digests.magicType} header bytes.`,
      matchedIndicators: ['magic_extension_mismatch', digests.magicType]
    });
  }

  if (isSuspiciousRansomwareExtension(filename)) {
    findings.push({
      evidenceSource: 'ransomware_defense',
      verdict: 'suspicious_indicator',
      severity: 'high',
      confidence: 'medium',
      title: 'Known ransomware file extension',
      summary: `Filename "${filename}" matches an extension commonly used by ransomware encryption passes.`,
      matchedIndicators: ['ransomware_extension']
    });
  }

  const text = digests.magicType === 'text_or_script'
    ? buf.subarray(0, Math.min(buf.length, 100_000)).toString('utf8')
    : extractPrintableAsciiStrings(buf, 120_000);

  for (const rule of STATIC_MALWARE_SIGNATURES) {
    if (rule.regex.test(text)) {
      findings.push({
        evidenceSource: 'local_signature',
        verdict: 'suspicious_indicator',
        severity: rule.severity,
        confidence: 'medium',
        title: `Static ${rule.family} indicator (${rule.id})`,
        summary: `${rule.description}. Heuristic match only — verify with external AV/malware hash intelligence before confirming malware.`,
        matchedIndicators: [rule.id, rule.family]
      });
    }
  }

  // High entropy heuristic (compressed/encrypted/packed payloads)
  const isNaturallyCompressed = /\.(?:zip|gz|tgz|bz2|xz|7z|png|jpe?g|webp|gif|mp3|mp4|mov|webm|pdf|docx|xlsx|apk|jar|woff2?)$/i.test(lowerName)
    || digests.magicType === 'zip_archive'
    || digests.magicType === 'png_image'
    || digests.magicType === 'jpeg_image'
    || digests.magicType === 'pdf_document';

  if (digests.sizeBytes >= 512 && digests.entropy >= 7.6 && !isNaturallyCompressed) {
    findings.push({
      evidenceSource: 'local_signature',
      verdict: 'suspicious_indicator',
      severity: 'medium',
      confidence: 'low',
      title: 'Unusually high Shannon entropy',
      summary: `Measured entropy ${digests.entropy}/8.0 on "${filename}" (${digests.magicType}). High entropy can indicate packed/encrypted payloads or legitimate compressed data.`,
      matchedIndicators: ['high_entropy'],
      details: { entropy: digests.entropy }
    });
  }

  return { digests, findings };
}

function getCalleeName(node: any): string {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') {
    const obj = getCalleeName(node.object);
    const prop = node.computed
      ? (node.property?.type === 'Literal' ? String(node.property.value) : '[computed]')
      : node.property?.name || '';
    return obj ? `${obj}.${prop}` : prop;
  }
  return '';
}

/**
 * Restricted in-process JavaScript AST behavior analyzer using Acorn.
 * NEVER executes code — zero eval, zero new Function, zero vm.runInContext, zero child_process.
 */
export function analyzeJavaScriptAstSafely(code: string, filename = 'script.js'): {
  parsedOk: boolean;
  parseError?: string;
  nodesInspected: number;
  findings: AnalyzerFinding[];
  extractedUrls: string[];
} {
  const bounded = code.slice(0, 150_000);
  const findings: AnalyzerFinding[] = [];
  const extractedUrls = Array.from(
    new Set(bounded.match(/https?:\/\/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]{4,200}/g) || [])
  ).slice(0, 30);

  let ast: any = null;
  let parseError: string | undefined;

  for (const sourceType of ['module', 'script'] as const) {
    try {
      ast = acorn.parse(bounded, {
        ecmaVersion: 'latest',
        sourceType,
        allowReturnOutsideFunction: true,
        allowHashBang: true
      });
      parseError = undefined;
      break;
    } catch (err: any) {
      parseError = err?.message || 'Syntax parse error';
    }
  }

  if (!ast) {
    return {
      parsedOk: false,
      parseError: `Could not parse as standard JavaScript AST (${parseError}); static text indicators still applied.`,
      nodesInspected: 0,
      findings,
      extractedUrls
    };
  }

  let nodesInspected = 0;
  let hasEval = false;
  let hasNewFunction = false;
  let hasChildProcessExec = false;
  let hasNetworkCall = false;
  let hasEnvAccess = false;
  let hasFsDestructive = false;
  let hasFromCharCodeBurst = 0;
  let hasDecodingCall = false;
  let hasSocketCreate = false;
  let hasKeyEventHook = false;
  let hasComputedGlobalAccess = false;
  const importedModules = new Set<string>();
  const indicatorSet = new Set<string>();

  const walk = (node: any, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 64 || nodesInspected >= MAX_AST_NODES) return;
    if (typeof node.type === 'string') {
      nodesInspected++;

      if (node.type === 'ImportDeclaration' && typeof node.source?.value === 'string') {
        importedModules.add(node.source.value);
      }

      if (node.type === 'CallExpression') {
        const callee = getCalleeName(node.callee);
        if (callee === 'eval' || callee === 'globalThis.eval' || callee === 'window.eval') {
          hasEval = true;
          indicatorSet.add('ast_eval_call');
        } else if (callee === 'require' && node.arguments?.[0]?.type === 'Literal') {
          importedModules.add(String(node.arguments[0].value));
        } else if (
          /(?:^|\.)(?:exec|execSync|spawn|spawnSync|execFile|execFileSync|fork)$/.test(callee)
        ) {
          hasChildProcessExec = true;
          indicatorSet.add(`ast_proc_exec:${callee}`);
        } else if (/(?:^|\.)(?:fetch|request|get|post|sendBeacon|WebSocket)$/.test(callee)) {
          hasNetworkCall = true;
          indicatorSet.add(`ast_network:${callee}`);
        } else if (/(?:^|\.)(?:unlink|unlinkSync|rm|rmSync|rmdirSync|writeFileSync)$/.test(callee)) {
          hasFsDestructive = true;
          indicatorSet.add(`ast_fs_mutate:${callee}`);
        } else if (callee === 'String.fromCharCode') {
          hasFromCharCodeBurst++;
          if (hasFromCharCodeBurst >= 2 || (node.arguments?.length || 0) >= 6) {
            indicatorSet.add('ast_charcode_obfuscation');
          }
        } else if (callee === 'atob' || callee === 'Buffer.from' || callee === 'decodeURIComponent') {
          hasDecodingCall = true;
        } else if (/(?:^|\.)(?:createConnection|connect|Socket)$/.test(callee)) {
          hasSocketCreate = true;
          indicatorSet.add(`ast_socket:${callee}`);
        } else if (
          /(?:^|\.)addEventListener$/.test(callee) &&
          node.arguments?.[0]?.type === 'Literal' &&
          /key(?:down|up|press)|paste|copy/i.test(String(node.arguments[0].value))
        ) {
          hasKeyEventHook = true;
          indicatorSet.add(`ast_input_listener:${String(node.arguments[0].value)}`);
        }
      }

      if (node.type === 'NewExpression') {
        const callee = getCalleeName(node.callee);
        if (callee === 'Function' || callee === 'globalThis.Function' || callee === 'window.Function') {
          hasNewFunction = true;
          indicatorSet.add('ast_new_function');
        } else if (callee === 'WebSocket' || callee === 'net.Socket') {
          hasSocketCreate = true;
          indicatorSet.add(`ast_socket:${callee}`);
        }
      }

      if (node.type === 'MemberExpression') {
        const name = getCalleeName(node);
        if (name === 'process.env' || name.startsWith('process.env.')) {
          hasEnvAccess = true;
          indicatorSet.add('ast_env_access');
        }
        if (
          node.computed &&
          (name.startsWith('globalThis.') || name.startsWith('window.') || name.startsWith('global.'))
        ) {
          hasComputedGlobalAccess = true;
          indicatorSet.add('ast_computed_global_lookup');
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) walk(item, depth + 1);
      } else if (val && typeof val === 'object' && typeof val.type === 'string') {
        walk(val, depth + 1);
      }
    }
  };

  walk(ast, 0);

  const riskyModules = Array.from(importedModules).filter((m) =>
    /^(?:node:)?(?:child_process|net|tls|dgram|vm|worker_threads|fs|http|https)$/.test(m)
  );

  if (hasEval || hasNewFunction) {
    findings.push({
      evidenceSource: 'ast_behavior',
      verdict: 'suspicious_indicator',
      severity: hasDecodingCall ? 'high' : 'medium',
      confidence: hasDecodingCall ? 'high' : 'medium',
      title: hasDecodingCall ? 'AST: Obfuscated dynamic code execution' : 'AST: Dynamic code evaluation (eval / new Function)',
      summary: `In-process AST analysis of "${filename}" found dynamic evaluation${hasDecodingCall ? ' combined with decoding calls' : ''}. Code was NOT executed.`,
      matchedIndicators: Array.from(indicatorSet).filter((i) => /eval|function|charcode/i.test(i)),
      details: { nodesInspected, hasDecodingCall }
    });
  }

  if (hasEnvAccess && (hasNetworkCall || hasSocketCreate)) {
    findings.push({
      evidenceSource: 'ast_behavior',
      verdict: 'suspicious_indicator',
      severity: 'high',
      confidence: 'high',
      title: 'AST: Potential secret/environment exfiltration flow',
      summary: `Script "${filename}" accesses process.env alongside outbound network/socket calls. Verify intended behavior before running.`,
      matchedIndicators: ['ast_env_access', ...Array.from(indicatorSet).filter((i) => /network|socket/.test(i))]
    });
  }

  if (hasChildProcessExec && (hasNetworkCall || hasSocketCreate || importedModules.has('child_process') || importedModules.has('node:child_process'))) {
    findings.push({
      evidenceSource: 'ast_behavior',
      verdict: 'suspicious_indicator',
      severity: hasNetworkCall || hasSocketCreate ? 'high' : 'medium',
      confidence: 'medium',
      title: 'AST: Subprocess execution behavior',
      summary: `Script "${filename}" invokes child-process execution APIs${hasNetworkCall || hasSocketCreate ? ' together with network/socket capabilities' : ''}.`,
      matchedIndicators: Array.from(indicatorSet).filter((i) => /proc_exec|network|socket/.test(i)),
      details: { riskyModules }
    });
  }

  if (hasKeyEventHook && hasNetworkCall) {
    findings.push({
      evidenceSource: 'ast_behavior',
      verdict: 'suspicious_indicator',
      severity: 'high',
      confidence: 'medium',
      title: 'AST: Possible keylogger/clipboard telemetry pattern',
      summary: `Script "${filename}" attaches keyboard or clipboard listeners alongside outbound network calls.`,
      matchedIndicators: Array.from(indicatorSet).filter((i) => /input_listener|network/.test(i))
    });
  }

  if (hasComputedGlobalAccess || hasFromCharCodeBurst >= 2) {
    findings.push({
      evidenceSource: 'ast_behavior',
      verdict: 'suspicious_indicator',
      severity: 'medium',
      confidence: 'medium',
      title: 'AST: Obfuscation pattern detected',
      summary: `Script "${filename}" uses dynamic global property lookups or repeated String.fromCharCode construction.`,
      matchedIndicators: Array.from(indicatorSet).filter((i) => /charcode|computed_global/.test(i))
    });
  }

  if (hasFsDestructive && !hasEnvAccess && riskyModules.includes('fs')) {
    findings.push({
      evidenceSource: 'ast_behavior',
      verdict: 'suspicious_indicator',
      severity: 'low',
      confidence: 'low',
      title: 'AST: Filesystem mutation/deletion APIs present',
      summary: `Script "${filename}" calls filesystem write or delete APIs (${Array.from(indicatorSet).filter((i) => i.startsWith('ast_fs_mutate')).join(', ')}).`,
      matchedIndicators: Array.from(indicatorSet).filter((i) => i.startsWith('ast_fs_mutate'))
    });
  }

  return { parsedOk: true, nodesInspected, findings, extractedUrls };
}

// =========================================================================
// Safe Android APK Analyzer (Pure Node zlib + Binary AXML / DEX String Scan)
// =========================================================================

const DANGEROUS_ANDROID_PERMISSIONS: Record<string, { risk: NightwatchSeverity; label: string }> = {
  'android.permission.BIND_ACCESSIBILITY_SERVICE': { risk: 'high', label: 'Accessibility abuse / keylogging vector' },
  'android.permission.BIND_DEVICE_ADMIN': { risk: 'high', label: 'Device admin lockout / persistence' },
  'android.permission.READ_SMS': { risk: 'high', label: 'Reads SMS / 2FA codes' },
  'android.permission.RECEIVE_SMS': { risk: 'high', label: 'Intercepts incoming SMS / OTP' },
  'android.permission.SEND_SMS': { risk: 'high', label: 'Premium SMS / worm propagation' },
  'android.permission.SYSTEM_ALERT_WINDOW': { risk: 'high', label: 'Screen overlay / credential phishing' },
  'android.permission.REQUEST_INSTALL_PACKAGES': { risk: 'high', label: 'Sideloads additional APKs (dropper)' },
  'android.permission.RECORD_AUDIO': { risk: 'medium', label: 'Microphone recording (spyware indicator)' },
  'android.permission.CAMERA': { risk: 'medium', label: 'Camera capture' },
  'android.permission.READ_CALL_LOG': { risk: 'high', label: 'Reads call history' },
  'android.permission.READ_CONTACTS': { risk: 'medium', label: 'Reads contacts' },
  'android.permission.ACCESS_BACKGROUND_LOCATION': { risk: 'medium', label: 'Background location tracking' },
  'android.permission.RECEIVE_BOOT_COMPLETED': { risk: 'medium', label: 'Auto-starts on device boot' },
  'android.permission.WRITE_EXTERNAL_STORAGE': { risk: 'low', label: 'External storage write access' },
  'android.permission.QUERY_ALL_PACKAGES': { risk: 'medium', label: 'Enumerates installed apps' }
};

function extractStringsFromBinaryAxml(buf: Buffer): string[] {
  // Binary Android XML starts with RES_XML_TYPE (0x0003) and string pool chunk (0x0001)
  const strings: string[] = [];
  if (buf.length < 28) return strings;

  const isAxml = buf.readUInt16LE(0) === 0x0003;
  if (!isAxml) {
    // Plain-text XML fallback
    const txt = buf.toString('utf8');
    return Array.from(new Set(txt.match(/[A-Za-z0-9._:/-]{4,120}/g) || [])).slice(0, 500);
  }

  let offset = buf.readUInt16LE(2); // xml header size
  while (offset + 8 <= buf.length) {
    const chunkType = buf.readUInt16LE(offset);
    const chunkHeaderSize = buf.readUInt16LE(offset + 2);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkSize < 8 || offset + chunkSize > buf.length) break;

    if (chunkType === 0x0001 && chunkHeaderSize >= 28) {
      const stringCount = Math.min(buf.readUInt32LE(offset + 8), 2000);
      const flags = buf.readUInt32LE(offset + 16);
      const stringsStart = buf.readUInt32LE(offset + 20);
      const isUtf8 = (flags & (1 << 8)) !== 0;

      for (let i = 0; i < stringCount; i++) {
        const offPos = offset + chunkHeaderSize + i * 4;
        if (offPos + 4 > offset + chunkSize) break;
        const strOff = offset + stringsStart + buf.readUInt32LE(offPos);
        if (strOff >= offset + chunkSize) continue;
        try {
          if (isUtf8) {
            let p = strOff;
            let u16Len = buf[p++];
            if (u16Len & 0x80) p++;
            let byteLen = buf[p++];
            if (byteLen & 0x80) byteLen = ((byteLen & 0x7f) << 8) | buf[p++];
            if (p + byteLen <= buf.length && byteLen > 0 && byteLen < 512) {
              strings.push(buf.subarray(p, p + byteLen).toString('utf8'));
            }
          } else {
            let charLen = buf.readUInt16LE(strOff);
            let p = strOff + 2;
            if (charLen & 0x8000) {
              charLen = ((charLen & 0x7fff) << 16) | buf.readUInt16LE(p);
              p += 2;
            }
            const byteLen = charLen * 2;
            if (p + byteLen <= buf.length && byteLen > 0 && byteLen < 1024) {
              strings.push(buf.subarray(p, p + byteLen).toString('utf16le'));
            }
          }
        } catch {}
      }
      break;
    }
    offset += chunkSize;
  }
  return strings;
}

export interface ApkInspectionSummary {
  validZip: boolean;
  entryCount: number;
  hasManifest: boolean;
  dexFileCount: number;
  nativeLibCount: number;
  certFiles: Array<{ name: string; sha256: string }>;
  permissionsDetected: string[];
  dangerousPermissions: Array<{ permission: string; risk: NightwatchSeverity; label: string }>;
  suspiciousUrls: string[];
  suspiciousDexApis: string[];
  zipSafetyWarnings: string[];
  findings: AnalyzerFinding[];
}

export function analyzeAndroidApkSafely(buf: Buffer, filename = 'app.apk'): ApkInspectionSummary {
  const zipSafetyWarnings: string[] = [];
  const findings: AnalyzerFinding[] = [];
  const certFiles: Array<{ name: string; sha256: string }> = [];
  const permissionsSet = new Set<string>();
  const dexApisSet = new Set<string>();
  const urlsSet = new Set<string>();
  let entryCount = 0;
  let hasManifest = false;
  let dexFileCount = 0;
  let nativeLibCount = 0;
  let validZip = false;

  if (buf.length < 30 || buf.readUInt32LE(0) !== 0x04034b50) {
    findings.push({
      evidenceSource: 'apk_static',
      verdict: 'inconclusive',
      severity: 'low',
      confidence: 'high',
      title: 'Invalid APK / ZIP structure',
      summary: `"${filename}" does not start with a valid ZIP local file header.`,
      matchedIndicators: ['invalid_apk_zip_header']
    });
    return {
      validZip: false,
      entryCount: 0,
      hasManifest: false,
      dexFileCount: 0,
      nativeLibCount: 0,
      certFiles: [],
      permissionsDetected: [],
      dangerousPermissions: [],
      suspiciousUrls: [],
      suspiciousDexApis: [],
      zipSafetyWarnings: ['Missing ZIP PK header'],
      findings
    };
  }

  validZip = true;
  let offset = 0;
  let totalInflatedBytes = 0;

  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    entryCount++;
    if (entryCount > MAX_APK_ENTRIES) {
      zipSafetyWarnings.push(`Entry cap reached (${MAX_APK_ENTRIES}); remaining entries skipped for safety.`);
      break;
    }

    const gpFlags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    let compSize = buf.readUInt32LE(offset + 18);
    const uncompSize = buf.readUInt32LE(offset + 22);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const nameEnd = nameStart + nameLen;
    const dataStart = nameEnd + extraLen;
    if (nameEnd > buf.length || dataStart > buf.length) break;

    const entryName = buf.subarray(nameStart, nameEnd).toString('utf8');
    if (entryName.includes('..') || path.isAbsolute(entryName) || entryName.includes('\\')) {
      zipSafetyWarnings.push(`Path traversal entry detected inside APK: "${entryName}"`);
    }

    if (compSize === 0 && (gpFlags & 0x08) !== 0) {
      const nextSig = buf.indexOf(Buffer.from([0x50, 0x4b]), dataStart);
      if (nextSig !== -1) compSize = Math.max(0, nextSig - dataStart);
    }
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) break;

    if (uncompSize > 0 && compSize > 0 && uncompSize / compSize > 100) {
      zipSafetyWarnings.push(`Suspicious compression ratio on "${entryName}" (${Math.round(uncompSize / compSize)}:1)`);
    }

    const shouldInflate =
      entryName === 'AndroidManifest.xml' ||
      /^classes\d*\.dex$/.test(entryName) ||
      /^META-INF\/[^/]+\.(?:RSA|DSA|EC)$/i.test(entryName);

    if (/^lib\/[^/]+\/[^/]+\.so$/i.test(entryName)) {
      nativeLibCount++;
    }
    if (/^classes\d*\.dex$/.test(entryName)) {
      dexFileCount++;
    }

    if (shouldInflate && uncompSize <= MAX_APK_ENTRY_INFLATE_BYTES && totalInflatedBytes < 24 * 1024 * 1024) {
      const slice = buf.subarray(dataStart, dataEnd);
      try {
        let entryBuf: Buffer | null = null;
        if (method === 0) entryBuf = slice;
        else if (method === 8) entryBuf = zlib.inflateRawSync(slice, { maxOutputLength: MAX_APK_ENTRY_INFLATE_BYTES });

        if (entryBuf) {
          totalInflatedBytes += entryBuf.length;
          if (entryName === 'AndroidManifest.xml') {
            hasManifest = true;
            const strs = extractStringsFromBinaryAxml(entryBuf);
            for (const s of strs) {
              if (s.startsWith('android.permission.')) permissionsSet.add(s);
            }
          } else if (/^META-INF\/[^/]+\.(?:RSA|DSA|EC)$/i.test(entryName)) {
            certFiles.push({
              name: entryName,
              sha256: crypto.createHash('sha256').update(entryBuf).digest('hex')
            });
          } else if (/^classes\d*\.dex$/.test(entryName)) {
            const dexAscii = extractPrintableAsciiStrings(entryBuf, 200_000);
            const dexUrls = dexAscii.match(/https?:\/\/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]{5,140}/g) || [];
            for (const u of dexUrls.slice(0, 40)) {
              if (!/schemas\.android\.com|www\.w3\.org|ns\.adobe\.com/i.test(u)) {
                urlsSet.add(u);
              }
            }
            const apiChecks: Array<[string, RegExp]> = [
              ['DexClassLoader', /DexClassLoader|PathClassLoader|InMemoryDexClassLoader/],
              ['Runtime.exec', /Ljava\/lang\/Runtime;.*exec|ProcessBuilder/],
              ['SmsManager', /SmsManager|sendTextMessage/],
              ['AccessibilityService', /AccessibilityService|performGlobalAction/],
              ['DevicePolicyManager', /DevicePolicyManager|lockNow|wipeData/],
              ['Keylog_InputEvent', /onAccessibilityEvent|TYPE_VIEW_TEXT_CHANGED/],
              ['Dynamic_Reflection', /Ljava\/lang\/reflect\/Method;/],
              ['Crypto_Cipher', /Ljavax\/crypto\/Cipher;/],
              ['WebView_JSBridge', /addJavascriptInterface|setJavaScriptEnabled/]
            ];
            for (const [label, regex] of apiChecks) {
              if (regex.test(dexAscii)) dexApisSet.add(label);
            }
          }
        }
      } catch {
        zipSafetyWarnings.push(`Could not inflate "${entryName}" safely.`);
      }
    }

    offset = dataEnd;
    if ((gpFlags & 0x08) !== 0) {
      if (offset + 4 <= buf.length && buf.readUInt32LE(offset) === 0x08074b50) offset += 16;
      else if (offset + 12 <= buf.length) offset += 12;
    }
  }

  const permissionsDetected = Array.from(permissionsSet).sort();
  const dangerousPermissions = permissionsDetected
    .filter((p) => p in DANGEROUS_ANDROID_PERMISSIONS)
    .map((p) => ({
      permission: p,
      risk: DANGEROUS_ANDROID_PERMISSIONS[p].risk,
      label: DANGEROUS_ANDROID_PERMISSIONS[p].label
    }));

  if (zipSafetyWarnings.length > 0) {
    findings.push({
      evidenceSource: 'apk_static',
      verdict: 'suspicious_indicator',
      severity: 'high',
      confidence: 'medium',
      title: 'APK archive safety anomaly',
      summary: zipSafetyWarnings.join(' '),
      matchedIndicators: ['apk_zip_anomaly']
    });
  }

  const highRiskPermCount = dangerousPermissions.filter((d) => d.risk === 'high').length;
  if (highRiskPermCount >= 2 || (permissionsSet.has('android.permission.BIND_ACCESSIBILITY_SERVICE') && permissionsSet.has('android.permission.SYSTEM_ALERT_WINDOW'))) {
    findings.push({
      evidenceSource: 'apk_static',
      verdict: 'suspicious_indicator',
      severity: 'high',
      confidence: 'medium',
      title: 'High-risk Android spyware/banker permission combination',
      summary: `Manifest requests ${highRiskPermCount} high-risk permission(s): ${dangerousPermissions.filter((d) => d.risk === 'high').map((d) => `${d.permission.replace('android.permission.', '')} (${d.label})`).join(', ')}.`,
      matchedIndicators: dangerousPermissions.filter((d) => d.risk === 'high').map((d) => d.permission),
      details: { permissionsDetected, certFiles }
    });
  } else if (dangerousPermissions.length > 0) {
    findings.push({
      evidenceSource: 'apk_static',
      verdict: 'suspicious_indicator',
      severity: 'medium',
      confidence: 'low',
      title: 'Sensitive Android permissions declared',
      summary: `Manifest declares ${dangerousPermissions.length} sensitive permission(s). Review whether each matches the app's stated purpose.`,
      matchedIndicators: dangerousPermissions.map((d) => d.permission)
    });
  }

  const highRiskDexApis = ['DexClassLoader', 'Runtime.exec', 'SmsManager', 'Keylog_InputEvent', 'DevicePolicyManager'];
  const matchedHighDex = Array.from(dexApisSet).filter((a) => highRiskDexApis.includes(a));
  if (matchedHighDex.length > 0) {
    findings.push({
      evidenceSource: 'apk_static',
      verdict: 'suspicious_indicator',
      severity: matchedHighDex.length >= 2 ? 'high' : 'medium',
      confidence: 'medium',
      title: 'Suspicious Android DEX API references',
      summary: `Static DEX string inspection found: ${matchedHighDex.join(', ')}. Full bytecode decompilation requires external tooling (e.g., jadx); confirm hash against VirusTotal/MalwareBazaar.`,
      matchedIndicators: matchedHighDex,
      details: { allDexApis: Array.from(dexApisSet), dexFileCount, nativeLibCount }
    });
  }

  if (certFiles.length === 0) {
    findings.push({
      evidenceSource: 'apk_static',
      verdict: 'suspicious_indicator',
      severity: 'medium',
      confidence: 'medium',
      title: 'No v1 JAR signing certificate found in META-INF',
      summary: `No *.RSA/*.DSA/*.EC certificate entry was found in "${filename}" (may use APK Signature Scheme v2/v3 only, or be unsigned).`,
      matchedIndicators: ['missing_meta_inf_cert']
    });
  }

  return {
    validZip,
    entryCount,
    hasManifest,
    dexFileCount,
    nativeLibCount,
    certFiles,
    permissionsDetected,
    dangerousPermissions,
    suspiciousUrls: Array.from(urlsSet).slice(0, 30),
    suspiciousDexApis: Array.from(dexApisSet),
    zipSafetyWarnings,
    findings
  };
}

// =========================================================================
// Phishing & Malicious URL Heuristic Analyzer
// =========================================================================

const SUSPICIOUS_TLDS = new Set([
  'zip', 'mov', 'top', 'xyz', 'click', 'link', 'gq', 'ml', 'tk', 'cf', 'ga', 'work', 'support', 'buzz', 'rest', 'kim', 'country'
]);

const URL_SHORTENERS = new Set([
  'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd', 'buff.ly', 'rb.gy', 'cutt.ly', 'shorturl.at'
]);

const COMMON_BRAND_TOKENS = [
  'paypal', 'google', 'microsoft', 'apple', 'amazon', 'netflix', 'facebook', 'instagram',
  'coinbase', 'binance', 'metamask', 'chase', 'wellsfargo', 'bankofamerica', 'github', 'dropbox', 'docusign'
];

export function defangUrl(rawUrl: string): string {
  return String(rawUrl || '')
    .replace(/^http/i, 'hxxp')
    .replace(/\./g, '[.]');
}

export function analyzeUrlPhishingRisk(rawUrl: string, staticHtmlSnippet?: string): {
  normalizedUrl: string;
  defangedUrl: string;
  hostname: string;
  findings: AnalyzerFinding[];
} {
  const findings: AnalyzerFinding[] = [];
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      normalizedUrl: rawUrl,
      defangedUrl: defangUrl(rawUrl),
      hostname: '',
      findings: [
        {
          evidenceSource: 'url_heuristic',
          verdict: 'inconclusive',
          severity: 'low',
          confidence: 'high',
          title: 'Malformed URL',
          summary: `Input "${rawUrl}" is not a valid absolute URL.`,
          matchedIndicators: ['malformed_url']
        }
      ]
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const indicators: string[] = [];
  let score = 0;

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    score += 40;
    indicators.push(`non_http_scheme:${parsed.protocol}`);
  } else if (parsed.protocol === 'http:') {
    score += 10;
    indicators.push('unencrypted_http');
  }

  if (parsed.username || parsed.password || rawUrl.includes('@')) {
    score += 35;
    indicators.push('userinfo_at_trick');
  }

  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':')) {
    score += 30;
    indicators.push('ip_literal_host');
  }

  if (parsed.port && !['80', '443'].includes(parsed.port)) {
    score += 15;
    indicators.push(`non_standard_port:${parsed.port}`);
  }

  if (hostname.includes('xn--')) {
    score += 30;
    indicators.push('punycode_idn_homoglyph_risk');
  }

  const parts = hostname.split('.');
  const tld = parts[parts.length - 1] || '';
  if (SUSPICIOUS_TLDS.has(tld)) {
    score += 20;
    indicators.push(`suspicious_tld:.${tld}`);
  }

  if (URL_SHORTENERS.has(hostname)) {
    score += 15;
    indicators.push('url_shortener_obscures_destination');
  }

  if (parts.length >= 5) {
    score += 20;
    indicators.push('excessive_subdomains');
  }

  // Brand impersonation check (brand in subdomain/hyphenated domain, not apex domain)
  const apexDomain = parts.slice(-2).join('.');
  for (const brand of COMMON_BRAND_TOKENS) {
    if (hostname.includes(brand) && !new RegExp(`^${brand}\\.(?:com|org|net|io|co)$`).test(apexDomain)) {
      score += 30;
      indicators.push(`brand_lookalike:${brand}`);
      break;
    }
  }

  if (/login|signin|verify|account|password|wallet|seed|unlock|billing|suspend|urgent/i.test(parsed.pathname + parsed.search)) {
    score += 15;
    indicators.push('credential_lure_keywords');
  }

  if (/[?&](?:redirect|url|next|target|return|goto)=https?%3A/i.test(parsed.search)) {
    score += 20;
    indicators.push('nested_open_redirect_param');
  }

  if (staticHtmlSnippet && typeof staticHtmlSnippet === 'string') {
    const html = staticHtmlSnippet.slice(0, 60_000);
    if (/<input[^>]*type=['"]?password['"]?/i.test(html)) {
      score += 20;
      indicators.push('html_password_input_form');
    }
    if (/seed\s*phrase|recovery\s*phrase|private\s*key|12\s+words|24\s+words/i.test(html)) {
      score += 30;
      indicators.push('html_crypto_seed_lure');
    }
    if (/<form[^>]*action=['"]?https?:\/\//i.test(html)) {
      score += 15;
      indicators.push('html_external_form_action');
    }
  }

  if (score >= 25) {
    findings.push({
      evidenceSource: 'url_heuristic',
      verdict: 'suspicious_indicator',
      severity: score >= 60 ? 'high' : 'medium',
      confidence: score >= 60 ? 'high' : 'medium',
      title: score >= 60 ? 'High-risk phishing / malicious URL indicators' : 'Suspicious URL heuristic indicators',
      summary: `URL ${defangUrl(parsed.href)} scored ${Math.min(100, score)}/100 on phishing heuristics: ${indicators.join(', ')}. Verify with external threat-intel connectors (URLhaus / VirusTotal).`,
      matchedIndicators: indicators,
      details: { score: Math.min(100, score), hostname, defanged: defangUrl(parsed.href) }
    });
  }

  return {
    normalizedUrl: parsed.href,
    defangedUrl: defangUrl(parsed.href),
    hostname,
    findings
  };
}

// =========================================================================
// Defensive Workspace Code & Dependency Security Auditor
// =========================================================================

const VULN_AUDIT_PATTERNS: Array<{ id: string; severity: NightwatchSeverity; title: string; regex: RegExp }> = [
  { id: 'vuln_eval_usage', severity: 'medium', title: 'Dynamic eval/new Function usage', regex: /\b(?:eval\s*\(|new\s+Function\s*\()/ },
  { id: 'vuln_tls_disabled', severity: 'high', title: 'TLS certificate verification disabled', regex: /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]0['"]/ },
  { id: 'vuln_shell_true', severity: 'medium', title: 'Shell command execution with shell: true', regex: /shell\s*:\s*true/ },
  { id: 'vuln_dangerous_html', severity: 'medium', title: 'Raw HTML injection sink (dangerouslySetInnerHTML / innerHTML)', regex: /dangerouslySetInnerHTML|\.innerHTML\s*=/ },
  { id: 'vuln_weak_hash_password', severity: 'low', title: 'MD5 or SHA-1 hash usage (verify non-security context)', regex: /createHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)/i }
];

export function auditWorkspaceSecurityDefensively(
  workspaceRoot = process.cwd(),
  options: { maxFiles?: number } = {}
): {
  filesScanned: number;
  findings: AnalyzerFinding[];
  dependencies: PackageDependencySpec[];
} {
  const root = path.resolve(workspaceRoot);
  const maxFiles = Math.min(options.maxFiles ?? 80, 200);
  const findings: AnalyzerFinding[] = [];
  const dependencies: PackageDependencySpec[] = [];
  let filesScanned = 0;

  // Read package.json dependencies for OSV advisory check
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      for (const [name, version] of Object.entries(allDeps)) {
        if (typeof version === 'string') {
          dependencies.push({ name, version, ecosystem: 'npm' });
        }
      }
    } catch {}
  }

  const candidateFiles: string[] = [];
  const walkDir = (dir: string, depth = 0) => {
    if (depth > 3 || candidateFiles.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (candidateFiles.length >= maxFiles) break;
      if (['node_modules', 'dist', '.git', '.sovereign_state', 'tests'].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkDir(full, depth + 1);
      } else if (ent.isFile() && /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(ent.name)) {
        // Avoid self-flagging Nightwatch's own signature regex definitions
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (rel === 'nightwatch/analyzers.ts' || rel === 'nightwatch/isolation.ts' || rel === 'nightwatch/hardening.ts') {
          continue;
        }
        candidateFiles.push(full);
      }
    }
  };

  walkDir(root, 0);

  for (const full of candidateFiles) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
      if (stat.size > 400_000) continue;
    } catch {
      continue;
    }
    let content = '';
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    filesScanned++;
    const rel = path.relative(root, full).replace(/\\/g, '/');

    // Secret leak check
    const secrets = scanTextForSecrets(content);
    if (secrets.length > 0) {
      findings.push({
        evidenceSource: 'vuln_audit',
        verdict: 'suspicious_indicator',
        severity: 'high',
        confidence: 'high',
        title: `Possible hardcoded secret in ${rel}`,
        summary: `Found ${secrets.map((s) => `${s.label} (${s.count})`).join(', ')} pattern(s). Rotate immediately if real credentials.`,
        matchedIndicators: secrets.map((s) => s.label),
        details: { relativePath: rel, secrets }
      });
    }

    for (const rule of VULN_AUDIT_PATTERNS) {
      if (rule.regex.test(content)) {
        findings.push({
          evidenceSource: 'vuln_audit',
          verdict: 'suspicious_indicator',
          severity: rule.severity,
          confidence: 'medium',
          title: `${rule.title} in ${rel}`,
          summary: `Defensive static audit spotted "${rule.id}" in ${rel}. Review context manually to confirm whether it is safe or a real weakness.`,
          matchedIndicators: [rule.id],
          details: { relativePath: rel }
        });
      }
    }
  }

  return { filesScanned, findings, dependencies };
}
