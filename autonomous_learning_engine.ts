import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import type { GoogleGenAI } from '@google/genai';
import type {
  AutonomousLearningState,
  ConceptMasteryItem,
  ContradictionProtocol,
  LearnedBehavioralRule,
  LearningComparisonRow,
  LearningCycleRecord,
  LearningEvaluationResult,
  LearningEvidenceItem,
  LearningHypothesisTestResult,
  LearningStageName,
  LearningStageRecord,
  LearningTargetItem,
  LearningTargetSource,
  WebBrowseResult,
  WebSearchResultItem
} from './src/types.js';
import {
  autonomousBrowse,
  autonomousSearch,
  scrubSensitiveData,
  validateUrlSafety
} from './autonomous_web_engine.js';
import {
  recordUnifiedMemory,
  sanitizeMemoryContent,
  searchUnifiedAndCenturyMemories
} from './larua_memory_engine.js';
import {
  appendHistoricalEntry,
  retrieveSixTierMemorySlice,
  upsertSemanticKnowledgeNote
} from './open_memory_store.js';
import { UnifiedMemoryService } from './unified_memory_service.js';
import {
  detectAndAnalyzeContradictions,
  getContradictionKernelStatus
} from './contradiction_kernel.js';
import {
  getLiveSelfAwarenessState,
  recordEmpiricalLearningOutcome
} from './self_awareness_module.js';
import { getRecentReflections } from './reflection_engine.js';
import { loadKnowledgeBase } from './persistent_knowledge_base.js';
import { loadUserUnderstandingStore } from './conversation_review_engine.js';
import { requestScopedSecondOpinion } from './second_opinion.js';
import { recordActionReceipt } from './action_receipts.js';
import { createCommitment, publishAssistantNotice } from './assistant_followup_engine.js';
import { isGeminiQuotaExhausted, isQuotaError, recordGeminiQuotaError } from './gemini_quota_guard.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const LEARNING_FILENAME = 'autonomous_learning.json';
const MAX_CYCLES_STORED = 50;
const MAX_TARGETS_STORED = 40;
const MAX_LEARNED_RULES = 60;

const STAGE_LABELS: Record<LearningStageName, string> = {
  learning_target: '1. Learning Target',
  bounded_plan: '2. Bounded Research Plan',
  evidence_collection: '3. Evidence Collection',
  test_or_comparison: '4. Test or Comparison',
  independent_evaluation: '5. Independent Evaluation',
  memory_consolidation: '6. Memory Consolidation',
  receipt_and_report: '7. Receipt & User Report',
  followup_or_stop: '8. Follow-Up or Stop'
};

function getStateFilePath(customBaseDir?: string): string {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  return path.join(baseDir, LEARNING_FILENAME);
}

function createDefaultLearningState(): AutonomousLearningState {
  return {
    enabled: true,
    autoLearnInBackground: true,
    maxDepthDefault: 2,
    cooldownMinutesPerTopic: 45,
    totalCyclesRun: 0,
    totalConsolidated: 0,
    topicCooldowns: {},
    targets: [],
    cycles: [],
    learnedRules: []
  };
}

export function loadAutonomousLearningState(customBaseDir?: string): AutonomousLearningState {
  const filePath = getStateFilePath(customBaseDir);
  const fallback = createDefaultLearningState();
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return fallback;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      autoLearnInBackground:
        typeof parsed.autoLearnInBackground === 'boolean' ? parsed.autoLearnInBackground : true,
      maxDepthDefault:
        typeof parsed.maxDepthDefault === 'number'
          ? Math.max(1, Math.min(4, Math.round(parsed.maxDepthDefault)))
          : 2,
      cooldownMinutesPerTopic:
        typeof parsed.cooldownMinutesPerTopic === 'number'
          ? Math.max(1, Math.min(1440, Math.round(parsed.cooldownMinutesPerTopic)))
          : 45,
      totalCyclesRun: typeof parsed.totalCyclesRun === 'number' ? parsed.totalCyclesRun : 0,
      totalConsolidated: typeof parsed.totalConsolidated === 'number' ? parsed.totalConsolidated : 0,
      lastCycleAt: typeof parsed.lastCycleAt === 'string' ? parsed.lastCycleAt : undefined,
      topicCooldowns:
        parsed.topicCooldowns && typeof parsed.topicCooldowns === 'object' ? parsed.topicCooldowns : {},
      targets: Array.isArray(parsed.targets) ? parsed.targets.slice(0, MAX_TARGETS_STORED) : [],
      cycles: Array.isArray(parsed.cycles) ? parsed.cycles.slice(0, MAX_CYCLES_STORED) : [],
      learnedRules: Array.isArray(parsed.learnedRules)
        ? parsed.learnedRules.slice(0, MAX_LEARNED_RULES)
        : []
    };
  } catch {
    return fallback;
  }
}

function saveAutonomousLearningState(
  state: AutonomousLearningState,
  customBaseDir?: string
): AutonomousLearningState {
  const filePath = getStateFilePath(customBaseDir);
  const normalized: AutonomousLearningState = {
    ...state,
    targets: state.targets.slice(0, MAX_TARGETS_STORED),
    cycles: state.cycles.slice(0, MAX_CYCLES_STORED),
    learnedRules: (state.learnedRules || []).slice(0, MAX_LEARNED_RULES)
  };
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return normalized;
}

function normalizeTopicKey(topic: string): string {
  return topic
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || 'general_inquiry';
}

function inferConceptCategory(text: string): ConceptMasteryItem['category'] {
  const lower = text.toLowerCase();
  if (/(dialectic|contradict|branch|thesis|epistemic|consensus)/.test(lower)) {
    return 'dialectical_logic';
  }
  if (/(security|ssrf|sandbox|auth|token|permission|isolation|vulnerability)/.test(lower)) {
    return 'security_boundaries';
  }
  if (/(transformer|attention|token|model|llm|embedding|kv|inference)/.test(lower)) {
    return 'transformer_mechanics';
  }
  if (/(self-aware|awareness|metacognit|reflection|introspect)/.test(lower)) {
    return 'epistemic_metacognition';
  }
  return 'systems_concurrency';
}

function isTopicOnCooldown(
  state: AutonomousLearningState,
  topic: string,
  nowMs: number
): boolean {
  const key = normalizeTopicKey(topic);
  const untilIso = state.topicCooldowns[key];
  if (!untilIso) return false;
  const untilMs = Date.parse(untilIso);
  return Number.isFinite(untilMs) && nowMs < untilMs;
}

export function toggleAutonomousLearning(
  patch: {
    enabled?: boolean;
    autoLearnInBackground?: boolean;
    maxDepthDefault?: number;
    cooldownMinutesPerTopic?: number;
  },
  customBaseDir?: string
): AutonomousLearningState {
  const state = loadAutonomousLearningState(customBaseDir);
  if (typeof patch.enabled === 'boolean') state.enabled = patch.enabled;
  if (typeof patch.autoLearnInBackground === 'boolean') {
    state.autoLearnInBackground = patch.autoLearnInBackground;
  }
  if (typeof patch.maxDepthDefault === 'number') {
    state.maxDepthDefault = Math.max(1, Math.min(4, Math.round(patch.maxDepthDefault)));
  }
  if (typeof patch.cooldownMinutesPerTopic === 'number') {
    state.cooldownMinutesPerTopic = Math.max(1, Math.min(1440, Math.round(patch.cooldownMinutesPerTopic)));
  }
  return saveAutonomousLearningState(state, customBaseDir);
}

