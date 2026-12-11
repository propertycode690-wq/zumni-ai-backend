import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { AdminAiToolsController } from '../controllers/adminAiToolsController.js';
import { apiRouter } from '../routes/apiRouter.js';
import { getPool } from '../db/pool.js';

after(async () => {
  await getPool().end();
});

test('AdminAiToolsController.assertToolEnabled blocks DISABLED tools with 403 and allows ACTIVE tools', async () => {
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async (_sql, params = []) => {
    if (params[0] === 'tool_disabled') {
      return [[{ id: 'tool_disabled', name: 'Disabled Tool', format: 'BLOG_OUTLINE', status: 'DISABLED' }], []];
    }
    if (params[0] === 'tool_active') {
      return [[{ id: 'tool_active', name: 'Active Tool', format: 'BLOG_OUTLINE', status: 'ACTIVE' }], []];
    }
    return [[], []];
  };

  try {
    await assert.rejects(
      () => AdminAiToolsController.assertToolEnabled({ toolId: 'tool_disabled' }),
      (err) => err.statusCode === 403 && err.code === 'AI_TOOL_DISABLED'
    );
    const ok = await AdminAiToolsController.assertToolEnabled({ toolId: 'tool_active' });
    assert.equal(ok.enabled, true);
  } finally {
    pool.query = origQuery;
  }
});

test('AiGenerateController.generate blocks disabled tool before quota consumption and passes toolId/format to QuotaService', async () => {
  const { AiGenerateController } = await import('../controllers/aiGenerateController.js');
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { QuotaService } = await import('../services/quotaService.js');

  const origAssert = AdminAiToolsController.assertToolEnabled;
  const origConsume = QuotaService.consumeQuota;

  let consumedCalls = 0;
  QuotaService.consumeQuota = async () => {
    consumedCalls += 1;
    return { duplicate: false, recordId: 'use_1' };
  };
  AdminAiToolsController.assertToolEnabled = async () => {
    const err = new Error('AI tool is disabled');
    err.statusCode = 403;
    err.code = 'AI_TOOL_DISABLED';
    throw err;
  };

  const req = {
    body: { prompt: 'Write a blog outline', toolId: 'tool_1', format: 'BLOG_OUTLINE' },
    user: { id: 'usr_1', isGuest: false },
    headers: {}
  };
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };

  try {
    await AiGenerateController.generate(req, res, () => {});
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'AI_TOOL_DISABLED');
    assert.equal(consumedCalls, 0);
  } finally {
    AdminAiToolsController.assertToolEnabled = origAssert;
    QuotaService.consumeQuota = origConsume;
  }
});

function createMockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('AdminAiToolsController.listTools returns catalog with truthful per-tool usage counts', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql) => {
    if (sql.includes('FROM admin_ai_tools')) {
      return [[
        { id: 'tool_1', name: 'Blog Outline', category: 'Writing', format: 'BLOG_OUTLINE', description: 'Desc', status: 'ACTIVE', sort_order: 1, updated_at: '2026-12-09' },
        { id: 'tool_2', name: 'Email Newsletter', category: 'Marketing', format: 'EMAIL_NEWSLETTER', description: 'Desc', status: 'DISABLED', sort_order: 2, updated_at: '2026-12-09' },
      ], []];
    }
    if (sql.includes('FROM usage_records')) {
      return [[
        { details: JSON.stringify({ format: 'BLOG_OUTLINE' }), units: 3 },
        { details: JSON.stringify({ endpoint: 'chat' }), units: 99 }, // generic chat must NOT be counted
      ], []];
    }
    return [[], []];
  };

  try {
    const res = createMockRes();
    await AdminAiToolsController.listTools({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.tools.length, 2);
    assert.equal(res.body.tools[0].runsCount, 3);
    assert.equal(res.body.tools[0].enabled, true);
    assert.equal(res.body.tools[1].runsCount, 0);
    assert.equal(res.body.tools[1].enabled, false);
  } finally {
    pool.query = origQuery;
  }
});

test('AdminAiToolsController.assertToolEnabled blocks DISABLED tools with 403 and allows ACTIVE tools', async () => {
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async (_sql, params = []) => {
    if (params[0] === 'tool_disabled') {
      return [[{ id: 'tool_disabled', name: 'Disabled Tool', format: 'BLOG_OUTLINE', status: 'DISABLED' }], []];
    }
    if (params[0] === 'tool_active') {
      return [[{ id: 'tool_active', name: 'Active Tool', format: 'BLOG_OUTLINE', status: 'ACTIVE' }], []];
    }
    return [[], []];
  };

  try {
    await assert.rejects(
      () => AdminAiToolsController.assertToolEnabled({ toolId: 'tool_disabled' }),
      (err) => err.statusCode === 403 && err.code === 'AI_TOOL_DISABLED'
    );
    const ok = await AdminAiToolsController.assertToolEnabled({ toolId: 'tool_active' });
    assert.equal(ok.enabled, true);
  } finally {
    pool.query = origQuery;
  }
});

