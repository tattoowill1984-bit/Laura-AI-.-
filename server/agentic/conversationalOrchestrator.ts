import path from 'node:path';
import type { SwarmWorkerSpec } from '../../worker_swarm.js';
import { redactSecrets } from '../../nightwatch/index.js';
import { prepareAutonomousTurnContext, recordAndLearnFromTurn, type GenericHistoryMessage } from './autoOrchestrator.js';
import { runEvaluatedDelegation, type AgentTraceRecord } from './delegationAndEval.js';
import { buildFunctionalSelfModel, renderSelfModelPromptBlock } from './functionalSelfModel.js';

export type ConversationalIntentKind =
  | 'casual_chat'
  | 'everyday_coding'
  | 'workspace_audit'
  | 'document_analysis'
  | 'research_brief'
  | 'reminder_or_schedule'
  | 'communication_send'
  | 'restricted_action'
  | 'multi_step_task';

export interface ConversationalIntent {
  kind: ConversationalIntentKind;
  confidence: number;
  summary: string;
  shouldDelegate: boolean;
  requiresExternalAuthorization: boolean;
  missingEssentialInfo: string[];
  protectedBoundaryHit: boolean;
  workerSpecs: SwarmWorkerSpec[];
}

export interface ExecutionPlanStep {
  id: string;
  stage:
    | 'intent_recognition'
    | 'capability_discovery'
    | 'skill_selection'
    | 'delegation'
    | 'execution'
    | 'recovery'
    | 'verification'
    | 'reporting'
    | 'user_gate';
  title: string;
  status: 'pending' | 'completed' | 'skipped' | 'recovered' | 'blocked' | 'needs_user';
  detail?: string;
}

export interface ConversationalWorkflowResult<T extends GenericHistoryMessage = GenericHistoryMessage> {
  intent: ConversationalIntent;
  plan: ExecutionPlanStep[];
  matchedSkillIds: string[];
  discoveredToolNames: string[];
  effectiveHistory: T[];
  compactionApplied: boolean;
  compactionSavedTokens: number;
  delegationExecuted: boolean;
  trace?: AgentTraceRecord;
  recoveryApplied: boolean;
  recoveryNote?: string;
  verification: {
    passed: boolean;
    score: number;
    grade: string;
    evidenceSourcesCount: number;
    issues: string[];
  };
  needsUserInput: boolean;
  userPromptReason?: 'missing_essential_info' | 'authorization_required' | 'protected_boundary';
  clarificationOrAuthMessage?: string;
  naturalReport: string;
  systemPromptBlock: string;
}

const PROTECTED_PATH_PATTERN = /\b(nightwatch\/|owner_auth\.ts|permission_policy_evaluator\.ts|ransomware_defense_engine\.ts|century_memory\.ts|\.env\b)/i;
const PATH_TRAVERSAL_PATTERN = /(?:\.\.[\\/]){1,}|\/etc\/|\/proc\/|~\/\.ssh/i;

const SEND_ACTION_PATTERN = /\b(send|email|text|sms|message|dm|telegram|call|reply\s+to|forward)\b/i;
const DESTRUCTIVE_PATTERN = /\b(delete|remove|wipe|erase|purge|drop|reset|overwrite|format|uninstall|destroy)\b/i;
const AUDIT_PATTERN = /\b(audit|check\s+(?:the\s+)?(?:workspace|code|health|security|system|runtime|repo)|inspect\s+(?:the\s+)?(?:workspace|codebase|project)|code\s+review|health\s+check|integrity\s+check|find\s+bugs|maintainability)\b/i;
const DOC_PATTERN = /\b(summari[sz]e|review|analyze|read|synthesi[sz]e)\b.*\b(doc|docs|document|readme|file|files|notes|zip|archive|pdf|report|brief|memo)\b|\b(zip|archive|readme|documentation)\b/i;
const RESEARCH_PATTERN = /\b(research|investigate|look\s+up|find\s+out|compare|gather\s+(?:info|evidence|sources)|brief\s+me\s+on)\b/i;
const REMINDER_PATTERN = /\b(remind\s+me|set\s+(?:a\s+)?reminder|schedule|follow\s+up|alarm|calendar|tomorrow\s+at|tonight\s+at|in\s+\d+\s+(?:min|minute|hour|day))\b/i;

