import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildKnowledgeBasePromptContext,
  buildStandingUserMandatesBlock,
  distillInteractionIntoKnowledge,
  loadKnowledgeBase,
  saveKnowledgeBase
} from '../persistent_knowledge_base.js';
import {
  buildUserUnderstandingPromptContext,
  loadUserUnderstandingStore
} from '../conversation_review_engine.js';
import {
  extractAndLearnFromInteraction,
  buildAutonomousLearningPromptContext
} from '../autonomous_learning_engine.js';

describe('Standing rule capture, persistence, and unconditional recall', () => {
  it('captures standing rules from natural phrasing and injects them even with 0 keyword overlap', () => {
    const kbPath = path.resolve(process.cwd(), '.sovereign_state', 'knowledge_base.json');
    const originalRaw = fs.existsSync(kbPath) ? fs.readFileSync(kbPath, 'utf8') : null;
    try {
      const beforeCount = loadKnowledgeBase().items.length;

      // Natural standing rules & polite directive questions must be captured
      distillInteractionIntoKnowledge("Don't ever call me champ again.", 'Understood.');
      distillInteractionIntoKnowledge('From now on keep status updates under three sentences.', 'Got it.');
      distillInteractionIntoKnowledge('Can you always include dates when mentioning deadlines?', 'Yes.');
      distillInteractionIntoKnowledge('What do you remember about me?', 'Here is what I know.');

      const items = loadKnowledgeBase().items;
      assert.ok(items.length >= beforeCount + 3, `Expected at least 3 new standing rules, got ${items.length - beforeCount}`);

      const standing = buildStandingUserMandatesBlock(16);
      assert.match(standing, /champ/i);
      assert.match(standing, /under three sentences/i);
      assert.match(standing, /include dates/i);
      assert.doesNotMatch(standing, /what do you remember about me/i);

      // Completely unrelated prompt MUST still receive standing Level-4 user rules
      const unrelatedContext = buildKnowledgeBasePromptContext('zxqv unrelated query 9941');
      assert.match(unrelatedContext, /STANDING USER RULES & MANDATES/i);
      assert.match(unrelatedContext, /champ/i);
      assert.match(unrelatedContext, /under three sentences/i);
    } finally {
      if (originalRaw !== null) {
        fs.writeFileSync(kbPath, originalRaw, 'utf8');
      } else {
        const empty = loadKnowledgeBase();
        saveKnowledgeBase({ ...empty, items: [] });
      }
    }
  });

  it('keeps the newest confirmed user context rules (up to 12) instead of truncating to oldest 6', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-uu-rules-'));
    try {
      const store = loadUserUnderstandingStore(dir);
      const baseMs = Date.parse('2026-12-01T00:00:00Z');
      store.confirmedContext = Array.from({ length: 15 }, (_, idx) => ({
        id: `cc_${idx}`,
        category: 'preference' as const,
        key: `rule_key_${idx}`,
        value: `Rule statement number ${idx}`,
        sourceObservationId: `obs_${idx}`,
        confirmedAt: new Date(baseMs + idx * 3_600_000).toISOString(),
        confirmedBy: 'explicit_user_statement' as const,
        status: 'active' as const,
        grantsPermission: false as const
      }));
      fs.writeFileSync(path.join(dir, 'user_understanding.json'), JSON.stringify(store, null, 2), 'utf8');

      const promptCtx = buildUserUnderstandingPromptContext(dir);
      assert.match(promptCtx, /Rule statement number 14/);
      assert.match(promptCtx, /Rule statement number 3/);
      assert.doesNotMatch(promptCtx, /Rule statement number 0\b/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('learns addressing corrections immediately into autonomous learning prompt context', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-learn-rules-'));
    try {
      const res = extractAndLearnFromInteraction({
        prompt: "Stop calling me champ, I explicitly told you not to do that.",
        responseText: 'Sorry about that.',
        toolsUsed: [],
        customBaseDir: dir
      });
      assert.ok(res.rulesLearned.length >= 1, 'Expected at least 1 behavioral rule learned');
      const block = buildAutonomousLearningPromptContext(dir);
      assert.match(block, /ACTIVE LEARNED LESSONS/i);
      assert.match(block, /champ/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
