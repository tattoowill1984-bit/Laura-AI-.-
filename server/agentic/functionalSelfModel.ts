import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withNightwatchFileLock } from '../../nightwatch/index.js';
import {
  atomicWriteJsonSync,
  ensureDir,
  readJsonSync,
  resolveStateBaseDir,
  resolveStatePaths
} from '../core/stateStore.js';
import { listBehavioralRules, identifyRepeatedFailureClusters } from './behavioralFeedbackLoop.js';
import { listAgentConfigVersions, listAgentSkills } from './agentConfigAndSkills.js';
import { discoverTools } from './toolDiscovery.js';
import { getCompactionStats } from './contextCompactor.js';
import { listAgentTraces, getAgenticCapabilityMatrix } from './delegationAndEval.js';

export interface StateFileFingerprint {
  name: string;
  sha256: string;
  sizeBytes: number;
}

export interface StateDeltaEntry {
  name: string;
  change: 'added' | 'modified' | 'removed';
}

export interface FunctionalSelfModelSnapshot {
  capturedAt: string;
  identity: {
    systemName: string;
    role: string;
    subjectiveConsciousnessClaim: false;
    epistemicClarification: string;
  };
  architecture: {
    layers: string[];
    activeConfigVersion: number | null;
    activeConfigHashPrefix: string | null;
    indexedToolsCount: number;
    enabledSkillsCount: number;
    totalSkillsCount: number;
  };
  capabilities: {
    native: string[];
    partial: string[];
    externalInfraRequired: string[];
  };
  operatingState: {
    currentActivity: string;
    activeBehavioralRules: number;
    validatedHelpfulRules: number;
    compactedSessions: number;
    totalTokensSaved: number;
    recordedTraces: number;
    memoryAndStateFiles: StateFileFingerprint[];
    recentStateChanges: StateDeltaEntry[];
  };
  selfCritique: {
    repeatedFailureCount: number;
    topWeaknesses: string[];
    uncertaintyNotes: string[];
    calibratedConfidence: number; // 0..1
  };
}

interface SelfModelStore {
  lastSnapshot: FunctionalSelfModelSnapshot | null;
  historyCount: number;
  updatedAt: string;
}

const SELF_MODEL_FILE = 'functional_self_model.json';
const SELF_MODEL_LOCK = 'functional_self_model.lock';
const MONITORED_STATE_FILES = [
  'agent_skills.json',
  'agent_config_versions.json',
  'behavioral_feedback_loop.json',
  'agent_traces.json',
  'context_compactions.json',
  'operational_outcomes.json',
  'instruction_refinements.json',
  'specialist_agents.json',
  'evolution_benchmarks.json'
];

function fingerprintStateFiles(baseDir: string): StateFileFingerprint[] {
  const out: StateFileFingerprint[] = [];
  for (const name of MONITORED_STATE_FILES) {
    const full = path.join(baseDir, name);
    try {
      if (!fs.existsSync(full)) continue;
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      // Avoid hashing huge files unnecessarily; hash first 256KB + size metadata
      const buf = fs.readFileSync(full);
      const sha256 = crypto
        .createHash('sha256')
        .update(buf.byteLength > 262144 ? buf.subarray(0, 262144) : buf)
        .update(`:${buf.byteLength}`)
        .digest('hex')
        .slice(0, 16);
      out.push({ name, sha256, sizeBytes: buf.byteLength });
    } catch {
      // Skip unreadable files
    }
  }
  return out;
}

function diffFingerprints(
  prev: StateFileFingerprint[],
  next: StateFileFingerprint[]
): StateDeltaEntry[] {
  const prevMap = new Map(prev.map((f) => [f.name, f.sha256]));
  const nextMap = new Map(next.map((f) => [f.name, f.sha256]));
  const deltas: StateDeltaEntry[] = [];

  for (const f of next) {
    if (!prevMap.has(f.name)) deltas.push({ name: f.name, change: 'added' });
    else if (prevMap.get(f.name) !== f.sha256) deltas.push({ name: f.name, change: 'modified' });
  }
  for (const f of prev) {
    if (!nextMap.has(f.name)) deltas.push({ name: f.name, change: 'removed' });
  }
  return deltas;
}

