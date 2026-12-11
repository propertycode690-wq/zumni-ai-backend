import test from 'node:test';
import assert from 'node:assert/strict';

import { QuotaService, QuotaExceededError } from '../services/quotaService.js';
import { SearchController } from '../controllers/searchController.js';
import { SearchService } from '../services/searchService.js';
import { AiGenerateController } from '../controllers/aiGenerateController.js';
import { AttachmentController } from '../controllers/attachmentController.js';
import { getAiProvider } from '../services/ai/index.js';
import { getPool } from '../db/pool.js';
import { clearAiRateLimitsForTest } from '../services/ai/aiRequestGuard.js';
import { PlatformSettingsService } from '../services/platformSettingsService.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    writableEnded: false,
    headersSent: false,
    on() {},
    off() {},
    setHeader() {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.writableEnded = true;
      return this;
    }
  };
}

function createInMemoryQuotaPool(initialQuotas = {}) {
  const quotas = new Map(Object.entries(initialQuotas));
  const records = new Map();
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM platform_settings')) {
      return [[]];
    }
    if (s.includes('SELECT * FROM user_quotas WHERE user_id = ?')) {
      const row = quotas.get(params[0]);
      return [row ? [{ ...row }] : []];
    }
    if (s.includes('INSERT IGNORE INTO user_quotas')) {
      const [id, userId] = params;
      if (!quotas.has(userId)) {
        quotas.set(userId, {
          id,
          user_id: userId,
          plan_tier: 'Free',
          max_chats_per_month: 1000,
          used_chats: 0,
          max_searches_per_month: 500,
          used_searches: 0,
          max_storage_bytes: 10737418240,
          used_storage_bytes: 0
        });
      }
      return [{ affectedRows: 1 }];
    }
    if (s.includes('UPDATE user_quotas') && s.includes('<=')) {
      const [units, userId] = params;
      const q = quotas.get(userId);
      if (!q) return [{ affectedRows: 0 }];
      if (s.includes('used_chats')) {
        if (q.used_chats + units > q.max_chats_per_month) return [{ affectedRows: 0 }];
        q.used_chats += units;
        return [{ affectedRows: 1 }];
      }
      if (s.includes('used_searches')) {
        if (q.used_searches + units > q.max_searches_per_month) return [{ affectedRows: 0 }];
        q.used_searches += units;
        return [{ affectedRows: 1 }];
      }
      if (s.includes('used_storage_bytes')) {
        if (q.used_storage_bytes + units > q.max_storage_bytes) return [{ affectedRows: 0 }];
        q.used_storage_bytes += units;
        return [{ affectedRows: 1 }];
      }
    }
    if (s.includes('UPDATE user_quotas') && s.includes('GREATEST(0,')) {
      const [units, userId] = params;
      const q = quotas.get(userId);
      if (q && s.includes('used_chats')) {
        q.used_chats = Math.max(0, q.used_chats - units);
      }
      return [{ affectedRows: 1 }];
    }
    if (s.includes('SELECT id FROM usage_records WHERE id = ?')) {
      return [records.has(params[0]) ? [{ id: params[0] }] : []];
    }
    if (s.includes('INSERT IGNORE INTO usage_records')) {
      const [id, userId, opType, units] = params;
      if (!records.has(id)) {
        records.set(id, { id, user_id: userId, operation_type: opType, units });
      }
      return [{ affectedRows: 1 }];
    }
    return [[]];
  };

  return {
    quotas,
    records,
    restore() {
      pool.query = origQuery;
    }
  };
}

