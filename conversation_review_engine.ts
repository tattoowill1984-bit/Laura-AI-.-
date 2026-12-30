import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { GoogleGenAI } from '@google/genai';
import { recordActionReceipt } from './action_receipts.js';
import { emitRuntimeEvent } from './assistant_runtime_bus.js';
import { isGeminiQuotaExhausted } from './gemini_quota_guard.js';
import { withCenturyMemory, nowUtcTs } from './century_memory.js';
import { isDeveloperOrAssistantNoise } from './larua_memory_engine.js';
import {
  atomicWriteJsonSync,
  ensureDir as ensureStateDir,
  resolveStatePaths
} from './server/core/stateStore.js';

export type UnderstandingObservationKind =
  | 'stated_preference'
  | 'project_context'
  | 'decision'
  | 'interest'
  | 'unfinished_discussion'
  | 'temporal_reference'
  | 'correction';

export interface UnderstandingObservation {
  id: string;
  timestamp: string;
  sourceSessionId: string;
  sourceSessionTitle?: string;
  sourceMessageKey: string;
  role: 'user' | 'model';
  kind: UnderstandingObservationKind;
  normalizedTopic: string;
  valueSummary: string;
  verbatimExcerpt: string;
  polarity: 'affirmative' | 'negative' | 'corrective' | 'open';
  provenance: string;
  immutable: true;
  grantsPermission: false;
}

export interface UnderstandingPattern {
  id: string;
  topicKey: string;
  category:
    | 'preference'
    | 'ongoing_project'
    | 'decision'
    | 'interest'
    | 'unfinished_topic'
    | 'communication_style';
  description: string;
  occurrenceCount: number;
  sessionIds: string[];
  observationIds: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  confidence: number;
  grantsPermission: false;
}

export interface InterpretationRevisionRecord {
  revisedAt: string;
  previousStatement: string;
  newStatement: string;
  reason: string;
  evidenceObservationIds: string[];
}

export interface UnderstandingInterpretation {
  id: string;
  topicKey: string;
  category: UnderstandingPattern['category'];
  statement: string;
  confidence: number;
  status: 'active' | 'revised' | 'superseded';
  supportingPatternIds: string[];
  supportingObservationIds: string[];
  counterEvidenceObservationIds: string[];
  revisionHistory: InterpretationRevisionRecord[];
  createdAt: string;
  updatedAt: string;
  grantsPermission: false;
}

export interface ConfirmedUserContext {
  id: string;
  key: string;
  category: UnderstandingPattern['category'] | 'identity' | 'constraint';
  value: string;
  sourceObservationId: string;
  confirmedBy: 'explicit_user_statement' | 'operator_confirmation';
  confirmedAt: string;
  status: 'active' | 'superseded';
  supersededById?: string;
  /** Security invariant: User understanding/memory NEVER grants execution permissions */
  grantsPermission: false;
}

export interface UserUnderstandingStore {
  observations: UnderstandingObservation[];
  patterns: UnderstandingPattern[];
  interpretations: UnderstandingInterpretation[];
  confirmedContext: ConfirmedUserContext[];
  reviewedMessageKeys: string[];
  lastReviewAt?: string;
  lastReviewSummary?: string;
  totalReviewsRun: number;
  receiptIds: string[];
}

export interface ReviewSessionMessageInput {
  id?: string;
  role: 'user' | 'model' | string;
  content: string;
  timestamp?: string | number;
}

export interface ReviewSessionInput {
  id: string;
  title?: string;
  updatedAt?: number;
  messages: ReviewSessionMessageInput[];
}

const UNDERSTANDING_FILENAME = 'user_understanding.json';
const CHAT_SESSIONS_FILENAME = 'chat_sessions.json';
const LEGACY_CONVO_FILENAME = 'conversation_history.json';
const MAX_OBSERVATIONS = 500;
const MAX_REVIEWED_KEYS = 2000;

function resolvePaths(customBaseDir?: string): {
  baseDir: string;
  understandingFile: string;
  sessionsFile: string;
  legacyConvoFile: string;
} {
  const understanding = resolveStatePaths(UNDERSTANDING_FILENAME, { customBaseDir });
  const sessions = resolveStatePaths(CHAT_SESSIONS_FILENAME, { customBaseDir });
  const legacy = resolveStatePaths(LEGACY_CONVO_FILENAME, { customBaseDir });
  return {
    baseDir: understanding.baseDir,
    understandingFile: understanding.filePath,
    sessionsFile: sessions.filePath,
    legacyConvoFile: legacy.filePath
  };
}

function ensureDir(dir: string): void {
  ensureStateDir(dir);
}

function safeWriteAtomic(filePath: string, data: unknown): void {
  atomicWriteJsonSync(filePath, data, { spaces: 2, ensureParent: true });
}

