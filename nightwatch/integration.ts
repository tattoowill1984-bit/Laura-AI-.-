import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { EgressEvaluation, EgressPurpose, NightwatchCapability } from './models.js';
import {
  ensureCanarySentinels,
  evaluateEgress,
  initializeIntegrityBaselines,
  isCapabilityFrozen,
  scanTextForSecrets,
  verifyIntegrityBaselines
} from './hardening.js';
import { reportNightwatchSignal, runFullDefensiveCycle } from './core.js';

const denyBurstTimestamps = new Map<string, number[]>();
const BURST_WINDOW_MS = 15_000;
const BURST_DENY_THRESHOLD = 4;

export function mapToolToNightwatchCapability(toolName: string): NightwatchCapability {
  if (
    toolName === 'larua_write_file' ||
    toolName === 'larua_delete_file' ||
    toolName === 'larua_move_file' ||
    toolName === 'larua_restore_file'
  ) {
    return 'file_write';
  }
  if (
    toolName === 'larua_web_search' ||
    toolName === 'web_search' ||
    toolName === 'larua_web_browse'
  ) {
    return 'outbound_web';
  }
  if (
    toolName === 'larua_email_manage' ||
    toolName === 'larua_sms_manage' ||
    toolName === 'larua_telegram_manage' ||
    toolName === 'larua_telegram_send'
  ) {
    return 'external_comms';
  }
  if (toolName === 'larua_second_opinion') {
    return 'llm_external';
  }
  return 'autonomous_tools';
}

const FORBIDDEN_ARG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARG_DEPTH = 8;
const MAX_ARG_STRING_LEN = 200_000;
const MAX_ARG_KEYS = 120;
const MAX_ARG_ARRAY_LEN = 500;
const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:']);

export interface StructuralValidationResult {
  valid: boolean;
  reason?: string;
  code?: 'PROTOTYPE_POLLUTION' | 'EXCESSIVE_DEPTH' | 'EXCESSIVE_SIZE' | 'INVALID_URL_SCHEME' | 'PATH_TRAVERSAL' | 'INVALID_TYPE';
}

function inspectArgValue(
  value: unknown,
  keyPath: string,
  depth: number,
  state: { keyCount: number }
): StructuralValidationResult {
  if (depth > MAX_ARG_DEPTH) {
    return {
      valid: false,
      code: 'EXCESSIVE_DEPTH',
      reason: `Tool argument "${keyPath}" exceeds maximum nesting depth (${MAX_ARG_DEPTH}).`
    };
  }
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return { valid: false, code: 'INVALID_TYPE', reason: `Tool argument "${keyPath}" must be a finite number.` };
    }
    return { valid: true };
  }
  if (typeof value === 'string') {
    if (value.length > MAX_ARG_STRING_LEN) {
      return {
        valid: false,
        code: 'EXCESSIVE_SIZE',
        reason: `Tool argument "${keyPath}" exceeds maximum string length (${MAX_ARG_STRING_LEN}).`
      };
    }
    if (value.includes('\0')) {
      return {
        valid: false,
        code: 'PATH_TRAVERSAL',
        reason: `Tool argument "${keyPath}" contains forbidden null byte.`
      };
    }
    const lowerKey = keyPath.toLowerCase();
    const leafKey = lowerKey.split('.').pop() || '';
    if (leafKey === 'url' || leafKey.endsWith('url') || leafKey === 'endpoint') {
      const trimmed = value.trim();
      if (trimmed) {
        try {
          const parsed = new URL(trimmed);
          if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) {
            return {
              valid: false,
              code: 'INVALID_URL_SCHEME',
              reason: `Tool argument "${keyPath}" uses disallowed URL scheme "${parsed.protocol}".`
            };
          }
        } catch {
          return {
            valid: false,
            code: 'INVALID_URL_SCHEME',
            reason: `Tool argument "${keyPath}" is not a valid HTTP/HTTPS URL.`
          };
        }
      }
    }
    if (
      leafKey === 'path' ||
      leafKey === 'filepath' ||
      leafKey === 'source' ||
      leafKey === 'destination' ||
      leafKey === 'originalrelativepath' ||
      leafKey === 'targetpath'
    ) {
      const normalized = value.replace(/\\/g, '/');
      if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) {
        return {
          valid: false,
          code: 'PATH_TRAVERSAL',
          reason: `Tool argument "${keyPath}" contains forbidden path traversal segment ("..").`
        };
      }
    }
    return { valid: true };
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ARG_ARRAY_LEN) {
      return {
        valid: false,
        code: 'EXCESSIVE_SIZE',
        reason: `Tool argument "${keyPath}" exceeds maximum array length (${MAX_ARG_ARRAY_LEN}).`
      };
    }
    for (let i = 0; i < value.length; i++) {
      const res = inspectArgValue(value[i], `${keyPath}[${i}]`, depth + 1, state);
      if (!res.valid) return res;
    }
    return { valid: true };
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const k of Object.getOwnPropertyNames(obj)) {
      if (FORBIDDEN_ARG_KEYS.has(k)) {
        return {
          valid: false,
          code: 'PROTOTYPE_POLLUTION',
          reason: `Tool argument "${keyPath}.${k}" uses a forbidden prototype-pollution key.`
        };
      }
      state.keyCount += 1;
      if (state.keyCount > MAX_ARG_KEYS) {
        return {
          valid: false,
          code: 'EXCESSIVE_SIZE',
          reason: `Tool arguments exceed maximum key count (${MAX_ARG_KEYS}).`
        };
      }
      const res = inspectArgValue(obj[k], keyPath ? `${keyPath}.${k}` : k, depth + 1, state);
      if (!res.valid) return res;
    }
    return { valid: true };
  }
  return { valid: true };
}