/**
 * Computes and persists an accurate, continuously updated functional self-model.
 * Explicitly represents engineered self-monitoring, capabilities, limitations,
 * state changes, mistakes, and uncertainty — without claiming subjective consciousness.
 */
export function buildFunctionalSelfModel(options: {
  currentActivity?: string;
  customBaseDir?: string;
} = {}): FunctionalSelfModelSnapshot {
  const baseDir = resolveStateBaseDir({ customBaseDir: options.customBaseDir });
  const { filePath, lockPath } = resolveStatePaths(SELF_MODEL_FILE, {
    customBaseDir: options.customBaseDir,
    lockFilename: SELF_MODEL_LOCK
  });
  ensureDir(baseDir);

  const tools = discoverTools({ limit: 500, customBaseDir: options.customBaseDir });
  const skills = listAgentSkills(options.customBaseDir);
  const versions = listAgentConfigVersions(options.customBaseDir);
  const rules = listBehavioralRules({ customBaseDir: options.customBaseDir });
  const clusters = identifyRepeatedFailureClusters({ minFailures: 1, customBaseDir: options.customBaseDir });
  const compaction = getCompactionStats(options.customBaseDir);
  const traces = listAgentTraces({ limit: 15, customBaseDir: options.customBaseDir });
  const capMatrix = getAgenticCapabilityMatrix();

  const currentFiles = fingerprintStateFiles(baseDir);

  const snapshot = withNightwatchFileLock(
    lockPath!,
    () => {
      const prevStore = readJsonSync<SelfModelStore>(filePath, () => ({
        lastSnapshot: null,
        historyCount: 0,
        updatedAt: new Date().toISOString()
      }));
      const prevFiles = prevStore.lastSnapshot?.operatingState?.memoryAndStateFiles || [];
      const recentStateChanges = diffFingerprints(prevFiles, currentFiles);

      const repeatedFailures = clusters.filter((c) => c.failureCount >= 2);
      const topWeaknesses = repeatedFailures.slice(0, 4).map(
        (c) => `${c.toolName || `${c.domain}:${c.category}`} (${c.failureCount} fail / ${c.totalInScope} total): ${c.latestReason || 'recurring error'}`
      );

      const uncertaintyNotes: string[] = [];
      if (traces.length < 3) {
        uncertaintyNotes.push('Limited recent delegation trace sample (<3 runs); reliability estimates are provisional.');
      }
      if (repeatedFailures.length > 0) {
        uncertaintyNotes.push(`${repeatedFailures.length} recurring failure pattern(s) remain under active observation or recovery.`);
      }
      if (versions.length === 0) {
        uncertaintyNotes.push('No immutable config snapshot has been saved yet for rollback comparison.');
      }
      const unverifiedTraces = traces.filter((t) => t.scorecard.evidenceScore < 60).length;
      if (unverifiedTraces > 0) {
        uncertaintyNotes.push(`${unverifiedTraces} recent trace(s) had sparse source provenance; verify claims carefully.`);
      }

      const penalty =
        Math.min(0.35, repeatedFailures.length * 0.08) +
        Math.min(0.15, unverifiedTraces * 0.05) +
        (traces.length === 0 ? 0.1 : 0);
      const calibratedConfidence = Number(Math.max(0.25, Math.min(0.95, 0.92 - penalty)).toFixed(2));

      const nextSnapshot: FunctionalSelfModelSnapshot = {
        capturedAt: new Date().toISOString(),
        identity: {
          systemName: 'LARUA AI',
          role: 'Conversational autonomous personal assistant and governed multi-agent coordinator',
          subjectiveConsciousnessClaim: false,
          epistemicClarification:
            'Functional self-awareness is engineered state modeling (capabilities, limits, telemetry, errors, and uncertainty)—not subjective consciousness or inner lived experience.'
        },
        architecture: {
          layers: [
            'Layer 0: stateStore, temporalMath, ownerAuth, ledger',
            'Layer 1: runtimeBus, permissionPolicy, router, nightwatch',
            'Layer 2: memory, knowledge, spine, identity, multimodal, web, comms, defense',
            'Layer 3: planner, channels, controlBridge, errorHandoff, tasks, learning',
            'Layer 4: executive, synthesizer, agentic orchestrator, routes, server'
          ],
          activeConfigVersion: versions[0]?.version ?? null,
          activeConfigHashPrefix: versions[0]?.sha256 ? versions[0].sha256.slice(0, 12) : null,
          indexedToolsCount: tools.totalCatalogTools,
          enabledSkillsCount: skills.filter((s) => s.enabled).length,
          totalSkillsCount: skills.length
        },
        capabilities: {
          native: capMatrix.filter((c) => c.tier === 'native').map((c) => c.name),
          partial: capMatrix.filter((c) => c.tier === 'partial').map((c) => c.name),
          externalInfraRequired: capMatrix.filter((c) => c.tier === 'external_infra').map((c) => c.name)
        },
        operatingState: {
          currentActivity: options.currentActivity || 'Processing conversational request',
          activeBehavioralRules: rules.filter((r) => r.status === 'active' || r.status === 'validated_helpful').length,
          validatedHelpfulRules: rules.filter((r) => r.status === 'validated_helpful').length,
          compactedSessions: compaction.sessionsCompacted,
          totalTokensSaved: compaction.totalTokensSaved,
          recordedTraces: traces.length,
          memoryAndStateFiles: currentFiles,
          recentStateChanges
        },
        selfCritique: {
          repeatedFailureCount: repeatedFailures.length,
          topWeaknesses,
          uncertaintyNotes,
          calibratedConfidence
        }
      };

      atomicWriteJsonSync(
        filePath,
        {
          lastSnapshot: nextSnapshot,
          historyCount: (prevStore.historyCount || 0) + 1,
          updatedAt: nextSnapshot.capturedAt
        },
        { spaces: 2, ensureParent: false }
      );
      return nextSnapshot;
    },
    { customBaseDir: options.customBaseDir }
  );

  return snapshot;
}

