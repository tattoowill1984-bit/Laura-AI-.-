import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  parseValidHttpUrl,
  hasValidOpenAiCompatibleProvider,
  listReasoningEngines,
  callOpenAiCompatibleEngine,
  executeSwappableReasoningTurn
} from '../swappable_engine';
import {
  recordGeminiQuotaError,
  resetGeminiQuotaGuard
} from '../gemini_quota_guard';
import {
  createAuthenticatedSession,
  validateSession,
  revokeSession,
  isAuthorizedCaller
} from '../server';
import {
  distillPostTrainingInsights,
  isInterrogativePrompt,
  getLongTermMemory,
  recordMemory
} from '../sovereign_spine';
import {
  distillInteractionIntoKnowledge,
  loadKnowledgeBase
} from '../persistent_knowledge_base';

describe('Phase 1 & 4: Provider Config, Secret Masking & Quota Fallback Guard', () => {
  const originalLocalUrl = process.env.LOCAL_LLM_BASE_URL;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    if (originalLocalUrl === undefined) delete process.env.LOCAL_LLM_BASE_URL;
    else process.env.LOCAL_LLM_BASE_URL = originalLocalUrl;

    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;

    globalThis.fetch = originalFetch;
    resetGeminiQuotaGuard();
  });

  it('1. parseValidHttpUrl accepts only http/https URLs with hostname and rejects raw tokens', () => {
    assert.equal(parseValidHttpUrl('http://127.0.0.1:11434/v1')?.hostname, '127.0.0.1');
    assert.equal(parseValidHttpUrl('https://api.openai.com/v1')?.hostname, 'api.openai.com');
    assert.equal(parseValidHttpUrl('not_a_url_dummy_value'), null);
    assert.equal(parseValidHttpUrl('ftp://example.com/v1'), null);
    assert.equal(parseValidHttpUrl(''), null);
  });

  it('2. listReasoningEngines masks invalid non-URL LOCAL_LLM_BASE_URL and preserves OPENAI_API_KEY availability', () => {
    const dummyNonUrl = 'synthetic-non-url-value-998877';
    process.env.LOCAL_LLM_BASE_URL = dummyNonUrl;
    process.env.OPENAI_API_KEY = 'sk-test-synthetic-openai-key-123456';

    const engines = listReasoningEngines();
    const localEngine = engines.find((e) => e.id === 'local-openai-compatible');
    assert.ok(localEngine);
    assert.equal(localEngine.available, true);
    assert.equal(hasValidOpenAiCompatibleProvider(), true);
    assert.equal(localEngine.endpointHint?.includes(dummyNonUrl), false);
    assert.equal(localEngine.availabilityReason.includes(dummyNonUrl), false);
    assert.ok(localEngine.availabilityReason.includes('OPENAI_API_KEY'));
  });

  it('3. callOpenAiCompatibleEngine skips invalid LOCAL_LLM_BASE_URL and falls back to OpenAI endpoint', async () => {
    process.env.LOCAL_LLM_BASE_URL = 'synthetic-non-url-token';
    process.env.OPENAI_API_KEY = 'sk-test-synthetic-openai-key-123456';

    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: any) => {
      const urlStr = typeof input === 'string' ? input : input?.url || '';
      requestedUrls.push(urlStr);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Fallback response verified.' } }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const result = await callOpenAiCompatibleEngine('Hello', 'System instruction');
    assert.ok(result);
    assert.equal(result.text, 'Fallback response verified.');
    assert.deepEqual(requestedUrls, ['https://api.openai.com/v1/chat/completions']);
  });

  it('4. Quota cooldown engages clean fallback through swappable_engine without stalling', async () => {
    process.env.LOCAL_LLM_BASE_URL = '';
    process.env.OPENAI_API_KEY = '';

    recordGeminiQuotaError({ code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded; retry in 60s' });
    const turn = await executeSwappableReasoningTurn({
      prompt: 'Who are you?',
      engineId: 'gemini-4-hydrogen'
    });

    assert.equal(turn.usedFallback, true);
    assert.ok(turn.fallbackChain?.includes('deterministic-manifest-engine'));
    assert.ok(turn.responseText.length > 0);
  });
});