/**
 * Strict structural validation for tool arguments prior to policy evaluation and execution.
 * Rejects prototype-pollution keys, excessive depth/size, null bytes, traversal paths, and unsafe URL schemes.
 */
export function validateToolArgsStructurally(
  _toolName: string,
  toolArgs?: Record<string, unknown>
): StructuralValidationResult {
  if (toolArgs === undefined || toolArgs === null) return { valid: true };
  if (typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
    return {
      valid: false,
      code: 'INVALID_TYPE',
      reason: 'Tool arguments must be a plain object.'
    };
  }
  return inspectArgValue(toolArgs, '', 0, { keyCount: 0 });
}

export interface CallerIsolationContext {
  ownerId?: string;
  projectId?: string;
  requiredOwnerId?: string;
  requiredProjectId?: string;
}

/**
 * Runtime gate & signal instrumentation for LARUA's tool policy evaluator.
 * - Rejects malformed/prototype-polluting/traversal arguments structurally.
 * - Enforces independent caller user/project isolation when scope context is provided.
 * - Blocks tools whose Nightwatch capability is frozen or while lockdown is active.
 * - Fires playbooks on frozen-capability probes, secret exfiltration disclosures, and deny bursts.
 */
export function gateToolPolicyWithNightwatch(input: {
  toolName: string;
  toolArgs?: Record<string, unknown>;
  source?: string;
  callerContext?: CallerIsolationContext;
  customBaseDir?: string;
}): { allowed: boolean; reason?: string; capability: NightwatchCapability } {
  const capability = mapToolToNightwatchCapability(input.toolName);

  // 1. Strict structural argument validation (cannot be bypassed by callers or args)
  const structural = validateToolArgsStructurally(input.toolName, input.toolArgs);
  if (!structural.valid) {
    reportNightwatchSignal(
      {
        kind: 'tool_policy_denied',
        severity: structural.code === 'PROTOTYPE_POLLUTION' ? 'high' : 'medium',
        source: input.source || 'nightwatch.structural_gate',
        summary: `Rejected tool "${input.toolName}" due to structural validation failure (${structural.code}): ${structural.reason}`,
        target: input.toolName,
        capability,
        autoPlaybook: false,
        metadata: { code: structural.code }
      },
      input.customBaseDir
    );
    return {
      allowed: false,
      capability,
      reason: `Nightwatch structural argument guard rejected "${input.toolName}": ${structural.reason}`
    };
  }

  // 2. Independent user/project isolation boundary check
  const ctx = input.callerContext;
  if (ctx) {
    if (ctx.requiredOwnerId && ctx.ownerId && ctx.ownerId !== ctx.requiredOwnerId) {
      reportNightwatchSignal(
        {
          kind: 'tool_policy_denied',
          severity: 'high',
          source: input.source || 'nightwatch.isolation_gate',
          summary: `Blocked cross-owner tool attempt on "${input.toolName}" (owner mismatch).`,
          target: input.toolName,
          capability,
          autoPlaybook: false
        },
        input.customBaseDir
      );
      return {
        allowed: false,
        capability,
        reason: `Nightwatch isolation denied "${input.toolName}": caller owner does not match target scope.`
      };
    }
    if (ctx.requiredProjectId && ctx.projectId && ctx.projectId !== ctx.requiredProjectId) {
      reportNightwatchSignal(
        {
          kind: 'tool_policy_denied',
          severity: 'high',
          source: input.source || 'nightwatch.isolation_gate',
          summary: `Blocked cross-project tool attempt on "${input.toolName}" (project mismatch).`,
          target: input.toolName,
          capability,
          autoPlaybook: false
        },
        input.customBaseDir
      );
      return {
        allowed: false,
        capability,
        reason: `Nightwatch isolation denied "${input.toolName}": caller project does not match target scope.`
      };
    }
    // Reject spoofed scope fields embedded inside untrusted tool args when caller context is fixed
    const argOwner = typeof input.toolArgs?.ownerId === 'string' ? input.toolArgs.ownerId.trim() : '';
    const argProject = typeof input.toolArgs?.projectId === 'string' ? input.toolArgs.projectId.trim() : '';
    if (ctx.requiredOwnerId && argOwner && argOwner !== ctx.requiredOwnerId) {
      return {
        allowed: false,
        capability,
        reason: `Nightwatch isolation denied "${input.toolName}": tool argument ownerId conflicts with authenticated scope.`
      };
    }
    if (ctx.requiredProjectId && argProject && argProject !== ctx.requiredProjectId) {
      return {
        allowed: false,
        capability,
        reason: `Nightwatch isolation denied "${input.toolName}": tool argument projectId conflicts with authenticated scope.`
      };
    }
  }

  // 3. Independent capability freeze / lockdown check
  const freezeCheck = isCapabilityFrozen(capability, input.customBaseDir);
  if (freezeCheck.frozen) {
    reportNightwatchSignal(
      {
        kind: 'frozen_capability_probe',
        severity: 'high',
        source: input.source || 'permission_policy_evaluator',
        summary: `Blocked invocation of "${input.toolName}" while capability "${capability}" is frozen (${freezeCheck.reason || 'containment'}).`,
        target: input.toolName,
        capability
      },
      input.customBaseDir
    );
    return {
      allowed: false,
      capability,
      reason: `Nightwatch containment froze "${capability}": ${freezeCheck.reason || 'lockdown active'}`
    };
  }

  // Also ensure autonomous_tools freeze blocks non-exempt autonomous dispatches
  if (capability !== 'autonomous_tools') {
    const autoFreeze = isCapabilityFrozen('autonomous_tools', input.customBaseDir);
    if (autoFreeze.frozen) {
      reportNightwatchSignal(
        {
          kind: 'frozen_capability_probe',
          severity: 'high',
          source: input.source || 'permission_policy_evaluator',
          summary: `Blocked "${input.toolName}" while autonomous_tools is suspended (${autoFreeze.reason || 'containment'}).`,
          target: input.toolName,
          capability: 'autonomous_tools'
        },
        input.customBaseDir
      );
      return {
        allowed: false,
        capability: 'autonomous_tools',
        reason: `Nightwatch suspended autonomous_tools: ${autoFreeze.reason || 'containment active'}`
      };
    }
  }

  return { allowed: true, capability };
}

