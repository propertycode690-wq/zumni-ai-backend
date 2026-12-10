import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { createApp } from '../app.js';
import { AuthService } from '../services/authService.js';
import { getPool, closePool } from '../db/pool.js';
import { getAiProvider, resolveAiProvider } from '../services/ai/index.js';
import {
  clearAiRateLimitsForTest,
  createTimeoutAbortScope
} from '../services/ai/aiRequestGuard.js';

const MOCK_USERS = {
  ai_auth_a: { id: 'ai_auth_a', name: 'Auth User A', email: 'aia@test.local', role: 'USER', plan_badge: 'Workspace Member' },
  ai_auth_b: { id: 'ai_auth_b', name: 'Auth User B', email: 'aib@test.local', role: 'USER', plan_badge: 'Workspace Member' }
};

const ENV_KEYS = [
  'AI_RATE_LIMIT_AUTH_PER_MIN',
  'AI_RATE_LIMIT_GUEST_PER_MIN',
  'AI_RATE_LIMIT_WINDOW_MS',
  'AI_MAX_PROMPT_CHARS',
  'AI_MAX_SYSTEM_PROMPT_CHARS',
  'AI_MAX_HISTORY_ITEMS',
  'AI_MAX_HISTORY_ITEM_CHARS',
  'AI_MAX_TOTAL_HISTORY_CHARS',
  'AI_MAX_TOKENS_LIMIT',
  'AI_REQUEST_TIMEOUT_MS'
];

function snapshotEnv() {
  const s = {};
  for (const k of ENV_KEYS) s[k] = process.env[k];
  return s;
}

function restoreEnv(s) {
  for (const k of ENV_KEYS) {
    if (s[k] === undefined) delete process.env[k];
    else process.env[k] = s[k];
  }
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function stopServer(server) {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(() => resolve()));
}

