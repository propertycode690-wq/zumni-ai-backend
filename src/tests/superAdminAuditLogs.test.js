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

test('TASK-016: AdminController.getAuditLogs Pagination, Details JSON, Role & Status Mapping Suite', async (t) => {
  const pool = getPool();
  const origQuery = pool.query;

  t.after(() => {
    pool.query = origQuery;
  });

  await t.test('1. Default pagination (page=1, limit=50), combined total, global DESC sort, and details/role/status mapping', async () => {
    const capturedQueries = [];
    pool.query = async (sql, params = []) => {
      capturedQueries.push({ sql, params });
      if (sql.includes('SELECT COUNT(*) AS total')) {
        return [[{ total: 291 }]];
      }
      if (sql.includes('ORDER BY combined.created_at DESC')) {
        return [[
          {
            id: 'log_1',
            actor: 'sa@zunme.ai',
            db_role: 'SUPER_ADMIN',
            stored_role: null,
            action: 'USER_ROLE_CHANGE',
            resource: 'platform-admin',
            raw_details: JSON.stringify({ targetUserId: 'usr_1', newRole: 'ADMIN', status: 'warning' }),
            ip_address: '10.0.0.1',
            stored_status: null,
            created_at: '2026-12-08T10:00:00Z',
            source_table: 'software'
          },
          {
            id: 'audit_1',
            actor: 'SuperAdmin',
            db_role: null,
            stored_role: 'SUPER_ADMIN',
            action: 'PLAN_CREATE',
            resource: 'Created plan plan_1',
            raw_details: null,
            ip_address: '127.0.0.1',
            stored_status: 'SUCCESS',
            created_at: '2026-12-08T09:00:00Z',
            source_table: 'settings'
          }
        ]];
      }
      return [[]];
    };

    const res = createMockRes();
    await AdminController.getAuditLogs({ query: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.deepEqual(res.body.pagination, {
      page: 1,
      limit: 50,
      total: 291,
      totalPages: 6
    });
    assert.equal(res.body.auditLogs.length, 2);

    const first = res.body.auditLogs[0];
    assert.equal(first.role, 'SUPER_ADMIN');
    assert.equal(first.status, 'WARNING');
    assert.deepEqual(first.details, { targetUserId: 'usr_1', newRole: 'ADMIN', status: 'warning' });

    const second = res.body.auditLogs[1];
    assert.equal(second.role, 'SUPER_ADMIN');
    assert.equal(second.status, 'SUCCESS');
    assert.equal(second.details, null);

    const dataQuery = capturedQueries.find((q) => q.sql.includes('LIMIT ? OFFSET ?'));
    assert.ok(dataQuery);
    assert.deepEqual(dataQuery.params.slice(-2), [50, 0]);
  });

  await t.test('2. Custom page/limit, max limit 100 clamping, and invalid page/limit fallback', async () => {
    const offsets = [];
    pool.query = async (sql, params = []) => {
      if (sql.includes('SELECT COUNT(*) AS total')) return [[{ total: 250 }]];
      if (sql.includes('LIMIT ? OFFSET ?')) {
        offsets.push(params.slice(-2));
        return [[]];
      }
      return [[]];
    };

    const resCustom = createMockRes();
    await AdminController.getAuditLogs({ query: { page: '3', limit: '25' } }, resCustom);
    assert.deepEqual(resCustom.body.pagination, { page: 3, limit: 25, total: 250, totalPages: 10 });

    const resMax = createMockRes();
    await AdminController.getAuditLogs({ query: { page: '2', limit: '999' } }, resMax);
    assert.deepEqual(resMax.body.pagination, { page: 2, limit: 100, total: 250, totalPages: 3 });

    const resInvalid = createMockRes();
    await AdminController.getAuditLogs({ query: { page: '-4', limit: '0' } }, resInvalid);
    assert.deepEqual(resInvalid.body.pagination, { page: 1, limit: 50, total: 250, totalPages: 5 });

    assert.deepEqual(offsets, [
      [25, 50],
      [100, 100],
      [50, 0]
    ]);
  });

  await t.test('3. Handles malformed JSON details, unresolved role (null), and missing status (null) without fabricating', async () => {
    pool.query = async (sql) => {
      if (sql.includes('SELECT COUNT(*) AS total')) return [[{ total: 1 }]];
      if (sql.includes('LIMIT ? OFFSET ?')) {
        return [[{
          id: 'log_bad',
          actor: 'superadmin_fake_id',
          db_role: null,
          stored_role: null,
          action: 'RAW_EVENT',
          resource: 'api-gateway',
          raw_details: '{broken json...',
          ip_address: null,
          stored_status: null,
          created_at: '2026-12-08T08:00:00Z',
          source_table: 'software'
        }]];
      }
      return [[]];
    };

    const res = createMockRes();
    await AdminController.getAuditLogs({ query: {} }, res);
    assert.equal(res.statusCode, 200);
    const entry = res.body.auditLogs[0];
    assert.equal(entry.role, null, 'Must never infer SUPER_ADMIN from actor string');
    assert.equal(entry.status, null, 'Must never fabricate SUCCESS when no status exists');
    assert.equal(entry.details, '{broken json...');
  });

  await t.test('4. Empty result set returns total=0, totalPages=0, and auditLogs=[]', async () => {
    pool.query = async (sql) => {
      if (sql.includes('SELECT COUNT(*) AS total')) return [[{ total: 0 }]];
      return [[]];
    };

    const res = createMockRes();
    await AdminController.getAuditLogs({ query: { page: '1', limit: '50' } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, {
      success: true,
      auditLogs: [],
      pagination: { page: 1, limit: 50, total: 0, totalPages: 0 }
    });
  });

  await t.test('5. Server-side search and status filters parameterize WHERE clauses before pagination', async () => {
    let seenCountParams = null;
    let seenDataParams = null;
    pool.query = async (sql, params = []) => {
      if (sql.includes('SELECT COUNT(*) AS total')) {
        seenCountParams = params;
        return [[{ total: 2 }]];
      }
      if (sql.includes('LIMIT ? OFFSET ?')) {
        seenDataParams = params;
        return [[]];
      }
      return [[]];
    };

    const res = createMockRes();
    await AdminController.getAuditLogs({ query: { page: '1', limit: '25', search: 'PLAN_CREATE', status: 'FAILED' } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seenCountParams, [
      '%PLAN_CREATE%',
      '%PLAN_CREATE%',
      '%PLAN_CREATE%',
      '%PLAN_CREATE%',
      'FAILED',
      'FAILED'
    ]);
    assert.deepEqual(seenDataParams.slice(-2), [25, 0]);
  });

  await t.test('6. Database error returns HTTP 500 cleanly', async () => {
    pool.query = async () => {
      throw new Error('Simulated audit DB failure');
    };

    const res = createMockRes();
    await AdminController.getAuditLogs({ query: {} }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /Simulated audit DB failure/);
  });

  await t.test('7. HTTP route enforces RBAC (401 unauthenticated, 403 USER, 200 ADMIN/SUPER_ADMIN)', async () => {
    pool.query = async (sql, params = []) => {
      if (sql.includes('FROM users WHERE id = ?')) {
        if (params[0] === 'u_user') return [[{ id: 'u_user', email: 'u@zunme.ai', role: 'USER', plan_badge: 'Pro Member' }]];
        if (params[0] === 'u_admin') return [[{ id: 'u_admin', email: 'a@zunme.ai', role: 'ADMIN', plan_badge: 'Admin' }]];
      }
      if (sql.includes('SELECT COUNT(*) AS total')) return [[{ total: 0 }]];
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
      const url = `http://127.0.0.1:${port}/api/admin/audit-logs?page=1&limit=25`;

      const r401 = await fetch(url);
      assert.equal(r401.status, 401);

      const userToken = AuthService.generateToken({ id: 'u_user', email: 'u@zunme.ai', role: 'USER' });
      const r403 = await fetch(url, { headers: { Authorization: `Bearer ${userToken}` } });
      assert.equal(r403.status, 403);

      const adminToken = AuthService.generateToken({ id: 'u_admin', email: 'a@zunme.ai', role: 'ADMIN' });
      const r200 = await fetch(url, { headers: { Authorization: `Bearer ${adminToken}` } });
      assert.equal(r200.status, 200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
