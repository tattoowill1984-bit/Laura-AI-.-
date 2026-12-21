import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  CanarySentinelRecord,
  CanaryVerificationResult,
  EgressEvaluation,
  EgressMode,
  EgressPurpose,
  HardeningState,
  IntegrityCheckResult,
  NightwatchCapability,
  SecretFinding
} from './models.js';
import { createCanaryId } from './ids.js';
import {
  appendLedgerEvent,
  captureWorkspaceBaselines,
  checkWorkspaceBaselines,
  computeSha256
} from './integrity.js';
import {
  ensureNightwatchDirs,
  getNightwatchHmacKey,
  loadHardeningState,
  resolveConfinedPath,
  saveHardeningState,
  withNightwatchFileLock
} from './storage.js';

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp; replacement: string }> = [
  { label: 'google_api_key', regex: /AIzaSy[A-Za-z0-9_-]{33}/g, replacement: '[REDACTED_GOOGLE_KEY]' },
  { label: 'openai_api_key', regex: /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, replacement: '[REDACTED_OPENAI_KEY]' },
  { label: 'github_pat', regex: /gh[pousr]_[A-Za-z0-9]{24,}/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { label: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  { label: 'larua_token', regex: /larua_(?:admin|oper|insp|sess)_[a-f0-9]{16,}/gi, replacement: '[REDACTED_LARUA_TOKEN]' },
  { label: 'telegram_bot_token', regex: /\b\d{8,12}:AA[A-Za-z0-9_-]{30,}\b/g, replacement: '[REDACTED_TELEGRAM_TOKEN]' },
  { label: 'bearer_token', regex: /Bearer\s+[A-Za-z0-9._~+/-]{12,}/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  {
    label: 'private_key_pem',
    regex: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----[\s\S]*?-----END\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]'
  }
];

function maskSample(raw: string): string {
  if (raw.length <= 8) return '***';
  return `${raw.slice(0, 4)}...${raw.slice(-3)}`;
}

function decodeVariants(text: string): string[] {
  const variants = new Set<string>([text]);
  let current = text;
  for (let i = 0; i < 2; i++) {
    try {
      const normalized = current.replace(/\+/g, ' ');
      const decoded = decodeURIComponent(normalized);
      if (decoded !== current) {
        variants.add(decoded);
        current = decoded;
      } else {
        break;
      }
    } catch {
      // Malformed percent-escape: also try decoding valid %XX sequences selectively
      const partial = current.replace(/%([0-9a-fA-F]{2})/g, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16))
      );
      if (partial !== current) variants.add(partial);
      break;
    }
  }
  return Array.from(variants);
}

export function scanTextForSecrets(text: string): SecretFinding[] {
  if (!text || typeof text !== 'string') return [];
  const findingsByLabel = new Map<string, SecretFinding>();
  const variants = decodeVariants(text);

  for (const variant of variants) {
    for (const { label, regex } of SECRET_PATTERNS) {
      regex.lastIndex = 0;
      const matches = variant.match(regex);
      if (matches && matches.length > 0 && !findingsByLabel.has(label)) {
        findingsByLabel.set(label, {
          label,
          count: matches.length,
          sampleMasked: maskSample(matches[0])
        });
      }
    }

    const runtimeEnvSecrets: Array<[string, string | undefined]> = [
      ['env_gemini_api_key', process.env.GEMINI_API_KEY],
      ['env_openai_api_key', process.env.OPENAI_API_KEY],
      ['env_larua_bridge_key', process.env.LARUA_BRIDGE_API_KEY],
      ['env_local_llm_key', process.env.LOCAL_LLM_API_KEY],
      ['env_owner_passcode', process.env.LARUA_OWNER_PASSCODE],
      ['env_heartbeat_secret', process.env.LARUA_HEARTBEAT_SECRET],
      ['env_telegram_bot_token', process.env.TELEGRAM_BOT_TOKEN],
      ['env_vapid_private_key', process.env.VAPID_PRIVATE_KEY]
    ];

    for (const [label, val] of runtimeEnvSecrets) {
      const trimmed = typeof val === 'string' ? val.trim() : '';
      if (trimmed.length >= 8 && !findingsByLabel.has(label)) {
        const encoded = encodeURIComponent(trimmed);
        const rawHit = variant.includes(trimmed);
        const encHit = encoded !== trimmed && variant.includes(encoded);
        if (rawHit || encHit) {
          const needle = rawHit ? trimmed : encoded;
          findingsByLabel.set(label, {
            label,
            count: variant.split(needle).length - 1,
            sampleMasked: maskSample(trimmed)
          });
        }
      }
    }
  }

  return Array.from(findingsByLabel.values());
}

