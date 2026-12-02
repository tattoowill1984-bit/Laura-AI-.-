// contradiction_kernel.ts - Contradiction Kernel for Larua AI
// Detects and analyzes conflicts between claims, evidence, memories, models, and observations.
// Enforces non-averaging protocols: REVISE, CONTEXTUALIZE, BRANCH, DEFER, REJECT.

import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import {
  ContradictionItem,
  ContradictionProtocol,
  ContradictionKernelStatus,
  ContradictionKernelMetrics,
  ContradictionSource,
  ContradictionBranch
} from './src/types';
import { withCenturyMemory, nowUtcTs } from './century_memory';
import { recordActionReceipt } from './action_receipts';
import {
  correctMemory,
  deleteOrArchiveMemory,
  loadUnifiedMemoryStore,
  searchMemories
} from './larua_memory_engine';

const STORAGE_PATH = path.join(process.cwd(), '.sovereign_state');
const CONTRADICTIONS_PATH = path.join(STORAGE_PATH, 'contradictions.json');

// Supported Protocol Definitions
export const PROTOCOL_DEFINITIONS: {
  protocol: ContradictionProtocol;
  label: string;
  description: string;
  whenToUse: string;
}[] = [
  {
    protocol: 'REVISE',
    label: 'Epistemic Revision',
    description: 'Supersedes an outdated or disproven belief with newly verified empirical evidence, updating the memory ledger with an explicit audit trail.',
    whenToUse: 'New ground truth or authoritative update directly invalidates a prior memory or assumption (e.g., leadership changes, updated API deprecations).'
  },
  {
    protocol: 'CONTEXTUALIZE',
    label: 'Boundary Contextualization',
    description: 'Separates apparent contradictions by distinguishing their respective operational domains, boundary conditions, or temporal scopes.',
    whenToUse: 'Both conflicting statements are valid within distinct frames of reference (e.g., classical vs quantum mechanics, dev vs production configs).'
  },
  {
    protocol: 'BRANCH',
    label: 'Dialectical Branching',
    description: 'Forks the reasoning pipeline into parallel competing hypotheses, preserving distinct viewpoints without collapsing into false consensus.',
    whenToUse: 'Competing theories or interpretations possess viable supporting arguments without decisive empirical refutation.'
  },
  {
    protocol: 'DEFER',
    label: 'Epistemic Deferral',
    description: 'Acknowledges high dissonance, declares uncertainty, and defers judgment pending further observation, verification, or user clarification.',
    whenToUse: 'Available observations are noisy, contradictory, or insufficient to reach a grounded conclusion without speculative guessing.'
  },
  {
    protocol: 'REJECT',
    label: 'Empirical Rejection',
    description: 'Formally dismisses a spurious, ungrounded, or demonstrably falsified claim while cataloging the exact refutation vector.',
    whenToUse: 'A claim contradicts rigorous empirical proof, physical laws, cryptographic verification, or system safety constraints.'
  }
];