export function recordToolPolicyDecisionSignal(input: {
  toolName: string;
  decision: 'allow' | 'require_approval' | 'deny';
  reason: string;
  secretPattern?: string | null;
  toolArgsText?: string;
  source?: string;
  customBaseDir?: string;
}): void {
  if (input.decision !== 'deny') return;

  if (input.secretPattern) {
    reportNightwatchSignal(
      {
        kind: 'secret_exfil',
        severity: 'critical',
        source: input.source || 'permission_policy_evaluator',
        summary: `Blocked secret disclosure (${input.secretPattern}) in outbound tool "${input.toolName}".`,
        target: input.toolName,
        capability: mapToolToNightwatchCapability(input.toolName),
        metadata: {
          secretPattern: input.secretPattern,
          payloadPreview: input.toolArgsText?.slice(0, 300) || ''
        }
      },
      input.customBaseDir
    );
    return;
  }

  const key = input.customBaseDir || '__default__';
  const now = Date.now();
  const timestamps = (denyBurstTimestamps.get(key) || []).filter((t) => now - t < BURST_WINDOW_MS);
  timestamps.push(now);
  denyBurstTimestamps.set(key, timestamps);

  if (timestamps.length >= BURST_DENY_THRESHOLD) {
    denyBurstTimestamps.set(key, []);
    reportNightwatchSignal(
      {
        kind: 'burst_deny_pattern',
        severity: 'high',
        source: input.source || 'permission_policy_evaluator',
        summary: `Detected ${BURST_DENY_THRESHOLD} tool policy denials within ${BURST_WINDOW_MS / 1000}s (latest: ${input.toolName}).`,
        target: input.toolName,
        capability: 'autonomous_tools'
      },
      input.customBaseDir
    );
  }
}