test('QuotaService: missing quota creates safe defaults, atomic concurrency prevents exceeding limit, and idempotencyKey prevents double-count', async () => {
  const mock = createInMemoryQuotaPool({
    usr_conc: {
      id: 'qt_c',
      user_id: 'usr_conc',
      max_chats_per_month: 2,
      used_chats: 0,
      max_searches_per_month: 10,
      used_searches: 0,
      max_storage_bytes: 1000,
      used_storage_bytes: 0
    }
  });

  try {
    // Missing user gets default quota
    const created = await QuotaService.ensureUserQuota('usr_new');
    assert.equal(created.max_chats_per_month, 1000);
    assert.equal(created.used_chats, 0);

    // Concurrent requests: 5 parallel attempts against limit 2 -> only 2 succeed
    const results = await Promise.allSettled([
      QuotaService.consumeQuota('usr_conc', 'chat', 1),
      QuotaService.consumeQuota('usr_conc', 'chat', 1),
      QuotaService.consumeQuota('usr_conc', 'chat', 1),
      QuotaService.consumeQuota('usr_conc', 'chat', 1),
      QuotaService.consumeQuota('usr_conc', 'chat', 1)
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 2);
    assert.equal(rejected.length, 3);
    assert.ok(rejected.every((r) => r.reason instanceof QuotaExceededError && r.reason.statusCode === 429));

    // Idempotency key prevents double-count
    const r1 = await QuotaService.consumeQuota('usr_new', 'chat', 1, { idempotencyKey: 'job_123' });
    const r2 = await QuotaService.consumeQuota('usr_new', 'chat', 1, { idempotencyKey: 'job_123' });
    assert.equal(r1.duplicate, false);
    assert.equal(r2.duplicate, true);
    assert.equal(mock.quotas.get('usr_new').used_chats, 1);
  } finally {
    mock.restore();
  }
});

test('SearchController & AttachmentController: enforce search and storage quotas with 429 on exhaustion', async () => {
  clearAiRateLimitsForTest();
  PlatformSettingsService.invalidateCache();
  const mock = createInMemoryQuotaPool({
    usr_q: {
      id: 'qt_q',
      user_id: 'usr_q',
      max_chats_per_month: 10,
      used_chats: 0,
      max_searches_per_month: 1,
      used_searches: 0,
      max_storage_bytes: 100,
      used_storage_bytes: 0
    }
  });

  const origSearch = SearchService.search;
  SearchService.search = async () => ({ conversations: [], messages: [], totalCount: 0 });

  try {
    // Search 1 succeeds, Search 2 returns 429
    const resS1 = createMockRes();
    await SearchController.search({ user: { id: 'usr_q', isGuest: false }, ip: '127.0.0.1', query: { q: 'test' } }, resS1, (e) => { throw e; });
    assert.equal(resS1.statusCode, 200);

    const resS2 = createMockRes();
    await SearchController.search({ user: { id: 'usr_q', isGuest: false }, ip: '127.0.0.1', query: { q: 'test' } }, resS2, (e) => { throw e; });
    assert.equal(resS2.statusCode, 429);
    assert.equal(resS2.body.code, 'QUOTA_EXCEEDED');

    // Storage upload exceeding 100 bytes returns 429
    const resUp = createMockRes();
    await AttachmentController.uploadFiles({
      user: { id: 'usr_q', isGuest: false },
      body: { conversationId: 'conv_1' },
      files: [{ originalname: 'big.png', size: 150 }]
    }, resUp, (e) => { throw e; });
    assert.equal(resUp.statusCode, 429);
    assert.equal(resUp.body.code, 'QUOTA_EXCEEDED');
  } finally {
    SearchService.search = origSearch;
    mock.restore();
    clearAiRateLimitsForTest();
    PlatformSettingsService.invalidateCache();
  }
});

test('AiGenerateController: releases reserved chat quota when provider fails', async () => {
  clearAiRateLimitsForTest();
  PlatformSettingsService.invalidateCache();
  const mock = createInMemoryQuotaPool({
    usr_ai: {
      id: 'qt_ai',
      user_id: 'usr_ai',
      max_chats_per_month: 5,
      used_chats: 0,
      max_searches_per_month: 5,
      used_searches: 0,
      max_storage_bytes: 1000,
      used_storage_bytes: 0
    }
  });

  const ollama = getAiProvider('ollama');
  const origGen = ollama.generateResponse.bind(ollama);
  ollama.generateResponse = async () => {
    throw new Error('Provider down');
  };

  try {
    const res = createMockRes();
    await AiGenerateController.generate({
      user: { id: 'usr_ai', isGuest: false, role: 'USER' },
      ip: '127.0.0.1',
      body: { prompt: 'Hello' }
    }, res, (e) => { throw e; });

    assert.equal(res.statusCode, 502);
    assert.equal(mock.quotas.get('usr_ai').used_chats, 0);
  } finally {
    ollama.generateResponse = origGen;
    mock.restore();
    clearAiRateLimitsForTest();
    PlatformSettingsService.invalidateCache();
  }
});

test('QuotaService: monthly reset_date rollover resets chats/searches but preserves storage and prevents premature reset', async () => {
  const pastReset = '2025-01-01 00:00:00';
  const futureReset = '2099-01-01 00:00:00';
  const state = {
    usr_past: {
      id: 'qt_1',
      user_id: 'usr_past',
      plan_tier: 'Starter Workspace',
      max_chats_per_month: 50,
      used_chats: 42,
      max_searches_per_month: 25,
      used_searches: 19,
      max_storage_bytes: 104857600,
      used_storage_bytes: 2048,
      reset_date: pastReset,
    },
    usr_future: {
      id: 'qt_2',
      user_id: 'usr_future',
      plan_tier: 'Starter Workspace',
      max_chats_per_month: 50,
      used_chats: 10,
      max_searches_per_month: 25,
      used_searches: 5,
      max_storage_bytes: 104857600,
      used_storage_bytes: 1024,
      reset_date: futureReset,
    },
  };

  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM user_subscriptions')) return [[], []];
    if (s.startsWith('SELECT * FROM user_quotas WHERE user_id = ?')) {
      const row = state[params[0]];
      return [row ? [{ ...row }] : [], []];
    }
    if (s.includes('SET used_chats = 0, used_searches = 0, reset_date = ?')) {
      const [nextReset, userId, nowSql] = params;
      const row = state[userId];
      if (row && row.reset_date <= nowSql) {
        row.used_chats = 0;
        row.used_searches = 0;
        row.reset_date = nextReset;
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 0 }, []];
    }
    return [[], []];
  };

  try {
    const resetRow = await QuotaService.ensureUserQuota('usr_past');
    assert.equal(resetRow.used_chats, 0);
    assert.equal(resetRow.used_searches, 0);
    assert.equal(resetRow.used_storage_bytes, 2048);
    assert.notEqual(resetRow.reset_date, pastReset);

    const noResetRow = await QuotaService.ensureUserQuota('usr_future');
    assert.equal(noResetRow.used_chats, 10);
    assert.equal(noResetRow.used_searches, 5);
    assert.equal(noResetRow.reset_date, futureReset);
  } finally {
    pool.query = origQuery;
  }
});