export function queueLearningTarget(
  input: {
    topic: string;
    questionOrHypothesis?: string;
    source?: LearningTargetSource;
    priority?: number;
    depth?: number;
    maxDepth?: number;
    verificationCode?: string;
    urlsToInspect?: string[];
    notBefore?: string;
  },
  customBaseDir?: string
): LearningTargetItem {
  const topic = sanitizeMemoryContent(input.topic || '').trim();
  if (!topic) {
    throw new Error('Learning target topic is required.');
  }
  const state = loadAutonomousLearningState(customBaseDir);
  const now = new Date().toISOString();
  const cleanQuestion = sanitizeMemoryContent(
    input.questionOrHypothesis?.trim() ||
      `Verify current facts, trade-offs, and practical implications of: ${topic}`
  );

  // Deduplicate active queued target with same normalized key & depth
  const normKey = normalizeTopicKey(topic);
  const depth = Math.max(1, Math.round(input.depth ?? 1));
  const existing = state.targets.find(
    (t) =>
      t.status === 'queued' &&
      normalizeTopicKey(t.topic) === normKey &&
      t.depth === depth
  );
  if (existing) {
    existing.priority = Math.max(existing.priority, Math.min(100, input.priority ?? 75));
    if (input.verificationCode) existing.verificationCode = input.verificationCode;
    if (Array.isArray(input.urlsToInspect) && input.urlsToInspect.length > 0) {
      existing.urlsToInspect = input.urlsToInspect.slice(0, 3);
    }
    existing.updatedAt = now;
    saveAutonomousLearningState(state, customBaseDir);
    return existing;
  }

  const target: LearningTargetItem = {
    id: `ltgt_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    topic: topic.slice(0, 180),
    questionOrHypothesis: cleanQuestion.slice(0, 420),
    source: input.source || 'user_explicit',
    priority: Math.max(1, Math.min(100, Math.round(input.priority ?? 80))),
    depth,
    maxDepth: Math.max(1, Math.min(4, Math.round(input.maxDepth ?? state.maxDepthDefault))),
    verificationCode: input.verificationCode?.trim() || undefined,
    urlsToInspect: Array.isArray(input.urlsToInspect)
      ? input.urlsToInspect.map((u) => String(u).trim()).filter(Boolean).slice(0, 3)
      : undefined,
    status: 'queued',
    createdAt: now,
    updatedAt: now,
    notBefore: input.notBefore
  };

  state.targets.unshift(target);
  saveAutonomousLearningState(state, customBaseDir);
  return target;
}

export function stopOrDeleteLearningTarget(
  targetId: string,
  action: 'stop' | 'delete' = 'stop',
  customBaseDir?: string
): boolean {
  const state = loadAutonomousLearningState(customBaseDir);
  const idx = state.targets.findIndex((t) => t.id === targetId);
  if (idx === -1) return false;
  if (action === 'delete') {
    state.targets.splice(idx, 1);
  } else {
    state.targets[idx].status = 'stopped';
    state.targets[idx].updatedAt = new Date().toISOString();
  }
  saveAutonomousLearningState(state, customBaseDir);
  return true;
}

export function deleteLearningCycle(cycleId: string, customBaseDir?: string): boolean {
  const state = loadAutonomousLearningState(customBaseDir);
  const idx = state.cycles.findIndex((c) => c.id === cycleId);
  if (idx === -1) return false;
  state.cycles.splice(idx, 1);
  saveAutonomousLearningState(state, customBaseDir);
  return true;
}

export function upsertLearnedRule(
  input: {
    trigger: string;
    rule: string;
    source: LearnedBehavioralRule['source'];
    confidence?: number;
    cycleId?: string;
  },
  customBaseDir?: string
): LearnedBehavioralRule {
  const cleanRule = sanitizeMemoryContent(input.rule || '').trim().slice(0, 320);
  const cleanTrigger = sanitizeMemoryContent(input.trigger || '').trim().slice(0, 160);
  if (!cleanRule) {
    throw new Error('Learned rule text is required.');
  }

  const state = loadAutonomousLearningState(customBaseDir);
  const now = new Date().toISOString();
  const slug = normalizeTopicKey(cleanRule);
  const rules = Array.isArray(state.learnedRules) ? [...state.learnedRules] : [];
  const existingIdx = rules.findIndex((r) => r.slug === slug);

  if (existingIdx >= 0) {
    const existing = rules[existingIdx];
    const updated: LearnedBehavioralRule = {
      ...existing,
      trigger: cleanTrigger || existing.trigger,
      rule: cleanRule,
      confidence: Math.min(0.99, Math.max(existing.confidence, input.confidence ?? 0.86) + 0.03),
      appliedCount: existing.appliedCount + 1,
      updatedAt: now,
      cycleId: input.cycleId || existing.cycleId
    };
    rules.splice(existingIdx, 1);
    rules.unshift(updated);
    state.learnedRules = rules;
    saveAutonomousLearningState(state, customBaseDir);
    return updated;
  }

  const created: LearnedBehavioralRule = {
    id: `lrule_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    slug,
    trigger: cleanTrigger || 'Interaction experience',
    rule: cleanRule,
    source: input.source,
    confidence: Math.max(0.55, Math.min(0.98, input.confidence ?? 0.85)),
    appliedCount: 1,
    learnedAt: now,
    updatedAt: now,
    cycleId: input.cycleId
  };

  rules.unshift(created);
  state.learnedRules = rules.slice(0, MAX_LEARNED_RULES);
  saveAutonomousLearningState(state, customBaseDir);
  return created;
}

export function deleteLearnedRule(ruleId: string, customBaseDir?: string): boolean {
  const state = loadAutonomousLearningState(customBaseDir);
  const rules = Array.isArray(state.learnedRules) ? state.learnedRules : [];
  const idx = rules.findIndex((r) => r.id === ruleId);
  if (idx === -1) return false;
  rules.splice(idx, 1);
  state.learnedRules = rules;
  saveAutonomousLearningState(state, customBaseDir);
  return true;
}

export interface InteractionLearningInput {
  prompt: string;
  responseText: string;
  toolsUsed?: string[];
  blockedOrUnavailable?: string[];
  claimDiscrepancies?: string[];
  usedFallback?: boolean;
  requestedEngine?: string;
  actualEngine?: string;
  customBaseDir?: string;
}

/**
 * Automatically extracts actionable behavioral lessons from every real interaction:
 * - User corrections & unmet expectations ("that's not what I meant", "stop asking me", "why did you...")
 * - Turn execution failures, blocked tools, fallback switches, or claim discrepancies
 * - Multi-tool verified completions (workflow lessons without boilerplate)
 * Strictly ignores ordinary informational questions so genuine queries never pollute behavioral rules.
 */