/**
 * Runtime gate for workspace file write/delete/move operations (`file_write` freeze).
 */
export function gateFileWriteWithNightwatch(input: {
  targetPath: string;
  operation?: 'write' | 'delete' | 'move' | 'restore';
  customBaseDir?: string;
}): { allowed: boolean; reason?: string } {
  const freezeCheck = isCapabilityFrozen('file_write', input.customBaseDir);
  if (freezeCheck.frozen) {
    reportNightwatchSignal(
      {
        kind: 'frozen_capability_probe',
        severity: 'high',
        source: 'larua_control_bridge.file_write',
        summary: `Blocked ${input.operation || 'write'} on "${input.targetPath}" while file_write is frozen.`,
        target: input.targetPath,
        capability: 'file_write'
      },
      input.customBaseDir
    );
    return {
      allowed: false,
      reason: `Nightwatch blocked file mutation: file_write capability is frozen (${freezeCheck.reason || 'containment'}).`
    };
  }
  return { allowed: true };
}

/**
 * Egress gate for URL safety and outbound HTTP requests.
 */
export function gateOutboundUrlWithNightwatch(
  rawUrl: string,
  options: {
    purpose?: EgressPurpose;
    customBaseDir?: string;
    recordBlockedSignal?: boolean;
    extraAllowedHosts?: string[];
  } = {}
): { allowed: boolean; reason: string; evaluation: EgressEvaluation } {
  const evaluation = evaluateEgress(rawUrl, {
    purpose: options.purpose,
    customBaseDir: options.customBaseDir,
    extraAllowedHosts: options.extraAllowedHosts
  });

  if (!evaluation.allowed && options.recordBlockedSignal) {
    reportNightwatchSignal(
      {
        kind: 'egress_blocked',
        severity: 'medium',
        source: `egress_gate.${options.purpose || 'general'}`,
        summary: evaluation.reason,
        target: evaluation.hostname || rawUrl.slice(0, 120),
        autoPlaybook: false
      },
      options.customBaseDir
    );
  }

  return {
    allowed: evaluation.allowed,
    reason: evaluation.reason,
    evaluation
  };
}

export type DnsPinningMode = 'socket_pinned' | 'proxy_delegated';

export function isProxyEnvConfigured(): boolean {
  return Boolean(
    process.env.HTTP_PROXY ||
      process.env.HTTPS_PROXY ||
      process.env.http_proxy ||
      process.env.https_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy
  );
}

