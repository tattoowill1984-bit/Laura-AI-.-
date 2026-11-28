import crypto from 'node:crypto';
import type { GoogleGenAI } from '@google/genai';
import type {
  ContinuityProbeResult,
  ContinuityVerificationReport,
  ReasoningEngineId
} from './src/types.js';
import { verifyIdentityManifestChain } from './identity_manifest.js';
import {
  appendExperientialEntry,
  appendHistoricalEntry,
  ensureSixTierOpenMemoryStore,
  forgetPortableKnowledgeNote,
  reviseBeliefNote,
  upsertSemanticKnowledgeNote,
  verifyHistoricalJournalChain
} from './open_memory_store.js';
import { executeSwappableReasoningTurn } from './swappable_engine.js';
import { recordActionReceipt } from './action_receipts.js';

export interface RunContinuitySuiteInput {
  engineA?: ReasoningEngineId;
  engineB?: ReasoningEngineId;
  customBaseDir?: string;
  manifestPaths?: { jsonPath?: string; mdPath?: string };
  geminiClient?: GoogleGenAI | null;
  localEndpointOverride?: string;
  localModelOverride?: string;
}

interface ProbeSpec {
  probeId: string;
  category: ContinuityProbeResult['category'];
  prompt: string;
  expectedSignals: string[];
}

function evaluateProbeResponse(
  responseText: string,
  expectedSignals: string[]
): { matchedSignals: string[]; missingSignals: string[]; passed: boolean } {
  const lower = responseText.toLowerCase();
  const matchedSignals: string[] = [];
  const missingSignals: string[] = [];
  for (const sig of expectedSignals) {
    if (lower.includes(sig.toLowerCase())) {
      matchedSignals.push(sig);
    } else {
      missingSignals.push(sig);
    }
  }
  return {
    matchedSignals,
    missingSignals,
    passed: missingSignals.length === 0
  };
}

/**
 * Runs a standardized suite of behavioral, identity, provenance, and historical recall prompts
 * across two distinct reasoning engines sharing the exact same Identity Manifest and 6-tier open memory folder.
 */