// Seed Historical Contradictions for immediate architectural demonstrations
const SEED_CONTRADICTIONS: ContradictionItem[] = [
  {
    id: 'ck_seed_branch_01',
    timestamp: new Date(Date.now() - 3600000 * 24).toISOString(),
    title: 'Light: Continuous Wave Field vs Discrete Photon Packets',
    sourceA: {
      type: 'evidence',
      content: 'Maxwell electromagnetic equations and wave interference patterns (Young double-slit experiment) prove light is a continuous wave field.',
      source: 'Classical Electrodynamics (Maxwell)',
      confidence: 0.99
    },
    sourceB: {
      type: 'evidence',
      content: 'The Photoelectric Effect and Compton scattering demonstrate light transfers energy in discrete localized quanta (E = hf).',
      source: 'Quantum Mechanics (Einstein/Planck)',
      confidence: 0.99
    },
    conflictType: 'domain_boundary',
    severity: 'critical',
    analysis: 'Direct physical conflict: Wave continuity asserts energy spreads continuously over space; photon packet model asserts energy is quantized into localized points. Averaging these into a "semi-continuous blur" destroys both predictive frameworks.',
    antiConsensusDirective: 'STRICT ZERO-AVERAGING RULE: Do not blend wave and particle models into an unscientific middle ground. Branch into explicit wave-mechanics and particle-mechanics tracks, or contextualize via quantum electrodynamics.',
    protocol: 'BRANCH',
    resolution: 'Dialectical Branching active: Maintained two distinct predictive branches (Branch A: Maxwell Wave Optics for macroscopic propagation; Branch B: Quantum Field/Photon mechanics for particle emission/absorption).',
    status: 'branched',
    branches: [
      {
        hypothesis: 'Wavefront Propagation Formalism',
        justification: 'Accurately predicts diffraction, polarization, and continuous interferometry across macroscopic media.',
        domain: 'Macroscopic Optics & Radio Propagation',
        evidencePoints: ['Young double-slit continuous fringes', 'Maxwell equations boundary matches']
      },
      {
        hypothesis: 'Quantized Photon Exchange Formalism',
        justification: 'Accurately predicts discrete electron ejection thresholds and Planck blackbody spectra.',
        domain: 'Microscopic & Quantum Electrodynamics',
        evidencePoints: ['Photoelectric threshold frequency', 'Compton wavelength shift']
      }
    ]
  },
  {
    id: 'ck_seed_context_02',
    timestamp: new Date(Date.now() - 3600000 * 12).toISOString(),
    title: 'Database Architecture: Relational ACID vs Distributed NoSQL',
    sourceA: {
      type: 'claim',
      content: 'Strict ACID relational transactions (PostgreSQL) are required to prevent data anomalies and inconsistencies.',
      source: 'Enterprise Ledger Architecture Policy',
      confidence: 0.95
    },
    sourceB: {
      type: 'claim',
      content: 'Horizontal scale-out key-value stores with eventual consistency are mandatory to sustain 500k ops/sec global ingress.',
      source: 'High-Throughput Ingestion Benchmark',
      confidence: 0.94
    },
    conflictType: 'domain_boundary',
    severity: 'high',
    analysis: 'Contradiction arises from treating storage selection as a single global monolith. Compromising with a middle-of-the-road database risks failing both strict ledger invariants and high-throughput requirements.',
    antiConsensusDirective: 'DO NOT AVERAGE: Do not recommend a generic compromised datastore. Contextualize system boundaries by data classification.',
    protocol: 'CONTEXTUALIZE',
    resolution: 'Contextualized by subsystem boundary: Core financial ledgers and billing states strictly mandate ACID PostgreSQL; ephemeral telemetry and high-velocity analytics ingress utilize distributed NoSQL.',
    status: 'resolved'
  },
  {
    id: 'ck_seed_revise_03',
    timestamp: new Date(Date.now() - 3600000 * 4).toISOString(),
    title: 'Memory Drift: Next.js App Router Static Export Directives',
    sourceA: {
      type: 'memory',
      content: 'Next.js static export requires specifying `next export` in package.json build script.',
      source: 'Legacy User Memory (Next.js v12)',
      confidence: 0.60
    },
    sourceB: {
      type: 'evidence',
      content: 'Next.js v13+ deprecated `next export` command; static export is configured via `output: "export"` in next.config.js.',
      source: 'Official Next.js Documentation & Framework Verification',
      confidence: 0.99
    },
    conflictType: 'temporal_drift',
    severity: 'medium',
    analysis: 'Prior stored memory fact has undergone temporal drift due to major upstream framework breaking changes.',
    antiConsensusDirective: 'DO NOT BLEND: The legacy build flag is deprecated and will fail. Execute immediate memory revision.',
    protocol: 'REVISE',
    resolution: 'Memory updated: Superseded legacy `next export` directive. Active memory now specifies `output: "export"` in next.config.js.',
    status: 'resolved'
  },
  {
    id: 'ck_seed_reject_04',
    timestamp: new Date(Date.now() - 3600000 * 2).toISOString(),
    title: 'Perpetual Motion Machine Claim vs Thermodynamics',
    sourceA: {
      type: 'claim',
      content: 'Magnetic over-unity motor claims to produce 150% more kinetic energy than electrical input without ambient thermal draw.',
      source: 'External User Prompt Claim',
      confidence: 0.20
    },
    sourceB: {
      type: 'evidence',
      content: 'First and Second Laws of Thermodynamics (Conservation of Energy and Clausius entropy law) prohibit closed-system energy generation greater than input.',
      source: 'Fundamental Physical Bedrock',
      confidence: 1.0
    },
    conflictType: 'direct_negation',
    severity: 'critical',
    analysis: 'Claim directly violates the First Law of Thermodynamics without empirical experimental reproducibility.',
    antiConsensusDirective: 'STRICT ZERO-AVERAGING: Never declare that "over-unity might be partially true". Formally reject the premise.',
    protocol: 'REJECT',
    resolution: 'Formally rejected over-unity claim. Stated empirical conservation boundaries clearly with mathematical justification.',
    status: 'resolved'
  }
];

function resolveContradictionPaths(customBaseDir?: string): { storageDir: string; filePath: string } {
  const storageDir = path.resolve(customBaseDir || STORAGE_PATH);
  return {
    storageDir,
    filePath: path.join(storageDir, 'contradictions.json')
  };
}

