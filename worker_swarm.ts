import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  listCircuitBreakers,
  redactSecrets,
  verifyIntegrityBaselines,
  withNightwatchFileLock
} from './nightwatch/index.js';
import { searchUnifiedAndCenturyMemories } from './larua_memory_engine.js';
import { autonomousSearch } from './autonomous_web_engine.js';
import { listRecoveryIncidents } from './error_handoff.js';
import { appendToLedger } from './sovereign_spine.js';

export type SwarmWorkerRole =
  | 'code_auditor'
  | 'document_synthesizer'
  | 'research_hound'
  | 'workspace_checker';

export type SwarmWorkerStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface SwarmWorkerSpec {
  id?: string;
  role: SwarmWorkerRole;
  title: string;
  query?: string;
  targetPaths?: string[];
  allowWeb?: boolean;
  timeoutMs?: number;
}

export interface SwarmWorkerResultRecord {
  workerId: string;
  role: SwarmWorkerRole;
  title: string;
  status: SwarmWorkerStatus;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  summary: string;
  findings: string[];
  sources: string[];
  error?: string;
}

export interface SwarmRunRecord {
  id: string;
  objective: string;
  status: 'queued' | 'running' | 'completed' | 'partial_failure' | 'cancelled';
  maxConcurrency: number;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  workers: SwarmWorkerResultRecord[];
  synthesis?: string;
}

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const SWARM_FILE = 'swarm_runs.json';
const SWARM_LOCK = 'swarm_runs.lock';
const MAX_STORED_RUNS = 40;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.sovereign_state', '.aistudio']);

const activeControllers = new Map<string, AbortController>();

function resolveDir(customBaseDir?: string, customRoot?: string): string {
  if (customBaseDir) return path.resolve(customBaseDir);
  if (customRoot) return path.join(path.resolve(customRoot), '.sovereign_state');
  return DEFAULT_STATE_DIR;
}

function readRuns(customBaseDir?: string, customRoot?: string): SwarmRunRecord[] {
  const filePath = path.join(resolveDir(customBaseDir, customRoot), SWARM_FILE);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as SwarmRunRecord[]) : [];
  } catch {
    return [];
  }
}

function mutateRuns<T>(
  fn: (runs: SwarmRunRecord[]) => { next: SwarmRunRecord[]; result: T },
  customBaseDir?: string,
  customRoot?: string
): T {
  const dir = resolveDir(customBaseDir, customRoot);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, SWARM_FILE);
  const lockPath = path.join(dir, SWARM_LOCK);
  return withNightwatchFileLock(lockPath, () => {
    const current = readRuns(customBaseDir, customRoot);
    const { next, result } = fn(current);
    const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(next.slice(0, MAX_STORED_RUNS), null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
    return result;
  });
}

export function listSwarmRuns(
  options: { limit?: number; customBaseDir?: string; customRoot?: string } = {}
): SwarmRunRecord[] {
  const limit = Math.max(1, Math.min(options.limit ?? 20, MAX_STORED_RUNS));
  return readRuns(options.customBaseDir, options.customRoot).slice(0, limit);
}

export function getSwarmRun(
  runId: string,
  options: { customBaseDir?: string; customRoot?: string } = {}
): SwarmRunRecord | null {
  return readRuns(options.customBaseDir, options.customRoot).find((r) => r.id === runId) || null;
}

export function cancelSwarmRun(
  runId: string,
  options: { customBaseDir?: string; customRoot?: string } = {}
): boolean {
  const ctrl = activeControllers.get(runId);
  if (ctrl) {
    ctrl.abort();
  }
  const existing = getSwarmRun(runId, options);
  if (!existing || existing.status === 'completed' || existing.status === 'cancelled') {
    return false;
  }
  mutateRuns(
    (runs) => {
      const next = runs.map((r) => {
        if (r.id !== runId) return r;
        return {
          ...r,
          status: 'cancelled' as const,
          completedAt: new Date().toISOString(),
          workers: r.workers.map((w) =>
            w.status === 'queued' || w.status === 'running'
              ? { ...w, status: 'cancelled' as const, summary: 'Cancelled by request.', completedAt: new Date().toISOString() }
              : w
          )
        };
      });
      return { next, result: true };
    },
    options.customBaseDir,
    options.customRoot
  );
  return true;
}