test('QuotaService: resolves active subscription plan limits and syncs on upgrade/downgrade', async () => {
  let activeSub = { plan_id: 'plan_pro', plan_name: 'Pro Creator & Marketer' };
  const quotas = new Map();

  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM user_subscriptions')) {
      return [activeSub ? [{ ...activeSub }] : [], []];
    }
    if (s.startsWith('SELECT * FROM user_quotas WHERE user_id = ?')) {
      const row = quotas.get(params[0]);
      return [row ? [{ ...row }] : [], []];
    }
    if (s.startsWith('INSERT IGNORE INTO user_quotas')) {
      const [id, userId, planTier, maxChats, maxSearches, maxStorage, resetDate] = params;
      if (!quotas.has(userId)) {
        quotas.set(userId, {
          id,
          user_id: userId,
          plan_tier: planTier,
          max_chats_per_month: maxChats,
          used_chats: 0,
          max_searches_per_month: maxSearches,
          used_searches: 0,
          max_storage_bytes: maxStorage,
          used_storage_bytes: 0,
          reset_date: resetDate,
        });
      }
      return [{ affectedRows: 1 }, []];
    }
    if (s.includes('SET plan_tier = ?, max_chats_per_month = ?, max_searches_per_month = ?, max_storage_bytes = ?')) {
      const [planTier, maxChats, maxSearches, maxStorage, userId] = params;
      const row = quotas.get(userId);
      if (row) {
        row.plan_tier = planTier;
        row.max_chats_per_month = maxChats;
        row.max_searches_per_month = maxSearches;
        row.max_storage_bytes = maxStorage;
      }
      return [{ affectedRows: 1 }, []];
    }
    return [[], []];
  };

  try {
    const proQuota = await QuotaService.ensureUserQuota('usr_plan');
    assert.equal(proQuota.plan_tier, 'Pro Creator & Marketer');
    assert.equal(proQuota.max_chats_per_month, 1000);

    // Downgrade to no active subscription -> Starter Workspace (50 chats)
    activeSub = null;
    const freeQuota = await QuotaService.ensureUserQuota('usr_plan');
    assert.equal(freeQuota.plan_tier, 'Starter Workspace');
    assert.equal(freeQuota.max_chats_per_month, 50);
  } finally {
    pool.query = origQuery;
  }
});