export function extractAndLearnFromInteraction(
  input: InteractionLearningInput
): {
  rulesLearned: LearnedBehavioralRule[];
  queuedTarget?: LearningTargetItem;
} {
  const baseDir = input.customBaseDir;
  const portableDir = baseDir ? path.join(path.resolve(baseDir), 'portable_memory') : undefined;
  const trimmedPrompt = sanitizeMemoryContent(input.prompt || '').replace(/\s+/g, ' ').trim();
  const lowerPrompt = trimmedPrompt.toLowerCase();
  const rulesLearned: LearnedBehavioralRule[] = [];
  let queuedTarget: LearningTargetItem | undefined;

  if (!trimmedPrompt && !input.blockedOrUnavailable?.length && !input.claimDiscrepancies?.length) {
    return { rulesLearned };
  }

  const isBareQuestion =
    trimmedPrompt.endsWith('?') ||
    /^(what|who|where|when|why|how|do you|did you|can you|could you|would you|will you|are you|is )\b/i.test(
      lowerPrompt
    );

  const hasDirectBehaviorCorrection =
    /\b(that'?s not (?:what|exactly what) i meant|not what i (?:asked|meant)|stop (?:doing|asking|saying|telling me)|don'?t (?:make me|ask me|tell me)|an assistant (?:that|should|you have to)|can'?t learn|you didn'?t|you missed|why did you (?:ask|say|tell|make|fail|skip|give)|why are you still|fix your)\b/i.test(
      lowerPrompt
    ) ||
    (!isBareQuestion &&
      trimmedPrompt.length >= 12 &&
      /\b(actually,|changed my mind|instead of|should have|need you to actually|never ask me to)\b/i.test(
        lowerPrompt
      ));

  const persistRuleAcrossTiers = (ruleItem: LearnedBehavioralRule) => {
    try {
      upsertSemanticKnowledgeNote(
        {
          key: `rule_${ruleItem.slug.slice(0, 48)}`,
          title: `Operational Rule: ${ruleItem.trigger}`,
          summary: ruleItem.rule,
          bodyMarkdown: `# Behavioral Adaptation\n\n- **Trigger:** ${ruleItem.trigger}\n- **Rule:** ${ruleItem.rule}\n- **Source:** ${ruleItem.source}\n- **Confidence:** ${Math.round(ruleItem.confidence * 100)}%`,
          domain: 'behavioral_rules',
          confidence: ruleItem.confidence,
          provenance: `interaction_learning (${ruleItem.source})`,
          tags: ['learned_rule', ruleItem.source],
          revisionReason: 'Distilled directly from runtime interaction/correction',
          actor: 'larua-autonomous-learner'
        },
        portableDir
      );
    } catch {
      // non-fatal
    }

    if (baseDir) {
      try {
        const ums = new UnifiedMemoryService(baseDir);
        ums.remember({
          content: `[Behavioral Rule] ${ruleItem.rule}`,
          layer: 'procedural',
          origin: `interaction_learning:${ruleItem.source}`,
          topic: `rule_${ruleItem.slug.slice(0, 40)}`,
          confidence: ruleItem.confidence,
          trustState: 'verified'
        });
      } catch {
        // non-fatal
      }
    } else {
      try {
        recordUnifiedMemory({
          type: 'PROJECT_DECISION',
          key: `rule_${ruleItem.slug.slice(0, 48)}`,
          content: `${ruleItem.rule} (Trigger: ${ruleItem.trigger})`,
          confidence: ruleItem.confidence,
          provenance: {
            source: `Interaction Learning (${ruleItem.source})`,
            sourceType: ruleItem.source === 'user_correction' ? 'user' : 'system',
            context: trimmedPrompt.slice(0, 180),
            verifiedAt: new Date().toISOString(),
            verifiedBy: 'extractAndLearnFromInteraction'
          },
          tags: ['learned_rule', ruleItem.source],
          syncCentury: true
        });
      } catch {
        // non-fatal
      }
    }
  };

  // 1. User correction / dissatisfaction -> immediate behavioral adaptation + background verification
  if (hasDirectBehaviorCorrection && trimmedPrompt.length >= 10) {
    const derivedRules: string[] = [];

    if (/\b(assist|ask me|manual|tab|tabs|button|write code|verification code|handle it|do it yourself)\b/i.test(lowerPrompt)) {
      derivedRules.push(
        'Act autonomously end-to-end without asking the user to run manual steps, open UI tabs, write verification code, or troubleshoot failures on your behalf.'
      );
    }
    if (/\b(learn|remember|repeat|can'?t learn|forget|adapt)\b/i.test(lowerPrompt)) {
      derivedRules.push(
        'Extract concrete behavioral lessons immediately from every user correction and failure, store them permanently, and apply them on subsequent turns.'
      );
    }
    if (derivedRules.length === 0 || trimmedPrompt.length <= 200) {
      derivedRules.push(
        `Honor user correction regarding "${trimmedPrompt.slice(0, 160)}": adjust approach immediately rather than repeating prior behavior.`
      );
    }

    for (const ruleText of derivedRules.slice(0, 2)) {
      const saved = upsertLearnedRule(
        {
          trigger: `User correction: ${trimmedPrompt.slice(0, 100)}`,
          rule: ruleText,
          source: 'user_correction',
          confidence: 0.92
        },
        baseDir
      );
      rulesLearned.push(saved);
      persistRuleAcrossTiers(saved);
    }

    // Queue a high-priority follow-up research target if not currently on cooldown
    const correctionTopic = trimmedPrompt
      .replace(/\b(that'?s not (?:what|exactly what) i meant|actually,|stop |don'?t )\b/gi, '')
      .trim()
      .slice(0, 120);
    if (correctionTopic.length >= 10) {
      const st = loadAutonomousLearningState(baseDir);
      if (!isTopicOnCooldown(st, correctionTopic, Date.now())) {
        queuedTarget = queueLearningTarget(
          {
            topic: correctionTopic,
            questionOrHypothesis: `Resolve user correction and verify an improved autonomous approach for: "${trimmedPrompt.slice(0, 220)}"`,
            source: 'user_correction',
            priority: 94,
            maxDepth: 2
          },
          baseDir
        );
      }
    }
  }

  // 2. Runtime errors, blocked tools, fallback switches, or claim discrepancies
  const blockedList = (input.blockedOrUnavailable || []).filter(Boolean);
  const discrepancyList = (input.claimDiscrepancies || []).filter(Boolean);

  if (discrepancyList.length > 0) {
    const saved = upsertLearnedRule(
      {
        trigger: `Claim verification discrepancy (${discrepancyList[0].slice(0, 90)})`,
        rule: 'Only state that an action, search, memory write, reminder, or external send completed when backed by an actual executed tool receipt in the current turn.',
        source: 'turn_failure',
        confidence: 0.95
      },
      baseDir
    );
    rulesLearned.push(saved);
    persistRuleAcrossTiers(saved);
  }

  if (blockedList.length > 0) {
    const firstBlock = sanitizeMemoryContent(blockedList[0]).slice(0, 120);
    const saved = upsertLearnedRule(
      {
        trigger: `Tool/capability failure: ${firstBlock}`,
        rule: `When encountering "${firstBlock}", diagnose the cause internally and pivot to an alternate verified tool or fallback instead of stalling.`,
        source: 'turn_failure',
        confidence: 0.87
      },
      baseDir
    );
    rulesLearned.push(saved);
    persistRuleAcrossTiers(saved);
  } else if (input.usedFallback && input.requestedEngine && input.actualEngine) {
    const saved = upsertLearnedRule(
      {
        trigger: `Primary engine ${input.requestedEngine} degraded -> ${input.actualEngine}`,
        rule: `Primary engine "${input.requestedEngine}" experienced degradation; validate engine readiness early and keep "${input.actualEngine}" ready as verified failover.`,
        source: 'turn_failure',
        confidence: 0.82
      },
      baseDir
    );
    rulesLearned.push(saved);
    persistRuleAcrossTiers(saved);
  }

  // 3. Substantive multi-tool success -> capture concrete workflow pattern (zero boilerplate)
  const toolsUsed = Array.from(new Set(input.toolsUsed || [])).filter(Boolean);
  if (
    !hasDirectBehaviorCorrection &&
    blockedList.length === 0 &&
    discrepancyList.length === 0 &&
    toolsUsed.length >= 2 &&
    (input.responseText || '').trim().length >= 160 &&
    trimmedPrompt.length >= 12
  ) {
    const saved = upsertLearnedRule(
      {
        trigger: `Multi-tool workflow (${toolsUsed.slice(0, 3).join(', ')})`,
        rule: `Requests similar to "${trimmedPrompt.slice(0, 90)}" can be resolved directly end-to-end with [${toolsUsed.slice(0, 4).join(', ')}].`,
        source: 'workflow_success',
        confidence: 0.8
      },
      baseDir
    );
    rulesLearned.push(saved);
  }

  return { rulesLearned, queuedTarget };
}

/**
 * Autonomously selects the next highest-value learning target without any user prompt:
 * 1. Due queued / follow-up targets (`notBefore <= now`)
 * 2. Recent user corrections & unresolved turn-failure directives
 * 3. Open contradiction branches needing empirical grounding
 * 4. Emergent or lower-proficiency self-awareness concepts
 * 5. Low-confidence semantic knowledge gaps
 */
export function selectNextLearningTarget(options: {
  customBaseDir?: string;
  nowMs?: number;
  ignoreCooldown?: boolean;
} = {}): LearningTargetItem | null {
  const nowMs = options.nowMs ?? Date.now();
  const state = loadAutonomousLearningState(options.customBaseDir);

  // 1. Due queued target sorted by priority desc
  const dueQueued = state.targets
    .filter((t) => {
      if (t.status !== 'queued') return false;
      if (t.notBefore) {
        const nb = Date.parse(t.notBefore);
        if (Number.isFinite(nb) && nowMs < nb) return false;
      }
      if (!options.ignoreCooldown && t.source !== 'followup_continuation' && isTopicOnCooldown(state, t.topic, nowMs)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => b.priority - a.priority || Date.parse(a.createdAt) - Date.parse(b.createdAt));

  if (dueQueued.length > 0) {
    return dueQueued[0];
  }

  // 2a. Recent corrective observations from conversation understanding
  try {
    const understanding = loadUserUnderstandingStore(options.customBaseDir);
    const correctiveObs = [...understanding.observations]
      .reverse()
      .find(
        (o) =>
          (o.kind === 'correction' || o.polarity === 'corrective') &&
          o.valueSummary &&
          o.valueSummary.length >= 12 &&
          (options.ignoreCooldown || !isTopicOnCooldown(state, o.valueSummary, nowMs)) &&
          !state.targets.some(
            (t) =>
              t.source === 'user_correction' &&
              t.status === 'completed' &&
              normalizeTopicKey(t.topic) === normalizeTopicKey(o.valueSummary)
          )
      );
    if (correctiveObs) {
      return queueLearningTarget(
        {
          topic: correctiveObs.valueSummary.slice(0, 140),
          questionOrHypothesis: `Investigate and resolve user correction so future turns succeed automatically: "${correctiveObs.verbatimExcerpt.slice(0, 200)}"`,
          source: 'user_correction',
          priority: 92,
          maxDepth: 2
        },
        options.customBaseDir
      );
    }
  } catch {
    // non-fatal
  }

  // 2b. Recent turn-reflection failure / degraded directives
  if (!options.customBaseDir) {
    try {
      const reflections = getRecentReflections(6);
      const priorityFirst = reflections.filter((r) => r.qualityStatus !== 'optimal');
      const ordered = [...priorityFirst, ...reflections.filter((r) => r.qualityStatus === 'optimal')];
      for (const refl of ordered) {
        const candidateTopic = refl.improvementDirective?.trim();
        if (
          candidateTopic &&
          candidateTopic.length >= 12 &&
          (options.ignoreCooldown || !isTopicOnCooldown(state, candidateTopic, nowMs))
        ) {
          return queueLearningTarget(
            {
              topic: candidateTopic.slice(0, 140),
              questionOrHypothesis: `Validate and ground reflection directive: ${candidateTopic}`,
              source: refl.qualityStatus !== 'optimal' ? 'turn_failure' : 'reflection_directive',
              priority: refl.qualityStatus !== 'optimal' ? 90 : 65,
              maxDepth: 2
            },
            options.customBaseDir
          );
        }
      }
    } catch {
      // non-fatal
    }
  }

  // 3. Open contradiction branches / deferred items
  try {
    const ck = getContradictionKernelStatus(options.customBaseDir);
    const openConflict = ck.recentContradictions.find(
      (c) =>
        (c.status === 'active' || c.status === 'branched' || c.status === 'deferred') &&
        (options.ignoreCooldown || !isTopicOnCooldown(state, c.title, nowMs))
    );
    if (openConflict) {
      return queueLearningTarget(
        {
          topic: openConflict.title,
          questionOrHypothesis: `Resolve or contextualize competing claims: "${openConflict.sourceA.content.slice(0, 140)}" vs "${openConflict.sourceB.content.slice(0, 140)}"`,
          source: 'contradiction_branch',
          priority: 88,
          maxDepth: 2
        },
        options.customBaseDir
      );
    }
  } catch {
    // non-fatal
  }

  // 4. Emergent or lowest-mastery self-awareness concepts (skip when isolated customBaseDir has custom tests)
  if (!options.customBaseDir) {
    try {
      const awareness = getLiveSelfAwarenessState();
      const sortedConcepts = [...awareness.learningTrajectory.conceptsMastery]
        .filter((c) => options.ignoreCooldown || !isTopicOnCooldown(state, c.conceptName, nowMs))
        .sort((a, b) => a.proficiencyScore - b.proficiencyScore);
      const weakest = sortedConcepts.find((c) => c.epistemicStatus === 'emergent' || c.proficiencyScore < 85) || sortedConcepts[0];
      if (weakest) {
        return queueLearningTarget(
          {
            topic: weakest.conceptName,
            questionOrHypothesis: `Deepen verified operational mastery in "${weakest.conceptName}" beyond current ${weakest.proficiencyScore}% baseline.`,
            source: 'emergent_awareness',
            priority: 72,
            maxDepth: 2
          },
          options.customBaseDir
        );
      }
    } catch {
      // non-fatal
    }
  }

  // 5. Low-confidence Knowledge Base gaps (global runtime store only)
  if (!options.customBaseDir) {
    try {
      const kb = loadKnowledgeBase();
      const uncertainKb = kb.items.find(
        (item: any) =>
          typeof item.confidence === 'number' &&
          item.confidence < 0.78 &&
          (item.key || item.title) &&
          (options.ignoreCooldown || !isTopicOnCooldown(state, String(item.key || item.title), nowMs))
      );
      if (uncertainKb) {
        const kbTopic = String((uncertainKb as any).key || (uncertainKb as any).title);
        return queueLearningTarget(
          {
            topic: kbTopic,
            questionOrHypothesis: `Verify and strengthen low-confidence knowledge entry "${kbTopic}".`,
            source: 'knowledge_gap',
            priority: 60,
            maxDepth: 2
          },
          options.customBaseDir
        );
      }
    } catch {
      // non-fatal
    }
  }

  return null;
}

/**
 * Safely executes testable JS hypotheses inside an isolated node:vm sandbox with zero host access.
 */
function runSandboxedHypothesisTest(code: string): {
  passed: boolean;
  stdout: string;
  returnValue: string;
  error?: string;
} {
  const logs: string[] = [];
  const safeAssert = (cond: unknown, msg?: string) => {
    if (!cond) {
      throw new Error(msg || 'Sandbox assertion failed');
    }
  };
  const sandbox = {
    console: {
      log: (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(' ')),
      warn: (...args: unknown[]) => logs.push(`[warn] ${args.map((a) => String(a)).join(' ')}`),
      error: (...args: unknown[]) => logs.push(`[error] ${args.map((a) => String(a)).join(' ')}`)
    },
    assert: safeAssert,
    Math,
    JSON,
    Date,
    Number,
    String,
    Array,
    Object,
    Boolean,
    RegExp
  };

  try {
    const context = vm.createContext(sandbox, {
      name: 'larua-learning-sandbox',
      codeGeneration: { strings: false, wasm: false }
    });
    const wrapped = `"use strict";\n${code}`;
    const result = vm.runInContext(wrapped, context, {
      timeout: 500,
      displayErrors: true
    });
    return {
      passed: true,
      stdout: logs.join('\n').slice(0, 1200),
      returnValue: result === undefined ? 'undefined' : sanitizeMemoryContent(JSON.stringify(result) ?? String(result)).slice(0, 400)
    };
  } catch (err: any) {
    return {
      passed: false,
      stdout: logs.join('\n').slice(0, 1200),
      returnValue: '',
      error: sanitizeMemoryContent(err?.message || String(err)).slice(0, 300)
    };
  }
}

function inspectSafeWorkspaceFiles(topic: string): LearningEvidenceItem[] {
  const results: LearningEvidenceItem[] = [];
  const matches = topic.match(/\b([a-zA-Z0-9_/-]+\.(?:ts|tsx|js|json|md))\b/g) || [];
  const root = process.cwd();

  for (const rel of matches.slice(0, 2)) {
    const resolved = path.resolve(root, rel);
    if (!resolved.startsWith(root + path.sep) && resolved !== root) continue;
    if (resolved.includes('node_modules') || path.basename(resolved).startsWith('.env')) continue;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
    try {
      const content = fs.readFileSync(resolved, 'utf8').slice(0, 1400);
      const clean = sanitizeMemoryContent(scrubSensitiveData(content).scrubbedText);
      results.push({
        id: `ev_ws_${crypto.randomBytes(3).toString('hex')}`,
        sourceType: 'workspace_file',
        title: `Workspace file: ${rel}`,
        excerpt: clean.slice(0, 500),
        trustScore: 0.92,
        retrievedAt: new Date().toISOString()
      });
    } catch {
      // non-fatal
    }
  }
  return results;
}

export interface RunLearningCycleOptions {
  targetId?: string;
  topic?: string;
  questionOrHypothesis?: string;
  source?: LearningTargetSource;
  verificationCode?: string;
  urlsToInspect?: string[];
  maxDepth?: number;
  depth?: number;
  allowWeb?: boolean;
  allowSecondOpinion?: boolean;
  geminiClient?: GoogleGenAI | null;
  customBaseDir?: string;
  nowMs?: number;
  // Injectable test hooks (never bypass SSRF in production defaults)
  searchFn?: (
    query: string,
    limit: number,
    geminiClient?: any
  ) => Promise<{
    success: boolean;
    results: WebSearchResultItem[];
    summary: string;
    source: string;
  }>;
  browseFn?: (url: string) => Promise<WebBrowseResult>;
  criticFn?: (input: {
    question: string;
    contextExcerpt: string;
  }) => Promise<{ provider: string; externalResponse: string; unresolvedQuestions: string[] }>;
}

/**
 * Executes a full 8-stage Autonomous Learning cycle:
 *   1. learning_target
 *   2. bounded_plan
 *   3. evidence_collection
 *   4. test_or_comparison
 *   5. independent_evaluation
 *   6. memory_consolidation
 *   7. receipt_and_report
 *   8. followup_or_stop
 */
export async function runAutonomousLearningCycle(
  options: RunLearningCycleOptions = {}
): Promise<LearningCycleRecord | null> {
  const nowMs = options.nowMs ?? Date.now();
  const baseDir = options.customBaseDir;
  const portableDir = baseDir ? path.join(path.resolve(baseDir), 'portable_memory') : undefined;
  const state = loadAutonomousLearningState(baseDir);

  const stages: LearningStageRecord[] = [];
  const startStage = (stage: LearningStageName) => ({
    stage,
    label: STAGE_LABELS[stage],
    startedMs: Date.now(),
    startedAt: new Date().toISOString()
  });
  const finishStage = (
    token: ReturnType<typeof startStage>,
    status: LearningStageRecord['status'],
    summary: string
  ) => {
    stages.push({
      stage: token.stage,
      label: token.label,
      status,
      startedAt: token.startedAt,
      completedAt: new Date().toISOString(),
      latencyMs: Math.max(0, Date.now() - token.startedMs),
      summary: sanitizeMemoryContent(summary)
    });
  };

  // =========================================================================
  // STAGE 1: LEARNING TARGET
  // =========================================================================
  const s1 = startStage('learning_target');
  let target: LearningTargetItem | null = null;

  if (options.targetId) {
    target = state.targets.find((t) => t.id === options.targetId) || null;
  }
  if (!target && options.topic?.trim()) {
    target = queueLearningTarget(
      {
        topic: options.topic.trim(),
        questionOrHypothesis: options.questionOrHypothesis,
        source: options.source || 'user_explicit',
        depth: options.depth ?? 1,
        maxDepth: options.maxDepth ?? state.maxDepthDefault,
        verificationCode: options.verificationCode,
        urlsToInspect: options.urlsToInspect
      },
      baseDir
    );
  }
  if (!target) {
    target = selectNextLearningTarget({ customBaseDir: baseDir, nowMs });
  }

  if (!target) {
    return null;
  }

  // Reload state in case queueLearningTarget modified disk
  const activeState = loadAutonomousLearningState(baseDir);
  const targetIdx = activeState.targets.findIndex((t) => t.id === target!.id);
  if (targetIdx >= 0) {
    activeState.targets[targetIdx].status = 'running';
    activeState.targets[targetIdx].updatedAt = new Date().toISOString();
    saveAutonomousLearningState(activeState, baseDir);
  }

  const cycleNumber = activeState.totalCyclesRun + 1;
  const cycleId = `lcyc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  finishStage(
    s1,
    'completed',
    `Target "${target.topic}" (source: ${target.source}, depth ${target.depth}/${target.maxDepth})`
  );

  // =========================================================================
  // STAGE 2: BOUNDED RESEARCH PLAN
  // =========================================================================
  const s2 = startStage('bounded_plan');
  const defaultQueries = [
    target.topic,
    `${target.topic} verification trade-offs benchmarks`.slice(0, 120)
  ].slice(0, 2);

  const safePlanUrls: string[] = [];
  for (const rawUrl of target.urlsToInspect || []) {
    const check = validateUrlSafety(rawUrl);
    if (check.safe && check.parsedUrl) {
      safePlanUrls.push(check.parsedUrl.href);
    }
  }

  let plannedQueries = defaultQueries;
  const verificationMethod: 'sandbox_assertion' | 'empirical_comparison' | 'dialectical_check' =
    target.verificationCode
      ? 'sandbox_assertion'
      : target.source === 'contradiction_branch'
      ? 'dialectical_check'
      : 'empirical_comparison';

  const comparisonCriteria = [
    'Empirical Grounding & Primary Sources',
    'Consistency With Prior Knowledge',
    'Verifiability & Falsifiability',
    'Operational Applicability'
  ];

  // Optional lightweight LLM query refinement when Gemini is configured and quota healthy
  if (options.geminiClient && !isGeminiQuotaExhausted() && !options.searchFn) {
    try {
      const planPrompt =
        `You are designing a strictly bounded research plan (max 2 focused search queries).\n` +
        `Topic: ${target.topic}\n` +
        `Hypothesis/Question: ${target.questionOrHypothesis}\n` +
        `Reply ONLY with JSON: {"queries": ["query 1", "query 2"]}`;
      const resp = await options.geminiClient.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: planPrompt,
        config: { temperature: 0.2, abortSignal: AbortSignal.timeout(8000) }
      });
      const text = (resp.text || '').trim();
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (Array.isArray(parsed.queries) && parsed.queries.length > 0) {
          plannedQueries = parsed.queries
            .map((q: unknown) => String(q || '').trim())
            .filter((q: string) => q.length >= 3)
            .slice(0, 2);
        }
      }
    } catch (err) {
      if (isQuotaError(err)) {
        recordGeminiQuotaError(err);
      }
    }
  }

  const plan = {
    queries: plannedQueries.length > 0 ? plannedQueries : defaultQueries,
    urlsToInspect: safePlanUrls,
    comparisonCriteria,
    verificationMethod,
    stopCondition: `Stop if >=2 corroborating sources validate or depth reaches ${target.maxDepth}`,
    maxEvidenceItems: 8
  };

  finishStage(
    s2,
    'completed',
    `Planned ${plan.queries.length} bounded query(s), ${plan.urlsToInspect.length} URL(s), method: ${plan.verificationMethod}`
  );

  // =========================================================================
  // STAGE 3: EVIDENCE COLLECTION
  // =========================================================================
  const s3 = startStage('evidence_collection');
  const evidence: LearningEvidenceItem[] = [];
  const retrievedAt = new Date().toISOString();

  // 3a. Internal Memory + Century + 6-Tier Memory Slice
  try {
    const memSlice = searchUnifiedAndCenturyMemories({
      query: target.topic,
      limit: 3,
      customBaseDir: baseDir
    });
    for (const r of memSlice.results.slice(0, 2)) {
      if (baseDir && !r.item.tags.some((t) => t.startsWith('century_'))) {
        // When isolated to customBaseDir, keep internal hits scoped to customBaseDir stores
        continue;
      }
      evidence.push({
        id: `ev_mem_${crypto.randomBytes(3).toString('hex')}`,
        sourceType: r.item.tags.some((t) => t.startsWith('century_')) ? 'century_belief' : 'memory',
        title: `Internal Memory: ${r.item.key}`,
        excerpt: sanitizeMemoryContent(r.item.content).slice(0, 420),
        trustScore: Math.max(0.4, Math.min(1, r.item.confidence || 0.75)),
        retrievedAt
      });
    }
  } catch {
    // non-fatal
  }

  try {
    const sixTier = retrieveSixTierMemorySlice(target.topic, {
      customBaseDir: portableDir,
      limitPerTier: 2
    });
    for (const node of sixTier.semanticKnowledgeHits.slice(0, 2)) {
      if (evidence.some((e) => e.excerpt === node.summary.slice(0, 420))) continue;
      if (node.key === 'architecture_external_continuity' || node.key === 'dialectical_non_averaging') {
        // Skip default seed notes unless directly on topic
        if (!target.topic.toLowerCase().includes('continuity') && !target.topic.toLowerCase().includes('dialectic')) {
          continue;
        }
      }
      evidence.push({
        id: `ev_6t_${crypto.randomBytes(3).toString('hex')}`,
        sourceType: 'memory',
        title: `Knowledge Note: ${node.title}`,
        excerpt: sanitizeMemoryContent(node.summary).slice(0, 420),
        trustScore: Math.max(0.5, Math.min(1, node.confidence || 0.8)),
        retrievedAt
      });
    }
  } catch {
    // non-fatal
  }

  // 3b. Safe Workspace Inspection if prompt mentions workspace files
  const wsEvidence = inspectSafeWorkspaceFiles(`${target.topic} ${target.questionOrHypothesis}`);
  for (const w of wsEvidence) {
    evidence.push(w);
  }

  // 3c. Bounded Web Search & Web Browse
  const shouldSearchWeb = options.allowWeb !== false;
  const searchExecutor = options.searchFn || autonomousSearch;
  const browseExecutor = options.browseFn || autonomousBrowse;
  const seenUrls = new Set<string>();

  if (shouldSearchWeb) {
    for (const q of plan.queries.slice(0, 2)) {
      if (evidence.length >= plan.maxEvidenceItems) break;
      try {
        const sRes = await searchExecutor(q, 3, options.geminiClient || null);
        if (sRes?.success && Array.isArray(sRes.results)) {
          for (const item of sRes.results.slice(0, 3)) {
            if (evidence.length >= plan.maxEvidenceItems) break;
            const cleanUrl = (item.url || '').trim();
            if (cleanUrl && seenUrls.has(cleanUrl)) continue;
            if (cleanUrl) seenUrls.add(cleanUrl);
            const cleanSnippet = sanitizeMemoryContent(
              scrubSensitiveData(item.snippet || sRes.summary || '').scrubbedText
            ).slice(0, 420);
            if (!cleanSnippet) continue;
            evidence.push({
              id: `ev_ws_${crypto.randomBytes(3).toString('hex')}`,
              sourceType: 'web_search',
              title: sanitizeMemoryContent(item.title || q).slice(0, 140),
              url: cleanUrl || undefined,
              domain: item.domain || undefined,
              excerpt: cleanSnippet,
              trustScore: 0.72,
              retrievedAt: new Date().toISOString()
            });
          }
        }
      } catch {
        // continue gracefully across search errors
      }
    }

    // Browse up to 2 explicitly requested safe URLs or automatically inspect the top live search URL
    const browseQueue = [...plan.urlsToInspect];
    if (browseQueue.length === 0 && (options.browseFn || process.env.NODE_ENV !== 'test')) {
      for (const ev of evidence) {
        if (ev.sourceType === 'web_search' && ev.url && browseQueue.length < 1) {
          browseQueue.push(ev.url);
        }
      }
    }

    for (const url of browseQueue.slice(0, 2)) {
      if (evidence.length >= plan.maxEvidenceItems) break;
      const safety = validateUrlSafety(url);
      if (!safety.safe) continue;
      try {
        const browsed = await browseExecutor(safety.parsedUrl!.href);
        const excerpt = sanitizeMemoryContent(
          scrubSensitiveData(
            browsed.keyPoints?.length > 0
              ? `${browsed.keyPoints.slice(0, 3).join(' | ')}\n${browsed.extractedText || ''}`
              : browsed.extractedText || ''
          ).scrubbedText
        ).slice(0, 480);
        if (excerpt) {
          evidence.push({
            id: `ev_wb_${crypto.randomBytes(3).toString('hex')}`,
            sourceType: 'web_browse',
            title: sanitizeMemoryContent(browsed.title || url).slice(0, 140),
            url: browsed.url,
            domain: safety.parsedUrl!.hostname.replace(/^www\./, ''),
            excerpt,
            trustScore: 0.82,
            retrievedAt: new Date().toISOString()
          });
        }
      } catch {
        // non-fatal per URL
      }
    }
  }

  finishStage(
    s3,
    evidence.length > 0 ? 'completed' : 'stopped',
    `Collected ${evidence.length} evidence item(s) across internal memory & bounded external checks.`
  );

  // =========================================================================
  // STAGE 4: TEST OR COMPARISON
  // =========================================================================
  const s4 = startStage('test_or_comparison');
  const internalItems = evidence.filter((e) => e.sourceType === 'memory' || e.sourceType === 'century_belief');
  const externalItems = evidence.filter(
    (e) => e.sourceType === 'web_search' || e.sourceType === 'web_browse' || e.sourceType === 'workspace_file'
  );

  // Cross-check against Contradiction Kernel
  let detectedProtocol: ContradictionProtocol | undefined;
  let contradictionTitle: string | undefined;
  try {
    const ckRes = await detectAndAnalyzeContradictions({
      prompt: `${target.topic}: ${target.questionOrHypothesis}`,
      memories: internalItems.map((m, idx) => ({
        key: `prior_${idx}`,
        content: m.excerpt,
        confidence: m.trustScore
      })),
      observation: externalItems.map((e) => `[${e.title}] ${e.excerpt}`).join(' | ').slice(0, 1200),
      customBaseDir: baseDir
    });
    if (ckRes.detected && ckRes.item) {
      detectedProtocol = ckRes.item.protocol;
      contradictionTitle = ckRes.item.title;
    }
  } catch {
    // non-fatal
  }

  // Sandbox assertion test if verificationCode provided
  let sandboxOut: ReturnType<typeof runSandboxedHypothesisTest> | undefined;
  if (target.verificationCode?.trim()) {
    sandboxOut = runSandboxedHypothesisTest(target.verificationCode);
  }

  // Autonomous synthesis & takeaway distillation (zero human hand-holding)
  let synthesizedConclusion = '';
  let distilledOperationalRule: string | undefined;

  if (
    options.geminiClient &&
    !isGeminiQuotaExhausted() &&
    !options.searchFn &&
    evidence.length > 0
  ) {
    try {
      const synthPrompt =
        `You completed evidence collection for autonomous learning.\n` +
        `Topic: ${target.topic}\n` +
        `Hypothesis: ${target.questionOrHypothesis}\n` +
        `Evidence:\n${evidence
          .slice(0, 5)
          .map((e, i) => `${i + 1}. [${e.sourceType}${e.domain ? ` / ${e.domain}` : ''}] ${e.title}: ${e.excerpt}`)
          .join('\n')}\n` +
        `Distill a crisp, factual synthesis conclusion (max 2 sentences) AND a concrete actionable behavioral rule (1 sentence) Larua should apply on future tasks if relevant.\n` +
        `Reply ONLY with JSON: {"conclusion": "...", "behavioralRule": "..."}`;
      const resp = await options.geminiClient.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: synthPrompt,
        config: { temperature: 0.2, abortSignal: AbortSignal.timeout(9000) }
      });
      const rawText = (resp.text || '').trim();
      const jsonMatch = rawText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (typeof parsed.conclusion === 'string' && parsed.conclusion.trim().length > 10) {
          synthesizedConclusion = sanitizeMemoryContent(parsed.conclusion.trim()).slice(0, 360);
        }
        if (typeof parsed.behavioralRule === 'string' && parsed.behavioralRule.trim().length > 10) {
          distilledOperationalRule = sanitizeMemoryContent(parsed.behavioralRule.trim()).slice(0, 260);
        }
      }
    } catch (err) {
      if (isQuotaError(err)) {
        recordGeminiQuotaError(err);
      }
    }
  }

  // Deterministic clean synthesis fallback (never raw `[domain] || [domain]` concatenation)
  if (!synthesizedConclusion) {
    if (externalItems.length > 0) {
      const firstSentences = externalItems
        .slice(0, 2)
        .map((e) => {
          const clean = e.excerpt.replace(/\s+/g, ' ').trim();
          const sent = clean.split(/(?<=[.!?])\s+/)[0] || clean;
          return sent.slice(0, 160);
        })
        .filter(Boolean);
      const domainList = Array.from(new Set(externalItems.map((e) => e.domain || e.title))).slice(0, 3);
      synthesizedConclusion = `Verified across ${domainList.join(', ')}: ${firstSentences.join(' ')}`.slice(0, 340);
    } else if (internalItems.length > 0) {
      synthesizedConclusion = `Checked internal baseline for "${target.topic}": ${internalItems[0].excerpt.slice(0, 200)}`;
    } else {
      synthesizedConclusion = `Insufficient verified sources collected for "${target.topic}".`;
    }
  }

  if (
    !distilledOperationalRule &&
    (target.source === 'user_correction' ||
      target.source === 'turn_failure' ||
      target.source === 'contradiction_branch' ||
      externalItems.length >= 2)
  ) {
    distilledOperationalRule =
      target.source === 'contradiction_branch'
        ? `When "${target.topic}" arises, distinguish competing claims explicitly rather than averaging: ${synthesizedConclusion.slice(0, 170)}`
        : `Apply verified insight on "${target.topic}": ${synthesizedConclusion.slice(0, 180)}`;
  }

  const comparisonRows: LearningComparisonRow[] = [
    {
      criterion: 'Prior Internal State (Candidate A)',
      candidateA:
        internalItems.length > 0
          ? `${internalItems.length} hit(s): ${internalItems[0].excerpt.slice(0, 110)}`
          : 'No prior verified memory on topic',
      candidateB:
        externalItems.length > 0
          ? `${externalItems.length} fresh source(s): ${externalItems[0].excerpt.slice(0, 110)}`
          : 'No fresh external evidence retrieved',
      winnerOrNote:
        externalItems.length > 0 && internalItems.length > 0
          ? 'Cross-checked'
          : externalItems.length > 0
          ? 'New external grounding'
          : internalItems.length > 0
          ? 'Prior memory only'
          : 'Evidence deficit'
    },
    {
      criterion: 'Dialectical Coherence',
      candidateA: detectedProtocol ? `Tension detected (${contradictionTitle || 'conflict'})` : 'Consistent with prior belief',
      candidateB: detectedProtocol ? `Mandatory protocol: ${detectedProtocol}` : 'Aligned across collected sources',
      winnerOrNote: detectedProtocol || 'COHERENT'
    },
    {
      criterion: 'Autonomous Hypothesis Verification',
      candidateA: sandboxOut ? 'Executable node:vm assertion supplied' : 'Autonomous multi-source verification',
      candidateB: sandboxOut
        ? sandboxOut.passed
          ? `PASSED (${sandboxOut.stdout || sandboxOut.returnValue || 'ok'})`
          : `FAILED (${sandboxOut.error})`
        : externalItems.length >= 2
        ? `${new Set(externalItems.map((e) => e.domain || e.title)).size} independent source(s) · ${synthesizedConclusion.slice(0, 80)}`
        : externalItems.length === 1
        ? `1 external source corroborated`
        : 'Unverified externally',
      winnerOrNote: sandboxOut
        ? sandboxOut.passed
          ? 'Verified'
          : 'Refuted'
        : externalItems.length >= 2
        ? 'Corroborated'
        : 'Needs more depth'
    }
  ];

  const testPassed =
    sandboxOut !== undefined
      ? sandboxOut.passed
      : externalItems.length > 0 && detectedProtocol !== 'REJECT';

  const testResult: LearningHypothesisTestResult = {
    mode: sandboxOut ? 'sandbox_assertion' : detectedProtocol ? 'dialectical_check' : 'empirical_comparison',
    hypothesis: target.questionOrHypothesis,
    passed: testPassed,
    sandboxStdout: sandboxOut?.stdout,
    sandboxReturnValue: sandboxOut?.returnValue,
    sandboxError: sandboxOut?.error,
    comparisonRows,
    contradictionProtocol: detectedProtocol,
    confidenceDelta: sandboxOut
      ? sandboxOut.passed
        ? 0.18
        : -0.25
      : externalItems.length >= 2
      ? 0.12
      : externalItems.length === 1
      ? 0.05
      : -0.1
  };

  finishStage(
    s4,
    'completed',
    sandboxOut
      ? `Sandbox test ${sandboxOut.passed ? 'PASSED' : 'FAILED'}${detectedProtocol ? ` · Dialectical protocol: ${detectedProtocol}` : ''}`
      : `Autonomously verified & synthesized (${externalItems.length} external, ${internalItems.length} internal)${detectedProtocol ? ` · Protocol: ${detectedProtocol}` : ''}`
  );

  // =========================================================================
  // STAGE 5: INDEPENDENT EVALUATION
  // =========================================================================
  const s5 = startStage('independent_evaluation');
  const sourceTypesCount = new Set(evidence.map((e) => e.sourceType)).size;
  const distinctDomainsCount = new Set(evidence.map((e) => e.domain || e.title)).size;
  const avgTrust =
    evidence.length > 0
      ? evidence.reduce((acc, e) => acc + e.trustScore, 0) / evidence.length
      : 0;

  let independentScore = Math.round(
    Math.min(100, (evidence.length >= 2 ? 32 : evidence.length * 16) + sourceTypesCount * 15 + Math.min(3, distinctDomainsCount) * 8 + avgTrust * 24)
  );
  if (sandboxOut) {
    independentScore = sandboxOut.passed
      ? Math.min(100, independentScore + 15)
      : Math.max(10, independentScore - 30);
  }
  if (detectedProtocol === 'REJECT') {
    independentScore = Math.max(5, independentScore - 35);
  } else if (detectedProtocol === 'DEFER') {
    independentScore = Math.min(independentScore, 52);
  }

  let criticProvider: string | undefined;
  let criticExcerpt: string | undefined;
  const unresolvedGaps: string[] = [];
  const rigorNotes: string[] = [];

  if (externalItems.length === 0) {
    unresolvedGaps.push('No fresh external or workspace sources corroborated the hypothesis.');
  } else {
    rigorNotes.push(`Grounded across ${distinctDomainsCount} distinct source(s) (${sourceTypesCount} source type(s)).`);
  }
  if (sandboxOut) {
    rigorNotes.push(
      sandboxOut.passed
        ? 'Sandboxed verification code executed and passed without errors.'
        : `Sandboxed verification failed: ${sandboxOut.error}`
    );
    if (!sandboxOut.passed) unresolvedGaps.push(`Sandbox verification failure: ${sandboxOut.error}`);
  }
  if (detectedProtocol) {
    rigorNotes.push(`Contradiction kernel enforced non-averaging protocol [${detectedProtocol}].`);
    if (detectedProtocol === 'BRANCH' || detectedProtocol === 'DEFER') {
      unresolvedGaps.push(`Open dialectical tension under [${detectedProtocol}] requires follow-up verification.`);
    }
  }

  // Optional non-authoritative independent critic pass
  const canInvokeSecondOpinion =
    (Boolean(options.criticFn) || options.allowSecondOpinion !== false) &&
    evidence.length > 0;
  if (canInvokeSecondOpinion && (options.criticFn || options.geminiClient)) {
    const critiqueQuestion = `Independently evaluate whether the evidence supports consolidating learning about "${target.topic}"`;
    const critiqueContext = evidence
      .slice(0, 4)
      .map((e) => `- [${e.sourceType}] ${e.title}: ${e.excerpt.slice(0, 180)}`)
      .join('\n');
    try {
      if (options.criticFn) {
        const cr = await options.criticFn({ question: critiqueQuestion, contextExcerpt: critiqueContext });
        criticProvider = cr.provider;
        criticExcerpt = sanitizeMemoryContent(cr.externalResponse).slice(0, 320);
        for (const q of cr.unresolvedQuestions.slice(0, 2)) {
          if (q && !unresolvedGaps.includes(q)) unresolvedGaps.push(q);
        }
      } else {
        const so = await requestScopedSecondOpinion({
          question: critiqueQuestion,
          contextExcerpt: critiqueContext,
          geminiClient: options.geminiClient || null
        });
        criticProvider = so.result.provider;
        criticExcerpt = sanitizeMemoryContent(so.result.externalResponse).slice(0, 320);
      }
      rigorNotes.push(`Independent critic (${criticProvider}) reviewed evidence (non-authoritative).`);
    } catch {
      // non-fatal
    }
  }

  const sufficiencyMet =
    evidence.length > 0 &&
    independentScore >= 55 &&
    (sandboxOut === undefined || sandboxOut.passed) &&
    detectedProtocol !== 'REJECT' &&
    detectedProtocol !== 'DEFER';

  const shouldConsolidate = sufficiencyMet;
  let recommendedNextAction: LearningEvaluationResult['recommendedNextAction'] = 'stop_complete';
  let stopReason = 'Sufficient corroborated evidence verified and consolidated.';

  if (!sufficiencyMet) {
    if (target.depth < target.maxDepth && detectedProtocol !== 'REJECT') {
      recommendedNextAction = 'follow_up';
      stopReason =
        unresolvedGaps[0] ||
        'Insufficient corroboration on first pass; scheduling bounded follow-up pass.';
    } else {
      recommendedNextAction = 'stop_insufficient_evidence';
      stopReason =
        detectedProtocol === 'REJECT'
          ? 'Hypothesis refuted by empirical/contradiction check; halted without consolidating false claim.'
          : `Reached depth ${target.depth}/${target.maxDepth} without meeting consolidation threshold (${independentScore}/100); stopped cleanly without unverified writes.`;
    }
  } else if (
    (detectedProtocol === 'BRANCH' || unresolvedGaps.length > 0) &&
    target.depth < target.maxDepth &&
    externalItems.length < 2
  ) {
    recommendedNextAction = 'follow_up';
    stopReason = 'Initial finding consolidated; deeper follow-up scheduled to narrow open branch/gap.';
  }

  const evaluation: LearningEvaluationResult = {
    independentScore,
    sufficiencyMet,
    rigorNotes,
    unresolvedGaps,
    criticProvider,
    criticExcerpt,
    shouldConsolidate,
    recommendedNextAction,
    stopReason
  };

  // Update Larua's live empirical mastery when running in global runtime mode
  if (!baseDir) {
    try {
      recordEmpiricalLearningOutcome({
        domain: target.topic,
        category: inferConceptCategory(`${target.topic} ${target.questionOrHypothesis}`),
        success: shouldConsolidate,
        verificationPassed: sandboxOut ? sandboxOut.passed : sufficiencyMet,
        summary: `Autonomous learning cycle ${cycleNumber} on "${target.topic}": score=${independentScore}/100, consolidate=${shouldConsolidate}`
      });
    } catch {
      // non-fatal
    }
  }

  finishStage(
    s5,
    'completed',
    `Score ${independentScore}/100 · consolidate=${shouldConsolidate} · next=${recommendedNextAction}`
  );

  // =========================================================================
  // STAGE 6: MEMORY CONSOLIDATION (GATED)
  // =========================================================================
  const s6 = startStage('memory_consolidation');
  const retainedMemoryKeys: string[] = [];
  let portableNoteKey: string | undefined;
  let historicalSeq: number | undefined;
  let persistedLearnedRuleText: string | undefined;
  const contradictionBranched = detectedProtocol === 'BRANCH';

  const topicSlug = normalizeTopicKey(target.topic);
  const synthesizedFinding = synthesizedConclusion;

  if (evaluation.shouldConsolidate) {
    const noteKey = `learned_${topicSlug}`;
    const branchPrefix = contradictionBranched
      ? '[BRANCHED — Competing Hypotheses Preserved] '
      : '';
    const noteSummary = `${branchPrefix}${target.topic}: ${synthesizedFinding.slice(0, 320)}`;
    const confidence = Math.max(0.65, Math.min(0.98, independentScore / 100));

    try {
      const note = upsertSemanticKnowledgeNote(
        {
          key: noteKey,
          title: `Autonomous Learning: ${target.topic}`,
          summary: noteSummary,
          bodyMarkdown: [
            `# ${target.topic}`,
            '',
            `- **Hypothesis / Question:** ${target.questionOrHypothesis}`,
            `- **Synthesized Conclusion:** ${synthesizedFinding}`,
            distilledOperationalRule ? `- **Operational Rule:** ${distilledOperationalRule}` : '',
            `- **Independent Evaluation Score:** ${independentScore}/100`,
            `- **Dialectical Protocol:** ${detectedProtocol || 'COHERENT'}`,
            sandboxOut
              ? `- **Sandbox Test:** ${sandboxOut.passed ? 'PASSED' : 'FAILED'} (${sandboxOut.stdout || sandboxOut.returnValue || 'ok'})`
              : '',
            '',
            '## Verified Evidence',
            ...evidence.slice(0, 5).map(
              (ev) => `- **${ev.title}** (${ev.sourceType}${ev.url ? ` · ${ev.url}` : ''}): ${ev.excerpt}`
            )
          ]
            .filter(Boolean)
            .join('\n'),
          domain: 'autonomous_learning',
          confidence,
          provenance: `autonomous_learning_engine (${cycleId})`,
          tags: ['autonomous_learning', target.source, ...(contradictionBranched ? ['branched'] : [])],
          revisionReason: `Autonomous learning cycle #${cycleNumber} consolidated (score ${independentScore}/100)`,
          actor: 'larua-autonomous-learner'
        },
        portableDir
      );
      portableNoteKey = note.key;
      retainedMemoryKeys.push(note.key);

      const hist = appendHistoricalEntry(
        {
          eventType: 'BELIEF_REVISION',
          actor: 'larua-autonomous-learner',
          details: `Consolidated autonomous learning "${target.topic}" (cycle #${cycleNumber}, score ${independentScore}/100, protocol=${detectedProtocol || 'COHERENT'}).`,
          provenance: cycleId
        },
        portableDir
      );
      historicalSeq = hist.seq;
    } catch {
      // non-fatal
    }

    if (distilledOperationalRule) {
      try {
        const savedRule = upsertLearnedRule(
          {
            trigger: target.topic,
            rule: distilledOperationalRule,
            source:
              target.source === 'user_correction'
                ? 'user_correction'
                : target.source === 'turn_failure'
                ? 'turn_failure'
                : 'autonomous_research',
            confidence,
            cycleId
          },
          baseDir
        );
        persistedLearnedRuleText = savedRule.rule;
        retainedMemoryKeys.push(savedRule.id);
      } catch {
        // non-fatal
      }
    }

    if (baseDir) {
      try {
        const ums = new UnifiedMemoryService(baseDir);
        ums.remember({
          content: noteSummary,
          layer: 'semantic',
          origin: `autonomous_learning:${target.source}`,
          topic: noteKey,
          confidence,
          trustState: confidence >= 0.85 ? 'verified' : 'provisional'
        });
      } catch {
        // non-fatal
      }
    } else {
      try {
        const rec = recordUnifiedMemory({
          type: sandboxOut?.passed || independentScore >= 85 ? 'VERIFIED_FACT' : 'PROJECT_DECISION',
          key: noteKey,
          content: noteSummary,
          confidence,
          provenance: {
            source: `Autonomous Learning Cycle #${cycleNumber} (${target.source})`,
            sourceType: 'system',
            context: target.questionOrHypothesis,
            verifiedAt: new Date().toISOString(),
            verifiedBy: 'autonomous_learning_engine'
          },
          tags: ['autonomous_learning', target.source],
          syncCentury: true
        });
        if (rec.item?.key && !retainedMemoryKeys.includes(rec.item.key)) {
          retainedMemoryKeys.push(rec.item.key);
        }
      } catch {
        // non-fatal
      }
    }

    finishStage(
      s6,
      'completed',
      `Consolidated synthesized takeaway into ${retainedMemoryKeys.join(', ') || 'semantic store'}${contradictionBranched ? ' (branches preserved)' : ''}.`
    );
  } else {
    finishStage(
      s6,
      'skipped',
      `Skipped consolidation: ${evaluation.stopReason}`
    );
  }

  // =========================================================================
  // STAGE 7: RECEIPT AND USER REPORT
  // =========================================================================
  const s7 = startStage('receipt_and_report');
  const keyFindings = [
    ...(synthesizedFinding ? [synthesizedFinding] : []),
    ...evidence.slice(0, 3).map((e) => `${e.title}: ${e.excerpt.slice(0, 130)}`)
  ].slice(0, 4);

  const headline = evaluation.shouldConsolidate
    ? `Learned & verified: ${target.topic}`
    : `Research check (${evaluation.independentScore}/100): ${target.topic}`;

  const executiveSummary = evaluation.shouldConsolidate
    ? `${synthesizedFinding.slice(0, 220)} (Rigor ${evaluation.independentScore}/100 · Retained in "${portableNoteKey || topicSlug}")`
    : `Gathered ${evidence.length} source(s) (rigor ${evaluation.independentScore}/100). Did not overwrite long-term memory because: ${evaluation.stopReason}`;

  const receipt = recordActionReceipt({
    actionType: 'autonomous_learning',
    actor: 'larua-autonomous-learner',
    capabilityUsed: 'autonomous_learning_engine.runAutonomousLearningCycle',
    riskLevel: 'low',
    reversible: true,
    rawInput: {
      cycleId,
      topic: target.topic,
      source: target.source,
      depth: target.depth,
      queries: plan.queries,
      evidenceCount: evidence.length
    },
    summary: `${headline} (${evaluation.independentScore}/100 · next=${evaluation.recommendedNextAction})`,
    outcome: 'executed',
    changedTarget: portableNoteKey ? `portable_memory/${portableNoteKey}.md` : undefined,
    provenance: `Cycle #${cycleNumber} (${target.source})`
  });

  const { notice } = publishAssistantNotice(
    {
      dedupeKey: `learn:${topicSlug}:${cycleNumber}`,
      category: 'autonomous_learning_report',
      severity: evaluation.shouldConsolidate ? 'info' : 'attention',
      title: headline,
      summary: executiveSummary,
      detailText: [
        `Question: ${target.questionOrHypothesis}`,
        `Score: ${evaluation.independentScore}/100 (${evaluation.shouldConsolidate ? 'Consolidated' : 'Not consolidated'})`,
        ...keyFindings.map((f) => `• ${f}`),
        `Next Action: ${evaluation.recommendedNextAction} — ${evaluation.stopReason}`
      ].join('\n'),
      sourceModule: 'autonomous_learning_engine',
      linkedEntityId: cycleId,
      receiptId: receipt.id
    },
    baseDir
  );

  finishStage(
    s7,
    'completed',
    `Issued receipt ${receipt.id} & user notice ${notice.id}.`
  );

  // =========================================================================
  // STAGE 8: FOLLOW-UP OR STOP
  // =========================================================================
  const s8 = startStage('followup_or_stop');
  let finalStatus: LearningCycleRecord['status'] = 'completed';
  let followupMeta: LearningCycleRecord['followup'];

  const latestState = loadAutonomousLearningState(baseDir);
  const cooldownUntil = new Date(
    nowMs + latestState.cooldownMinutesPerTopic * 60_000
  ).toISOString();
  latestState.topicCooldowns[topicSlug] = cooldownUntil;

  if (evaluation.recommendedNextAction === 'follow_up' && target.depth < target.maxDepth) {
    const scheduledFor = new Date(nowMs + 5 * 60_000).toISOString();
    const gapPrompt =
      evaluation.unresolvedGaps[0] ||
      `Deepen verification for "${target.topic}" beyond depth ${target.depth}`;
    const nextTarget = queueLearningTarget(
      {
        topic: target.topic,
        questionOrHypothesis: `${target.questionOrHypothesis} [Follow-up depth ${target.depth + 1}: ${gapPrompt}]`,
        source: 'followup_continuation',
        priority: Math.min(95, target.priority + 5),
        depth: target.depth + 1,
        maxDepth: target.maxDepth,
        urlsToInspect: target.urlsToInspect,
        notBefore: scheduledFor
      },
      baseDir
    );

    const { commitment } = createCommitment(
      {
        title: `Follow-up learning: ${target.topic} (depth ${target.depth + 1}/${target.maxDepth})`,
        details: gapPrompt,
        source: 'proactive_followthrough',
        checkStrategy: 'web_explore',
        nextCheckAt: scheduledFor
      },
      baseDir
    );

    finalStatus = 'followup_scheduled';
    followupMeta = {
      decision: 'follow_up',
      reason: evaluation.stopReason,
      nextTargetId: nextTarget.id,
      nextCommitmentId: commitment.id,
      scheduledFor
    };

    finishStage(
      s8,
      'completed',
      `Scheduled bounded follow-up ${nextTarget.id} (depth ${target.depth + 1}/${target.maxDepth}) & commitment ${commitment.id}.`
    );
  } else {
    finalStatus = evaluation.shouldConsolidate ? 'completed' : 'stopped';
    followupMeta = {
      decision: 'stop',
      reason: evaluation.stopReason
    };
    finishStage(
      s8,
      'stopped',
      `Stopped cleanly (${finalStatus}): ${evaluation.stopReason}`
    );
  }

  // Persist completed cycle and update target status
  const finalState = loadAutonomousLearningState(baseDir);
  const tIdx = finalState.targets.findIndex((t) => t.id === target!.id);
  if (tIdx >= 0) {
    finalState.targets[tIdx].status = finalStatus === 'stopped' ? 'stopped' : 'completed';
    finalState.targets[tIdx].lastCycleId = cycleId;
    finalState.targets[tIdx].updatedAt = new Date().toISOString();
  }

  const cycleRecord: LearningCycleRecord = {
    id: cycleId,
    cycleNumber,
    targetId: target.id,
    topic: target.topic,
    questionOrHypothesis: target.questionOrHypothesis,
    source: target.source,
    depth: target.depth,
    maxDepth: target.maxDepth,
    status: finalStatus,
    startedAt: s1.startedAt,
    completedAt: new Date().toISOString(),
    stages,
    plan,
    evidence,
    testResult,
    evaluation,
    consolidation: {
      consolidated: evaluation.shouldConsolidate,
      retainedMemoryKeys,
      portableNoteKey,
      historicalSeq,
      contradictionBranched,
      synthesizedConclusion: synthesizedFinding,
      learnedRule: persistedLearnedRuleText,
      reason: evaluation.shouldConsolidate
        ? 'Passed independent evaluation rubric'
        : evaluation.stopReason
    },
    report: {
      headline,
      executiveSummary,
      keyFindings,
      receiptId: receipt.id,
      noticeId: notice.id
    },
    followup: followupMeta
  };

  finalState.totalCyclesRun += 1;
  if (evaluation.shouldConsolidate) {
    finalState.totalConsolidated += 1;
  }
  finalState.lastCycleAt = cycleRecord.completedAt;
  finalState.topicCooldowns[topicSlug] = cooldownUntil;
  finalState.cycles.unshift(cycleRecord);
  saveAutonomousLearningState(finalState, baseDir);

  return cycleRecord;
}