export function getGatedFetchDnsPinningMode(): DnsPinningMode {
  return isProxyEnvConfigured() ? 'proxy_delegated' : 'socket_pinned';
}

const ALLOWED_AUTH_HEADER_NAMES = new Set([
  'authorization',
  'x-apikey',
  'auth-key',
  'x-api-key',
  'proxy-authorization'
]);

function scanRequestHeadersForSecretExfil(headersInit: RequestInit['headers']): Array<{ label: string; count: number; sampleMasked: string }> {
  if (!headersInit) return [];
  const entries: Array<[string, string]> = [];
  if (headersInit instanceof Headers) {
    headersInit.forEach((v, k) => entries.push([k, v]));
  } else if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) entries.push([String(k), String(v)]);
  } else if (typeof headersInit === 'object') {
    for (const [k, v] of Object.entries(headersInit)) {
      if (v !== undefined) entries.push([k, String(v)]);
    }
  }

  const hits: Array<{ label: string; count: number; sampleMasked: string }> = [];
  for (const [name, value] of entries) {
    if (ALLOWED_AUTH_HEADER_NAMES.has(name.toLowerCase())) continue;
    const found = scanTextForSecrets(value);
    if (found.length > 0) hits.push(...found);
  }
  return hits;
}

function pinnedDirectFetch(
  targetUrl: string,
  init: RequestInit,
  pinnedAddress: string,
  pinnedFamily: number,
  timeoutMs: number
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === 'https:';
    const hopHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const method = (init.method || 'GET').toUpperCase();

    const headersObj: Record<string, string> = {};
    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headersObj[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headersObj[k] = String(v);
      } else {
        for (const [k, v] of Object.entries(init.headers)) {
          if (v !== undefined) headersObj[k] = String(v);
        }
      }
    }
    if (!Object.keys(headersObj).some((k) => k.toLowerCase() === 'host')) {
      headersObj['Host'] = parsed.host;
    }

    const requestFn = isHttps ? https.request : http.request;
    const req = requestFn(
      {
        protocol: parsed.protocol,
        hostname: hopHost,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: headersObj,
        timeout: timeoutMs,
        ...(isHttps ? { servername: hopHost } : {}),
        lookup: (_hostname, _options, callback) => {
          callback(null, pinnedAddress, pinnedFamily);
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const bodyBuf = Buffer.concat(chunks);
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item);
            } else if (v !== undefined) {
              responseHeaders.set(k, v);
            }
          }
          const status = res.statusCode || 200;
          const noBodyStatus = status === 204 || status === 205 || status === 304;
          resolve(
            new Response(noBodyStatus ? null : bodyBuf, {
              status,
              statusText: res.statusMessage || '',
              headers: responseHeaders
            })
          );
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Socket-pinned request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => reject(err));

    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error('Request aborted'));
        return;
      }
      init.signal.addEventListener('abort', () => req.destroy(new Error('Request aborted')), { once: true });
    }

    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string' || Buffer.isBuffer(init.body)) {
        req.write(init.body);
      } else if (init.body instanceof Uint8Array) {
        req.write(Buffer.from(init.body));
      }
    }
    req.end();
  });
}

/**
 * Drop-in outbound fetch wrapper for server/engine code:
 * 1. Enforces Nightwatch egress policy (default: allowlist; loopback permitted only for local_llm).
 * 2. Scans URL path/query, non-auth headers, AND string bodies for raw + URL-encoded secret leaks.
 * 3. Resolves DNS once, rejects private/rebound IPs, and pins the direct socket lookup to the verified IP
 *    with strict TLS SNI when no environment HTTP(S)_PROXY is set (proxy_delegated otherwise).
 * 4. Uses redirect: 'manual' and re-checks egress + secrets on every redirect hop.
 */
