import type { ActionReceipt } from './src/types.js';

export interface RuntimeClaimDiscrepancy {
  category:
    | 'web_access'
    | 'memory_write'
    | 'reminder_create'
    | 'workspace_tool_exec'
    | 'email_send'
    | 'sms_send'
    | 'engine_identity'
    | 'error_status';
  claimExcerpt: string;
  actualRuntimeFact: string;
}

export interface RuntimeClaimValidationInput {
  responseText: string;
  actualEngine: string;
  requestedEngine: string;
  toolsUsed: string[];
  receipts: ActionReceipt[];
  blockedOrUnavailable: string[];
  webGroundingEngaged: boolean;
  citationsCount: number;
  memoryEnabled: boolean;
  savedMemoriesCount: number;
  createdReminder: boolean;
  browsedUrlsCount: number;
}

export interface RuntimeClaimValidationResult {
  status: 'no_runtime_claims' | 'verified_accurate' | 'discrepancy_corrected';
  hasRuntimeClaimsInspected: boolean;
  ordinaryLanguagePreserved: boolean;
  inspectedClaimCategories: RuntimeClaimDiscrepancy['category'][];
  discrepancies: RuntimeClaimDiscrepancy[];
  correctionNotice: string | null;
  validatedText: string;
}

/**
 * Strips fenced code blocks and inline backticks so code snippets, examples,
 * and documentation literals are treated as ordinary text, never runtime claims.
 */
function stripCodeLiterals(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
}

function splitCandidateClauses(text: string): string[] {
  return stripCodeLiterals(text)
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12);
}

/**
 * Distinguishes ordinary/hypothetical/instructional prose from affirmative
 * first-person runtime assertions about what the assistant executed in this turn.
 */
