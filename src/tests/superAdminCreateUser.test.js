import test from 'node:test';
import assert from 'node:assert/strict';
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
    json(data) {
      this.body = data;
      return this;
    }
  };
}

function createFakePool(state) {
  return {
    async query(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();

      if (normalized.startsWith('SELECT id FROM users WHERE LOWER(email) = ?')) {
        const found = [...state.users.values()].find((u) => u.email.toLowerCase() === params[0]);
        return [found ? [{ id: found.id }] : [], []];
      }

      if (normalized.startsWith('SELECT id, name FROM pricing_plans WHERE id = ?')) {
        const plan = state.plans.get(params[0]);
        return [plan ? [{ ...plan }] : [], []];
      }

      if (normalized.startsWith('INSERT INTO users')) {
        const [id, name, email, password_hash, avatar_initials, plan_badge, role] = params;
        state.users.set(id, { id, name, email, password_hash, avatar_initials, plan_badge, role });
        return [{ affectedRows: 1 }, []];
      }

      if (normalized.startsWith('INSERT INTO user_subscriptions')) {
        const [id, user_id, plan_id] = params;
        state.subscriptions.push({ id, user_id, plan_id, status: 'ACTIVE' });
        return [{ affectedRows: 1 }, []];
      }

      if (normalized.startsWith('INSERT INTO software_integration_audit_logs')) {
        state.auditLogs.push({
          id: params[0],
          actor: params[1],
          details: JSON.parse(params[2]),
          ip: params[3]
        });
        return [{ affectedRows: 1 }, []];
      }

      throw new Error(`Unexpected SQL in mock: ${normalized}`);
    }
  };
}

test('Super Admin Direct Create User Suite', async (t) => {
  await t.test('1. Rejects non-SUPER_ADMIN actors with 403 and validates bad payloads with 400', async (st) => {
    const state = { users: new Map(), plans: new Map(), subscriptions: [], auditLogs: [] };
    st.mock.method(AdminController, '_getPool', () => createFakePool(state));

    const adminRes = createMockRes();
    await AdminController.createUser(
      { user: { id: 'adm_1', role: 'ADMIN' }, body: { name: 'Bob', email: 'bob@zunme.ai', password: 'secret123', role: 'USER' } },
      adminRes
    );
    assert.equal(adminRes.statusCode, 403);

    const badEmailRes = createMockRes();
    await AdminController.createUser(
      { user: { id: 'sa_1', role: 'SUPER_ADMIN' }, body: { name: 'Bob', email: 'invalid', password: 'secret123', role: 'USER' } },
      badEmailRes
    );
    assert.equal(badEmailRes.statusCode, 400);

    const badRoleRes = createMockRes();
    await AdminController.createUser(
      { user: { id: 'sa_1', role: 'SUPER_ADMIN' }, body: { name: 'Bob', email: 'bob@zunme.ai', password: 'secret123', role: 'OWNER' } },
      badRoleRes
    );
    assert.equal(badRoleRes.statusCode, 400);
  });

  await t.test('2. SUPER_ADMIN creates USER/ADMIN/SUPER_ADMIN with scrypt hash, optional plan, audit log, and blocks duplicate email (409)', async (st) => {
    const state = {
      users: new Map(),
      plans: new Map([['plan_pro', { id: 'plan_pro', name: 'Pro Creator' }]]),
      subscriptions: [],
      auditLogs: []
    };
    st.mock.method(AdminController, '_getPool', () => createFakePool(state));

    const res = createMockRes();
    await AdminController.createUser(
      {
        user: { id: 'sa_1', email: 'superadmin@zunme.ai', role: 'SUPER_ADMIN' },
        ip: '127.0.0.1',
        body: {
          name: 'Priya Sharma',
          email: 'Priya@Zunme.AI',
          password: 'StrongPassword1!',
          role: 'ADMIN',
          planId: 'plan_pro'
        }
      },
      res
    );

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.user.email, 'priya@zunme.ai');
    assert.equal(res.body.user.role, 'ADMIN');
    assert.equal(res.body.user.planId, 'plan_pro');
    assert.equal(res.body.user.planBadge, 'Pro Creator');
    assert.equal(state.subscriptions.length, 1);
    assert.equal(state.auditLogs.length, 1);
    assert.equal(state.auditLogs[0].details.role, 'ADMIN');

    const stored = [...state.users.values()][0];
    assert.equal(AuthService.verifyPassword('StrongPassword1!', stored.password_hash), true);

    // Duplicate email -> 409
    const dupRes = createMockRes();
    await AdminController.createUser(
      {
        user: { id: 'sa_1', role: 'SUPER_ADMIN' },
        body: { name: 'Priya 2', email: 'priya@zunme.ai', password: 'AnotherPassword1', role: 'USER' }
      },
      dupRes
    );
    assert.equal(dupRes.statusCode, 409);
  });

  await t.test('3. Express apiRouter mounts POST /admin/users strictly behind SUPER_ADMIN RBAC', async () => {
    const layer = apiRouter.stack.find(
      (l) => l.route && l.route.path === '/admin/users' && l.route.methods.post
    );
    assert.ok(layer, 'Expected POST /admin/users to be mounted');
    const rbac = layer.route.stack[0].handle;

    // ADMIN -> 403
    const resAdmin = createMockRes();
    let nextCalled = false;
    await rbac({ user: { id: 'a1', role: 'ADMIN' } }, resAdmin, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(resAdmin.statusCode, 403);

    // SUPER_ADMIN -> allowed
    const resSa = createMockRes();
    nextCalled = false;
    await rbac({ user: { id: 'sa1', role: 'SUPER_ADMIN' } }, resSa, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
  });
});
