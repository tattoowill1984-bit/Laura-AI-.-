// sovereign_intelligence_synthesizer.ts - Built-In Conversational & Epistemic Synthesizer
// Enables Larua to converse naturally, manage memory, inspect plain-text attachments,
// summarize fetched public webpages, resolve tensions honestly, and stay seamless across fallbacks.

import { queryKnowledgeBase } from './persistent_knowledge_base.js';
import { getLongTermMemory } from './sovereign_spine.js';
import { searchMemories } from './larua_memory_engine.js';
import { getWorkingWindow, retrieveSixTierMemorySlice } from './open_memory_store.js';
import { getCenturyMemorySystem, nowUtcTs } from './century_memory.js';
import { detectAndAnalyzeContradictions } from './contradiction_kernel.js';
import { buildTemporalSnapshot } from './temporal_context.js';
import { getRecentReflections } from './reflection_engine.js';
import { getActiveReasoningEngineId, listReasoningEngines } from './swappable_engine.js';
import {
  getLastGeminiProviderStatus,
  getQuotaRemainingCooldownSec,
  isGeminiQuotaExhausted,
  resolveGeminiApiKey,
  type ClassifiedProviderError
} from './gemini_quota_guard.js';
import { loadLlmConnectionState } from './llm_connection_manager.js';
import { getAssistantBriefingSnapshot } from './assistant_followup_engine.js';
import { listReminders, getOverdueReminders } from './reminders_engine.js';
import { loadBoundedTasks } from './bounded_tasks.js';
import { dispatchCompanionChatTool } from './larua_control_bridge.js';
import { recordActionReceipt } from './action_receipts.js';
import { buildPersistentIdentityContinuitySnapshot } from './assistant_continuity_snapshot.js';
import { buildScopedCommunicationContext } from './communications_engine.js';
import { extractDocumentAttachment } from './document_analyzer.js';
import { evaluateToolExecutionPolicy } from './permission_policy_evaluator.js';
import { classifyChatTurnIntent } from './chat_intent_router.js';
import type { ActionReceipt, AuthorizationScope } from './src/types.js';

export interface SovereignBrowseSummary {
  url: string;
  title: string;
  readingTimeMinutes: number;
  keyPoints: string[];
  extractedText: string;
}

export interface SovereignAttachmentSummary {
  name?: string;
  mimeType: string;
  data: string;
  size?: number;
}

export interface SovereignSynthesisContext {
  history?: Array<{ role: string; content: string }>;
  systemInstruction?: string;
  userEmail?: string;
  activeDomain?: string;
  attachments?: SovereignAttachmentSummary[];
  browseData?: SovereignBrowseSummary | null;
  createdReminder?: {
    id: string;
    title: string;
    dueAt: string;
    timezone: string;
    inferredDefaultTime?: boolean;
  } | null;
  savedMemories?: Array<{ key: string; content: string }>;
  authorizedByUser?: boolean;
  explicitUserRequest?: boolean;
  googleAccessToken?: string;
  requireOutboundSendApproval?: boolean;
  autoConfirmSafeOutbound?: boolean;
  authorizedScope?: AuthorizationScope;
  confirmedFinancialCommitment?: boolean;
  onOutboundApprovalRequired?: (proposal: any) => void;
  onToolExecuted?: (event: {
    toolName: string;
    args: Record<string, unknown>;
    result: { success: boolean; data?: any; error?: string };
    receipt: ActionReceipt;
  }) => void;
  diagnosticContext?: {
    requestedEngine?: string;
    activeModelName?: string;
    failures?: ClassifiedProviderError[];
    autoFallbackEnabled?: boolean;
    customBaseDir?: string;
  };
}

interface DeterministicRouteMatch {
  toolName: string;
  args: Record<string, unknown>;
}

function normalizeConversationalPrefix(prompt: string): string {
  let current = (prompt || '').trim();
  for (let i = 0; i < 3; i++) {
    const next = current
      .replace(/^(?:hey\s+larua|larua)[,:\s]+/i, '')
      .replace(/^(?:can\s+you|could\s+you|would\s+you|will\s+you)\s+/i, '')
      .replace(/^(?:please|kindly|just|go\s+ahead\s+and|i\s+need\s+you\s+to|i\s+want\s+you\s+to)\s+/i, '')
      .trim();
    if (next === current) break;
    current = next;
  }
  return current.replace(/[?!.]+$/g, '').trim();
}

