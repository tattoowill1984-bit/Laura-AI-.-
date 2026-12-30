import express, { type Request, type Response, type Router } from 'express';
import type { SwarmWorkerRole, SwarmWorkerSpec } from '../../worker_swarm.js';
import {
  buildBehavioralRulePromptBlock,
  buildFunctionalSelfModel,
  compactContextTurns,
  createAgentConfigVersion,
  deleteAgentSkill,
  diffAgentConfigVersions,
  discoverTools,
  exportContinuityManifest,
  getAgenticObservabilitySnapshot,
  getCompactionStats,
  identifyRepeatedFailureClusters,
  listAgentConfigVersions,
  listAgentSkills,
  listAgentTraces,
  listBehavioralRules,
  listEvolutionHistory,
  listSpecialistAgents,
  matchSkillsForPrompt,
  rollbackAgentConfigToVersion,
  runBehavioralFeedbackCycle,
  runEvaluatedDelegation,
  runEvolutionBenchmarkSuite,
  runRecursiveEvolutionCycle,
  runSpecialistAgentTask,
  setBehavioralRuleStatus,
  spawnSpecialistAgent,
  terminateSpecialistAgent,
  toggleAgentSkill,
  upsertAgentSkill,
  verifyAndImportContinuityManifest,
  getLatestCognitiveLoopSnapshot,
  runUnifiedCognitiveLoopCycle,
  evaluateConstrainedActionPolicy,
  getAutonomousObjectiveStatus,
  runAutonomousObjectiveCycle,
  type CandidateActionInput,
  type BehavioralRuleStatus,
  type BehavioralRuleTarget,
  type CompactableTurn
} from '../agentic/index.js';

const VALID_SWARM_ROLES = new Set<SwarmWorkerRole>([
  'code_auditor',
  'document_synthesizer',
  'research_hound',
  'workspace_checker'
]);

const VALID_RULE_STATUSES = new Set<BehavioralRuleStatus>([
  'candidate',
  'active',
  'validated_helpful',
  'ineffective',
  'rolled_back',
  'blocked_by_boundary'
]);

const VALID_RULE_TARGETS = new Set<BehavioralRuleTarget>([
  'instructions',
  'memory',
  'tool_strategy',
  'execution_policy'
]);

export interface AgenticRouterAuth {
  authorizeRead: (req: Request) => boolean;
  authorizeWrite: (req: Request) => boolean;
}