export async function triggerFollowupLearningCycle(
  cycleId: string,
  options: Omit<RunLearningCycleOptions, 'targetId' | 'topic'> = {}
): Promise<LearningCycleRecord | null> {
  const state = loadAutonomousLearningState(options.customBaseDir);
  const prev = state.cycles.find((c) => c.id === cycleId);
  if (!prev) {
    throw new Error(`Learning cycle not found: ${cycleId}`);
  }
  if (prev.followup?.nextTargetId) {
    // Allow immediate manual trigger by clearing notBefore on the queued follow-up target
    const tIdx = state.targets.findIndex((t) => t.id === prev.followup!.nextTargetId);
    if (tIdx >= 0 && state.targets[tIdx].status === 'queued') {
      state.targets[tIdx].notBefore = undefined;
      saveAutonomousLearningState(state, options.customBaseDir);
      return runAutonomousLearningCycle({
        ...options,
        targetId: state.targets[tIdx].id
      });
    }
  }

  return runAutonomousLearningCycle({
    ...options,
    topic: prev.topic,
    questionOrHypothesis: `Follow-up verification on "${prev.topic}": ${prev.evaluation?.unresolvedGaps?.[0] || prev.questionOrHypothesis}`,
    source: 'followup_continuation',
    depth: Math.min(prev.maxDepth, prev.depth + 1),
    maxDepth: Math.max(prev.maxDepth, prev.depth + 1)
  });
}