function matchUnifiedCoordinatorIntent(rawPrompt: string): DeterministicRouteMatch | null {
  const trimmed = normalizeConversationalPrefix(rawPrompt);
  if (!trimmed) return null;

  // Explicit unified briefings, morning catch-ups, and comms triage
  if (
    /^(?:give\s+me\s+(?:a\s+|my\s+)?)?(?:morning|daily|unified|assistant|concise)\s+(?:briefing|catch-?up|summary|overview)(?:\b.*)?$/i.test(
      trimmed
    ) ||
    /^(?:catch\s+me\s+up|what(?:'s|\s+is)\s+on\s+my\s+plate|coordinate\s+(?:my\s+)?(?:day|everything|schedule|plate))(?:\b.*)?$/i.test(
      trimmed
    )
  ) {
    return {
      toolName: 'larua_coordinate_workflow',
      args: { workflow: 'daily_briefing', goal: rawPrompt.trim() }
    };
  }

  if (
    /^(?:triage|check\s+all)\s+(?:my\s+)?(?:messages|communications|comms|inbox\s+and\s+texts?|emails?\s+and\s+(?:texts?|sms))(?:\b.*)?$/i.test(
      trimmed
    )
  ) {
    return {
      toolName: 'larua_coordinate_workflow',
      args: { workflow: 'triage_communications', goal: rawPrompt.trim() }
    };
  }

  if (
    /^(?:resolve|fix|optimize|auto[- ]?prep)\s+(?:my\s+)?(?:schedule(?:\s+conflicts?)?|upcoming\s+plans?|conflicts?\s+and\s+prep)(?:\b.*)?$/i.test(
      trimmed
    )
  ) {
    return {
      toolName: 'larua_coordinate_workflow',
      args: { workflow: 'resolve_schedule', goal: rawPrompt.trim() }
    };
  }

  // Compound multi-feature goal (only when explicitly asked to coordinate or build an end-to-end workflow)
  const lower = trimmed.toLowerCase();
  const isExplicitCoordination = /\b(?:coordinate|orchestrate|set\s+up\s+a\s+workflow|plan\s+and\s+coordinate|workflow\s+for)\b/i.test(lower);
  const hasClauseConnector = /\b(?:and|then|,)\b/i.test(lower);
  if (hasClauseConnector && isExplicitCoordination) {
    const domainsMatched = [
      /\b(email|emails|gmail|inbox)\b/.test(lower),
      /\b(sms|text|texts)\b/.test(lower),
      /\b(remind|reminder|reminders)\b/.test(lower),
      /\b(plan|prep|prepare|logistics|itinerary|schedule|appointment|vet|doctor|meeting|trip)\b/.test(lower),
      /\b(follow-?up|commitment|remember)\b/.test(lower)
    ].filter(Boolean).length;

    if (domainsMatched >= 2 && !/^(?:send|draft)\s+(?:an?\s+)?(?:email|sms|text)\b/i.test(lower)) {
      return {
        toolName: 'larua_coordinate_workflow',
        args: { workflow: 'coordinate_goal', goal: rawPrompt.trim() }
      };
    }
  }

  return null;
}

function matchDeterministicToolIntent(prompt: string): DeterministicRouteMatch | null {
  const rawTrimmed = (prompt || '').trim();
  if (!rawTrimmed) return null;
  const trimmed = normalizeConversationalPrefix(rawTrimmed);
  if (!trimmed) return null;

  // 1. Directory listing
  const dirCmdMatch = trimmed.match(/^(?:list|ls)(?:\s+(?:files(?:\s+in)?|dir(?:ectory)?))?(?:\s+([^\s]+))?$/i);
  const showDirMatch = trimmed.match(/^show\s+(?:files(?:\s+in)?|dir(?:ectory)?)(?:\s+([^\s]+))?$/i);
  const dirMatch = dirCmdMatch || showDirMatch;
  if (dirMatch) {
    return { toolName: 'larua_list_directory', args: { path: dirMatch[1] || '.' } };
  }

  // 2. File inspection (skip URLs so Section 2 web browse handles them)
  const fileMatch = trimmed.match(/^(?:inspect|read|open|cat|view)\s+(?:file\s+)?([^\s]+)$/i);
  if (fileMatch && !/^https?:\/\//i.test(fileMatch[1])) {
    return { toolName: 'larua_inspect_file', args: { path: fileMatch[1] } };
  }

  // 3. Health & Diagnostics
  if (/^(?:check\s+health|health\s+check|system\s+health|check\s+engine\s+health)$/i.test(trimmed)) {
    return { toolName: 'larua_get_health', args: {} };
  }
  if (/^(?:run\s+(?:system\s+)?diagnostics|system\s+status|diagnostics)$/i.test(trimmed)) {
    return { toolName: 'larua_get_diagnostics', args: {} };
  }

  // 4. Reminders, Follow-ups, Communications, Memory, Tool Search & Web Search
  if (/^(?:list|show|check)\s+overdue\s+reminders$/i.test(trimmed)) {
    return { toolName: 'larua_manage_reminder', args: { action: 'list_overdue' } };
  }
  if (/^(?:list|show|check)\s+(?:my\s+)?reminders$/i.test(trimmed)) {
    return { toolName: 'larua_list_reminders', args: {} };
  }
  const snoozeRemMatch = trimmed.match(/^snooze\s+reminder\s+([a-zA-Z0-9_-]+)(?:\s+(?:for\s+)?(\d+)\s*(?:m|min|mins|minutes?)?)?$/i);
  if (snoozeRemMatch) {
    return {
      toolName: 'larua_manage_reminder',
      args: { action: 'snooze', id: snoozeRemMatch[1], snoozeMinutes: snoozeRemMatch[2] ? Number(snoozeRemMatch[2]) : 15 }
    };
  }
  const completeRemMatch = trimmed.match(/^(?:complete|finish|done)\s+reminder\s+([a-zA-Z0-9_-]+)$/i);
  if (completeRemMatch) {
    return { toolName: 'larua_manage_reminder', args: { action: 'complete', id: completeRemMatch[1] } };
  }
  const dismissRemMatch = trimmed.match(/^dismiss\s+reminder\s+([a-zA-Z0-9_-]+)$/i);
  if (dismissRemMatch) {
    return { toolName: 'larua_manage_reminder', args: { action: 'dismiss', id: dismissRemMatch[1] } };
  }
  const deleteRemMatch = trimmed.match(/^(?:delete|remove)\s+reminder\s+([a-zA-Z0-9_-]+)$/i);
  if (deleteRemMatch) {
    return { toolName: 'larua_manage_reminder', args: { action: 'delete', id: deleteRemMatch[1] } };
  }

  if (/^(?:list|show|check)\s+(?:open\s+)?(?:follow-?ups|commitments|assistant\s+briefing)$/i.test(trimmed)) {
    return { toolName: 'larua_manage_followup', args: { action: 'list_followups' } };
  }
  const completeCommitMatch = trimmed.match(/^(?:complete|finish|resolve)\s+(?:commitment|follow-?up)\s+([a-zA-Z0-9_-]+)$/i);
  if (completeCommitMatch) {
    return {
      toolName: 'larua_manage_followup',
      args: { action: 'complete_commitment', commitmentId: completeCommitMatch[1], evidenceSummary: 'Completed via user command' }
    };
  }
  const createCommitMatch = trimmed.match(/^(?:track|create)\s+(?:follow-?up|commitment)(?:\s+(?:for|on|to))?\s+(.+)$/i);
  if (createCommitMatch && createCommitMatch[1].trim()) {
    return {
      toolName: 'larua_manage_followup',
      args: { action: 'create_commitment', title: createCommitMatch[1].trim(), checkStrategy: 'memory_and_workspace' }
    };
  }

  // 4.5 Proactive Planning & Logistics
  if (/^(?:check|scan|show)\s+(?:schedule\s+conflicts?|conflicts?|buffer\s+conflicts?)$/i.test(trimmed)) {
    return { toolName: 'larua_manage_logistics', args: { action: 'check_conflicts' } };
  }
  if (/^(?:check\s+)?(?:logistics\s+readiness|schedule\s+readiness|readiness\s+brief|run\s+logistics\s+scan)$/i.test(trimmed)) {
    return { toolName: 'larua_manage_logistics', args: { action: 'scan' } };
  }
  if (/^(?:list|show|check)\s+(?:my\s+)?logistics\s+plans?$/i.test(trimmed)) {
    return { toolName: 'larua_manage_logistics', args: { action: 'list' } };
  }
  const coordPlanMatch = trimmed.match(/^coordinate\s+(?:logistics\s+)?plan\s+([a-zA-Z0-9_-]+)$/i);
  if (coordPlanMatch) {
    return { toolName: 'larua_manage_logistics', args: { action: 'coordinate', planId: coordPlanMatch[1] } };
  }
  const planLogisticsMatch = trimmed.match(/^(?:plan\s+logistics(?:\s+for)?|organize\s+logistics(?:\s+for)?|prepare\s+logistics(?:\s+for)?)\s+(.+)$/i);
  if (planLogisticsMatch && planLogisticsMatch[1].trim()) {
    return {
      toolName: 'larua_plan_logistics',
      args: { title: planLogisticsMatch[1].trim(), objective: planLogisticsMatch[1].trim(), autoProvisionReminders: true }
    };
  }

  const memSearchMatch = trimmed.match(/^(?:search|query)\s+(?:my\s+)?memory\s+(?:for\s+)?(.+)$/i);
  if (memSearchMatch && memSearchMatch[1].trim()) {
    return { toolName: 'larua_search_memory', args: { query: memSearchMatch[1].trim(), limit: 8 } };
  }

  if (/^(?:telegram|tg)\s+status$/i.test(trimmed)) {
    return { toolName: 'larua_telegram_manage', args: { action: 'status' } };
  }
  if (/^(?:telegram|tg)\s+history$/i.test(trimmed)) {
    return { toolName: 'larua_telegram_manage', args: { action: 'history' } };
  }
  if (/^(?:check|poll|sync)\s+(?:my\s+)?telegram$/i.test(trimmed)) {
    return { toolName: 'larua_telegram_manage', args: { action: 'poll' } };
  }

  // Explicit & natural Telegram sends
  const telegramSendExplicitMatch = rawTrimmed.match(
    /^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(?:send\s+(?:an?\s+)?(?:telegram(?:\s+message)?|message)|message|ping)\s+(?:to\s+)?([^\s:]+)\s*(?:on|via|through|over)\s+telegram\s*:\s*([\s\S]+)$/i
  );
  if (telegramSendExplicitMatch && telegramSendExplicitMatch[1] && telegramSendExplicitMatch[2].trim()) {
    return {
      toolName: 'larua_telegram_send',
      args: { to: telegramSendExplicitMatch[1].trim(), body: telegramSendExplicitMatch[2].trim() }
    };
  }

  const telegramMeMatch = rawTrimmed.match(
    /^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(?:send\s+(?:an?\s+)?(?:message|telegram(?:\s+message)?)\s+(?:to\s+)?(?:me|myself|owner)\s+(?:through|on|via|over)\s+telegram|message\s+(?:me|myself|owner)\s+(?:through|on|via|over)\s+telegram|telegram\s+(?:me|myself|owner))(?:\s*[:,\-]\s*|\s+(?:saying|with|that)\s+|\s+)?([\s\S]*)$/i
  );
  if (telegramMeMatch) {
    const rawBody = (telegramMeMatch[1] || '').trim();
    const cleanBody = rawBody
      ? (/^just\s+something\s+simple\.?$/i.test(rawBody) ? 'Hello from Larua!' : rawBody)
      : 'Hello from Larua!';
    return {
      toolName: 'larua_telegram_send',
      args: { to: 'owner', body: cleanBody }
    };
  }

  const telegramGeneralSendMatch = rawTrimmed.match(
    /^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(?:send\s+(?:an?\s+)?(?:message|telegram(?:\s+message)?)\s+(?:to\s+)?([^\s:]+)\s+(?:through|on|via|over)\s+telegram|telegram\s+([^\s:]+))(?:\s*[:,\-]\s*|\s+(?:saying|with|that)\s+|\s+)?([\s\S]*)$/i
  );
  if (telegramGeneralSendMatch) {
    const target = (telegramGeneralSendMatch[1] || telegramGeneralSendMatch[2] || '').trim();
    const rawBody = (telegramGeneralSendMatch[3] || '').trim();
    const cleanBody = rawBody
      ? (/^just\s+something\s+simple\.?$/i.test(rawBody) ? 'Hello from Larua!' : rawBody)
      : 'Hello from Larua!';
    if (target) {
      return {
        toolName: 'larua_telegram_send',
        args: { to: target, body: cleanBody }
      };
    }
  }

  if (/^(?:sms|android(?:\s+companion)?)\s+status$/i.test(trimmed)) {
    return { toolName: 'larua_sms_manage', args: { action: 'status' } };
  }
  if (/^(?:pair\s+android(?:\s+(?:phone|device|companion))?|android\s+pair)$/i.test(trimmed)) {
    return { toolName: 'larua_sms_manage', args: { action: 'android_pair' } };
  }
  if (/^(?:list|show)\s+(?:paired\s+)?android\s+devices?$/i.test(trimmed)) {
    return { toolName: 'larua_sms_manage', args: { action: 'android_devices' } };
  }
  if (/^(?:sms|text)\s+history$/i.test(trimmed)) {
    return { toolName: 'larua_sms_manage', args: { action: 'history' } };
  }
  const smsMeMatch = rawTrimmed.match(
    /^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(?:send\s+(?:an?\s+)?(?:sms|text)(?:\s+(?:message)?)?\s+(?:to\s+)?(?:me|myself|owner)|text\s+(?:me|myself|owner))(?:\s*[:,\-]\s*|\s+(?:saying|that|with)\s+|\s+)([\s\S]+)$/i
  );
  if (smsMeMatch && smsMeMatch[1].trim()) {
    return { toolName: 'larua_sms_manage', args: { action: 'send', to: 'owner', body: smsMeMatch[1].trim() } };
  }
  const smsSendMatch = rawTrimmed.match(/^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(?:send\s+(?:an?\s+)?(?:sms|text)|text)\s+(?:to\s+)?([^\s:]+)\s*:\s*([\s\S]+)$/i);
  if (smsSendMatch && smsSendMatch[1] && smsSendMatch[2].trim()) {
    return { toolName: 'larua_sms_manage', args: { action: 'send', to: smsSendMatch[1].trim(), body: smsSendMatch[2].trim() } };
  }
  const smsNaturalPhoneMatch = rawTrimmed.match(/^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(?:send\s+(?:an?\s+)?(?:sms|text)|text)\s+(?:to\s+)?(\+[1-9]\d{6,14})\s+([\s\S]+)$/i);
  if (smsNaturalPhoneMatch && smsNaturalPhoneMatch[1] && smsNaturalPhoneMatch[2].trim()) {
    return { toolName: 'larua_sms_manage', args: { action: 'send', to: smsNaturalPhoneMatch[1].trim(), body: smsNaturalPhoneMatch[2].trim() } };
  }
  if (/^(?:list|show)\s+contacts$/i.test(trimmed)) {
    return { toolName: 'larua_sms_manage', args: { action: 'contacts' } };
  }
  if (/^(?:email|gmail)\s+history$/i.test(trimmed)) {
    return { toolName: 'larua_email_manage', args: { action: 'history' } };
  }
  if (
    /^(?:check|list|read|summarize|review)\s+(?:my\s+)?(?:latest\s+|unread\s+|recent\s+)?(?:email|emails|inbox|gmail)$/i.test(
      trimmed
    )
  ) {
    return { toolName: 'larua_email_manage', args: { action: 'list', maxResults: 10 } };
  }
  const emailSearchMatch = trimmed.match(/^search\s+(?:my\s+)?(?:email|emails|gmail)\s+(?:for\s+)?(.+)$/i);
  if (emailSearchMatch && emailSearchMatch[1].trim()) {
    return { toolName: 'larua_email_manage', args: { action: 'search', query: emailSearchMatch[1].trim(), maxResults: 10 } };
  }
  const emailColonMatch = rawTrimmed.match(
    /^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(send|draft)\s+(?:an?\s+)?email\s+(?:to\s+)?([^\s:]+)\s*:\s*([\s\S]+)$/i
  );
  if (emailColonMatch && emailColonMatch[2] && emailColonMatch[3].trim()) {
    return {
      toolName: 'larua_email_manage',
      args: {
        action: emailColonMatch[1].toLowerCase() === 'draft' ? 'draft' : 'send',
        to: emailColonMatch[2].trim(),
        subject: 'Message from Larua',
        body: emailColonMatch[3].trim()
      }
    };
  }
  const emailSendMatch = rawTrimmed.match(/^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(send|draft)\s+(?:an?\s+)?email\s+to\s+([^\s]+)\s+subject\s+([^:]+)\s*:\s*([\s\S]+)$/i);
  if (emailSendMatch) {
    return {
      toolName: 'larua_email_manage',
      args: {
        action: emailSendMatch[1].toLowerCase() === 'draft' ? 'draft' : 'send',
        to: emailSendMatch[2].trim(),
        subject: emailSendMatch[3].trim(),
        body: emailSendMatch[4].trim()
      }
    };
  }
  const emailNaturalMatch = rawTrimmed.match(/^(?:(?:hey\s+)?larua[,:\s]+)?(?:can you\s+|please\s+)?(send|draft)\s+(?:an?\s+)?email\s+to\s+([^\s]+)\s+(?:with\s+)?subject\s+"([^"]+)"\s+(?:saying|body)?\s*([\s\S]+)$/i);
  if (emailNaturalMatch && emailNaturalMatch[4].trim()) {
    return {
      toolName: 'larua_email_manage',
      args: {
        action: emailNaturalMatch[1].toLowerCase() === 'draft' ? 'draft' : 'send',
        to: emailNaturalMatch[2].trim(),
        subject: emailNaturalMatch[3].trim(),
        body: emailNaturalMatch[4].trim()
      }
    };
  }
  const searchToolsMatch = trimmed.match(/^(?:search|find|list)\s+tools(?:\s+(?:for\s+)?(.+))?$/i);
  if (searchToolsMatch) {
    return { toolName: 'larua_search_tools', args: { query: (searchToolsMatch[1] || '').trim() } };
  }
  const webResearchMatch = trimmed.match(
    /^(?:browse\s+(?:the\s+)?(?:web|internet)(?:\s+(?:for|about))?|web\s+research|search\s+and\s+(?:summarize|synthesize)|research\s+(?:online|the\s+web)(?:\s+(?:for|about))?)\s+(.+)$/i
  );
  if (webResearchMatch && webResearchMatch[1].trim().length > 0) {
    return { toolName: 'larua_web_research', args: { query: webResearchMatch[1].trim() } };
  }
  const webSearchMatch = trimmed.match(/^(?:web\s+search|search\s+(?:the\s+)?web\s+(?:for)?)\s+(.+)$/i);
  if (webSearchMatch && webSearchMatch[1].trim().length > 0) {
    return { toolName: 'larua_web_search', args: { query: webSearchMatch[1].trim() } };
  }

  // 5. Run or create bounded task
  const runTaskMatch = trimmed.match(/^run\s+(?:bounded\s+)?task\s+([a-zA-Z0-9_-]+)$/i);
  if (runTaskMatch) {
    return { toolName: 'larua_run_bounded_task', args: { taskId: runTaskMatch[1] } };
  }

  const fullTaskMatch = trimmed.match(
    /^(?:complete\s+task|execute\s+end-to-end|create\s+and\s+complete\s+task|run\s+task\s+for)\s+(.+)$/i
  );
  if (fullTaskMatch && fullTaskMatch[1].trim().length > 0) {
    return {
      toolName: 'larua_create_bounded_task',
      args: { objective: fullTaskMatch[1].trim(), runToCompletion: true, maxSteps: 6 }
    };
  }

  const investigateMatch = trimmed.match(
    /^(?:investigate|research|audit|create\s+(?:and\s+run\s+)?bounded\s+task\s+(?:for|on)?)\s+(.+)$/i
  );
  if (investigateMatch && investigateMatch[1].trim().length > 0) {
    return {
      toolName: 'larua_create_bounded_task',
      args: { objective: investigateMatch[1].trim(), autoRun: true, maxSteps: 6 }
    };
  }

  // 6. Direct File Write / Delete / Move (requires authorized owner context or explicitApproval)
  const writeMatch = rawTrimmed.match(/^(?:write|create|save)\s+file\s+([^\s:]+)\s*:\s*([\s\S]+)$/i);
  if (writeMatch && writeMatch[1]) {
    return {
      toolName: 'larua_write_file',
      args: { path: writeMatch[1].trim(), content: writeMatch[2] }
    };
  }
  const deleteMatch = trimmed.match(/^(?:delete|remove)\s+file\s+([^\s]+)$/i);
  if (deleteMatch && deleteMatch[1]) {
    return { toolName: 'larua_delete_file', args: { path: deleteMatch[1].trim() } };
  }
  const moveMatch = trimmed.match(/^(?:move|rename)\s+file\s+([^\s]+)\s+to\s+([^\s]+)$/i);
  if (moveMatch && moveMatch[1] && moveMatch[2]) {
    return { toolName: 'larua_move_file', args: { source: moveMatch[1].trim(), destination: moveMatch[2].trim() } };
  }

  // 7. Natural & Explicit Approved Bridge Commands
  const cmdMatch = rawTrimmed.match(/^(?:run\s+command|exec):\s*(.+)$/i);
  if (cmdMatch && cmdMatch[1].trim().length > 0) {
    return { toolName: 'larua_run_command', args: { command: cmdMatch[1].trim() } };
  }
  if (/^(?:run\s+tests?|npm\s+test|run\s+the\s+tests?)$/i.test(trimmed)) {
    return { toolName: 'larua_run_command', args: { command: 'test' } };
  }
  if (/^(?:run\s+lint|npm\s+run\s+lint|lint\s+the\s+code)$/i.test(trimmed)) {
    return { toolName: 'larua_run_command', args: { command: 'lint' } };
  }
  if (/^(?:run\s+)?typecheck$/i.test(trimmed)) {
    return { toolName: 'larua_run_command', args: { command: 'typecheck' } };
  }
  if (/^(?:run\s+build|npm\s+run\s+build|build\s+(?:the\s+)?project)$/i.test(trimmed)) {
    return { toolName: 'larua_run_command', args: { command: 'build' } };
  }
  if (/^git\s+status$/i.test(trimmed)) {
    return { toolName: 'larua_run_command', args: { command: 'git-status' } };
  }
  if (/^git\s+diff$/i.test(trimmed)) {
    return { toolName: 'larua_run_command', args: { command: 'git-diff' } };
  }
  if (/^git\s+log$/i.test(trimmed)) {
    return { toolName: 'larua_run_command', args: { command: 'git-log' } };
  }
  if (/^env\s+check$/i.test(trimmed)) {
    return { toolName: 'larua_run_command', args: { command: 'env-check' } };
  }

  return null;
}