export function redactSecrets(text: string): { redactedText: string; redactionCount: number; findings: SecretFinding[] } {
  if (!text || typeof text !== 'string') {
    return { redactedText: '', redactionCount: 0, findings: [] };
  }
  const findings = scanTextForSecrets(text);
  let out = text;
  let redactionCount = 0;

  for (const { regex, replacement } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    const matches = out.match(regex);
    if (matches) {
      redactionCount += matches.length;
      out = out.replace(regex, replacement);
    }
  }

  const runtimeEnvValues = [
    process.env.GEMINI_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.LARUA_BRIDGE_API_KEY,
    process.env.LOCAL_LLM_API_KEY,
    process.env.LARUA_OWNER_PASSCODE,
    process.env.LARUA_HEARTBEAT_SECRET,
    process.env.TELEGRAM_BOT_TOKEN,
    process.env.VAPID_PRIVATE_KEY
  ];

  for (const val of runtimeEnvValues) {
    const trimmed = typeof val === 'string' ? val.trim() : '';
    if (trimmed.length >= 8 && out.includes(trimmed)) {
      redactionCount += out.split(trimmed).length - 1;
      out = out.split(trimmed).join('[REDACTED_ENV_SECRET]');
    }
  }

  return { redactedText: out, redactionCount, findings };
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host.endsWith('.localhost')
  ) {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true;
  }
  return false;
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.includes('::ffff:')
  ) {
    return true;
  }
  if (host.includes(':') && /^(fc[0-9a-f]{0,2}:|fd[0-9a-f]{0,2}:|fe[89ab][0-9a-f]:)/i.test(host)) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const o1 = parseInt(ipv4[1], 10);
    const o2 = parseInt(ipv4[2], 10);
    if (o1 === 0) return true;
    if (o1 === 10) return true;
    if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
    if (o1 === 192 && o2 === 168) return true;
    if (o1 === 169 && o2 === 254) return true;
    if (o1 === 100 && o2 >= 64 && o2 <= 127) return true;
  }
  return false;
}

function matchesHostRule(hostname: string, rule: string): boolean {
  const cleanHost = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const cleanRule = rule.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!cleanRule) return false;
  if (cleanRule.startsWith('*.')) {
    const suffix = cleanRule.slice(1); // '.example.com'
    return cleanHost.endsWith(suffix) && cleanHost.length > suffix.length;
  }
  return cleanHost === cleanRule;
}

export function evaluateEgress(
  rawUrl: string,
  options: {
    purpose?: EgressPurpose;
    customBaseDir?: string;
    extraAllowedHosts?: string[];
  } = {}
): EgressEvaluation {
  const purpose = options.purpose || 'general';
  const state = loadHardeningState(options.customBaseDir);
  const mode = state.egress.mode;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      allowed: false,
      mode,
      purpose,
      reason: `Malformed URL rejected by Nightwatch egress policy: "${rawUrl}"`
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      mode,
      purpose,
      hostname: parsed.hostname,
      reason: `Protocol "${parsed.protocol}" is blocked by Nightwatch egress policy (HTTP/HTTPS only).`
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  // Always block private networks, link-local cloud metadata, and local daemon domains
  if (isPrivateOrMetadataHost(hostname)) {
    return {
      allowed: false,
      mode,
      purpose,
      hostname,
      reason: `Private/metadata/internal host "${hostname}" is unconditionally blocked by Nightwatch egress guard.`
    };
  }

  // Loopback is allowed ONLY for local_llm probes/calls (never for general web browsing)
  if (isLoopbackHost(hostname)) {
    if (purpose === 'local_llm' && mode !== 'locked') {
      return {
        allowed: true,
        mode,
        purpose,
        hostname,
        reason: `Loopback host "${hostname}" permitted for local LLM runtime under ${mode} mode.`,
        matchedRule: 'loopback_local_llm'
      };
    }
    return {
      allowed: false,
      mode,
      purpose,
      hostname,
      reason: `Loopback host "${hostname}" is blocked for purpose "${purpose}" by Nightwatch egress policy.`
    };
  }

  if (mode === 'locked' || state.frozenCapabilities.outbound_web || state.lockdown.active) {
    return {
      allowed: false,
      mode,
      purpose,
      hostname,
      reason: state.lockdown.active
        ? `Nightwatch lockdown active (${state.lockdown.reason || 'containment'}); outbound egress to "${hostname}" blocked.`
        : state.frozenCapabilities.outbound_web
        ? `Capability "outbound_web" is frozen (${state.frozenCapabilities.outbound_web.reason}); egress to "${hostname}" blocked.`
        : `Nightwatch egress mode is "locked"; outbound request to "${hostname}" blocked.`
    };
  }

  for (const blockedRule of state.egress.blockedHosts) {
    if (matchesHostRule(hostname, blockedRule)) {
      return {
        allowed: false,
        mode,
        purpose,
        hostname,
        reason: `Host "${hostname}" is explicitly blocked by Nightwatch egress denylist (${blockedRule}).`,
        matchedRule: blockedRule
      };
    }
  }

  if (mode === 'open') {
    return {
      allowed: true,
      mode,
      purpose,
      hostname,
      reason: `Host "${hostname}" allowed (egress mode: open).`,
      matchedRule: '*'
    };
  }

  // Public web discovery permits non-blocked, non-private, non-loopback HTTP/HTTPS hosts
  // without mutating persistent allowlists (unless locked/frozen/denylisted above).
  if (purpose === 'web_discovery') {
    return {
      allowed: true,
      mode,
      purpose,
      hostname,
      reason: `Public host "${hostname}" permitted for read-only web discovery.`,
      matchedRule: 'public_web_discovery'
    };
  }

  // Default mode: 'allowlist'
  const effectiveAllowlist = [
    ...state.egress.allowlistHosts,
    ...(options.extraAllowedHosts || []).map((h) => h.trim().toLowerCase())
  ];
  for (const allowRule of effectiveAllowlist) {
    if (matchesHostRule(hostname, allowRule)) {
      return {
        allowed: true,
        mode,
        purpose,
        hostname,
        reason: `Host "${hostname}" matched Nightwatch egress allowlist (${allowRule}).`,
        matchedRule: allowRule
      };
    }
  }

  return {
    allowed: false,
    mode,
    purpose,
    hostname,
    reason: `Host "${hostname}" is not in the Nightwatch default allowlist (egress mode: allowlist).`
  };
}