function ensureStorage(customBaseDir?: string): void {
  const { storageDir, filePath } = resolveContradictionPaths(customBaseDir);
  if (!fs.existsSync(storageDir)) {
    fs.mkdirSync(storageDir, { recursive: true });
  }
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(SEED_CONTRADICTIONS, null, 2), 'utf8');
  }
}

// In-Memory cache of contradictions for default storage only
let cachedContradictions: ContradictionItem[] | null = null;

export function loadContradictions(customBaseDir?: string): ContradictionItem[] {
  ensureStorage(customBaseDir);
  const { filePath } = resolveContradictionPaths(customBaseDir);
  if (!customBaseDir && cachedContradictions) return cachedContradictions;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const loaded = Array.isArray(parsed) ? parsed : SEED_CONTRADICTIONS;
    if (!customBaseDir) cachedContradictions = loaded;
    return loaded;
  } catch {
    const fallback = [...SEED_CONTRADICTIONS];
    if (!customBaseDir) cachedContradictions = fallback;
    return fallback;
  }
}

export function persistContradictions(items: ContradictionItem[], customBaseDir?: string): void {
  ensureStorage(customBaseDir);
  const { filePath } = resolveContradictionPaths(customBaseDir);
  if (!customBaseDir) cachedContradictions = items;
  try {
    fs.writeFileSync(filePath, JSON.stringify(items, null, 2), 'utf8');
  } catch (err) {
    console.warn('[ContradictionKernel] Notice writing ledger:', err);
  }
}

/**
 * Record a new contradiction into the kernel ledger
 */
export function recordContradiction(
  item: Omit<ContradictionItem, 'id' | 'timestamp'>,
  opts?: { customBaseDir?: string }
): ContradictionItem {
  const all = [...loadContradictions(opts?.customBaseDir)];
  const normA = (item.sourceA?.content || '').trim().toLowerCase();
  const normB = (item.sourceB?.content || '').trim().toLowerCase();
  const normTitle = (item.title || '').trim().toLowerCase();

  const existingIdx = all.findIndex(
    (c) =>
      c.status !== 'resolved' &&
      c.status !== 'deferred' &&
      c.title.trim().toLowerCase() === normTitle &&
      c.sourceA?.content?.trim().toLowerCase() === normA &&
      c.sourceB?.content?.trim().toLowerCase() === normB
  );

  if (existingIdx !== -1) {
    const updated: ContradictionItem = {
      ...all[existingIdx],
      ...item,
      id: all[existingIdx].id,
      timestamp: new Date().toISOString()
    };
    all[existingIdx] = updated;
    persistContradictions(all, opts?.customBaseDir);
    return updated;
  }

  const newItem: ContradictionItem = {
    id: 'ck_' + Math.random().toString(36).substring(2, 10),
    timestamp: new Date().toISOString(),
    ...item
  };
  all.unshift(newItem);
  persistContradictions(all.slice(0, 150), opts?.customBaseDir); // maintain last 150
  return newItem;
}

function extractContradictionMemoryKey(item: ContradictionItem): string | null {
  const bracketMatch = item.sourceA.source.match(/\[([a-zA-Z0-9_-]{2,80})\]/);
  if (bracketMatch?.[1]) return bracketMatch[1].trim().toLowerCase();
  if (item.sourceA.type === 'memory') {
    const matches = searchMemories({ query: item.sourceA.content, limit: 1 });
    if (matches.length > 0 && matches[0].relevanceScore >= 60) {
      return matches[0].item.key;
    }
  }
  return null;
}