export function loadUserUnderstandingStore(customBaseDir?: string): UserUnderstandingStore {
  const { understandingFile } = resolvePaths(customBaseDir);
  if (!fs.existsSync(understandingFile)) {
    return {
      observations: [],
      patterns: [],
      interpretations: [],
      confirmedContext: [],
      reviewedMessageKeys: [],
      totalReviewsRun: 0,
      receiptIds: []
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(understandingFile, 'utf8'));
    return {
      observations: Array.isArray(parsed?.observations) ? parsed.observations : [],
      patterns: Array.isArray(parsed?.patterns) ? parsed.patterns : [],
      interpretations: Array.isArray(parsed?.interpretations) ? parsed.interpretations : [],
      confirmedContext: Array.isArray(parsed?.confirmedContext) ? parsed.confirmedContext : [],
      reviewedMessageKeys: Array.isArray(parsed?.reviewedMessageKeys) ? parsed.reviewedMessageKeys : [],
      lastReviewAt: typeof parsed?.lastReviewAt === 'string' ? parsed.lastReviewAt : undefined,
      lastReviewSummary: typeof parsed?.lastReviewSummary === 'string' ? parsed.lastReviewSummary : undefined,
      totalReviewsRun: typeof parsed?.totalReviewsRun === 'number' ? parsed.totalReviewsRun : 0,
      receiptIds: Array.isArray(parsed?.receiptIds) ? parsed.receiptIds : []
    };
  } catch {
    return {
      observations: [],
      patterns: [],
      interpretations: [],
      confirmedContext: [],
      reviewedMessageKeys: [],
      totalReviewsRun: 0,
      receiptIds: []
    };
  }
}

function saveUserUnderstandingStore(
  store: UserUnderstandingStore,
  customBaseDir?: string
): UserUnderstandingStore {
  const { understandingFile } = resolvePaths(customBaseDir);
  const bounded: UserUnderstandingStore = {
    ...store,
    observations: store.observations.slice(-MAX_OBSERVATIONS),
    reviewedMessageKeys: store.reviewedMessageKeys.slice(-MAX_REVIEWED_KEYS),
    receiptIds: store.receiptIds.slice(-100)
  };
  safeWriteAtomic(understandingFile, bounded);
  return bounded;
}

/**
 * Security boundary enforcement: conversational understanding/memory is
 * informational context ONLY and never authorizes elevated/irreversible actions.
 */
export function canUserUnderstandingGrantPermission(_entry: { grantsPermission?: boolean }): false {
  return false;
}

function normalizeTopicKey(raw: string): string {
  const stopwords = new Set([
    'the', 'a', 'an', 'to', 'of', 'in', 'for', 'with', 'on', 'at', 'and', 'or', 'my', 'our', 'we', 'i', 'is', 'are', 'be', 'use', 'using', 'prefer', 'actually'
  ]);
  const tokens = raw
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stopwords.has(t));
  return tokens.slice(0, 4).join('_') || 'general_context';
}

