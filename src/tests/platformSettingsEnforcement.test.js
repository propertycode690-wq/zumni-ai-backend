import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';

import { PlatformSettingsService, getDefaultPlatformSettings } from '../services/platformSettingsService.js';
import { SettingsController } from '../controllers/settingsController.js';
import { SearchController } from '../controllers/searchController.js';
import { SearchService } from '../services/searchService.js';
import { AiGenerateController } from '../controllers/aiGenerateController.js';
import { authMiddleware } from '../middleware/authMiddleware.js';
import { AuthService } from '../services/authService.js';
import { apiRouter } from '../routes/apiRouter.js';
import { getPool } from '../db/pool.js';
import { clearAiRateLimitsForTest, STRICT_CITATION_INSTRUCTION } from '../services/ai/aiRequestGuard.js';
import { getAiProvider } from '../services/ai/index.js';

function mockPoolQuery(fn) {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  pool.query = fn;
  return () => {
    pool.query = origQuery;
  };
}
function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function createMockRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    writableEnded: false,
    headersSent: false,
    on() {},
    off() {},
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    getHeader(name) {
      return headers[String(name).toLowerCase()];
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.writableEnded = true;
      this.headersSent = true;
      return this;
    }
  };
  return res;
}

test('PlatformSettingsService: parses DB rows, caches for 15s, and invalidates on SettingsController.updateSettings', async () => {
  PlatformSettingsService.invalidateCache();
  let queryCount = 0;
  let updatedKey = null;

  const restorePool = mockPoolQuery(async (sql, params) => {
    if (String(sql).includes('SELECT setting_key, setting_value FROM platform_settings')) {
      queryCount += 1;
      return [[
        { setting_key: 'maintenance_mode', setting_value: 'true' },
        { setting_key: 'default_model', setting_value: 'gpt-4o-mini' },
        { setting_key: 'strict_citation_grounding', setting_value: 'false' },
        { setting_key: 'chat_hourly_cap', setting_value: '120' },
        { setting_key: 'search_hourly_cap', setting_value: '45' },
        { setting_key: 'session_timeout_minutes', setting_value: '60' }
      ]];
    }
    if (String(sql).includes('INSERT INTO platform_settings')) {
      updatedKey = params[1];
      return [{ affectedRows: 1 }];
    }
    return [[]];
  });

  try {
    const first = await PlatformSettingsService.getSettings();
    const second = await PlatformSettingsService.getSettings();
    assert.equal(queryCount, 1);
    assert.equal(first.maintenance_mode, true);
    assert.equal(first.default_model, 'gpt-4o-mini');
    assert.equal(first.strict_citation_grounding, false);
    assert.equal(first.chat_hourly_cap, 120);
    assert.equal(first.search_hourly_cap, 45);
    assert.equal(first.session_timeout_minutes, 60);
    assert.deepEqual(first, second);

    const req = { body: { maintenance_mode: 'false' } };
    const res = createMockRes();
    await SettingsController.updateSettings(req, res, (err) => { throw err; });
    assert.equal(res.statusCode, 200);
    assert.equal(updatedKey, 'maintenance_mode');

    await PlatformSettingsService.getSettings();
    assert.equal(queryCount, 2);
  } finally {
    restorePool();
    PlatformSettingsService.invalidateCache();
  }
});

test('PlatformSettingsService: falls back to safe defaults on DB failure', async () => {
  PlatformSettingsService.invalidateCache();
  const restorePool = mockPoolQuery(async () => {
    throw new Error('DB connection lost');
  });

  try {
    const settings = await PlatformSettingsService.getSettings();
    assert.deepEqual(settings, getDefaultPlatformSettings());
  } finally {
    restorePool();
    PlatformSettingsService.invalidateCache();
  }
});

