import type {
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  TELEGRAM_TOOL_DECLARATIONS,
  ASSISTANT_CAPABILITY_TOOL_DECLARATIONS,
  PROACTIVE_LOGISTICS_TOOL_DECLARATIONS,
  UNIFIED_COORDINATOR_TOOL_DECLARATIONS,
  AUTONOMOUS_LEARNING_TOOL_DECLARATIONS,
  SELF_IMPROVEMENT_TOOL_DECLARATIONS,
  BLUETOOTH_TOOL_DECLARATIONS,
  WEB_RESEARCH_TOOL_DECLARATIONS,
  VISUAL_MULTIMODAL_TOOL_DECLARATIONS
} from './larua_control_bridge.js';

export type ChatTurnCategory = 'CONVERSATION' | 'RETRIEVAL' | 'ACTION';

export type ActionDomain =
  | 'communication'
  | 'reminder'
  | 'logistics'
  | 'workspace'
  | 'task'
  | 'memory';

export type RetrievalDomain =
  | 'web_search'
  | 'web_browse'
  | 'vision'
  | 'memory_search'
  | 'workspace_inspect'
  | 'diagnostics'
  | 'communication'
  | 'tool_discovery';

export interface ChatIntentResolution {
  category: ChatTurnCategory;
  domains: Array<ActionDomain | RetrievalDomain>;
  isSearchInquiry: boolean;
  reason: string;
  matchedToolNames: string[];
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

// 1. Pure conversational patterns (greetings, social check-ins, small talk, gratitude)
const GREETING_OR_CHITCHAT_REGEX =
  /^(?:gm|good\s+morning|morning|good\s+afternoon|good\s+evening|good\s+day|g'day|gday|hello|hi|hey|howdy|yo|sup|what's\s+up|how\s+are\s+you|how\s+is\s+it\s+going|how\s+are\s+things|are\s+you\s+there|you\s+there|can\s+you\s+hear\s+me|ping|test|testing|hello\?|thanks|thank\s+you|thx|ty|appreciate\s+it|ok|okay|cool|nice|great|awesome|sounds\s+good|alright|sure|got\s+it|bye|goodbye|good\s+night|see\s+ya)[\s!.,?]*$/i;

// 2. Action triggers (user requests an action, state change, or external communication)
const COMMUNICATION_ACTION_REGEX =
  /(?:\b(?:send|shoot|drop|deliver|forward|fire\s+off)\s+(?:me\s+|him\s+|her\s+|them\s+)?(?:an?\s+|something(?:\s+\w+){0,2}\s+)?(?:email|e-mail|message|msg|note|sms|text|telegram|update)(?:\s+(?:to|on|via|through|over|using)\b|\s*:)|\b(?:send|draft|write|compose)\s+(?:an?\s+)?email\b|\bemail\s+(?:this|that|the\s+\w+|me|him|her|them|to\b|[a-z0-9._%+-]+@)|\breply\s+to\s+(?:the\s+|that\s+|this\s+)?email\b|\b(?:send\s+(?:an?\s+)?(?:sms|text)|text\s+(?:me|him|her|them|to\s+[a-z0-9+_-]+|[a-z0-9+_-]+(?:\s+(?:that|about|on|:)|$)))\b|\b(?:message|msg|ping|notify|reach\s+out\s+to|let\s+(?:me|him|her|them|[a-z]+)\s+know|update)\s+(?:me|him|her|them|[a-z0-9_@-]+)?\s*(?:on|via|through|over|using)\s+telegram\b|\btelegram\s+(?:me|him|her|them|[a-z0-9_@-]+)\b|\bsend\s+(?:a\s+)?telegram\b|\btelegram\s+message\b|\bsend\s+me\s+something\s+through\s+telegram\b|\bpair\s+android(?:\s+(?:phone|device|companion))?|\bandroid\s+pair\b)/i;

const REMINDER_ACTION_REGEX =
  /\b(?:remind\s+me\s+(?:to|in|at|on|tomorrow|tonight)|set\s+(?:a\s+)?reminder|create\s+(?:a\s+)?reminder|schedule\s+(?:a\s+)?reminder|snooze\s+reminder|complete\s+reminder|finish\s+reminder|done\s+reminder|dismiss\s+reminder|delete\s+reminder|remove\s+reminder|clear\s+reminder|list\s+(?:my\s+|open\s+)?(?:overdue\s+)?reminders|(?:show|check)\s+(?:overdue\s+)?(?:reminders|follow-?ups|commitments|assistant\s+briefing)|list\s+(?:open\s+)?(?:follow-?ups|commitments|assistant\s+briefing)|(?:complete|finish|resolve|track|create)\s+(?:commitment|follow-?up))\b/i;

const LOGISTICS_ACTION_REGEX =
  /\b(?:(?:plan|organize|prepare|manage)\s+logistics|(?:check|scan|show)\s+(?:schedule\s+conflicts?|conflicts?|buffer\s+conflicts?)|schedule\s+conflicts?|logistics\s+readiness|schedule\s+readiness|readiness\s+brief|logistics\s+scan|(?:list|show|check)\s+(?:my\s+)?logistics\s+plans?|coordinate\s+(?:logistics\s+)?plan|(?:resolve|fix|optimize|auto[- ]?prep)\s+(?:my\s+)?(?:schedule(?:\s+conflicts?)?|upcoming\s+plans?|conflicts?\s+and\s+prep)|coordinate\s+(?:my\s+)?(?:schedule|plans?|day|itinerary))\b/i;

const WORKSPACE_MUTATION_REGEX =
  /\b(?:write\s+file|create\s+file|save\s+file|delete\s+file|remove\s+file|move\s+file|rename\s+file|run\s+command|exec:|npm\s+(?:run\s+)?(?:test|lint|build)|git\s+(?:status|diff|log)|typecheck|env\s+check|run\s+(?:the\s+)?tests?|run\s+lint|run\s+build)\b/i;

const TASK_OR_COORDINATION_REGEX =
  /\b(?:create\s+(?:and\s+run\s+|and\s+complete\s+)?(?:bounded\s+)?task|run\s+(?:bounded\s+)?task(?:\s+for|\s+bt_|\s+[a-z0-9_-]+)|complete\s+task|execute\s+end-to-end|coordinate\s+workflow|(?:morning|daily|unified|assistant)\s+(?:briefing|catch-?up|summary|overview)|catch\s+me\s+up|what(?:'s|\s+is)\s+on\s+my\s+plate|(?:triage|check\s+all)\s+(?:my\s+)?(?:messages|communications|comms|inbox|emails?)|autonomous\s+learning(?:\s+cycle)?)\b|^(?:investigate|research|audit)\s+\S+/i;

const MEMORY_MUTATION_REGEX =
  /\b(?:remember\s+that\b|record\s+memory|verify\s+memory|delete\s+memory|archive\s+memory)\b/i;

// 3. Retrieval triggers (read-only inspection of web, files, memory, diagnostics, comms)
const COMMUNICATION_RETRIEVAL_REGEX =
  /\b(?:(?:sms|telegram|android(?:\s+companion)?)\s+status|(?:sms|text|telegram|email|gmail)\s+history|(?:check|poll|sync)\s+(?:my\s+)?telegram|(?:check|list|read|summarize|review)\s+(?:my\s+)?(?:latest\s+|unread\s+|recent\s+)?(?:email|emails|inbox|gmail)|search\s+(?:my\s+)?(?:email|emails|gmail)|(?:list|show)\s+(?:paired\s+)?(?:contacts|android\s+devices?))\b/i;

const TOOL_DISCOVERY_REGEX = /^(?:search|find|list)\s+tools(?:\s|$)/i;

const WEB_SEARCH_TRIGGER_REGEX =
  /\b(?:web\s+search|web\s+research|search\s+(?:the\s+)?web|search\s+for|search\s+and\s+(?:summarize|synthesize|explain)|browse\s+(?:the\s+)?(?:web|internet|online)|research\s+(?:online|the\s+web)|google(?:\s+for|\s+search)?|look\s+up\s+online|latest\s+news(?:\s+on|\s+about)?|weather\s+in|stock\s+price\s+of|live\s+score)\b/i;

const MEMORY_SEARCH_TRIGGER_REGEX =
  /\b(?:(?:search|query)\s+(?:my\s+)?memory|find\s+in\s+memory|recall\s+(?:what|who|when|where|why|how)|what\s+did\s+we\s+decide|check\s+(?:my\s+)?memory|what\s+do\s+you\s+(?:remember|know)\s+about\s+me)\b/i;

const WORKSPACE_INSPECT_TRIGGER_REGEX =
  /\b(?:list\s+files|list\s+dir(?:ectory)?|\bls\b|inspect\s+file|read\s+file|\bcat\b\s+[\w.-]+|view\s+file|show\s+files|inspect\s+(?:package\.json|server\.ts|tsconfig|src\/))\b|^(?:inspect|read|open|view)\s+(?!https?:\/\/)[\w./-]+$/i;

const DIAGNOSTICS_TRIGGER_REGEX =
  /\b(?:check\s+health|health\s+check|system\s+health|system\s+status|run\s+(?:system\s+)?diagnostics|system\s+diagnostics|check\s+engine\s+health)\b|^diagnostics$/i;

const SELF_IMPROVE_ACTION_REGEX =
  /\b(?:run\s+(?:a\s+)?self[- ]improvement(?:\s+cycle)?|self[- ]improve\b|self[- ]edit(?:ing)?\b|rollback\s+(?:self[- ]improvement|instruction|prompt)|revert\s+(?:self[- ]improvement|instruction|prompt)|fix\s+recurring\s+(?:error|errors|failure|failures)|(?:propose|edit|update|refine|change|add|approve|apply|reject)\s+(?:a\s+|an\s+|your\s+|my\s+)?(?:system\s+prompt|system\s+instructions?|instructions?|prompt\s+refinement|prompt\s+directive|directive|behavioral\s+rule))\b/i;

const SELF_IMPROVE_INSPECT_REGEX =
  /\b(?:self[- ]observation|self[- ]evaluation|recurring\s+(?:error|errors|failure|failures)|evaluate\s+(?:errors|failures|self[- ]improvement)|self[- ]improvement\s+(?:status|state|proposals?|history)|(?:list|show|review|check)\s+(?:your\s+|pending\s+|active\s+)?(?:instruction|prompt)\s+(?:refinements?|proposals?|directives?|rules?))\b/i;

const EVERYDAY_LIST_REGEX =
  /\b(?:grocery|groceries|shopping|errands?|packing|check)\s*list\b|\b(?:add|put|check\s+off|uncheck|tick|remove|clear\s+completed|reset|delete|show|list)\b.{0,40}\b(?:list|groceries|errands?|packing)\b|\bmy\s+lists?\b/i;

const ROUTINE_PREFS_REGEX =
  /\b(?:quiet\s+hours?|do\s+not\s+disturb|\bdnd\b|morning\s+brief(?:ing)?\s+time|reply\s+verbosity|response\s+length|set\s+(?:my\s+)?timezone|change\s+(?:my\s+)?timezone|routine\s+preferences?|be\s+more\s+(?:terse|concise|brief|detailed))\b/i;

const PROACTIVE_TRIGGERS_REGEX =
  /\b(?:proactive\s+(?:triggers?|pulse|scan|check|background\s+check)|run\s+(?:a\s+)?(?:proactive\s+)?(?:background\s+check|morning\s+scan|repo\s+health\s+check|pulse\s+check)|trigger\s+status)\b/i;

const SWARM_REGEX =
  /\b(?:worker\s+swarm|swarm\s+(?:run|status|list|cancel)|spin\s+up\s+(?:workers?|subagents?)|run\s+(?:parallel|concurrent|background)\s+workers?)\b/i;

const SANDBOX_REGEX =
  /\b(?:sandbox\s+(?:run|test|verify|check)|(?:run|test|verify|check)\b.{0,30}\bsandbox\b)\b/i;

const VISION_ANALYSIS_TRIGGER_REGEX =
  /\b(?:analyze\s+(?:this\s+|the\s+)?(?:image|photo|picture|screenshot|diagram|chart|ui|screen)|inspect\s+(?:this\s+|the\s+)?(?:image|photo|picture|screenshot|diagram|chart)|read\s+(?:the\s+)?text\s+(?:in|from|on)\s+(?:this\s+|the\s+)?(?:image|photo|screenshot)|(?:extract|run)\s+ocr|compare\s+(?:these\s+|the\s+)?(?:images?|screenshots?|photos?)|what(?:'s|\s+is)\s+in\s+(?:this|the)\s+(?:image|photo|picture|screenshot)|analyze\s+page\s+media|inspect\s+images?\s+on)\b/i;

/**
 * Classifies an incoming chat turn into CONVERSATION, RETRIEVAL, or ACTION,
 * and returns the intentional, minimal subset of tool names required.
 */
export function classifyChatTurnIntent(
  rawPrompt: string = '',
  options: {
    hasAttachments?: boolean;
    hasImageAttachment?: boolean;
    hasUrl?: boolean;
    searchGroundingToggle?: 'on' | 'off' | 'auto' | boolean;
  } = {}
): ChatIntentResolution {
  const prompt = rawPrompt.trim();
  if (!prompt) {
    return {
      category: 'CONVERSATION',
      domains: [],
      isSearchInquiry: false,
      reason: 'Empty prompt defaults to conversational response',
      matchedToolNames: []
    };
  }

  // 1. Check pure greetings and conversational check-ins FIRST
  if (GREETING_OR_CHITCHAT_REGEX.test(prompt)) {
    return {
      category: 'CONVERSATION',
      domains: [],
      isSearchInquiry: false,
      reason: 'Greeting or conversational check-in: pure conversation path without tools',
      matchedToolNames: []
    };
  }

  const normalizedPrompt = normalizeConversationalPrefix(prompt) || prompt;
  const domains: Array<ActionDomain | RetrievalDomain> = [];
  const toolNames = new Set<string>();

  // 2. Action domain checks
  let isAction = false;

  if (COMMUNICATION_ACTION_REGEX.test(normalizedPrompt) || COMMUNICATION_ACTION_REGEX.test(prompt)) {
    isAction = true;
    domains.push('communication');
    toolNames.add('larua_email_manage');
    toolNames.add('larua_sms_manage');
    toolNames.add('larua_telegram_manage');
    toolNames.add('larua_telegram_send');
    toolNames.add('larua_search_memory');
  }

  if (REMINDER_ACTION_REGEX.test(normalizedPrompt)) {
    isAction = true;
    domains.push('reminder');
    toolNames.add('larua_create_reminder');
    toolNames.add('larua_list_reminders');
    toolNames.add('larua_manage_reminder');
    toolNames.add('larua_manage_followup');
  }

  if (LOGISTICS_ACTION_REGEX.test(normalizedPrompt)) {
    isAction = true;
    domains.push('logistics');
    toolNames.add('larua_plan_logistics');
    toolNames.add('larua_manage_logistics');
    toolNames.add('larua_coordinate_workflow');
    toolNames.add('larua_get_unified_briefing');
    toolNames.add('larua_manage_followup');
  }

  if (WORKSPACE_MUTATION_REGEX.test(normalizedPrompt) || WORKSPACE_MUTATION_REGEX.test(prompt)) {
    isAction = true;
    domains.push('workspace');
    toolNames.add('larua_write_file');
    toolNames.add('larua_delete_file');
    toolNames.add('larua_move_file');
    toolNames.add('larua_run_command');
    toolNames.add('larua_inspect_file');
    toolNames.add('larua_list_directory');
  }

  if (TASK_OR_COORDINATION_REGEX.test(normalizedPrompt)) {
    isAction = true;
    domains.push('task');
    toolNames.add('larua_create_bounded_task');
    toolNames.add('larua_run_bounded_task');
    toolNames.add('larua_coordinate_workflow');
    toolNames.add('larua_get_unified_briefing');
    toolNames.add('larua_autonomous_learning');
  }

  if (SELF_IMPROVE_ACTION_REGEX.test(normalizedPrompt) || SELF_IMPROVE_ACTION_REGEX.test(prompt)) {
    isAction = true;
    domains.push('workspace');
    toolNames.add('larua_self_improve');
    toolNames.add('larua_get_diagnostics');
  }

  if (EVERYDAY_LIST_REGEX.test(normalizedPrompt) || EVERYDAY_LIST_REGEX.test(prompt)) {
    isAction = true;
    domains.push('task');
    toolNames.add('larua_manage_list');
  }

  if (ROUTINE_PREFS_REGEX.test(normalizedPrompt) || ROUTINE_PREFS_REGEX.test(prompt)) {
    isAction = true;
    domains.push('task');
    toolNames.add('larua_routine_preferences');
  }

  if (PROACTIVE_TRIGGERS_REGEX.test(normalizedPrompt) || PROACTIVE_TRIGGERS_REGEX.test(prompt)) {
    isAction = true;
    domains.push('task');
    toolNames.add('larua_proactive_triggers');
  }

  if (SWARM_REGEX.test(normalizedPrompt) || SWARM_REGEX.test(prompt)) {
    isAction = true;
    domains.push('task');
    toolNames.add('larua_run_worker_swarm');
  }

  if (SANDBOX_REGEX.test(normalizedPrompt) || SANDBOX_REGEX.test(prompt)) {
    isAction = true;
    domains.push('workspace');
    toolNames.add('larua_run_sandbox');
  }

  if (MEMORY_MUTATION_REGEX.test(normalizedPrompt)) {
    isAction = true;
    domains.push('memory');
    toolNames.add('larua_record_memory');
    toolNames.add('larua_verify_memory');
    toolNames.add('larua_delete_memory');
    toolNames.add('larua_search_memory');
  }

  // 3. Retrieval domain checks (evaluated even on compound ACTION turns so multi-step requests like
  // "search the web for X and message me on Telegram" include both retrieval and action tools)
  let isRetrieval = false;

  const urlPresent = Boolean(options.hasUrl || /https?:\/\/\S+/i.test(prompt));
  if (urlPresent) {
    isRetrieval = true;
    domains.push('web_browse');
    toolNames.add('larua_web_browse');
  }

  const explicitSearch = options.searchGroundingToggle === true || options.searchGroundingToggle === 'on';
  const naturalSearch =
    options.searchGroundingToggle !== false &&
    options.searchGroundingToggle !== 'off' &&
    WEB_SEARCH_TRIGGER_REGEX.test(normalizedPrompt);

  if (explicitSearch || naturalSearch) {
    isRetrieval = true;
    domains.push('web_search');
    toolNames.add('larua_web_search');
    toolNames.add('web_search');
    toolNames.add('larua_web_browse');
    toolNames.add('larua_web_research');
  }

  const visionRequested =
    Boolean(options.hasImageAttachment) ||
    VISION_ANALYSIS_TRIGGER_REGEX.test(normalizedPrompt) ||
    VISION_ANALYSIS_TRIGGER_REGEX.test(prompt);
  if (visionRequested) {
    isRetrieval = true;
    domains.push('vision');
    toolNames.add('larua_analyze_image');
    if (urlPresent) {
      toolNames.add('larua_analyze_page_media');
    }
  }

  if (!isAction && COMMUNICATION_RETRIEVAL_REGEX.test(normalizedPrompt)) {
    isRetrieval = true;
    domains.push('communication');
    toolNames.add('larua_email_manage');
    toolNames.add('larua_sms_manage');
    toolNames.add('larua_telegram_manage');
  }

  if (!isAction && TOOL_DISCOVERY_REGEX.test(normalizedPrompt)) {
    isRetrieval = true;
    domains.push('tool_discovery');
    toolNames.add('larua_search_tools');
  }

  if (MEMORY_SEARCH_TRIGGER_REGEX.test(normalizedPrompt)) {
    isRetrieval = true;
    domains.push('memory_search');
    toolNames.add('larua_search_memory');
  }

  if (WORKSPACE_INSPECT_TRIGGER_REGEX.test(normalizedPrompt)) {
    isRetrieval = true;
    domains.push('workspace_inspect');
    toolNames.add('larua_list_directory');
    toolNames.add('larua_inspect_file');
  }

  if (!isAction && DIAGNOSTICS_TRIGGER_REGEX.test(normalizedPrompt)) {
    isRetrieval = true;
    domains.push('diagnostics');
    toolNames.add('larua_get_health');
    toolNames.add('larua_get_diagnostics');
  }

  if (SELF_IMPROVE_INSPECT_REGEX.test(normalizedPrompt)) {
    isRetrieval = true;
    domains.push('diagnostics');
    toolNames.add('larua_self_improve');
  }

  if (isAction) {
    return {
      category: 'ACTION',
      domains,
      isSearchInquiry: false,
      reason: `Action intent detected for domains: ${domains.join(', ')}`,
      matchedToolNames: Array.from(toolNames)
    };
  }

  if (isRetrieval) {
    return {
      category: 'RETRIEVAL',
      domains,
      isSearchInquiry: domains.includes('web_search'),
      reason: `Read-only retrieval intent detected for domains: ${domains.join(', ')}`,
      matchedToolNames: Array.from(toolNames)
    };
  }

  // 4. Default: Ordinary conversational discussion, conceptual Q&A, writing, advice
  // Zero tools exposed, no executive authorization or approval checks required!
  return {
    category: 'CONVERSATION',
    domains: [],
    isSearchInquiry: false,
    reason: 'Ordinary discussion, question, or explanation: direct conversational path without tools',
    matchedToolNames: []
  };
}

/**
 * Filters the master catalog of tool declarations to only include
 * the intentional tools matching the resolved intent.
 */
export function filterDeclarationsForIntent(
  allDeclarations: any[],
  allowedToolNames: string[]
): any[] {
  if (!Array.isArray(allowedToolNames) || allowedToolNames.length === 0) {
    return [];
  }
  const allowedSet = new Set(allowedToolNames);
  return allDeclarations.filter((decl) => decl && allowedSet.has(decl.name));
}