test('Phase 3/4: Brand & Design storage quota enforcement, DB rollback, delete release, and non-negative release', async () => {
  const { BrandController } = await import('../controllers/brandController.js');
  const { DesignController } = await import('../controllers/designController.js');
  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  const quotas = new Map([
    [
      'usr_st',
      {
        id: 'qt_st',
        user_id: 'usr_st',
        plan_tier: 'Starter Workspace',
        max_chats_per_month: 50,
        used_chats: 0,
        max_searches_per_month: 25,
        used_searches: 0,
        max_storage_bytes: 5000,
        used_storage_bytes: 0,
        reset_date: '2099-01-01 00:00:00',
      },
    ],
  ]);
  const brandAssets = new Map();
  let failNextInsert = false;

  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM user_subscriptions')) return [[], []];
    if (s.startsWith('SELECT * FROM user_quotas WHERE user_id = ?')) {
      const q = quotas.get(params[0]);
      return [q ? [{ ...q }] : [], []];
    }
    if (s.includes('SET used_storage_bytes = used_storage_bytes + ?')) {
      const [units, userId, units2] = params;
      const q = quotas.get(userId);
      if (q && q.used_storage_bytes + units2 <= q.max_storage_bytes) {
        q.used_storage_bytes += units;
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 0 }, []];
    }
    if (s.includes('SET used_storage_bytes = GREATEST(0, used_storage_bytes - ?)')) {
      const [units, userId] = params;
      const q = quotas.get(userId);
      if (q) q.used_storage_bytes = Math.max(0, q.used_storage_bytes - units);
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith('INSERT IGNORE INTO usage_records')) return [{ affectedRows: 1 }, []];
    if (s.startsWith('INSERT INTO brand_assets')) {
      if (failNextInsert) {
        failNextInsert = false;
        throw new Error('Simulated DB failure');
      }
      const [id, userId, brandId, title, category, assetUrl, mimeType, fileSize] = params;
      brandAssets.set(id, { id, user_id: userId, brand_id: brandId, title, category, asset_url: assetUrl, mime_type: mimeType, file_size: fileSize });
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith('SELECT * FROM brand_assets WHERE id = ?')) {
      const row = brandAssets.get(params[0]);
      return [row ? [row] : [], []];
    }
    if (s.startsWith('SELECT file_size FROM brand_assets WHERE id = ? AND user_id = ?')) {
      const row = brandAssets.get(params[0]);
      return [row && row.user_id === params[1] ? [{ file_size: row.file_size }] : [], []];
    }
    if (s.startsWith('DELETE FROM brand_assets WHERE id = ? AND user_id = ?')) {
      const row = brandAssets.get(params[0]);
      if (row && row.user_id === params[1]) {
        brandAssets.delete(params[0]);
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 0 }, []];
    }
    return [[], []];
  };

  try {
    // 1. Upload within quota -> 201
    const okRes = createMockRes();
    await BrandController.createOrUploadBrandAsset(
      { user: { id: 'usr_st' }, body: { category: 'logo', title: 'L1' }, file: { filename: 'l1.png', mimetype: 'image/png', size: 3000 } },
      okRes
    );
    assert.equal(okRes.statusCode, 201);
    assert.equal(quotas.get('usr_st').used_storage_bytes, 3000);

    // 2. Upload exceeding remaining quota -> 429
    const overRes = createMockRes();
    await DesignController.uploadDesignAsset(
      { user: { id: 'usr_st' }, body: { title: 'Big' }, file: { filename: 'big.png', mimetype: 'image/png', size: 3000 } },
      overRes
    );
    assert.equal(overRes.statusCode, 429);

    // 3. DB failure rolls back consumed quota -> 500 & used_storage_bytes unchanged
    failNextInsert = true;
    const errRes = createMockRes();
    await BrandController.createOrUploadBrandAsset(
      { user: { id: 'usr_st' }, body: { category: 'logo', title: 'Fail' }, file: { filename: 'f.png', mimetype: 'image/png', size: 1000 } },
      errRes
    );
    assert.equal(errRes.statusCode, 500);
    assert.equal(quotas.get('usr_st').used_storage_bytes, 3000);

    // 4. Delete releases storage once, duplicate delete does not go negative
    const del1 = createMockRes();
    await BrandController.deleteBrandAsset({ user: { id: 'usr_st' }, params: { assetId: okRes.body.asset.id } }, del1);
    assert.equal(del1.statusCode, 200);
    assert.equal(quotas.get('usr_st').used_storage_bytes, 0);

    const del2 = createMockRes();
    await BrandController.deleteBrandAsset({ user: { id: 'usr_st' }, params: { assetId: okRes.body.asset.id } }, del2);
    assert.equal(del2.statusCode, 404);
    assert.equal(quotas.get('usr_st').used_storage_bytes, 0);
  } finally {
    pool.query = origQuery;
  }
});