export function setEgressMode(
  mode: EgressMode,
  actor = 'owner',
  customBaseDir?: string
): HardeningState {
  const state = loadHardeningState(customBaseDir);
  state.egress.mode = mode;
  const saved = saveHardeningState(state, customBaseDir);
  appendLedgerEvent(
    {
      eventType: 'EGRESS_MODE_CHANGED',
      actor,
      summary: `Nightwatch egress mode updated to "${mode}".`,
      details: { mode }
    },
    customBaseDir
  );
  return saved;
}

export function addEgressAllowlistHost(
  hostPattern: string,
  actor = 'owner',
  customBaseDir?: string
): HardeningState {
  const clean = hostPattern.trim().toLowerCase();
  if (!clean) {
    throw new Error('Allowlist host pattern cannot be empty');
  }
  const state = loadHardeningState(customBaseDir);
  if (!state.egress.allowlistHosts.includes(clean)) {
    state.egress.allowlistHosts.push(clean);
  }
  const saved = saveHardeningState(state, customBaseDir);
  appendLedgerEvent(
    {
      eventType: 'EGRESS_ALLOWLIST_ADDED',
      actor,
      summary: `Added "${clean}" to Nightwatch egress allowlist.`,
      details: { hostPattern: clean }
    },
    customBaseDir
  );
  return saved;
}

export function removeEgressAllowlistHost(
  hostPattern: string,
  actor = 'owner',
  customBaseDir?: string
): HardeningState {
  const clean = hostPattern.trim().toLowerCase();
  const state = loadHardeningState(customBaseDir);
  state.egress.allowlistHosts = state.egress.allowlistHosts.filter((h) => h !== clean);
  const saved = saveHardeningState(state, customBaseDir);
  appendLedgerEvent(
    {
      eventType: 'EGRESS_ALLOWLIST_REMOVED',
      actor,
      summary: `Removed "${clean}" from Nightwatch egress allowlist.`,
      details: { hostPattern: clean }
    },
    customBaseDir
  );
  return saved;
}

export function freezeCapability(
  capability: NightwatchCapability,
  reason: string,
  frozenBy = 'nightwatch',
  customBaseDir?: string
): HardeningState {
  const saved = withNightwatchFileLock(
    'hardening_state',
    () => {
      const state = loadHardeningState(customBaseDir);
      state.frozenCapabilities[capability] = {
        capability,
        reason,
        frozenAt: new Date().toISOString(),
        frozenBy
      };
      return saveHardeningState(state, customBaseDir);
    },
    { customBaseDir }
  );
  appendLedgerEvent(
    {
      eventType: 'CAPABILITY_FROZEN',
      actor: frozenBy,
      summary: `Froze capability "${capability}": ${reason}`,
      details: { capability, reason }
    },
    customBaseDir
  );
  return saved;
}