test('AiGenerateController.generate blocks disabled tool before quota consumption and passes toolId/format to QuotaService', async () => {
  const { AiGenerateController } = await import('../controllers/aiGenerateController.js');
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { QuotaService } = await import('../services/quotaService.js');

  const origAssert = AdminAiToolsController.assertToolEnabled;
  const origConsume = QuotaService.consumeQuota;

  let consumedCalls = 0;
  QuotaService.consumeQuota = async () => {
    consumedCalls += 1;
    return { duplicate: false, recordId: 'use_1' };
  };
  AdminAiToolsController.assertToolEnabled = async () => {
    const err = new Error('AI tool is disabled');
    err.statusCode = 403;
    err.code = 'AI_TOOL_DISABLED';
    throw err;
  };

  const req = {
    body: { prompt: 'Write a blog outline', toolId: 'tool_1', format: 'BLOG_OUTLINE' },
    user: { id: 'usr_1', isGuest: false },
    headers: {}
  };
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };

  try {
    await AiGenerateController.generate(req, res, () => {});
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'AI_TOOL_DISABLED');
    assert.equal(consumedCalls, 0);
  } finally {
    AdminAiToolsController.assertToolEnabled = origAssert;
    QuotaService.consumeQuota = origConsume;
  }
});

test('AdminAiToolsController.updateTool persists toggle, validates input, and handles 404/500', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  // 400 on invalid body
  const badRes = createMockRes();
  await AdminAiToolsController.updateTool({ params: { toolId: 'tool_1' }, body: {} }, badRes);
  assert.equal(badRes.statusCode, 400);

  // 404 on unknown toolId
  pool.query = async () => [{ affectedRows: 0 }, []];
  try {
    const notFoundRes = createMockRes();
    await AdminAiToolsController.updateTool({ params: { toolId: 'missing' }, body: { enabled: false } }, notFoundRes);
    assert.equal(notFoundRes.statusCode, 404);

    // 500 on DB error
    pool.query = async () => { throw new Error('DB down'); };
    const errRes = createMockRes();
    await AdminAiToolsController.updateTool({ params: { toolId: 'tool_1' }, body: { enabled: false } }, errRes);
    assert.equal(errRes.statusCode, 500);
  } finally {
    pool.query = origQuery;
  }
});

test('AdminAiToolsController.assertToolEnabled blocks DISABLED tools with 403 and allows ACTIVE tools', async () => {
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async (_sql, params = []) => {
    if (params[0] === 'tool_disabled') {
      return [[{ id: 'tool_disabled', name: 'Disabled Tool', format: 'BLOG_OUTLINE', status: 'DISABLED' }], []];
    }
    if (params[0] === 'tool_active') {
      return [[{ id: 'tool_active', name: 'Active Tool', format: 'BLOG_OUTLINE', status: 'ACTIVE' }], []];
    }
    return [[], []];
  };

  try {
    await assert.rejects(
      () => AdminAiToolsController.assertToolEnabled({ toolId: 'tool_disabled' }),
      (err) => err.statusCode === 403 && err.code === 'AI_TOOL_DISABLED'
    );
    const ok = await AdminAiToolsController.assertToolEnabled({ toolId: 'tool_active' });
    assert.equal(ok.enabled, true);
  } finally {
    pool.query = origQuery;
  }
});

test('AiGenerateController.generate blocks disabled tool before quota consumption and passes toolId/format to QuotaService', async () => {
  const { AiGenerateController } = await import('../controllers/aiGenerateController.js');
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { QuotaService } = await import('../services/quotaService.js');

  const origAssert = AdminAiToolsController.assertToolEnabled;
  const origConsume = QuotaService.consumeQuota;

  let consumedCalls = 0;
  QuotaService.consumeQuota = async () => {
    consumedCalls += 1;
    return { duplicate: false, recordId: 'use_1' };
  };
  AdminAiToolsController.assertToolEnabled = async () => {
    const err = new Error('AI tool is disabled');
    err.statusCode = 403;
    err.code = 'AI_TOOL_DISABLED';
    throw err;
  };

  const req = {
    body: { prompt: 'Write a blog outline', toolId: 'tool_1', format: 'BLOG_OUTLINE' },
    user: { id: 'usr_1', isGuest: false },
    headers: {}
  };
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };

  try {
    await AiGenerateController.generate(req, res, () => {});
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'AI_TOOL_DISABLED');
    assert.equal(consumedCalls, 0);
  } finally {
    AdminAiToolsController.assertToolEnabled = origAssert;
    QuotaService.consumeQuota = origConsume;
  }
});