function safeListFiles(rootDir: string, exts: Set<string>, limit = 60): string[] {
  const results: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || results.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= limit) break;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) {
          walk(path.join(dir, ent.name), depth + 1);
        }
        continue;
      }
      const lower = ent.name.toLowerCase();
      if (lower === '.env' || (lower.startsWith('.env.') && !lower.endsWith('.example'))) continue;
      if (exts.has(path.extname(lower))) {
        results.push(path.relative(rootDir, path.join(dir, ent.name)).replace(/\\/g, '/'));
      }
    }
  };
  walk(rootDir, 0);
  return results;
}

async function executeSingleWorker(
  spec: SwarmWorkerSpec,
  ctx: { workspaceRoot: string; customBaseDir?: string; signal: AbortSignal }
): Promise<Omit<SwarmWorkerResultRecord, 'workerId' | 'role' | 'title' | 'startedAt' | 'completedAt' | 'durationMs'>> {
  if (ctx.signal.aborted) {
    return { status: 'cancelled', summary: 'Cancelled before execution.', findings: [], sources: [] };
  }

  switch (spec.role) {
    case 'code_auditor': {
      const files =
        spec.targetPaths && spec.targetPaths.length > 0
          ? spec.targetPaths.filter((p) => {
              const resolved = path.resolve(ctx.workspaceRoot, p);
              return resolved.startsWith(ctx.workspaceRoot + path.sep) && fs.existsSync(resolved) && fs.statSync(resolved).isFile();
            })
          : safeListFiles(ctx.workspaceRoot, new Set(['.ts', '.tsx', '.js']), 25);

      const findings: string[] = [];
      const sources: string[] = [];
      for (const rel of files.slice(0, 15)) {
        if (ctx.signal.aborted) break;
        const full = path.join(ctx.workspaceRoot, rel);
        let text = '';
        try {
          text = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        sources.push(rel);
        const lines = text.split('\n').length;
        const todos = (text.match(/\b(TODO|FIXME|HACK|XXX)\b/g) || []).length;
        const emptyCatches = (text.match(/catch\s*(?:\([^)]*\))?\s*\{\s*\}/g) || []).length;
        if (todos > 0) findings.push(`${rel}: ${todos} TODO/FIXME marker(s)`);
        if (emptyCatches > 0) findings.push(`${rel}: ${emptyCatches} silent empty catch block(s)`);
        if (lines > 1500) findings.push(`${rel}: large module (${lines} lines) — candidate for modularization`);
      }
      return {
        status: 'completed',
        summary: `Audited ${sources.length} source file(s); flagged ${findings.length} maintainability observation(s).`,
        findings: findings.slice(0, 20),
        sources
      };
    }

    case 'document_synthesizer': {
      const query = String(spec.query || '').trim();
      const terms = query
        .toLowerCase()
        .replace(/[^a-z0-9_\-\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3);
      const docFiles =
        spec.targetPaths && spec.targetPaths.length > 0
          ? spec.targetPaths
          : safeListFiles(ctx.workspaceRoot, new Set(['.md', '.txt']), 30);

      const findings: string[] = [];
      const sources: string[] = [];
      for (const rel of docFiles.slice(0, 20)) {
        if (ctx.signal.aborted) break;
        const resolved = path.resolve(ctx.workspaceRoot, rel);
        if (!resolved.startsWith(ctx.workspaceRoot + path.sep) || !fs.existsSync(resolved)) continue;
        let text = '';
        try {
          text = fs.readFileSync(resolved, 'utf8');
        } catch {
          continue;
        }
        const hay = `${rel.toLowerCase()} ${text.toLowerCase()}`;
        const matched = terms.length === 0 || terms.some((t) => hay.includes(t));
        if (!matched) continue;
        sources.push(rel);
        const excerpt = redactSecrets(text.slice(0, 220).replace(/\s+/g, ' ').trim()).redactedText;
        findings.push(`${rel}: ${excerpt}`);
      }
      return {
        status: 'completed',
        summary: `Synthesized ${sources.length} relevant document(s) for "${query || 'workspace docs'}".`,
        findings: findings.slice(0, 15),
        sources
      };
    }

    case 'research_hound': {
      const query = String(spec.query || '').trim();
      const findings: string[] = [];
      const sources: string[] = [];
      if (query) {
        try {
          const mem = searchUnifiedAndCenturyMemories({ query, limit: 5, customBaseDir: ctx.customBaseDir });
          for (const h of mem.results) {
            findings.push(`[memory:${h.item.key}] ${redactSecrets(h.item.content).redactedText.slice(0, 200)}`);
            sources.push(`memory:${h.item.key}`);
          }
          for (const ch of mem.centuryHits) {
            findings.push(`[century:${ch.topic || ch.id}] ${redactSecrets(ch.content).redactedText.slice(0, 200)}`);
            sources.push(`century:${ch.id}`);
          }
        } catch {}
        if (spec.allowWeb && !ctx.signal.aborted) {
          try {
            const web = await autonomousSearch(query, 4);
            for (const r of web.results || []) {
              findings.push(`[web] ${r.title}: ${redactSecrets(r.snippet || '').redactedText.slice(0, 160)}`);
              sources.push(r.url);
            }
          } catch (err: any) {
            findings.push(`[web] Search unavailable: ${redactSecrets(err?.message || 'error').redactedText.slice(0, 120)}`);
          }
        }
      }
      return {
        status: 'completed',
        summary: `Collected ${findings.length} evidence item(s) across memory${spec.allowWeb ? ' and web' : ''}.`,
        findings: findings.slice(0, 20),
        sources: sources.slice(0, 20)
      };
    }

    case 'workspace_checker': {
      const findings: string[] = [];
      const sources: string[] = ['nightwatch.integrity', 'nightwatch.circuit_breakers', 'error_handoff.incidents'];
      try {
        const integrity = verifyIntegrityBaselines({
          workspaceRoot: ctx.workspaceRoot,
          customBaseDir: ctx.customBaseDir
        });
        findings.push(
          integrity.ok
            ? `Integrity baselines verified (${integrity.baselineCount || 0} tracked, 0 drifted).`
            : `Integrity drift detected: ${(integrity.drifts || []).map((d) => d.relativePath).join(', ') || 'unknown files'}`
        );
      } catch {
        findings.push('Integrity baselines not initialized in this workspace scope.');
      }
      try {
        const breakers = listCircuitBreakers(ctx.customBaseDir);
        const nonClosed = breakers.filter((b) => b.state !== 'closed');
        findings.push(
          nonClosed.length === 0
            ? `All ${breakers.length} subsystem circuit breakers closed.`
            : `Non-closed breakers: ${nonClosed.map((b) => `${b.subsystem}=${b.state}`).join(', ')}`
        );
      } catch {}
      const incidents = listRecoveryIncidents({
        customBaseDir: ctx.customBaseDir,
        customRoot: ctx.workspaceRoot,
        limit: 20
      });
      const open = incidents.filter((i) => i.status !== 'resolved_routinely' && i.status !== 'patch_verified_applied');
      findings.push(`Recovery incidents: ${open.length} open / ${incidents.length} total tracked.`);
      return {
        status: 'completed',
        summary: `Checked runtime health, baselines, circuit breakers, and recovery incidents.`,
        findings,
        sources
      };
    }
  }
}

/**
 * Spins up specialized background workers concurrently with bounded concurrency,
 * per-worker timeouts, cancellation support, and one unified aggregated synthesis.
 */
export async function startSwarmRun(input: {
  objective: string;
  workers: SwarmWorkerSpec[];
  maxConcurrency?: number;
  customBaseDir?: string;
  customRoot?: string;
  waitForCompletion?: boolean;
  onComplete?: (run: SwarmRunRecord) => void;
}): Promise<SwarmRunRecord> {
  const objective = redactSecrets(String(input.objective || 'Multi-worker analysis').trim()).redactedText.slice(0, 300);
  const maxConcurrency = Math.max(1, Math.min(input.maxConcurrency ?? 3, 4));
  const workspaceRoot = input.customRoot ? path.resolve(input.customRoot) : process.cwd();
  const runId = `swm_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const createdAt = new Date().toISOString();

  const specs = (input.workers || []).slice(0, 8);
  const initialWorkers: SwarmWorkerResultRecord[] = specs.map((s, idx) => ({
    workerId: s.id || `w_${idx + 1}_${crypto.randomBytes(2).toString('hex')}`,
    role: s.role,
    title: redactSecrets(s.title || `${s.role} #${idx + 1}`).redactedText.slice(0, 120),
    status: 'queued',
    summary: 'Queued for execution',
    findings: [],
    sources: []
  }));

  const run: SwarmRunRecord = {
    id: runId,
    objective,
    status: 'running',
    maxConcurrency,
    createdAt,
    startedAt: createdAt,
    workers: initialWorkers
  };

  mutateRuns((runs) => ({ next: [run, ...runs], result: undefined }), input.customBaseDir, input.customRoot);

  const controller = new AbortController();
  activeControllers.set(runId, controller);

  const runner = (async () => {
    let cursor = 0;

    const executeSlot = async () => {
      while (cursor < specs.length && !controller.signal.aborted) {
        const idx = cursor++;
        const spec = specs[idx];
        const workerId = initialWorkers[idx].workerId;
        const workerStartMs = Date.now();
        const startedIso = new Date(workerStartMs).toISOString();

        mutateRuns(
          (runs) => ({
            next: runs.map((r) =>
              r.id === runId
                ? {
                    ...r,
                    workers: r.workers.map((w) =>
                      w.workerId === workerId
                        ? { ...w, status: 'running' as const, startedAt: startedIso, summary: 'Running…' }
                        : w
                    )
                  }
                : r
            ),
            result: undefined
          }),
          input.customBaseDir,
          input.customRoot
        );

        let result: Omit<SwarmWorkerResultRecord, 'workerId' | 'role' | 'title' | 'startedAt' | 'completedAt' | 'durationMs'>;
        const timeoutMs = Math.max(1000, Math.min(spec.timeoutMs ?? 20_000, 45_000));
        try {
          result = await Promise.race([
            executeSingleWorker(spec, {
              workspaceRoot,
              customBaseDir: input.customBaseDir,
              signal: controller.signal
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`Worker timed out after ${timeoutMs}ms`)), timeoutMs)
            )
          ]);
        } catch (err: any) {
          result = {
            status: controller.signal.aborted ? 'cancelled' : 'failed',
            summary: redactSecrets(err?.message || 'Worker execution failed').redactedText.slice(0, 200),
            findings: [],
            sources: [],
            error: redactSecrets(err?.message || 'Worker execution failed').redactedText.slice(0, 240)
          };
        }

        const completedIso = new Date().toISOString();
        const durationMs = Math.max(0, Date.now() - workerStartMs);
        mutateRuns(
          (runs) => ({
            next: runs.map((r) =>
              r.id === runId
                ? {
                    ...r,
                    workers: r.workers.map((w) =>
                      w.workerId === workerId
                        ? { ...w, ...result, completedAt: completedIso, durationMs }
                        : w
                    )
                  }
                : r
            ),
            result: undefined
          }),
          input.customBaseDir,
          input.customRoot
        );
      }
    };

    try {
      const slotCount = Math.min(maxConcurrency, Math.max(1, specs.length));
      await Promise.all(Array.from({ length: slotCount }, () => executeSlot()));

      const finalRun = mutateRuns(
        (runs) => {
          const target = runs.find((r) => r.id === runId);
          if (!target) return { next: runs, result: run };
          const anyFailed = target.workers.some((w) => w.status === 'failed');
          const cancelled = controller.signal.aborted || target.workers.some((w) => w.status === 'cancelled');
          const nextStatus: SwarmRunRecord['status'] = cancelled
            ? 'cancelled'
            : anyFailed
            ? 'partial_failure'
            : 'completed';
          const synthesisLines = [
            `Swarm "${target.objective}" finished (${nextStatus}): ${target.workers.filter((w) => w.status === 'completed').length}/${target.workers.length} worker(s) completed.`
          ];
          for (const w of target.workers) {
            synthesisLines.push(`- [${w.role}] ${w.title}: ${w.summary}`);
          }
          const updated: SwarmRunRecord = {
            ...target,
            status: nextStatus,
            completedAt: new Date().toISOString(),
            synthesis: synthesisLines.join('\n')
          };
          return {
            next: runs.map((r) => (r.id === runId ? updated : r)),
            result: updated
          };
        },
        input.customBaseDir,
        input.customRoot
      );

      appendToLedger(
        'SWARM_RUN_FINISHED',
        { runId: finalRun.id, status: finalRun.status, workerCount: finalRun.workers.length },
        input.customBaseDir
      );
      if (input.onComplete) input.onComplete(finalRun);
      return finalRun;
    } finally {
      activeControllers.delete(runId);
    }
  })();

  if (input.waitForCompletion) {
    return await runner;
  }
  void runner.catch(() => {});
  return run;
}
