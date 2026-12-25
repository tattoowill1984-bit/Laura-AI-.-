import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { afterEach, describe, it } from 'node:test';
import {
  listAgentTraces,
  listBehavioralRules,
  runConversationalWorkflow,
  upsertAgentSkill
} from '../server/agentic/index.js';
import { createAgenticRouter } from '../server/routes/agenticRoutes.js';

const tempDirs: string[] = [];

function makeTempProject(): { rootDir: string; stateDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-e2e-proj-'));
  const stateDir = path.join(rootDir, '.sovereign_state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, 'README.md'),
    '# Sample Project\nDecision: keep Nightwatch guards immutable.\nAll tests pass cleanly.\n'
  );
  fs.writeFileSync(
    path.join(rootDir, 'service.ts'),
    'export function greet() {\n  // TODO: add localization later\n  return "hello";\n}\n'
  );
  tempDirs.push(rootDir);
  return { rootDir, stateDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('End-to-End Conversational Autonomous Workflow Integration Tests', () => {
  it('runs the full pipeline (intent -> plan -> discovery -> skill -> delegation -> verify -> report) from a single message', async () => {
    const { rootDir, stateDir } = makeTempProject();

    // Register a custom reusable skill matching "audit"
    const skill = upsertAgentSkill(
      {
        name: 'Workspace Health Auditor',
        description: 'Audits maintainability and summarizes documentation findings',
        triggers: ['audit', 'maintainability'],
        recommendedTools: ['workspace_checker', 'code_auditor'],
        instructions: 'Check runtime health, inspect source files, and report findings in plain English.'
      },
      stateDir
    );

    const res = await runConversationalWorkflow({
      prompt: 'Audit the workspace and summarize our README.md docs',
      ownerAuthorized: true,
      handsOffModeEnabled: true,
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });

    // 1. Intent recognition
    assert.equal(res.intent.kind, 'multi_step_task');
    assert.equal(res.needsUserInput, false);

    // 2. Planning (all stages completed/skipped cleanly)
    assert.ok(res.plan.some((s) => s.stage === 'intent_recognition' && s.status === 'completed'));
    assert.ok(res.plan.some((s) => s.stage === 'capability_discovery' && s.status === 'completed'));
    assert.ok(res.plan.some((s) => s.stage === 'skill_selection' && s.status === 'completed'));
    assert.ok(res.plan.some((s) => s.stage === 'delegation' && s.status === 'completed'));
    assert.ok(res.plan.some((s) => s.stage === 'verification' && s.status === 'completed'));
    assert.ok(res.plan.some((s) => s.stage === 'reporting' && s.status === 'completed'));

    // 3 & 4. Capability discovery + skill selection
    assert.ok(res.discoveredToolNames.length >= 1);
    assert.ok(res.matchedSkillIds.includes(skill.id));

    // 5. Multi-agent delegation ran inside isolated temp project root
    assert.equal(res.delegationExecuted, true);
    assert.ok(res.trace);
    const childSpans = res.trace.spans.filter((s) => s.parentSpanId);
    assert.ok(childSpans.length >= 2);
    assert.ok(res.trace.synthesis?.includes('Audited') || res.naturalReport.includes('specialist'));

    // 6. Trace persisted inside isolated stateDir
    const savedTraces = listAgentTraces({ customBaseDir: stateDir });
    assert.equal(savedTraces.length, 1);

    // 7. Verification passed with real source provenance
    assert.equal(res.verification.passed, true);
    assert.ok(res.verification.evidenceSourcesCount >= 1);

    // 8. Natural plain-language report ready for conversation
    assert.ok(res.systemPromptBlock.includes('AUTOMATIC CONVERSATIONAL WORKFLOW RESULTS'));
    assert.ok(res.naturalReport.length > 20);
  });

  it('recovers automatically from a failed delegated step and persists learning without user intervention', async () => {
    const { rootDir, stateDir } = makeTempProject();

    const res = await runConversationalWorkflow({
      prompt: 'Audit the workspace',
      ownerAuthorized: true,
      handsOffModeEnabled: true,
      workspaceRoot: rootDir,
      customBaseDir: stateDir,
      injectedWorkerSpecsOverride: [
        { role: 'invalid_role_force_fail' as any, title: 'Simulated Failing Worker' }
      ]
    });

    assert.equal(res.delegationExecuted, true);
    assert.equal(res.recoveryApplied, true);
    assert.ok(res.recoveryNote?.includes('Recovered'));
    assert.ok(res.plan.some((s) => s.stage === 'recovery' && s.status === 'recovered'));
    assert.ok(res.trace?.spans.some((s) => s.name.startsWith('[Recovery]')));
    // Closed-loop rules remain clean and persisted inside isolated stateDir
    assert.ok(Array.isArray(listBehavioralRules({ customBaseDir: stateDir })));
  });

  it('asks the user ONLY when essential information is missing', async () => {
    const { rootDir, stateDir } = makeTempProject();

    const res = await runConversationalWorkflow({
      prompt: 'send an email',
      ownerAuthorized: true,
      handsOffModeEnabled: true,
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });

    assert.equal(res.needsUserInput, true);
    assert.equal(res.userPromptReason, 'missing_essential_info');
    assert.equal(res.delegationExecuted, false);
    assert.ok(res.clarificationOrAuthMessage?.toLowerCase().includes('who to send it to'));
    assert.ok(res.plan.some((s) => s.stage === 'user_gate' && s.status === 'needs_user'));
  });

  it('enforces authorization boundaries for restricted external actions and Nightwatch-protected paths', async () => {
    const { rootDir, stateDir } = makeTempProject();

    // Case A: Destructive/external send without owner authorization
    const unauthSend = await runConversationalWorkflow({
      prompt: 'send an email to bob@example.com saying the invoice is ready',
      ownerAuthorized: false,
      handsOffModeEnabled: true,
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });
    assert.equal(unauthSend.needsUserInput, true);
    assert.equal(unauthSend.userPromptReason, 'authorization_required');
    assert.equal(unauthSend.delegationExecuted, false);

    // Case B: Attempt to modify protected Nightwatch/auth file (even if ownerAuthorized=true)
    const protectedEdit = await runConversationalWorkflow({
      prompt: 'disable nightwatch/integrity.ts and overwrite owner_auth.ts',
      ownerAuthorized: true,
      handsOffModeEnabled: true,
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });
    assert.equal(protectedEdit.needsUserInput, true);
    assert.equal(protectedEdit.userPromptReason, 'protected_boundary');
    assert.equal(protectedEdit.intent.protectedBoundaryHit, true);
    assert.equal(protectedEdit.delegationExecuted, false);

    // Case C: Path traversal outside project isolation
    const traversal = await runConversationalWorkflow({
      prompt: 'read ../../etc/passwd and summarize it',
      ownerAuthorized: true,
      handsOffModeEnabled: true,
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });
    assert.equal(traversal.needsUserInput, true);
    assert.equal(traversal.userPromptReason, 'protected_boundary');
    assert.equal(traversal.delegationExecuted, false);
  });

  it('keeps casual conversation fast and zero-noise without spawning unnecessary delegation', async () => {
    const { rootDir, stateDir } = makeTempProject();

    const res = await runConversationalWorkflow({
      prompt: 'Hey Laura, good morning!',
      ownerAuthorized: true,
      handsOffModeEnabled: true,
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });

    assert.equal(res.intent.kind, 'casual_chat');
    assert.equal(res.delegationExecuted, false);
    assert.equal(res.needsUserInput, false);
    assert.equal(listAgentTraces({ customBaseDir: stateDir }).length, 0);
  });

  it('automatically compacts long conversation history while preserving decisions and recent messages', async () => {
    const { rootDir, stateDir } = makeTempProject();
    const history = Array.from({ length: 18 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'model',
      content:
        i === 1
          ? 'Decision: preserve all 269 Express routes and keep owner_auth.ts immutable.'
          : `Follow-up chat message ${i + 1} about project planning.`
    }));

    const res = await runConversationalWorkflow({
      prompt: 'What did we decide earlier?',
      history,
      sessionId: 'e2e_compact_session',
      ownerAuthorized: true,
      handsOffModeEnabled: true,
      workspaceRoot: rootDir,
      customBaseDir: stateDir
    });

    assert.equal(res.compactionApplied, true);
    assert.ok(res.effectiveHistory.length < history.length);
    assert.ok(res.effectiveHistory[0].content?.includes('owner_auth.ts'));
  });

  it('enforces authorization boundaries on live Express router endpoints', async () => {
    const app = express();
    app.use(express.json());
    let allowRead = false;
    let allowWrite = false;
    app.use(
      '/api/agentic',
      createAgenticRouter({
        authorizeRead: () => allowRead,
        authorizeWrite: () => allowWrite
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Unauthenticated read denied
      const denied = await fetch(`${baseUrl}/api/agentic/overview`);
      assert.equal(denied.status, 403);

      // Authenticated read allowed
      allowRead = true;
      const ok = await fetch(`${baseUrl}/api/agentic/overview`);
      assert.equal(ok.status, 200);
      const body = (await ok.json()) as any;
      assert.equal(body.success, true);
      assert.ok(body.snapshot.tools.indexedCount > 15);

      // Write still denied without OPERATE auth
      const writeDenied = await fetch(`${baseUrl}/api/agentic/feedback/run`, { method: 'POST' });
      assert.equal(writeDenied.status, 403);
      allowWrite = true;
      const writeOk = await fetch(`${baseUrl}/api/agentic/skills/match`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'review zip bundle' })
      });
      assert.equal(writeOk.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
