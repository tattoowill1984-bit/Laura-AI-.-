import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  appendLedgerEvent,
  redactSecrets,
  withNightwatchFileLock
} from '../../nightwatch/index.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStateBaseDir,
  resolveStatePaths
} from '../core/stateStore.js';
import {
  listAgentConfigVersions,
  listAgentSkills,
  type AgentSkillRecord
} from './agentConfigAndSkills.js';
import {
  startSwarmRun,
  type SwarmWorkerRole
} from '../../worker_swarm.js';

export type AgentPrivilegeTier = 'INSPECT' | 'OPERATE';

export interface SpecialistResourceBudget {
  maxTasks: number;
  maxDurationMs: number;
  maxMemoryBytes: number;
}

export interface SpecialistAgentRecord {
  id: string;
  name: string;
  role: SwarmWorkerRole;
  status: 'active' | 'terminated' | 'exhausted';
  parentAgentId: string;
  privilegeTier: AgentPrivilegeTier;
  tokenHashSha256: string;
  inheritedSkillIds: string[];
  inheritedConfigVersion: number | null;
  inheritedConfigHash: string | null;
  operatingContext: string;
  isolatedStateDir: string;
  budget: SpecialistResourceBudget;
  tasksCompleted: number;
  tasksFailed: number;
  totalDurationMs: number;
  createdAt: string;
  terminatedAt?: string;
  lastActiveAt: string;
}

interface SpecialistStore {
  agents: SpecialistAgentRecord[];
  maxConcurrentAgents: number;
  updatedAt: string;
}

