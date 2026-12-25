import type { ActionReceipt } from '../../src/types.js';
import { recordOperationalOutcome } from '../../reflection_engine.js';
import {
  buildBehavioralRulePromptBlock,
  listBehavioralRules,
  runBehavioralFeedbackCycle
} from './behavioralFeedbackLoop.js';
import { discoverTools } from './toolDiscovery.js';
import { compactContextTurns } from './contextCompactor.js';
import { matchSkillsForPrompt } from './agentConfigAndSkills.js';

export interface GenericHistoryMessage {
  role: string;
  content?: string;
  attachments?: any[];
}

export interface AutonomousTurnContextResult<T extends GenericHistoryMessage = GenericHistoryMessage> {
  promptBlock: string;
  effectiveHistory: T[];
  matchedSkillIds: string[];
  discoveredToolNames: string[];
  compactionApplied: boolean;
  compactionSavedTokens: number;
}

const COMPACT_MIN_MESSAGES = 14;
const COMPACT_MIN_CHARS = 14_000;
const COMPACT_KEEP_RECENT = 8;

/**
 * Automatically prepares everything Larua needs for a normal chat or Telegram message
 * with zero extra panels, buttons, or manual toggles:
 *   1. Matches active reusable skills against the user's message
 *   2. Discovers the most relevant tools (with reliability & strategy hints)
 *   3. Injects active closed-loop behavioral rules
 *   4. Automatically compacts long conversation history while keeping recent turns intact
 */
export function prepareAutonomousTurnContext<T extends GenericHistoryMessage>(input: {
  prompt: string;
  history?: T[];
  sessionId?: string;
  customBaseDir?: string;
}): AutonomousTurnContextResult<T> {
  const prompt = String(input.prompt || '').trim();
  const rawHistory = Array.isArray(input.history) ? input.history : [];
  const sections: string[] = [];

  // 1. Active closed-loop behavioral rules learned from previous outcomes
  const rulesBlock = buildBehavioralRulePromptBlock(6, input.customBaseDir);
  if (rulesBlock) {
    sections.push(rulesBlock);
  }

  // 2. Auto-matched reusable skills for this message
  const matchedSkills = prompt ? matchSkillsForPrompt(prompt, input.customBaseDir).slice(0, 3) : [];
  if (matchedSkills.length > 0) {
    const skillLines = matchedSkills.map((s) => {
      const toolNote = s.recommendedTools.length > 0 ? ` (preferred tools: ${s.recommendedTools.join(', ')})` : '';
      return `• [${s.name}]${toolNote}: ${s.instructions}`;
    });
    sections.push(
      `[AUTO-ENGAGED SKILLS]\nApply these matching workflows automatically without asking the user to pick them:\n${skillLines.join('\n')}`
    );
  }

  // 3. Automatic relevant tool discovery with reliability warnings & strategy hints
  const discovered = prompt
    ? discoverTools({ query: prompt, limit: 6, customBaseDir: input.customBaseDir }).matches
    : [];
  if (discovered.length > 0) {
    const toolLines = discovered.map((t) => {
      const relNote =
        t.reliability && t.reliability.total > 0
          ? ` | reliability: ${Math.round(t.reliability.successRate * 100)}% (${t.reliability.total})`
          : '';
      const hintNote =
        t.strategyHints.length > 0 ? ` | strategy: ${t.strategyHints[0].strategyHint}` : '';
      return `• ${t.name} [${t.policyTier}]${relNote}${hintNote}`;
    });
    sections.push(
      `[AUTO-DISCOVERED TOOLS]\nPick the best matching tool(s) and complete the request end-to-end:\n${toolLines.join('\n')}`
    );
  }

  // 4. Automatic context compaction when a conversation grows long
  let effectiveHistory: T[] = rawHistory;
  let compactionApplied = false;
  let compactionSavedTokens = 0;

  const totalChars = rawHistory.reduce((sum, m) => sum + String(m?.content || '').length, 0);
  if (rawHistory.length >= COMPACT_MIN_MESSAGES || totalChars >= COMPACT_MIN_CHARS) {
    const keepCount = Math.min(COMPACT_KEEP_RECENT, Math.max(4, Math.floor(rawHistory.length / 2)));
    const olderSlice = rawHistory.slice(0, rawHistory.length - keepCount);
    const tailSlice = rawHistory.slice(rawHistory.length - keepCount);

    if (olderSlice.length >= 2) {
      try {
        const snapshot = compactContextTurns({
          sessionId: (input.sessionId || 'chat_auto').slice(0, 120),
          keepRecent: 0,
          turns: olderSlice.map((m) => ({
            role: m.role === 'model' ? 'assistant' : m.role || 'user',
            content: String(m.content || '')
          })),
          customBaseDir: input.customBaseDir
        });
        if (snapshot.summaryText) {
          compactionApplied = true;
          compactionSavedTokens = snapshot.estimatedTokensSaved || 0;
          const summaryMsg = {
            role: 'user',
            content: `[EARLIER CONVERSATION SUMMARY — auto-compacted ${snapshot.compactedTurnCount} message(s)]\n${snapshot.summaryText}`
          } as T;
          effectiveHistory = [summaryMsg, ...tailSlice];
        }
      } catch {
        // Non-fatal: fall back to raw history cleanly
        effectiveHistory = rawHistory;
      }
    }
  }

  // 5. Seamless single-message ownership directive
  sections.push(
    `[SEAMLESS AUTONOMY]\nWhen the user sends a message, voice note, or request, take care of the whole task behind the scenes using your tools, skills, memory, and context. Never ask them to open extra panels, click settings tabs, or manage internal workflows—just handle it and give a clear, natural answer.`
  );

  return {
    promptBlock: sections.filter(Boolean).join('\n\n'),
    effectiveHistory,
    matchedSkillIds: matchedSkills.map((s) => s.id),
    discoveredToolNames: discovered.map((t) => t.name),
    compactionApplied,
    compactionSavedTokens
  };
}

