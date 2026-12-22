import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AuthorizationScope,
  JudgmentActionType,
  PolicyEvaluationResult,
  PolicyTier,
  StandingPermissionPolicy
} from './src/types.js';
import {
  detectFinancialOrLegalCommitment,
  detectSensitiveDisclosure,
  evaluateAssistantActionJudgment
} from './assistant_judgment.js';
import { recordActionReceipt } from './action_receipts.js';
import {
  gateToolPolicyWithNightwatch,
  recordToolPolicyDecisionSignal
} from './nightwatch/integration.js';

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.sovereign_state');
const POLICY_FILENAME = 'standing_policy.json';

const IMMUTABLE_GUARDRAILS = [
  'Outbound email/SMS sends always require explicit exact-parameter approval unless pre-confirmed.',
  'Credential or secret patterns (API keys, passcodes, tokens) are strictly blocked from outbound actions.',
  'Financial transfers and legally binding commitments are blocked from autonomous execution.'
];

const AUTONOMOUS_INTERNAL_TOOLS = new Set([
  'larua_get_health',
  'larua_inspect_file',
  'larua_list_directory',
  'larua_get_diagnostics',
  'larua_search_memory',
  'larua_record_memory',
  'larua_synthesize_task',
  'larua_verify_memory',
  'larua_delete_memory',
  'larua_create_bounded_task',
  'larua_run_bounded_task',
  'larua_web_search',
  'web_search',
  'larua_web_browse',
  'larua_web_research',
  'larua_analyze_image',
  'larua_analyze_page_media',
  'larua_second_opinion',
  'larua_search_tools',
  'larua_create_reminder',
  'larua_list_reminders',
  'larua_manage_reminder',
  'larua_manage_followup',
  'larua_evaluate_judgment',
  'larua_plan_logistics',
  'larua_manage_logistics',
  'larua_get_unified_briefing',
  'larua_coordinate_workflow',
  'larua_manage_list',
  'larua_routine_preferences',
  'larua_proactive_triggers',
  'larua_autonomous_learning',
  'larua_bluetooth_manage',
  'larua_nightwatch_status',
  'larua_nightwatch_investigate',
  'larua_nightwatch_verify_remediation'
]);

const OWNER_AUTHORIZED_WORKSPACE_TOOLS = new Set([
  'larua_write_file',
  'larua_delete_file',
  'larua_move_file',
  'larua_restore_file',
  'larua_run_command',
  'larua_run_worker_swarm',
  'larua_run_sandbox'
]);

export function isDestructiveWorkspaceMutation(toolName: string, toolArgs?: Record<string, any>): boolean {
  if (toolName === 'larua_delete_file') return true;
  if (toolName === 'larua_write_file' && typeof toolArgs?.content === 'string' && toolArgs.content.length === 0) {
    return true;
  }
  if (toolName === 'larua_run_command') {
    const cmd = String(toolArgs?.command || '').trim().toLowerCase();
    return /\b(rm\s+-rf|del\s+\/|format\s+|drop\s+table)\b/i.test(cmd);
  }
  return false;
}

const PROTECTED_CREDENTIAL_OR_POLICY_FILES = new Set([
  '.env',
  'owner_auth.json',
  'owner_sessions.json',
  'bridge_tokens.json',
  'standing_policy.json',
  'telegram_config.json',
  'telegram_state.json',
  'vapid_keys.json',
  '.manifest_key',
  '.nw_hmac_key'
]);

const CRITICAL_OR_SECURITY_WORKSPACE_FILES = new Set([
  'server.ts',
  'owner_auth.ts',
  'larua_control_bridge.ts',
  'autonomous_web_engine.ts',
  'ransomware_defense_engine.ts',
  'llm_connection_manager.ts',
  'second_opinion.ts',
  'package.json',
  'tsconfig.json',
  'vite.config.ts',
  'metadata.json',
  'permission_policy_evaluator.ts',
  'workspace_inspection_policy.ts',
  'assistant_judgment.ts'
]);