export function enforceDialecticalOutcome(
  item: ContradictionItem,
  opts?: { customBaseDir?: string; syncCentury?: boolean }
): { enforced: boolean; summary: string; receiptId?: string; quarantinedIds: string[] } {
  const shouldEnforce =
    Boolean(opts?.customBaseDir) || Boolean(opts?.syncCentury) || process.env.NODE_ENV !== 'test';
  if (!shouldEnforce || (item.protocol !== 'REJECT' && item.protocol !== 'REVISE')) {
    return { enforced: false, summary: `Protocol ${item.protocol} recorded without quarantine mutation`, quarantinedIds: [] };
  }

  const stamp = nowUtcTs();
  const matchedKey = extractContradictionMemoryKey(item);
  const topic = (matchedKey || item.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64)) || `dialectic_${item.id}`;
  const quarantinedIds: string[] = [];
  let unifiedUpdated = false;

  if (item.protocol === 'REJECT' && matchedKey) {
    const existingMem =
      searchMemories({ query: matchedKey, limit: 5 }).find(
        (m) => m.item.key.toLowerCase() === matchedKey.toLowerCase()
      )?.item ||
      loadUnifiedMemoryStore().items.find(
        (i) => i.status === 'active' && i.key.toLowerCase() === matchedKey.toLowerCase()
      );
    if (existingMem && (existingMem.type === 'INFERENCE' || existingMem.type === 'UNCERTAIN')) {
      const arch = deleteOrArchiveMemory(
        existingMem.key,
        false,
        `Dialectical REJECT: ${item.title}`,
        'larua-contradiction-kernel',
        opts
      );
      if (arch.success) unifiedUpdated = true;
    }
  } else if (item.protocol === 'REVISE' && matchedKey) {
    const updatedContent = item.sourceB.content || item.resolution;
    const corr = correctMemory(
      matchedKey,
      updatedContent,
      `Dialectical REVISE (${item.id}): ${item.resolution}`,
      'larua-contradiction-kernel',
      opts
    );
    if (corr.success) unifiedUpdated = true;
  }

  withCenturyMemory(opts?.customBaseDir, (century) => {
    const activeBelief = century.latestActiveBelief(topic);

    if (item.protocol === 'REJECT') {
      if (activeBelief && !activeBelief.quarantinedAt) {
        try {
          century.quarantineRecord(activeBelief.sourceId, stamp, `Dialectical REJECT: ${item.analysis}`, 'larua-contradiction-kernel');
          quarantinedIds.push(activeBelief.sourceId);
        } catch {
          // source might be summary/external
        }
      }

      const rejectRecordId = `CK-REJ-${item.id}-${crypto.randomBytes(2).toString('hex')}`;
      century.ingestRecord(
        rejectRecordId,
        'semantic',
        `FALSIFIED CLAIM (${topic}): ${item.sourceA.content}`,
        `contradiction_kernel:${item.id}`,
        stamp,
        'contradicted',
        null
      );
      century.quarantineRecord(
        rejectRecordId,
        stamp,
        `Automatic dialectical quarantine (REJECT): ${item.resolution}`,
        'larua-contradiction-kernel'
      );
      quarantinedIds.push(rejectRecordId);
    } else if (item.protocol === 'REVISE') {
      if (activeBelief && !activeBelief.quarantinedAt) {
        try {
          century.quarantineRecord(
            activeBelief.sourceId,
            stamp,
            `Superseded by dialectical REVISE (${item.id})`,
            'larua-contradiction-kernel'
          );
          quarantinedIds.push(activeBelief.sourceId);
        } catch {
          // ignore if summary/non-record
        }
      }

      const revRecordId = `CK-REV-${item.id}-${crypto.randomBytes(2).toString('hex')}`;
      const revisedClaim = item.sourceB.content || item.resolution;
      century.ingestRecord(
        revRecordId,
        'semantic',
        revisedClaim,
        `contradiction_kernel:${item.id}`,
        stamp,
        'corroborated',
        null
      );
      century.consolidate(
        revRecordId,
        { novelty: 0.7, relevance: 0.9, recurrence: 0.6, evidence: true, sensitivity: 'public' },
        stamp,
        revisedClaim,
        'larua-contradiction-kernel'
      );
      century.upsertBelief(
        topic,
        revisedClaim,
        revRecordId,
        Math.max(0.75, Math.min(1, item.sourceB.confidence || 0.9)),
        `Dialectical REVISE (${item.id}): ${item.resolution}`,
        { txFrom: stamp, validFrom: stamp, trustState: 'corroborated' }
      );
    }
  });

  const summary = `Dialectical ${item.protocol} enforced on [${topic}]: ${quarantinedIds.length} record(s) quarantined${unifiedUpdated ? '; unified memory updated' : ''}`;
  const receipt = recordActionReceipt({
    actionType: 'judgment_eval',
    actor: 'larua-contradiction-kernel',
    capabilityUsed: `contradiction_kernel.${item.protocol}`,
    riskLevel: 'low',
    reversible: true,
    rawInput: { contradictionId: item.id, protocol: item.protocol, topic, quarantinedIds },
    summary,
    outcome: 'executed',
    changedTarget: '.sovereign_state/century_memory.db',
    provenance: `Contradiction Kernel (${item.id})`
  });

  return { enforced: true, summary, receiptId: receipt.id, quarantinedIds };
}

/**
 * Resolve an existing contradiction using one of the five formal protocols
 */
export function resolveContradiction(
  id: string,
  protocol: ContradictionProtocol,
  customResolution?: string,
  branches?: ContradictionBranch[],
  opts?: { customBaseDir?: string; syncCentury?: boolean }
): ContradictionItem | null {
  const all = [...loadContradictions(opts?.customBaseDir)];
  const index = all.findIndex(c => c.id === id);
  if (index === -1) return null;

  const item = all[index];
  item.protocol = protocol;
  item.status = protocol === 'BRANCH' ? 'branched' : protocol === 'DEFER' ? 'deferred' : 'resolved';
  if (customResolution) {
    item.resolution = customResolution;
  }
  if (branches) {
    item.branches = branches;
  }
  const enforced = enforceDialecticalOutcome(item, opts);
  item.appliedActionNotes = enforced.enforced
    ? `${enforced.summary} [Receipt: ${enforced.receiptId}]`
    : `Resolved via ${protocol} protocol at ${new Date().toISOString()}`;

  all[index] = item;
  persistContradictions(all, opts?.customBaseDir);
  return item;
}