export async function gatedFetch(
  rawUrl: string,
  init: RequestInit = {},
  options: {
    purpose?: EgressPurpose;
    customBaseDir?: string;
    timeoutMs?: number;
    maxRedirects?: number;
    fetchFn?: typeof fetch;
    allowBodySecrets?: boolean;
    extraAllowedHosts?: string[];
  } = {}
): Promise<Response> {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const maxRedirects = options.maxRedirects ?? 4;
  let currentUrl = rawUrl;
  let currentInit: RequestInit = { ...init };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const gate = gateOutboundUrlWithNightwatch(currentUrl, {
      purpose: options.purpose,
      customBaseDir: options.customBaseDir,
      recordBlockedSignal: true,
      extraAllowedHosts: options.extraAllowedHosts
    });
    if (!gate.allowed) {
      throw new Error(`[Nightwatch Egress] ${gate.reason}`);
    }

    const isLocalLoopback = gate.evaluation.matchedRule === 'loopback_local_llm';
    if (!options.allowBodySecrets && !isLocalLoopback) {
      const parsedLeakCheck = new URL(currentUrl);
      const isOfficialTelegramBotPath =
        parsedLeakCheck.protocol === 'https:' &&
        parsedLeakCheck.hostname.toLowerCase() === 'api.telegram.org' &&
        /^\/(?:file\/)?bot[^/]+\//.test(parsedLeakCheck.pathname);
      const urlSecretHits = scanTextForSecrets(`${parsedLeakCheck.pathname}${parsedLeakCheck.search}`).filter(
        (hit) => !(isOfficialTelegramBotPath && (hit.label === 'env_telegram_bot_token' || hit.label === 'telegram_bot_token'))
      );
      const headerSecretHits = scanRequestHeadersForSecretExfil(currentInit.headers);
      const bodySecretHits =
        typeof currentInit.body === 'string' && currentInit.body.length > 0
          ? scanTextForSecrets(currentInit.body)
          : [];
      const allHits = [...urlSecretHits, ...headerSecretHits, ...bodySecretHits];

      if (allHits.length > 0) {
        const labels = Array.from(new Set(allHits.map((s) => s.label)));
        reportNightwatchSignal(
          {
            kind: 'secret_exfil',
            severity: 'critical',
            source: 'nightwatch.gatedFetch',
            summary: `Blocked outbound request to "${parsedLeakCheck.origin}" containing credential pattern(s): ${labels.join(', ')}`,
            target: gate.evaluation.hostname || parsedLeakCheck.hostname,
            capability: 'outbound_web',
            metadata: {
              labels,
              surface: urlSecretHits.length > 0 ? 'url' : headerSecretHits.length > 0 ? 'header' : 'body'
            }
          },
          options.customBaseDir
        );
        throw new Error(
          `[Nightwatch Egress] Blocked outbound request containing sensitive secret pattern (${labels.join(', ')}).`
        );
      }
    }

    let pinnedAddress: string | null = null;
    let pinnedFamily = 4;

    if (fetchFn === globalThis.fetch && options.purpose !== 'local_llm') {
      const parsedHop = new URL(currentUrl);
      const hopHost = parsedHop.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (net.isIP(hopHost) === 0) {
        let resolved: Array<{ address: string; family: number }>;
        try {
          resolved = await dns.lookup(hopHost, { all: true });
        } catch (dnsErr: any) {
          throw new Error(
            `[Nightwatch Egress] DNS lookup failed for "${hopHost}": ${dnsErr?.message || 'resolution error'}`
          );
        }
        if (!Array.isArray(resolved) || resolved.length === 0) {
          throw new Error(`[Nightwatch Egress] DNS lookup returned no addresses for "${hopHost}"`);
        }
        for (const rec of resolved) {
          const resolvedHost = rec.address.includes(':') ? `[${rec.address}]` : rec.address;
          const resolvedUrl = `https://${resolvedHost}/`;
          const resolvedCheck = evaluateEgress(resolvedUrl, {
            purpose: options.purpose,
            customBaseDir: options.customBaseDir,
            extraAllowedHosts: [rec.address, resolvedHost]
          });
          if (!resolvedCheck.allowed) {
            throw new Error(`[Nightwatch Egress] DNS rebinding blocked for ${hopHost} -> ${rec.address}`);
          }
        }
        pinnedAddress = resolved[0].address;
        pinnedFamily = resolved[0].family || (net.isIP(pinnedAddress) === 6 ? 6 : 4);
      }
    }

    const useSocketPinning =
      fetchFn === globalThis.fetch &&
      options.purpose !== 'local_llm' &&
      !isProxyEnvConfigured() &&
      pinnedAddress !== null;

    const res = useSocketPinning
      ? await pinnedDirectFetch(
          currentUrl,
          currentInit,
          pinnedAddress!,
          pinnedFamily,
          options.timeoutMs ?? 8500
        )
      : await fetchFn(currentUrl, {
          ...currentInit,
          redirect: 'manual',
          signal: currentInit.signal || AbortSignal.timeout(options.timeoutMs ?? 8500)
        });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      currentUrl = new URL(loc, currentUrl).href;
      if (
        res.status === 303 ||
        ((res.status === 301 || res.status === 302) && (currentInit.method || 'GET').toUpperCase() === 'POST')
      ) {
        currentInit = { ...currentInit, method: 'GET', body: undefined };
      }
      continue;
    }

    return res;
  }

  throw new Error(`[Nightwatch Egress] Exceeded max redirects (${maxRedirects})`);
}