function computeMessageKey(sessionId: string, idx: number, msg: ReviewSessionMessageInput): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${sessionId}|${msg.role}|${(msg.content || '').trim()}`)
    .digest('hex')
    .slice(0, 12);
  return msg.id ? `${sessionId}:${msg.id}` : `${sessionId}:${idx}:${hash}`;
}

function loadAvailableSessions(customBaseDir?: string): ReviewSessionInput[] {
  const { sessionsFile, legacyConvoFile } = resolvePaths(customBaseDir);
  if (fs.existsSync(sessionsFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((s) => s && typeof s.id === 'string' && Array.isArray(s.messages));
      }
    } catch {
      // fall through to legacy thread
    }
  }
  if (fs.existsSync(legacyConvoFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(legacyConvoFile, 'utf8'));
      if (Array.isArray(parsed) && parsed.length > 0) {
        return [
          {
            id: 'legacy_primary_session',
            title: 'Primary Conversation',
            messages: parsed
          }
        ];
      }
    } catch {
      // ignore
    }
  }
  return [];
}

interface ExtractedSignal {
  kind: UnderstandingObservationKind;
  normalizedTopic: string;
  valueSummary: string;
  verbatimExcerpt: string;
  polarity: UnderstandingObservation['polarity'];
  isExplicitConfirmation: boolean;
}

function extractSignalsDeterministically(content: string, role: string): ExtractedSignal[] {
  const clean = String(content || '').replace(/\s+/g, ' ').trim();
  if (clean.length < 10 || role !== 'user') return [];
  if (isDeveloperOrAssistantNoise(content) || isDeveloperOrAssistantNoise(clean)) return [];

  const signals: ExtractedSignal[] = [];
  const clauses = clean
    .split(/(?<=[.!?])\s+|\n+/)
    .map((c) => c.trim())
    .filter((c) => c.length >= 8);

  for (const clause of clauses) {
    const isQuestionClause = clause.trim().endsWith('?');
    const isCorrection =
      !isQuestionClause &&
      /\b(actually,|actually\s+(?:i|we|let'?s|prefer|meant|want|changed|switch)|changed my mind|instead of|no longer|switched from|switch to|not anymore|replace .* with)\b/i.test(
        clause
      );
    const isBehavioralCorrection =
      !isQuestionClause &&
      /\b(that'?s not (?:what|exactly what) i meant|not what i (?:asked|meant)|stop (?:doing|asking|saying|telling me)|don'?t (?:make me|ask me|tell me)|never ask me to)\b/i.test(
        clause
      );

    // 1. Stated communication, working style, or tooling preference
    const prefMatch = clause.match(
      /\b(?:i\s+(?:usually\s+|really\s+)?prefer|please\s+(?:always|keep|use|avoid|explain|walk\s+me\s+through|skip)|i\s+like\s+(?:it\s+)?when\s+you|always\s+(?:reply|format|use|keep|explain)|don'?t\s+(?:use|include|send)|skip\s+(?:the\s+)?(?:jargon|fluff)|explain\s+(?:simply|step[- ]by[- ]step)|no\s+longer\s+(?:use|prefer))\s*(.+)?/i
    );
    if (prefMatch) {
      const target = (prefMatch[1] || clause).trim().slice(0, 140);
      // Detect broader preference domain (e.g., communication style, schedule, tool/framework)
      const topicSeed = /\b(concise|brief|short|detailed|verbose|bullet|markdown|tone|format|simple|simply|step[- ]by[- ]step|plain|jargon|direct|casual|formal|walk me through)\b/i.test(
        clause
      )
        ? 'response_formatting'
        : /\b(morning|afternoon|evening|weekday|quiet hours|timezone|pacific|eastern|utc)\b/i.test(clause)
        ? 'schedule_timing'
        : target;
      signals.push({
        kind: isCorrection || isBehavioralCorrection ? 'correction' : 'stated_preference',
        normalizedTopic: normalizeTopicKey(topicSeed),
        valueSummary: clause.slice(0, 180),
        verbatimExcerpt: clause.slice(0, 220),
        polarity:
          isCorrection || isBehavioralCorrection || /\b(don'?t|avoid|no longer|skip)\b/i.test(clause)
            ? 'corrective'
            : 'affirmative',
        isExplicitConfirmation: true
      });
      continue;
    }

    // 2. Ongoing project or focus context
    const projMatch = clause.match(
      /\b(?:we(?:'re| are)\s+(?:building|working on|migrating|designing|developing)|my\s+(?:project|app|system|startup|repo)\s+(?:is|uses)|i(?:'m| am)\s+(?:working on|building|planning))\s+(.+)/i
    );
    if (projMatch) {
      const target = projMatch[1].trim();
      signals.push({
        kind: 'project_context',
        normalizedTopic: normalizeTopicKey(target),
        valueSummary: clause.slice(0, 180),
        verbatimExcerpt: clause.slice(0, 220),
        polarity: 'affirmative',
        isExplicitConfirmation: true
      });
      continue;
    }

    // 3. Explicit prior decision
    const decisionMatch = clause.match(
      /\b(?:we\s+decided\s+(?:to|on|that)|let'?s\s+go\s+with|i\s+decided\s+(?:to|on)|approved\s+plan\s+to)\s+(.+)/i
    );
    if (decisionMatch) {
      signals.push({
        kind: isCorrection ? 'correction' : 'decision',
        normalizedTopic: normalizeTopicKey(decisionMatch[1]),
        valueSummary: clause.slice(0, 180),
        verbatimExcerpt: clause.slice(0, 220),
        polarity: isCorrection ? 'corrective' : 'affirmative',
        isExplicitConfirmation: true
      });
      continue;
    }

    // 4. Recurring interest / domain focus
    const interestMatch = clause.match(
      /\b(?:i(?:'m| am)\s+interested\s+in|i\s+care\s+about|focus(?:ing)?\s+on|researching)\s+(.+)/i
    );
    if (interestMatch) {
      signals.push({
        kind: 'interest',
        normalizedTopic: normalizeTopicKey(interestMatch[1]),
        valueSummary: clause.slice(0, 180),
        verbatimExcerpt: clause.slice(0, 220),
        polarity: 'affirmative',
        isExplicitConfirmation: false
      });
    }

    // 5. Explicit correction / behavioral pushback in existing context
    if ((isCorrection || isBehavioralCorrection) && !prefMatch && !decisionMatch) {
      signals.push({
        kind: 'correction',
        normalizedTopic: normalizeTopicKey(clause),
        valueSummary: clause.slice(0, 180),
        verbatimExcerpt: clause.slice(0, 220),
        polarity: 'corrective',
        isExplicitConfirmation: true
      });
    }

    // 6. Unfinished discussion or deferred follow-up
    if (
      /\b(still\s+need\s+to|revisit\s+(?:this|later)|tbd|to\s+be\s+decided|unfinished|haven'?t\s+decided|follow\s+up\s+(?:on|later)|next\s+time\s+let'?s|open\s+question)\b/i.test(
        clause
      )
    ) {
      signals.push({
        kind: 'unfinished_discussion',
        normalizedTopic: normalizeTopicKey(clause),
        valueSummary: clause.slice(0, 180),
        verbatimExcerpt: clause.slice(0, 220),
        polarity: 'open',
        isExplicitConfirmation: false
      });
    }
  }

  return signals;
}

function mapKindToPatternCategory(
  kind: UnderstandingObservationKind,
  normalizedTopic?: string
): UnderstandingPattern['category'] {
  if (normalizedTopic === 'response_formatting') {
    return 'communication_style';
  }
  switch (kind) {
    case 'stated_preference':
      return 'preference';
    case 'project_context':
      return 'ongoing_project';
    case 'decision':
      return 'decision';
    case 'interest':
      return 'interest';
    case 'unfinished_discussion':
      return 'unfinished_topic';
    default:
      return 'preference';
  }
}

export interface ConversationReviewOptions {
  customBaseDir?: string;
  sessionsOverride?: ReviewSessionInput[];
  geminiClient?: GoogleGenAI | null;
  allowLlmEnrichment?: boolean;
  nowMs?: number;
}

export interface ConversationReviewResult {
  reviewedMessagesCount: number;
  newObservationsCount: number;
  updatedPatternsCount: number;
  revisedInterpretationsCount: number;
  confirmedUpdatesCount: number;
  receiptId?: string;
  store: UserUnderstandingStore;
}

/**
 * Incrementally reviews available conversation history across sessions without blocking chat.
 * Preserves immutable Layer 1 observations, aggregates Layer 2 patterns, revises Layer 3
 * interpretations with audit history when new evidence arrives, and records Layer 4 confirmed
 * context (strictly with grantsPermission: false).
 */
export async function runConversationReviewCycle(
  options: ConversationReviewOptions = {}
): Promise<ConversationReviewResult> {
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  const store = loadUserUnderstandingStore(options.customBaseDir);
  const reviewedSet = new Set(store.reviewedMessageKeys);
  const sessions = options.sessionsOverride ?? loadAvailableSessions(options.customBaseDir);

  let reviewedMessagesCount = 0;
  const newObservations: UnderstandingObservation[] = [];

  for (const session of sessions) {
    if (!session || !Array.isArray(session.messages)) continue;
    for (let i = 0; i < session.messages.length; i++) {
      const msg = session.messages[i];
      if (!msg || typeof msg.content !== 'string' || !msg.content.trim()) continue;
      const msgKey = computeMessageKey(session.id, i, msg);
      if (reviewedSet.has(msgKey)) continue;

      reviewedSet.add(msgKey);
      store.reviewedMessageKeys.push(msgKey);
      reviewedMessagesCount++;

      const extracted = extractSignalsDeterministically(msg.content, msg.role);
      const msgIso =
        typeof msg.timestamp === 'number'
          ? new Date(msg.timestamp).toISOString()
          : typeof msg.timestamp === 'string' && !Number.isNaN(Date.parse(msg.timestamp))
          ? new Date(msg.timestamp).toISOString()
          : nowIso;

      for (const sig of extracted) {
        const obs: UnderstandingObservation = {
          id: `obs_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
          timestamp: msgIso,
          sourceSessionId: session.id,
          sourceSessionTitle: session.title,
          sourceMessageKey: msgKey,
          role: msg.role === 'model' ? 'model' : 'user',
          kind: sig.kind,
          normalizedTopic: sig.normalizedTopic,
          valueSummary: sig.valueSummary,
          verbatimExcerpt: sig.verbatimExcerpt,
          polarity: sig.polarity,
          provenance: `session:${session.id} msg:${msgKey}`,
          immutable: true,
          grantsPermission: false
        };
        store.observations.push(obs);
        newObservations.push(obs);
      }

      // Also track trailing unanswered user question at end of an inactive session as unfinished discussion
      const isLastMsg = i === session.messages.length - 1;
      const isOlderSession =
        typeof session.updatedAt === 'number' &&
        (options.nowMs ?? Date.now()) - session.updatedAt > 60_000;
      if (
        isLastMsg &&
        isOlderSession &&
        msg.role === 'user' &&
        msg.content.trim().endsWith('?') &&
        !isDeveloperOrAssistantNoise(msg.content)
      ) {
        const obs: UnderstandingObservation = {
          id: `obs_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
          timestamp: msgIso,
          sourceSessionId: session.id,
          sourceSessionTitle: session.title,
          sourceMessageKey: msgKey,
          role: 'user',
          kind: 'unfinished_discussion',
          normalizedTopic: normalizeTopicKey(msg.content),
          valueSummary: `Unanswered end-of-session inquiry: "${msg.content.trim().slice(0, 140)}"`,
          verbatimExcerpt: msg.content.trim().slice(0, 220),
          polarity: 'open',
          provenance: `session:${session.id} trailing_question`,
          immutable: true,
          grantsPermission: false
        };
        store.observations.push(obs);
        newObservations.push(obs);
      }
    }
  }

  // Optional explicitly-enabled Gemini background enrichment on new unreviewed turns
  if (
    options.allowLlmEnrichment &&
    options.geminiClient &&
    reviewedMessagesCount > 0 &&
    !isGeminiQuotaExhausted() &&
    newObservations.length === 0
  ) {
    try {
      const sampleSnippets = sessions
        .slice(0, 3)
        .flatMap((s) =>
          s.messages
            .filter((m) => m.role === 'user')
            .slice(-3)
            .map((m) => `[${s.id}] ${m.content.slice(0, 200)}`)
        )
        .join('\n');
      if (sampleSnippets) {
        const res = await options.geminiClient.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: `Extract clear recurring user preferences, projects, or unfinished discussions as JSON array [{ "kind": "stated_preference"|"project_context"|"unfinished_discussion", "topic": string, "summary": string }]. Only output well-supported items.\n\n${sampleSnippets}`,
          config: { responseMimeType: 'application/json' }
        });
        const parsed = res.text ? JSON.parse(res.text) : [];
        if (Array.isArray(parsed)) {
          for (const row of parsed.slice(0, 3)) {
            if (row?.summary) {
              const obs: UnderstandingObservation = {
                id: `obs_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
                timestamp: nowIso,
                sourceSessionId: 'llm_async_review',
                sourceMessageKey: `llm_${Date.now().toString(36)}`,
                role: 'user',
                kind:
                  row.kind === 'project_context' || row.kind === 'unfinished_discussion'
                    ? row.kind
                    : 'stated_preference',
                normalizedTopic: normalizeTopicKey(String(row.topic || row.summary)),
                valueSummary: String(row.summary).slice(0, 180),
                verbatimExcerpt: String(row.summary).slice(0, 200),
                polarity: 'affirmative',
                provenance: 'async_llm_review (gemini-3.5-flash-lite)',
                immutable: true,
                grantsPermission: false
              };
              store.observations.push(obs);
              newObservations.push(obs);
            }
          }
        }
      }
    } catch {
      // Deterministic review already succeeded; keep resilient
    }
  }

  let updatedPatternsCount = 0;
  let revisedInterpretationsCount = 0;
  let confirmedUpdatesCount = 0;

  // Rebuild/update Layer 2 (Patterns), Layer 3 (Interpretations), and Layer 4 (Confirmed Context)
  for (const obs of newObservations) {
    const category = mapKindToPatternCategory(obs.kind, obs.normalizedTopic);

    // Layer 2: Pattern aggregation by normalizedTopic
    let pattern = store.patterns.find(
      (p) => p.topicKey === obs.normalizedTopic && p.category === category
    );
    if (!pattern) {
      // Also match existing pattern on same topicKey when a correction arrives
      const relatedPattern =
        obs.kind === 'correction'
          ? store.patterns.find((p) => p.topicKey === obs.normalizedTopic)
          : undefined;
      if (relatedPattern) {
        pattern = relatedPattern;
      }
    }

    if (pattern) {
      if (!pattern.observationIds.includes(obs.id)) {
        pattern.observationIds.push(obs.id);
        pattern.occurrenceCount = pattern.observationIds.length;
      }
      if (!pattern.sessionIds.includes(obs.sourceSessionId)) {
        pattern.sessionIds.push(obs.sourceSessionId);
      }
      pattern.lastSeenAt = obs.timestamp;
      pattern.confidence = Math.min(0.98, 0.55 + pattern.occurrenceCount * 0.12);
      updatedPatternsCount++;
    } else {
      pattern = {
        id: `pat_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        topicKey: obs.normalizedTopic,
        category,
        description: `${category.replace(/_/g, ' ')}: ${obs.valueSummary.slice(0, 140)}`,
        occurrenceCount: 1,
        sessionIds: [obs.sourceSessionId],
        observationIds: [obs.id],
        firstSeenAt: obs.timestamp,
        lastSeenAt: obs.timestamp,
        confidence: 0.65,
        grantsPermission: false
      };
      store.patterns.unshift(pattern);
      updatedPatternsCount++;
    }

    // Layer 3: Interpretations (support non-destructive revision when correction or new evidence arrives!)
    const existingInterp = store.interpretations.find(
      (interp) =>
        interp.status !== 'superseded' &&
        (interp.topicKey === obs.normalizedTopic ||
          (obs.kind === 'correction' &&
            interp.category === 'preference' &&
            hasSignificantTokenOverlap(interp.statement, obs.valueSummary)))
    );

    if (existingInterp) {
      if (obs.kind === 'correction' || obs.polarity === 'corrective') {
        const previousStatement = existingInterp.statement;
        const newStatement = obs.valueSummary;
        if (previousStatement !== newStatement) {
          existingInterp.revisionHistory.push({
            revisedAt: nowIso,
            previousStatement,
            newStatement,
            reason: `Revised based on newer user statement in ${obs.provenance}`,
            evidenceObservationIds: [obs.id]
          });
          existingInterp.counterEvidenceObservationIds.push(obs.id);
          existingInterp.statement = newStatement;
          existingInterp.status = 'revised';
          existingInterp.confidence = 0.88;
          existingInterp.updatedAt = nowIso;
          revisedInterpretationsCount++;
        }
      } else {
        if (!existingInterp.supportingObservationIds.includes(obs.id)) {
          existingInterp.supportingObservationIds.push(obs.id);
        }
        if (!existingInterp.supportingPatternIds.includes(pattern.id)) {
          existingInterp.supportingPatternIds.push(pattern.id);
        }
        existingInterp.confidence = Math.min(0.97, existingInterp.confidence + 0.08);
        existingInterp.updatedAt = nowIso;
      }
    } else if (obs.kind !== 'unfinished_discussion') {
      const interp: UnderstandingInterpretation = {
        id: `int_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
        topicKey: obs.normalizedTopic,
        category,
        statement: obs.valueSummary,
        confidence: obs.polarity === 'affirmative' ? 0.78 : 0.65,
        status: 'active',
        supportingPatternIds: [pattern.id],
        supportingObservationIds: [obs.id],
        counterEvidenceObservationIds: [],
        revisionHistory: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        grantsPermission: false
      };
      store.interpretations.unshift(interp);
    }

    // Layer 4: Confirmed Context (only for explicit user statements/decisions/corrections, never grantsPermission!)
    if (
      obs.role === 'user' &&
      (obs.kind === 'stated_preference' ||
        obs.kind === 'project_context' ||
        obs.kind === 'decision' ||
        obs.kind === 'correction')
    ) {
      const normalizedVal = obs.valueSummary.trim().toLowerCase();
      const duplicateActive = store.confirmedContext.find(
        (c) => c.status === 'active' && c.value.trim().toLowerCase() === normalizedVal
      );
      if (duplicateActive) {
        continue;
      }

      const existingConfirmed = store.confirmedContext.find(
        (c) =>
          c.status === 'active' &&
          (c.key === obs.normalizedTopic ||
            (obs.kind === 'correction' && hasSignificantTokenOverlap(c.value, obs.valueSummary)))
      );

      const newConfirmedId = `ctx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
      if (existingConfirmed) {
        if (existingConfirmed.value !== obs.valueSummary) {
          existingConfirmed.status = 'superseded';
          existingConfirmed.supersededById = newConfirmedId;
          store.confirmedContext.unshift({
            id: newConfirmedId,
            key: existingConfirmed.key,
            category,
            value: obs.valueSummary,
            sourceObservationId: obs.id,
            confirmedBy: 'explicit_user_statement',
            confirmedAt: nowIso,
            status: 'active',
            grantsPermission: false
          });
          confirmedUpdatesCount++;
        }
      } else {
        store.confirmedContext.unshift({
          id: newConfirmedId,
          key: obs.normalizedTopic,
          category,
          value: obs.valueSummary,
          sourceObservationId: obs.id,
          confirmedBy: 'explicit_user_statement',
          confirmedAt: nowIso,
          status: 'active',
          grantsPermission: false
        });
        confirmedUpdatesCount++;
      }
    }
  }

  let receiptId: string | undefined;
  if (reviewedMessagesCount > 0 || newObservations.length > 0) {
    store.lastReviewAt = nowIso;
    store.totalReviewsRun += 1;
    store.lastReviewSummary = `Reviewed ${reviewedMessagesCount} new message(s): +${newObservations.length} observation(s), ${updatedPatternsCount} pattern update(s), ${revisedInterpretationsCount} interpretation revision(s), ${confirmedUpdatesCount} confirmed context entry(ies).`;

    if (newObservations.length > 0 || revisedInterpretationsCount > 0 || confirmedUpdatesCount > 0) {
      const receipt = recordActionReceipt({
        actionType: 'memory_write',
        actor: 'larua-conversation-reviewer',
        capabilityUsed: 'conversation_review_engine.runConversationReviewCycle',
        riskLevel: 'low',
        reversible: true,
        rawInput: {
          reviewedMessagesCount,
          newObservationsCount: newObservations.length,
          revisedInterpretationsCount,
          confirmedUpdatesCount
        },
        summary: store.lastReviewSummary,
        outcome: 'executed',
        changedTarget: '.sovereign_state/user_understanding.json',
        provenance: 'Asynchronous 4-layer conversation review'
      });
      receiptId = receipt.id;
      store.receiptIds.push(receipt.id);

      emitRuntimeEvent(
        {
          type: revisedInterpretationsCount > 0 ? 'context_change' : 'observation',
          subtype: 'conversation_review_completed',
          source: 'conversation_review_engine',
          provenance: 'Async conversation review cycle',
          executionStatus: 'completed',
          summary: store.lastReviewSummary,
          receiptId: receipt.id,
          payload: {
            reviewedMessagesCount,
            newObservationsCount: newObservations.length,
            revisedInterpretationsCount,
            confirmedUpdatesCount
          }
        },
        options.customBaseDir
      );
    }

    saveUserUnderstandingStore(store, options.customBaseDir);

    if (revisedInterpretationsCount > 0 || confirmedUpdatesCount > 0) {
      try {
        withCenturyMemory(options.customBaseDir, (century) => {
          const stamp = nowUtcTs();
          for (const ctxItem of store.confirmedContext.filter((c) => c.status === 'active').slice(0, confirmedUpdatesCount)) {
            const recId = `UREV-CTX-${ctxItem.id}`;
            if (!century.readRecord(recId)) {
              century.ingestRecord(
                recId,
                'episodic',
                ctxItem.value,
                `conversation_review:${ctxItem.confirmedBy} (grantsPermission=false)`,
                stamp,
                'corroborated',
                null
              );
              century.consolidate(
                recId,
                { novelty: 0.6, relevance: 0.85, recurrence: 0.5, sensitivity: 'public' },
                stamp,
                ctxItem.value,
                'larua-conversation-reviewer'
              );
            }
            century.upsertBelief(
              `understanding:${ctxItem.key}`,
              `${ctxItem.value} [grantsPermission=false]`,
              recId,
              0.92,
              `Layer 4 confirmed context (${ctxItem.confirmedBy})`,
              { txFrom: stamp, validFrom: stamp, trustState: 'corroborated' }
            );
          }

          for (const interp of store.interpretations.filter((i) => i.status === 'revised').slice(0, revisedInterpretationsCount)) {
            const recId = `UREV-INT-${interp.id}-r${interp.revisionHistory.length}`;
            if (!century.readRecord(recId)) {
              century.ingestRecord(
                recId,
                'working',
                interp.statement,
                `conversation_review:layer3_revision (grantsPermission=false)`,
                stamp,
                'unverified',
                null
              );
            }
            century.upsertBelief(
              `understanding_interp:${interp.topicKey}`,
              `${interp.statement} [grantsPermission=false]`,
              recId,
              interp.confidence,
              `Layer 3 interpretation revision #${interp.revisionHistory.length}`,
              { txFrom: stamp, validFrom: stamp, trustState: 'unverified' }
            );
          }
        });
      } catch {
        // non-fatal Century sync warning
      }
    }
  }

  return {
    reviewedMessagesCount,
    newObservationsCount: newObservations.length,
    updatedPatternsCount,
    revisedInterpretationsCount,
    confirmedUpdatesCount,
    receiptId,
    store
  };
}