function isNonClaimContext(clause: string): boolean {
  if (clause.endsWith('?')) return true;
  if (
    /\b(if you|if i|when you|unless|would|could|should|might|may|you can|you should|you could|for example|e\.g\.|suppose|imagine|hypothetically|in theory|to do this|let's|i will|i'll|going to|plan to|would need to|unable to|cannot|can't|couldn't|did not|didn't|have not|haven't|never|was blocked|failed to)\b/i.test(
      clause
    )
  ) {
    return true;
  }
  // Quoted examples inside prose
  if (/^["'“].*["'”]$/.test(clause)) return true;
  return false;
}

function normalizeEngineToken(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function validateRuntimeClaims(input: RuntimeClaimValidationInput): RuntimeClaimValidationResult {
  const originalText = input.responseText || '';
  if (!originalText.trim()) {
    return {
      status: 'no_runtime_claims',
      hasRuntimeClaimsInspected: false,
      ordinaryLanguagePreserved: true,
      inspectedClaimCategories: [],
      discrepancies: [],
      correctionNotice: null,
      validatedText: originalText
    };
  }

  const clauses = splitCandidateClauses(originalText);
  const inspectedCategories = new Set<RuntimeClaimDiscrepancy['category']>();
  const discrepancies: RuntimeClaimDiscrepancy[] = [];
  const seenCategories = new Set<string>();

  const pushDiscrepancy = (d: RuntimeClaimDiscrepancy) => {
    if (seenCategories.has(d.category)) return;
    seenCategories.add(d.category);
    discrepancies.push(d);
  };

  const didWebExecute =
    input.webGroundingEngaged ||
    input.citationsCount > 0 ||
    input.browsedUrlsCount > 0 ||
    input.toolsUsed.some((t) => /search|browse|googleSearch/i.test(t)) ||
    input.receipts.some(
      (r) => r.outcome === 'executed' && (r.actionType === 'web_search' || r.actionType === 'web_browse')
    );

  const webWasBlocked =
    input.receipts.some((r) => r.outcome === 'blocked' && r.actionType === 'web_browse') ||
    input.blockedOrUnavailable.some((b) => /web browse blocked|ssrf|robots/i.test(b));

  const didMemoryWrite =
    input.memoryEnabled &&
    (input.savedMemoriesCount > 0 ||
      input.toolsUsed.some((t) => /memory|remember|knowledge/i.test(t)) ||
      input.receipts.some((r) => r.outcome === 'executed' && r.actionType === 'memory_write'));

  const didReminderCreate =
    input.createdReminder ||
    input.toolsUsed.some((t) => /reminder/i.test(t)) ||
    input.receipts.some((r) => r.outcome === 'executed' && r.actionType === 'reminder_create');

  const didWorkspaceOrToolExec =
    input.receipts.some(
      (r) =>
        r.outcome === 'executed' &&
        (r.actionType === 'tool_exec' ||
          /inspect|write|patch|edit|shell|exec|task|file|run/i.test(`${r.actionType} ${r.capabilityUsed}`))
    ) ||
    input.toolsUsed.some((t) => /inspect|write|patch|shell|exec|task|bounded|proactive/i.test(t));

  const didEmailSend =
    input.receipts.some((r) => r.outcome === 'executed' && r.actionType === 'email_send');

  const didSmsSend =
    input.receipts.some((r) => r.outcome === 'executed' && r.actionType === 'sms_send');

  const hadFailuresOrBlocks =
    input.blockedOrUnavailable.length > 0 ||
    input.receipts.some((r) => r.outcome === 'failed' || r.outcome === 'blocked');

  for (const clause of clauses) {
    if (isNonClaimContext(clause)) continue;

    // 1. Web Search / URL Fetch claim
    if (
      /\b(?:i(?:'ve| have| just)?|my system)\s+(?:searched|queried|looked up|browsed|fetched|retrieved|pulled)\s+(?:the\s+(?:live\s+)?web|google|online|(?:that|the)\s+(?:url|page|website|site)|https?:\/\/)/i.test(
        clause
      )
    ) {
      inspectedCategories.add('web_access');
      if (!didWebExecute) {
        pushDiscrepancy({
          category: 'web_access',
          claimExcerpt: clause.slice(0, 140),
          actualRuntimeFact: webWasBlocked
            ? 'Live web retrieval was blocked by SSRF/policy guards in this turn.'
            : 'No web search or URL browse executed in this turn (0 citations, 0 web receipts).'
        });
      }
    }

    // 2. Persistent Memory Save claim
    if (
      /\b(?:i(?:'ve| have| just)?)\s+(?:saved|stored|recorded|persisted|committed|written|remembered)\s+(?:that|this|it|those|these|(?:your|the|this)\s+(?:[a-z0-9_-]+\s+){0,2}(?:note|fact|preference|detail|details|info|memory|setting|entry))?\s*(?:to|in|into)\s+(?:my\s+|your\s+|our\s+|the\s+)?(?:long[- ]term\s+|persistent\s+|open\s+|sovereign\s+)?memory\b/i.test(
        clause
      )
    ) {
      inspectedCategories.add('memory_write');
      if (!didMemoryWrite) {
        pushDiscrepancy({
          category: 'memory_write',
          claimExcerpt: clause.slice(0, 140),
          actualRuntimeFact: input.memoryEnabled
            ? 'No explicit memory-write tool or verified memory persistence receipt executed in this turn.'
            : 'Memory persistence is paused for this turn by user setting.'
        });
      }
    }

    // 3. Reminder Creation claim
    if (
      /\b(?:i(?:'ve| have| just)?)\s+(?:created|set|scheduled|added|saved)\s+(?:a\s+|the\s+|your\s+)?reminder\b/i.test(
        clause
      )
    ) {
      inspectedCategories.add('reminder_create');
      if (!didReminderCreate) {
        pushDiscrepancy({
          category: 'reminder_create',
          claimExcerpt: clause.slice(0, 140),
          actualRuntimeFact: 'No reminder was created in the reminders store during this turn.'
        });
      }
    }

    // 4. Workspace File / Shell / Command Execution claim
    if (
      /\b(?:i(?:'ve| have| just)?)\s+(?:executed|ran|written|wrote|edited|modified|patched|created|deleted|updated|inspected|checked|read)\s+(?:the\s+|that\s+|this\s+|a\s+|your\s+)?(?:file|files|script|command|shell|terminal|directory|folder|workspace|[a-z0-9_.-]+\.(?:ts|tsx|js|jsx|json|md|py|sh))\b/i.test(
        clause
      )
    ) {
      inspectedCategories.add('workspace_tool_exec');
      if (!didWorkspaceOrToolExec) {
        pushDiscrepancy({
          category: 'workspace_tool_exec',
          claimExcerpt: clause.slice(0, 140),
          actualRuntimeFact:
            'No workspace file or command execution receipt was recorded by backend tools in this turn.'
        });
      }
    }

    // 5. Engine / Model Identity claim
    const engineClaimMatch = clause.match(
      /\b(?:(?:i(?:'m| am)|am)\s+(?:currently\s+)?(?:running|operating|answering)\s+(?:on|with|via)|powered\s+by)\s+(gemini[- ]?(?:4|3\.1|2\.5)[^\s.,;]*|openai|gpt-[^\s.,;]*|local[- ]openai[- ]compatible|deterministic[- ]manifest[- ]engine|larua\s+local\s+core)\b/i
    );
    if (engineClaimMatch && input.actualEngine) {
      inspectedCategories.add('engine_identity');
      const claimed = normalizeEngineToken(engineClaimMatch[1]);
      const actual = normalizeEngineToken(input.actualEngine);
      const matchesActual =
        actual.includes(claimed) ||
        claimed.includes(actual) ||
        (claimed.startsWith('gemini4') && actual.startsWith('gemini4')) ||
        (claimed.startsWith('gemini31') && actual.startsWith('gemini31'));
      if (!matchesActual) {
        pushDiscrepancy({
          category: 'engine_identity',
          claimExcerpt: clause.slice(0, 140),
          actualRuntimeFact: `This turn actually executed on [${input.actualEngine}] (requested: [${input.requestedEngine}]).`
        });
      }
    }

    // 4.5 Outbound Email Send claim
    if (
      /\b(?:i(?:'ve| have| just)?)\s+(?:sent|emailed|replied to|forwarded)\s+(?:an?\s+|the\s+|your\s+)?(?:email|e-mail|message\s+to\s+[^\s]+@[^\s]+|reply\s+via\s+email)\b/i.test(
        clause
      )
    ) {
      inspectedCategories.add('email_send');
      if (!didEmailSend) {
        pushDiscrepancy({
          category: 'email_send',
          claimExcerpt: clause.slice(0, 140),
          actualRuntimeFact: 'No email_send execution receipt succeeded in this turn.'
        });
      }
    }

    // 4.6 Outbound SMS Send claim
    if (
      /\b(?:i(?:'ve| have| just)?)\s+(?:sent|texted|messaged)\s+(?:an?\s+|the\s+|your\s+)?(?:sms|text\s+message|text\s+to)\b/i.test(
        clause
      )
    ) {
      inspectedCategories.add('sms_send');
      if (!didSmsSend) {
        pushDiscrepancy({
          category: 'sms_send',
          claimExcerpt: clause.slice(0, 140),
          actualRuntimeFact: 'No sms_send execution receipt succeeded in this turn.'
        });
      }
    }

    // 6. Zero-Error / All-Succeeded claim
    if (
      /\b(?:all tools succeeded|zero errors occurred|nothing was blocked|no operations failed)\b/i.test(clause)
    ) {
      inspectedCategories.add('error_status');
      if (hadFailuresOrBlocks) {
        pushDiscrepancy({
          category: 'error_status',
          claimExcerpt: clause.slice(0, 140),
          actualRuntimeFact: `Runtime recorded ${input.blockedOrUnavailable.length} unavailable/blocked notice(s) and ${
            input.receipts.filter((r) => r.outcome === 'failed' || r.outcome === 'blocked').length
          } blocked/failed action receipt(s) in this turn.`
        });
      }
    }
  }

  const inspectedClaimCategories = Array.from(inspectedCategories);
  if (discrepancies.length === 0) {
    return {
      status: inspectedClaimCategories.length > 0 ? 'verified_accurate' : 'no_runtime_claims',
      hasRuntimeClaimsInspected: inspectedClaimCategories.length > 0,
      ordinaryLanguagePreserved: true,
      inspectedClaimCategories,
      discrepancies: [],
      correctionNotice: null,
      validatedText: originalText
    };
  }

  const bulletLines = discrepancies.map(
    (d) => `- [${d.category}] Claimed "${d.claimExcerpt}" -> Live runtime record: ${d.actualRuntimeFact}`
  );
  const correctionNotice = `[Runtime Verification Notice — Unverified runtime claims flagged; ordinary prose preserved]\n${bulletLines.join(
    '\n'
  )}`;

  return {
    status: 'discrepancy_corrected',
    hasRuntimeClaimsInspected: true,
    ordinaryLanguagePreserved: true,
    inspectedClaimCategories,
    discrepancies,
    correctionNotice,
    validatedText: `${originalText}\n\n${correctionNotice}`
  };
}

export interface ToolOutcomeVerificationInput {
  toolName: string;
  args?: Record<string, unknown>;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface ToolOutcomeVerificationResult {
  verified: boolean;
  status: 'verified' | 'unverified' | 'failed' | 'blocked';
  failureReason?: string;
  missingEvidence?: string[];
  uncertainty?: string;
  recoveryStatus: 'none' | 'awaiting_repair' | 'awaiting_user_direction';
  evidenceSummary: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isHttpUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(trimmed);
}

/**
 * Verifies structured tool execution outputs against concrete evidence before
 * allowing receipts or operational outcomes to be recorded as verified success.
 */
export function verifyToolOutcome(input: ToolOutcomeVerificationInput): ToolOutcomeVerificationResult {
  const tool = String(input.toolName || '').trim();
  const args = input.args || {};

  if (!input.success) {
    const errText = String(input.error || 'Tool execution failed').trim();
    const isBlocked = /^(?:POLICY_DENIED|APPROVAL_REQUIRED|JUDGMENT_|SSRF|FORBIDDEN)/i.test(errText);
    const needsUser = /GMAIL_AUTH_REQUIRED|GMAIL_AUTH_EXPIRED|UNCONFIGURED_SMS_PROVIDER|TELEGRAM_NOT_CONFIGURED|ANDROID_COMPANION_NOT_PAIRED|INVALID_ARGUMENTS|APPROVAL_REQUIRED/i.test(
      errText
    );
    return {
      verified: false,
      status: isBlocked ? 'blocked' : 'failed',
      failureReason: errText.slice(0, 240),
      recoveryStatus: needsUser ? 'awaiting_user_direction' : 'awaiting_repair',
      evidenceSummary: `${tool} returned ${isBlocked ? 'blocked' : 'failed'}: ${errText.slice(0, 140)}`
    };
  }

  const data = asRecord(input.data);
  const missing: string[] = [];

  if (tool === 'larua_web_search') {
    const results = Array.isArray(data?.results) ? data.results : [];
    const validSources = results.filter((r) => {
      const rec = asRecord(r);
      return Boolean(rec && isHttpUrl(rec.url) && (typeof rec.title === 'string' || typeof rec.snippet === 'string'));
    });
    if (results.length === 0) missing.push('non-empty results array');
    if (validSources.length === 0) missing.push('at least one result with a valid http(s) url and title/snippet');
    if (missing.length > 0) {
      return {
        verified: false,
        status: 'unverified',
        failureReason: `Web search returned success without verifiable evidence (${missing.join('; ')})`,
        missingEvidence: missing,
        uncertainty: 'Search output could not be corroborated against live source URLs.',
        recoveryStatus: 'awaiting_repair',
        evidenceSummary: `Unverified web search (${results.length} raw results, ${validSources.length} valid source URLs)`
      };
    }
    return {
      verified: true,
      status: 'verified',
      recoveryStatus: 'none',
      evidenceSummary: `Verified web search (${validSources.length} sourced result(s))`
    };
  }

  if (tool === 'larua_web_browse') {
    const urlOk = isHttpUrl(data?.url);
    const contentText =
      typeof data?.content === 'string'
        ? data.content.trim()
        : typeof data?.text === 'string'
        ? data.text.trim()
        : typeof data?.excerpt === 'string'
        ? data.excerpt.trim()
        : '';
    const contentLen = typeof data?.contentLength === 'number' ? data.contentLength : contentText.length;
    if (!urlOk) missing.push('resolved http(s) url');
    if (contentLen <= 0 && !contentText) missing.push('non-empty extracted page content');
    if (missing.length > 0) {
      return {
        verified: false,
        status: 'unverified',
        failureReason: `Web browse lacked verifiable page evidence (${missing.join('; ')})`,
        missingEvidence: missing,
        uncertainty: 'Remote page response did not prove readable extracted text.',
        recoveryStatus: 'awaiting_repair',
        evidenceSummary: `Unverified web browse (${missing.join(', ')})`
      };
    }
    return {
      verified: true,
      status: 'verified',
      recoveryStatus: 'none',
      evidenceSummary: `Verified web browse (${contentLen} chars from ${String(data?.url).slice(0, 80)})`
    };
  }

  if (tool === 'larua_web_research') {
    const citations = Array.isArray(data?.citations)
      ? data.citations.filter((c) => isHttpUrl(asRecord(c)?.url))
      : [];
    const browsedPages = typeof data?.browsedPagesCount === 'number' ? data.browsedPagesCount : 0;
    const synthesis =
      typeof data?.synthesis === 'string'
        ? data.synthesis.trim()
        : typeof data?.summary === 'string'
        ? data.summary.trim()
        : '';
    if (citations.length === 0) missing.push('at least one cited http(s) source');
    if (browsedPages <= 0 && !synthesis) missing.push('browsed page evidence or non-empty synthesis');
    if (missing.length > 0) {
      return {
        verified: false,
        status: 'unverified',
        failureReason: `Web research lacked verifiable source synthesis (${missing.join('; ')})`,
        missingEvidence: missing,
        uncertainty: 'Research synthesis was not backed by corroborated browsed pages.',
        recoveryStatus: 'awaiting_repair',
        evidenceSummary: `Unverified web research (${citations.length} citations, ${browsedPages} browsed pages)`
      };
    }
    return {
      verified: true,
      status: 'verified',
      recoveryStatus: 'none',
      evidenceSummary: `Verified web research (${citations.length} source(s), ${browsedPages} browsed page(s))`
    };
  }

  if (tool === 'larua_inspect_file') {
    const contentText =
      typeof data?.content === 'string'
        ? data.content
        : typeof data?.preview === 'string'
        ? data.preview
        : typeof data?.text === 'string'
        ? data.text
        : '';
    const pages = typeof data?.pages === 'number' ? data.pages : typeof data?.pageCount === 'number' ? data.pageCount : 0;
    const lines = typeof data?.lineCount === 'number' ? data.lineCount : typeof data?.totalLines === 'number' ? data.totalLines : 0;
    const hasDirectoryEntries = Array.isArray(data?.entries) || Array.isArray(data?.files);
    if (!contentText.trim() && pages <= 0 && lines <= 0 && !hasDirectoryEntries) {
      missing.push('non-empty extracted file content or readable metadata');
      return {
        verified: false,
        status: 'unverified',
        failureReason: 'File inspection returned success without readable content or metadata',
        missingEvidence: missing,
        uncertainty: 'Could not confirm the file contained readable bytes/pages.',
        recoveryStatus: 'awaiting_repair',
        evidenceSummary: 'Unverified file read (empty output)'
      };
    }
    return {
      verified: true,
      status: 'verified',
      recoveryStatus: 'none',
      evidenceSummary: `Verified file inspection (${contentText.length || lines || pages} readable units)`
    };
  }

  if (tool === 'larua_write_file') {
    const hasPath = typeof data?.path === 'string' && data.path.trim().length > 0;
    const hasBytes = typeof data?.bytesWritten === 'number' && data.bytesWritten >= 0;
    const hasHash = typeof data?.newSha256 === 'string' && data.newSha256.trim().length >= 8;
    if (!hasPath) missing.push('written path');
    if (!hasBytes && !hasHash) missing.push('bytesWritten or newSha256 proof');
    if (missing.length > 0) {
      return {
        verified: false,
        status: 'unverified',
        failureReason: `Workspace write lacked mutation proof (${missing.join('; ')})`,
        missingEvidence: missing,
        uncertainty: 'File mutation was not confirmed with written path and byte/hash evidence.',
        recoveryStatus: 'awaiting_repair',
        evidenceSummary: `Unverified file write (${missing.join(', ')})`
      };
    }
    return {
      verified: true,
      status: 'verified',
      recoveryStatus: 'none',
      evidenceSummary: `Verified file write (${String(data?.path)}, ${String(data?.bytesWritten ?? '?')} bytes)`
    };
  }

  if (tool === 'larua_record_memory') {
    const nestedRecord = asRecord(data?.entry) || asRecord(data?.memory) || asRecord(data?.record);
    const hasId =
      (typeof data?.id === 'string' && data.id.trim().length > 0) ||
      (typeof nestedRecord?.id === 'string' && nestedRecord.id.trim().length > 0);
    const hasKey =
      (typeof data?.key === 'string' && data.key.trim().length > 0) ||
      (typeof nestedRecord?.key === 'string' && nestedRecord.key.trim().length > 0);
    const hasAction = typeof data?.action === 'string' && data.action.trim().length > 0;
    const innerOk = data?.success !== false;
    if (!innerOk) missing.push('inner persistence success=true');
    if (!hasId && !hasKey && !hasAction) missing.push('persisted memory id, key, or action');
    if (missing.length > 0) {
      return {
        verified: false,
        status: 'unverified',
        failureReason: `Memory write lacked persistence confirmation (${missing.join('; ')})`,
        missingEvidence: missing,
        uncertainty: 'Could not verify the memory entry was written to persistent storage.',
        recoveryStatus: 'awaiting_repair',
        evidenceSummary: `Unverified memory write (${missing.join(', ')})`
      };
    }
    return {
      verified: true,
      status: 'verified',
      recoveryStatus: 'none',
      evidenceSummary: `Verified memory write (${String(nestedRecord?.key || data?.key || data?.action || 'recorded')})`
    };
  }

  if (tool === 'larua_create_reminder') {
    const reminder = asRecord(data?.reminder);
    const hasId = typeof reminder?.id === 'string' && reminder.id.trim().length > 0;
    const hasDue = typeof reminder?.dueAt === 'string' && !Number.isNaN(Date.parse(reminder.dueAt));
    if (!hasId) missing.push('reminder.id');
    if (!hasDue) missing.push('valid reminder.dueAt timestamp');
    if (missing.length > 0) {
      return {
        verified: false,
        status: 'unverified',
        failureReason: `Reminder creation lacked persisted schedule proof (${missing.join('; ')})`,
        missingEvidence: missing,
        uncertainty: 'Reminder record could not be confirmed with an ID and due timestamp.',
        recoveryStatus: 'awaiting_repair',
        evidenceSummary: `Unverified reminder creation (${missing.join(', ')})`
      };
    }
    return {
      verified: true,
      status: 'verified',
      recoveryStatus: 'none',
      evidenceSummary: `Verified reminder creation (${String(reminder?.id)})`
    };
  }

  const isOutboundSend =
    (tool === 'larua_email_manage' && (args.action === 'send' || args.action === 'reply')) ||
    (tool === 'larua_sms_manage' && args.action === 'send') ||
    (tool === 'larua_telegram_manage' && args.action === 'send') ||
    tool === 'larua_telegram_send';

  if (isOutboundSend) {
    const msgId =
      typeof data?.messageId === 'string' && data.messageId.trim()
        ? data.messageId.trim()
        : typeof data?.id === 'string' && data.id.trim()
        ? data.id.trim()
        : typeof data?.messageSid === 'string' && data.messageSid.trim()
        ? data.messageSid.trim()
        : typeof asRecord(data?.message)?.id === 'string'
        ? String(asRecord(data?.message)?.id)
        : '';
    const statusText = String(data?.deliveryStatus || data?.status || '').toLowerCase();
    if (!msgId && !statusText) {
      return {
        verified: false,
        status: 'unverified',
        failureReason: `Outbound send (${tool}) returned success without provider receipt ID or delivery status`,
        missingEvidence: ['provider messageId/messageSid or explicit deliveryStatus'],
        uncertainty: 'Cannot confirm the external provider accepted the message.',
        recoveryStatus: 'awaiting_repair',
        evidenceSummary: `Unverified outbound send via ${tool}`
      };
    }
    const uncertainDelivery = /queued|pending|accepted|provider_accepted|dispatched/i.test(statusText);
    return {
      verified: true,
      status: 'verified',
      ...(uncertainDelivery
        ? { uncertainty: `Provider accepted message (${statusText}); end-recipient delivery is not yet confirmed.` }
        : {}),
      recoveryStatus: 'none',
      evidenceSummary: `Verified outbound dispatch via ${tool}${msgId ? ` (${msgId})` : ''}${statusText ? ` [${statusText}]` : ''}`
    };
  }

  return {
    verified: true,
    status: 'verified',
    recoveryStatus: 'none',
    evidenceSummary: `${tool} returned success`
  };
}