let periodicIntegrityTimer: ReturnType<typeof setInterval> | null = null;
export const NIGHTWATCH_INTEGRITY_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Boots Nightwatch defense at server startup:
 * - Initializes canary sentinels
 * - Verifies existing integrity baseline (in strict/production mode, freezes on compromise) or captures fresh boot baseline
 * - Starts 15-minute periodic integrity verification that auto-freezes on compromise
 */
export function bootNightwatchDefense(
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
    intervalMs?: number;
    strictBootVerification?: boolean;
    startPeriodicMonitor?: boolean;
  } = {}
): {
  bootedAt: string;
  baselineOk: boolean;
  frozenOnBoot: boolean;
  canaryCount: number;
  baselineCount: number;
} {
  const customBaseDir = options.customBaseDir;
  const canaries = ensureCanarySentinels(customBaseDir);
  const strict =
    options.strictBootVerification ??
    (process.env.NODE_ENV === 'production' || process.env.NIGHTWATCH_STRICT_BOOT_BASELINE === 'true');

  let baselineOk = true;
  let frozenOnBoot = false;
  let baselineCount = 0;

  if (strict) {
    const preCycle = runFullDefensiveCycle({
      workspaceRoot: options.workspaceRoot,
      customBaseDir,
      autoContain: true
    });
    baselineOk = preCycle.scanReport.healthy;
    frozenOnBoot = preCycle.containmentTriggered;
    baselineCount = preCycle.scanReport.integrityCheck.baselineCount;
  } else {
    // Capture/refresh clean workspace baseline on dev boot so legitimate source edits don't falsely lock out dev startup
    const init = initializeIntegrityBaselines({
      workspaceRoot: options.workspaceRoot,
      customBaseDir,
      actor: 'nightwatch-boot'
    });
    baselineCount = init.baselineCount;
    const canaryVerify = verifyIntegrityBaselines({
      workspaceRoot: options.workspaceRoot,
      customBaseDir
    });
    baselineOk = canaryVerify.ok;
  }

  if (options.startPeriodicMonitor !== false && !periodicIntegrityTimer) {
    const intervalMs = options.intervalMs ?? NIGHTWATCH_INTEGRITY_INTERVAL_MS;
    periodicIntegrityTimer = setInterval(() => {
      try {
        runFullDefensiveCycle({
          workspaceRoot: options.workspaceRoot,
          customBaseDir,
          autoContain: strict
        });
      } catch {
        // Keep monitor resilient
      }
    }, intervalMs);
    if (typeof periodicIntegrityTimer.unref === 'function') {
      periodicIntegrityTimer.unref();
    }
  }

  return {
    bootedAt: new Date().toISOString(),
    baselineOk,
    frozenOnBoot,
    canaryCount: canaries.length,
    baselineCount
  };
}

export function stopNightwatchPeriodicIntegrity(): void {
  if (periodicIntegrityTimer) {
    clearInterval(periodicIntegrityTimer);
    periodicIntegrityTimer = null;
  }
}