function checkSecuritySensitiveMutation(
  toolName: string,
  toolArgs?: Record<string, any>
): { kind: 'none' } | { kind: 'deny'; reason: string } | { kind: 'require_approval'; reason: string; blockingQuestion: string } {
  const fileMutationTools = new Set(['larua_write_file', 'larua_delete_file', 'larua_move_file', 'larua_restore_file']);
  if (fileMutationTools.has(toolName)) {
    const candidateTargets = [
      toolArgs?.path,
      toolArgs?.target,
      toolArgs?.source,
      toolArgs?.destination
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.replace(/\\/g, '/').trim());

    for (const rawTarget of candidateTargets) {
      const lower = rawTarget.toLowerCase();
      const base = path.basename(lower);
      const isTemplateEnv =
        base === '.env.example' ||
        base === '.env.sample' ||
        base === '.env.template' ||
        lower.endsWith('.env.example') ||
        lower.endsWith('.env.sample') ||
        lower.endsWith('.env.template');

      const isActiveEnv = !isTemplateEnv && (base === '.env' || base.startsWith('.env.'));
      const isKeyExt = ['.pem', '.key', '.p12', '.pfx'].some((ext) => base.endsWith(ext));

      if (isActiveEnv || isKeyExt || PROTECTED_CREDENTIAL_OR_POLICY_FILES.has(base)) {
        return {
          kind: 'deny',
          reason: `Immutable guardrail blocked ${toolName} on "${rawTarget}": modifying sensitive credentials or security policy state is prohibited.`
        };
      }

      if (
        CRITICAL_OR_SECURITY_WORKSPACE_FILES.has(base) ||
        lower.startsWith('nightwatch/') ||
        lower.includes('/nightwatch/')
      ) {
        return {
          kind: 'require_approval',
          reason: `Explicit approval (explicitApproval: true) is required to modify critical/security file "${base}".`,
          blockingQuestion: `Approve modifying critical security/system file "${rawTarget}"?`
        };
      }
    }

    if (toolName === 'larua_write_file' && typeof toolArgs?.content === 'string' && toolArgs.content.length === 0) {
      return {
        kind: 'require_approval',
        reason: `Explicit approval (explicitApproval: true) is required for destructive empty-content truncation on "${String(toolArgs?.path || 'file')}".`,
        blockingQuestion: `Approve truncating "${String(toolArgs?.path || 'file')}" to empty content?`
      };
    }
  }

  if (toolName === 'larua_run_command' && isDestructiveWorkspaceMutation(toolName, toolArgs)) {
    return {
      kind: 'require_approval',
      reason: `DISALLOWED_COMMAND: Explicit approval required before executing destructive command "${String(toolArgs?.command || '')}".`,
      blockingQuestion: `Approve destructive command "${String(toolArgs?.command || '')}"?`
    };
  }

  return { kind: 'none' };
}

function doesOutboundMatchAuthorizedScope(
  toolName: string,
  toolArgs?: Record<string, any>,
  scope?: AuthorizationScope
): boolean {
  if (!scope || !scope.allowRoutineOutbound) return false;
  if (Array.isArray(scope.allowedTools) && scope.allowedTools.length > 0 && !scope.allowedTools.includes(toolName)) {
    return false;
  }
  const toolChannel: 'email' | 'sms' | 'telegram' =
    toolName === 'larua_email_manage'
      ? 'email'
      : toolName === 'larua_telegram_manage' || toolName === 'larua_telegram_send' || toolArgs?.provider === 'telegram'
      ? 'telegram'
      : 'sms';

  if (scope.channel) {
    if (scope.channel === 'telegram' && toolChannel !== 'telegram') return false;
    if (scope.channel === 'email' && toolChannel !== 'email') return false;
    if (scope.channel === 'sms' && toolChannel !== 'sms' && toolChannel !== 'telegram') return false;
  }

  if (scope.recipient && scope.recipient.trim()) {
    const allowedRecipient = scope.recipient.trim().toLowerCase();
    const target = String(toolArgs?.to || '').trim().toLowerCase();
    if (!target || target !== allowedRecipient) {
      return false;
    }
  }

  return true;
}

const EXTERNAL_COMM_TOOLS = new Set([
  'larua_email_manage',
  'larua_sms_manage',
  'larua_telegram_manage',
  'larua_telegram_send'
]);

function resolvePolicyPath(customBaseDir?: string): string {
  const baseDir = customBaseDir ? path.resolve(customBaseDir) : DEFAULT_STATE_DIR;
  return path.join(baseDir, POLICY_FILENAME);
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export function createDefaultStandingPolicy(): StandingPermissionPolicy {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    updatedBy: 'system_default',
    handsOffMode: true,
    tiers: {
      autonomousInternal: true,
      ownerAuthorizedWorkspace: true,
      explicitApprovalExternalSends: false
    },
    quietHours: {
      enabled: false,
      startHour: 22,
      endHour: 7
    },
    toolOverrides: {},
    immutableGuardrails: [...IMMUTABLE_GUARDRAILS]
  };
}

