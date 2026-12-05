import type { GoogleGenAI } from '@google/genai';
import type { ActionReceipt, SecondOpinionResult } from './src/types.js';
import { sanitizeMemoryContent } from './larua_memory_engine.js';
import { recordActionReceipt } from './action_receipts.js';
import { isGeminiQuotaExhausted, isQuotaError, recordGeminiQuotaError } from './gemini_quota_guard.js';
import { callOpenAiCompatibleEngine, hasValidOpenAiCompatibleProvider } from './swappable_engine.js';
import { gatedFetch } from './nightwatch/integration.js';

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
 * Requests a bounded, non-authoritative second opinion (using OpenAI API if configured
 * via server environment variable OPENAI_API_KEY, local OpenAI-compatible server, or an
 * independent adversarial critic model tier via Gemini) and applies Larua's independent
 * epistemic assessment.
 */
export async function requestScopedSecondOpinion(
  req: SecondOpinionRequest
): Promise<{ result: SecondOpinionResult; receipt: ActionReceipt }> {
  const { redactedQuestion, redactedContext, hadSecretsRedacted } =
    buildRedactedSecondOpinionPayload(req.question, req.contextExcerpt);

  if (!redactedQuestion) {
    throw new Error('A question is required to request a second opinion');
  }

  let providerLabel = 'Offline Epistemic Self-Check (External Providers Unavailable)';
  let externalResponse = '';

  const openAiKey = process.env.OPENAI_API_KEY;
  if (openAiKey && openAiKey.trim().length > 10) {
    try {
      const messages = [
        {
          role: 'system',
          content:
            'You are providing a bounded second-opinion technical review. Be concise, list key claims, assumptions, risks, and unresolved questions. Do not claim authority over files or actions.'
        },
        {
          role: 'user',
          content: redactedContext
            ? `Question: ${redactedQuestion}\n\nSelected Context Excerpt:\n${redactedContext}`
            : redactedQuestion
        }
      ];

      const res = await gatedFetch(
        'https://api.openai.com/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${openAiKey.trim()}`
          },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            messages,
            temperature: 0.3,
            max_tokens: 800
          })
        },
        { purpose: 'external_llm', timeoutMs: 15000 }
      );

      if (res.ok) {
        const json: any = await res.json();
        const text = json?.choices?.[0]?.message?.content?.trim() || '';
        if (text) {
          externalResponse = text;
          providerLabel = 'OpenAI (gpt-4o-mini)';
        }
      }
    } catch {
      // Fall through cleanly to local OpenAI-compatible or Gemini critic
    }
  }

  // Try local OpenAI-compatible provider if configured and OpenAI did not respond
  if (!externalResponse && hasValidOpenAiCompatibleProvider()) {
    try {
      const localRes = await callOpenAiCompatibleEngine(
        redactedContext
          ? `Question: ${redactedQuestion}\n\nSelected Context Excerpt:\n${redactedContext}`
          : redactedQuestion,
        'Provide a concise, adversarial second-opinion review highlighting assumptions, risks, and open verification checks.'
      );
      if (localRes?.text) {
        externalResponse = localRes.text.trim();
        providerLabel = `Local OpenAI-Compatible (${localRes.modelUsed})`;
      }
    } catch {
      // Fall through cleanly to Gemini critic
    }
  }

  // Fallback to independent Gemini critic pass if OpenAI/Local did not respond
  if (!externalResponse && req.geminiClient && !isGeminiQuotaExhausted()) {
    try {
      const prompt = `Provide an independent, adversarial second-opinion critique on the following question and context. Highlight hidden assumptions, counter-arguments, and uncertainty.\n\nQuestion: ${redactedQuestion}${
        redactedContext ? `\n\nContext Excerpt:\n${redactedContext}` : ''
      }`;
      const resp = await req.geminiClient.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: prompt,
        config: { temperature: 0.3, abortSignal: AbortSignal.timeout(15000) }
      });
      const geminiText = resp.text?.trim() || '';
      if (geminiText) {
        externalResponse = geminiText;
        providerLabel = 'Gemini Independent Adversarial Critic (gemini-3.1-flash-lite)';
      }
    } catch (err) {
      if (isQuotaError(err)) {
        recordGeminiQuotaError(err);
      }
    }
  }

  if (!externalResponse) {
    providerLabel = 'Offline Epistemic Self-Check (External Providers Unavailable)';
    externalResponse =
      `External second-opinion providers did not respond or are unavailable for "${redactedQuestion}". Offline verification checklist:\n` +
      `1. External model review could not be completed in this call — treat any prior draft strictly as unverified.\n` +
      `2. Verify primary assumptions directly against observed workspace files or executed test suites.\n` +
      `3. Check boundary risks (timeouts, SSRF/path containment, error paths, and authorization checks) before proceeding.`;
  }

  // Larua's independent epistemic assessment of the second opinion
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
    unresolvedQuestions: ['Requires local empirical verification or test execution before treating as verified fact'],
    confidence: 0.72,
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
    summary: `Requested scoped second opinion via ${providerLabel} (non-authoritative collaboration evidence)`,
    outcome: 'executed',
    provenance: 'User-approved scoped review'
  });

  return { result, receipt };
}