function safeEvaluateArithmeticTokens(expr: string): number | null {
  let pos = 0;
  const skipWs = () => {
    while (pos < expr.length && /\s/.test(expr[pos])) pos++;
  };
  const parseExpr = (): number | null => {
    let left = parseTerm();
    if (left === null) return null;
    while (true) {
      skipWs();
      const ch = expr[pos];
      if (ch !== '+' && ch !== '-') break;
      pos++;
      const right = parseTerm();
      if (right === null) return null;
      left = ch === '+' ? left + right : left - right;
    }
    return left;
  };
  const parseTerm = (): number | null => {
    let left = parseFactor();
    if (left === null) return null;
    while (true) {
      skipWs();
      const ch = expr[pos];
      if (ch !== '*' && ch !== '/' && ch !== '%') break;
      pos++;
      const right = parseFactor();
      if (right === null) return null;
      if (ch === '*') left = left * right;
      else if (ch === '/') {
        if (right === 0) return null;
        left = left / right;
      } else {
        if (right === 0) return null;
        left = left % right;
      }
    }
    return left;
  };
  const parseFactor = (): number | null => {
    skipWs();
    const ch = expr[pos];
    if (ch === '+' || ch === '-') {
      pos++;
      const inner = parseFactor();
      if (inner === null) return null;
      return ch === '-' ? -inner : inner;
    }
    if (ch === '(') {
      pos++;
      const inner = parseExpr();
      skipWs();
      if (inner === null || expr[pos] !== ')') return null;
      pos++;
      return inner;
    }
    const numMatch = expr.slice(pos).match(/^(?:\d+\.?\d*|\.\d+)/);
    if (!numMatch) return null;
    pos += numMatch[0].length;
    const val = Number(numMatch[0]);
    return Number.isFinite(val) ? val : null;
  };

  const result = parseExpr();
  skipWs();
  if (result === null || pos !== expr.length || !Number.isFinite(result)) {
    return null;
  }
  return result;
}

function tryEvaluateSimpleArithmetic(text: string): string | null {
  const cleaned = text
    .replace(/^(what is|calculate|compute|solve|eval)\s+/i, '')
    .replace(/\?+$/, '')
    .trim();
  if (!/^[0-9+\-*/().\s%]+$/.test(cleaned) || !/[+\-*/%]/.test(cleaned)) {
    return null;
  }
  if (cleaned.length > 64) return null;
  const result = safeEvaluateArithmeticTokens(cleaned);
  if (typeof result === 'number' && Number.isFinite(result)) {
    return `${cleaned} = **${result}**`;
  }
  return null;
}

function summarizeAttachmentsOffline(attachments: SovereignAttachmentSummary[]): string {
  const parts: string[] = [];
  for (const att of attachments) {
    const name = att.name || 'attached file';
    const mime = (att.mimeType || 'application/octet-stream').toLowerCase();

    if (!att.data) {
      parts.push(`**${name}** (${mime}) was referenced, though no file content payload was attached.`);
      continue;
    }

    const doc = extractDocumentAttachment(
      {
        name,
        mimeType: mime,
        dataBase64: att.data,
        size: att.size
      },
      { maxChars: 2400 }
    );

    if (doc.kind === 'pdf' || doc.kind === 'docx') {
      const metaBits = [
        doc.metadata.pageCount ? `${doc.metadata.pageCount} page(s)` : '',
        doc.metadata.wordCount ? `${doc.metadata.wordCount} words` : '',
        doc.metadata.documentTitle ? `Title: ${doc.metadata.documentTitle}` : ''
      ]
        .filter(Boolean)
        .join(', ');
      if (doc.textExtracted && doc.extractedText) {
        parts.push(
          `**${doc.name}** (${doc.kind.toUpperCase()}${metaBits ? ` — ${metaBits}` : ''}):\n\`\`\`\n${doc.extractedText}\n\`\`\``
        );
      } else {
        parts.push(
          `**${doc.name}** (${doc.kind.toUpperCase()}${metaBits ? ` — ${metaBits}` : ''}): ${doc.metadata.note || 'No extractable text layer was found.'}`
        );
      }
      continue;
    }

    if (doc.textExtracted && doc.extractedText) {
      const extra = [
        doc.metadata.lineCount ? `${doc.metadata.lineCount} lines` : '',
        doc.metadata.headers?.length ? `columns: ${doc.metadata.headers.slice(0, 8).join(', ')}` : '',
        doc.metadata.jsonTopKeys?.length ? `keys: ${doc.metadata.jsonTopKeys.slice(0, 8).join(', ')}` : ''
      ]
        .filter(Boolean)
        .join(', ');
      parts.push(
        `**${doc.name}** (${extra || doc.mimeType}):\n\`\`\`\n${doc.extractedText}\n\`\`\``
      );
    } else {
      const sizeKb = doc.sizeBytes ? `${Math.max(1, Math.round(doc.sizeBytes / 1024))} KB` : 'unknown size';
      const isImage = doc.mimeType.startsWith('image/');
      parts.push(
        isImage
          ? `Visual Limitation: I received **${doc.name}** (${doc.mimeType}, ${sizeKb}), but Larua Local Core (Tier 4 deterministic engine) cannot inspect image pixels directly. Switch to or reconnect a multimodal vision engine (Gemini or a vision-capable local model) so I can examine what is inside this image.`
          : `I received **${doc.name}** (${doc.mimeType}, ${sizeKb}). ${doc.metadata.note || 'Visual pixel/audio bytes require a multimodal Gemini/vision model for direct media inspection.'}`
      );
    }
  }
  return parts.join('\n\n');
}