export function unfreezeCapability(
  capability: NightwatchCapability,
  reason: string,
  actor = 'owner',
  customBaseDir?: string
): HardeningState {
  const saved = withNightwatchFileLock(
    'hardening_state',
    () => {
      const state = loadHardeningState(customBaseDir);
      delete state.frozenCapabilities[capability];
      return saveHardeningState(state, customBaseDir);
    },
    { customBaseDir }
  );
  appendLedgerEvent(
    {
      eventType: 'CAPABILITY_UNFROZEN',
      actor,
      summary: `Unfroze capability "${capability}": ${reason}`,
      details: { capability, reason }
    },
    customBaseDir
  );
  return saved;
}

export function isCapabilityFrozen(
  capability: NightwatchCapability,
  customBaseDir?: string
): { frozen: boolean; reason?: string } {
  const state = loadHardeningState(customBaseDir);
  if (state.lockdown.active) {
    return {
      frozen: true,
      reason: state.lockdown.reason || 'Nightwatch lockdown is active'
    };
  }
  const entry = state.frozenCapabilities[capability];
  if (entry) {
    return { frozen: true, reason: entry.reason };
  }
  return { frozen: false };
}

export function enterLockdown(
  reason: string,
  capabilities: NightwatchCapability[] = ['file_write', 'outbound_web', 'external_comms', 'autonomous_tools'],
  activatedBy = 'nightwatch',
  customBaseDir?: string
): HardeningState {
  const state = loadHardeningState(customBaseDir);
  const now = new Date().toISOString();
  state.lockdown = {
    active: true,
    reason,
    activatedAt: now,
    activatedBy
  };
  for (const cap of capabilities) {
    state.frozenCapabilities[cap] = {
      capability: cap,
      reason,
      frozenAt: now,
      frozenBy: activatedBy
    };
  }
  const saved = saveHardeningState(state, customBaseDir);
  appendLedgerEvent(
    {
      eventType: 'LOCKDOWN_ACTIVATED',
      actor: activatedBy,
      summary: `Nightwatch lockdown activated: ${reason}`,
      details: { reason, capabilities }
    },
    customBaseDir
  );
  return saved;
}

export function exitLockdown(
  reason: string,
  actor = 'owner',
  customBaseDir?: string
): HardeningState {
  const state = loadHardeningState(customBaseDir);
  state.lockdown = {
    active: false,
    reason: null,
    activatedAt: null,
    activatedBy: null
  };
  state.frozenCapabilities = {};
  const saved = saveHardeningState(state, customBaseDir);
  appendLedgerEvent(
    {
      eventType: 'LOCKDOWN_CLEARED',
      actor,
      summary: `Nightwatch lockdown cleared: ${reason}`,
      details: { reason }
    },
    customBaseDir
  );
  return saved;
}

export function initializeIntegrityBaselines(
  options: {
    workspaceRoot?: string;
    relativeFiles?: string[];
    customBaseDir?: string;
    actor?: string;
  } = {}
): { baselineCount: number; state: HardeningState } {
  const actor = String(options.actor || 'nightwatch').trim();
  const actorLower = actor.toLowerCase();
  const result = withNightwatchFileLock(
    'hardening_state',
    () => {
      const state = loadHardeningState(options.customBaseDir);
      const hasExisting = Object.keys(state.baselines).length > 0;
      if (hasExisting && (actorLower === 'nightwatch' || actorLower.startsWith('nightwatch.'))) {
        throw new Error(
          'Nightwatch cannot silently approve a refresh of existing integrity baselines; explicit owner approval is required.'
        );
      }
      const captured = captureWorkspaceBaselines({
        workspaceRoot: options.workspaceRoot,
        relativeFiles: options.relativeFiles
      });
      state.baselines = captured;
      const saved = saveHardeningState(state, options.customBaseDir);
      return { baselineCount: Object.keys(captured).length, files: Object.keys(captured), state: saved };
    },
    { customBaseDir: options.customBaseDir }
  );
  appendLedgerEvent(
    {
      eventType: 'BASELINES_INITIALIZED',
      actor,
      summary: `Captured ${result.baselineCount} SHA-256 workspace integrity baselines.`,
      details: { baselineCount: result.baselineCount, files: result.files }
    },
    options.customBaseDir
  );
  return { baselineCount: result.baselineCount, state: result.state };
}

