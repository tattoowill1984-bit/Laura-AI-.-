import {
  ASSISTANT_CAPABILITY_TOOL_DECLARATIONS,
  AUTONOMOUS_LEARNING_TOOL_DECLARATIONS,
  BLUETOOTH_TOOL_DECLARATIONS,
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  CHAT_INSPECT_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  PROACTIVE_LOGISTICS_TOOL_DECLARATIONS,
  SELF_IMPROVEMENT_TOOL_DECLARATIONS,
  TELEGRAM_TOOL_DECLARATIONS,
  UNIFIED_COORDINATOR_TOOL_DECLARATIONS,
  VISUAL_MULTIMODAL_TOOL_DECLARATIONS,
  WEB_RESEARCH_TOOL_DECLARATIONS
} from '../../larua_control_bridge.js';
import { classifyToolTier } from '../../permission_policy_evaluator.js';
import { summarizeToolOutcomePatterns } from '../../reflection_engine.js';
import { getToolExecutionStrategyHints } from './behavioralFeedbackLoop.js';

export type DiscoveredPolicyTier = ReturnType<typeof classifyToolTier>;

function policyTierToRiskNumber(policyTier: DiscoveredPolicyTier): number {
  switch (policyTier) {
    case 'autonomous_internal':
      return 1;
    case 'owner_authorized_workspace':
      return 2;
    case 'explicit_approval_external':
      return 3;
    default:
      return 4;
  }
}

export interface DiscoveredToolEntry {
  name: string;
  category: string;
  description: string;
  tier: number;
  policyTier: DiscoveredPolicyTier;
  requiredParams: string[];
  parameterNames: string[];
  reliability?: {
    total: number;
    failures: number;
    successRate: number;
    recentFailureReason?: string;
  };
  strategyHints: Array<{ ruleId: string; strategyHint: string; directive: string; status: string }>;
  score: number;
}

const DECLARATION_GROUPS: Array<{ category: string; list: readonly any[] }> = [
  { category: 'inspect', list: CHAT_INSPECT_TOOL_DECLARATIONS },
  { category: 'workspace_autonomy', list: CHAT_AUTONOMOUS_TOOL_DECLARATIONS },
  { category: 'companion', list: COMPANION_CHAT_TOOL_DECLARATIONS },
  { category: 'assistant_capabilities', list: ASSISTANT_CAPABILITY_TOOL_DECLARATIONS },
  { category: 'telegram', list: TELEGRAM_TOOL_DECLARATIONS },
  { category: 'logistics', list: PROACTIVE_LOGISTICS_TOOL_DECLARATIONS },
  { category: 'coordinator', list: UNIFIED_COORDINATOR_TOOL_DECLARATIONS },
  { category: 'autonomous_learning', list: AUTONOMOUS_LEARNING_TOOL_DECLARATIONS },
  { category: 'self_improvement', list: SELF_IMPROVEMENT_TOOL_DECLARATIONS },
  { category: 'bluetooth', list: BLUETOOTH_TOOL_DECLARATIONS },
  { category: 'web_research', list: WEB_RESEARCH_TOOL_DECLARATIONS },
  { category: 'visual_multimodal', list: VISUAL_MULTIMODAL_TOOL_DECLARATIONS }
];

function extractSchemaParams(decl: any): { parameterNames: string[]; requiredParams: string[] } {
  const paramsObj = decl?.parameters;
  const props = paramsObj && typeof paramsObj.properties === 'object' ? Object.keys(paramsObj.properties) : [];
  const req = Array.isArray(paramsObj?.required) ? paramsObj.required.map(String) : [];
  return { parameterNames: props, requiredParams: req };
}

function getAllCatalogBase(): Array<{
  name: string;
  category: string;
  description: string;
  tier: number;
  policyTier: DiscoveredPolicyTier;
  parameterNames: string[];
  requiredParams: string[];
}> {
  const seen = new Set<string>();
  const out: Array<{
    name: string;
    category: string;
    description: string;
    tier: number;
    policyTier: DiscoveredPolicyTier;
    parameterNames: string[];
    requiredParams: string[];
  }> = [];

  for (const group of DECLARATION_GROUPS) {
    for (const decl of group.list) {
      const name = String(decl?.name || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const { parameterNames, requiredParams } = extractSchemaParams(decl);
      const policyTier = classifyToolTier(name);
      out.push({
        name,
        category: group.category,
        description: String(decl?.description || '').trim(),
        tier: policyTierToRiskNumber(policyTier),
        policyTier,
        parameterNames,
        requiredParams
      });
    }
  }
  return out;
}

function tokenizeQuery(raw: string): string[] {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
}

/**
 * Dynamically searches Larua's live tool declarations with risk-tier filtering,
 * execution reliability telemetry, and active behavioral strategy hints.
 */
export function discoverTools(options: {
  query?: string;
  category?: string;
  maxTier?: number;
  limit?: number;
  customBaseDir?: string;
} = {}): {
  totalCatalogTools: number;
  categories: string[];
  matches: DiscoveredToolEntry[];
} {
  const catalog = getAllCatalogBase();
  const categories = [...new Set(catalog.map((c) => c.category))].sort();
  const tokens = tokenizeQuery(options.query || '');
  const limit = Math.max(1, Math.min(options.limit ?? 15, 60));
  const maxTier = options.maxTier;

  const patternRows = summarizeToolOutcomePatterns({
    customStorageDir: options.customBaseDir
  });
  const reliabilityMap = new Map<string, { total: number; failures: number; successRate: number; recentFailureReason?: string }>();
  for (const row of patternRows) {
    if (!row.toolName) continue;
    reliabilityMap.set(row.toolName, {
      total: row.totalCount,
      failures: row.failureCount,
      successRate: row.totalCount > 0 ? Number(((row.totalCount - row.failureCount) / row.totalCount).toFixed(3)) : 1,
      recentFailureReason: row.latestFailureReason
    });
  }

  const scored: DiscoveredToolEntry[] = [];
  for (const tool of catalog) {
    if (options.category && tool.category !== options.category) continue;
    if (typeof maxTier === 'number' && tool.tier > maxTier) continue;

    let score = 0;
    if (tokens.length === 0) {
      score = 1;
    } else {
      const nameLower = tool.name.toLowerCase();
      const catLower = tool.category.toLowerCase();
      const descLower = tool.description.toLowerCase();
      const paramLower = tool.parameterNames.join(' ').toLowerCase();

      for (const tok of tokens) {
        if (nameLower === tok || nameLower.endsWith(`_${tok}`)) score += 8;
        else if (nameLower.includes(tok)) score += 5;
        if (catLower.includes(tok)) score += 3;
        if (paramLower.includes(tok)) score += 2;
        if (descLower.includes(tok)) score += 2;
      }
      if (score === 0) continue;
    }

    const rel = reliabilityMap.get(tool.name);
    const strategyHints = getToolExecutionStrategyHints(tool.name, options.customBaseDir);

    scored.push({
      ...tool,
      reliability: rel,
      strategyHints,
      score
    });
  }

  scored.sort((a, b) => b.score - a.score || a.tier - b.tier || a.name.localeCompare(b.name));

  return {
    totalCatalogTools: catalog.length,
    categories,
    matches: scored.slice(0, limit)
  };
}