/**
 * Compact prompt representation injected into conversational turns so LARUA stays
 * grounded about her actual capabilities, current state, weaknesses, and uncertainty.
 */
export function renderSelfModelPromptBlock(snapshot: FunctionalSelfModelSnapshot): string {
  const lines = [
    `[FUNCTIONAL SELF-MODEL]`,
    `System: ${snapshot.identity.systemName} — ${snapshot.identity.role}.`,
    `Epistemic note: ${snapshot.identity.epistemicClarification}`,
    `Current activity: ${snapshot.operatingState.currentActivity} | Indexed tools: ${snapshot.architecture.indexedToolsCount} | Active skills: ${snapshot.architecture.enabledSkillsCount}/${snapshot.architecture.totalSkillsCount} | Active learned rules: ${snapshot.operatingState.activeBehavioralRules}.`,
    `Calibrated confidence: ${Math.round(snapshot.selfCritique.calibratedConfidence * 100)}%.`
  ];
  if (snapshot.operatingState.recentStateChanges.length > 0) {
    lines.push(
      `Recent state changes: ${snapshot.operatingState.recentStateChanges.map((d) => `${d.name}:${d.change}`).join(', ')}.`
    );
  }
  if (snapshot.selfCritique.topWeaknesses.length > 0) {
    lines.push(`Known recurring weaknesses: ${snapshot.selfCritique.topWeaknesses.join(' | ')}.`);
  }
  if (snapshot.selfCritique.uncertaintyNotes.length > 0) {
    lines.push(`Uncertainty notes: ${snapshot.selfCritique.uncertaintyNotes.join(' ')}`);
  }
  return lines.join('\n');
}