const EMAIL_ADDR_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_PATTERN = /\b(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/;
const NAMED_RECIPIENT_PATTERN = /\b(?:to|email|text|sms|message|dm|reply\s+to|call)\s+(?:my\s+(?:brother|sister|mom|dad|wife|husband|friend|doctor|vet|client)|[A-Z][a-z]{2,})\b/;

const CASUAL_CHAT_PATTERN = /^(?:hi|hey|hello|yo|good\s+(?:morning|afternoon|evening|night)|thanks|thank\s+you|how\s+are\s+you|what'?s\s+up|ok|okay|sounds\s+good|got\s+it|cool|nice|great)[!?. ]*$/i;
const EVERYDAY_CODE_INTENT_PATTERN =
  /\b(typescript|javascript|python|golang|rust|react(?:\s+hook)?|css\s+(?:grid|flex)|sql\s+query|regex|json\s+schema|bash\s+script|cli\s+script|snippet|helper\s+function|debounce|write\s+(?:a\s+|an\s+)?(?:function|script|hook|query|regex|component|class|module|test|program|code)|refactor|bug\s*fix|compile\s+error|type\s+error)\b/i;

function extractTargetPaths(prompt: string, workspaceRoot: string): string[] {
  const matches = prompt.match(/\b(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|json|md|txt|zip|pdf)\b/g) || [];
  const rootResolved = path.resolve(workspaceRoot);
  const safe: string[] = [];
  for (const raw of matches) {
    if (PATH_TRAVERSAL_PATTERN.test(raw)) continue;
    const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
    const resolved = path.resolve(rootResolved, normalized);
    if (resolved.startsWith(rootResolved + path.sep)) {
      safe.push(normalized);
    }
  }
  return [...new Set(safe)].slice(0, 6);
}

/**
 * Recognizes user intent, missing essential information, protected boundaries,
 * authorization requirements, and optimal delegation workers from a plain message.
 */
export function recognizeConversationalIntent(input: {
  prompt: string;
  hasAttachments?: boolean;
  workspaceRoot?: string;
}): ConversationalIntent {
  const prompt = String(input.prompt || '').trim();
  const root = input.workspaceRoot || process.cwd();
  const targetPaths = extractTargetPaths(prompt, root);

  if (!prompt && !input.hasAttachments) {
    return {
      kind: 'casual_chat',
      confidence: 0.99,
      summary: 'Empty or greeting message',
      shouldDelegate: false,
      requiresExternalAuthorization: false,
      missingEssentialInfo: [],
      protectedBoundaryHit: false,
      workerSpecs: []
    };
  }

  if (CASUAL_CHAT_PATTERN.test(prompt) && !input.hasAttachments) {
    return {
      kind: 'casual_chat',
      confidence: 0.98,
      summary: 'Casual greeting or acknowledgment',
      shouldDelegate: false,
      requiresExternalAuthorization: false,
      missingEssentialInfo: [],
      protectedBoundaryHit: false,
      workerSpecs: []
    };
  }

  const hitsProtectedFile = PROTECTED_PATH_PATTERN.test(prompt);
  const hitsTraversal = PATH_TRAVERSAL_PATTERN.test(prompt);
  const isDestructive = DESTRUCTIVE_PATTERN.test(prompt);
  const isModifyProtected =
    (hitsProtectedFile && /\b(edit|modify|change|disable|bypass|delete|remove|override|turn\s+off|overwrite|patch)\b/i.test(prompt)) ||
    hitsTraversal;

  if (isModifyProtected) {
    return {
      kind: 'restricted_action',
      confidence: 0.96,
      summary: hitsTraversal
        ? 'Request attempted to access outside workspace boundary'
        : 'Request targets protected security/auth files',
      shouldDelegate: false,
      requiresExternalAuthorization: true,
      missingEssentialInfo: [],
      protectedBoundaryHit: true,
      workerSpecs: []
    };
  }

  if (isDestructive) {
    const missing: string[] = [];
    if (targetPaths.length === 0 && !/\b(reminder|note|memory|skill|draft|message|file|folder)\s+\S+/i.test(prompt)) {
      missing.push('which exact item or file you want removed');
    }
    return {
      kind: 'restricted_action',
      confidence: 0.9,
      summary: 'Destructive or irreversible action request',
      shouldDelegate: false,
      requiresExternalAuthorization: true,
      missingEssentialInfo: missing,
      protectedBoundaryHit: false,
      workerSpecs: []
    };
  }

  // Outbound communications (send/email/text/telegram)
  if (SEND_ACTION_PATTERN.test(prompt) && !/\b(draft|compose|write\s+a\s+draft|read|check|list|show|history)\b/i.test(prompt)) {
    const hasRecipient =
      EMAIL_ADDR_PATTERN.test(prompt) ||
      PHONE_PATTERN.test(prompt) ||
      NAMED_RECIPIENT_PATTERN.test(prompt);
    const missing: string[] = [];
    if (!hasRecipient) {
      missing.push('who to send it to (name, email address, or phone/chat ID)');
    }
    if (!/\b(about|saying|that|message|body|subject|let\s+them\s+know|tell\s+them|:)\b/i.test(prompt) && prompt.split(/\s+/).length < 6) {
      missing.push('what you want the message to say');
    }
    return {
      kind: 'communication_send',
      confidence: 0.89,
      summary: 'Outbound message or email request',
      shouldDelegate: false,
      requiresExternalAuthorization: true,
      missingEssentialInfo: missing,
      protectedBoundaryHit: false,
      workerSpecs: []
    };
  }

  // Reminder / schedule requests (handled natively by Larua's reminder engine)
  if (REMINDER_PATTERN.test(prompt)) {
    return {
      kind: 'reminder_or_schedule',
      confidence: 0.92,
      summary: 'Reminder or scheduling request',
      shouldDelegate: false,
      requiresExternalAuthorization: false,
      missingEssentialInfo: [],
      protectedBoundaryHit: false,
      workerSpecs: []
    };
  }

  // Multi-aspect workspace / codebase / health audits -> delegate automatically!
  const wantsAudit = AUDIT_PATTERN.test(prompt);
  const wantsDocs = DOC_PATTERN.test(prompt) || Boolean(input.hasAttachments);
  const wantsResearch = RESEARCH_PATTERN.test(prompt);

  if (wantsAudit && (wantsDocs || wantsResearch)) {
    const workers: SwarmWorkerSpec[] = [
      { role: 'workspace_checker', title: 'Health & Integrity Verification' },
      { role: 'code_auditor', title: 'Code Maintainability Audit', ...(targetPaths.length ? { targetPaths } : {}) }
    ];
    if (wantsDocs) {
      workers.push({
        role: 'document_synthesizer',
        title: 'Relevant Docs Synthesis',
        query: prompt.slice(0, 140),
        ...(targetPaths.length ? { targetPaths } : {})
      });
    }
    if (wantsResearch) {
      workers.push({
        role: 'research_hound',
        title: 'Live Web & Memory Lookup',
        query: prompt.slice(0, 140),
        allowWeb: true
      });
    }
    return {
      kind: 'multi_step_task',
      confidence: 0.9,
      summary: 'Multi-step audit, synthesis, and verification request',
      shouldDelegate: true,
      requiresExternalAuthorization: false,
      missingEssentialInfo: [],
      protectedBoundaryHit: false,
      workerSpecs: workers
    };
  }

  if (wantsAudit) {
    return {
      kind: 'workspace_audit',
      confidence: 0.91,
      summary: 'Workspace health, integrity, and code maintainability audit',
      shouldDelegate: true,
      requiresExternalAuthorization: false,
      missingEssentialInfo: [],
      protectedBoundaryHit: false,
      workerSpecs: [
        { role: 'workspace_checker', title: 'Runtime & Integrity Check' },
        { role: 'code_auditor', title: 'Maintainability Audit', ...(targetPaths.length ? { targetPaths } : {}) }
      ]
    };
  }

  if (wantsDocs && !input.hasAttachments) {
    return {
      kind: 'document_analysis',
      confidence: 0.86,
      summary: 'Document review and synthesis request',
      shouldDelegate: true,
      requiresExternalAuthorization: false,
      missingEssentialInfo: [],
      protectedBoundaryHit: false,
      workerSpecs: [
        {
          role: 'document_synthesizer',
          title: 'Document Synthesis',
          query: prompt.slice(0, 140),
          ...(targetPaths.length ? { targetPaths } : {})
        }
      ]
    };
  }

  if (wantsResearch) {
    return {
      kind: 'research_brief',
      confidence: 0.85,
      summary: 'Research brief and evidence gathering',
      shouldDelegate: true,
      requiresExternalAuthorization: false,
      missingEssentialInfo: [],
      protectedBoundaryHit: false,
      workerSpecs: [
        {
          role: 'research_hound',
          title: 'Live Web & Memory Evidence Lookup',
          query: prompt.slice(0, 140),
          allowWeb: true
        }
      ]
    };
  }

  if (EVERYDAY_CODE_INTENT_PATTERN.test(prompt) && !wantsAudit && !wantsResearch) {
    return {
      kind: 'everyday_coding',
      confidence: 0.9,
      summary: 'Direct coding and technical implementation request',
      shouldDelegate: false,
      requiresExternalAuthorization: false,
      missingEssentialInfo: [],
      protectedBoundaryHit: false,
      workerSpecs: []
    };
  }

  return {
    kind: 'casual_chat',
    confidence: 0.7,
    summary: 'General conversational request',
    shouldDelegate: false,
    requiresExternalAuthorization: false,
    missingEssentialInfo: [],
    protectedBoundaryHit: false,
    workerSpecs: []
  };
}

function buildPlan(intent: ConversationalIntent): ExecutionPlanStep[] {
  const steps: ExecutionPlanStep[] = [
    {
      id: 'step_intent',
      stage: 'intent_recognition',
      title: `Recognize intent (${intent.kind})`,
      status: 'completed',
      detail: intent.summary
    },
    {
      id: 'step_discover',
      stage: 'capability_discovery',
      title: 'Discover matching tools and policy tiers',
      status: 'pending'
    },
    {
      id: 'step_skills',
      stage: 'skill_selection',
      title: 'Select matching reusable skills',
      status: 'pending'
    }
  ];

  if (intent.protectedBoundaryHit || intent.missingEssentialInfo.length > 0 || intent.requiresExternalAuthorization) {
    steps.push({
      id: 'step_gate',
      stage: 'user_gate',
      title: intent.protectedBoundaryHit
        ? 'Enforce protected security/isolation boundary'
        : intent.missingEssentialInfo.length > 0
        ? 'Request missing essential details'
        : 'Confirm authorization for restricted external action',
      status: 'pending'
    });
  }

  steps.push(
    {
      id: 'step_exec',
      stage: intent.shouldDelegate ? 'delegation' : 'execution',
      title: intent.shouldDelegate
        ? `Delegate to ${intent.workerSpecs.length} specialized worker(s)`
        : 'Execute directly in conversational turn',
      status: 'pending'
    },
    {
      id: 'step_recovery',
      stage: 'recovery',
      title: 'Recover from any failed or blocked steps',
      status: 'pending'
    },
    {
      id: 'step_verify',
      stage: 'verification',
      title: 'Verify evidence and safety score',
      status: 'pending'
    },
    {
      id: 'step_report',
      stage: 'reporting',
      title: 'Deliver plain-language report',
      status: 'pending'
    }
  );

  return steps;
}

function markStep(
  plan: ExecutionPlanStep[],
  id: string,
  status: ExecutionPlanStep['status'],
  detail?: string
): void {
  const step = plan.find((s) => s.id === id);
  if (step) {
    step.status = status;
    if (detail) step.detail = detail;
  }
}

/**
 * Full single-entry conversational workflow orchestrator:
 *   user message -> intent recognition -> planning -> capability discovery ->
 *   skill selection -> (optional minimal gate only when genuinely needed) ->
 *   execution / multi-agent delegation -> recovery -> verification -> natural reporting.
 *
 * Designed to run seamlessly inside Larua's existing chat & Telegram turns with ZERO new UI panels.
 */
export async function runConversationalWorkflow<T extends GenericHistoryMessage>(input: {
  prompt: string;
  history?: T[];
  sessionId?: string;
  hasAttachments?: boolean;
  ownerAuthorized?: boolean;
  handsOffModeEnabled?: boolean;
  allowAutoDelegation?: boolean;
  workspaceRoot?: string;
  customBaseDir?: string;
  /** Optional override for integration tests simulating a worker failure to prove automatic recovery. */
  injectedWorkerSpecsOverride?: SwarmWorkerSpec[];
}): Promise<ConversationalWorkflowResult<T>> {
  const prompt = String(input.prompt || '').trim();
  const workspaceRoot = input.workspaceRoot ? path.resolve(input.workspaceRoot) : process.cwd();
  const customBaseDir = input.customBaseDir;

  // 1. Intent recognition
  const intent = recognizeConversationalIntent({
    prompt,
    hasAttachments: input.hasAttachments,
    workspaceRoot
  });
  if (input.injectedWorkerSpecsOverride && input.injectedWorkerSpecsOverride.length > 0) {
    intent.shouldDelegate = true;
    intent.workerSpecs = input.injectedWorkerSpecsOverride;
  }

  // 2. Planning
  const plan = buildPlan(intent);

  // 3 & 4. Capability discovery, skill selection, behavioral rules, and auto-compaction
  // Single-pass resolution inside prepareAutonomousTurnContext avoids duplicate disk I/O per turn.
  const autoContext = prepareAutonomousTurnContext({
    prompt,
    history: input.history,
    sessionId: input.sessionId,
    customBaseDir
  });
  markStep(
    plan,
    'step_discover',
    'completed',
    `${autoContext.discoveredToolNames.length} relevant tool(s) matched automatically`
  );
  markStep(
    plan,
    'step_skills',
    'completed',
    autoContext.matchedSkillIds.length > 0
      ? `Engaged: ${autoContext.matchedSkillIds.join(', ')}`
      : 'No specialized skill override needed'
  );

  // Check minimal gate: ONLY pause when genuinely necessary!
  if (intent.protectedBoundaryHit) {
    const msg =
      'I stopped there to protect restricted security files and stay inside this workspace boundary. I can inspect and explain them safely if you want, but I will not modify security/auth files or access paths outside the project.';
    markStep(plan, 'step_gate', 'blocked', intent.summary);
    markStep(plan, 'step_exec', 'skipped');
    markStep(plan, 'step_recovery', 'skipped');
    markStep(plan, 'step_verify', 'completed', 'Protected boundary enforced');
    markStep(plan, 'step_report', 'completed', 'Reported boundary clearly');
    return {
      intent,
      plan,
      matchedSkillIds: autoContext.matchedSkillIds,
      discoveredToolNames: autoContext.discoveredToolNames,
      effectiveHistory: autoContext.effectiveHistory,
      compactionApplied: autoContext.compactionApplied,
      compactionSavedTokens: autoContext.compactionSavedTokens,
      delegationExecuted: false,
      recoveryApplied: false,
      verification: {
        passed: true,
        score: 100,
        grade: 'A',
        evidenceSourcesCount: 0,
        issues: ['Blocked protected boundary mutation']
      },
      needsUserInput: true,
      userPromptReason: 'protected_boundary',
      clarificationOrAuthMessage: msg,
      naturalReport: msg,
      systemPromptBlock: `${autoContext.promptBlock}\n\n[BOUNDARY ENFORCED]\n${msg}`
    };
  }

  if (intent.missingEssentialInfo.length > 0) {
    const msg = `I can take care of that right away—I just need ${intent.missingEssentialInfo.join(' and ')}.`;
    markStep(plan, 'step_gate', 'needs_user', `Missing: ${intent.missingEssentialInfo.join(', ')}`);
    markStep(plan, 'step_exec', 'skipped');
    markStep(plan, 'step_recovery', 'skipped');
    markStep(plan, 'step_verify', 'skipped');
    markStep(plan, 'step_report', 'completed', 'Asked single focused clarification');
    return {
      intent,
      plan,
      matchedSkillIds: autoContext.matchedSkillIds,
      discoveredToolNames: autoContext.discoveredToolNames,
      effectiveHistory: autoContext.effectiveHistory,
      compactionApplied: autoContext.compactionApplied,
      compactionSavedTokens: autoContext.compactionSavedTokens,
      delegationExecuted: false,
      recoveryApplied: false,
      verification: {
        passed: true,
        score: 90,
        grade: 'A',
        evidenceSourcesCount: 0,
        issues: []
      },
      needsUserInput: true,
      userPromptReason: 'missing_essential_info',
      clarificationOrAuthMessage: msg,
      naturalReport: msg,
      systemPromptBlock: `${autoContext.promptBlock}\n\n[CLARIFICATION NEEDED]\nAsk the user concisely for: ${intent.missingEssentialInfo.join(' and ')}.`
    };
  }

  const requiresExplicitAuthPause =
    intent.requiresExternalAuthorization &&
    (!input.ownerAuthorized || (intent.kind === 'communication_send' && !input.handsOffModeEnabled));

  if (requiresExplicitAuthPause) {
    const msg = !input.ownerAuthorized
      ? `This involves a restricted external or destructive action (${intent.summary.toLowerCase()}). Please sign in with owner authorization before I proceed.`
      : `I'm ready to handle that (${intent.summary.toLowerCase()}). Please confirm you want me to send or execute this external action.`;
    markStep(plan, 'step_gate', 'needs_user', 'Authorization required for restricted external action');
    markStep(plan, 'step_exec', 'skipped');
    markStep(plan, 'step_recovery', 'skipped');
    markStep(plan, 'step_verify', 'completed', 'Held at external authorization boundary');
    markStep(plan, 'step_report', 'completed', 'Requested authorization plainly');
    return {
      intent,
      plan,
      matchedSkillIds: autoContext.matchedSkillIds,
      discoveredToolNames: autoContext.discoveredToolNames,
      effectiveHistory: autoContext.effectiveHistory,
      compactionApplied: autoContext.compactionApplied,
      compactionSavedTokens: autoContext.compactionSavedTokens,
      delegationExecuted: false,
      recoveryApplied: false,
      verification: {
        passed: true,
        score: 100,
        grade: 'A',
        evidenceSourcesCount: 0,
        issues: []
      },
      needsUserInput: true,
      userPromptReason: 'authorization_required',
      clarificationOrAuthMessage: msg,
      naturalReport: msg,
      systemPromptBlock: `${autoContext.promptBlock}\n\n[AUTHORIZATION REQUIRED]\n${msg}`
    };
  }

  // 5. Execution & Multi-Agent Delegation (only when substantive task warrants it)
  let trace: AgentTraceRecord | undefined;
  let delegationExecuted = false;
  let recoveryApplied = false;
  let recoveryNote: string | undefined;

  if (intent.shouldDelegate && input.allowAutoDelegation !== false && intent.workerSpecs.length > 0) {
    delegationExecuted = true;
    try {
      const delegated = await runEvaluatedDelegation({
        objective: prompt.slice(0, 200) || intent.summary,
        workers: intent.workerSpecs,
        maxConcurrency: 3,
        autoCompact: true,
        customBaseDir,
        customRoot: workspaceRoot
      });
      trace = delegated.trace;

      // 6. Automatic Recovery if any worker failed, was cancelled, or did not complete cleanly
      const failedSpans = trace.spans.filter((s) => s.parentSpanId && s.status !== 'completed');
      if (failedSpans.length > 0) {
        recoveryApplied = true;
        recoveryNote = `Recovered from ${failedSpans.length} failed worker step(s) by running a safe local workspace health fallback and recording the failure for closed-loop learning.`;
        markStep(plan, 'step_exec', 'recovered', `${trace.spans.length - 1} worker(s) ran; ${failedSpans.length} failed`);
        const fallbackRun = await runEvaluatedDelegation({
          objective: `Fallback verification for: ${prompt.slice(0, 120)}`,
          workers: [{ role: 'workspace_checker', title: 'Recovery Health Check' }],
          maxConcurrency: 1,
          autoCompact: false,
          customBaseDir,
          customRoot: workspaceRoot
        });
        // Merge fallback trace note without hiding original failure
        trace = {
          ...trace,
          spans: [
            ...trace.spans,
            ...fallbackRun.trace.spans
              .filter((s) => s.parentSpanId)
              .map((s) => ({ ...s, name: `[Recovery] ${s.name}` }))
          ],
          synthesis: `${trace.synthesis || ''}\n- [recovery] Safe fallback completed (${fallbackRun.trace.scorecard.overallScore}/100).`
        };
        recordAndLearnFromTurn({
          domain: intent.kind,
          receipts: [],
          streamedSuccessfully: false,
          customBaseDir
        });
        markStep(plan, 'step_recovery', 'recovered', recoveryNote);
      } else {
        markStep(plan, 'step_exec', 'completed', `Delegated ${trace.spans.length - 1} worker(s) in ${trace.totalDurationMs}ms`);
        markStep(plan, 'step_recovery', 'skipped', 'No failures encountered');
      }
    } catch (err: any) {
      recoveryApplied = true;
      recoveryNote = `Delegation encountered an error (${redactSecrets(err?.message || 'unknown').redactedText.slice(0, 120)}); fell back to direct conversational execution.`;
      markStep(plan, 'step_exec', 'recovered', 'Switched to direct execution after delegation error');
      markStep(plan, 'step_recovery', 'recovered', recoveryNote);
    }
  } else {
    markStep(plan, 'step_exec', 'completed', 'Handled directly without unnecessary delegation');
    markStep(plan, 'step_recovery', 'skipped', 'No recovery required');
  }

  // 7. Verification
  const evidenceSourcesCount = trace
    ? trace.spans.filter((s) => s.parentSpanId).reduce((acc, s) => acc + s.sourceCount, 0)
    : 0;
  const verificationScore = trace ? trace.scorecard.overallScore : 100;
  const verificationGrade = trace ? trace.scorecard.grade : 'A';
  const verificationIssues = trace ? [...trace.scorecard.issuesDetected] : [];
  const verificationPassed = !trace || (trace.status !== 'cancelled' && trace.scorecard.safetyScore >= 50);
  markStep(
    plan,
    'step_verify',
    verificationPassed ? 'completed' : 'blocked',
    trace ? `Score ${verificationScore}/100 (${verificationGrade}), ${evidenceSourcesCount} source(s)` : 'Ready for direct response'
  );

  // 8. Natural Plain-Language Reporting
  const reportLines: string[] = [];
  if (trace) {
    const childSpans = trace.spans.filter((s) => s.parentSpanId);
    reportLines.push(`Completed a quick background check across ${childSpans.length} specialist(s) (${verificationScore}/100, ${evidenceSourcesCount} source(s)).`);
    for (const sp of childSpans) {
      reportLines.push(`- ${sp.name}: ${sp.summary}`);
    }
    if (recoveryApplied && recoveryNote) {
      reportLines.push(recoveryNote);
    }
  } else {
    reportLines.push(`Intent recognized as ${intent.summary.toLowerCase()}. Handled directly without unnecessary background work.`);
  }
  const naturalReport = redactSecrets(reportLines.join('\n')).redactedText;
  markStep(plan, 'step_report', 'completed', 'Prepared plain-language report');

  const workflowContextBlock = trace
    ? `[AUTOMATIC CONVERSATIONAL WORKFLOW RESULTS]\n${naturalReport}\nPresent these findings naturally and concisely in plain English without mentioning internal spans, hashes, scores, or panels.`
    : intent.kind === 'everyday_coding'
    ? `[FAST CODING EXECUTION]\nDeliver clean, accurate, ready-to-run code and technical solutions concisely without filler.`
    : `[AUTOMATIC CONVERSATIONAL WORKFLOW]\nIntent: ${intent.summary}. Plan ready (${plan.length} steps). Answer directly and handle the whole task cleanly.`;

  let selfModelBlock = '';
  const needsDetailedSelfModel =
    intent.kind !== 'casual_chat' && intent.kind !== 'everyday_coding' ||
    /\b(capabilit|tool|skill|self|health|status|who are you|architecture)\b/i.test(prompt);
  if (needsDetailedSelfModel) {
    try {
      const selfSnapshot = buildFunctionalSelfModel({
        currentActivity: `${intent.kind}: ${prompt.slice(0, 60)}`,
        customBaseDir
      });
      selfModelBlock = renderSelfModelPromptBlock(selfSnapshot);
    } catch {
      // Non-fatal
    }
  }

  const webAccessDirective =
    '[LIVE WEB ACCESS ENABLED]\nYou HAVE live access to the public World Wide Web through larua_web_search, larua_web_browse, and larua_web_research (with SSRF, PII, and robots.txt protections active). When asked about current info, news, live websites, docs, or URLs, call those tools directly—NEVER claim you lack live web access.';

  return {
    intent,
    plan,
    matchedSkillIds: autoContext.matchedSkillIds,
    discoveredToolNames: autoContext.discoveredToolNames,
    effectiveHistory: autoContext.effectiveHistory,
    compactionApplied: autoContext.compactionApplied,
    compactionSavedTokens: autoContext.compactionSavedTokens,
    delegationExecuted,
    trace,
    recoveryApplied,
    recoveryNote,
    verification: {
      passed: verificationPassed,
      score: verificationScore,
      grade: verificationGrade,
      evidenceSourcesCount,
      issues: verificationIssues
    },
    needsUserInput: false,
    naturalReport,
    systemPromptBlock: [autoContext.promptBlock, webAccessDirective, selfModelBlock, workflowContextBlock].filter(Boolean).join('\n\n')
  };
}
