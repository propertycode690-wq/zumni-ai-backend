import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getPool, closePool } from '../db/pool.js';
import { AuthService } from '../services/authService.js';
import { AuthController } from '../controllers/authController.js';
import { AdminController } from '../controllers/adminController.js';
import { PlanController } from '../controllers/planController.js';
import { authMiddleware, requireRole } from '../middleware/authMiddleware.js';
import { createApp } from '../app.js';

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(key, val) {
      this.headers[key.toLowerCase()] = val;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    }
  };
}

function makeUserRecord(overrides = {}) {
  return {
    id: 'usr_superadmin',
    name: 'Super Admin Governance',
    email: 'superadmin@zunme.ai',
    password_hash: AuthService.hashPassword('StrongPass!2026'),
    avatar_initials: 'SA',
    plan_badge: 'Super Admin',
    role: 'SUPER_ADMIN',
    created_at: new Date('2026-11-05T06:47:11Z'),
    ...overrides
  };
}

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Super Admin Recovery & Auth Security Suite', async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef';
  const pool = getPool();

  t.after(async () => {
    await closePool();
  });

  await t.test('1. Active Super Admin login succeeds and issues SUPER_ADMIN JWT', async (st) => {
    const activeSuperAdmin = makeUserRecord();
    st.mock.method(pool, 'query', async (sql) => {
      if (sql.includes('FROM users WHERE email = ? OR name = ?')) {
        return [[activeSuperAdmin], []];
      }
      return [[], []];
    });

    const req = { body: { email: 'superadmin@zunme.ai', password: 'StrongPass!2026' } };
    const res = createMockRes();
    await AuthController.login(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.user.role, 'SUPER_ADMIN');
    assert.equal(typeof res.body.token, 'string');
    const decoded = AuthService.verifyToken(res.body.token);
    assert.equal(decoded.id, 'usr_superadmin');
    assert.equal(decoded.role, 'SUPER_ADMIN');
  });

  await t.test('2. Suspended account login is rejected with 403 and no JWT is issued (case-insensitive)', async (st) => {
    for (const badge of ['Suspended', 'suspended', ' SUSPENDED ']) {
      const suspendedUser = makeUserRecord({ plan_badge: badge });
      st.mock.method(pool, 'query', async (sql) => {
        if (sql.includes('FROM users WHERE email = ? OR name = ?')) {
          return [[suspendedUser], []];
        }
        return [[], []];
      });

      const req = { body: { email: 'superadmin@zunme.ai', password: 'StrongPass!2026' } };
      const res = createMockRes();
      await AuthController.login(req, res);

      assert.equal(res.statusCode, 403);
      assert.equal(res.body.success, false);
      assert.equal(res.body.token, undefined);
      st.mock.restoreAll();
    }
  });

  await t.test('3. personaLogin rejects suspended users with 403 and issues no JWT', async (st) => {
    const prevEnv = process.env.NODE_ENV;
    const prevDemo = process.env.ENABLE_DEMO_PERSONA_LOGIN;
    process.env.NODE_ENV = 'development';
    process.env.ENABLE_DEMO_PERSONA_LOGIN = 'true';

    try {
      const suspendedSuperAdmin = makeUserRecord({ plan_badge: 'Suspended' });
      st.mock.method(pool, 'query', async () => [[suspendedSuperAdmin], []]);

      const req = { body: { persona: 'super_admin' } };
      const res = createMockRes();
      await AuthController.personaLogin(req, res);

      assert.equal(res.statusCode, 403);
      assert.equal(res.body.success, false);
      assert.equal(res.body.token, undefined);
    } finally {
      process.env.NODE_ENV = prevEnv;
      process.env.ENABLE_DEMO_PERSONA_LOGIN = prevDemo;
    }
  });

  await t.test('4. authMiddleware rejects suspended user token with 403', async (st) => {
    const token = AuthService.generateToken({
      id: 'usr_superadmin',
      name: 'Super Admin Governance',
      email: 'superadmin@zunme.ai',
      role: 'SUPER_ADMIN'
    });

    st.mock.method(pool, 'query', async () => [[{ id: 'usr_superadmin', role: 'SUPER_ADMIN', plan_badge: 'suspended' }], []]);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createMockRes();
    let nextCalled = false;
    await authMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
  });

  await t.test('5. authMiddleware rejects deleted user token with 401', async (st) => {
    const token = AuthService.generateToken({
      id: 'usr_deleted',
      name: 'Deleted User',
      email: 'deleted@zunme.ai',
      role: 'SUPER_ADMIN'
    });

    st.mock.method(pool, 'query', async () => [[], []]);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createMockRes();
    let nextCalled = false;
    await authMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.success, false);
  });

  await t.test('6. authMiddleware fails closed on DB error and never trusts stale JWT claims', async (st) => {
    const token = AuthService.generateToken({
      id: 'usr_superadmin',
      name: 'Super Admin Governance',
      email: 'superadmin@zunme.ai',
      role: 'SUPER_ADMIN'
    });

    st.mock.method(pool, 'query', async () => {
      throw new Error('DB connection lost');
    });

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createMockRes();
    let nextCalled = false;
    await authMiddleware(req, res, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
    assert.equal(req.user, undefined);
  });

  await t.test('7. authController.me rejects suspended DB state with 403 as defense-in-depth', async (st) => {
    st.mock.method(pool, 'query', async () => [[makeUserRecord({ plan_badge: 'Suspended' })], []]);

    const req = { user: { id: 'usr_superadmin', isGuest: false } };
    const res = createMockRes();
    await AuthController.me(req, res);

    assert.equal(res.statusCode, 403);
    assert.equal(res.body.authenticated, false);
  });

  await t.test('8. updateUserStatus prevents Super Admin self-suspension', async (st) => {
    st.mock.method(pool, 'query', async (sql) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        return [[{ id: 'usr_superadmin', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }], []];
      }
      throw new Error(`Unexpected query: ${sql}`);
    });

    const req = {
      params: { id: 'usr_superadmin' },
      body: { status: 'SUSPENDED' },
      user: { id: 'usr_superadmin', role: 'SUPER_ADMIN', email: 'superadmin@zunme.ai' }
    };
    const res = createMockRes();
    await AdminController.updateUserStatus(req, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.match(res.body.error, /own account/i);
  });

  await t.test('9. updateUserStatus prevents suspending or demoting the last active Super Admin', async (st) => {
    // 9a. Suspending another Super Admin when only 1 active Super Admin exists
    st.mock.method(pool, 'query', async (sql) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        return [[{ id: 'usr_superadmin', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }], []];
      }
      if (sql.includes('COUNT(*) AS activeSuperAdmins')) {
        return [[{ activeSuperAdmins: 1 }], []];
      }
      throw new Error(`Unexpected query: ${sql}`);
    });

    const suspendReq = {
      params: { id: 'usr_superadmin' },
      body: { status: 'SUSPENDED' },
      user: { id: 'usr_other_sa', role: 'SUPER_ADMIN', email: 'other@zunme.ai' }
    };
    const suspendRes = createMockRes();
    await AdminController.updateUserStatus(suspendReq, suspendRes);
    assert.equal(suspendRes.statusCode, 400);
    assert.match(suspendRes.body.error, /last active Super Admin/i);

    // 9b. Demoting the last active Super Admin to ADMIN
    const demoteReq = {
      params: { id: 'usr_superadmin' },
      body: { role: 'ADMIN' },
      user: { id: 'usr_superadmin', role: 'SUPER_ADMIN', email: 'superadmin@zunme.ai' }
    };
    const demoteRes = createMockRes();
    await AdminController.updateUserStatus(demoteReq, demoteRes);
    assert.equal(demoteRes.statusCode, 400);
    assert.match(demoteRes.body.error, /last active Super Admin/i);
  });

  await t.test('10. updateUserStatus preserves Super Admin / Admin badges during reactivation', async (st) => {
    const updates = [];
    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        const targetId = params[0];
        if (targetId === 'usr_superadmin') {
          return [[{ id: 'usr_superadmin', role: 'SUPER_ADMIN', plan_badge: 'Suspended' }], []];
        }
        return [[{ id: 'usr_admin', role: 'ADMIN', plan_badge: 'Suspended' }], []];
      }
      if (sql.startsWith('UPDATE users SET plan_badge = ?, role = ?')) {
        updates.push({ badge: params[0], role: params[1], id: params[2] });
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    });

    const saRes = createMockRes();
    await AdminController.updateUserStatus(
      {
        params: { id: 'usr_superadmin' },
        body: { status: 'ACTIVE' },
        user: { id: 'usr_recoverer', role: 'SUPER_ADMIN', email: 'recoverer@zunme.ai' }
      },
      saRes
    );
    assert.equal(saRes.statusCode, 200);

    const adminRes = createMockRes();
    await AdminController.updateUserStatus(
      {
        params: { id: 'usr_admin' },
        body: { status: 'ACTIVE' },
        user: { id: 'usr_recoverer', role: 'SUPER_ADMIN', email: 'recoverer@zunme.ai' }
      },
      adminRes
    );
    assert.equal(adminRes.statusCode, 200);

    assert.deepEqual(updates, [
      { badge: 'Super Admin', role: 'SUPER_ADMIN', id: 'usr_superadmin' },
      { badge: 'Admin', role: 'ADMIN', id: 'usr_admin' }
    ]);
  });

  await t.test('11. assignPlan blocks ADMIN from modifying SUPER_ADMIN and blocks Suspended badge', async (st) => {
    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        if (params[0] === 'usr_superadmin') {
          return [[{ id: 'usr_superadmin', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }], []];
        }
        return [[{ id: 'usr_regular', role: 'USER', plan_badge: 'Pro Member' }], []];
      }
      throw new Error(`Unexpected query: ${sql}`);
    });

    // ADMIN trying to assign plan to SUPER_ADMIN -> 403
    const adminOnSaRes = createMockRes();
    await PlanController.assignPlan(
      {
        params: { id: 'usr_superadmin' },
        body: { planId: 'plan_pro', planName: 'Pro Member' },
        user: { id: 'usr_admin', role: 'ADMIN' }
      },
      adminOnSaRes
    );
    assert.equal(adminOnSaRes.statusCode, 403);

    // SUPER_ADMIN trying to pass planName='Suspended' -> 400
    const suspendViaPlanRes = createMockRes();
    await PlanController.assignPlan(
      {
        params: { id: 'usr_superadmin' },
        body: { planId: 'plan_pro', planName: 'Suspended' },
        user: { id: 'usr_superadmin', role: 'SUPER_ADMIN' }
      },
      suspendViaPlanRes
    );
    assert.equal(suspendViaPlanRes.statusCode, 400);
  });

  await t.test('12. Recovered active Super Admin protected APIs return 200 (/auth/me, /auth/superadmin-check, /admin/metrics)', async (st) => {
    const recoveredUser = makeUserRecord({ plan_badge: 'Super Admin', role: 'SUPER_ADMIN' });
    st.mock.method(pool, 'query', async (sql) => {
      if (sql.includes('FROM users WHERE email = ? OR name = ?')) {
        return [[recoveredUser], []];
      }
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        return [[{ id: recoveredUser.id, role: recoveredUser.role, plan_badge: recoveredUser.plan_badge }], []];
      }
      if (sql.includes('FROM users WHERE id = ?')) {
        return [[recoveredUser], []];
      }
      if (sql.includes('as totalUsers')) {
        return [[{ totalUsers: 5, activeUsers: 5, suspendedUsers: 0, staffAdmins: 2 }], []];
      }
      if (sql.includes('as totalConversations')) return [[{ totalConversations: 10 }], []];
      if (sql.includes('as totalMessages')) return [[{ totalMessages: 40 }], []];
      if (sql.includes('as totalSearches')) return [[{ totalSearches: 3 }], []];
      if (sql.includes('as totalIntegrations')) return [[{ totalIntegrations: 2, activeIntegrations: 1 }], []];
      if (sql.includes('FROM software_integration_audit_logs')) return [[{ count: 1 }], []];
      if (sql.includes('AS mrr')) return [[{ mrr: 29 }], []];
      return [[], []];
    });

    const app = createApp();
    await withServer(app, async (baseUrl) => {
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'superadmin@zunme.ai', password: 'StrongPass!2026' })
      });
      assert.equal(loginRes.status, 200);
      const loginJson = await loginRes.json();
      assert.ok(loginJson.token);

      const authHeaders = { Authorization: `Bearer ${loginJson.token}` };

      const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: authHeaders });
      assert.equal(meRes.status, 200);
      const meJson = await meRes.json();
      assert.equal(meJson.authenticated, true);
      assert.equal(meJson.user.role, 'SUPER_ADMIN');

      const checkRes = await fetch(`${baseUrl}/api/auth/superadmin-check`, { headers: authHeaders });
      assert.equal(checkRes.status, 200);
      const checkJson = await checkRes.json();
      assert.equal(checkJson.authorized, true);

      const metricsRes = await fetch(`${baseUrl}/api/admin/metrics`, { headers: authHeaders });
      assert.equal(metricsRes.status, 200);
      const metricsJson = await metricsRes.json();
      assert.equal(metricsJson.success, true);
      assert.equal(metricsJson.metrics.totalUsers, 5);
    });
  });
});