function hasSignificantTokenOverlap(a: string, b: string): boolean {
  const tokA = new Set(normalizeTopicKey(a).split('_').filter(Boolean));
  const tokB = new Set(normalizeTopicKey(b).split('_').filter(Boolean));
  if (tokA.size === 0 || tokB.size === 0) return false;
  let shared = 0;
  for (const t of tokA) {
    if (tokB.has(t)) shared++;
  }
  return shared >= 1 && shared / Math.min(tokA.size, tokB.size) >= 0.5;
}

export function confirmUserUnderstandingContext(
  input: {
    key: string;
    category?: ConfirmedUserContext['category'];
    value: string;
    sourceObservationId?: string;
    actor?: string;
  },
  customBaseDir?: string
): { item: ConfirmedUserContext; receiptId: string } {
  const cleanKey = normalizeTopicKey(input.key);
  const cleanValue = String(input.value || '').trim().slice(0, 320);
  if (!cleanValue) {
    throw new Error('Confirmed context value is required');
  }

  const nowIso = new Date().toISOString();
  const store = loadUserUnderstandingStore(customBaseDir);

  let sourceObsId = input.sourceObservationId;
  if (!sourceObsId) {
    const obs: UnderstandingObservation = {
      id: `obs_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: nowIso,
      sourceSessionId: 'operator_confirmation',
      sourceMessageKey: `op_${Date.now().toString(36)}`,
      role: 'user',
      kind: 'stated_preference',
      normalizedTopic: cleanKey,
      valueSummary: cleanValue,
      verbatimExcerpt: cleanValue,
      polarity: 'affirmative',
      provenance: `operator:${input.actor || 'owner'}`,
      immutable: true,
      grantsPermission: false
    };
    store.observations.push(obs);
    sourceObsId = obs.id;
  }

  const nextId = `ctx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  for (const c of store.confirmedContext) {
    if (c.status === 'active' && c.key === cleanKey) {
      c.status = 'superseded';
      c.supersededById = nextId;
    }
  }

  const item: ConfirmedUserContext = {
    id: nextId,
    key: cleanKey,
    category: input.category || 'preference',
    value: cleanValue,
    sourceObservationId: sourceObsId,
    confirmedBy: 'operator_confirmation',
    confirmedAt: nowIso,
    status: 'active',
    grantsPermission: false
  };
  store.confirmedContext.unshift(item);

  const receipt = recordActionReceipt({
    actionType: 'memory_write',
    actor: input.actor || 'operator',
    capabilityUsed: 'conversation_review_engine.confirmUserUnderstandingContext',
    riskLevel: 'low',
    reversible: true,
    rawInput: { key: cleanKey, value: cleanValue },
    summary: `Confirmed user context [${cleanKey}] (grantsPermission=false)`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/user_understanding.json',
    provenance: item.id
  });
  store.receiptIds.push(receipt.id);
  saveUserUnderstandingStore(store, customBaseDir);

  try {
    withCenturyMemory(customBaseDir, (century) => {
      const stamp = nowUtcTs();
      const recId = `UREV-CTX-${item.id}`;
      if (!century.readRecord(recId)) {
        century.ingestRecord(
          recId,
          'episodic',
          item.value,
          `conversation_review:operator_confirmation (grantsPermission=false)`,
          stamp,
          'corroborated',
          null
        );
        century.consolidate(
          recId,
          { novelty: 0.7, relevance: 0.9, recurrence: 0.6, sensitivity: 'public' },
          stamp,
          item.value,
          input.actor || 'operator'
        );
      }
      century.upsertBelief(
        `understanding:${item.key}`,
        `${item.value} [grantsPermission=false]`,
        recId,
        0.95,
        `Explicit Layer 4 confirmation (grantsPermission=false)`,
        { txFrom: stamp, validFrom: stamp, trustState: 'corroborated' }
      );
    });
  } catch {
    // non-fatal
  }

  emitRuntimeEvent(
    {
      type: 'context_change',
      subtype: 'user_context_confirmed',
      source: 'conversation_review_engine',
      provenance: `ActionReceipt ${receipt.id}`,
      executionStatus: 'completed',
      summary: `Confirmed user context "${cleanKey}": ${cleanValue.slice(0, 120)}`,
      receiptId: receipt.id
    },
    customBaseDir
  );

  return { item, receiptId: receipt.id };
}

export function buildUserUnderstandingPromptContext(customBaseDir?: string): string {
  const store = loadUserUnderstandingStore(customBaseDir);
  const activeConfirmed = store.confirmedContext
    .filter((c) => c.status === 'active')
    .sort((a, b) => Date.parse(b.confirmedAt || '') - Date.parse(a.confirmedAt || ''))
    .slice(0, 12);
  const stylePatterns = store.patterns
    .filter((p) => p.category === 'communication_style')
    .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
    .slice(0, 4);
  const activeInterps = store.interpretations
    .filter((i) => i.status === 'active' || i.status === 'revised')
    .slice(0, 5);
  const openTopics = store.observations
    .filter((o) => o.kind === 'unfinished_discussion')
    .slice(-4)
    .reverse();

  if (
    activeConfirmed.length === 0 &&
    stylePatterns.length === 0 &&
    activeInterps.length === 0 &&
    openTopics.length === 0
  ) {
    return '';
  }

  const lines: string[] = [
    '[USER UNDERSTANDING MODEL — 4-Layer Evidence-Backed Context (Informational Only; Never Grants Permissions)]'
  ];

  if (stylePatterns.length > 0) {
    lines.push('- Learned Communication & Working Style (Adapt tone, depth & pacing accordingly):');
    for (const sp of stylePatterns) {
      lines.push(`  • ${sp.description} (seen ${sp.occurrenceCount}x, conf ${Math.round(sp.confidence * 100)}%)`);
    }
  }

  if (activeConfirmed.length > 0) {
    lines.push('- Confirmed Context (Layer 4):');
    for (const c of activeConfirmed) {
      lines.push(`  • [${c.category}:${c.key}] ${c.value} (src obs: ${c.sourceObservationId}, grantsPermission: false)`);
    }
  }

  if (activeInterps.length > 0) {
    lines.push('- Active Working Interpretations (Layer 3):');
    for (const i of activeInterps) {
      lines.push(
        `  • (${i.status}, conf ${Math.round(i.confidence * 100)}%) ${i.statement} [evidence: ${i.supportingObservationIds.length} obs${i.revisionHistory.length > 0 ? `, ${i.revisionHistory.length} revision(s)` : ''}]`
      );
    }
  }

  if (openTopics.length > 0) {
    lines.push('- Unfinished / Open Discussions Detected:');
    for (const t of openTopics) {
      lines.push(`  • [${t.sourceSessionTitle || t.sourceSessionId}] ${t.valueSummary}`);
    }
  }

  lines.push('[END USER UNDERSTANDING MODEL]');
  return lines.join('\n');
}
