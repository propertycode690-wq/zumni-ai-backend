import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { getPool } from '../db/pool.js';
import { SeoController } from '../controllers/seoController.js';
import { AuthService } from '../services/authService.js';
import { apiRouter } from '../routes/apiRouter.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

test('TASK-021: Platform-Wide Admin SEO Overview & Tenant Isolation Suite', async (t) => {
  const pool = getPool();
  const origQuery = pool.query;

  t.after(() => {
    pool.query = origQuery;
  });

  await t.test('1. adminOverview returns platform-wide totalProjects, totalKeywords, avgDifficulty, publishedKeywords', async () => {
    pool.query = async (sql) => {
      if (sql.includes('COUNT(*) AS totalProjects FROM seo_projects')) return [[{ totalProjects: 3 }]];
      if (sql.includes('COUNT(*) AS totalKeywords')) return [[{ totalKeywords: 4, avgDifficulty: 47.5, publishedKeywords: 1 }]];
      if (sql.includes('FROM seo_keywords') && sql.includes('ORDER BY created_at DESC')) {
        return [[{
          id: 'kw_1',
          keyword: 'ai workspace',
          search_volume: '12,000/mo',
          difficulty: 'Moderate',
          difficulty_score: 48,
          cpc: '$3.20',
          intent: 'Commercial',
          status: 'Published',
          project_id: 'seop_1',
          created_at: '2026-12-08T00:00:00Z'
        }]];
      }
      return [[]];
    };

    const res = createMockRes();
    await SeoController.adminOverview({}, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.deepEqual(res.body.metrics, {
      totalProjects: 3,
      totalKeywords: 4,
      avgDifficulty: 47.5,
      publishedKeywords: 1
    });
    assert.equal(res.body.keywords.length, 1);
    assert.equal(res.body.keywords[0].keyword, 'ai workspace');
  });

  await t.test('2. adminOverview handles empty database tables cleanly with zeros', async () => {
    pool.query = async (sql) => {
      if (sql.includes('totalProjects')) return [[{ totalProjects: 0 }]];
      if (sql.includes('totalKeywords')) return [[{ totalKeywords: 0, avgDifficulty: 0, publishedKeywords: 0 }]];
      return [[]];
    };

    const res = createMockRes();
    await SeoController.adminOverview({}, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.metrics, {
      totalProjects: 0,
      totalKeywords: 0,
      avgDifficulty: 0,
      publishedKeywords: 0
    });
    assert.deepEqual(res.body.keywords, []);
  });

  await t.test('3. Existing business-level listKeywords remains strictly user-scoped', async () => {
    let seenUserId = null;
    pool.query = async (sql, params) => {
      if (sql.includes('WHERE p.user_id = ?')) {
        seenUserId = params[0];
        return [[]];
      }
      return [[]];
    };

    const res = createMockRes();
    await SeoController.listKeywords({ user: { id: 'usr_tenant_a' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(seenUserId, 'usr_tenant_a');
  });

  await t.test('4. HTTP GET /api/admin/seo/overview enforces RBAC (401 unauth, 403 USER, 200 ADMIN/SUPER_ADMIN)', async () => {
    pool.query = async (sql, params = []) => {
      if (sql.includes('FROM users WHERE id = ?')) {
        if (params[0] === 'u_user') return [[{ id: 'u_user', email: 'u@zunme.ai', role: 'USER', plan_badge: 'Pro Member' }]];
        if (params[0] === 'u_admin') return [[{ id: 'u_admin', email: 'a@zunme.ai', role: 'ADMIN', plan_badge: 'Admin' }]];
        if (params[0] === 'u_sa') return [[{ id: 'u_sa', email: 'sa@zunme.ai', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }]];
      }
      if (sql.includes('totalProjects')) return [[{ totalProjects: 0 }]];
      if (sql.includes('totalKeywords')) return [[{ totalKeywords: 4, avgDifficulty: 50, publishedKeywords: 0 }]];
      return [[]];
    };

    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/api/admin/seo/overview`;

      const r401 = await fetch(url);
      assert.equal(r401.status, 401);

      const userToken = AuthService.generateToken({ id: 'u_user', email: 'u@zunme.ai', role: 'USER' });
      const r403 = await fetch(url, { headers: { Authorization: `Bearer ${userToken}` } });
      assert.equal(r403.status, 403);

      const adminToken = AuthService.generateToken({ id: 'u_admin', email: 'a@zunme.ai', role: 'ADMIN' });
      const rAdmin200 = await fetch(url, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.equal(rAdmin200.status, 200);

      const saToken = AuthService.generateToken({ id: 'u_sa', email: 'sa@zunme.ai', role: 'SUPER_ADMIN' });
      const rSa200 = await fetch(url, { headers: { Authorization: `Bearer ${saToken}` } });
      assert.equal(rSa200.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