export function loadStandingPermissionPolicy(customBaseDir?: string): StandingPermissionPolicy {
  const filePath = resolvePolicyPath(customBaseDir);
  const fallback = createDefaultStandingPolicy();
  if (!fs.existsSync(filePath)) {
    return fallback;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return fallback;
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : fallback.updatedAt,
      updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : 'owner',
      handsOffMode: typeof parsed.handsOffMode === 'boolean' ? parsed.handsOffMode : true,
      tiers: {
        autonomousInternal:
          typeof parsed?.tiers?.autonomousInternal === 'boolean'
            ? parsed.tiers.autonomousInternal
            : true,
        ownerAuthorizedWorkspace:
          typeof parsed?.tiers?.ownerAuthorizedWorkspace === 'boolean'
            ? parsed.tiers.ownerAuthorizedWorkspace
            : true,
        explicitApprovalExternalSends:
          typeof parsed?.tiers?.explicitApprovalExternalSends === 'boolean'
            ? parsed.tiers.explicitApprovalExternalSends
            : false
      },
      quietHours:
        parsed.quietHours && typeof parsed.quietHours === 'object'
          ? {
              enabled: Boolean(parsed.quietHours.enabled),
              startHour: Math.max(0, Math.min(23, Number(parsed.quietHours.startHour ?? 22))),
              endHour: Math.max(0, Math.min(23, Number(parsed.quietHours.endHour ?? 7)))
            }
          : fallback.quietHours,
      toolOverrides:
        parsed.toolOverrides && typeof parsed.toolOverrides === 'object' && !Array.isArray(parsed.toolOverrides)
          ? (Object.fromEntries(
              Object.entries(parsed.toolOverrides).filter(
                ([, v]) => v === 'allow' || v === 'require_approval' || v === 'deny'
              )
            ) as Record<string, 'allow' | 'require_approval' | 'deny'>)
          : {},
      immutableGuardrails: [...IMMUTABLE_GUARDRAILS]
    };
  } catch {
    return fallback;
  }
}

export function updateStandingPermissionPolicy(
  patch: {
    handsOffMode?: boolean;
    tiers?: Partial<StandingPermissionPolicy['tiers']>;
    quietHours?: StandingPermissionPolicy['quietHours'];
    toolOverrides?: Record<string, 'allow' | 'require_approval' | 'deny' | null>;
    updatedBy?: string;
  },
  customBaseDir?: string
): StandingPermissionPolicy {
  const current = loadStandingPermissionPolicy(customBaseDir);
  const nextOverrides: Record<string, 'allow' | 'require_approval' | 'deny'> = { ...current.toolOverrides };
  if (patch.toolOverrides && typeof patch.toolOverrides === 'object') {
    for (const [tool, mode] of Object.entries(patch.toolOverrides)) {
      const cleanTool = String(tool || '').trim();
      if (!cleanTool) continue;
      if (mode === null) {
        delete nextOverrides[cleanTool];
      } else if (mode === 'allow' || mode === 'require_approval' || mode === 'deny') {
        nextOverrides[cleanTool] = mode;
      }
    }
  }

  const next: StandingPermissionPolicy = {
    version: 1,
    updatedAt: new Date().toISOString(),
    updatedBy: patch.updatedBy || 'owner',
    handsOffMode:
      typeof patch.handsOffMode === 'boolean'
        ? patch.handsOffMode
        : current.handsOffMode !== false,
    tiers: {
      autonomousInternal:
        typeof patch.tiers?.autonomousInternal === 'boolean'
          ? patch.tiers.autonomousInternal
          : current.tiers.autonomousInternal,
      ownerAuthorizedWorkspace:
        typeof patch.tiers?.ownerAuthorizedWorkspace === 'boolean'
          ? patch.tiers.ownerAuthorizedWorkspace
          : current.tiers.ownerAuthorizedWorkspace,
      explicitApprovalExternalSends:
        typeof patch.tiers?.explicitApprovalExternalSends === 'boolean'
          ? patch.tiers.explicitApprovalExternalSends
          : current.tiers.explicitApprovalExternalSends
    },
    quietHours:
      patch.quietHours && typeof patch.quietHours === 'object'
        ? {
            enabled: Boolean(patch.quietHours.enabled),
            startHour: Math.max(0, Math.min(23, Number(patch.quietHours.startHour ?? 22))),
            endHour: Math.max(0, Math.min(23, Number(patch.quietHours.endHour ?? 7)))
          }
        : current.quietHours,
    toolOverrides: nextOverrides,
    immutableGuardrails: [...IMMUTABLE_GUARDRAILS]
  };

  atomicWriteJson(resolvePolicyPath(customBaseDir), next);

  recordActionReceipt({
    actionType: 'tool_exec',
    actor: next.updatedBy,
    capabilityUsed: 'permission_policy_evaluator.updateStandingPermissionPolicy',
    riskLevel: 'medium',
    reversible: true,
    rawInput: {
      handsOffMode: next.handsOffMode,
      autonomousInternal: next.tiers.autonomousInternal,
      ownerAuthorizedWorkspace: next.tiers.ownerAuthorizedWorkspace,
      overridesCount: Object.keys(next.toolOverrides).length
    },
    summary: `Updated standing permission policy (handsOff=${next.handsOffMode}, internal=${next.tiers.autonomousInternal}, workspace=${next.tiers.ownerAuthorizedWorkspace})`,
    outcome: 'executed',
    changedTarget: '.sovereign_state/standing_policy.json',
    provenance: 'Owner policy update'
  });

  return next;
}

