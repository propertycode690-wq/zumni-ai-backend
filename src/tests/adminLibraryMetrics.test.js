import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { getPool } from '../db/pool.js';
import { AdminController } from '../controllers/adminController.js';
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

function buildMetricsQueryMock({ libraryCount = 11, failLibrary = false } = {}) {
  return async (sql) => {
    if (sql.includes('COUNT(*) AS cnt FROM library_items')) {
      if (failLibrary) throw new Error('Simulated library_items DB failure');
      return [[{ cnt: libraryCount }]];
    }
    if (sql.includes('FROM users') && sql.includes('SUM(CASE')) {
      return [[{
        totalUsers: 5,
        activeUsers: 4,
        suspendedUsers: 1,
        staffAdmins: 2,
        usersLast30Days: 3,
        usersPrev30Days: 2
      }]];
    }
    if (sql.includes('AS guestSessions')) return [[{ guestSessions: 0 }]];
    if (sql.includes('DATE_FORMAT(created_at')) return [[]];
    if (sql.includes('FROM conversations')) return [[{ totalConversations: 10 }]];
    if (sql.includes('FROM messages')) return [[{ totalMessages: 40 }]];
    if (sql.includes('FROM search_history')) return [[{ totalSearches: 8 }]];
    if (sql.includes('AS totalIntegrations')) return [[{ totalIntegrations: 1, activeIntegrations: 1 }]];
    if (sql.includes('AS auditLogCount')) return [[{ auditLogCount: 20, auditLogsLast24h: 2 }]];
    if (sql.includes('AS failedCount')) return [[{ failedCount: 0 }]];
    if (sql.includes('FROM user_subscriptions us')) {
      return [[{ totalActiveSubscriptions: 2, activePaidSubscriptions: 1, activePaidUsers: 1, mrr: 99 }]];
    }
    if (sql.trim() === 'SELECT 1') return [[{ 1: 1 }]];
    return [[]];
  };
}

test('TASK-018: AdminController.getMetrics Platform-Wide Library Asset Count Suite', async (t) => {
  const pool = getPool();
  const origQuery = pool.query;

  t.after(() => {
    pool.query = origQuery;
  });

  await t.test('1. Returns numeric totalLibraryItems from DB COUNT(*) while preserving existing metrics fields', async () => {
    pool.query = buildMetricsQueryMock({ libraryCount: '42' });

    const res = createMockRes();
    await AdminController.getMetrics({}, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.strictEqual(typeof res.body.metrics.totalLibraryItems, 'number');
    assert.equal(res.body.metrics.totalLibraryItems, 42);
    assert.equal(res.body.metrics.totalUsers, 5);
    assert.equal(res.body.metrics.totalConversations, 10);
    assert.equal(res.body.metrics.estimatedMRR, 99);
  });

  await t.test('2. Returns 0 when library_items table is empty', async () => {
    pool.query = buildMetricsQueryMock({ libraryCount: 0 });

    const res = createMockRes();
    await AdminController.getMetrics({}, res);

    assert.equal(res.statusCode, 200);
    assert.strictEqual(res.body.metrics.totalLibraryItems, 0);
  });

  await t.test('3. Database query failure returns HTTP 500 without fabricating count', async () => {
    pool.query = buildMetricsQueryMock({ failLibrary: true });

    const res = createMockRes();
    await AdminController.getMetrics({}, res);

    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /Simulated library_items DB failure/);
  });

  await t.test('4. HTTP GET /api/admin/metrics enforces RBAC (401 unauth, 403 USER, 200 ADMIN/SUPER_ADMIN)', async () => {
    const metricsMock = buildMetricsQueryMock({ libraryCount: 15 });
    pool.query = async (sql, params = []) => {
      if (sql.includes('FROM users WHERE id = ?')) {
        if (params[0] === 'u_user') return [[{ id: 'u_user', email: 'u@zunme.ai', role: 'USER', plan_badge: 'Pro Member' }]];
        if (params[0] === 'u_admin') return [[{ id: 'u_admin', email: 'a@zunme.ai', role: 'ADMIN', plan_badge: 'Admin' }]];
        if (params[0] === 'u_sa') return [[{ id: 'u_sa', email: 'sa@zunme.ai', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }]];
      }
      return metricsMock(sql, params);
    };

    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter);

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/api/admin/metrics`;

      const r401 = await fetch(url);
      assert.equal(r401.status, 401);

      const userToken = AuthService.generateToken({ id: 'u_user', email: 'u@zunme.ai', role: 'USER' });
      const r403 = await fetch(url, { headers: { Authorization: `Bearer ${userToken}` } });
      assert.equal(r403.status, 403);

      const adminToken = AuthService.generateToken({ id: 'u_admin', email: 'a@zunme.ai', role: 'ADMIN' });
      const rAdmin200 = await fetch(url, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.equal(rAdmin200.status, 200);
      const adminBody = await rAdmin200.json();
      assert.equal(adminBody.metrics.totalLibraryItems, 15);

      const saToken = AuthService.generateToken({ id: 'u_sa', email: 'sa@zunme.ai', role: 'SUPER_ADMIN' });
      const rSa200 = await fetch(url, { headers: { Authorization: `Bearer ${saToken}` } });
      assert.equal(rSa200.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