const AGENTS_FILE = 'specialist_agents.json';
const AGENTS_LOCK = 'specialist_agents.lock';
const DEFAULT_MAX_CONCURRENT_AGENTS = 4;
const PRIVILEGE_RANK: Record<string, number> = {
  INSPECT: 1,
  OPERATE: 2,
  ADMINISTER: 3
};

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function constantTimeTokenMatch(rawToken: string, expectedSha256: string): boolean {
  const actual = Buffer.from(hashToken(rawToken), 'hex');
  const expected = Buffer.from(expectedSha256, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function resolveAgentsStorePaths(customBaseDir?: string) {
  return resolveStatePaths(AGENTS_FILE, {
    customBaseDir,
    lockFilename: AGENTS_LOCK
  });
}

function readAgentsStore(customBaseDir?: string): SpecialistStore {
  const { filePath } = resolveAgentsStorePaths(customBaseDir);
  const parsed = readJsonSync<Partial<SpecialistStore> | null>(filePath, null);
  if (parsed && Array.isArray(parsed.agents)) {
    return {
      agents: parsed.agents as SpecialistAgentRecord[],
      maxConcurrentAgents:
        typeof parsed.maxConcurrentAgents === 'number'
          ? Math.max(1, Math.min(8, parsed.maxConcurrentAgents))
          : DEFAULT_MAX_CONCURRENT_AGENTS,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString()
    };
  }
  return {
    agents: [],
    maxConcurrentAgents: DEFAULT_MAX_CONCURRENT_AGENTS,
    updatedAt: new Date().toISOString()
  };
}

function safePublicAgentView(agent: SpecialistAgentRecord): Omit<SpecialistAgentRecord, 'tokenHashSha256'> & { tokenHashPrefix: string } {
  const { tokenHashSha256, ...rest } = agent;
  return {
    ...rest,
    tokenHashPrefix: tokenHashSha256.slice(0, 12)
  };
}

export function listSpecialistAgents(customBaseDir?: string) {
  return readAgentsStore(customBaseDir).agents.map(safePublicAgentView);
}

/**
 * Provisions an independent, authenticated specialist agent instance inheriting
 * approved skills, versioned config, and scoped operating context—enforcing
 * privilege ceilings, concurrency limits (no uncontrolled replication), isolated
 * per-agent state directories, resource budgets, and Nightwatch ledger logging.
 */
export function spawnSpecialistAgent(input: {
  name: string;
  role: SwarmWorkerRole;
  parentAgentId?: string;
  parentPrivilegeTier?: 'INSPECT' | 'OPERATE' | 'ADMINISTER';
  requestedPrivilegeTier?: AgentPrivilegeTier;
  requestedSkillIds?: string[];
  operatingContext?: string;
  budget?: Partial<SpecialistResourceBudget>;
  maxConcurrentAgents?: number;
  customBaseDir?: string;
}): {
  ok: boolean;
  error?: string;
  agent?: ReturnType<typeof safePublicAgentView>;
  instanceToken?: string;
} {
  const baseDir = resolveStateBaseDir({ customBaseDir: input.customBaseDir });
  const { filePath, lockPath } = resolveAgentsStorePaths(input.customBaseDir);
  ensureDir(baseDir);

  const parentTier = input.parentPrivilegeTier || 'OPERATE';
  const requestedTier: AgentPrivilegeTier =
    input.requestedPrivilegeTier === 'OPERATE' ? 'OPERATE' : 'INSPECT';

  // Prevent privilege escalation: child cannot exceed parent privilege ceiling or obtain ADMINISTER
  if ((PRIVILEGE_RANK[requestedTier] || 99) > (PRIVILEGE_RANK[parentTier] || 0)) {
    appendLedgerEvent(
      {
        eventType: 'AGENT_SPAWN_BLOCKED',
        actor: input.parentAgentId || 'larua_primary',
        summary: `Blocked privilege escalation attempt spawning "${input.name}" (${requestedTier} > ${parentTier}).`
      },
      input.customBaseDir
    );
    return {
      ok: false,
      error: `Privilege escalation denied: child tier ${requestedTier} exceeds parent ceiling ${parentTier}.`
    };
  }

  const allSkills: AgentSkillRecord[] = listAgentSkills(input.customBaseDir);
  const approvedSkills = allSkills.filter((s) => s.enabled);
  const approvedById = new Set(approvedSkills.map((s) => s.id));
  const inheritedSkillIds = Array.isArray(input.requestedSkillIds) && input.requestedSkillIds.length > 0
    ? input.requestedSkillIds.filter((id) => approvedById.has(id))
    : approvedSkills.map((s) => s.id);

  const latestConfig = listAgentConfigVersions(input.customBaseDir)[0];
  const nowIso = new Date().toISOString();
  const agentId = `agt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const rawToken = `lra_${crypto.randomBytes(24).toString('base64url')}`;

  // Isolated per-agent state directory strictly contained within baseDir/agents/
  const agentsRoot = path.resolve(baseDir, 'agents');
  const isolatedStateDir = path.resolve(agentsRoot, agentId);
  if (!isolatedStateDir.startsWith(agentsRoot + path.sep)) {
    return { ok: false, error: 'Agent isolation path validation failed.' };
  }

  const result = withNightwatchFileLock(
    lockPath!,
    () => {
      const store = readAgentsStore(input.customBaseDir);
      const maxConcurrent =
        typeof input.maxConcurrentAgents === 'number'
          ? Math.max(1, Math.min(8, Math.round(input.maxConcurrentAgents)))
          : store.maxConcurrentAgents;
      const activeCount = store.agents.filter((a) => a.status === 'active').length;

      if (activeCount >= maxConcurrent) {
        appendLedgerEvent(
          {
            eventType: 'AGENT_REPLICATION_CAPPED',
            actor: input.parentAgentId || 'larua_primary',
            summary: `Blocked replication of "${input.name}": active count ${activeCount} reached cap ${maxConcurrent}.`
          },
          input.customBaseDir
        );
        return {
          ok: false as const,
          error: `Replication limit reached (${activeCount}/${maxConcurrent} active specialist agents). Terminate an idle agent first.`
        };
      }

      ensureDir(isolatedStateDir);

      const budget: SpecialistResourceBudget = {
        maxTasks: Math.max(1, Math.min(50, Math.round(input.budget?.maxTasks ?? 5))),
        maxDurationMs: Math.max(1000, Math.min(120_000, Math.round(input.budget?.maxDurationMs ?? 30_000))),
        maxMemoryBytes: Math.max(1_048_576, Math.min(268_435_456, Math.round(input.budget?.maxMemoryBytes ?? 67_108_864)))
      };

      const record: SpecialistAgentRecord = {
        id: agentId,
        name: redactSecrets(String(input.name || `${input.role} specialist`).trim()).redactedText.slice(0, 80),
        role: input.role,
        status: 'active',
        parentAgentId: input.parentAgentId || 'larua_primary',
        privilegeTier: requestedTier,
        tokenHashSha256: hashToken(rawToken),
        inheritedSkillIds,
        inheritedConfigVersion: latestConfig?.version ?? null,
        inheritedConfigHash: latestConfig?.sha256 ? latestConfig.sha256.slice(0, 16) : null,
        operatingContext: redactSecrets(String(input.operatingContext || '').trim()).redactedText.slice(0, 600),
        isolatedStateDir,
        budget,
        tasksCompleted: 0,
        tasksFailed: 0,
        totalDurationMs: 0,
        createdAt: nowIso,
        lastActiveAt: nowIso
      };

      atomicWriteJsonSync(
        path.join(isolatedStateDir, 'identity.json'),
        {
          id: record.id,
          name: record.name,
          role: record.role,
          privilegeTier: record.privilegeTier,
          parentAgentId: record.parentAgentId,
          inheritedSkillIds: record.inheritedSkillIds,
          inheritedConfigVersion: record.inheritedConfigVersion,
          budget: record.budget,
          createdAt: record.createdAt
        },
        { spaces: 2, mode: 0o600, ensureParent: false }
      );

      store.agents.unshift(record);
      store.updatedAt = nowIso;
      atomicWriteJsonSync(filePath, { ...store, agents: store.agents.slice(0, 50) }, { spaces: 2, ensureParent: false });

      appendLedgerEvent(
        {
          eventType: 'AGENT_SPAWNED',
          actor: record.parentAgentId,
          summary: `Spawned specialist "${record.name}" (${record.id}, role=${record.role}, tier=${record.privilegeTier}, maxTasks=${budget.maxTasks}).`,
          details: {
            agentId: record.id,
            role: record.role,
            privilegeTier: record.privilegeTier,
            inheritedSkillsCount: inheritedSkillIds.length,
            configVersion: record.inheritedConfigVersion
          }
        },
        input.customBaseDir
      );

      return {
        ok: true as const,
        agent: safePublicAgentView(record),
        instanceToken: rawToken
      };
    },
    { customBaseDir: input.customBaseDir }
  );

  return result;
}

/**
 * Executes a bounded task on an authenticated specialist agent instance while
 * enforcing instance token auth, active lifecycle, task budget, and workspace isolation.
 */
export async function runSpecialistAgentTask(input: {
  agentId: string;
  instanceToken: string;
  objective: string;
  query?: string;
  targetPaths?: string[];
  workspaceRoot?: string;
  customBaseDir?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  summary?: string;
  findings?: string[];
  sources?: string[];
  durationMs?: number;
  remainingTasks?: number;
}> {
  const { filePath, lockPath } = resolveAgentsStorePaths(input.customBaseDir);
  const storeBefore = readAgentsStore(input.customBaseDir);
  const target = storeBefore.agents.find((a) => a.id === input.agentId);

  if (!target) return { ok: false, error: 'Specialist agent not found.' };
  if (target.status !== 'active') {
    return { ok: false, error: `Specialist agent is ${target.status} and cannot execute tasks.` };
  }
  if (!input.instanceToken || !constantTimeTokenMatch(input.instanceToken, target.tokenHashSha256)) {
    appendLedgerEvent(
      {
        eventType: 'AGENT_AUTH_DENIED',
        actor: input.agentId,
        summary: `Rejected unauthenticated task attempt for specialist "${target.name}" (${target.id}).`
      },
      input.customBaseDir
    );
    return { ok: false, error: 'Invalid specialist agent instance token.' };
  }

  const usedTasks = target.tasksCompleted + target.tasksFailed;
  if (usedTasks >= target.budget.maxTasks) {
    withNightwatchFileLock(
      lockPath!,
      () => {
        const s = readAgentsStore(input.customBaseDir);
        const rec = s.agents.find((a) => a.id === input.agentId);
        if (rec) {
          rec.status = 'exhausted';
          rec.lastActiveAt = new Date().toISOString();
          atomicWriteJsonSync(filePath, s, { spaces: 2, ensureParent: false });
        }
      },
      { customBaseDir: input.customBaseDir }
    );
    return { ok: false, error: `Task budget exhausted (${usedTasks}/${target.budget.maxTasks}).` };
  }

  const rootResolved = input.workspaceRoot ? path.resolve(input.workspaceRoot) : process.cwd();
  const safeTargets = (input.targetPaths || []).filter((p) => {
    const resolved = path.resolve(rootResolved, p);
    return resolved.startsWith(rootResolved + path.sep);
  });

  const startedMs = Date.now();
  const swarmRun = await startSwarmRun({
    objective: `[${target.name}] ${input.objective.slice(0, 140)}`,
    workers: [
      {
        role: target.role,
        title: `${target.name} task`,
        query: input.query || input.objective.slice(0, 140),
        targetPaths: safeTargets.length > 0 ? safeTargets : undefined,
        allowWeb: false,
        timeoutMs: Math.min(20_000, target.budget.maxDurationMs)
      }
    ],
    maxConcurrency: 1,
    customBaseDir: target.isolatedStateDir,
    customRoot: rootResolved,
    waitForCompletion: true
  });

  const durationMs = Math.max(0, Date.now() - startedMs);
  const workerRes = swarmRun.workers[0];
  const succeeded = workerRes?.status === 'completed';

  const remainingTasks = withNightwatchFileLock(
    lockPath!,
    () => {
      const s = readAgentsStore(input.customBaseDir);
      const rec = s.agents.find((a) => a.id === input.agentId);
      if (!rec) return 0;
      if (succeeded) rec.tasksCompleted += 1;
      else rec.tasksFailed += 1;
      rec.totalDurationMs += durationMs;
      rec.lastActiveAt = new Date().toISOString();
      const rem = Math.max(0, rec.budget.maxTasks - (rec.tasksCompleted + rec.tasksFailed));
      if (rem === 0) rec.status = 'exhausted';
      atomicWriteJsonSync(filePath, s, { spaces: 2, ensureParent: false });
      return rem;
    },
    { customBaseDir: input.customBaseDir }
  );

  appendLedgerEvent(
    {
      eventType: succeeded ? 'AGENT_TASK_COMPLETED' : 'AGENT_TASK_FAILED',
      actor: target.id,
      summary: `${target.name} task ${succeeded ? 'completed' : 'failed'} in ${durationMs}ms (remaining budget: ${remainingTasks}).`
    },
    input.customBaseDir
  );

  return {
    ok: succeeded,
    summary: workerRes?.summary || 'No output',
    findings: workerRes?.findings || [],
    sources: workerRes?.sources || [],
    durationMs,
    remainingTasks,
    ...(!succeeded ? { error: workerRes?.error || 'Specialist worker failed' } : {})
  };
}

/**
 * Cleanly terminates a specialist agent, revoking its instance token hash,
 * releasing its concurrency slot, and recording the termination in Nightwatch.
 */
export function terminateSpecialistAgent(
  agentId: string,
  reason = 'Completed lifecycle',
  customBaseDir?: string
): { ok: boolean; error?: string; agent?: ReturnType<typeof safePublicAgentView> } {
  const { filePath, lockPath } = resolveAgentsStorePaths(customBaseDir);
  return withNightwatchFileLock(
    lockPath!,
    () => {
      const store = readAgentsStore(customBaseDir);
      const rec = store.agents.find((a) => a.id === agentId);
      if (!rec) return { ok: false, error: 'Specialist agent not found.' };
      if (rec.status === 'terminated') return { ok: true, agent: safePublicAgentView(rec) };

      rec.status = 'terminated';
      rec.terminatedAt = new Date().toISOString();
      rec.lastActiveAt = rec.terminatedAt;
      // Rotate token hash to unguessable random value so old token is immediately revoked
      rec.tokenHashSha256 = hashToken(`revoked_${crypto.randomBytes(24).toString('hex')}`);
      atomicWriteJsonSync(filePath, store, { spaces: 2, ensureParent: false });

      appendLedgerEvent(
        {
          eventType: 'AGENT_TERMINATED',
          actor: rec.parentAgentId,
          summary: `Terminated specialist "${rec.name}" (${rec.id}): ${redactSecrets(reason).redactedText.slice(0, 120)}.`,
          details: {
            agentId: rec.id,
            tasksCompleted: rec.tasksCompleted,
            tasksFailed: rec.tasksFailed,
            totalDurationMs: rec.totalDurationMs
          }
        },
        customBaseDir
      );

      // Remove identity artifact inside isolated state dir if present
      try {
        const idFile = path.join(rec.isolatedStateDir, 'identity.json');
        if (fs.existsSync(idFile)) fs.unlinkSync(idFile);
      } catch {
        // Non-fatal
      }

      return { ok: true, agent: safePublicAgentView(rec) };
    },
    { customBaseDir }
  );
}