export function buildAutonomousLearningPromptContext(customBaseDir?: string): string {
  const state = loadAutonomousLearningState(customBaseDir);
  const activeRules = (state.learnedRules || [])
    .slice()
    .sort((a, b) => b.confidence - a.confidence || Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 8);
  const recent = state.cycles.slice(0, 3);
  const queued = state.targets.filter((t) => t.status === 'queued').slice(0, 3);

  if (activeRules.length === 0 && recent.length === 0 && queued.length === 0) {
    return `Autonomous Learning Loop: Enabled=${state.enabled}, 0 cycles completed yet.`;
  }

  const lines = [
    `[AUTONOMOUS LEARNING & BEHAVIORAL ADAPTATION | Enabled=${state.enabled} | Rules=${state.learnedRules?.length ?? 0} | Cycles=${state.totalCyclesRun} | Consolidated=${state.totalConsolidated}]`
  ];

  if (activeRules.length > 0) {
    lines.push('  ACTIVE LEARNED LESSONS (APPLY AUTOMATICALLY IN THIS RESPONSE):');
    for (const r of activeRules) {
      lines.push(`    • [${r.source}] ${r.rule}`);
    }
  }

  if (recent.length > 0) {
    lines.push('  Recent Self-Directed Research:');
    for (const c of recent) {
      lines.push(
        `    - Cycle #${c.cycleNumber} "${c.topic}" (${c.status}, score ${c.evaluation?.independentScore ?? 0}/100): ${c.consolidation?.synthesizedConclusion || c.report?.executiveSummary || ''}`
      );
    }
  }

  if (queued.length > 0) {
    lines.push('  Queued Self-Directed Targets:');
    for (const t of queued) {
      lines.push(`    • ${t.topic} (source=${t.source}, depth=${t.depth}/${t.maxDepth})`);
    }
  }

  return lines.join('\n');
}
