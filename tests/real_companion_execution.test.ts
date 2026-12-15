import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  buildGenesisIdentityManifest,
  ensureAssistantCompanionPrinciples,
  ASSISTANT_COMPANION_PRINCIPLES,
  verifyIdentityManifestChain
} from '../identity_manifest.js';
import { requestScopedSecondOpinion } from '../second_opinion.js';
import {
  getRuntimeTelemetrySnapshot,
  recordTurnTokenTelemetry,
  getRuntimeDiagnosticsPromptContext
} from '../workspace_inspection_policy.js';
import {
  loadProactiveTasks,
  getProactiveEngineStatus,
  scanAndAnticipateTasks,
  executeProactiveTask
} from '../proactive_engine.js';
import {
  CHAT_AUTONOMOUS_TOOL_DECLARATIONS,
  COMPANION_CHAT_TOOL_DECLARATIONS,
  getDeclaredToolCatalog,
  dispatchCompanionChatTool
} from '../larua_control_bridge.js';
import { executeSwappableReasoningTurn } from '../swappable_engine.js';
import { buildTemporalSnapshot, buildTemporalPromptBlock } from '../temporal_context.js';
import {
  evaluateAndRecordTurnReflection,
  buildReflectionPromptContext,
  recordOperationalOutcome
} from '../reflection_engine.js';
import { synthesizeSovereignIntelligenceResponse } from '../sovereign_intelligence_synthesizer.js';
import { validateRuntimeClaims } from '../runtime_claim_validator.js';