export function verifyIntegrityBaselines(
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
  } = {}
): IntegrityCheckResult {
  const state = loadHardeningState(options.customBaseDir);
  const result = checkWorkspaceBaselines(state.baselines, options.workspaceRoot);
  if (!result.ok) {
    appendLedgerEvent(
      {
        eventType: 'BASELINE_DRIFT_DETECTED',
        actor: 'nightwatch',
        summary: `Integrity check found ${result.drifts.length} baseline drift(s).`,
        details: { drifts: result.drifts }
      },
      options.customBaseDir
    );
  }
  return result;
}

function computeCanaryHmac(canaryId: string, expectedSha256: string, customBaseDir?: string): string {
  const key = getNightwatchHmacKey(customBaseDir);
  return crypto.createHmac('sha256', key).update(`${canaryId}|${expectedSha256}`).digest('hex');
}

export function ensureCanarySentinels(customBaseDir?: string): CanarySentinelRecord[] {
  const { canariesDir } = ensureNightwatchDirs(customBaseDir);
  const state = loadHardeningState(customBaseDir);

  if (Object.keys(state.canaries).length > 0) {
    return Object.values(state.canaries);
  }

  const canaryNames = [
    '.nightwatch_sentinel_alpha.dat',
    '.nightwatch_sentinel_vault.dat'
  ];

  const created: CanarySentinelRecord[] = [];
  const now = new Date().toISOString();

  for (const filename of canaryNames) {
    const canaryId = createCanaryId();
    const content =
      `NIGHTWATCH CANARY SENTINEL (${canaryId})\n` +
      `DO NOT MODIFY OR DELETE THIS FILE.\n` +
      `NONCE=${crypto.randomBytes(16).toString('hex')}\n`;
    const fullPath = resolveConfinedPath(canariesDir, filename);
    fs.writeFileSync(fullPath, content, { encoding: 'utf8', mode: 0o600 });
    const expectedSha256 = computeSha256(content);
    const hmac = computeCanaryHmac(canaryId, expectedSha256, customBaseDir);
    const rec: CanarySentinelRecord = {
      canaryId,
      filename,
      relativePath: path.join('canaries', filename),
      expectedSha256,
      hmac,
      createdAt: now,
      lastVerifiedAt: now
    };
    state.canaries[canaryId] = rec;
    created.push(rec);
  }

  saveHardeningState(state, customBaseDir);
  appendLedgerEvent(
    {
      eventType: 'CANARIES_INITIALIZED',
      actor: 'nightwatch',
      summary: `Initialized ${created.length} HMAC-protected canary sentinel files.`,
      details: { canaryIds: created.map((c) => c.canaryId) }
    },
    customBaseDir
  );
  return created;
}

export function verifyCanarySentinels(customBaseDir?: string): CanaryVerificationResult {
  const { canariesDir } = ensureNightwatchDirs(customBaseDir);
  const state = loadHardeningState(customBaseDir);
  const canaries = Object.values(state.canaries);
  const compromised: CanaryVerificationResult['compromised'] = [];

  for (const rec of canaries) {
    const expectedHmac = computeCanaryHmac(rec.canaryId, rec.expectedSha256, customBaseDir);
    if (expectedHmac !== rec.hmac) {
      compromised.push({
        canaryId: rec.canaryId,
        relativePath: rec.relativePath,
        reason: 'hmac_mismatch'
      });
      continue;
    }

    let fullPath: string;
    try {
      fullPath = resolveConfinedPath(canariesDir, rec.filename);
    } catch {
      compromised.push({
        canaryId: rec.canaryId,
        relativePath: rec.relativePath,
        reason: 'missing'
      });
      continue;
    }

    if (!fs.existsSync(fullPath)) {
      compromised.push({
        canaryId: rec.canaryId,
        relativePath: rec.relativePath,
        reason: 'missing'
      });
      continue;
    }

    try {
      const buf = fs.readFileSync(fullPath);
      const actualSha = computeSha256(buf);
      if (actualSha !== rec.expectedSha256) {
        compromised.push({
          canaryId: rec.canaryId,
          relativePath: rec.relativePath,
          reason: 'hash_mismatch'
        });
      } else {
        rec.lastVerifiedAt = new Date().toISOString();
      }
    } catch {
      compromised.push({
        canaryId: rec.canaryId,
        relativePath: rec.relativePath,
        reason: 'missing'
      });
    }
  }

  if (compromised.length === 0 && canaries.length > 0) {
    saveHardeningState(state, customBaseDir);
  }

  return {
    checkedAt: new Date().toISOString(),
    intact: compromised.length === 0,
    checkedCount: canaries.length,
    compromised
  };
}