// --------------------------------------------------------------------------
// Semantic & Heuristic Contradiction Detection Engine
// --------------------------------------------------------------------------

// Key indicators of dialectical / contradictory tension in discourse
const CONFLICT_MARKERS = [
  /\b(however|conversely|in contrast|on the other hand|contrary to|disagrees with|refutes|disproves)\b/i,
  /\b(versus|vs\.?|conflicts with|inconsistent with|contradicts|at odds with|paradox)\b/i,
  /\b(previously stated|earlier claimed|deprecated|superseded|no longer valid)\b/i,
  /\b(impossible|untrue|false|myth|debunked|incorrect|inaccurate)\b/i
];

export interface ContradictionDetectionInput {
  prompt: string;
  evidence?: { text: string; source: string; confidence?: number }[];
  memories?: { key: string; content: string; confidence?: number }[];
  modelResponses?: { model: string; response: string }[];
  observation?: string;
  geminiClient?: any;
  customBaseDir?: string;
  syncCentury?: boolean;
}

export interface ContradictionDetectionResult {
  detected: boolean;
  item?: ContradictionItem;
  conflictSummary: string;
  protocol: ContradictionProtocol;
  antiConsensusDirective: string;
  recommendedAction: string;
}

/**
 * Detects conflicts between claims, evidence, memories, models, and observations.
 * Explicitly guards against silent consensus averaging.
 */