/**
 * Feeds real tool execution outcomes from ordinary chat/Telegram turns into
 * reflection_engine and automatically runs the closed-loop behavioral feedback cycle
 * whenever a failure occurs or active rules are awaiting post-activation evaluation.
 */
export function recordAndLearnFromTurn(input: {
  domain: string;
  receipts: ActionReceipt[];
  claimDiscrepancyCount?: number;
  streamedSuccessfully: boolean;
  customBaseDir?: string;
}): {
  recordedCount: number;
  feedbackCycleRan: boolean;
  rulesCreated: number;
  rulesPromoted: number;
  rulesRolledBack: number;
} {
  let recordedCount = 0;
  let sawFailure = !input.streamedSuccessfully || (input.claimDiscrepancyCount || 0) > 0;
  const seenCapabilities = new Set<string>();

  for (const r of input.receipts || []) {
    const cap = String(r?.capabilityUsed || '').trim();
    if (!cap || seenCapabilities.has(cap)) continue;
    seenCapabilities.add(cap);

    const isFailure = r.outcome === 'failed' || r.outcome === 'blocked';
    if (isFailure) sawFailure = true;

    try {
      recordOperationalOutcome(
        {
          domain: input.domain || 'general',
          category: String(r.actionType || 'tool_call'),
          success: !isFailure,
          verificationPassed: r.outcome === 'executed',
          summary: String(r.summary || cap).slice(0, 260),
          toolName: cap,
          failedStep: isFailure ? cap : undefined,
          failureReason: isFailure ? String(r.reasonIfBlocked || r.summary || 'Tool execution failed').slice(0, 220) : undefined,
          provenance: `receipt:${r.id}`,
          recoveryStatus: isFailure ? 'awaiting_repair' : 'resolved'
        },
        input.customBaseDir
      );
      recordedCount += 1;
    } catch {
      // Non-fatal
    }
  }

  let hasActiveRules = false;
  try {
    hasActiveRules = listBehavioralRules({ status: 'active', customBaseDir: input.customBaseDir }).length > 0;
  } catch {
    hasActiveRules = false;
  }

  if (!sawFailure && !(recordedCount > 0 && hasActiveRules)) {
    return {
      recordedCount,
      feedbackCycleRan: false,
      rulesCreated: 0,
      rulesPromoted: 0,
      rulesRolledBack: 0
    };
  }

  try {
    const cycle = runBehavioralFeedbackCycle({
      minFailures: 2,
      minPostSamples: 2,
      autoActivateSafeRules: true,
      autoRollbackRegressed: true,
      customBaseDir: input.customBaseDir
    });
    return {
      recordedCount,
      feedbackCycleRan: true,
      rulesCreated: cycle.rulesCreated.length,
      rulesPromoted: cycle.rulesPromoted.length,
      rulesRolledBack: cycle.rulesRolledBack.length
    };
  } catch {
    return {
      recordedCount,
      feedbackCycleRan: false,
      rulesCreated: 0,
      rulesPromoted: 0,
      rulesRolledBack: 0
    };
  }
}