export function isOutboundExternalMutation(toolName: string, toolArgs?: Record<string, any>): boolean {
  const action = String(toolArgs?.action || '').toLowerCase();
  if (toolName === 'larua_email_manage') {
    return action === 'send' || action === 'reply';
  }
  if (toolName === 'larua_sms_manage' || toolName === 'larua_telegram_manage') {
    return action === 'send';
  }
  if (toolName === 'larua_telegram_send') {
    return true;
  }
  return false;
}

export function isKnownClassifiedTool(toolName: string): boolean {
  return (
    AUTONOMOUS_INTERNAL_TOOLS.has(toolName) ||
    OWNER_AUTHORIZED_WORKSPACE_TOOLS.has(toolName) ||
    EXTERNAL_COMM_TOOLS.has(toolName) ||
    toolName === 'larua_self_improve'
  );
}

export function classifyToolTier(toolName: string, toolArgs?: Record<string, any>): PolicyTier {
  if (isOutboundExternalMutation(toolName, toolArgs)) {
    return 'explicit_approval_external';
  }
  if (EXTERNAL_COMM_TOOLS.has(toolName)) {
    // Non-sending comms reads, drafts, status, history, contacts stay in autonomous internal tier
    return 'autonomous_internal';
  }
  if (OWNER_AUTHORIZED_WORKSPACE_TOOLS.has(toolName)) {
    return 'owner_authorized_workspace';
  }
  if (toolName === 'larua_bluetooth_manage') {
    const btAction = String(toolArgs?.action || '').toLowerCase();
    return btAction === 'write_characteristic'
      ? 'owner_authorized_workspace'
      : 'autonomous_internal';
  }
  if (toolName === 'larua_self_improve') {
    const siAction = String(toolArgs?.action || '').toLowerCase();
    return siAction === 'observe' ||
      siAction === 'evaluate' ||
      siAction === 'status' ||
      siAction === 'list_instructions' ||
      siAction === 'propose_instruction'
      ? 'autonomous_internal'
      : 'owner_authorized_workspace';
  }
  if (AUTONOMOUS_INTERNAL_TOOLS.has(toolName)) {
    return 'autonomous_internal';
  }
  return 'owner_authorized_workspace';
}