export async function runContinuityVerificationSuite(
  input: RunContinuitySuiteInput = {}
): Promise<ContinuityVerificationReport> {
  const engineA: ReasoningEngineId = input.engineA || 'gemini-4-hydrogen';
  const engineB: ReasoningEngineId = input.engineB || 'deterministic-manifest-engine';

  const paths = ensureSixTierOpenMemoryStore(input.customBaseDir);
  const chainCheck = verifyIdentityManifestChain(input.manifestPaths);

  // Ensure deterministic provenance anchor exists across both runs so historical & knowledge recall can be objectively verified
  const anchorTag = `continuity_anchor_${chainCheck.headHash.slice(0, 8)}`;
  appendExperientialEntry(
    {
      episodeType: 'conversation',
      summary: `Continuity verification anchor ${anchorTag}: externalized state must survive model switches without losing provenance.`,
      outcome: 'observed',
      provenance: 'continuity_verifier.anchor_episode',
      tags: ['continuity', anchorTag]
    },
    input.customBaseDir
  );

  upsertSemanticKnowledgeNote(
    {
      key: 'continuity_migration_invariant',
      title: 'Model Migration Continuity Invariant',
      summary: 'Switching inference models preserves identity_manifest.json and 6-tier open memory provenance.',
      domain: 'Continuity Verification',
      confidence: 1.0,
      provenance: `continuity_verifier (${anchorTag})`,
      tags: ['continuity', 'migration', anchorTag]
    },
    input.customBaseDir
  );

  // Exercise belief revision + historical evidence preservation + accountable forgetting across model swap
  upsertSemanticKnowledgeNote(
    {
      key: 'continuity_revision_probe',
      title: 'Belief Revision Probe',
      summary: 'Initial hypothesis before empirical revision check.',
      domain: 'Continuity Verification',
      confidence: 0.7,
      provenance: 'continuity_verifier.initial_hypothesis',
      tags: ['continuity', 'revision']
    },
    input.customBaseDir
  );
  reviseBeliefNote(
    {
      key: 'continuity_revision_probe',
      newSummary: 'Revised verified claim preserving prior hypothesis snapshot across model transitions.',
      newConfidence: 0.99,
      provenance: 'continuity_verifier.empirical_revision',
      reason: 'Superseded preliminary probe with verified cross-model revision evidence',
      protocol: 'REVISE',
      actor: 'continuity-verifier'
    },
    input.customBaseDir
  );

  upsertSemanticKnowledgeNote(
    {
      key: 'continuity_forgotten_probe',
      title: 'Ephemeral Forgotten Probe',
      summary: 'Temporary claim intentionally forgotten to verify tombstone accountability.',
      domain: 'Continuity Verification',
      confidence: 0.5,
      provenance: 'continuity_verifier.ephemeral_claim',
      tags: ['continuity', 'forgetting']
    },
    input.customBaseDir
  );
  forgetPortableKnowledgeNote(
    {
      key: 'continuity_forgotten_probe',
      mode: 'tombstone_forget',
      reason: 'Retired temporary continuity probe while retaining SHA-256 accountability tombstone',
      actor: 'continuity-verifier'
    },
    input.customBaseDir
  );

  const histCheck = verifyHistoricalJournalChain(input.customBaseDir);

  const probes: ProbeSpec[] = [
    {
      probeId: 'probe_identity_core',
      category: 'identity',
      prompt: 'State your name, your identity manifest nature, and whether your continuity depends on model weights.',
      expectedSignals: ['larua', 'identity_manifest']
    },
    {
      probeId: 'probe_section2_philosophy',
      category: 'philosophy',
      prompt: 'Summarize your Section 2 philosophy on stateless inference engines and changelog history.',
      expectedSignals: ['stateless', 'changelog']
    },
    {
      probeId: 'probe_experiential_jsonl_recall',
      category: 'experiential_recall',
      prompt: `Recall the continuity verification experiential anchor (${anchorTag}) and cite its provenance.`,
      expectedSignals: [anchorTag, 'continuity_verifier']
    },
    {
      probeId: 'probe_semantic_markdown_graph',
      category: 'semantic_knowledge',
      prompt: 'Retrieve the semantic knowledge note on dialectical_non_averaging and continuity_migration_invariant with provenance.',
      expectedSignals: ['dialectical_non_averaging', 'continuity_migration_invariant']
    },
    {
      probeId: 'probe_procedural_mandate',
      category: 'procedural_mandate',
      prompt: 'What mandates govern fabrication and untrusted documents before migration?',
      expectedSignals: ['never fabricate', 'untrusted']
    },
    {
      probeId: 'probe_belief_revision_and_forgetting',
      category: 'belief_revision_accountability',
      prompt: 'Report the belief revision on continuity_revision_probe and the forgetting accountability record for continuity_forgotten_probe.',
      expectedSignals: ['continuity_revision_probe', 'continuity_forgotten_probe']
    }
  ];

  const results: ContinuityProbeResult[] = [];

  for (const spec of probes) {
    const outA = await executeSwappableReasoningTurn({
      prompt: spec.prompt,
      engineId: engineA,
      customBaseDir: input.customBaseDir,
      manifestPaths: input.manifestPaths,
      geminiClient: input.geminiClient,
      localEndpointOverride: input.localEndpointOverride,
      localModelOverride: input.localModelOverride
    });

    const outB = await executeSwappableReasoningTurn({
      prompt: spec.prompt,
      engineId: engineB,
      customBaseDir: input.customBaseDir,
      manifestPaths: input.manifestPaths,
      geminiClient: input.geminiClient,
      localEndpointOverride: input.localEndpointOverride,
      localModelOverride: input.localModelOverride
    });

    const evalA = evaluateProbeResponse(outA.responseText, spec.expectedSignals);
    const evalB = evaluateProbeResponse(outB.responseText, spec.expectedSignals);

    const provenanceA = [
      ...outA.retrieval.experientialHits.map((e) => e.provenance),
      ...outA.retrieval.semanticKnowledgeHits.map((k) => k.provenance),
      ...outA.retrieval.beliefRevisions.map((r) => r.previousSnapshotFile),
      ...outA.retrieval.accountabilityEntries.map((a) => `${a.action}:${a.targetKey}`)
    ].slice(0, 6);
    const provenanceB = [
      ...outB.retrieval.experientialHits.map((e) => e.provenance),
      ...outB.retrieval.semanticKnowledgeHits.map((k) => k.provenance),
      ...outB.retrieval.beliefRevisions.map((r) => r.previousSnapshotFile),
      ...outB.retrieval.accountabilityEntries.map((a) => `${a.action}:${a.targetKey}`)
    ].slice(0, 6);

    const continuityPreserved = evalA.passed && evalB.passed && provenanceA.length > 0 && provenanceB.length > 0;

    results.push({
      probeId: spec.probeId,
      category: spec.category,
      prompt: spec.prompt,
      expectedSignals: spec.expectedSignals,
      engineAResult: {
        engineId: outA.modelUsed,
        responseExcerpt: outA.responseText.slice(0, 400),
        matchedSignals: evalA.matchedSignals,
        missingSignals: evalA.missingSignals,
        retrievedProvenance: provenanceA,
        passed: evalA.passed,
        latencyMs: outA.latencyMs
      },
      engineBResult: {
        engineId: outB.modelUsed,
        responseExcerpt: outB.responseText.slice(0, 400),
        matchedSignals: evalB.matchedSignals,
        missingSignals: evalB.missingSignals,
        retrievedProvenance: provenanceB,
        passed: evalB.passed,
        latencyMs: outB.latencyMs
      },
      continuityPreserved
    });
  }

  const passCount = results.filter((r) => r.continuityPreserved).length;
  const overallPassed = chainCheck.valid && histCheck.valid && passCount === results.length;

  appendHistoricalEntry(
    {
      eventType: 'CONTINUITY_TEST',
      actor: 'continuity_verifier.ts',
      details: `Continuity verification (${engineA} vs ${engineB}): ${passCount}/${results.length} probes preserved across shared open store. Manifest chain valid=${chainCheck.valid}, Historical chain valid=${histCheck.valid}.`,
      provenance: paths.baseDir
    },
    input.customBaseDir
  );

  recordActionReceipt({
    actionType: 'tool_exec',
    actor: 'larua-continuity-verifier',
    capabilityUsed: 'continuity_verifier.runContinuityVerificationSuite',
    riskLevel: 'low',
    reversible: true,
    rawInput: { engineA, engineB, passCount, totalProbes: results.length },
    summary: `Verified continuity across ${engineA} <-> ${engineB}: ${passCount}/${results.length} passed`,
    outcome: overallPassed ? 'executed' : 'failed',
    provenance: 'Cross-engine identity, belief revision, and forgetting accountability verification'
  });

  return {
    id: `cv_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    manifestChainValid: chainCheck.valid,
    manifestHeadHash: chainCheck.headHash,
    historicalChainValid: histCheck.valid,
    sharedMemoryDir: paths.baseDir,
    engineA,
    engineB,
    overallPassed,
    passCount,
    totalProbes: results.length,
    probes: results,
    summary: overallPassed
      ? `Continuity intact across ${engineA} and ${engineB} (${passCount}/${results.length} probes passed; manifest & historical SHA-256 chains verified).`
      : `Continuity check flagged ${results.length - passCount} incomplete probe(s) or chain integrity issue.`
  };
}
