import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getPool, closePool } from '../db/pool.js';
import { MerchantController } from '../controllers/merchantController.js';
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

test('Merchant Zone Balance & Gross Revenue Suite', async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef';
  const pool = getPool();

  t.after(async () => {
    await closePool();
  });

  await t.test('1. Calculates balance from net_payout and grossRevenue from amount (never net_amount)', async (st) => {
    const capturedQueries = [];
    st.mock.method(pool, 'query', async (sql, params) => {
      capturedQueries.push({ sql, params });
      if (sql.includes('FROM merchant_profiles WHERE user_id = ?')) {
        return [[{
          id: 'mer_test_1',
          user_id: 'usr_m1',
          store_name: 'Alpha Store',
          payout_account: 'ACH-001',
          status: 'ACTIVE',
          created_at: new Date('2026-12-01T00:00:00Z')
        }], []];
      }
      if (sql.includes('FROM merchant_transactions')) {
        assert.ok(sql.includes('net_payout'), 'SQL must query net_payout column');
        assert.ok(!sql.includes('net_amount'), 'SQL must not query nonexistent net_amount column');
        assert.ok(sql.includes('COALESCE(SUM(net_payout), 0)'), 'SQL must wrap SUM(net_payout) in COALESCE');
        assert.ok(sql.includes('COALESCE(SUM(amount), 0)'), 'SQL must wrap SUM(amount) in COALESCE');
        assert.deepEqual(params, ['mer_test_1']);
        return [[{ gross: '1250.00', bal: '1062.50' }], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const req = { user: { id: 'usr_m1' } };
    const res = createMockRes();
    await MerchantController.getProfile(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.profile.grossRevenue, 1250);
    assert.equal(res.body.profile.balance, 1062.5);
    assert.equal(capturedQueries.length, 2);
  });

  await t.test('2. Returns legitimate zero balance and zero grossRevenue when merchant has no transactions', async (st) => {
    st.mock.method(pool, 'query', async (sql) => {
      if (sql.includes('FROM merchant_profiles WHERE user_id = ?')) {
        return [[{
          id: 'mer_empty',
          user_id: 'usr_empty',
          store_name: 'Empty Store',
          payout_account: 'ACH-002',
          status: 'ACTIVE',
          created_at: new Date('2026-12-01T00:00:00Z')
        }], []];
      }
      if (sql.includes('FROM merchant_transactions')) {
        return [[{ gross: 0, bal: 0 }], []];
      }
      return [[], []];
    });

    const res = createMockRes();
    await MerchantController.getProfile({ user: { id: 'usr_empty' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.profile.grossRevenue, 0);
    assert.equal(res.body.profile.balance, 0);
  });

  await t.test('3. Enforces merchant isolation and rejects unauthenticated direct calls with 401', async (st) => {
    const unauthRes = createMockRes();
    await MerchantController.getProfile({}, unauthRes);
    assert.equal(unauthRes.statusCode, 401);
    assert.equal(unauthRes.body.success, false);

    const txByMerchant = {
      mer_a: [{ amount: 500, fee: 50, net_payout: 450 }, { amount: 300, fee: 30, net_payout: 270 }],
      mer_b: [{ amount: 120, fee: 12, net_payout: 108 }]
    };

    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT id, role, plan_badge FROM users WHERE id = ?')) {
        const id = params[0];
        return [[{ id, role: 'USER', plan_badge: 'Pro Member' }], []];
      }
      if (sql.includes('FROM merchant_profiles WHERE user_id = ?')) {
        const uid = params[0];
        const merId = uid === 'usr_a' ? 'mer_a' : 'mer_b';
        return [[{
          id: merId,
          user_id: uid,
          store_name: uid === 'usr_a' ? 'Store A' : 'Store B',
          payout_account: 'ACH',
          status: 'ACTIVE',
          created_at: new Date('2026-12-01T00:00:00Z')
        }], []];
      }
      if (sql.includes('FROM merchant_transactions')) {
        const merId = params[0];
        const rows = txByMerchant[merId] || [];
        const gross = rows.reduce((s, r) => s + r.amount, 0);
        const bal = rows.reduce((s, r) => s + r.net_payout, 0);
        return [[{ gross, bal }], []];
      }
      return [[], []];
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const tokenA = AuthService.generateToken({ id: 'usr_a', name: 'A', email: 'a@zunme.ai', role: 'USER' });
      const tokenB = AuthService.generateToken({ id: 'usr_b', name: 'B', email: 'b@zunme.ai', role: 'USER' });

      const resA = await fetch(`${baseUrl}/api/merchant/profile`, {
        headers: { Authorization: `Bearer ${tokenA}` }
      });
      const jsonA = await resA.json();
      assert.equal(resA.status, 200);
      assert.equal(jsonA.profile.id, 'mer_a');
      assert.equal(jsonA.profile.grossRevenue, 800);
      assert.equal(jsonA.profile.balance, 720);

      const resB = await fetch(`${baseUrl}/api/merchant/profile`, {
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      const jsonB = await resB.json();
      assert.equal(resB.status, 200);
      assert.equal(jsonB.profile.id, 'mer_b');
      assert.equal(jsonB.profile.grossRevenue, 120);
      assert.equal(jsonB.profile.balance, 108);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await t.test('4. Does not swallow SQL errors into zero balances and does not expose SQL internals', async (st) => {
    const loggedErrors = [];
    st.mock.method(console, 'error', (...args) => loggedErrors.push(args.join(' ')));

    st.mock.method(pool, 'query', async (sql) => {
      if (sql.includes('FROM merchant_profiles WHERE user_id = ?')) {
        return [[{
          id: 'mer_err',
          user_id: 'usr_err',
          store_name: 'Err Store',
          payout_account: 'ACH',
          status: 'ACTIVE',
          created_at: new Date()
        }], []];
      }
      if (sql.includes('FROM merchant_transactions')) {
        const dbErr = new Error("Unknown column 'net_amount' in 'field list'");
        dbErr.code = 'ER_BAD_FIELD_ERROR';
        throw dbErr;
      }
      return [[], []];
    });

    const res = createMockRes();
    await MerchantController.getProfile({ user: { id: 'usr_err' } }, res);

    assert.equal(res.statusCode, 500);
    assert.equal(res.body.success, false);
    assert.equal(res.body.profile, undefined);
    assert.ok(!String(res.body.error).includes('net_amount'), 'Internal SQL error must not leak to client');
    assert.ok(!String(res.body.error).includes('SELECT'), 'SQL query must not leak to client');
    assert.ok(loggedErrors.some((m) => m.includes('ER_BAD_FIELD_ERROR')), 'SQL error must be logged on backend');
  });
});