test('Phase 3/4: VideoService.recordUsage enforces chat quota and throws 429 when exhausted', async () => {
  const { VideoService } = await import('../services/video/videoService.js');
  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  const quotas = new Map([
    [
      'usr_vid',
      {
        id: 'qt_vid',
        user_id: 'usr_vid',
        plan_tier: 'Starter Workspace',
        max_chats_per_month: 1,
        used_chats: 1,
        max_searches_per_month: 25,
        used_searches: 0,
        max_storage_bytes: 104857600,
        used_storage_bytes: 0,
        reset_date: '2099-01-01 00:00:00',
      },
    ],
  ]);

  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM user_subscriptions')) return [[], []];
    if (s.startsWith('SELECT * FROM user_quotas WHERE user_id = ?')) {
      const q = quotas.get(params[0]);
      return [q ? [{ ...q }] : [], []];
    }
    if (s.includes('SET used_chats = used_chats + ?')) return [{ affectedRows: 0 }, []];
    return [[], []];
  };

  try {
    await assert.rejects(
      () => VideoService.recordUsage('usr_vid', 'VIDEO_GENERATE', { jobId: 'j1' }),
      (err) => err instanceof QuotaExceededError && err.statusCode === 429
    );
  } finally {
    pool.query = origQuery;
  }
});

test('TASK-010 Gap 2: SearchController releases search quota when SearchService.search fails', async () => {
  const { SearchController } = await import('../controllers/searchController.js');
  const { SearchService } = await import('../services/searchService.js');
  const { QuotaService } = await import('../services/quotaService.js');

  const origConsume = QuotaService.consumeQuota;
  const origRelease = QuotaService.releaseQuota;
  const origSearch = SearchService.search;

  let released = 0;
  QuotaService.consumeQuota = async () => ({ duplicate: false, recordId: 'use_search_fail_1' });
  QuotaService.releaseQuota = async () => { released += 1; };
  SearchService.search = async () => { throw new Error('Search DB timeout'); };

  let nextErr = null;
  const req = { query: { q: 'test query' }, user: { id: 'usr_s1', isGuest: false }, headers: {} };
  const res = {
    statusCode: 200,
    setHeader() {},
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };

  try {
    await SearchController.search(req, res, (err) => { nextErr = err; });
    assert.ok(nextErr instanceof Error);
    assert.equal(released, 1);
  } finally {
    QuotaService.consumeQuota = origConsume;
    QuotaService.releaseQuota = origRelease;
    SearchService.search = origSearch;
  }
});

test('TASK-010 Gap 3: AttachmentController releases storage quota on 403 ownership failure', async () => {
  const { AttachmentController } = await import('../controllers/attachmentController.js');
  const { QuotaService } = await import('../services/quotaService.js');
  const { getPool } = await import('../db/pool.js');

  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  const origConsume = QuotaService.consumeQuota;
  const origRelease = QuotaService.releaseQuota;

  let releasedBytes = 0;
  QuotaService.consumeQuota = async () => ({ duplicate: false, recordId: 'use_attach_fail_1' });
  QuotaService.releaseQuota = async (_uid, _dim, units) => { releasedBytes += units; };
  pool.query = async () => [[{ user_id: 'other_user' }], []];

  const req = {
    body: { conversationId: 'conv_other' },
    user: { id: 'usr_a1', isGuest: false },
    files: [{ size: 2048, filename: 'a.txt', originalname: 'a.txt', mimetype: 'text/plain', path: '/tmp/a.txt' }],
    headers: {}
  };
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };

  try {
    await AttachmentController.uploadFiles(req, res, () => {});
    assert.equal(res.statusCode, 403);
    assert.equal(releasedBytes, 2048);
  } finally {
    pool.query = origQuery;
    QuotaService.consumeQuota = origConsume;
    QuotaService.releaseQuota = origRelease;
  }
});