describe('Phase 2: Owner Session Isolation & Chat History Route Authorization', () => {
  it('1. Sessions are explicit, revocable, and never silently issued without authentication', () => {
    const sess = createAuthenticatedSession('OPERATE');
    assert.ok(validateSession(sess.id));
    assert.equal(isAuthorizedCaller({ headers: { 'x-larua-session': sess.id } } as any, 'OPERATE'), true);
    assert.equal(isAuthorizedCaller({ headers: { 'x-larua-session': sess.id } } as any, 'ADMINISTER'), false);

    assert.equal(revokeSession(sess.id), true);
    assert.equal(validateSession(sess.id), null);
    assert.equal(isAuthorizedCaller({ headers: { 'x-larua-session': sess.id } } as any, 'INSPECT'), false);
  });

  it('2. Anonymous and header-forged callers fail INSPECT, OPERATE, and ADMINISTER authorization', () => {
    const anonReq = { headers: {} } as any;
    const forgedReq = {
      headers: {
        'x-larua-client': 'web-ui',
        'sec-fetch-site': 'same-origin',
        'x-confirm-action': 'true'
      }
    } as any;

    assert.equal(isAuthorizedCaller(anonReq, 'INSPECT'), false);
    assert.equal(isAuthorizedCaller(forgedReq, 'INSPECT'), false);
    assert.equal(isAuthorizedCaller(forgedReq, 'OPERATE'), false);
    assert.equal(isAuthorizedCaller(forgedReq, 'ADMINISTER'), false);
  });

  it('3. server.ts enforces auth on GET/DELETE /api/auth/session and /api/chat/history + /api/chat/sessions', () => {
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf8');
    assert.equal(serverSrc.includes('primaryUiSession'), false);
    assert.ok(serverSrc.includes("error: 'UNAUTHENTICATED'"));
    assert.ok(serverSrc.includes("app.delete('/api/auth/session'"));

    const getHistoryIdx = serverSrc.indexOf("app.get('/api/chat/history'");
    const postHistoryIdx = serverSrc.indexOf("app.post('/api/chat/history'");
    const getSessionsIdx = serverSrc.indexOf("app.get('/api/chat/sessions'");
    assert.ok(getHistoryIdx > 0 && postHistoryIdx > 0 && getSessionsIdx > 0);
    assert.ok(serverSrc.slice(getHistoryIdx, getHistoryIdx + 400).includes("isAuthorizedCaller(req, 'INSPECT')"));
    assert.ok(serverSrc.slice(postHistoryIdx, postHistoryIdx + 400).includes("isAuthorizedCaller(req, 'OPERATE')"));
    assert.ok(serverSrc.slice(getSessionsIdx, getSessionsIdx + 400).includes("isAuthorizedCaller(req, 'INSPECT')"));
  });
});