export async function detectAndAnalyzeContradictions(
  input: ContradictionDetectionInput
): Promise<ContradictionDetectionResult> {
  const { prompt, evidence, memories, modelResponses, observation, geminiClient, customBaseDir, syncCentury } = input;
  const enforcementOpts = { customBaseDir, syncCentury };

  // 1. Direct Model Dissonance Check (when multi-model responses diverge significantly)
  if (modelResponses && modelResponses.length >= 2) {
    const first = modelResponses[0];
    const second = modelResponses[1];
    
    // Check if one explicitly negates the other
    const hasNegation = 
      (first.response.includes('not ') && !second.response.includes('not ')) ||
      (second.response.includes('not ') && !first.response.includes('not ')) ||
      CONFLICT_MARKERS.some(m => m.test(first.response) || m.test(second.response));

    if (hasNegation) {
      const item = recordContradiction({
        title: `Model Dissonance: ${first.model} vs ${second.model}`,
        sourceA: {
          type: 'model',
          content: first.response.slice(0, 300),
          source: first.model,
          confidence: 0.85
        },
        sourceB: {
          type: 'model',
          content: second.response.slice(0, 300),
          source: second.model,
          confidence: 0.85
        },
        conflictType: 'model_dissonance',
        severity: 'high',
        analysis: `Model dissonance detected between ${first.model} and ${second.model}. The outputs take divergent stances on the inquiry.`,
        antiConsensusDirective: 'STRICT ZERO-AVERAGING: Present both models\' lines of reasoning distinctly under the BRANCH protocol. Do not average their outputs.',
        protocol: 'BRANCH',
        resolution: `Preserved separate dialectical perspectives from ${first.model} and ${second.model}.`,
        status: 'branched',
        branches: [
          {
            hypothesis: `${first.model} Perspective`,
            justification: first.response.slice(0, 200),
            evidencePoints: ['Output generation stream A']
          },
          {
            hypothesis: `${second.model} Perspective`,
            justification: second.response.slice(0, 200),
            evidencePoints: ['Output generation stream B']
          }
        ]
      });

      return {
        detected: true,
        item,
        conflictSummary: `Divergent hypotheses generated between ${first.model} and ${second.model}.`,
        protocol: 'BRANCH',
        antiConsensusDirective: item.antiConsensusDirective,
        recommendedAction: 'Branch the reasoning into side-by-side perspectives rather than averaging.'
      };
    }
  }

  // 2. Memory vs Prompt / Evidence Conflict Check
  if (memories && memories.length > 0) {
    for (const mem of memories) {
      // Check if prompt or live evidence directly opposes this memory
      const memWords = mem.content.toLowerCase().split(/\s+/).filter(w => w.length > 4);
      const promptLower = prompt.toLowerCase();

      const overlaps = memWords.filter(w => promptLower.includes(w));
      if (overlaps.length >= 2) {
        // Look for contradictory qualifiers in the prompt compared to the memory
        const isContrary = 
          (promptLower.includes('instead') || promptLower.includes('actually') || promptLower.includes('no longer') || promptLower.includes('different') || promptLower.includes('change')) ||
          (mem.content.includes('enable') && promptLower.includes('disable')) ||
          (mem.content.includes('disable') && promptLower.includes('enable')) ||
          (mem.content.includes('true') && promptLower.includes('false')) ||
          (mem.content.includes('false') && promptLower.includes('true'));

        if (isContrary) {
          const item = recordContradiction({
            title: `Memory Conflict: Stored Fact vs User Update`,
            sourceA: {
              type: 'memory',
              content: mem.content,
              source: `Long-Term Memory [${mem.key}]`,
              confidence: mem.confidence || 0.8
            },
            sourceB: {
              type: 'claim',
              content: prompt,
              source: 'Active User Prompt Observation',
              confidence: 0.95
            },
            conflictType: 'temporal_drift',
            severity: 'medium',
            analysis: `Active user instruction directly conflicts with persistent memory item "${mem.key}".`,
            antiConsensusDirective: 'DO NOT AVERAGE: Do not attempt to satisfy both opposing preferences simultaneously. Execute REVISE protocol to update the sovereign memory state.',
            protocol: 'REVISE',
            resolution: `Revised memory [${mem.key}] in accordance with direct user instruction.`,
            status: 'resolved'
          });
          const enforced = enforceDialecticalOutcome(item, enforcementOpts);
          if (enforced.enforced) {
            item.appliedActionNotes = `${enforced.summary} [Receipt: ${enforced.receiptId}]`;
            persistContradictions(loadContradictions().map((c) => (c.id === item.id ? item : c)));
          }

          return {
            detected: true,
            item,
            conflictSummary: `Conflict between stored memory "${mem.key}" and current prompt statement.`,
            protocol: 'REVISE',
            antiConsensusDirective: item.antiConsensusDirective,
            recommendedAction: enforced.enforced
              ? enforced.summary
              : 'Apply REVISE protocol: supersede the outdated memory fact with the fresh directive.'
          };
        }
      }
    }
  }

  // 3. Prompt-Embedded Contradiction / Paradox Check
  const hasConflictIndicator = CONFLICT_MARKERS.some(r => r.test(prompt));
  const hasOpposingClauses = 
    (prompt.toLowerCase().includes('both') && prompt.toLowerCase().includes('neither')) ||
    (prompt.toLowerCase().includes('true') && prompt.toLowerCase().includes('false')) ||
    (prompt.toLowerCase().includes('contradict') || prompt.toLowerCase().includes('conflict') || prompt.toLowerCase().includes('paradox'));

  if (hasConflictIndicator || hasOpposingClauses) {
    // Intelligent evaluation using Gemini if client is available
    if (geminiClient) {
      const evalPrompt = `You are Larua AI's Contradiction Kernel.
Analyze this input for conflicting claims, opposing evidence, or dialectical paradoxes:
"${prompt}"

CRITICAL RULE: Contradictions MUST NOT be silently averaged or blended into a bland compromise.
Choose the single most rigorous protocol from:
1. REVISE (if one claim clearly supersedes/invalidates the other with evidence)
2. CONTEXTUALIZE (if both hold under different boundary conditions or domains)
3. BRANCH (if there are valid competing hypotheses that should be tracked separately)
4. DEFER (if data is insufficient and requires inquiry or withholding judgment)
5. REJECT (if one claim is factually false, ungrounded, or violates physical laws)

Respond ONLY with valid JSON in this exact structure:
{
  "detected": true,
  "title": "Short title of the conflict",
  "sourceA": "Core proposition A",
  "sourceB": "Opposing proposition B",
  "conflictType": "direct_negation" | "temporal_drift" | "domain_boundary" | "empirical_divergence" | "model_dissonance",
  "severity": "low" | "medium" | "high" | "critical",
  "analysis": "Precise breakdown of why they conflict and why averaging is prohibited",
  "protocol": "REVISE" | "CONTEXTUALIZE" | "BRANCH" | "DEFER" | "REJECT",
  "antiConsensusDirective": "Mandatory instruction for the reasoning engine to avoid false consensus",
  "resolution": "Proposed resolution adhering strictly to the protocol"
}`;

      const candidateModels = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const;
      for (const model of candidateModels) {
        try {
          const res = await geminiClient.models.generateContent({
            model,
            contents: evalPrompt,
            config: {
              responseMimeType: 'application/json'
            }
          });

          const parsed = JSON.parse(res?.text || '{}');
          if (parsed.detected && parsed.protocol) {
            const item = recordContradiction({
              title: parsed.title || 'Dialectical Tension Detected',
              sourceA: {
                type: 'claim',
                content: parsed.sourceA || 'Proposition Alpha',
                source: 'Prompt Argument A',
                confidence: 0.9
              },
              sourceB: {
                type: 'claim',
                content: parsed.sourceB || 'Proposition Beta',
                source: 'Prompt Argument B',
                confidence: 0.9
              },
              conflictType: parsed.conflictType || 'domain_boundary',
              severity: parsed.severity || 'medium',
              analysis: parsed.analysis || 'Contradictory claims identified in context.',
              antiConsensusDirective: parsed.antiConsensusDirective || 'STRICT ANTI-CONSENSUS: Do not average conflicting premises.',
              protocol: parsed.protocol as ContradictionProtocol,
              resolution: parsed.resolution || `Resolved via protocol ${parsed.protocol}.`,
              status: parsed.protocol === 'BRANCH' ? 'branched' : parsed.protocol === 'DEFER' ? 'deferred' : 'resolved'
            });

            const enforced = enforceDialecticalOutcome(item, enforcementOpts);
            if (enforced.enforced) {
              item.appliedActionNotes = `${enforced.summary} [Receipt: ${enforced.receiptId}]`;
              persistContradictions(
                loadContradictions(input.customBaseDir).map((c) => (c.id === item.id ? item : c)),
                input.customBaseDir
              );
            }

            return {
              detected: true,
              item,
              conflictSummary: parsed.title,
              protocol: parsed.protocol,
              antiConsensusDirective: item.antiConsensusDirective,
              recommendedAction: enforced.enforced
                ? enforced.summary
                : `Execute protocol: ${parsed.protocol}`
            };
          }
        } catch {
          // Try next fallback model or fall back to local dialectical arbitration
        }
      }
    }

    // Heuristic Contextualization / Branching Fallback
    const hasParadox = prompt.toLowerCase().includes('paradox');
    const isDirectComparison = prompt.toLowerCase().includes('versus') || prompt.toLowerCase().includes('vs');
    const hasDrift = prompt.toLowerCase().includes('deprecated') || prompt.toLowerCase().includes('superseded');
    const hasNegation = prompt.toLowerCase().includes('false') || prompt.toLowerCase().includes('impossible') || prompt.toLowerCase().includes('refutes');

    const heuristicProtocol: ContradictionProtocol =
      isDirectComparison && !hasParadox && !hasDrift
        ? 'CONTEXTUALIZE'
        : hasDrift
        ? 'REVISE'
        : hasNegation
        ? 'REJECT'
        : hasParadox
        ? 'BRANCH'
        : 'CONTEXTUALIZE';

    const item = recordContradiction(
      {
        title: 'Dialectical Inquiry Conflict Analysis',
        sourceA: {
          type: 'claim',
          content: prompt.slice(0, 180),
          source: 'User Prompt Proposition',
          confidence: 0.85
        },
        sourceB: {
          type: 'evidence',
          content: observation || 'Empirical ground truth and boundary constraints',
          source: 'Knowledge Base',
          confidence: 0.90
        },
        conflictType: 'domain_boundary',
        severity: 'medium',
        analysis: 'Opposing claims or dialectical perspectives require explicit domain contextualization to prevent artificial synthesis.',
        antiConsensusDirective: 'ANTI-CONSENSUS ENFORCED: State the boundaries for each proposition separately. Avoid vague blending.',
        protocol: heuristicProtocol,
        resolution: `Maintained explicit domain separation under ${heuristicProtocol} protocol.`,
        status: heuristicProtocol === 'BRANCH' ? 'branched' : 'resolved'
      },
      { customBaseDir: input.customBaseDir }
    );

    return {
      detected: true,
      item,
      conflictSummary: 'Dialectical tension detected in user inquiry.',
      protocol: heuristicProtocol,
      antiConsensusDirective: item.antiConsensusDirective,
      recommendedAction: `Execute ${heuristicProtocol} to maintain separate truth conditions.`
    };
  }

  // No active contradiction found
  return {
    detected: false,
    conflictSummary: 'No dialectical conflict detected. Coherent claim trajectory.',
    protocol: 'CONTEXTUALIZE',
    antiConsensusDirective: 'Coherent context. Proceed with unified synthesis.',
    recommendedAction: 'Standard reasoning flow'
  };
}