test('Maintenance mode: blocks normal user with 503, allows SUPER_ADMIN and exempt routes', async () => {
  PlatformSettingsService.invalidateCache();
  const userToken = AuthService.generateToken({ id: 'usr_1', email: 'u@example.com', role: 'USER', name: 'User' });
  const superToken = AuthService.generateToken({ id: 'usr_sa', email: 'sa@example.com', role: 'SUPER_ADMIN', name: 'Super' });

  const restorePool = mockPoolQuery(async (sql, params) => {
    const s = String(sql);
    if (s.includes('FROM platform_settings')) {
      return [[
        { setting_key: 'maintenance_mode', setting_value: 'true' },
        { setting_key: 'session_timeout_minutes', setting_value: '120' }
      ]];
    }
    if (s.includes('FROM users WHERE id = ?')) {
      if (params[0] === 'usr_sa') {
        return [[{ id: 'usr_sa', role: 'SUPER_ADMIN', plan_badge: 'enterprise' }]];
      }
      return [[{ id: 'usr_1', role: 'USER', plan_badge: 'free' }]];
    }
    return [[]];
  });

  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);

  const { server, baseUrl } = await startTestServer(app);
  try {
    const blockedRes = await fetch(`${baseUrl}/api/conversations`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    assert.equal(blockedRes.status, 503);
    const blockedJson = await blockedRes.json();
    assert.equal(blockedJson.code, 'PLATFORM_MAINTENANCE');

    const healthRes = await fetch(`${baseUrl}/api/health`);
    const healthJson = await healthRes.json();
    assert.notEqual(healthJson.code, 'PLATFORM_MAINTENANCE');

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    assert.equal(meRes.status, 200);

    const superRes = await fetch(`${baseUrl}/api/auth/superadmin-check`, {
      headers: { Authorization: `Bearer ${superToken}` }
    });
    assert.equal(superRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    restorePool();
    PlatformSettingsService.invalidateCache();
  }
});

test('AiGenerateController: applies default_model when omitted and strict_citation_grounding when enabled', async () => {
  PlatformSettingsService.invalidateCache();
  clearAiRateLimitsForTest();

  const restorePool = mockPoolQuery(async (sql) => {
    if (String(sql).includes('FROM platform_settings')) {
      return [[
        { setting_key: 'default_model', setting_value: 'gemma3:4b' },
        { setting_key: 'strict_citation_grounding', setting_value: 'true' }
      ]];
    }
    return [[]];
  });

  const capturedCalls = [];
  const ollamaProvider = getAiProvider('ollama');
  const origGenerate = ollamaProvider.generateResponse.bind(ollamaProvider);
  ollamaProvider.generateResponse = async (opts) => {
    capturedCalls.push(opts);
    return { content: 'ok', model: opts.model, provider: 'ollama' };
  };

  try {
    const req1 = {
      user: { id: 'usr_ai_1', isGuest: false, role: 'USER' },
      ip: '127.0.0.1',
      body: { prompt: 'Summarize this', systemPrompt: 'You are helpful.' }
    };
    const res1 = createMockRes();
    await AiGenerateController.generate(req1, res1, (err) => { throw err; });
    assert.equal(res1.statusCode, 200);
    assert.equal(capturedCalls[0].model, 'gemma3:4b');
    assert.equal(capturedCalls[0].messages[0].content, STRICT_CITATION_INSTRUCTION);

    const req2 = {
      user: { id: 'usr_ai_1', isGuest: false, role: 'USER' },
      ip: '127.0.0.1',
      body: { prompt: 'Summarize this', model: 'gemma3:12b' }
    };
    const res2 = createMockRes();
    await AiGenerateController.generate(req2, res2, (err) => { throw err; });
    assert.equal(res2.statusCode, 200);
    assert.equal(capturedCalls[1].model, 'gemma3:12b');
  } finally {
    ollamaProvider.generateResponse = origGenerate;
    restorePool();
    PlatformSettingsService.invalidateCache();
    clearAiRateLimitsForTest();
  }
});

test('SearchController: enforces search_hourly_cap with 429 and Retry-After', async () => {
  PlatformSettingsService.invalidateCache();
  clearAiRateLimitsForTest();

  const restorePool = mockPoolQuery(async (sql) => {
    if (String(sql).includes('FROM platform_settings')) {
      return [[{ setting_key: 'search_hourly_cap', setting_value: '2' }]];
    }
    return [[]];
  });

  const origSearch = SearchService.search;
  SearchService.search = async () => ({ conversations: [], messages: [], totalCount: 0 });

  try {
    for (let i = 0; i < 2; i += 1) {
      const req = { user: { id: 'usr_search_1', isGuest: false }, ip: '127.0.0.1', query: { q: 'hello' } };
      const res = createMockRes();
      await SearchController.search(req, res, (err) => { throw err; });
      assert.equal(res.statusCode, 200);
    }

    const req3 = { user: { id: 'usr_search_1', isGuest: false }, ip: '127.0.0.1', query: { q: 'hello' } };
    const res3 = createMockRes();
    await SearchController.search(req3, res3, (err) => { throw err; });
    assert.equal(res3.statusCode, 429);
    assert.equal(res3.body.code, 'SEARCH_HOURLY_CAP_EXCEEDED');
    assert.ok(Number(res3.getHeader('retry-after')) >= 1);
  } finally {
    SearchService.search = origSearch;
    restorePool();
    PlatformSettingsService.invalidateCache();
    clearAiRateLimitsForTest();
  }
});

test('authMiddleware: enforces session_timeout_minutes on stale JWT and accepts fresh JWT', async () => {
  PlatformSettingsService.invalidateCache();
  const restorePool = mockPoolQuery(async (sql) => {
    const s = String(sql);
    if (s.includes('FROM platform_settings')) {
      return [[{ setting_key: 'session_timeout_minutes', setting_value: '10' }]];
    }
    if (s.includes('FROM users WHERE id = ?')) {
      return [[{ id: 'usr_sess', role: 'USER', plan_badge: 'free' }]];
    }
    return [[]];
  });

  const freshToken = AuthService.generateToken({ id: 'usr_sess', email: 's@example.com', role: 'USER' });

  try {
    let nextCalled = false;
    const reqFresh = { headers: { authorization: `Bearer ${freshToken}` } };
    const resFresh = createMockRes();
    await authMiddleware(reqFresh, resFresh, () => { nextCalled = true; });
    assert.equal(nextCalled, true);

    const realNow = Date.now();
    const origNow = Date.now;
    Date.now = () => realNow + 20 * 60 * 1000;
    try {
      const reqStale = { headers: { authorization: `Bearer ${freshToken}` } };
      const resStale = createMockRes();
      await authMiddleware(reqStale, resStale, () => {
        throw new Error('next() should not be called for stale session');
      });
      assert.equal(resStale.statusCode, 401);
      assert.equal(resStale.body.code, 'SESSION_TIMEOUT');
    } finally {
      Date.now = origNow;
    }
  } finally {
    restorePool();
    PlatformSettingsService.invalidateCache();
  }
});

test('Maintenance mode: blocks USER/ADMIN login and public signup with 503, allows SUPER_ADMIN login', async () => {
  const { AuthController } = await import('../controllers/authController.js');
  PlatformSettingsService.invalidateCache();

  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql) => {
    if (String(sql).includes('FROM platform_settings')) {
      return [[{ setting_key: 'maintenance_mode', setting_value: 'true' }]];
    }
    return [[]];
  };

  const origLogin = AuthService.login;
  try {
    // Public signup blocked with 503
    const regRes = createMockRes();
    await AuthController.register({ body: { name: 'New', email: 'new@example.com', password: 'Password123!' } }, regRes);
    assert.equal(regRes.statusCode, 503);
    assert.equal(regRes.body.code, 'PLATFORM_MAINTENANCE');

    // USER login blocked with 503
    AuthService.login = async () => ({ token: 'tok_u', user: { id: 'u1', role: 'USER' } });
    const userRes = createMockRes();
    await AuthController.login({ body: { email: 'u@example.com', password: 'pw' } }, userRes);
    assert.equal(userRes.statusCode, 503);
    assert.equal(userRes.body.code, 'PLATFORM_MAINTENANCE');

    // ADMIN login blocked with 503
    AuthService.login = async () => ({ token: 'tok_a', user: { id: 'a1', role: 'ADMIN' } });
    const adminRes = createMockRes();
    await AuthController.login({ body: { email: 'a@example.com', password: 'pw' } }, adminRes);
    assert.equal(adminRes.statusCode, 503);
    assert.equal(adminRes.body.code, 'PLATFORM_MAINTENANCE');

    // SUPER_ADMIN login allowed with 200
    AuthService.login = async () => ({ token: 'tok_sa', user: { id: 'sa1', role: 'SUPER_ADMIN' } });
    const saRes = createMockRes();
    await AuthController.login({ body: { email: 'sa@example.com', password: 'pw' } }, saRes);
    assert.equal(saRes.statusCode, 200);
    assert.equal(saRes.body.token, 'tok_sa');
  } finally {
    AuthService.login = origLogin;
    pool.query = origQuery;
    PlatformSettingsService.invalidateCache();
  }
});