describe('Phase 3: Memory Question Capture Guards & Regressions', () => {
  const stateDir = path.join(process.cwd(), '.sovereign_state');
  const ltmPath = path.join(stateDir, 'long_term_memory.json');
  const thoughtsPath = path.join(stateDir, 'thoughts.json');
  const kbPath = path.join(stateDir, 'knowledge_base.json');

  let origLtm: string | null = null;
  let origThoughts: string | null = null;
  let origKb: string | null = null;

  before(() => {
    if (fs.existsSync(ltmPath)) origLtm = fs.readFileSync(ltmPath, 'utf8');
    if (fs.existsSync(thoughtsPath)) origThoughts = fs.readFileSync(thoughtsPath, 'utf8');
    if (fs.existsSync(kbPath)) origKb = fs.readFileSync(kbPath, 'utf8');
  });

  after(() => {
    const restoreFile = (p: string, orig: string | null) => {
      if (orig !== null) fs.writeFileSync(p, orig, 'utf8');
      else if (fs.existsSync(p)) fs.unlinkSync(p);
    };
    restoreFile(ltmPath, origLtm);
    restoreFile(thoughtsPath, origThoughts);
    restoreFile(kbPath, origKb);
  });

  it('1. isInterrogativePrompt identifies direct and indirect questions cleanly', () => {
    assert.equal(isInterrogativePrompt('What do you remember about my project?'), true);
    assert.equal(isInterrogativePrompt('Why is my name not showing'), true);
    assert.equal(isInterrogativePrompt('Can you remember my favorite color?'), true);
    assert.equal(isInterrogativePrompt('Tell me what happened during the upload'), true);
    assert.equal(isInterrogativePrompt('Remember that my preferred editor is Neovim.'), false);
    assert.equal(isInterrogativePrompt('Actually, my name is Will.'), false);
  });

  it('2. Questions are NEVER saved as facts and interrogative forget phrases do not wipe memories', () => {
    const sentinel = recordMemory('user_model', 'regression_sentinel_what_check', 'What baseline fact exists', 0.99);
    assert.ok(sentinel);
    const beforeCount = getLongTermMemory().length;

    const questions = [
      'What do you remember about my project?',
      'Why is my name not showing?',
      'Can you remember my favorite color?',
      'Forget what?',
      'Is my API key working?',
      'Tell me what my project is'
    ];
    for (const q of questions) {
      distillPostTrainingInsights(q, 'Mock response.');
    }

    const after = getLongTermMemory();
    assert.equal(after.length, beforeCount);
    assert.ok(after.some((m) => m.key === 'regression_sentinel_what_check'));
  });

  it('3. Ordinary conversational remarks with non-personal nouns are NOT stored as personal facts', () => {
    const beforeCount = getLongTermMemory().length;
    distillPostTrainingInsights('My question is simple', 'Sure.');
    distillPostTrainingInsights('My problem is the upload resets', 'Let us inspect.');
    distillPostTrainingInsights('Remember: about me', 'Okay.');
    distillPostTrainingInsights('Hello there, how goes it.', 'Hi.');
    assert.equal(getLongTermMemory().length, beforeCount);
  });

  it('4. Explicit memory statements and declarative corrections ARE persisted properly', () => {
    distillPostTrainingInsights('Remember that my preferred editor is Neovim.', 'Saved.');
    distillPostTrainingInsights('Actually, my project is Larua Recovery Core.', 'Noted.');

    const mems = getLongTermMemory();
    assert.ok(
      mems.some((m) => m.content.includes('my preferred editor is Neovim')),
      'Explicit remember directive must persist'
    );
    assert.ok(
      mems.some((m) => m.content.includes('Larua Recovery Core')),
      'Declarative correction statement must persist'
    );
  });

  it('5. Knowledge base distillation ignores questions containing preference keywords', () => {
    const kbBefore = loadKnowledgeBase().items.length;
    distillInteractionIntoKnowledge('Why is my name is failing to load?', 'Checking.', []);
    const kbAfter = loadKnowledgeBase().items;
    assert.equal(kbAfter.length, kbBefore);
    assert.equal(
      kbAfter.some((i) => i.category === 'user' && i.traitOrPreference.includes('failing to load')),
      false
    );
  });
});

describe('Phase 5 & 6: Frontend iFrame Safety, StrictMode Upload Fix, SSE Flush & Model Seed Alignment', () => {
  it('1. UnifiedMemoryVaultView avoids blocked window.open/confirm/prompt browser dialogs', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/components/UnifiedMemoryVaultView.tsx'), 'utf8');
    assert.equal(/window\.open\s*\(/.test(src), false);
    assert.equal(/window\.confirm\s*\(/.test(src), false);
    assert.equal(/\bprompt\s*\(/.test(src), false);
  });

  it('2. App.tsx avoids window.confirm, disables retries on mutating chat/memory POSTs, and flushes trailing SSE buffer', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.equal(/window\.confirm\s*\(/.test(src), false);
    assert.ok(src.includes('maxRetries: 0'));
    assert.ok(src.includes('processSseBlock'));
    assert.ok(src.includes('if (buffer.trim())'));
    assert.ok(src.includes("window.addEventListener('drop', handleDrop, true);"));
  });

  it('3. ChatInput.tsx decouples FileReader execution from setAttachments updater', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/components/ChatInput.tsx'), 'utf8');
    const updaterStart = src.indexOf('setAttachments((prev) =>');
    if (updaterStart !== -1) {
      const updaterSlice = src.slice(updaterStart, updaterStart + 350);
      assert.equal(updaterSlice.includes('new FileReader'), false);
    }
    assert.ok(src.includes('attachmentsRef'));
  });

  it('4. Active default identity & KB seeds align with Gemini 4 Hydrogen while retaining legacy exclusion list', () => {
    const spineSrc = fs.readFileSync(path.join(process.cwd(), 'sovereign_spine.ts'), 'utf8');
    const kbSrc = fs.readFileSync(path.join(process.cwd(), 'persistent_knowledge_base.ts'), 'utf8');
    assert.ok(spineSrc.includes("'Gemini 4 Hydrogen autonomous agent engine"));
    assert.ok(/LEGACY_RETIRED_MODELS\s*=\s*new\s+Set\(\[[\s\S]*?'gemini-3\.8-flash'/.test(spineSrc));
    assert.ok(kbSrc.includes('fact_identity_core'));
    assert.ok(kbSrc.includes('Gemini 4 Hydrogen'));
  });
});