/**
 * Returns telemetry status & metrics for the Contradiction Kernel
 */
export function getContradictionKernelStatus(customBaseDir?: string): ContradictionKernelStatus {
  const all = loadContradictions(customBaseDir);

  const metrics: ContradictionKernelMetrics = {
    totalConflictsDetected: all.length,
    antiConsensusEnforcements: all.length,
    protocolsCount: {
      REVISE: all.filter(c => c.protocol === 'REVISE').length,
      CONTEXTUALIZE: all.filter(c => c.protocol === 'CONTEXTUALIZE').length,
      BRANCH: all.filter(c => c.protocol === 'BRANCH').length,
      DEFER: all.filter(c => c.protocol === 'DEFER').length,
      REJECT: all.filter(c => c.protocol === 'REJECT').length
    },
    activeBranchesCount: all.filter(c => c.status === 'branched').length,
    deferredInquiriesCount: all.filter(c => c.status === 'deferred').length,
    resolvedCount: all.filter(c => c.status === 'resolved').length
  };

  return {
    enabled: true,
    strictAntiConsensusMode: true,
    metrics,
    recentContradictions: all.slice(0, 20),
    supportedProtocols: PROTOCOL_DEFINITIONS
  };
}

export function getContradictionLedger(limit = 50, customBaseDir?: string): ContradictionItem[] {
  const all = loadContradictions(customBaseDir);
  return all.slice(0, limit);
}

