import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { getPool } from '../db/pool.js';
import { PlanController } from '../controllers/planController.js';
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

test('TASK-015: Super Admin Plans CRUD, USD Normalization, Subscription Protection & Audit Suite', async (t) => {
  const pool = getPool();
  const origQuery = pool.query;

  t.after(() => {
    pool.query = origQuery;
  });

  await t.test('1. createPlan normalizes $29, $29.99, $0 and records PLAN_CREATE audit log', async () => {
    const audits = [];
    const inserts = [];
    pool.query = async (sql, params) => {
      if (sql.includes('SELECT id FROM pricing_plans WHERE id = ?')) return [[]];
      if (sql.includes('INSERT INTO pricing_plans')) {
        inserts.push(params);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO settings_audit_logs')) {
        audits.push(params);
        return [{ affectedRows: 1 }];
      }
      return [[]];
    };

    for (const [rawPrice, expected] of [[29, '$29'], ['$29.99', '$29.99'], ['0', '$0']]) {
      const req = {
        body: {
          id: `plan_test_${expected.replace(/[^0-9]/g, '')}`,
          name: 'Test Tier',
          price: rawPrice,
          billingPeriod: 'per month',
          description: 'Test description',
          features: ['Feature A']
        },
        user: { email: 'sa@zunme.ai', role: 'SUPER_ADMIN' },
        ip: '127.0.0.1'
      };
      const res = createMockRes();
      await PlanController.createPlan(req, res);
      assert.equal(res.statusCode, 201);
      assert.equal(res.body.success, true);
      assert.equal(res.body.plan.price, expected);
    }

    assert.equal(inserts.length, 3);
    assert.equal(audits.length, 3);
    assert.equal(audits[0][3], 'PLAN_CREATE');
  });

  await t.test('2. createPlan rejects negative price, invalid price, missing name, invalid billingPeriod, and duplicate ID', async () => {
    pool.query = async (sql) => {
      if (sql.includes('SELECT id FROM pricing_plans WHERE id = ?')) return [[{ id: 'plan_dup' }]];
      return [[]];
    };

    const cases = [
      { body: { name: 'Bad Neg', price: -10 }, expectedStatus: 400 },
      { body: { name: 'Bad Str', price: 'abc' }, expectedStatus: 400 },
      { body: { name: '', price: '$10' }, expectedStatus: 400 },
      { body: { name: 'Bad Billing', price: '$10', billingPeriod: '' }, expectedStatus: 400 },
      { body: { id: 'plan_dup', name: 'Dup Plan', price: '$10' }, expectedStatus: 409 }
    ];

    for (const c of cases) {
      const res = createMockRes();
      await PlanController.createPlan({ body: c.body, user: { role: 'SUPER_ADMIN' } }, res);
      assert.equal(res.statusCode, c.expectedStatus);
      assert.equal(res.body.success, false);
    }
  });

  await t.test('3. updatePlan supports partial updates without undefined binds, clears badge with null, and logs PLAN_UPDATE', async () => {
    const audits = [];
    let updatedParams = null;
    pool.query = async (sql, params) => {
      if (sql.includes('SELECT * FROM pricing_plans WHERE id = ?')) {
        return [[{
          id: 'plan_edit',
          name: 'Original Name',
          price: '$19',
          billing_period: 'per month',
          description: 'Original desc',
          features: JSON.stringify(['F1']),
          badge: 'Popular',
          is_current: 0,
          active_subscribers: 0
        }]];
      }
      if (sql.includes('UPDATE pricing_plans')) {
        updatedParams = params;
        for (const p of params) {
          assert.notEqual(p, undefined, 'SQL bind parameter must never be undefined');
        }
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO settings_audit_logs')) {
        audits.push(params);
        return [{ affectedRows: 1 }];
      }
      return [[]];
    };

    const res = createMockRes();
    await PlanController.updatePlan(
      {
        params: { id: 'plan_edit' },
        body: { price: 49.5, badge: null },
        user: { email: 'sa@zunme.ai', role: 'SUPER_ADMIN' },
        ip: '127.0.0.1'
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.plan.name, 'Original Name');
    assert.equal(res.body.plan.price, '$49.50');
    assert.equal(res.body.plan.billingPeriod, 'per month');
    assert.equal(res.body.plan.badge, null);
    assert.equal(updatedParams[5], null);
    assert.equal(audits.length, 1);
    assert.equal(audits[0][3], 'PLAN_UPDATE');
  });

  await t.test('4. updatePlan rejects invalid price (400) and unknown plan ID (404)', async () => {
    pool.query = async (sql, params) => {
      if (sql.includes('SELECT * FROM pricing_plans WHERE id = ?')) {
        if (params[0] === 'plan_missing') return [[]];
        return [[{ id: 'plan_ok', name: 'Ok', price: '$10', billing_period: 'per month', description: '', features: '[]' }]];
      }
      return [[]];
    };

    const res404 = createMockRes();
    await PlanController.updatePlan({ params: { id: 'plan_missing' }, body: { name: 'X' } }, res404);
    assert.equal(res404.statusCode, 404);

    const res400 = createMockRes();
    await PlanController.updatePlan({ params: { id: 'plan_ok' }, body: { price: -5 } }, res400);
    assert.equal(res400.statusCode, 400);
  });

  await t.test('5. deletePlan returns 404 for unknown, blocks ACTIVE/REPLACED subscriptions with 409, and deletes unused plans with PLAN_DELETE audit', async () => {
    const audits = [];
    let deletedCalled = false;

    pool.query = async (sql, params) => {
      if (sql.includes('SELECT id, name FROM pricing_plans WHERE id = ?')) {
        if (params[0] === 'plan_missing') return [[]];
        return [[{ id: params[0], name: 'Test Plan' }]];
      }
      if (sql.includes('SELECT COUNT(*) AS refCount FROM user_subscriptions')) {
        if (params[0] === 'plan_active_sub' || params[0] === 'plan_replaced_sub') {
          return [[{ refCount: 1 }]];
        }
        return [[{ refCount: 0 }]];
      }
      if (sql.includes('DELETE FROM pricing_plans WHERE id = ?')) {
        deletedCalled = true;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('INSERT INTO settings_audit_logs')) {
        audits.push(params);
        return [{ affectedRows: 1 }];
      }
      return [[]];
    };

    const res404 = createMockRes();
    await PlanController.deletePlan({ params: { id: 'plan_missing' }, user: { role: 'SUPER_ADMIN' } }, res404);
    assert.equal(res404.statusCode, 404);

    const resActive409 = createMockRes();
    await PlanController.deletePlan({ params: { id: 'plan_active_sub' }, user: { role: 'SUPER_ADMIN' } }, resActive409);
    assert.equal(resActive409.statusCode, 409);
    assert.match(resActive409.body.error, /active or historical subscriptions/i);

    const resReplaced409 = createMockRes();
    await PlanController.deletePlan({ params: { id: 'plan_replaced_sub' }, user: { role: 'SUPER_ADMIN' } }, resReplaced409);
    assert.equal(resReplaced409.statusCode, 409);
    assert.equal(deletedCalled, false);

    const resOk = createMockRes();
    await PlanController.deletePlan(
      { params: { id: 'plan_unused' }, user: { email: 'sa@zunme.ai', role: 'SUPER_ADMIN' }, ip: '127.0.0.1' },
      resOk
    );
    assert.equal(resOk.statusCode, 200);
    assert.equal(deletedCalled, true);
    assert.equal(audits.length, 1);
    assert.equal(audits[0][3], 'PLAN_DELETE');
  });

  await t.test('6. HTTP routes enforce RBAC: 401 unauthenticated, 403 for USER and ADMIN, 201 for SUPER_ADMIN', async () => {
    pool.query = async (sql, params) => {
      if (sql.includes('FROM users WHERE id = ?')) {
        if (params[0] === 'u_user') return [[{ id: 'u_user', email: 'u@zunme.ai', role: 'USER', plan_badge: 'Pro Member' }]];
        if (params[0] === 'u_admin') return [[{ id: 'u_admin', email: 'a@zunme.ai', role: 'ADMIN', plan_badge: 'Admin' }]];
        if (params[0] === 'u_sa') return [[{ id: 'u_sa', email: 'sa@zunme.ai', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }]];
      }
      if (sql.includes('SELECT id FROM pricing_plans WHERE id = ?')) return [[]];
      if (sql.includes('INSERT INTO pricing_plans')) return [{ affectedRows: 1 }];
      if (sql.includes('INSERT INTO settings_audit_logs')) return [{ affectedRows: 1 }];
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
      const base = `http://127.0.0.1:${port}/api/admin/plans`;
      const payload = JSON.stringify({ name: 'RBAC Plan', price: '$15' });

      const r401 = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload });
      assert.equal(r401.status, 401);

      const userToken = AuthService.generateToken({ id: 'u_user', email: 'u@zunme.ai', role: 'USER' });
      const rUser403 = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
        body: payload
      });
      assert.equal(rUser403.status, 403);

      const adminToken = AuthService.generateToken({ id: 'u_admin', email: 'a@zunme.ai', role: 'ADMIN' });
      const rAdmin403 = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: payload
      });
      assert.equal(rAdmin403.status, 403);

      const saToken = AuthService.generateToken({ id: 'u_sa', email: 'sa@zunme.ai', role: 'SUPER_ADMIN' });
      const rSa201 = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${saToken}` },
        body: payload
      });
      assert.equal(rSa201.status, 201);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
