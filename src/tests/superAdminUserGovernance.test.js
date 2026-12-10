import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getPool, closePool } from '../db/pool.js';
import { AdminController } from '../controllers/adminController.js';
import { PlanController } from '../controllers/planController.js';
import { AuthService } from '../services/authService.js';
import { createApp } from '../app.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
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

test('TASK-014: Super Admin Role-Change & Plan-Assignment Suite', async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef';
  const pool = getPool();

  t.after(async () => {
    await closePool();
  });

  await t.test('1. Valid role change logs USER_ROLE_CHANGE with previousRole/newRole and no undefined newStatus', async (st) => {
    let updatedUser = null;
    let auditInsert = null;

    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        return [[{ id: 'usr_target', role: 'USER', plan_badge: 'Pro Member' }], []];
      }
      if (sql.startsWith('UPDATE users SET plan_badge = ?, role = ?')) {
        updatedUser = { badge: params[0], role: params[1], id: params[2] };
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('INSERT INTO software_integration_audit_logs')) {
        auditInsert = {
          actor: params[1],
          eventType: params[2],
          details: JSON.parse(params[3]),
          ip: params[4]
        };
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const req = {
      params: { id: 'usr_target' },
      body: { role: 'ADMIN' },
      user: { id: 'usr_superadmin', role: 'SUPER_ADMIN', email: 'superadmin@zunme.ai' },
      ip: '127.0.0.1'
    };
    const res = createMockRes();
    await AdminController.updateUserStatus(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.role, 'ADMIN');
    assert.match(res.body.message, /role successfully updated from USER to ADMIN/i);
    assert.deepEqual(updatedUser, { badge: 'Pro Member', role: 'ADMIN', id: 'usr_target' });
    assert.equal(auditInsert.eventType, 'USER_ROLE_CHANGE');
    assert.equal(auditInsert.details.previousRole, 'USER');
    assert.equal(auditInsert.details.newRole, 'ADMIN');
    assert.equal('newStatus' in auditInsert.details, false);
  });

  await t.test('2. Rejects invalid role, non-SUPER_ADMIN caller, and unsafe self-demotion', async (st) => {
    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        const uid = params[0];
        if (uid === 'usr_sa_self') {
          return [[{ id: 'usr_sa_self', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }], []];
        }
        return [[{ id: uid, role: 'USER', plan_badge: 'Pro Member' }], []];
      }
      if (sql.includes('COUNT(*) AS activeSuperAdmins')) {
        return [[{ activeSuperAdmins: 2 }], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    // Non-Super Admin caller -> 403
    const nonSaRes = createMockRes();
    await AdminController.updateUserStatus(
      { params: { id: 'usr_target' }, body: { role: 'ADMIN' }, user: { id: 'usr_admin', role: 'ADMIN' } },
      nonSaRes
    );
    assert.equal(nonSaRes.statusCode, 403);

    // Invalid role -> 400
    const badRoleRes = createMockRes();
    await AdminController.updateUserStatus(
      { params: { id: 'usr_target' }, body: { role: 'OWNER' }, user: { id: 'usr_sa', role: 'SUPER_ADMIN' } },
      badRoleRes
    );
    assert.equal(badRoleRes.statusCode, 400);
    assert.match(badRoleRes.body.error, /Invalid role/i);

    // Self-demotion even when 2 Super Admins exist -> 400
    const selfDemoteRes = createMockRes();
    await AdminController.updateUserStatus(
      { params: { id: 'usr_sa_self' }, body: { role: 'ADMIN' }, user: { id: 'usr_sa_self', role: 'SUPER_ADMIN' } },
      selfDemoteRes
    );
    assert.equal(selfDemoteRes.statusCode, 400);
    assert.match(selfDemoteRes.body.error, /own role/i);
  });

  await t.test('3. getUsers returns planBadge, planId, and planName cleanly without duplicate users', async (st) => {
    st.mock.method(pool, 'query', async (sql) => {
      if (sql.includes('FROM users u')) {
        return [[
          {
            id: 'usr_1',
            name: 'Alice',
            email: 'alice@zunme.ai',
            plan_badge: 'Business & Agency Suite',
            role: 'USER',
            created_at: new Date('2026-12-01T00:00:00Z'),
            conversationsCount: 3
          }
        ], []];
      }
      if (sql.includes('FROM library_items')) {
        return [[{ user_id: 'usr_1', cnt: 2 }], []];
      }
      if (sql.includes('FROM user_subscriptions us')) {
        return [[
          { user_id: 'usr_1', plan_id: 'plan_enterprise', plan_name: 'Business & Agency Suite' },
          { user_id: 'usr_1', plan_id: 'plan_pro', plan_name: 'Pro Creator & Marketer' }
        ], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const res = createMockRes();
    await AdminController.getUsers({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.users.length, 1);
    assert.equal(res.body.users[0].planBadge, 'Business & Agency Suite');
    assert.equal(res.body.users[0].planId, 'plan_enterprise');
    assert.equal(res.body.users[0].planName, 'Business & Agency Suite');
  });

  await t.test('4. assignPlan validates planId against DB, replaces prior ACTIVE subscriptions transactionally, and logs audit', async (st) => {
    const connLog = [];
    let released = false;
    let committed = false;

    const mockConn = {
      async beginTransaction() {
        connLog.push('BEGIN');
      },
      async query(sql, params) {
        connLog.push({ sql, params });
        if (sql.includes('SELECT id FROM users WHERE id = ? FOR UPDATE')) {
          return [[{ id: params[0] }], []];
        }
        return [{ affectedRows: 1 }, []];
      },
      async commit() {
        committed = true;
        connLog.push('COMMIT');
      },
      async rollback() {
        connLog.push('ROLLBACK');
      },
      release() {
        released = true;
      }
    };

    st.mock.method(pool, 'getConnection', async () => mockConn);
    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        return [[{ id: 'usr_1', role: 'USER', plan_badge: 'Starter Workspace' }], []];
      }
      if (sql.includes('SELECT id, name FROM pricing_plans WHERE id = ?')) {
        if (params[0] === 'plan_pro') {
          return [[{ id: 'plan_pro', name: 'Pro Creator & Marketer' }], []];
        }
        return [[], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const res = createMockRes();
    await PlanController.assignPlan(
      {
        params: { id: 'usr_1' },
        body: { planId: 'plan_pro', planName: 'Spoofed Client Name' },
        user: { id: 'usr_superadmin', role: 'SUPER_ADMIN', email: 'superadmin@zunme.ai' },
        ip: '127.0.0.1'
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.planId, 'plan_pro');
    assert.equal(res.body.planName, 'Pro Creator & Marketer');
    assert.equal(res.body.planBadge, 'Pro Creator & Marketer');
    assert.equal(committed, true);
    assert.equal(released, true);

    const replaceStep = connLog.find((c) => typeof c === 'object' && c.sql.includes("SET status = 'REPLACED'"));
    const insertSub = connLog.find((c) => typeof c === 'object' && c.sql.includes('INSERT INTO user_subscriptions'));
    const auditStep = connLog.find((c) => typeof c === 'object' && c.sql.includes('INSERT INTO software_integration_audit_logs'));
    assert.ok(replaceStep, 'Prior ACTIVE subscriptions must be replaced');
    assert.ok(insertSub, 'New ACTIVE subscription must be inserted');
    assert.ok(auditStep.sql.includes("'USER_PLAN_ASSIGNED'"), 'Audit event_type must be USER_PLAN_ASSIGNED');
    const parsedAuditDetails = JSON.parse(auditStep.params[2]);
    assert.equal(parsedAuditDetails.planId, 'plan_pro');
    assert.equal(parsedAuditDetails.planName, 'Pro Creator & Marketer');
  });

  await t.test('5. assignPlan rejects invalid planId, suspended target, and rolls back DB transaction on failure', async (st) => {
    let rolledBack = false;
    let released = false;

    const mockConn = {
      async beginTransaction() {},
      async query(sql) {
        if (sql.includes('INSERT INTO user_subscriptions')) {
          throw new Error('Simulated DB insert failure');
        }
        return [[{ id: 'usr_1' }], []];
      },
      async commit() {
        throw new Error('Should not commit on error');
      },
      async rollback() {
        rolledBack = true;
      },
      release() {
        released = true;
      }
    };

    st.mock.method(pool, 'getConnection', async () => mockConn);
    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        if (params[0] === 'usr_suspended') {
          return [[{ id: 'usr_suspended', role: 'USER', plan_badge: 'Suspended' }], []];
        }
        return [[{ id: 'usr_1', role: 'USER', plan_badge: 'Pro Member' }], []];
      }
      if (sql.includes('SELECT id, name FROM pricing_plans WHERE id = ?')) {
        return params[0] === 'plan_pro' ? [[{ id: 'plan_pro', name: 'Pro Creator & Marketer' }], []] : [[], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    // Suspended user -> 400
    const suspRes = createMockRes();
    await PlanController.assignPlan(
      { params: { id: 'usr_suspended' }, body: { planId: 'plan_pro' }, user: { id: 'usr_sa', role: 'SUPER_ADMIN' } },
      suspRes
    );
    assert.equal(suspRes.statusCode, 400);
    assert.match(suspRes.body.error, /suspended/i);

    // Invalid planId -> 400
    const badPlanRes = createMockRes();
    await PlanController.assignPlan(
      { params: { id: 'usr_1' }, body: { planId: 'plan_nonexistent' }, user: { id: 'usr_sa', role: 'SUPER_ADMIN' } },
      badPlanRes
    );
    assert.equal(badPlanRes.statusCode, 400);
    assert.match(badPlanRes.body.error, /does not exist/i);

    // Rollback on failure -> 500 + rolledBack + released
    const errRes = createMockRes();
    await PlanController.assignPlan(
      { params: { id: 'usr_1' }, body: { planId: 'plan_pro' }, user: { id: 'usr_sa', role: 'SUPER_ADMIN' } },
      errRes
    );
    assert.equal(errRes.statusCode, 500);
    assert.equal(rolledBack, true);
    assert.equal(released, true);
  });

  await t.test('6. HTTP route enforces RBAC (blocks regular USER with 403 and unauthenticated with 401)', async (st) => {
    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        return [[{ id: params[0], role: params[0] === 'usr_user' ? 'USER' : 'SUPER_ADMIN', plan_badge: 'Pro Member' }], []];
      }
      return [[], []];
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const unauth = await fetch(`${baseUrl}/api/admin/users/usr_1/assign-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: 'plan_pro' })
      });
      assert.equal(unauth.status, 401);

      const userToken = AuthService.generateToken({ id: 'usr_user', name: 'Regular', email: 'u@zunme.ai', role: 'USER' });
      const userOnAssign = await fetch(`${baseUrl}/api/admin/users/usr_1/assign-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ planId: 'plan_pro' })
      });
      assert.equal(userOnAssign.status, 403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
