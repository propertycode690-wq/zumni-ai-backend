import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getPool, closePool } from '../db/pool.js';
import { CreatorController } from '../controllers/creatorController.js';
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

test('Creator Management & Zero-Default Earnings Suite', async (t) => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || '0123456789abcdef0123456789abcdef0123456789abcdef';
  const pool = getPool();

  t.after(async () => {
    await closePool();
  });

  await t.test('1. New creator auto-provisioning initializes all financial values to $0.00 and zero followers', async (st) => {
    const profiles = new Map();
    let insertedSql = '';

    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT * FROM creator_profiles WHERE user_id = ?')) {
        const prof = profiles.get(params[0]);
        return [prof ? [prof] : [], []];
      }
      if (sql.includes('INSERT INTO creator_profiles')) {
        insertedSql = sql;
        const [id, userId, displayName] = params;
        profiles.set(userId, {
          id,
          user_id: userId,
          display_name: displayName,
          bio: '',
          tier_level: 'Tier 1',
          is_verified: 0,
          total_earnings: '0.00',
          pending_balance: '0.00',
          followers_count: 0
        });
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('SELECT total_earnings, pending_balance FROM creator_profiles WHERE user_id = ?')) {
        const prof = profiles.get(params[0]);
        return [prof ? [prof] : [], []];
      }
      if (sql.includes('FROM creator_payouts')) {
        return [[{ totalTransactions: 0, paidEarnings: '0.00', pendingPayouts: '0.00' }], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const req = { user: { id: 'usr_new_creator', name: 'New Creator' } };
    const profileRes = createMockRes();
    await CreatorController.getProfile(req, profileRes);

    assert.equal(profileRes.statusCode, 200);
    assert.equal(profileRes.body.success, true);
    assert.ok(!insertedSql.includes('4260'), 'Auto-provision INSERT must never hardcode 4260');
    assert.ok(!insertedSql.includes('850'), 'Auto-provision INSERT must never hardcode 850');
    assert.equal(Number(profileRes.body.profile.total_earnings), 0);
    assert.equal(Number(profileRes.body.profile.pending_balance), 0);
    assert.equal(Number(profileRes.body.profile.followers_count), 0);
    assert.equal(Number(profileRes.body.profile.is_verified), 0);

    const earningsRes = createMockRes();
    await CreatorController.getEarnings(req, earningsRes);

    assert.equal(earningsRes.statusCode, 200);
    assert.equal(earningsRes.body.success, true);
    assert.deepEqual(earningsRes.body.earnings, {
      totalEarnings: 0,
      pendingBalance: 0,
      availableBalance: 0,
      paidEarnings: 0,
      pendingPayouts: 0,
      totalTransactions: 0,
      currency: 'USD',
      creatorSplitPercentage: 60,
      payoutSchedule: 'Monthly on 1st'
    });
  });

  await t.test('2. Creator with no transactions returns legitimate zero balances', async (st) => {
    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT total_earnings, pending_balance FROM creator_profiles WHERE user_id = ?')) {
        assert.deepEqual(params, ['usr_zero_tx']);
        return [[{ total_earnings: '0.00', pending_balance: '0.00' }], []];
      }
      if (sql.includes('FROM creator_payouts')) {
        assert.deepEqual(params, ['usr_zero_tx']);
        return [[{ totalTransactions: 0, paidEarnings: '0.00', pendingPayouts: '0.00' }], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const res = createMockRes();
    await CreatorController.getEarnings({ user: { id: 'usr_zero_tx' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.earnings.totalEarnings, 0);
    assert.equal(res.body.earnings.pendingBalance, 0);
    assert.equal(res.body.earnings.availableBalance, 0);
    assert.equal(res.body.earnings.paidEarnings, 0);
    assert.equal(res.body.earnings.totalTransactions, 0);
  });

  await t.test('3 & 4. Creator with completed earnings and pending payouts computes paid, pending, and available balances accurately', async (st) => {
    const payouts = [
      { id: 'po_paid_1', creator_id: 'usr_active_creator', amount: 300, status: 'PAID' },
      { id: 'po_pend_1', creator_id: 'usr_active_creator', amount: 150, status: 'PENDING' }
    ];

    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT total_earnings, pending_balance FROM creator_profiles WHERE user_id = ?')) {
        return [[{ total_earnings: '1250.00', pending_balance: '600.00' }], []];
      }
      if (sql.includes('FROM creator_payouts')) {
        const uid = params[0];
        const rows = payouts.filter((p) => p.creator_id === uid);
        const paidEarnings = rows
          .filter((p) => p.status === 'PAID')
          .reduce((s, r) => s + r.amount, 0);
        const pendingPayouts = rows
          .filter((p) => ['PENDING', 'APPROVED'].includes(p.status))
          .reduce((s, r) => s + r.amount, 0);
        return [[{ totalTransactions: rows.length, paidEarnings, pendingPayouts }], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const res = createMockRes();
    await CreatorController.getEarnings({ user: { id: 'usr_active_creator' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.earnings.totalEarnings, 1250);
    assert.equal(res.body.earnings.pendingBalance, 600);
    assert.equal(res.body.earnings.paidEarnings, 300);
    assert.equal(res.body.earnings.pendingPayouts, 150);
    assert.equal(res.body.earnings.availableBalance, 150);
    assert.equal(res.body.earnings.totalTransactions, 2);
    assert.equal(res.body.earnings.creatorSplitPercentage, 60);
  });

  await t.test('4b. Payout request enforces available balance inside a transaction and counts PAID/APPROVED/PENDING commitments', async (st) => {
    let insertedPayout = null;
    let rolledBack = false;
    let committed = false;

    const mockConn = {
      async beginTransaction() {},
      async commit() {
        committed = true;
      },
      async rollback() {
        rolledBack = true;
      },
      release() {},
      async query(sql, params) {
        if (sql.includes('SELECT pending_balance FROM creator_profiles WHERE user_id = ? FOR UPDATE')) {
          return [[{ pending_balance: '200.00' }], []];
        }
        if (sql.includes('FROM creator_payouts') && sql.includes("('PENDING', 'APPROVED', 'PAID')")) {
          return [[{ totalCommitted: '120.00' }], []];
        }
        if (sql.includes('INSERT INTO creator_payouts')) {
          insertedPayout = params;
          return [{ affectedRows: 1 }, []];
        }
        throw new Error(`Unexpected conn SQL: ${sql}`);
      }
    };

    st.mock.method(pool, 'getConnection', async () => mockConn);

    // Reject amount exceeding remaining $80.00 available
    const overRes = createMockRes();
    await CreatorController.requestPayout({ user: { id: 'usr_active_creator' }, body: { amount: 100 } }, overRes);
    assert.equal(overRes.statusCode, 400);
    assert.equal(rolledBack, true);
    assert.equal(insertedPayout, null);

    // Accept valid amount ($80.00)
    rolledBack = false;
    const okRes = createMockRes();
    await CreatorController.requestPayout({ user: { id: 'usr_active_creator' }, body: { amount: 80 } }, okRes);
    assert.equal(okRes.statusCode, 201);
    assert.equal(committed, true);
    assert.equal(okRes.body.payout.amount, 80);
    assert.equal(okRes.body.payout.status, 'PENDING');
  });

  await t.test('5. Existing historical creator earnings remain preserved cleanly', async (st) => {
    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('SELECT total_earnings, pending_balance FROM creator_profiles WHERE user_id = ?')) {
        assert.deepEqual(params, ['usr_legacy_creator']);
        return [[{ total_earnings: '4260.00', pending_balance: '850.00' }], []];
      }
      if (sql.includes('FROM creator_payouts')) {
        return [[{ totalTransactions: 0, paidEarnings: '0.00', pendingPayouts: '0.00' }], []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    const res = createMockRes();
    await CreatorController.getEarnings({ user: { id: 'usr_legacy_creator' } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.earnings.totalEarnings, 4260);
    assert.equal(res.body.earnings.pendingBalance, 850);
    assert.equal(res.body.earnings.availableBalance, 850);
  });

  await t.test('6. Enforces creator isolation and blocks unauthenticated access over HTTP', async (st) => {
    const profileByUser = {
      usr_creator_a: { total_earnings: '500.00', pending_balance: '100.00' },
      usr_creator_b: { total_earnings: '0.00', pending_balance: '0.00' }
    };

    st.mock.method(pool, 'query', async (sql, params) => {
      if (sql.includes('FROM users WHERE id = ?')) {
        const id = params[0];
        return [[{ id, role: 'CREATOR', plan_badge: 'Creator Studio', status: 'ACTIVE' }], []];
      }
      if (sql.includes('SELECT total_earnings, pending_balance FROM creator_profiles WHERE user_id = ?')) {
        const row = profileByUser[params[0]];
        return [row ? [row] : [], []];
      }
      if (sql.includes('FROM creator_payouts')) {
        return [[{ totalTransactions: 0, paidEarnings: '0.00', pendingPayouts: '0.00' }], []];
      }
      return [[], []];
    });

    const app = createApp();
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const unauthRes = await fetch(`${baseUrl}/api/creator/earnings`);
      assert.equal(unauthRes.status, 401);

      const tokenA = AuthService.generateToken({ id: 'usr_creator_a', name: 'Creator A', email: 'ca@zunme.ai', role: 'CREATOR' });
      const tokenB = AuthService.generateToken({ id: 'usr_creator_b', name: 'Creator B', email: 'cb@zunme.ai', role: 'CREATOR' });

      const resA = await fetch(`${baseUrl}/api/creator/earnings`, {
        headers: { Authorization: `Bearer ${tokenA}` }
      });
      const jsonA = await resA.json();
      assert.equal(resA.status, 200);
      assert.equal(jsonA.earnings.totalEarnings, 500);
      assert.equal(jsonA.earnings.pendingBalance, 100);

      const resB = await fetch(`${baseUrl}/api/creator/earnings`, {
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      const jsonB = await resB.json();
      assert.equal(resB.status, 200);
      assert.equal(jsonB.earnings.totalEarnings, 0);
      assert.equal(jsonB.earnings.pendingBalance, 0);
      assert.equal(jsonB.earnings.availableBalance, 0);
      assert.equal(jsonB.earnings.paidEarnings, 0);
      assert.equal(jsonB.earnings.totalTransactions, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
