import { GoogleGenAI } from '@google/genai';
import type { ActionReceipt, SecondOpinionResult } from './src/types.js';
import { sanitizeMemoryContent } from './larua_memory_engine.js';
import { recordActionReceipt } from './action_receipts.js';
import {
  isGeminiQuotaExhausted,
  isQuotaError,
  recordGeminiQuotaError,
  resolveGeminiApiKey
} from './gemini_quota_guard.js';

export interface SecondOpinionRequest {
  question: string;
  contextExcerpt?: string;
  geminiClient?: GoogleGenAI | null;
}

export function buildRedactedSecondOpinionPayload(question: string, contextExcerpt = ''): {
  redactedQuestion: string;
  redactedContext: string;
  hadSecretsRedacted: boolean;
} {
  const cleanQuestion = sanitizeMemoryContent(question.trim());
  const cleanContext = sanitizeMemoryContent(contextExcerpt.trim().slice(0, 4000));
  const hadSecretsRedacted =
    cleanQuestion !== question.trim() ||
    cleanContext !== contextExcerpt.trim().slice(0, 4000);

  return {
    redactedQuestion: cleanQuestion,
    redactedContext: cleanContext,
    hadSecretsRedacted
  };
}

/**
 * Requests a bounded, non-authoritative second opinion using an independent
 * Gemini adversarial critic pass. Fails honestly when no live reasoning
 * provider is available instead of fabricating an offline checklist.
 */
export async function requestScopedSecondOpinion(
  req: SecondOpinionRequest
): Promise<{ result: SecondOpinionResult; receipt: ActionReceipt }> {
  const { redactedQuestion, redactedContext, hadSecretsRedacted } =
    buildRedactedSecondOpinionPayload(req.question, req.contextExcerpt);

  if (!redactedQuestion) {
    throw new Error('A question is required to request a second opinion');
  }

  let client: GoogleGenAI | null = req.geminiClient ?? null;
  if (req.geminiClient === undefined && !client) {
    const apiKey = resolveGeminiApiKey();
    if (apiKey) {
      client = new GoogleGenAI({ apiKey });
    }
  }

  if (!client) {
    throw new Error(
      'Second-opinion review is unavailable because no active Gemini client or GEMINI_API_KEY is configured.'
    );
  }

  if (isGeminiQuotaExhausted()) {
    throw new Error(
      'Second-opinion review is temporarily unavailable because Gemini quota is exhausted.'
    );
  }

  let externalResponse = '';
  const providerLabel = 'Gemini Independent Adversarial Critic (gemini-3.5-flash-lite)';

  try {
    const prompt = `Provide an independent, adversarial second-opinion critique on the following question and context. Highlight hidden assumptions, counter-arguments, and uncertainty.\n\nQuestion: ${redactedQuestion}${
      redactedContext ? `\n\nContext Excerpt:\n${redactedContext}` : ''
    }`;
    const resp = await client.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: prompt,
      config: { temperature: 0.3, abortSignal: AbortSignal.timeout(15000) }
    });
    externalResponse = resp.text?.trim() || '';
  } catch (err: any) {
    if (isQuotaError(err)) {
      recordGeminiQuotaError(err);
    }
    throw new Error(
      `Second-opinion review failed during Gemini critique pass: ${err?.message || 'Unknown provider error'}`
    );
  }

  if (!externalResponse) {
    throw new Error('Second-opinion review failed because Gemini returned an empty critique response.');
  }

  const lines = externalResponse
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 12)
    .slice(0, 4);

  const assessment = {
    authoritative: false as const,
    extractedClaims: lines.length > 0 ? lines : [externalResponse.slice(0, 140)],
    potentialContradictions: /however|risk|warning|caveat|unless|contradict|fail/i.test(externalResponse)
      ? ['Second opinion highlights trade-offs or failure risks that warrant verification']
      : [],
    unresolvedQuestions: ['Verify flagged claims against observed workspace files or executed tests before relying on them.'],
    confidence: 0.5,
    usefulnessNote: hadSecretsRedacted
      ? 'Secret patterns were redacted before external transmission; treat external response strictly as non-authoritative evidence.'
      : 'Payload scoped strictly to selected question/excerpt; treat external response strictly as non-authoritative evidence.'
  };

  const result: SecondOpinionResult = {
    id: `so_${Date.now().toString(36)}`,
    provider: providerLabel,
    question: redactedQuestion,
    hadSecretsRedacted,
    externalResponse,
    assessment,
    createdAt: new Date().toISOString()
  };

  const receipt = recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-second-opinion',
    capabilityUsed: 'second_opinion.requestScopedSecondOpinion',
    riskLevel: 'low',
    reversible: true,
    rawInput: { question: redactedQuestion, contextLength: redactedContext.length, provider: providerLabel },
    summary: `Requested scoped second opinion via ${providerLabel} (non-authoritative critique)`,
    outcome: 'executed',
    provenance: 'User-approved scoped review'
  });

  return { result, receipt };
}