export function createAgenticRouter(auth: AgenticRouterAuth): Router {
  const router = express.Router();

  const requireRead = (req: Request, res: Response): boolean => {
    if (!auth.authorizeRead(req)) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'INSPECT authorization required.' });
      return false;
    }
    return true;
  };

  const requireWrite = (req: Request, res: Response): boolean => {
    if (!auth.authorizeWrite(req)) {
      res.status(403).json({ success: false, error: 'FORBIDDEN', message: 'OPERATE authorization required.' });
      return false;
    }
    return true;
  };

  router.get('/overview', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const snapshot = getAgenticObservabilitySnapshot();
      res.json({ success: true, snapshot });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to load agentic overview' });
    }
  });

  // --- Closed-Loop Behavioral Feedback ---
  router.get('/feedback/clusters', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const minFailuresRaw = Number(req.query.minFailures ?? req.query.minOccurrences);
      const minFailures = Number.isFinite(minFailuresRaw) ? Math.max(1, Math.min(20, Math.round(minFailuresRaw))) : 2;
      const clusters = identifyRepeatedFailureClusters({ minFailures });
      res.json({ success: true, clusters });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to analyze failure clusters' });
    }
  });

  router.get('/feedback/rules', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const statusParam = typeof req.query.status === 'string' ? req.query.status : '';
      const status = VALID_RULE_STATUSES.has(statusParam as BehavioralRuleStatus)
        ? (statusParam as BehavioralRuleStatus)
        : undefined;
      const rules = listBehavioralRules({ status });
      res.json({
        success: true,
        rules,
        promptBlockPreview: buildBehavioralRulePromptBlock(6)
      });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to list behavioral rules' });
    }
  });

  router.post('/feedback/run', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const body = req.body || {};
      const result = runBehavioralFeedbackCycle({
        minFailures:
          typeof body.minFailures === 'number'
            ? body.minFailures
            : typeof body.minOccurrences === 'number'
            ? body.minOccurrences
            : undefined,
        minPostSamples: typeof body.minPostSamples === 'number' ? body.minPostSamples : undefined,
        autoActivateSafeRules:
          typeof body.autoActivateSafeRules === 'boolean'
            ? body.autoActivateSafeRules
            : typeof body.autoActivate === 'boolean'
            ? body.autoActivate
            : true,
        autoRollbackRegressed:
          typeof body.autoRollbackRegressed === 'boolean'
            ? body.autoRollbackRegressed
            : typeof body.autoRollbackRegressions === 'boolean'
            ? body.autoRollbackRegressions
            : true,
        proposeInstructionRefinements:
          typeof body.proposeInstructionRefinements === 'boolean'
            ? body.proposeInstructionRefinements
            : Boolean(body.proposeInstructionUpdates)
      });
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Feedback cycle failed' });
    }
  });

  router.post('/feedback/rules/:ruleId/:action', (req, res) => {
    if (!requireWrite(req, res)) return;
    const { ruleId, action } = req.params;
    if (action !== 'activate' && action !== 'rollback') {
      return res.status(400).json({ success: false, error: 'Action must be "activate" or "rollback".' });
    }
    try {
      const outcome = setBehavioralRuleStatus(ruleId, action);
      if (!outcome.success) {
        return res.status(outcome.error === 'Behavioral rule not found' ? 404 : 400).json({
          success: false,
          error: outcome.error || 'Rule update failed.'
        });
      }
      res.json({ success: true, rule: outcome.rule });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Rule update failed' });
    }
  });

  // --- Dynamic Tool Discovery ---
  router.get('/tools/discover', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const query = typeof req.query.query === 'string' ? req.query.query : undefined;
      const category = typeof req.query.category === 'string' && req.query.category !== 'all' ? req.query.category : undefined;
      const maxTierRaw = Number(req.query.maxTier);
      const maxTier =
        Number.isFinite(maxTierRaw) && maxTierRaw >= 1 && maxTierRaw <= 5
          ? (Math.round(maxTierRaw) as 1 | 2 | 3 | 4 | 5)
          : undefined;
      const limitRaw = Number(req.query.limit);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(60, Math.round(limitRaw))) : 40;
      const result = discoverTools({ query, category, maxTier, limit });
      res.json({ success: true, ...result });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Tool discovery failed' });
    }
  });

  // --- Context Compaction ---
  router.get('/context/stats', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      res.json({ success: true, stats: getCompactionStats() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to load compaction stats' });
    }
  });

  router.post('/context/compact', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const body = req.body || {};
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim()
        ? body.sessionId.trim().slice(0, 120)
        : 'lab_preview';
      const rawTurns = Array.isArray(body.turns) ? body.turns.slice(0, 200) : [];
      const turns: CompactableTurn[] = rawTurns
        .filter((t: any) => t && typeof t.content === 'string')
        .map((t: any) => ({
          role:
            t.role === 'assistant' || t.role === 'system' || t.role === 'tool'
              ? t.role
              : 'user',
          content: String(t.content).slice(0, 12000),
          ...(Array.isArray(t.toolNames)
            ? { toolNames: t.toolNames.map((n: any) => String(n).slice(0, 80)).slice(0, 10) }
            : typeof t.toolName === 'string'
            ? { toolNames: [t.toolName.slice(0, 80)] }
            : {}),
          ...(typeof t.timestamp === 'string' ? { timestamp: t.timestamp } : {})
        }));
      const keepRecent =
        typeof body.keepRecent === 'number' && Number.isFinite(body.keepRecent)
          ? Math.max(0, Math.min(20, Math.round(body.keepRecent)))
          : 2;
      const snapshot = compactContextTurns({
        sessionId,
        turns,
        keepRecent
      });
      res.json({ success: true, snapshot });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Context compaction failed' });
    }
  });

  // --- Reusable Skills Registry ---
  router.get('/skills', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      res.json({ success: true, skills: listAgentSkills() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to list skills' });
    }
  });

  router.post('/skills', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const body = req.body || {};
      const skill = upsertAgentSkill({
        id: typeof body.id === 'string' ? body.id : undefined,
        name: String(body.name || '').trim(),
        description: String(body.description || '').trim(),
        triggers: Array.isArray(body.triggers)
          ? body.triggers.map((t: any) => String(t)).slice(0, 15)
          : String(body.triggers || '')
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean)
              .slice(0, 15),
        instructions: String(body.instructions || '').trim(),
        recommendedTools: Array.isArray(body.recommendedTools)
          ? body.recommendedTools.map((t: any) => String(t)).slice(0, 12)
          : Array.isArray(body.preferredTools)
          ? body.preferredTools.map((t: any) => String(t)).slice(0, 12)
          : [],
        riskTier:
          body.riskTier === 'medium' || body.riskTier === 'high' ? body.riskTier : 'low',
        enabled: typeof body.enabled === 'boolean' ? body.enabled : true
      });
      res.json({ success: true, skill });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Failed to save skill' });
    }
  });

  router.post('/skills/:id/toggle', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const enabled = Boolean(req.body?.enabled);
      const skill = toggleAgentSkill(req.params.id, enabled);
      if (!skill) return res.status(404).json({ success: false, error: 'Skill not found.' });
      res.json({ success: true, skill });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Failed to toggle skill' });
    }
  });

  router.delete('/skills/:id', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const outcome = deleteAgentSkill(req.params.id);
      if (!outcome.deleted) {
        return res.status(400).json({ success: false, error: outcome.error || 'Could not delete skill.' });
      }
      res.json({ success: true, deleted: true });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Failed to delete skill' });
    }
  });

  router.post('/skills/match', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const prompt = String(req.body?.prompt || '').slice(0, 2000);
      const matches = matchSkillsForPrompt(prompt);
      res.json({ success: true, matches });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Skill matching failed' });
    }
  });

  // --- Versioned Agent Configurations ---
  router.get('/configs', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      res.json({ success: true, versions: listAgentConfigVersions() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to list config versions' });
    }
  });

  router.post('/configs', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const body = req.body || {};
      const label = String(body.label || '').trim() || `Snapshot ${new Date().toISOString().slice(0, 16)}`;
      const version = createAgentConfigVersion({
        label: label.slice(0, 120),
        author: typeof body.author === 'string' ? body.author.slice(0, 60) : 'owner',
        maxDelegationDepth:
          typeof body.maxDelegationDepth === 'number' ? body.maxDelegationDepth : undefined,
        contextCompactionKeepRecent:
          typeof body.contextCompactionKeepRecent === 'number' ? body.contextCompactionKeepRecent : undefined
      });
      res.json({ success: true, version });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Failed to create config snapshot' });
    }
  });

  router.get('/configs/diff', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const fromId = String(req.query.fromId || '');
      const toId = String(req.query.toId || '');
      if (!fromId || !toId) {
        return res.status(400).json({ success: false, error: 'fromId and toId query params are required.' });
      }
      const outcome = diffAgentConfigVersions(fromId, toId);
      if (!outcome.success) {
        return res.status(404).json({ success: false, error: outcome.error || 'Versions not found.' });
      }
      res.json({ success: true, diff: outcome.diff });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Failed to diff config versions' });
    }
  });

  router.post('/configs/:id/rollback', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const outcome = rollbackAgentConfigToVersion(req.params.id, 'owner');
      if (!outcome.success) {
        return res.status(404).json({ success: false, error: outcome.error || 'Rollback failed.' });
      }
      res.json({ success: true, version: outcome.version });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Rollback failed' });
    }
  });

  // --- Multi-Agent Delegation & Eval Traces ---
  router.get('/traces', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const limitRaw = Number(req.query.limit);
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.round(limitRaw))) : 20;
      res.json({ success: true, traces: listAgentTraces({ limit }) });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to list traces' });
    }
  });

  router.post('/delegation/run', async (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const objective = String(req.body?.objective || '').trim() || 'Evaluated multi-agent workspace audit';
      const rawWorkers = Array.isArray(req.body?.workers) ? req.body.workers.slice(0, 6) : [];
      const workers: SwarmWorkerSpec[] = rawWorkers
        .filter((w: any) => w && VALID_SWARM_ROLES.has(w.role as SwarmWorkerRole))
        .map((w: any, idx: number) => ({
          role: w.role as SwarmWorkerRole,
          title: typeof w.title === 'string' && w.title.trim() ? w.title.trim().slice(0, 120) : `${w.role} #${idx + 1}`,
          ...(typeof w.query === 'string' ? { query: w.query.slice(0, 240) } : {}),
          allowWeb: Boolean(w.allowWeb),
          ...(Array.isArray(w.targetPaths)
            ? { targetPaths: w.targetPaths.filter((p: any) => typeof p === 'string').slice(0, 10) }
            : {})
        }));

      if (workers.length === 0) {
        workers.push(
          { role: 'workspace_checker', title: 'Health & Integrity Check' },
          { role: 'code_auditor', title: 'Maintainability Spot Audit' }
        );
      }

      const result = await runEvaluatedDelegation({
        objective: objective.slice(0, 300),
        workers,
        maxConcurrency:
          typeof req.body?.maxConcurrency === 'number'
            ? Math.max(1, Math.min(4, Math.round(req.body.maxConcurrency)))
            : 3,
        autoCompact: typeof req.body?.autoCompact === 'boolean' ? req.body.autoCompact : true
      });
      res.json({ success: true, trace: result.trace, compaction: result.compaction });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Delegation run failed' });
    }
  });

  // --- Functional Self-Model ---
  router.get('/self-model', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const snapshot = buildFunctionalSelfModel({ currentActivity: 'Self-model inspection' });
      res.json({ success: true, selfModel: snapshot });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to build self-model' });
    }
  });

  // --- Governed Specialist Agent Replication ---
  router.get('/agents', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      res.json({ success: true, agents: listSpecialistAgents() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to list agents' });
    }
  });

  router.post('/agents/spawn', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const body = req.body || {};
      const role = VALID_SWARM_ROLES.has(body.role as SwarmWorkerRole)
        ? (body.role as SwarmWorkerRole)
        : 'workspace_checker';
      const outcome = spawnSpecialistAgent({
        name: String(body.name || '').trim() || `${role} specialist`,
        role,
        requestedPrivilegeTier: body.privilegeTier === 'OPERATE' ? 'OPERATE' : 'INSPECT',
        requestedSkillIds: Array.isArray(body.skillIds) ? body.skillIds.map(String) : undefined,
        operatingContext: typeof body.operatingContext === 'string' ? body.operatingContext : undefined,
        budget: body.budget && typeof body.budget === 'object' ? body.budget : undefined
      });
      if (!outcome.ok) {
        return res.status(400).json({ success: false, error: outcome.error });
      }
      res.status(201).json({ success: true, agent: outcome.agent, instanceToken: outcome.instanceToken });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Failed to spawn specialist agent' });
    }
  });

  router.post('/agents/:id/run', async (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const body = req.body || {};
      const token = String(req.headers['x-larua-agent-token'] || body.instanceToken || '');
      const outcome = await runSpecialistAgentTask({
        agentId: req.params.id,
        instanceToken: token,
        objective: String(body.objective || '').trim() || 'Scoped specialist task',
        query: typeof body.query === 'string' ? body.query : undefined,
        targetPaths: Array.isArray(body.targetPaths) ? body.targetPaths.map(String).slice(0, 10) : undefined
      });
      if (!outcome.ok) {
        return res.status(outcome.error?.includes('token') ? 403 : 400).json({ success: false, error: outcome.error });
      }
      res.json({ success: true, ...outcome });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Specialist task failed' });
    }
  });

  router.post('/agents/:id/terminate', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Owner requested termination';
      const outcome = terminateSpecialistAgent(req.params.id, reason);
      if (!outcome.ok) return res.status(404).json({ success: false, error: outcome.error });
      res.json({ success: true, agent: outcome.agent });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Termination failed' });
    }
  });

  // --- Recursive Evolution & Continuity ---
  router.get('/evolution/history', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      res.json({ success: true, ...listEvolutionHistory() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to load evolution history' });
    }
  });

  router.post('/evolution/benchmark', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const score = runEvolutionBenchmarkSuite({
        label: typeof req.body?.label === 'string' ? req.body.label.slice(0, 120) : undefined
      });
      res.json({ success: true, score });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Benchmark failed' });
    }
  });

  router.post('/evolution/cycle', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const outcome = runRecursiveEvolutionCycle({
        proposalLabel: String(req.body?.label || '').trim() || 'Automated evaluation cycle'
      });
      res.json({ success: true, outcome });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Evolution cycle failed' });
    }
  });

  router.get('/continuity/export', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      res.json({ success: true, manifest: exportContinuityManifest() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to export continuity manifest' });
    }
  });

  router.post('/continuity/import', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const manifest = req.body?.manifest;
      if (!manifest || typeof manifest !== 'object') {
        return res.status(400).json({ success: false, error: 'manifest object is required.' });
      }
      const outcome = verifyAndImportContinuityManifest(manifest);
      if (!outcome.ok) return res.status(400).json({ success: false, error: outcome.error });
      res.json({ success: true, ...outcome });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Manifest import failed' });
    }
  });

  // --- Unified 8-Stage Cognitive Loop & Constrained Policy ---
  router.get('/cognitive-loop', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      const existing = getLatestCognitiveLoopSnapshot();
      const snapshot = existing || runUnifiedCognitiveLoopCycle({ trigger: 'api_read_bootstrap' });
      res.json({ success: true, snapshot });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to load unified cognitive loop state' });
    }
  });

  router.post('/cognitive-loop/evaluate', (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const rawCandidates = Array.isArray(req.body?.candidateActions)
        ? (req.body.candidateActions as CandidateActionInput[]).slice(0, 25)
        : undefined;
      const runCycle = req.body?.runCycle !== false;
      const policyDecision = rawCandidates && rawCandidates.length > 0
        ? evaluateConstrainedActionPolicy(rawCandidates)
        : undefined;
      const snapshot = runCycle
        ? runUnifiedCognitiveLoopCycle({
            trigger: typeof req.body?.trigger === 'string' && req.body.trigger.trim()
              ? req.body.trigger.trim().slice(0, 80)
              : 'api_evaluate',
            candidateActions: rawCandidates
          })
        : getLatestCognitiveLoopSnapshot();
      res.json({
        success: true,
        snapshot,
        policyDecision: policyDecision || snapshot?.latestDecision || null
      });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || 'Cognitive loop evaluation failed' });
    }
  });

  // --- Independent Autonomous Objectives (Real Execution & Verification) ---
  router.get('/objectives', (req, res) => {
    if (!requireRead(req, res)) return;
    try {
      res.json({ success: true, state: getAutonomousObjectiveStatus() });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Failed to load autonomous objectives' });
    }
  });

  router.post('/objectives/run', async (req, res) => {
    if (!requireWrite(req, res)) return;
    try {
      const outcome = await runAutonomousObjectiveCycle({
        forceAudit: Boolean(req.body?.forceAudit),
        maxObjectivesPerCycle:
          typeof req.body?.maxObjectivesPerCycle === 'number' ? req.body.maxObjectivesPerCycle : 2
      });
      res.json({ success: true, ...outcome });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || 'Autonomous objective cycle failed' });
    }
  });

  router.get('/meta', (req, res) => {
    if (!requireRead(req, res)) return;
    res.json({
      success: true,
      ruleTargets: Array.from(VALID_RULE_TARGETS),
      ruleStatuses: Array.from(VALID_RULE_STATUSES),
      swarmRoles: Array.from(VALID_SWARM_ROLES)
    });
  });

  return router;
}
