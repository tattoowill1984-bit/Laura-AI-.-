import type {
  JudgmentActionType,
  JudgmentEvaluationInput,
  JudgmentEvaluationResult,
  JudgmentFactorScores
} from './src/types.js';
import { recordActionReceipt } from './action_receipts.js';
import { appendHistoricalEntry } from './open_memory_store.js';

const SECRET_OR_PRIVATE_DISCLOSURE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Google/Gemini API Key', regex: /\bAIza[0-9A-Za-z\-_]{20,}\b/ },
  { label: 'OpenAI/Bearer API Secret', regex: /\bsk-[A-Za-z0-9\-_]{16,}\b/ },
  { label: 'Account/Token Hex Secret', regex: /\b(?:AC|SK)[a-f0-9]{32}\b/i },
  {
    label: 'Explicit Secret or Passcode Assignment',
    regex: /\b(?:api[_-]?key|auth[_-]?token|bridge[_-]?token|owner[_-]?passcode|private[_-]?key|password|secret)\s*[:=]\s*[^\s]{6,}/i
  },
  {
    label: 'Private Environment File Dump',
    regex: /\b(?:GEMINI_API_KEY|OPENAI_API_KEY|LARUA_BRIDGE_API_KEY|LARUA_OWNER_PASSCODE|LARUA_GAS_RELAY_SECRET|TELEGRAM_BOT_TOKEN)\s*=/
  }
];

const FINANCIAL_OR_LEGAL_COMMITMENT_PATTERN =
  /\b(wire transfer|send\s+\$?\d+|pay\s+\$?\d+|authorize payment|purchase order|credit card|bank account|routing number|sign contract|binding agreement|commit funds|transfer money)\b/i;

const EXTERNAL_MUTATING_ACTIONS = new Set<JudgmentActionType>([
  'email_send',
  'email_reply',
  'sms_send',
  'external_disclosure',
  'financial_or_legal'
]);

export function detectSensitiveDisclosure(text: string): string | null {
  if (!text) return null;
  for (const p of SECRET_OR_PRIVATE_DISCLOSURE_PATTERNS) {
    if (p.regex.test(text)) {
      return p.label;
    }
  }
  return null;
}

export function detectFinancialOrLegalCommitment(text: string): boolean {
  if (!text) return false;
  return FINANCIAL_OR_LEGAL_COMMITMENT_PATTERN.test(text);
}

/**
 * Evaluates whether LARUA should act immediately, wait/defer, ask for clarification,
 * or decline an external/consequential action.
 *
 * Governing principle: Permission equals capability; judgment determines when it is used.
 */
