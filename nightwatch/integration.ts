import dns from 'node:dns/promises';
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

/**
 * Runtime gate & signal instrumentation for LARUA's tool policy evaluator.
 * - Blocks tools whose Nightwatch capability is frozen or while lockdown is active.
 * - Fires playbooks on frozen-capability probes, secret exfiltration disclosures, and deny bursts.
 */
export function gateToolPolicyWithNightwatch(input: {
  toolName: string;
  toolArgs?: Record<string, unknown>;
  source?: string;
  customBaseDir?: string;
}): { allowed: boolean; reason?: string; capability: NightwatchCapability } {
  const capability = mapToolToNightwatchCapability(input.toolName);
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
  } = {}
): { allowed: boolean; reason: string; evaluation: EgressEvaluation } {
  const evaluation = evaluateEgress(rawUrl, {
    purpose: options.purpose,
    customBaseDir: options.customBaseDir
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

/**
 * Drop-in outbound fetch wrapper for server/engine code:
 * 1. Enforces Nightwatch egress policy (default: allowlist; loopback permitted only for local_llm).
 * 2. Scans string request bodies for secret leaks before transmission and triggers secret_exfil playbook on hit.
 * 3. Uses redirect: 'manual' and re-checks egress on redirect hops.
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
  } = {}
): Promise<Response> {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const maxRedirects = options.maxRedirects ?? 4;
  let currentUrl = rawUrl;
  let currentInit: RequestInit = { ...init };

  // Check body for accidental raw credential/secret exfiltration on non-loopback targets
  if (!options.allowBodySecrets && typeof currentInit.body === 'string' && currentInit.body.length > 0) {
    const preCheck = evaluateEgress(currentUrl, {
      purpose: options.purpose,
      customBaseDir: options.customBaseDir
    });
    const isLocalLoopback = preCheck.matchedRule === 'loopback_local_llm';
    if (!isLocalLoopback) {
      const secretHits = scanTextForSecrets(currentInit.body);
      if (secretHits.length > 0) {
        reportNightwatchSignal(
          {
            kind: 'secret_exfil',
            severity: 'critical',
            source: 'nightwatch.gatedFetch',
            summary: `Blocked outbound request to "${currentUrl}" containing credential pattern(s): ${secretHits.map((s) => s.label).join(', ')}`,
            target: preCheck.hostname || currentUrl,
            capability: 'outbound_web',
            metadata: {
              labels: secretHits.map((s) => s.label),
              payloadPreview: currentInit.body.slice(0, 200)
            }
          },
          options.customBaseDir
        );
        throw new Error(
          `[Nightwatch Egress] Blocked outbound request containing sensitive secret pattern (${secretHits.map((s) => s.label).join(', ')}).`
        );
      }
    }
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const gate = gateOutboundUrlWithNightwatch(currentUrl, {
      purpose: options.purpose,
      customBaseDir: options.customBaseDir,
      recordBlockedSignal: true
    });
    if (!gate.allowed) {
      throw new Error(`[Nightwatch Egress] ${gate.reason}`);
    }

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
      }
    }

    const res = await fetchFn(currentUrl, {
      ...currentInit,
      redirect: 'manual',
      signal: currentInit.signal || AbortSignal.timeout(options.timeoutMs ?? 8500)
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      currentUrl = new URL(loc, currentUrl).href;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && (currentInit.method || 'GET').toUpperCase() === 'POST')) {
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