describe('Larua AI — Real Enforced Assistant Companion Verification', () => {
  const stateDir = path.resolve(process.cwd(), '.sovereign_state');
  const snapshotBefore = new Map<string, string>();
  const existingFilesBefore = new Set<string>();

  function walkStateFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    const results: string[] = [];
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        results.push(...walkStateFiles(full));
      } else if (stat.isFile() && (entry.endsWith('.json') || entry.endsWith('.md'))) {
        results.push(full);
      }
    }
    return results;
  }

  before(() => {
    for (const full of walkStateFiles(stateDir)) {
      existingFilesBefore.add(full);
      snapshotBefore.set(full, fs.readFileSync(full, 'utf8'));
    }
  });

  after(() => {
    for (const full of walkStateFiles(stateDir)) {
      if (snapshotBefore.has(full)) {
        try {
          fs.writeFileSync(full, snapshotBefore.get(full)!, 'utf8');
        } catch {}
      } else if (!existingFilesBefore.has(full)) {
        try {
          fs.unlinkSync(full);
        } catch {}
      }
    }
  });

  it('1. Appends companion principles P7-P10 idempotently with valid hash chain while leaving Genesis unchanged', () => {
    const genesis = buildGenesisIdentityManifest();
    assert.equal(genesis.corePrinciples.length, 6);

    const first = ensureAssistantCompanionPrinciples();
    assert.ok(first.manifest.corePrinciples.length >= 6 + ASSISTANT_COMPANION_PRINCIPLES.length);
    for (const p of ASSISTANT_COMPANION_PRINCIPLES) {
      assert.ok(first.manifest.corePrinciples.some((existing) => existing.id === p.id));
    }

    const second = ensureAssistantCompanionPrinciples();
    assert.equal(second.addedIds.length, 0);
    assert.equal(second.manifest.corePrinciples.length, first.manifest.corePrinciples.length);

    const verification = verifyIdentityManifestChain();
    assert.equal(verification.valid, true);
  });

  it('2. Deterministic fallback produces reproducible manifest-grounded output without randomness', async () => {
    const tmpDir = fs.mkdtempSync(path.join(osTempRoot(), 'larua-det-turn-'));
    try {
      const r1 = await executeSwappableReasoningTurn({
        prompt: 'Summarize identity manifest principles',
        engineId: 'deterministic-manifest-engine',
        customBaseDir: tmpDir
      });
      const r2 = await executeSwappableReasoningTurn({
        prompt: 'Summarize identity manifest principles',
        engineId: 'deterministic-manifest-engine',
        customBaseDir: tmpDir
      });
      assert.equal(r1.engineId, 'deterministic-manifest-engine');
      assert.equal(r1.responseText, r2.responseText);
      assert.ok(r1.responseText.length > 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. Dynamic tool catalog exposes registered operational tools without synthetic placeholders', async () => {
    const catalog = getDeclaredToolCatalog();
    assert.ok(catalog.length >= 20);
    const searchRes = await dispatchCompanionChatTool('larua_search_tools', {
      query: 'inspect workspace files',
      maxResults: 5
    });
    assert.equal(searchRes.success, true);
    assert.ok(Array.isArray(searchRes.data.tools) && searchRes.data.tools.length > 0);
  });

  it('4. Operational tools execute against live workspace and memory stores cleanly', async () => {
    const listRes = await dispatchCompanionChatTool('larua_list_directory', { path: '.' });
    assert.equal(listRes.success, true);
    assert.ok(Array.isArray(listRes.data.entries));

    const diagRes = await dispatchCompanionChatTool('larua_get_diagnostics', {});
    assert.equal(diagRes.success, true);
    assert.ok(diagRes.data.database);
  });

  it('5. Scoped second opinion fails honestly without Gemini and redacts secrets on live critique calls', async () => {
    const origGemini = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    try {
      await assert.rejects(
        () =>
          requestScopedSecondOpinion({
            question: 'Review containment rules with bearer sk-test-12345678901234567890',
            contextExcerpt: 'Checking redaction and unavailability labeling',
            geminiClient: null
          }),
        /unavailable|no active gemini/i
      );

      const mockGemini: any = {
        models: {
          generateContent: async (req: any) => {
            assert.equal(String(req.contents).includes('sk-test-1234567890'), false);
            return { text: 'Independent critique: verify containment boundary rules empirically.' };
          }
        }
      };

      const outcome = await requestScopedSecondOpinion({
        question: 'Review containment rules with bearer sk-test-12345678901234567890',
        contextExcerpt: 'Checking redaction',
        geminiClient: mockGemini
      });
      assert.equal(outcome.result.assessment.authoritative, false);
      assert.equal(outcome.result.hadSecretsRedacted, true);
    } finally {
      if (origGemini !== undefined) process.env.GEMINI_API_KEY = origGemini;
    }
  });

  it('6. Runtime telemetry tracks turn tokens and reflection engine records empirical outcomes', () => {
    const before = getRuntimeTelemetrySnapshot();
    recordTurnTokenTelemetry(800, 1200);
    const after = getRuntimeTelemetrySnapshot();
    assert.ok(after.totalTurnTokensRecorded >= before.totalTurnTokensRecorded + 1200);
    assert.ok(after.totalGeneratedCharsRecorded >= before.totalGeneratedCharsRecorded + 800);

    const tmpDir = fs.mkdtempSync(path.join(osTempRoot(), 'larua-outcome-'));
    try {
      const outcome = recordOperationalOutcome(
        {
          domain: 'empirical_test_domain',
          category: 'security_boundaries',
          success: false,
          verificationPassed: false,
          summary: 'Observed test rejection boundary',
          toolName: 'self_test_probe'
        },
        tmpDir
      );
      assert.ok(outcome.id.startsWith('out_'));
      assert.equal(outcome.domain, 'empirical_test_domain');
      assert.equal(outcome.verificationPassed, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('7. Proactive engine has no synthetic seed tasks and records real action receipts on execution', async () => {
    const tasks = loadProactiveTasks();
    assert.equal(tasks.some((t) => /^pt_seed_0[1-4]$/.test(t.id)), false);

    const scanResult = await scanAndAnticipateTasks({
      activePrompt: 'Run security audit and workspace health scan'
    });
    assert.ok(Array.isArray(scanResult.newlyAnticipated));

    const status = getProactiveEngineStatus();
    const firstActive = scanResult.newlyAnticipated[0] || status.activeTasks[0];
    if (firstActive && firstActive.status !== 'completed') {
      const executedTask = await executeProactiveTask(firstActive.id, 'manual');
      assert.equal(executedTask.status, 'completed');
      assert.ok(executedTask.artifact);
    }
    const afterStatus = getProactiveEngineStatus();
    assert.ok(afterStatus.metrics.autonomousSuccessRate >= 0 && afterStatus.metrics.autonomousSuccessRate <= 100);
  });

  it('8. Tool declarations preserve 13 autonomy tools and expose 9 working companion chat tools', async () => {
    assert.equal(CHAT_AUTONOMOUS_TOOL_DECLARATIONS.length, 13);
    assert.equal(COMPANION_CHAT_TOOL_DECLARATIONS.length, 9);
    assert.ok(COMPANION_CHAT_TOOL_DECLARATIONS.some((t) => t.name === 'larua_manage_followup'));

    const searchRes = await dispatchCompanionChatTool('larua_search_tools', { query: 'files code', maxResults: 4 });
    assert.equal(searchRes.success, true);
    assert.ok(Array.isArray(searchRes.data.tools) && searchRes.data.tools.length > 0);

    const remCreate = await dispatchCompanionChatTool('larua_create_reminder', {
      text: 'Remind me in 15 minutes to verify deployment health',
      timezone: 'UTC',
      utcOffsetMinutes: 0
    });
    assert.equal(remCreate.success, true);
    assert.ok(remCreate.data.reminder?.id);

    const remList = await dispatchCompanionChatTool('larua_list_reminders', {});
    assert.equal(remList.success, true);
    assert.ok(Array.isArray(remList.data.reminders));

    const taskCreate = await dispatchCompanionChatTool('larua_create_bounded_task', {
      objective: 'Analyze system boundaries',
      maxSteps: 3
    });
    assert.equal(taskCreate.success, true);
    assert.ok(taskCreate.data?.id);

    const taskRun = await dispatchCompanionChatTool('larua_run_bounded_task', {
      taskId: taskCreate.data.id,
      stepByStep: true
    });
    assert.equal(taskRun.success, true);

    const blockedEscape = await dispatchCompanionChatTool('larua_inspect_file', {
      path: '../../etc/passwd'
    });
    assert.equal(blockedEscape.success, false);
  });

  it('9. Preserves LARUA AI branding in metadata.json', () => {
    const metadata = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'metadata.json'), 'utf8'));
    assert.equal(metadata.name, 'LARUA AI');
  });

  it('10. Appends P11 temporal and P12 reflective principles with valid cryptographic chain', () => {
    const res = ensureAssistantCompanionPrinciples();
    assert.ok(res.manifest.corePrinciples.some((p) => p.id === 'P11_TEMPORAL_CHRONOLOGY'));
    assert.ok(res.manifest.corePrinciples.some((p) => p.id === 'P12_REFLECTIVE_SELF_CORRECTION'));
    assert.equal(verifyIdentityManifestChain().valid, true);
  });

  it('11. Computes live temporal snapshots, chronological ordering, and now-vs-previous prompt blocks', () => {
    const snap = buildTemporalSnapshot({ timezone: 'UTC' });
    assert.ok(snap.nowIso && Date.parse(snap.nowIso) > 0);
    assert.ok(typeof snap.uptimeSec === 'number' && snap.uptimeSec >= 0);
    for (let i = 1; i < snap.recentEvents.length; i++) {
      assert.ok(snap.recentEvents[i].epochMs >= snap.recentEvents[i - 1].epochMs);
    }

    const block = buildTemporalPromptBlock({
      timezone: 'UTC',
      currentActionSummary: 'Verifying temporal context integration'
    });
    assert.ok(block.includes('[TEMPORAL ORIENTATION — NOW vs. PREVIOUS SEQUENCE]'));
    assert.ok(block.includes('Happening NOW (This Turn): Verifying temporal context integration'));
  });

  it('12. Evaluates turn outcomes in reflection engine and feeds directives into subsequent turns', () => {
    const tmpDir = fs.mkdtempSync(path.join(osTempRoot(), 'larua-refl-'));
    try {
      const entry = evaluateAndRecordTurnReflection({
        prompt: 'Check remote endpoint and inspect workspace',
        requestedEngine: 'gemini-4-hydrogen',
        actualEngine: 'deterministic-manifest-engine',
        streamedSuccessfully: true,
        latencyMs: 42,
        toolsUsed: ['larua_inspect_file'],
        receipts: [
          {
            id: 'rcp_test_fail',
            timestamp: new Date().toISOString(),
            actionType: 'tool_exec',
            actor: 'test',
            executor: 'larua_control_bridge',
            capabilityUsed: 'larua_inspect_file',
            inputHash: 'test_hash_001',
            provenance: 'unit_test',
            riskLevel: 'low',
            reversible: true,
            summary: 'Path rejected outside workspace root',
            outcome: 'blocked',
            reasonIfBlocked: 'Path escapes workspace boundary'
          }
        ],
        blockedOrUnavailable: ['Gemini API key not configured'],
        customStorageDir: tmpDir
      });
      assert.equal(entry.usedFallback, true);
      assert.equal(entry.qualityStatus, 'error_recovered');
      assert.ok(entry.recognizedIssues.length >= 2);
      assert.ok(entry.improvementDirective.includes('larua_inspect_file'));

      const ctx = buildReflectionPromptContext(4, tmpDir);
      assert.ok(ctx.includes('[POST-TURN REFLECTION & ERROR LEARNING'));
      assert.ok(ctx.includes('ERROR_RECOVERED'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('13. Runtime diagnostics context surfaces inspection boundaries and zero-cost synthesis answers Time & Reflection inquiries', async () => {
    const diagCtx = getRuntimeDiagnosticsPromptContext();
    assert.ok(diagCtx.includes('Content-Aware Self-Inspection Policy'));
    assert.ok(diagCtx.includes('AES-256-GCM'));

    const timeReply = await synthesizeSovereignIntelligenceResponse('What happened previously and how much elapsed time since last turn?');
    assert.ok(timeReply.includes('**Now:**'));
    assert.ok(timeReply.includes('**Process uptime:**'));
    assert.ok(timeReply.includes('**Elapsed since previous conversation turn:**'));

    const reflReply = await synthesizeSovereignIntelligenceResponse('Evaluate your reasoning, recent errors, and what are your limitations?');
    assert.ok(reflReply.includes('**Engine & Provider Status:**'));
    assert.ok(reflReply.includes('**Recent Turn Reflections & Adjustments:**'));
  });

  it('14. Server wires Perception, Time, Reflection endpoints and POST /api/chat hooks', () => {
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    assert.ok(serverSrc.includes('[INCOMING PERCEPTION & ENVIRONMENT]'));
    assert.ok(serverSrc.includes('buildTemporalPromptBlock'));
    assert.ok(serverSrc.includes('evaluateAndRecordTurnReflection'));
    assert.ok(serverSrc.includes('validateRuntimeClaims'));
    assert.ok(serverSrc.includes("app.get('/api/temporal/state'"));
    assert.ok(serverSrc.includes("app.get('/api/reflections'"));
    // Ensure static sub-stage latency placeholders were replaced with live Date.now() measurements
    assert.equal(/stageKey: 'metacognitive_scan'[\s\S]{0,180}latencyMs: 8,/.test(serverSrc), false);
    assert.equal(/stageKey: 'autonomous_grounding'[\s\S]{0,180}latencyMs: 12,/.test(serverSrc), false);
    assert.equal(/stageKey: 'epistemic_consolidation'[\s\S]{0,180}latencyMs: 14,/.test(serverSrc), false);
  });

  it('15. Runtime claim validator preserves ordinary prose, code examples, hypotheticals, and negations untouched', () => {
    const ordinaryProse = [
      'Photosynthesis converts sunlight into chemical energy inside chloroplasts.',
      'If I searched the live web, I could cite recent papers for you.',
      'I did not save that note to memory because memory is paused.',
      'You can run the script with `node build.js` after editing server.ts.',
      '```ts\nconsole.log("I saved the file to disk and searched Google");\n```'
    ].join('\n\n');

    const res = validateRuntimeClaims({
      responseText: ordinaryProse,
      actualEngine: 'deterministic-manifest-engine',
      requestedEngine: 'gemini-4-hydrogen',
      toolsUsed: [],
      receipts: [],
      blockedOrUnavailable: [],
      webGroundingEngaged: false,
      citationsCount: 0,
      memoryEnabled: false,
      savedMemoriesCount: 0,
      createdReminder: false,
      browsedUrlsCount: 0
    });

    assert.equal(res.status, 'no_runtime_claims');
    assert.equal(res.discrepancies.length, 0);
    assert.equal(res.validatedText, ordinaryProse);
  });

  it('16. Runtime claim validator verifies accurate claims without rewriting and non-destructively flags unverified runtime assertions', () => {
    const verifiedRes = validateRuntimeClaims({
      responseText: 'I saved your project preference to persistent memory and am currently running on deterministic-manifest-engine.',
      actualEngine: 'deterministic-manifest-engine',
      requestedEngine: 'deterministic-manifest-engine',
      toolsUsed: [],
      receipts: [
        {
          id: 'rcp_mem_ok',
          timestamp: new Date().toISOString(),
          actionType: 'memory_write',
          actor: 'test',
          executor: 'memory_engine',
          capabilityUsed: 'recordUnifiedMemory',
          inputHash: 'hash_mem_1',
          provenance: 'unit_test',
          riskLevel: 'low',
          reversible: true,
          summary: 'Saved project preference',
          outcome: 'executed'
        }
      ],
      blockedOrUnavailable: [],
      webGroundingEngaged: false,
      citationsCount: 0,
      memoryEnabled: true,
      savedMemoriesCount: 1,
      createdReminder: false,
      browsedUrlsCount: 0
    });
    assert.equal(verifiedRes.status, 'verified_accurate');
    assert.equal(verifiedRes.discrepancies.length, 0);

    const mixedResponse =
      'I searched the live web and retrieved fresh articles. I am currently running on gemini-4-hydrogen.\n\nPhotosynthesis uses chlorophyll to capture light energy.';
    const flaggedRes = validateRuntimeClaims({
      responseText: mixedResponse,
      actualEngine: 'deterministic-manifest-engine',
      requestedEngine: 'gemini-4-hydrogen',
      toolsUsed: [],
      receipts: [],
      blockedOrUnavailable: ['Gemini API key not configured'],
      webGroundingEngaged: false,
      citationsCount: 0,
      memoryEnabled: true,
      savedMemoriesCount: 0,
      createdReminder: false,
      browsedUrlsCount: 0
    });
    assert.equal(flaggedRes.status, 'discrepancy_corrected');
    assert.equal(flaggedRes.discrepancies.length, 2);
    assert.ok(flaggedRes.validatedText.includes('Photosynthesis uses chlorophyll to capture light energy.'));
    assert.ok(flaggedRes.validatedText.includes('[Runtime Verification Notice'));
    assert.ok(flaggedRes.validatedText.includes('[web_access]'));
    assert.ok(flaggedRes.validatedText.includes('[engine_identity]'));
  });
});

function osTempRoot(): string {
  return process.env.TMPDIR || '/tmp';
}