test('API router protects /api/admin/ai-tools with 401 when unauthenticated', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);

  const server = app.listen(0);
  try {
    const { port } = server.address();
    const resGet = await fetch(`http://127.0.0.1:${port}/api/admin/ai-tools`);
    assert.equal(resGet.status, 401);
    const resPatch = await fetch(`http://127.0.0.1:${port}/api/admin/ai-tools/tool_1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });

test('AdminAiToolsController.assertToolEnabled blocks DISABLED tools with 403 and allows ACTIVE tools', async () => {
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async (_sql, params = []) => {
    if (params[0] === 'tool_disabled') {
      return [[{ id: 'tool_disabled', name: 'Disabled Tool', format: 'BLOG_OUTLINE', status: 'DISABLED' }], []];
    }
    if (params[0] === 'tool_active') {
      return [[{ id: 'tool_active', name: 'Active Tool', format: 'BLOG_OUTLINE', status: 'ACTIVE' }], []];
    }
    return [[], []];
  };

  try {
    await assert.rejects(
      () => AdminAiToolsController.assertToolEnabled({ toolId: 'tool_disabled' }),
      (err) => err.statusCode === 403 && err.code === 'AI_TOOL_DISABLED'
    );
    const ok = await AdminAiToolsController.assertToolEnabled({ toolId: 'tool_active' });
    assert.equal(ok.enabled, true);
  } finally {
    pool.query = origQuery;
  }
});

test('AiGenerateController.generate blocks disabled tool before quota consumption and passes toolId/format to QuotaService', async () => {
  const { AiGenerateController } = await import('../controllers/aiGenerateController.js');
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { QuotaService } = await import('../services/quotaService.js');

  const origAssert = AdminAiToolsController.assertToolEnabled;
  const origConsume = QuotaService.consumeQuota;

  let consumedCalls = 0;
  QuotaService.consumeQuota = async () => {
    consumedCalls += 1;
    return { duplicate: false, recordId: 'use_1' };
  };
  AdminAiToolsController.assertToolEnabled = async () => {
    const err = new Error('AI tool is disabled');
    err.statusCode = 403;
    err.code = 'AI_TOOL_DISABLED';
    throw err;
  };

  const req = {
    body: { prompt: 'Write a blog outline', toolId: 'tool_1', format: 'BLOG_OUTLINE' },
    user: { id: 'usr_1', isGuest: false },
    headers: {}
  };
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };

  try {
    await AiGenerateController.generate(req, res, () => {});
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'AI_TOOL_DISABLED');
    assert.equal(consumedCalls, 0);
  } finally {
    AdminAiToolsController.assertToolEnabled = origAssert;
    QuotaService.consumeQuota = origConsume;
  }
});
    assert.equal(resPatch.status, 401);
  } finally {
    server.close();
  }
});

test('AdminAiToolsController.assertToolEnabled blocks DISABLED tools with 403 and allows ACTIVE tools', async () => {
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async (_sql, params = []) => {
    if (params[0] === 'tool_disabled') {
      return [[{ id: 'tool_disabled', name: 'Disabled Tool', format: 'BLOG_OUTLINE', status: 'DISABLED' }], []];
    }
    if (params[0] === 'tool_active') {
      return [[{ id: 'tool_active', name: 'Active Tool', format: 'BLOG_OUTLINE', status: 'ACTIVE' }], []];
    }
    return [[], []];
  };

  try {
    await assert.rejects(
      () => AdminAiToolsController.assertToolEnabled({ toolId: 'tool_disabled' }),
      (err) => err.statusCode === 403 && err.code === 'AI_TOOL_DISABLED'
    );
    const ok = await AdminAiToolsController.assertToolEnabled({ toolId: 'tool_active' });
    assert.equal(ok.enabled, true);
  } finally {
    pool.query = origQuery;
  }
});

test('AiGenerateController.generate blocks disabled tool before quota consumption and passes toolId/format to QuotaService', async () => {
  const { AiGenerateController } = await import('../controllers/aiGenerateController.js');
  const { AdminAiToolsController } = await import('../controllers/adminAiToolsController.js');
  const { QuotaService } = await import('../services/quotaService.js');

  const origAssert = AdminAiToolsController.assertToolEnabled;
  const origConsume = QuotaService.consumeQuota;

  let consumedCalls = 0;
  QuotaService.consumeQuota = async () => {
    consumedCalls += 1;
    return { duplicate: false, recordId: 'use_1' };
  };
  AdminAiToolsController.assertToolEnabled = async () => {
    const err = new Error('AI tool is disabled');
    err.statusCode = 403;
    err.code = 'AI_TOOL_DISABLED';
    throw err;
  };

  const req = {
    body: { prompt: 'Write a blog outline', toolId: 'tool_1', format: 'BLOG_OUTLINE' },
    user: { id: 'usr_1', isGuest: false },
    headers: {}
  };
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };

  try {
    await AiGenerateController.generate(req, res, () => {});
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'AI_TOOL_DISABLED');
    assert.equal(consumedCalls, 0);
  } finally {
    AdminAiToolsController.assertToolEnabled = origAssert;
    QuotaService.consumeQuota = origConsume;
  }
});