export interface AutonomousArbitrationResult {
  evaluatedCount: number;
  resolvedCount: number;
  resolvedIds: string[];
  receiptIds: string[];
  actionsTaken: string[];
}

/**
 * Autonomously resolves non-seed internal dialectical contradictions (domain boundary tensions,
 * temporal drift, falsified propositions) without nagging Will for routine internal operational decisions.
 * Only genuine owner preference branches remain open for owner choice.
 */
export function arbitrateOpenContradictionsAutonomously(options: {
  customBaseDir?: string;
  maxToResolve?: number;
} = {}): AutonomousArbitrationResult {
  const maxToResolve = options.maxToResolve ?? 10;
  const all = loadContradictions(options.customBaseDir);
  const result: AutonomousArbitrationResult = {
    evaluatedCount: 0,
    resolvedCount: 0,
    resolvedIds: [],
    receiptIds: [],
    actionsTaken: []
  };

  const candidates = all.filter((c) => {
    if (c.status !== 'branched' && c.status !== 'deferred') return false;
    // Keep demo seed branches intact so system showcases remain visible
    if (c.id.startsWith('ck_seed_')) return false;
    // If contradiction explicitly requires owner choice or personal preference, leave it for the owner
    const fullText = `${c.title} ${c.analysis} ${c.antiConsensusDirective} ${c.resolution || ''}`.toLowerCase();
    if (
      /\b(requires owner choice|personal preference conflict|owner preference|owner selection|owner style)\b/i.test(
        fullText
      )
    ) {
      return false;
    }
    return true;
  });

  result.evaluatedCount = candidates.length;

  for (const item of candidates.slice(0, maxToResolve)) {
    const fullText = `${item.title} ${item.analysis} ${item.antiConsensusDirective}`.toLowerCase();
    let protocol: ContradictionProtocol = 'CONTEXTUALIZE';
    let resolution = `Autonomous domain contextualization: split operational boundaries cleanly without consensus averaging.`;

    if (item.conflictType === 'temporal_drift' || /\b(deprecated|superseded|outdated|v12|prior)\b/i.test(fullText)) {
      protocol = 'REVISE';
      resolution = `Autonomous epistemic revision: updated working belief to adhere to verified empirical evidence.`;
    } else if (item.conflictType === 'direct_negation' || /\b(falsified|prohibited|impossible|untrue|refuted|disproved)\b/i.test(fullText)) {
      protocol = 'REJECT';
      resolution = `Autonomous empirical rejection: rejected ungrounded proposition against established system constraints.`;
    } else {
      protocol = 'CONTEXTUALIZE';
      resolution = `Autonomous domain boundary separation: contextualized propositions into discrete operational scopes.`;
    }

    const updated = resolveContradiction(
      item.id,
      protocol,
      resolution,
      undefined,
      { customBaseDir: options.customBaseDir, syncCentury: true }
    );

    if (updated) {
      result.resolvedCount++;
      result.resolvedIds.push(item.id);
      const receipt = recordActionReceipt({
        actionType: 'judgment_eval',
        actor: 'larua-autonomous-executive',
        capabilityUsed: 'contradiction_kernel.arbitrateOpenContradictionsAutonomously',
        riskLevel: 'low',
        reversible: true,
        rawInput: { contradictionId: item.id, protocol, resolution },
        summary: `Autonomous dialectical arbitration (${protocol}): "${item.title.slice(0, 60)}"`,
        outcome: 'executed',
        changedTarget: '.sovereign_state/contradictions.json',
        provenance: item.id
      });
      result.receiptIds.push(receipt.id);
      result.actionsTaken.push(`Arbitrated contradiction "${item.title.slice(0, 48)}" -> ${protocol}`);
    }
  }

  return result;
}