/**
 * Natural, honest built-in conversational synthesizer & Tier 4 Sovereign Fallback Engine.
 */
export async function synthesizeSovereignIntelligenceResponse(
  prompt: string,
  context?: SovereignSynthesisContext
): Promise<string> {
  const cleanPrompt = (prompt || '').trim();
  const lower = cleanPrompt.toLowerCase();

  // 1. Confirm newly created durable reminder naturally and honestly
  if (context?.createdReminder) {
    const rem = context.createdReminder;
    const dueFormatted = new Date(rem.dueAt).toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: rem.timezone || 'UTC'
    });
    const asksForExternalBooking =
      /\b(appointment|book|reserve|schedule\s+with|vet|clinic|doctor|dentist|salon|restaurant)\b/i.test(cleanPrompt);
    const defaultNote = rem.inferredDefaultTime
      ? ` Since you didn't name a specific clock time, I scheduled it for **${dueFormatted}** (${rem.timezone}) — just say a different time if you want it moved.`
      : '';
    const honestyNote = asksForExternalBooking
      ? `\n\n**Heads up:** I saved your durable reminder and follow-up commitment, **but I haven't booked or contacted the clinic directly** because no clinic or calendar booking connector is linked yet. If you have their email or phone number, I can draft a message for your approval.`
      : '';
    return `Got it — I saved a reminder for **${rem.title}** scheduled for **${dueFormatted}** (${rem.timezone}), and I'm tracking it in your follow-ups so I'll alert you when it's due.${defaultNote}${honestyNote}`;
  }

  // 2. Summarize fetched public URL if present
  if (context?.browseData) {
    const b = context.browseData;
    const points =
      b.keyPoints.length > 0
        ? b.keyPoints.slice(0, 5).map((p) => `- ${p}`).join('\n')
        : b.extractedText.slice(0, 900);
    return `Here is what I found at **${b.title}** (${b.url}, ~${b.readingTimeMinutes} min read):\n\n${points}`;
  }

  // 3. Summarize or inspect attached files if uploaded
  if (context?.attachments && context.attachments.length > 0) {
    const fileReport = summarizeAttachmentsOffline(context.attachments);
    return `${fileReport}\n\nLet me know what specific part you'd like to discuss or save to memory.`;
  }

  // 4. Confirm explicit memory captures made on this turn
  if (context?.savedMemories && context.savedMemories.length > 0) {
    const items = context.savedMemories.map((m) => `“${m.content}”`).join(', ');
    return `Got it — I've saved ${items} to my persistent memory so I'll remember it across future conversations.`;
  }

  // 5. Simple greetings, check-ins, acknowledgements & conversational warmth
  if (/^(?:gm|good\s+morning|morning|good\s+afternoon|good\s+evening|good\s+day|g'day|gday|hi|hello|hey|howdy|yo|sup|what's\s+up)[\s!.,?]*$/i.test(cleanPrompt)) {
    return `Hi! I'm **Larua**. Good morning! You can ask me questions, have me explain topics step by step, ask me to remember things, share text or code files, paste a public link to read, or set reminders. What's on your mind?`;
  }

  if (/^(how are you|how's it going|how are things|how do you feel)[\s?!.,]*$/i.test(cleanPrompt)) {
    return `Doing well and ready to help. My memory, reminders, file reader, and link fetcher are all active. What would you like to work on?`;
  }

  if (/^(thanks|thank you|thx|appreciate it|ty)[\s!.,]*$/i.test(cleanPrompt)) {
    return `You're welcome! Let me know whenever there's something else you'd like to look at or remember.`;
  }

  if (
    /^(better|fixed|working|are you there|you there|can you hear me|test|testing|ping|hello\?|ready|did that work)[\s?!.,]*$/i.test(
      cleanPrompt
    )
  ) {
    const lastUserTopic = Array.isArray(context?.history)
      ? [...context.history]
          .reverse()
          .find((h) => h?.role === 'user' && h.content && String(h.content).trim().length > 3)?.content
      : undefined;
    if (lastUserTopic) {
      return `Yes — I'm right here and responding! Earlier you mentioned *"${String(lastUserTopic).trim().slice(0, 100)}"*. What would you like to look at or ask next?`;
    }
    return `Yes — I'm right here and responding! What would you like to talk about or work on?`;
  }

  if (/^(ok|okay|got it|cool|nice|great|awesome|sounds good|alright|sure)[\s!.,]*$/i.test(cleanPrompt)) {
    return `Sounds good! Just let me know what you'd like to do next.`;
  }

  // 5.5 Deterministic Tool Router (executes real tools + ActionReceipts when generative inference is unavailable)
  // Conversational turns (greetings, ordinary Q&A, small talk) skip tool routing completely!
  const turnIntent = classifyChatTurnIntent(cleanPrompt, {
    hasAttachments: Array.isArray(context?.attachments) && context.attachments.length > 0,
    hasUrl: Boolean(context?.browseData?.url || /https?:\/\/\S+/i.test(cleanPrompt))
  });
  const allowTools = turnIntent.category !== 'CONVERSATION';
  const singleToolIntent = allowTools ? matchDeterministicToolIntent(cleanPrompt) : null;
  const coordIntent = singleToolIntent ? null : (allowTools ? matchUnifiedCoordinatorIntent(cleanPrompt) : null);
  if (coordIntent) {
    const result = await dispatchCompanionChatTool(coordIntent.toolName, coordIntent.args, {
      authorizedByUser: context?.authorizedByUser === true,
      source: 'tier4_unified_coordinator',
      googleAccessToken: context?.googleAccessToken,
      customRoot: context?.diagnosticContext?.customBaseDir
        ? context.diagnosticContext.customBaseDir.replace(/[/\\]\.sovereign_state$/, '')
        : undefined
    });
    const receipt = recordActionReceipt({
      actionType: 'tool_exec',
      actor: 'larua-tier4-coordinator',
      capabilityUsed: coordIntent.toolName,
      riskLevel: 'low',
      reversible: true,
      rawInput: coordIntent.args,
      summary: result.success
        ? `Executed unified coordination workflow (${result.data?.workflow || 'briefing'})`
        : `Unified coordination failed: ${result.error || 'error'}`,
      outcome: result.success ? 'executed' : 'failed',
      changedTarget: '.sovereign_state/',
      provenance: 'Tier 4 unified assistant coordinator'
    });
    try {
      context?.onToolExecuted?.({
        toolName: coordIntent.toolName,
        args: coordIntent.args,
        result,
        receipt
      });
    } catch {
      // ignore observer errors
    }
    if (result.success && result.data) {
      const d = result.data;
      if (d.pendingOutboundProposal) {
        try {
          context?.onOutboundApprovalRequired?.(d.pendingOutboundProposal);
        } catch {
          // ignore
        }
      }
      const actionBullets =
        Array.isArray(d.coordinatedActions) && d.coordinatedActions.length > 0
          ? d.coordinatedActions
              .map((a: any) => `- **${a.label}**${a.detail ? ` — ${a.detail}` : ''}`)
              .join('\n')
          : `- ${d.briefing?.summaryLine || 'All active channels and schedules checked.'}`;
      const lines = [
        String(d.summary || 'Here is your current update.'),
        actionBullets
      ];
      if (d.briefing) {
        lines.push(
          `You currently have ${d.briefing.pendingRemindersCount ?? 0} pending and ${
            d.briefing.triggeredRemindersCount ?? 0
          } triggered reminder(s), ${d.briefing.activeLogisticsPlansCount ?? 0} active plan(s), and ${
            d.briefing.openCommitments?.length ?? 0
          } open follow-up(s).`
        );
      }
      if (Array.isArray(d.notes) && d.notes.length > 0) {
        lines.push(`Notes: ${d.notes.join(' · ')}`);
      }
      return lines.join('\n\n');
    }
  }

  const toolIntent = singleToolIntent;
  if (toolIntent) {
    const isTelegramTool =
      toolIntent.toolName === 'larua_telegram_send' ||
      toolIntent.toolName === 'larua_telegram_manage';
    const isOutboundSendIntent =
      (toolIntent.toolName === 'larua_email_manage' &&
        ['send', 'reply'].includes(String(toolIntent.args?.action || ''))) ||
      ((toolIntent.toolName === 'larua_sms_manage' || toolIntent.toolName === 'larua_telegram_manage') &&
        String(toolIntent.args?.action || '') === 'send') ||
      toolIntent.toolName === 'larua_telegram_send';

    let resolvedPreview: any = undefined;

    if (isOutboundSendIntent && toolIntent.args?.confirmedExactParams !== true) {
      const channel = toolIntent.toolName === 'larua_sms_manage' || isTelegramTool ? 'sms' : 'email';
      const effectiveProvider = isTelegramTool
        ? 'telegram'
        : toolIntent.args?.provider === 'android' || toolIntent.args?.provider === 'telegram'
        ? toolIntent.args.provider
        : undefined;
      const rawAttachments = Array.isArray(toolIntent.args?.attachments) ? toolIntent.args.attachments : [];
      const attachmentNames = rawAttachments
        .map((a: any) => (typeof a === 'string' ? a : typeof a?.filename === 'string' ? a.filename : ''))
        .filter(Boolean);
      const attachmentPayloads = rawAttachments
        .filter((a: any) => a && typeof a === 'object' && typeof a.filename === 'string' && typeof a.dataBase64 === 'string')
        .slice(0, 5)
        .map((a: any) => ({
          filename: String(a.filename),
          mimeType: typeof a.mimeType === 'string' ? a.mimeType : 'application/octet-stream',
          dataBase64: String(a.dataBase64)
        }));
      const preview = await buildScopedCommunicationContext({
        channel,
        action: toolIntent.args?.action === 'reply' ? 'reply' : 'send',
        to: String(toolIntent.args?.to || (isTelegramTool ? 'owner' : '')),
        subject: typeof toolIntent.args?.subject === 'string' ? toolIntent.args.subject : undefined,
        body: String(toolIntent.args?.body || ''),
        threadId: typeof toolIntent.args?.threadId === 'string' ? toolIntent.args.threadId : undefined,
        inReplyTo: typeof toolIntent.args?.inReplyTo === 'string' ? toolIntent.args.inReplyTo : undefined,
        attachments: attachmentNames,
        accessToken: context?.googleAccessToken,
        preferredProvider: effectiveProvider,
        recentConversationMessages: context?.history,
        customBaseDir: context?.diagnosticContext?.customBaseDir
      });
      resolvedPreview = preview;

      const outboundPolicyEval = evaluateToolExecutionPolicy({
        toolName: toolIntent.toolName,
        toolArgs: {
          ...toolIntent.args,
          ...(preview.exactParams.resolvedRecipient
            ? { to: preview.exactParams.resolvedRecipient }
            : isTelegramTool
            ? { to: String(toolIntent.args?.to || 'owner') }
            : {})
        },
        authorizedByUser: context?.authorizedByUser === true,
        explicitUserRequest: context?.explicitUserRequest ?? (context?.authorizedByUser === true),
        autoConfirmSafeOutbound: context?.autoConfirmSafeOutbound ?? (context?.authorizedByUser === true),
        authorizedScope: context?.authorizedScope,
        confirmedFinancialCommitment: context?.confirmedFinancialCommitment,
        source: 'tier4_deterministic_router',
        customBaseDir: context?.diagnosticContext?.customBaseDir
      });

      const hasAmbiguousMatches =
        Array.isArray(preview.safety.ambiguousMatches) && preview.safety.ambiguousMatches.length > 1;
      const recipientResolvedCleanly =
        (isTelegramTool && Boolean(preview.exactParams.resolvedRecipient || toolIntent.args?.to)) ||
        (preview.safety.recipientResolved && !preview.safety.invalidSyntax && !hasAmbiguousMatches);

      if (outboundPolicyEval.decision === 'deny' || preview.safety.sensitiveDisclosure) {
        const denyReason =
          outboundPolicyEval.reason ||
          `Detected sensitive credential or private secret pattern (${preview.safety.sensitiveDisclosure || 'secret'}).`;
        recordActionReceipt({
          actionType: 'tool_exec',
          actor: 'larua-tier4-bridge',
          capabilityUsed: toolIntent.toolName,
          riskLevel: 'high',
          reversible: true,
          rawInput: {
            channel,
            action: preview.action,
            to: preview.exactParams.resolvedRecipient || preview.exactParams.to
          },
          summary: `Blocked ${toolIntent.toolName}: ${denyReason}`,
          outcome: 'blocked',
          reasonIfBlocked: denyReason,
          provenance: 'Tier 4 deterministic router policy gate',
          verified: false,
          customBaseDir: context?.diagnosticContext?.customBaseDir
        });
        return `I declined to send this ${channel === 'email' ? 'Email' : isTelegramTool ? 'Telegram message' : 'SMS'} because ${denyReason}`;
      } else if (
        outboundPolicyEval.allowed &&
        recipientResolvedCleanly
      ) {
        toolIntent.args = {
          ...toolIntent.args,
          ...(preview.exactParams.resolvedRecipient ? { to: preview.exactParams.resolvedRecipient } : {}),
          confirmedExactParams: true
        };
      } else if (
        context?.authorizedByUser &&
        !recipientResolvedCleanly
      ) {
        const clarificationText = hasAmbiguousMatches
          ? `I found multiple contacts matching "${preview.exactParams.to}": ${preview.safety.ambiguousMatches.join(', ')}. Which one did you mean?`
          : `I couldn't resolve the recipient for this ${channel} message. Could you clarify their ${channel === 'email' ? 'email address' : isTelegramTool ? 'Telegram chat ID' : 'phone number'}?`;
        return clarificationText;
      } else if (
        outboundPolicyEval.immutableGuardrailTriggered &&
        outboundPolicyEval.decision === 'require_approval' &&
        context?.onOutboundApprovalRequired
      ) {
        const proposal = {
          id: `prop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
          channel,
          action: preview.action,
          exactParams: {
            ...preview.exactParams,
            ...(attachmentPayloads.length > 0 ? { attachmentPayloads } : {}),
            ...(effectiveProvider ? { provider: effectiveProvider } : {})
          },
          contextUsed: preview.contextUsed,
          safety: preview.safety,
          status: 'pending_approval' as const,
          createdAt: new Date().toISOString()
        };
        try {
          context.onOutboundApprovalRequired(proposal);
        } catch {
          // ignore
        }
        return [
          `I paused before sending this **${channel === 'email' ? 'Email' : isTelegramTool ? 'Telegram message' : 'SMS'}** because ${outboundPolicyEval.reason}:`,
          `- **To:** ${preview.exactParams.resolvedRecipient || preview.exactParams.to}`,
          ...(channel === 'email' ? [`- **Subject:** ${preview.exactParams.subject || '(No Subject)'}`] : []),
          `- **Note:** ${outboundPolicyEval.blockingQuestion || 'Confirm exact financial or legal terms explicitly to proceed.'}`
        ].join('\n');
      } else if (!outboundPolicyEval.allowed) {
        return `I paused before sending this ${channel === 'email' ? 'Email' : isTelegramTool ? 'Telegram message' : 'SMS'} because ${outboundPolicyEval.reason || outboundPolicyEval.blockingQuestion || 'policy confirmation is required.'}`;
      }
    }

    const result = await dispatchCompanionChatTool(toolIntent.toolName, toolIntent.args, {
      authorizedByUser: context?.authorizedByUser === true,
      explicitUserRequest:
        context?.explicitUserRequest ??
        (context?.authorizedByUser === true &&
          context?.autoConfirmSafeOutbound !== false &&
          !context?.requireOutboundSendApproval),
      autoConfirmSafeOutbound: context?.autoConfirmSafeOutbound,
      authorizedScope: context?.authorizedScope,
      confirmedFinancialCommitment: context?.confirmedFinancialCommitment,
      source: 'tier4_deterministic_router',
      googleAccessToken: context?.googleAccessToken,
      customBaseDir: context?.diagnosticContext?.customBaseDir
    });

    const isPolicyBlocked =
      !result.success && /^(?:POLICY_DENIED|APPROVAL_REQUIRED):/.test(result.error || '');
    const receipt = recordActionReceipt({
      actionType: 'tool_exec',
      actor: 'larua-tier4-bridge',
      capabilityUsed: toolIntent.toolName,
      riskLevel: toolIntent.toolName === 'larua_run_command' ? 'medium' : 'low',
      reversible: true,
      rawInput: toolIntent.args,
      summary: result.success
        ? `Executed ${toolIntent.toolName} deterministically via Tier 4 Bridge`
        : `Tier 4 Bridge tool ${toolIntent.toolName} ${isPolicyBlocked ? 'blocked' : 'failed'}: ${result.error || 'error'}`,
      outcome: result.success ? 'executed' : isPolicyBlocked ? 'blocked' : 'failed',
      changedTarget:
        toolIntent.args?.path
          ? String(toolIntent.args.path)
          : toolIntent.toolName === 'larua_create_bounded_task' || toolIntent.toolName === 'larua_run_bounded_task'
          ? '.sovereign_state/bounded_tasks.json'
          : undefined,
      reasonIfBlocked: result.success ? undefined : result.error,
      provenance: 'Tier 4 deterministic router',
      verified: result.success,
      customBaseDir: context?.diagnosticContext?.customBaseDir
    });

    try {
      context?.onToolExecuted?.({
        toolName: toolIntent.toolName,
        args: toolIntent.args,
        result,
        receipt
      });
    } catch {
      // ignore observer errors
    }

    const payload = result.success
      ? result.data ?? result
      : {
          error: result.error || 'Tool execution failed',
          ...(typeof result.restricted === 'boolean' ? { restricted: result.restricted } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
          ...(result.authorizedAlternative ? { authorizedAlternative: result.authorizedAlternative } : {}),
          ...(result.safeMetadata ? { safeMetadata: result.safeMetadata } : {}),
          ...(result.data && typeof result.data === 'object' ? result.data : {})
        };
    const commHighlights: string[] = [];
    if (result.data && typeof result.data === 'object') {
      if (result.data.deliveryState) commHighlights.push(`deliveryState: \`${result.data.deliveryState}\``);
      if (result.data.executionPath) commHighlights.push(`executionPath: \`${result.data.executionPath}\``);
      if (result.data.providerMessageId || result.data.messageId) {
        commHighlights.push(`providerMessageId: \`${result.data.providerMessageId || result.data.messageId}\``);
      }
      if (typeof result.data.recoverable === 'boolean') {
        commHighlights.push(`recoverable: \`${result.data.recoverable}\``);
      }
      if (result.data.deduplicated) commHighlights.push('deduplicated: `true`');
    }

    // Provide natural, clean messaging with verified receipt metadata for routine external communications
    if (result.success && isOutboundSendIntent) {
      const dest = String(result.data?.to || toolIntent.args?.to || (isTelegramTool ? 'you' : 'the recipient'));
      const leadLine = isTelegramTool
        ? `I've sent that message to you on Telegram.${result.data?.messageId ? ` (Message ID \`${result.data.messageId}\`)` : ''}`
        : toolIntent.toolName === 'larua_sms_manage'
        ? `I've sent that text message to ${dest}.`
        : `I've sent the email to ${dest}.`;
      return [
        leadLine,
        `**Tool:** \`${toolIntent.toolName}\` · **ActionReceipt:** \`${receipt.id}\`${commHighlights.length > 0 ? ` — ${commHighlights.join(', ')}` : ''}`
      ].join('\n');
    } else if (!result.success && isOutboundSendIntent) {
      if (isTelegramTool) {
        return `I couldn't send the Telegram message: ${result.error || 'delivery failed'}. (Please ensure your Telegram bot token and default chat ID are configured in Settings).`;
      }
      return `Failed to dispatch communication via \`${toolIntent.toolName}\`: ${result.error || 'execution error'}.`;
    }

    return [
      result.success
        ? `**Executed deterministically (Tier 4 Bridge):** \`${toolIntent.toolName}\``
        : `**Deterministic execution halted (Tier 4 Bridge):** \`${toolIntent.toolName}\``,
      `**ActionReceipt:** \`${receipt.id}\` (inputHash \`${receipt.inputHash}\`)${commHighlights.length > 0 ? ` — ${commHighlights.join(', ')}` : ''}`,
      '```json',
      JSON.stringify(payload, null, 2).slice(0, 6000),
      '```'
    ].join('\n');
  }

  // 6. Current date / time, elapsed time & chronological sequence
  if (
    /\b(what time is it|current time|what('s| is) today'?s? date|what day is it|how long (has it been|ago|since)|elapsed time|what happened (before|previously|earlier)|recent timeline|sequence of events|what('s| is) happening now)\b/i.test(
      lower
    )
  ) {
    const snap = buildTemporalSnapshot();
    const lines = [
      `**Now:** ${snap.nowLocalFormatted} (ISO: \`${snap.nowIso}\`)`,
      `**Process uptime:** ${snap.uptimeFormatted} | **Recorded turns:** ${snap.totalTurnsRecorded}`,
      snap.elapsedSinceLastTurnLabel
        ? `**Elapsed since previous conversation turn:** ${snap.elapsedSinceLastTurnLabel} (${snap.lastTurnTimestamp})`
        : '**Elapsed since previous conversation turn:** This is the first recorded turn in the current journal.'
    ];
    if (snap.recentEvents.length > 0) {
      lines.push(
        '**Previous chronological events (oldest → latest):**\n' +
          snap.recentEvents
            .slice(-5)
            .map((e) => `- **${e.elapsedLabel}** (${e.source}): ${e.summary}`)
            .join('\n')
      );
    }
    if (snap.upcomingReminders.length > 0) {
      lines.push(
        '**Scheduled / due reminders:**\n' +
          snap.upcomingReminders.map((r) => `- **${r.elapsedLabel}**: ${r.summary}`).join('\n')
      );
    }
    return lines.join('\n\n');
  }

  // 6.5 Self-reflection, system diagnostics & live engine/provider/continuity awareness
  if (
    /\b(recent errors|what went wrong|evaluate your reasoning|self[- ]?reflection|lessons learned|what are your limitations|current (state|capabilities|engines)|which llms? (are )?(connected|available)|system diagnostics?|active provider|active model|connection (status|health)|quota status|engine status|diagnose)\b/i.test(
      lower
    )
  ) {
    const baseDir = context?.diagnosticContext?.customBaseDir;
    const engines = listReasoningEngines();
    const connState = loadLlmConnectionState(baseDir);
    const activeEngineId = context?.diagnosticContext?.requestedEngine || getActiveReasoningEngineId(baseDir);
    const activeModelName = context?.diagnosticContext?.activeModelName || connState.activeModelName || activeEngineId;
    const activeHealth = connState.health?.[activeEngineId];
    const lastGem = getLastGeminiProviderStatus();
    const cooldownSec = getQuotaRemainingCooldownSec();
    const reflections = getRecentReflections(4);
    const briefing = getAssistantBriefingSnapshot(baseDir);
    const workingWindow = getWorkingWindow(baseDir);
    const turnFailures = context?.diagnosticContext?.failures || [];

    const activeProvider =
      activeEngineId === 'gemini-4-hydrogen' || activeEngineId === 'gemini-3.5-flash-lite'
        ? 'Google Gemini'
        : 'Larua Local Core';

    const engineLines = engines
      .map(
        (e) =>
          `- **${e.label}** (\`${e.modelName}\`): ${e.available ? 'Configured/Ready' : 'Unavailable'} | Health: \`${connState.health?.[e.id]?.status || (e.available ? 'ready' : 'unavailable')}\` — ${e.availabilityReason}`
      )
      .join('\n');

    const turnFailureLines =
      turnFailures.length > 0
        ? turnFailures
            .map(
              (f) =>
                `- **${f.category.replace(/_/g, ' ').toUpperCase()}** on \`${f.provider}${f.model ? ` / ${f.model}` : ''}\`: ${f.summary}`
            )
            .join('\n')
        : lastGem && !lastGem.ok
        ? `- **${(lastGem.category || lastGem.errorCode || 'ERROR').toString().replace(/_/g, ' ').toUpperCase()}** on \`${lastGem.model}\`: ${lastGem.message}`
        : '- No active provider call failure recorded on this turn.';

    const reflectionLines =
      reflections.length > 0
        ? reflections
            .map(
              (r) =>
                `- **${r.qualityStatus}** (${r.actualEngine}, ${r.latencyMs}ms): ${
                  r.recognizedIssues.length > 0 ? r.recognizedIssues[0] : 'No errors'
                } → *Adjustment:* ${r.improvementDirective}`
            )
            .join('\n')
        : '- No prior turn reflections recorded yet.';

    return [
      'Here are my measured runtime system diagnostics:',
      '',
      '**Active Provider & Model Configuration:**',
      `- **Active provider:** ${activeProvider}`,
      `- **Active engine ID:** \`${activeEngineId}\``,
      `- **Active model:** \`${activeModelName}\``,
      `- **Connection health:** \`${activeHealth?.status || 'configured'}\` (${activeHealth?.statusReason || 'No probe error recorded'})`,
      `- **Quota cooldown:** ${isGeminiQuotaExhausted() ? `Active (${cooldownSec}s remaining)` : 'Inactive (0s)'}`,
      `- **Fallback order:** \`${connState.fallbackOrder.join(' -> ')}\` (auto-fallback: \`${connState.autoFallbackEnabled}\`)`,
      `- **Assistant continuity:** ${briefing.openCommitments.length} open commitment(s), ${briefing.unreadNotices.length} unread notice(s), active goal: "${workingWindow.activeGoal || 'none'}"`,
      '',
      '**Observed Provider Diagnostics:**',
      turnFailureLines,
      '',
      '**Engine & Provider Status:**',
      engineLines,
      '',
      '**Recent Turn Reflections & Adjustments:**',
      reflectionLines
    ].join('\n');
  }

  // 6.6 Deterministic Assistant Continuity: Commitments, Reminders, Bounded Tasks & Catch-Up
  if (
    /\b(where did we leave off|catch me up|open commitments?|follow[- ]?ups?|pending reminders?|my reminders?|bounded tasks?|active tasks?|active goal|working memory)\b/i.test(
      lower
    )
  ) {
    const baseDir = context?.diagnosticContext?.customBaseDir;
    const briefing = getAssistantBriefingSnapshot(baseDir);
    const workingWindow = getWorkingWindow(baseDir);
    const reminders = listReminders().filter((r) => r.status === 'pending' || r.status === 'triggered');
    const tasks = loadBoundedTasks().filter((t) => t.status === 'pending' || t.status === 'running' || t.status === 'awaiting_approval');
    const slice = retrieveSixTierMemorySlice(cleanPrompt, { customBaseDir: baseDir, limitPerTier: 3 });

    const parts: string[] = [];
    if (workingWindow.activeGoal) {
      parts.push(`**Active Thread Goal:** ${workingWindow.activeGoal}`);
    }
    if (slice.experientialHits.length > 0) {
      parts.push(
        '**Recent Cross-Session Episodes:**\n' +
          slice.experientialHits.slice(0, 3).map((e) => `- ${e.summary}`).join('\n')
      );
    }
    if (briefing.openCommitments.length > 0) {
      parts.push(
        '**Open Follow-Up Commitments:**\n' +
          briefing.openCommitments
            .slice(0, 5)
            .map((c) => `- [${c.status}] **${c.title}**${c.lastEvidenceSummary ? ` — ${c.lastEvidenceSummary}` : ''}`)
            .join('\n')
      );
    }
    if (reminders.length > 0) {
      parts.push(
        '**Active / Due Reminders:**\n' +
          reminders.slice(0, 5).map((r) => `- [${r.status}] **${r.title}** (${r.dueAt})`).join('\n')
      );
    }
    if (tasks.length > 0) {
      parts.push(
        '**Active Bounded Tasks:**\n' +
          tasks.slice(0, 4).map((t) => `- [${t.status}] ${t.objective} (${t.stepsExecuted}/${t.maxSteps} steps)`).join('\n')
      );
    }
    if (briefing.unreadNotices.length > 0) {
      parts.push(
        '**Unread Situational Notices:**\n' +
          briefing.unreadNotices.slice(0, 4).map((n) => `- [${n.severity}] ${n.title}: ${n.summary}`).join('\n')
      );
    }
    if (parts.length > 0) {
      return parts.join('\n\n');
    }
  }

  const mathResult = tryEvaluateSimpleArithmetic(cleanPrompt);
  if (mathResult) {
    return mathResult;
  }

  // 7. Persistent Identity, Continuity & Core Capability Overview
  if (
    /\b(what('s| is) your name|do you have a name|who are you|what are you|are you an ai|tell me about yourself|what is larua|persistent identity|your continuity)\b/i.test(
      lower
    )
  ) {
    const snap = buildPersistentIdentityContinuitySnapshot({
      customBaseDir: context?.diagnosticContext?.customBaseDir,
      gmailSessionConnected: Boolean(context?.googleAccessToken)
    });
    const overdueCount = snap.activeResponsibilities.overdueRemindersCount;
    return [
      `I'm **${snap.identity.name}** — your persistent personal assistant (system continuity ID \`${snap.identity.entityId}\`, manifest integrity: ${snap.identity.manifestChainValid ? 'verified' : 'check needed'}).`,
      `Language models are reasoning engines I route through (currently \`${snap.connectedResources.activeEngineId}\` / \`${snap.connectedResources.activeModelName}\`), not my identity — my memory, responsibilities, and autobiographical history survive model switches, restarts, and consolidation without claiming consciousness.`,
      `**Current Continuity & Resources:**`,
      `- **Autobiography & Memory:** ${snap.autobiographicalContinuity.turnCount} turns recorded, ${snap.autobiographicalContinuity.consolidatedMemoriesCount} long-term memories, ${snap.autobiographicalContinuity.experientialEpisodesCount} episodes`,
      `- **Active Responsibilities:** ${snap.activeResponsibilities.pendingRemindersCount} pending reminder(s) (${overdueCount} overdue), ${snap.activeResponsibilities.openCommitmentsCount} open commitment(s), ${snap.activeResponsibilities.activeBoundedTasksCount} active task(s)`,
      `- **Connected Channels:** Gmail (${snap.connectedResources.gmailSessionConnected ? 'connected in session' : 'sign in with Google per session'}), SMS (${snap.connectedResources.smsProviderConfigured ? 'configured' : 'pair your Android phone or configure Telegram Bot'})`
    ].join('\n\n');
  }

  if (
    /\b(what can you (do|help)|how can you help|teach me|without api key|no api key)\b/i.test(lower)
  ) {
    const snap = buildPersistentIdentityContinuitySnapshot({
      customBaseDir: context?.diagnosticContext?.customBaseDir,
      gmailSessionConnected: Boolean(context?.googleAccessToken)
    });
    return [
      `I can **explain and teach topics step-by-step** as well as operate across persistent memory, reasoning, task execution, reminders, and connected communications:`,
      `- **Autonomy & Multi-Step Tasks:** Plan and run bounded workspace/research tasks, monitor ongoing commitments, and apply pre-action judgment before external actions.`,
      `- **Proactive Planning & Logistics:** Build multi-phase logistics plans, detect schedule/buffer conflicts, resolve participants, and auto-provision prep reminders.`,
      `- **Email (Gmail):** Search, read threads, organize labels, draft, reply, and send email when connected with your Google account (${snap.connectedResources.gmailSessionConnected ? 'connected' : 'sign in required'}).`,
      `- **SMS, Telegram & Contacts:** Manage contacts, inspect message threads, and send messages via paired Android phone companion or Telegram Bot (${snap.connectedResources.smsProviderConfigured ? 'configured' : 'pair Android companion or set TELEGRAM_BOT_TOKEN on server'}).`,
      `- **Reminders, Files, Web & Memory:** Create, snooze, reschedule, and monitor durable reminders; read attached files or public \`https://\` links; and store long-term memories across sessions.`
    ].join('\n\n');
  }

  // 7.5 Recent conversation history recall
  if (
    /\b(what did i (just )?(say|ask)|summarize (this|our) (chat|conversation|session)|earlier in this conversation|recap)\b/i.test(
      lower
    ) &&
    Array.isArray(context?.history) &&
    context.history.length > 0
  ) {
    const recentTurns = context.history
      .filter((h) => h && h.content && String(h.content).trim().length > 0)
      .slice(-6)
      .map((h) => `- **${h.role === 'user' ? 'You' : 'Larua'}**: ${String(h.content).trim().slice(0, 180)}`);
    if (recentTurns.length > 0) {
      return `Here is a recap of our recent exchange:\n\n${recentTurns.join('\n')}`;
    }
  }

  const INTERNAL_SYSTEM_KEYS = new Set([
    'identity_engine_profile',
    'executive_sovereignty_mandate',
    'resilience_policy',
    'project_technical_stack',
    'non_averaging_dialectics',
    'identity_core',
    'grounding_capability',
    'anti_consensus_principle',
    'ssrf_ethical_sandbox_boundary'
  ]);
  const isInternalRecordKey = (key: string) =>
    INTERNAL_SYSTEM_KEYS.has(key) ||
    key.startsWith('autonomous_fact_') ||
    key.startsWith('autonomous_inference_') ||
    key === 'user_directive_about_me';
  const isArchitectureInquiry =
    /\b(how|what|explain|describe|show|tell me about)\b[\s\S]{0,60}\b(architecture|stack|subsystem|mandate|system design|protocol|engine)\b/i.test(
      lower
    );

  // Query Century Memory safely (never expose private encrypted ciphertext or quarantined/erased beliefs as facts)
  let centurySummaryLines: string[] = [];
  let strongCenturySummaryLines: string[] = [];
  let centuryIntegrityLine = '';
  try {
    const century = getCenturyMemorySystem(context?.diagnosticContext?.customBaseDir);
    const hitIds = century.searchIndex(cleanPrompt, 4);
    const nowIso = nowUtcTs();

    const TOPIC_STOPWORDS = new Set([
      'and', 'the', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'had', 'her', 'was', 'one', 'our',
      'out', 'has', 'his', 'how', 'its', 'may', 'new', 'now', 'old', 'see', 'two', 'way', 'who', 'did',
      'get', 'let', 'put', 'say', 'she', 'too', 'use', 'that', 'this', 'with', 'have', 'from', 'they',
      'will', 'what', 'when', 'make', 'like', 'time', 'just', 'know', 'take', 'into', 'year', 'your',
      'good', 'some', 'them', 'than', 'then', 'look', 'only', 'come', 'over', 'also', 'back', 'after',
      'work', 'first', 'well', 'even', 'want', 'give', 'most', 'best', 'guess', 'real', 'actual', 'about',
      'would', 'could', 'should', 'there', 'their', 'which', 'where', 'okay', 'sure', 'please',
      'creating', 'maintaining', 'working', 'version', 'understanding'
    ]);
    const qTokens = Array.from(
      new Set(
        (cleanPrompt.toLowerCase().match(/[a-z0-9_]+/g) || []).filter(
          (tok) => tok.length >= 4 && !TOPIC_STOPWORDS.has(tok)
        )
      )
    );
    const isStrongCenturyContentMatch = (content: string): boolean => {
      if (qTokens.length === 0) return false;
      const contentLower = content.toLowerCase();
      const matched = qTokens.filter((tok) => contentLower.includes(tok));
      return matched.length >= 2 || (qTokens.length === 1 && matched.length === 1 && qTokens[0].length >= 5);
    };

    for (const id of hitIds) {
      const rec = century.readRecord(id);
      if (rec && !rec.encrypted && !rec.quarantinedAt) {
        const line = `- [${rec.layer}] (${rec.recordId}): ${rec.content}`;
        const isInternalRec =
          isInternalRecordKey(rec.recordId) ||
          Array.from(INTERNAL_SYSTEM_KEYS).some((k) => rec.recordId.includes(k));
        if (isArchitectureInquiry || !isInternalRec) {
          centurySummaryLines.push(line);
          if (isStrongCenturyContentMatch(rec.content)) {
            strongCenturySummaryLines.push(line);
          }
        }
      } else {
        const sum = century.getSummary(id);
        if (sum && !sum.erased && !sum.quarantinedAt) {
          const line = `- [summary ${sum.summaryId}]: ${sum.content}`;
          centurySummaryLines.push(line);
          if (isStrongCenturyContentMatch(sum.content)) {
            strongCenturySummaryLines.push(line);
          }
        }
      }
    }

    for (const topic of century.listTopics()) {
      const isInternalTopic = isInternalRecordKey(topic);
      const topicParts = topic
        .toLowerCase()
        .split(/[:_\-\s/]+/)
        .filter((part) => part.length >= 4 && !TOPIC_STOPWORDS.has(part));
      if (topicParts.length === 0) continue;
      const matchedParts = qTokens.filter((tok) => topicParts.includes(tok));
      const strongTopicMatch =
        matchedParts.length >= 2 || matchedParts.some((tok) => tok.length >= 5);
      if (strongTopicMatch) {
        const active = century.activeBeliefs(topic, nowIso, nowIso);
        for (const b of active) {
          if (!b.encrypted && b.conclusion !== '[erased]') {
            const line = `- [belief ${b.topic}, conf ${Math.round(b.confidence * 100)}%]: ${b.conclusion}`;
            centurySummaryLines.push(line);
            if (isArchitectureInquiry || !isInternalTopic) {
              strongCenturySummaryLines.push(line);
            }
          }
        }
      }
    }

    const integrity = century.verifyIntegrity();
    centuryIntegrityLine = `Century Ledger Integrity: ${integrity.ok ? 'Verified' : 'Tamper Alert'} (${integrity.recordsChecked} canonical record(s), ${integrity.auditEntries} hash-chained audit entry/entries)`;
  } catch {
    // Non-fatal if Century storage unavailable
  }

  const unifiedHits = searchMemories({ query: cleanPrompt, status: 'active', limit: 6 });
  const sixTierSlice = retrieveSixTierMemorySlice(cleanPrompt, {
    customBaseDir: context?.diagnosticContext?.customBaseDir,
    limitPerTier: 4
  });
  const kbHits = queryKnowledgeBase({ query: cleanPrompt, limit: 4 });

  // 7.8 Honest answer when user asks how Larua knows or verifies who they are
  if (
    /\b(how do you (actually )?know it'?s me|how do you know who i am|do you know (that )?it'?s me|verify (it'?s|that i'?m|my identity)|prove it'?s me|authenticate me)\b/i.test(
      lower
    )
  ) {
    const userMemories = searchMemories({ types: ['USER_STATEMENT'], status: 'active', limit: 5 }).filter(
      (h) => !isInternalRecordKey(h.item.key)
    );
    const knownLine =
      userMemories.length > 0
        ? `I have **${userMemories.map((m) => `“${m.item.content}”`).join('**, **')}** saved in this workspace's local memory.`
        : `I don't even have a saved name or profile detail for you yet.`;
    return `Honestly, I don't verify you with a password, account login, or biometrics — ${knownLine}\n\nAnyone using this same browser session and workspace shares that local memory, so I'm trusting what you tell me in chat rather than proving your identity cryptographically.`;
  }

  // 8. Explicit Memory Vault, revision & accountability recall
  const isMemoryOrHistoryQuery =
    /\b(what do you (remember|know|recall)|do you remember|remember about me|my memor(y|ies)|saved memor(y|ies)|show memor(y|ies)|know about me|my name|what did i tell|belief revision|revised|forgotten|tombstone|memory (vault|ledger|log|integrity|audit)|consistent|consistency|manifest|quarantine|integrity|audit|erased|century)\b/i.test(
      lower
    );
  const isAuditOrLedgerQuery = /\b(manifest|quarantine|integrity|audit|tombstone|erased|century|belief revision)\b/i.test(
    lower
  );

  if (isMemoryOrHistoryQuery) {
    const lines: string[] = [];

    const userVisibleHits = unifiedHits.filter((h) => !isInternalRecordKey(h.item.key));
    if (userVisibleHits.length > 0) {
      lines.push(
        '**From saved conversation memory:**\n' +
          userVisibleHits
            .slice(0, 6)
            .map((h) => `- **${h.item.key}**: ${h.item.content}`)
            .join('\n')
      );
    } else {
      const recentStored = getLongTermMemory()
        .filter((m) => !isInternalRecordKey(m.key) && (isAuditOrLedgerQuery || m.category === 'user_model'))
        .slice(0, 6);
      if (recentStored.length > 0) {
        lines.push(
          '**From saved user memory:**\n' +
            recentStored.map((m) => `- **${m.key}**: ${m.content}`).join('\n')
        );
      }
    }

    if ((isAuditOrLedgerQuery || centurySummaryLines.length > 0) && (centurySummaryLines.length > 0 || centuryIntegrityLine)) {
      if (centurySummaryLines.length > 0 || isAuditOrLedgerQuery) {
        lines.push(
          '**From Century immutable memory ledger:**\n' +
            [...centurySummaryLines.slice(0, 4), centuryIntegrityLine ? `- *${centuryIntegrityLine}*` : '']
              .filter(Boolean)
              .join('\n')
        );
      }
    }

    if (isAuditOrLedgerQuery && sixTierSlice.semanticKnowledgeHits.length > 0) {
      lines.push(
        '**Active knowledge notes:**\n' +
          sixTierSlice.semanticKnowledgeHits
            .slice(0, 4)
            .map((k) => `- **${k.title}**: ${k.summary}`)
            .join('\n')
      );
    }

    if (sixTierSlice.beliefRevisions.length > 0) {
      lines.push(
        '**Belief revisions on record:**\n' +
          sixTierSlice.beliefRevisions
            .slice(0, 3)
            .map(
              (r) =>
                `- [${r.protocol}] **${r.key}**: "${r.previousSummary}" → "${r.newSummary}" *(Reason: ${r.reason})*`
            )
            .join('\n')
      );
    }

    if (isAuditOrLedgerQuery && sixTierSlice.accountabilityEntries.length > 0) {
      lines.push(
        '**Remembering & forgetting log:**\n' +
          sixTierSlice.accountabilityEntries
            .slice(0, 4)
            .map((a) => `- **${a.action}** \`${a.targetKey}\`: ${a.reason}`)
            .join('\n')
      );
    }

    if (lines.length > 0) {
      return lines.join('\n\n');
    }

    return `I checked my saved memory and history logs, and I don't have any personal notes saved for you yet. You can tell me *"Remember that..."* or *"My name is..."* anytime and I'll save it.`;
  }

  // 8.5 User status/progress/troubleshooting updates (not questions)
  if (
    /^(i |i'm |i am |we |we're |just |trying |tried |updating |working |reinstalled |restarted |switched )/i.test(lower) &&
    !/^(i want to know|i need to know|i'd like to know|i would like to know)\b/i.test(lower) &&
    !cleanPrompt.endsWith('?')
  ) {
    return `Got it — thanks for the update. Let me know what you'd like to test, ask, or look at next and I'll jump right in.`;
  }

  // 9. High-confidence knowledge-grounded response (strictly calibrated to 0..100 score scale so weak keyword hits never hijack open questions)
  const directFacts: string[] = [];
  for (const h of unifiedHits.slice(0, 3)) {
    const isInternalKey = isInternalRecordKey(h.item.key);
    const strongLexicalHit =
      h.relevanceScore >= 72 &&
      (h.matchedTokens.length >= 2 || h.matchExplanation.includes('Exact phrase match'));
    if (strongLexicalHit && (isArchitectureInquiry || !isInternalKey)) {
      directFacts.push(`- ${h.item.content}`);
    }
  }
  for (const cLine of strongCenturySummaryLines.slice(0, 3)) {
    directFacts.push(cLine);
  }
  for (const r of kbHits.slice(0, 3)) {
    const item = r.item;
    const itemKey = (item as any).key || '';
    const isInternal = isInternalRecordKey(itemKey);
    if (!isArchitectureInquiry && isInternal) continue;
    const strongKbHit = r.relevanceScore >= 75 && r.matchedOn.length >= 2;
    if (!strongKbHit) continue;
    if (item.category === 'fact') directFacts.push(`- ${item.statement}`);
    else if (item.category === 'concept') directFacts.push(`- **${item.name}**: ${item.definition}`);
    else if (item.category === 'procedure') directFacts.push(`- **${item.name}**: ${item.goal}`);
    else if (item.category === 'user' && item.traitOrPreference !== 'about me?') {
      directFacts.push(`- ${item.traitOrPreference}`);
    }
  }

  if (directFacts.length > 0) {
    return `Here is what I have on record related to your question:\n\n${Array.from(new Set(directFacts)).join('\n')}`;
  }

  // 9.5 Dialectical / Conflict Arbitration when prompt poses competing claims or tradeoffs
  if (/\b(versus|vs\.?|contradict|conflict|paradox|tradeoff|trade-off|incompatible)\b/i.test(lower)) {
    try {
      const ck = await detectAndAnalyzeContradictions({
        prompt: cleanPrompt,
        memories: getLongTermMemory().map((m) => ({
          key: m.key,
          content: m.content,
          confidence: m.confidence
        }))
      });
      if (ck.detected && ck.item) {
        return `I analyzed the tension in your prompt under the **[${ck.item.protocol}]** protocol rather than blending opposing claims:\n\n- **Position A:** ${ck.item.sourceA.content}\n- **Position B:** ${ck.item.sourceB.content}\n- **Assessment:** ${ck.item.resolution}`;
      }
    } catch {
      // fall through cleanly
    }
  }

  // 10. Context-aware capability & failure reporting (never misstate disconnected when a specific runtime failure occurred)
  return buildContextAwareFallbackResponse(cleanPrompt, context, {
    unifiedHitsCount: unifiedHits.length,
    sixTierHitsCount:
      sixTierSlice.experientialHits.length + sixTierSlice.semanticKnowledgeHits.length
  });
}

function buildContextAwareFallbackResponse(
  cleanPrompt: string,
  context: SovereignSynthesisContext | undefined,
  memoryStats: { unifiedHitsCount: number; sixTierHitsCount: number }
): string {
  const baseDir = context?.diagnosticContext?.customBaseDir;
  const connState = loadLlmConnectionState(baseDir);
  const activeEngineId = context?.diagnosticContext?.requestedEngine || connState.activeEngineId;
  const activeModel = context?.diagnosticContext?.activeModelName || connState.activeModelName || activeEngineId;
  const failures = context?.diagnosticContext?.failures || [];
  const lastGem = getLastGeminiProviderStatus();
  const cooldownSec = getQuotaRemainingCooldownSec();
  const engines = listReasoningEngines();
  const hasGeminiKey = Boolean(resolveGeminiApiKey().length > 5);
  const briefing = getAssistantBriefingSnapshot(baseDir);

  let statusHeading = 'Local deterministic operation';
  let statusDetail = '';

  const primaryFailure = failures[0];

  if (activeEngineId === 'deterministic-manifest-engine') {
    statusHeading = 'Local deterministic operation';
    statusDetail = `I am intentionally set to \`deterministic-manifest-engine\` (\`deterministic-manifest-v1\`), so generative cloud/local models were not invoked for **“${cleanPrompt.slice(0, 120)}”**.`;
  } else if (primaryFailure) {
    switch (primaryFailure.category) {
      case 'quota_exhausted':
        statusHeading = 'Provider quota exhausted';
        statusDetail = `My generative model \`${primaryFailure.model || activeModel}\` (${primaryFailure.provider}) is configured and connected, but the request hit a **provider quota / rate limit (HTTP 429)**${cooldownSec > 0 ? ` (${cooldownSec}s cooldown remaining)` : ''}: ${primaryFailure.summary}`;
        break;
      case 'auth_failure':
        statusHeading = 'Provider authentication failure';
        statusDetail = `Generative reasoning on **${primaryFailure.provider}**${primaryFailure.model ? ` (\`${primaryFailure.model}\`)` : ''} failed due to a **provider authentication failure** (${primaryFailure.httpStatus || 401}/403): ${primaryFailure.summary}`;
        break;
      case 'timeout':
        statusHeading = 'Generation timeout';
        statusDetail = `**${primaryFailure.provider}** (\`${primaryFailure.model || activeModel}\`) is configured, but the request hit a **generation timeout** before streaming completed: ${primaryFailure.summary}`;
        break;
      case 'temporary_outage':
        statusHeading = 'Temporary provider outage';
        statusDetail = `**${primaryFailure.provider}** (\`${primaryFailure.model || activeModel}\`) is experiencing a **temporary provider outage** (${primaryFailure.httpStatus || 503}): ${primaryFailure.summary}`;
        break;
      case 'model_unavailable':
        statusHeading = 'Model unavailable';
        statusDetail = `The requested model \`${primaryFailure.model || activeModel}\` returned **model unavailable (HTTP 404)** on **${primaryFailure.provider}**: ${primaryFailure.summary}`;
        break;
      case 'disconnected':
        statusHeading = 'Model disconnected';
        statusDetail = `**${primaryFailure.provider}** (\`${primaryFailure.model || activeModel}\`) appears **disconnected** or unreachable: ${primaryFailure.summary}`;
        break;
      case 'unconfigured':
        statusHeading = 'Provider unconfigured';
        statusDetail = `No generative language model credentials are currently configured on the server for **${primaryFailure.provider}** (${primaryFailure.summary}), so I am running on my local memory and tool core.`;
        break;
      default:
        statusHeading = 'Generative request error';
        statusDetail = `**${primaryFailure.provider}** (\`${primaryFailure.model || activeModel}\`) could not complete the generative request: ${primaryFailure.summary}`;
        break;
    }
  } else if (isGeminiQuotaExhausted()) {
    statusHeading = 'Provider quota exhausted';
    statusDetail = `My generative language model (\`${activeModel}\`) is configured, but **Gemini quota cooldown** is active (${cooldownSec}s remaining) from an earlier HTTP 429 limit.`;
  } else if (lastGem && !lastGem.ok && hasGeminiKey) {
    const catLabel = (lastGem.category || 'temporary_outage').replace(/_/g, ' ');
    statusHeading = `Provider ${catLabel}`;
    statusDetail = `My generative language model (\`${lastGem.model}\`) is configured, and its most recent call recorded **${lastGem.errorCode || catLabel}**: ${lastGem.message || 'Retry when ready.'}`;
  } else if (!hasGeminiKey && !engines.some((e) => e.id !== 'deterministic-manifest-engine' && e.available)) {
    statusHeading = 'Local deterministic operation';
    statusDetail = `I'm running on my built-in local memory and tool core without generative language model credentials configured on the server for **“${cleanPrompt.slice(0, 120)}”**.`;
  } else {
    statusHeading = 'Local deterministic fallback';
    statusDetail = `I fell back to my local memory and tool core for **“${cleanPrompt.slice(0, 120)}”** because the active generative turn did not stream output (check system diagnostics for exact provider health).`;
  }

  const secondaryNotes = failures
    .slice(1, 3)
    .map((f) => `- Fallback \`${f.provider}${f.model ? ` (${f.model})` : ''}\` (${f.category.replace(/_/g, ' ')}): ${f.summary}`)
    .join('\n');

  const continuityLines: string[] = [];
  if (briefing.openCommitments.length > 0) {
    continuityLines.push(`- **Open commitments:** ${briefing.openCommitments.length} tracked (e.g., "${briefing.openCommitments[0].title}")`);
  }
  if (briefing.unreadNotices.length > 0) {
    continuityLines.push(`- **Unread notices:** ${briefing.unreadNotices.length} waiting in briefing`);
  }
  if (memoryStats.unifiedHitsCount + memoryStats.sixTierHitsCount > 0) {
    continuityLines.push(`- **Memory continuity:** Active goal and relevant memory tiers remain intact (${memoryStats.unifiedHitsCount + memoryStats.sixTierHitsCount} local match(es) indexed).`);
  }

  return [
    `**${statusHeading}:** ${statusDetail}`,
    secondaryNotes ? `**Fallback Attempts:**\n${secondaryNotes}` : '',
    continuityLines.length > 0 ? `**Preserved Continuity:**\n${continuityLines.join('\n')}` : '',
    [
      '**Available right now without waiting for a generative model:**',
      '- **Diagnostics & health:** Ask *"Run system diagnostics"* or *"Check engine health"* for live provider, model, and quota details.',
      '- **Memory, commitments & reminders:** Save memories (*"Remember that..."*), ask *"What do you remember?"*, *"Open commitments"*, or *"Remind me in 15 minutes..."*.',
      '- **Files & public links:** Attach text/code files or paste a public `https://` link for deterministic inspection.'
    ].join('\n')
  ]
    .filter(Boolean)
    .join('\n\n');
}