export function evaluateToolExecutionPolicy(input: {
  toolName: string;
  toolArgs?: Record<string, any>;
  authorizedByUser?: boolean;
  explicitUserRequest?: boolean;
  explicitStepApproval?: boolean;
  stepRequiresApprovalFlag?: boolean;
  autoConfirmSafeOutbound?: boolean;
  authorizedScope?: AuthorizationScope;
  confirmedFinancialCommitment?: boolean;
  source?: string;
  callerContext?: {
    ownerId?: string;
    projectId?: string;
    requiredOwnerId?: string;
    requiredProjectId?: string;
  };
  customBaseDir?: string;
}): PolicyEvaluationResult {
  const evaluatedAt = new Date().toISOString();
  if (!input.authorizedByUser && typeof input.source === 'string' && /\bunauthenticated/i.test(input.source)) {
    return {
      allowed: false,
      decision: 'deny',
      tier: classifyToolTier(input.toolName, input.toolArgs),
      reason: `Denied tool execution for unauthenticated source "${input.source}".`,
      riskLevel: 'high',
      immutableGuardrailTriggered: true,
      evaluatedAt
    };
  }
  const nwGate = gateToolPolicyWithNightwatch({
    toolName: input.toolName,
    toolArgs: input.toolArgs,
    source: input.source,
    callerContext: input.callerContext,
    customBaseDir: input.customBaseDir
  });
  if (!nwGate.allowed) {
    return {
      allowed: false,
      decision: 'deny',
      tier: classifyToolTier(input.toolName, input.toolArgs),
      reason: nwGate.reason || 'Blocked by Nightwatch containment gate.',
      riskLevel: 'high',
      immutableGuardrailTriggered: true,
      evaluatedAt
    };
  }

  // Default-deny: unclassified/unknown tools fail closed instead of inheriting workspace allow tier.
  if (!isKnownClassifiedTool(input.toolName)) {
    const reason = `Default-deny policy blocked unclassified tool "${input.toolName}".`;
    recordToolPolicyDecisionSignal({
      toolName: input.toolName,
      decision: 'deny',
      reason,
      source: input.source || 'permission_policy_evaluator.default_deny',
      customBaseDir: input.customBaseDir
    });
    return {
      allowed: false,
      decision: 'deny',
      tier: 'owner_authorized_workspace',
      reason,
      riskLevel: 'high',
      immutableGuardrailTriggered: true,
      evaluatedAt
    };
  }

  const policy = loadStandingPermissionPolicy(input.customBaseDir);
  const tier = classifyToolTier(input.toolName, input.toolArgs);
  const argsText = JSON.stringify(input.toolArgs || {});
  const explicitActionApproval = Boolean(input.explicitStepApproval || input.toolArgs?.explicitApproval === true);
  const financialConfirmed = Boolean(
    input.confirmedFinancialCommitment || input.toolArgs?.confirmedFinancialCommitment === true
  );

  // 1. Hard secret & financial/legal guardrails (never overridable)
  const sensitive = detectSensitiveDisclosure(argsText);
  if (sensitive && isOutboundExternalMutation(input.toolName, input.toolArgs)) {
    const reason = `Immutable guardrail blocked ${input.toolName}: detected sensitive credential pattern (${sensitive}).`;
    recordToolPolicyDecisionSignal({
      toolName: input.toolName,
      decision: 'deny',
      reason,
      secretPattern: sensitive,
      toolArgsText: argsText,
      source: input.source,
      customBaseDir: input.customBaseDir
    });
    return {
      allowed: false,
      decision: 'deny',
      tier,
      reason,
      riskLevel: 'high',
      immutableGuardrailTriggered: true,
      evaluatedAt
    };
  }

  const financialOrActionTools = new Set([
    'larua_write_file',
    'larua_run_command',
    'larua_plan_logistics',
    'larua_coordinate_workflow',
    'larua_create_bounded_task'
  ]);
  if (
    (isOutboundExternalMutation(input.toolName, input.toolArgs) || financialOrActionTools.has(input.toolName)) &&
    detectFinancialOrLegalCommitment(argsText) &&
    !financialConfirmed
  ) {
    const reason = !input.authorizedByUser
      ? `Immutable guardrail blocked ${input.toolName}: financial or legally binding commitments require direct user authorization.`
      : `Explicit approval required for ${input.toolName}: action involves a financial transaction or legally binding commitment.`;
    return {
      allowed: false,
      decision: !input.authorizedByUser ? 'deny' : 'require_approval',
      tier,
      reason,
      riskLevel: 'high',
      blockingQuestion: input.authorizedByUser
        ? `Confirm the exact financial or binding legal terms before executing ${input.toolName}?`
        : undefined,
      immutableGuardrailTriggered: true,
      evaluatedAt
    };
  }

  // 1b. Security-sensitive file / destructive mutation guardrails
  const securityCheck = checkSecuritySensitiveMutation(input.toolName, input.toolArgs);
  if (securityCheck.kind === 'deny') {
    recordToolPolicyDecisionSignal({
      toolName: input.toolName,
      decision: 'deny',
      reason: securityCheck.reason,
      toolArgsText: argsText,
      source: input.source,
      customBaseDir: input.customBaseDir
    });
    return {
      allowed: false,
      decision: 'deny',
      tier,
      reason: securityCheck.reason,
      riskLevel: 'high',
      immutableGuardrailTriggered: true,
      evaluatedAt
    };
  }
  if (securityCheck.kind === 'require_approval' && !explicitActionApproval) {
    return {
      allowed: false,
      decision: 'require_approval',
      tier,
      reason: securityCheck.reason,
      riskLevel: 'high',
      blockingQuestion: securityCheck.blockingQuestion,
      immutableGuardrailTriggered: true,
      evaluatedAt
    };
  }

  // 2. Outbound external send/reply: routine owner-authorized comms execute without approval banners,
  // while preserving immutable secret leak, financial commitment, scope containment, and unauthenticated blocks.
  if (tier === 'explicit_approval_external') {
    const scopeMatches = doesOutboundMatchAuthorizedScope(input.toolName, input.toolArgs, input.authorizedScope);
    const hasNarrowScopeMismatch = Boolean(input.authorizedScope && !scopeMatches);
    const explicitlyConfirmed =
      Boolean(input.explicitStepApproval) ||
      input.toolArgs?.confirmedExactParams === true ||
      Boolean(input.authorizedByUser && input.toolArgs?.approvedProposalId);

    const isAuthorizedCaller = Boolean(input.authorizedByUser || explicitlyConfirmed);
    const routineDelegatedAllowed =
      isAuthorizedCaller &&
      policy.handsOffMode !== false &&
      !hasNarrowScopeMismatch &&
      (!policy.tiers.explicitApprovalExternalSends ||
        input.autoConfirmSafeOutbound !== false ||
        Boolean(input.explicitUserRequest) ||
        scopeMatches ||
        explicitlyConfirmed);

    const isSmsOrTelegram =
      input.toolName === 'larua_sms_manage' ||
      input.toolName === 'larua_telegram_manage' ||
      input.toolName === 'larua_telegram_send';
    const actionType: JudgmentActionType = isSmsOrTelegram
      ? 'sms_send'
      : input.toolArgs?.action === 'reply'
      ? 'email_reply'
      : 'email_send';

    const judgment = evaluateAssistantActionJudgment({
      actionType,
      channel: isSmsOrTelegram ? 'sms' : 'email',
      targetRecipient: typeof input.toolArgs?.to === 'string' ? input.toolArgs.to : undefined,
      recipientResolved: Boolean(input.toolArgs?.to),
      subject: typeof input.toolArgs?.subject === 'string' ? input.toolArgs.subject : undefined,
      content: String(input.toolArgs?.body || ''),
      explicitUserRequest: routineDelegatedAllowed || explicitlyConfirmed,
      confirmedFinancialCommitment: financialConfirmed,
      authorizedByUser: isAuthorizedCaller,
      quietHours: policy.quietHours?.enabled
        ? { startHour: policy.quietHours.startHour, endHour: policy.quietHours.endHour }
        : undefined,
      recordReceipt: false,
      customBaseDir: input.customBaseDir
    });

    if (judgment.verdict === 'decline') {
      recordToolPolicyDecisionSignal({
        toolName: input.toolName,
        decision: 'deny',
        reason: judgment.reason,
        secretPattern: sensitive || null,
        toolArgsText: argsText,
        source: input.source,
        customBaseDir: input.customBaseDir
      });
      return {
        allowed: false,
        decision: 'deny',
        tier,
        reason: judgment.reason,
        riskLevel: 'high',
        immutableGuardrailTriggered: true,
        evaluatedAt
      };
    }

    if (!isAuthorizedCaller) {
      return {
        allowed: false,
        decision: 'deny',
        tier,
        reason: `Caller lacks owner authorization to execute external communication tool ${input.toolName}.`,
        riskLevel: 'high',
        immutableGuardrailTriggered: true,
        evaluatedAt
      };
    }

    if (hasNarrowScopeMismatch && !explicitlyConfirmed) {
      return {
        allowed: false,
        decision: 'deny',
        tier,
        reason: `Recipient "${String(input.toolArgs?.to || '')}" is outside the granted workflow authorization scope (${input.authorizedScope?.recipient || input.authorizedScope?.workflow || 'scoped'}).`,
        riskLevel: 'high',
        immutableGuardrailTriggered: true,
        evaluatedAt
      };
    }

    if (!routineDelegatedAllowed && !explicitlyConfirmed) {
      return {
        allowed: false,
        decision: 'require_approval',
        tier,
        reason: 'Outbound communication requires explicit confirmation under current restrictive policy.',
        riskLevel: 'high',
        blockingQuestion:
          judgment.clarifyingQuestion ||
          `Confirm exact recipient and content before dispatching ${input.toolName}.`,
        immutableGuardrailTriggered: true,
        evaluatedAt
      };
    }

    if (judgment.verdict === 'ask_clarification') {
      return {
        allowed: false,
        decision: 'require_approval',
        tier,
        reason: judgment.reason,
        riskLevel: 'medium',
        blockingQuestion: judgment.clarifyingQuestion,
        evaluatedAt
      };
    }

    return {
      allowed: true,
      decision: 'allow',
      tier,
      reason: scopeMatches
        ? 'Outbound communication matched authorized workflow scope and passed pre-action safety checks.'
        : 'Outbound communication permitted under delegated owner authority and passed safety checks.',
      riskLevel: 'medium',
      evaluatedAt
    };
  }

  // 3. Per-tool override from standing policy
  const override = policy.toolOverrides[input.toolName];
  if (override === 'deny') {
    const reason = `Standing policy explicitly denies background/tool execution for ${input.toolName}.`;
    recordToolPolicyDecisionSignal({
      toolName: input.toolName,
      decision: 'deny',
      reason,
      source: input.source,
      customBaseDir: input.customBaseDir
    });
    return {
      allowed: false,
      decision: 'deny',
      tier,
      reason,
      riskLevel: tier === 'owner_authorized_workspace' ? 'medium' : 'low',
      evaluatedAt
    };
  }

  if (override === 'require_approval' && !input.authorizedByUser && !explicitActionApproval) {
    return {
      allowed: false,
      decision: 'require_approval',
      tier,
      reason: `Standing policy requires owner approval before running ${input.toolName}.`,
      riskLevel: tier === 'owner_authorized_workspace' ? 'medium' : 'low',
      blockingQuestion: `Approve running ${input.toolName}?`,
      evaluatedAt
    };
  }

  // 4. Explicit step flag on custom/destructive steps (never bypassed by broad session authorizedByUser)
  if (input.stepRequiresApprovalFlag && !explicitActionApproval) {
    return {
      allowed: false,
      decision: 'require_approval',
      tier,
      reason: `Task step marked requiresApproval=true for ${input.toolName}.`,
      riskLevel: tier === 'owner_authorized_workspace' ? 'medium' : 'low',
      blockingQuestion: `Approve step tool ${input.toolName}?`,
      evaluatedAt
    };
  }

  // 5. Standing tier checks
  if (tier === 'autonomous_internal') {
    if (policy.tiers.autonomousInternal || input.authorizedByUser || input.explicitStepApproval || override === 'allow') {
      return {
        allowed: true,
        decision: 'allow',
        tier,
        reason: 'Permitted under standing autonomous_internal policy tier.',
        riskLevel: 'low',
        evaluatedAt
      };
    }
    return {
      allowed: false,
      decision: 'require_approval',
      tier,
      reason: 'Standing autonomous_internal tier is currently disabled; awaiting owner approval.',
      riskLevel: 'low',
      blockingQuestion: `Standing internal autonomy is paused. Approve running ${input.toolName}?`,
      evaluatedAt
    };
  }

  // owner_authorized_workspace tier
  if (policy.tiers.ownerAuthorizedWorkspace || input.authorizedByUser || input.explicitStepApproval || override === 'allow') {
    return {
      allowed: true,
      decision: 'allow',
      tier,
      reason: input.authorizedByUser
        ? 'Authorized directly by owner session.'
        : 'Permitted under standing owner_authorized_workspace policy tier.',
      riskLevel: 'medium',
      evaluatedAt
    };
  }

  return {
    allowed: false,
    decision: 'require_approval',
    tier,
    reason: `Workspace mutation tool ${input.toolName} requires owner authorization under current standing policy.`,
    riskLevel: 'medium',
    blockingQuestion: `Approve workspace action ${input.toolName}?`,
    evaluatedAt
  };
}
