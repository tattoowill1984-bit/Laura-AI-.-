import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  JudgmentActionType,
  PolicyEvaluationResult,
  PolicyTier,
  StandingPermissionPolicy
} from './src/types.js';
import { detectSensitiveDisclosure, evaluateAssistantActionJudgment } from './assistant_judgment.js';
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
  'larua_web_search',
  'web_search',
  'larua_web_browse',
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
  'larua_autonomous_learning',
  'larua_bluetooth_manage'
]);

const OWNER_AUTHORIZED_WORKSPACE_TOOLS = new Set([
  'larua_write_file',
  'larua_delete_file',
  'larua_move_file',
  'larua_restore_file',
  'larua_run_command'
]);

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
    tiers: {
      autonomousInternal: true,
      ownerAuthorizedWorkspace: true,
      explicitApprovalExternalSends: true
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
      tiers: {
        autonomousInternal:
          typeof parsed?.tiers?.autonomousInternal === 'boolean'
            ? parsed.tiers.autonomousInternal
            : true,
        ownerAuthorizedWorkspace:
          typeof parsed?.tiers?.ownerAuthorizedWorkspace === 'boolean'
            ? parsed.tiers.ownerAuthorizedWorkspace
            : true,
        // Immutable safeguard: external outbound sends always require explicit approval
        explicitApprovalExternalSends: true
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
    tiers: {
      autonomousInternal:
        typeof patch.tiers?.autonomousInternal === 'boolean'
          ? patch.tiers.autonomousInternal
          : current.tiers.autonomousInternal,
      ownerAuthorizedWorkspace:
        typeof patch.tiers?.ownerAuthorizedWorkspace === 'boolean'
          ? patch.tiers.ownerAuthorizedWorkspace
          : current.tiers.ownerAuthorizedWorkspace,
      // Immutable guardrail: standing policy cannot silently authorize unapproved outbound sends
      explicitApprovalExternalSends: true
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
      autonomousInternal: next.tiers.autonomousInternal,
      ownerAuthorizedWorkspace: next.tiers.ownerAuthorizedWorkspace,
      overridesCount: Object.keys(next.toolOverrides).length
    },
    summary: `Updated standing permission policy (internal=${next.tiers.autonomousInternal}, workspace=${next.tiers.ownerAuthorizedWorkspace})`,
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
  if (AUTONOMOUS_INTERNAL_TOOLS.has(toolName)) {
    return 'autonomous_internal';
  }
  return 'owner_authorized_workspace';
}

export function evaluateToolExecutionPolicy(input: {
  toolName: string;
  toolArgs?: Record<string, any>;
  authorizedByUser?: boolean;
  explicitStepApproval?: boolean;
  stepRequiresApprovalFlag?: boolean;
  source?: string;
  customBaseDir?: string;
}): PolicyEvaluationResult {
  const evaluatedAt = new Date().toISOString();
  const nwGate = gateToolPolicyWithNightwatch({
    toolName: input.toolName,
    toolArgs: input.toolArgs,
    source: input.source,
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

  const policy = loadStandingPermissionPolicy(input.customBaseDir);
  const tier = classifyToolTier(input.toolName, input.toolArgs);
  const argsText = JSON.stringify(input.toolArgs || {});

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

  // 2. Outbound external send/reply always requires explicit per-action or exact-parameter approval
  if (tier === 'explicit_approval_external') {
    const preConfirmed =
      Boolean(input.explicitStepApproval) ||
      input.toolArgs?.confirmedExactParams === true ||
      Boolean(input.authorizedByUser && input.toolArgs?.approvedProposalId) ||
      Boolean(input.authorizedByUser && input.stepRequiresApprovalFlag === false);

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
      explicitUserRequest: preConfirmed,
      // Caller authorization is gated by preConfirmed -> require_approval below; evaluate content/secret/financial/timing guardrails here
      authorizedByUser: true,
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

    if (!preConfirmed) {
      return {
        allowed: false,
        decision: 'require_approval',
        tier,
        reason: 'Outbound communication requires explicit exact-parameter user approval before dispatching.',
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
      reason: 'Outbound communication holds explicit confirmation and passed pre-action safety checks.',
      riskLevel: 'high',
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

  if (override === 'require_approval' && !input.authorizedByUser && !input.explicitStepApproval) {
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

  // 4. Explicit step flag on custom caller-defined steps
  if (input.stepRequiresApprovalFlag && !input.authorizedByUser && !input.explicitStepApproval) {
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