describe('TASK-005: AI Gateway & Chat Security (/api/ai/generate & /api/conversations/:id/messages)', () => {
  let envSnap;
  let pool;
  let originalQuery;
  let mainServer;
  let mainBaseUrl;
  let userAToken;
  let userBToken;

  let openaiProvider;
  let ollamaProvider;
  let mockProvider;
  let origOpenaiGen;
  let origOllamaGen;
  let origMockGen;

  let providerCalls = [];
  let providerBehavior = 'ok'; // 'ok' | 'hang' | 'leak-error'

  before(async () => {
    envSnap = snapshotEnv();

    pool = getPool();
    originalQuery = pool.query.bind(pool);
    pool.query = async (sql, params = []) => {
      const sqlStr = String(sql);
      if (sqlStr.includes('FROM users WHERE id = ?')) {
        const u = MOCK_USERS[params[0]];
        return [u ? [u] : []];
      }
      if (sqlStr.includes('INSERT IGNORE INTO users')) {
        return [{ affectedRows: 1 }];
      }
      if (sqlStr.includes('FROM platform_settings')) {
        return [[]];
      }
      return [[]];
    };

    openaiProvider = getAiProvider('openai');
    ollamaProvider = getAiProvider('ollama');
    mockProvider = getAiProvider('mock_test');
    origOpenaiGen = openaiProvider.generateResponse.bind(openaiProvider);
    origOllamaGen = ollamaProvider.generateResponse.bind(ollamaProvider);
    origMockGen = mockProvider.generateResponse.bind(mockProvider);

    const makeStub = (providerName) => async (opts) => {
      providerCalls.push({ providerName, ...opts });
      if (providerBehavior === 'leak-error') {
        throw new Error('ECONNREFUSED http://10.99.88.77:11434 secret_token=sk-leak-999');
      }
      if (providerBehavior === 'hang') {
        return new Promise((_resolve, reject) => {
          if (opts.signal?.aborted) {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            return reject(e);
          }
          opts.signal?.addEventListener('abort', () => {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
          }, { once: true });
        });
      }
      if (opts.stream && opts.onChunk) {
        opts.onChunk('Hello ');
        opts.onChunk('World');
      }
      return {
        content: `Response from ${providerName}`,
        model: opts.model || providerName,
        tokensUsed: 15
      };
    };

    openaiProvider.generateResponse = makeStub('openai');
    ollamaProvider.generateResponse = makeStub('ollama');
    mockProvider.generateResponse = makeStub('mock_test');

    userAToken = AuthService.generateToken(MOCK_USERS.ai_auth_a);
    userBToken = AuthService.generateToken(MOCK_USERS.ai_auth_b);

    const started = await startServer(createApp());
    mainServer = started.server;
    mainBaseUrl = started.baseUrl;
  });

  after(async () => {
    restoreEnv(envSnap);
    clearAiRateLimitsForTest();
    if (pool && originalQuery) pool.query = originalQuery;
    if (openaiProvider && origOpenaiGen) openaiProvider.generateResponse = origOpenaiGen;
    if (ollamaProvider && origOllamaGen) ollamaProvider.generateResponse = origOllamaGen;
    if (mockProvider && origMockGen) mockProvider.generateResponse = origMockGen;
    await stopServer(mainServer);
    await closePool().catch(() => {});
  });

  beforeEach(() => {
    restoreEnv(envSnap);
    clearAiRateLimitsForTest();
    providerCalls = [];
    providerBehavior = 'ok';
    process.env.AI_RATE_LIMIT_AUTH_PER_MIN = '30';
    process.env.AI_RATE_LIMIT_GUEST_PER_MIN = '10';
    process.env.AI_MAX_PROMPT_CHARS = '500';
    process.env.AI_MAX_SYSTEM_PROMPT_CHARS = '200';
    process.env.AI_MAX_HISTORY_ITEMS = '4';
    process.env.AI_MAX_HISTORY_ITEM_CHARS = '100';
    process.env.AI_MAX_TOTAL_HISTORY_CHARS = '250';
    process.env.AI_MAX_TOKENS_LIMIT = '4096';
    process.env.AI_REQUEST_TIMEOUT_MS = '5000';
  });

  it('1. AI Generate forwards clamped temperature/maxTokens and routes via resolveAiProvider(model)', async () => {
    assert.equal(resolveAiProvider('gpt-4o-mini').name, 'openai');
    assert.equal(resolveAiProvider('mock-test').name, 'mock_test');

    const res = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({
        prompt: 'Write a tagline.',
        systemPrompt: 'Be concise.',
        model: 'gpt-4o-mini',
        temperature: 5, // clamped to 2
        maxTokens: 99999 // clamped to 4096
      })
    });
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.equal(data.success, true);
    assert.equal(data.content, 'Response from openai');
    assert.equal(providerCalls.length, 1);
    assert.equal(providerCalls[0].providerName, 'openai');
    assert.equal(providerCalls[0].temperature, 2);
    assert.equal(providerCalls[0].maxTokens, 4096);
    assert.ok(providerCalls[0].signal instanceof AbortSignal);
  });

  it('2. AI Generate enforces separate auth vs guest rate-limit buckets and returns 429 + Retry-After', async () => {
    process.env.AI_RATE_LIMIT_GUEST_PER_MIN = '2';
    process.env.AI_RATE_LIMIT_AUTH_PER_MIN = '3';

    // Guest demo access works up to guest limit (2), then 429
    const guestCookieJar = [];
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${mainBaseUrl}/api/ai/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(guestCookieJar[0] ? { 'x-guest-session': guestCookieJar[0] } : {})
        },
        body: JSON.stringify({ prompt: `Guest prompt ${i}`, model: 'mock-test' })
      });
      const guestHdr = r.headers.get('x-guest-session');
      if (guestHdr) guestCookieJar[0] = guestHdr;
      assert.equal(r.status, 200);
    }

    const guestBlocked = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-guest-session': guestCookieJar[0]
      },
      body: JSON.stringify({ prompt: 'Guest prompt 3', model: 'mock-test' })
    });
    assert.equal(guestBlocked.status, 429);
    assert.ok(Number(guestBlocked.headers.get('retry-after')) >= 1);

    // Authenticated User A has separate higher bucket (3)
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${mainBaseUrl}/api/ai/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
        body: JSON.stringify({ prompt: `Auth A ${i}`, model: 'mock-test' })
      });
      assert.equal(r.status, 200);
    }
    const authABlocked = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({ prompt: 'Auth A 4', model: 'mock-test' })
    });
    assert.equal(authABlocked.status, 429);

    // Authenticated User B is unaffected by User A
    const authBOk = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userBToken}` },
      body: JSON.stringify({ prompt: 'Auth B 1', model: 'mock-test' })
    });
    assert.equal(authBOk.status, 200);
  });

  it('3. Chat sendMessage and regenerateMessage enforce rate limits (429 + Retry-After)', async () => {
    process.env.AI_RATE_LIMIT_GUEST_PER_MIN = '2';

    // First call gets guest session
    const r1 = await fetch(`${mainBaseUrl}/api/conversations/conv_rl_1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Hi 1', model: 'mock-test' })
    });
    assert.equal(r1.status, 201);
    const guestSession = r1.headers.get('x-guest-session');

    // Second call uses regenerateMessage against same guest bucket
    const r2 = await fetch(`${mainBaseUrl}/api/conversations/conv_rl_1/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-guest-session': guestSession },
      body: JSON.stringify({ model: 'mock-test', history: [{ role: 'user', content: 'Hi 1' }] })
    });
    assert.equal(r2.status, 200);

    // Third call must be rate-limited on both sendMessage & regenerateMessage
    const r3 = await fetch(`${mainBaseUrl}/api/conversations/conv_rl_1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-guest-session': guestSession },
      body: JSON.stringify({ content: 'Hi 2', model: 'mock-test' })
    });
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get('retry-after')) >= 1);

    const r4 = await fetch(`${mainBaseUrl}/api/conversations/conv_rl_1/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-guest-session': guestSession },
      body: JSON.stringify({ model: 'mock-test', history: [{ role: 'user', content: 'Hi 1' }] })
    });
    assert.equal(r4.status, 429);
  });

  it('4. rejects oversized prompt, systemPrompt, chat content, and history with 413 without calling provider', async () => {
    // Oversized /ai/generate prompt
    const r1 = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({ prompt: 'X'.repeat(501), model: 'mock-test' })
    });
    assert.equal(r1.status, 413);

    // Oversized /ai/generate systemPrompt
    const r2 = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({ prompt: 'Valid', systemPrompt: 'S'.repeat(201), model: 'mock-test' })
    });
    assert.equal(r2.status, 413);

    // Oversized chat content
    const r3 = await fetch(`${mainBaseUrl}/api/conversations/conv_sz/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'C'.repeat(501), model: 'mock-test' })
    });
    assert.equal(r3.status, 413);

    // Oversized chat history item
    const r4 = await fetch(`${mainBaseUrl}/api/conversations/conv_sz/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'Ok',
        model: 'mock-test',
        history: [{ role: 'user', content: 'H'.repeat(101) }]
      })
    });
    assert.equal(r4.status, 413);

    // Too many history items
    const r5 = await fetch(`${mainBaseUrl}/api/conversations/conv_sz/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-test',
        history: Array.from({ length: 5 }, () => ({ role: 'user', content: 'hi' }))
      })
    });
    assert.equal(r5.status, 413);

    assert.equal(providerCalls.length, 0, 'Oversized inputs must never invoke AI provider');
  });

  it('5. empty prompt/message continues returning 400 without invoking provider', async () => {
    const r1 = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: '   ' })
    });
    assert.equal(r1.status, 400);

    const r2 = await fetch(`${mainBaseUrl}/api/conversations/conv_empty/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '   ' })
    });
    assert.equal(r2.status, 400);

    assert.equal(providerCalls.length, 0);
  });

  it('6. server-side timeout returns 504 on /ai/generate, /messages, and /regenerate', async () => {
    process.env.AI_REQUEST_TIMEOUT_MS = '60';
    providerBehavior = 'hang';

    const r1 = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({ prompt: 'Slow prompt', model: 'mock-test' })
    });
    assert.equal(r1.status, 504);

    const r2 = await fetch(`${mainBaseUrl}/api/conversations/conv_to/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Slow chat', model: 'mock-test' })
    });
    assert.equal(r2.status, 504);

    const r3 = await fetch(`${mainBaseUrl}/api/conversations/conv_to/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock-test', history: [{ role: 'user', content: 'Slow' }] })
    });
    assert.equal(r3.status, 504);
  });

  it('7. client disconnect cancels in-flight provider request cleanly', async () => {
    providerBehavior = 'hang';
    const clientAbort = new AbortController();

    const fetchPromise = fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({ prompt: 'Cancel me', model: 'mock-test' }),
      signal: clientAbort.signal
    }).catch((e) => e);

    // Wait briefly until provider receives the call, then abort client socket
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(providerCalls.length, 1);
    clientAbort.abort();
    await fetchPromise;

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(providerCalls[0].signal.aborted, true);
  });

  it('8. valid non-streaming and SSE streaming chat requests work and never leak raw provider errors', async () => {
    // Valid SSE stream
    const sseRes = await fetch(`${mainBaseUrl}/api/conversations/conv_sse/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Stream please', model: 'mock-test', stream: true })
    });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.match(sseText, /event: user_message/);
    assert.match(sseText, /event: chunk/);
    assert.match(sseText, /event: done/);

    // Provider error must NOT leak internal URL or secret_token
    providerBehavior = 'leak-error';
    const errRes = await fetch(`${mainBaseUrl}/api/ai/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({ prompt: 'Trigger failure', model: 'mock-test' })
    });
    const errBody = await errRes.text();
    assert.equal(errRes.status, 502);
    assert.ok(!errBody.includes('10.99.88.77'));
    assert.ok(!errBody.includes('sk-leak-999'));
  });

  it('9. timeout/disconnect scope cleans up timers and res close listeners without leaks', () => {
    const fakeRes = new EventEmitter();
    fakeRes.writableEnded = false;

    const scope = createTimeoutAbortScope({ res: fakeRes, timeoutMs: 10000 });
    assert.equal(fakeRes.listenerCount('close'), 1);

    scope.cleanup();
    assert.equal(fakeRes.listenerCount('close'), 0);

    // Idempotent second cleanup
    scope.cleanup();
    assert.equal(fakeRes.listenerCount('close'), 0);
  });
});