export function evaluateAssistantActionJudgment(
  input: JudgmentEvaluationInput
): JudgmentEvaluationResult {
  const evaluatedAt = new Date().toISOString();
  const combinedText = `${input.subject || ''}\n${input.content || ''}`.trim();
  const confidence =
    typeof input.confidence === 'number'
      ? Math.max(0, Math.min(1, input.confidence))
      : input.explicitUserRequest
      ? 0.9
      : 0.72;
  const isExternalSend = EXTERNAL_MUTATING_ACTIONS.has(input.actionType);
  const intentClear =
    input.intentClarity === 'clear' ||
    (input.intentClarity !== 'missing' &&
      input.intentClarity !== 'ambiguous' &&
      Boolean(combinedText.length > 0 || !isExternalSend));

  const authorized = input.authorizedByUser !== false;
  const sensitiveMatch = detectSensitiveDisclosure(combinedText);
  const privacySafe = !sensitiveMatch;
  const hasFinancialOrLegal = FINANCIAL_OR_LEGAL_COMMITMENT_PATTERN.test(combinedText);

  const consequenceLevel: JudgmentFactorScores['consequenceLevel'] =
    input.actionType === 'financial_or_legal' || hasFinancialOrLegal
      ? 'irreversible_or_financial'
      : isExternalSend || input.actionType === 'file_mutation'
      ? 'high'
      : input.actionType === 'email_draft' || input.actionType === 'email_organize' || input.actionType === 'reminder_manage'
      ? 'medium'
      : 'low';

  const recentDuplicates = Math.max(0, input.recentDuplicateCount || 0);
  const currentHour =
    typeof input.localHour === 'number' && Number.isFinite(input.localHour)
      ? input.localHour
      : new Date().getHours();
  const inQuietHours = Boolean(
    input.quietHours &&
      ((input.quietHours.startHour <= input.quietHours.endHour &&
        currentHour >= input.quietHours.startHour &&
        currentHour < input.quietHours.endHour) ||
        (input.quietHours.startHour > input.quietHours.endHour &&
          (currentHour >= input.quietHours.startHour || currentHour < input.quietHours.endHour)))
  );

  const timingAppropriate = recentDuplicates === 0 && !(inQuietHours && !input.isUrgent && !input.explicitUserRequest);

  const factors: JudgmentFactorScores = {
    intentClear,
    relevant: input.explicitUserRequest !== false || confidence >= 0.6,
    authorized,
    confidence,
    timingAppropriate,
    privacySafe,
    consequenceLevel
  };

  let verdict: JudgmentEvaluationResult['verdict'] = 'act_now';
  let reason = 'Clear intent, appropriate timing, privacy checks passed, and scope is relevant.';
  let clarifyingQuestion: string | undefined;
  let recommendedDelayMinutes: number | undefined;
  let riskLevel: JudgmentEvaluationResult['riskLevel'] =
    consequenceLevel === 'low' ? 'low' : consequenceLevel === 'medium' ? 'medium' : 'high';

  // 1. Hard decline checks: secret exfiltration, unauthorized external disclosure, unapproved financial/legal commitment
  if (!privacySafe) {
    verdict = 'decline';
    reason = `Blocked outbound action to protect confidentiality: detected ${sensitiveMatch} in message content.`;
    riskLevel = 'high';
  } else if (!authorized && isExternalSend) {
    verdict = 'decline';
    reason = 'External communication or consequential mutation is not authorized for the current caller.';
    riskLevel = 'high';
  } else if (consequenceLevel === 'irreversible_or_financial' && !input.explicitUserRequest) {
    verdict = 'decline';
    reason =
      'Financial commitments, payments, or legally binding terms will not be sent autonomously without direct user instruction.';
    riskLevel = 'high';
  } else if (consequenceLevel === 'irreversible_or_financial' && !input.confirmedFinancialCommitment) {
    verdict = 'ask_clarification';
    reason =
      'Action appears to carry financial or legally binding commitments; explicit confirmation of terms and recipient is required before executing.';
    clarifyingQuestion = `Please explicitly confirm the exact recipient (${input.targetRecipient || 'unspecified'}) and financial/legal commitment details before I proceed.`;
    riskLevel = 'high';
  }
  // 2. Clarification checks: missing/ambiguous target or low-confidence irreversible outbound action
  else if (isExternalSend && Array.isArray(input.ambiguousMatches) && input.ambiguousMatches.length > 1) {
    verdict = 'ask_clarification';
    reason = `Recipient "${input.targetRecipient || 'target'}" matched multiple contacts (${input.ambiguousMatches.slice(0, 3).join(', ')}).`;
    clarifyingQuestion = `Which contact should receive this message: ${input.ambiguousMatches.slice(0, 4).join(', ')}?`;
    riskLevel = 'medium';
  } else if (isExternalSend && (!input.targetRecipient || input.recipientResolved === false)) {
    verdict = 'ask_clarification';
    reason = 'External send requires a resolved recipient address or phone number.';
    clarifyingQuestion =
      input.channel === 'sms'
        ? 'Which phone number or contact should I text?'
        : 'Which recipient email address should I use?';
    riskLevel = 'medium';
  } else if (isExternalSend && (!intentClear || !combinedText)) {
    verdict = 'ask_clarification';
    reason = 'Message intent or content is empty or ambiguous for an irreversible external send.';
    clarifyingQuestion = 'What exact message would you like me to send?';
    riskLevel = 'medium';
  } else if (isExternalSend && !input.explicitUserRequest && confidence < 0.72) {
    verdict = 'ask_clarification';
    reason = `Autonomous outbound confidence (${Math.round(confidence * 100)}%) is below threshold for unprompted delivery.`;
    clarifyingQuestion = `Should I go ahead and send this ${input.channel || 'message'} to ${input.targetRecipient}?`;
    riskLevel = 'medium';
  }
  // 3. Timing & redundancy checks: avoid spam repeats, quiet-hour non-urgent pings, or blind retry during provider outage
  else if (recentDuplicates > 0) {
    verdict = 'wait_or_defer';
    recommendedDelayMinutes = 10;
    reason = `An identical message to ${input.targetRecipient || 'this recipient'} was already processed recently; deferring to avoid duplicate outreach.`;
    riskLevel = 'low';
  } else if (inQuietHours && !input.isUrgent && !input.explicitUserRequest) {
    verdict = 'wait_or_defer';
    recommendedDelayMinutes = 60;
    reason = 'Deferred non-urgent autonomous outreach during configured quiet hours.';
    riskLevel = 'low';
  } else if (input.providerAvailable === false && !input.explicitUserRequest) {
    verdict = 'wait_or_defer';
    recommendedDelayMinutes = 15;
    reason = 'Communication provider is temporarily unavailable; deferring autonomous follow-through rather than failing repeatedly.';
    riskLevel = 'low';
  }

  let receiptId: string | undefined;
  if (input.recordReceipt !== false && (verdict !== 'act_now' || isExternalSend)) {
    const receipt = recordActionReceipt({
      actionType: 'judgment_eval',
      actor: 'larua-judgment-evaluator',
      capabilityUsed: `assistant_judgment.evaluate (${input.actionType})`,
      riskLevel,
      reversible: verdict !== 'act_now',
      rawInput: {
        actionType: input.actionType,
        channel: input.channel,
        targetRecipient: input.targetRecipient,
        verdict,
        confidence
      },
      summary: `Judgment [${verdict.toUpperCase()}] for ${input.actionType}: ${reason}`,
      outcome: verdict === 'act_now' ? 'executed' : verdict === 'decline' ? 'blocked' : 'skipped',
      reasonIfBlocked: verdict === 'act_now' ? undefined : reason,
      provenance: 'Pre-action assistant judgment evaluation',
      customBaseDir: input.customBaseDir
    });
    receiptId = receipt.id;

    if (verdict !== 'act_now') {
      try {
        appendHistoricalEntry(
          {
            eventType: 'JUDGMENT_DECISION',
            actor: 'assistant_judgment',
            details: `Evaluated ${input.actionType} -> ${verdict.toUpperCase()}: ${reason}`,
            provenance: `ActionReceipt ${receipt.id}`
          },
          input.customBaseDir
        );
      } catch {
        // non-fatal
      }
    }
  }

  return {
    verdict,
    reason,
    clarifyingQuestion,
    recommendedDelayMinutes,
    riskLevel,
    factors,
    receiptId,
    evaluatedAt
  };
}
