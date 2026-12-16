import test from 'node:test';
import assert from 'node:assert/strict';
import { CreatorController } from '../controllers/creatorController.js';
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

      // Audit logs
      if (normalized.startsWith('INSERT INTO software_integration_audit_logs')) {
        state.auditLogs.push({
          id: params[0],
          user_id: params[1],
          event_type: params[2],
          details: JSON.parse(params[3]),
          ip_address: params[4]
        });
        return [{ affectedRows: 1 }, []];
      }

      // Creator Profiles — UPDATE
      if (normalized.startsWith('UPDATE creator_profiles SET is_verified = ? WHERE id = ?')) {
        const [flag, id] = params;
        const prof = state.profiles.get(id);
        if (prof) prof.is_verified = flag;
        return [{ affectedRows: prof ? 1 : 0 }, []];
      }

      // Creator Profiles — lookup by id OR user_id
      if (normalized.startsWith('SELECT id, user_id, display_name, is_verified FROM creator_profiles WHERE id = ? OR user_id = ?')) {
        const [id, userId] = params;
        const found = [...state.profiles.values()].find((p) => p.id === id || p.user_id === userId);
        return [found ? [{ ...found }] : [], []];
      }

      // Creator Profiles — enrichment by user_id IN (...)
      if (normalized.startsWith('SELECT user_id, display_name, is_verified FROM creator_profiles WHERE user_id IN')) {
        const ids = new Set(params.map(String));
        const rows = [...state.profiles.values()].filter((p) => ids.has(String(p.user_id)));
        return [rows.map((p) => ({ user_id: p.user_id, display_name: p.display_name, is_verified: p.is_verified })), []];
      }

      // Creator Profiles — list
      if (normalized.startsWith('SELECT id, user_id, display_name, bio, tier_level, is_verified')) {
        let rows = [...state.profiles.values()];
        if (normalized.includes('is_verified = 1')) {
          rows = rows.filter((p) => Number(p.is_verified) === 1);
        } else if (normalized.includes('is_verified = 0')) {
          rows = rows.filter((p) => Number(p.is_verified) === 0);
        }
        return [rows.map((p) => ({ ...p })), []];
      }

      // Users enrichment
      if (normalized.startsWith('SELECT id, name, email FROM users WHERE id IN')) {
        const ids = new Set(params.map(String));
        const rows = [...state.users.values()].filter((u) => ids.has(String(u.id)));
        return [rows.map((u) => ({ ...u })), []];
      }

      // Submissions counts
      if (normalized.startsWith('SELECT creator_id, COUNT(*) AS total_submissions')) {
        const ids = new Set(params.map(String));
        const counts = new Map();
        for (const sub of state.submissions) {
          if (!ids.has(String(sub.creator_id))) continue;
          const prev = counts.get(sub.creator_id) || { creator_id: sub.creator_id, total_submissions: 0, approved_submissions: 0 };
          prev.total_submissions += 1;
          if (String(sub.status).toUpperCase() === 'APPROVED') prev.approved_submissions += 1;
          counts.set(sub.creator_id, prev);
        }
        return [[...counts.values()], []];
      }

      // Payouts — UPDATE
      if (normalized.startsWith('UPDATE creator_payouts SET status = ?, processed_at = CURRENT_TIMESTAMP WHERE id = ?')) {
        const [nextStatus, id] = params;
        const po = state.payouts.get(id);
        if (po) {
          po.status = nextStatus;
          po.processed_at = '2026-12-16T12:00:00.000Z';
        }
        return [{ affectedRows: po ? 1 : 0 }, []];
      }

      // Payouts — re-read processed_at
      if (normalized.startsWith('SELECT processed_at FROM creator_payouts WHERE id = ?')) {
        const po = state.payouts.get(params[0]);
        return [po ? [{ processed_at: po.processed_at }] : [], []];
      }

      // Payouts — lookup single
      if (normalized.startsWith('SELECT id, creator_id, amount, status, payout_method, requested_at, processed_at FROM creator_payouts WHERE id = ?')) {
        const po = state.payouts.get(params[0]);
        return [po ? [{ ...po }] : [], []];
      }

      // Payouts — list
      if (normalized.startsWith('SELECT id, creator_id, amount, status, payout_method, requested_at, processed_at FROM creator_payouts')) {
        let rows = [...state.payouts.values()];
        if (normalized.includes("WHERE UPPER(COALESCE(status, '')) = ?")) {
          const target = String(params[0]).toUpperCase();
          rows = rows.filter((p) => String(p.status).toUpperCase() === target);
        }
        return [rows.map((p) => ({ ...p })), []];
      }

      throw new Error(`Unexpected SQL in test mock: ${normalized}`);
    }
  };
}

function seedState() {
  return {
    users: new Map([
      ['usr_1', { id: 'usr_1', name: 'Ava Creator', email: 'ava@zunme.ai' }],
      ['usr_2', { id: 'usr_2', name: 'Liam Studio', email: 'liam@zunme.ai' }]
    ]),
    profiles: new Map([
      [
        'cp_1',
        {
          id: 'cp_1',
          user_id: 'usr_1',
          display_name: 'Ava Design Lab',
          bio: 'Prompt kits',
          tier_level: 'Tier 2',
          is_verified: 0,
          total_earnings: '1250.50',
          pending_balance: '320.00',
          followers_count: 840,
          created_at: '2026-12-01T10:00:00.000Z'
        }
      ],
      [
        'cp_2',
        {
          id: 'cp_2',
          user_id: 'usr_2',
          display_name: 'Liam AI Packs',
          bio: 'Video templates',
          tier_level: 'Tier 1',
          is_verified: 1,
          total_earnings: '400.00',
          pending_balance: '100.00',
          followers_count: 150,
          created_at: '2026-12-02T10:00:00.000Z'
        }
      ]
    ]),
    submissions: [
      { id: 'sub_1', creator_id: 'usr_1', status: 'APPROVED' },
      { id: 'sub_2', creator_id: 'usr_1', status: 'IN_REVIEW' }
    ],
    payouts: new Map([
      [
        'po_pending_1',
        {
          id: 'po_pending_1',
          creator_id: 'usr_1',
          amount: '150.00',
          status: 'PENDING',
          payout_method: 'Direct Bank / ACH',
          requested_at: '2026-12-10T09:00:00.000Z',
          processed_at: null
        }
      ],
      [
        'po_pending_2',
        {
          id: 'po_pending_2',
          creator_id: 'usr_2',
          amount: '75.50',
          status: 'PENDING',
          payout_method: 'PayPal',
          requested_at: '2026-12-11T09:00:00.000Z',
          processed_at: null
        }
      ],
      [
        'po_done_1',
        {
          id: 'po_done_1',
          creator_id: 'usr_2',
          amount: '50.00',
          status: 'APPROVED',
          payout_method: 'Direct Bank / ACH',
          requested_at: '2026-12-05T09:00:00.000Z',
          processed_at: '2026-12-06T09:00:00.000Z'
        }
      ]
    ]),
    auditLogs: []
  };
}

test('TASK-022: Admin Creator Badge Verification & Payout Approval Suite', async (t) => {
  await t.test('1. adminListProfiles returns enriched creator profiles with submission counts and supports verified filter', async (st) => {
    const state = seedState();
    st.mock.method(CreatorController, '_getPool', () => createFakePool(state));

    const resAll = createMockRes();
    await CreatorController.adminListProfiles({ query: {} }, resAll);
    assert.equal(resAll.statusCode, 200);
    assert.equal(resAll.body.success, true);
    assert.equal(resAll.body.profiles.length, 2);

    const ava = resAll.body.profiles.find((p) => p.id === 'cp_1');
    assert.equal(ava.is_verified, false);
    assert.equal(ava.user_name, 'Ava Creator');
    assert.equal(ava.user_email, 'ava@zunme.ai');
    assert.equal(ava.total_submissions, 2);
    assert.equal(ava.approved_submissions, 1);
    assert.equal(ava.total_earnings, 1250.5);

    const resVerified = createMockRes();
    await CreatorController.adminListProfiles({ query: { verified: 'true' } }, resVerified);
    assert.equal(resVerified.statusCode, 200);
    assert.equal(resVerified.body.profiles.length, 1);
    assert.equal(resVerified.body.profiles[0].id, 'cp_2');

    const resBad = createMockRes();
    await CreatorController.adminListProfiles({ query: { verified: 'maybe' } }, resBad);
    assert.equal(resBad.statusCode, 400);
  });

  await t.test('2. adminVerifyProfile toggles is_verified in DB, validates boolean & 404, and writes audit log', async (st) => {
    const state = seedState();
    st.mock.method(CreatorController, '_getPool', () => createFakePool(state));

    // Verify cp_1
    const resOn = createMockRes();
    await CreatorController.adminVerifyProfile(
      { params: { id: 'cp_1' }, body: { isVerified: true }, user: { id: 'adm_1', email: 'admin@zunme.ai' }, ip: '127.0.0.1' },
      resOn
    );
    assert.equal(resOn.statusCode, 200);
    assert.equal(resOn.body.profile.is_verified, true);
    assert.equal(state.profiles.get('cp_1').is_verified, 1);
    assert.equal(state.auditLogs.length, 1);
    assert.equal(state.auditLogs[0].event_type, 'CREATOR_VERIFICATION_UPDATED');
    assert.equal(state.auditLogs[0].details.isVerified, true);

    // Revoke cp_1 via user_id fallback
    const resOff = createMockRes();
    await CreatorController.adminVerifyProfile(
      { params: { id: 'usr_1' }, body: { isVerified: false }, user: { id: 'adm_1', email: 'admin@zunme.ai' }, ip: '127.0.0.1' },
      resOff
    );
    assert.equal(resOff.statusCode, 200);
    assert.equal(resOff.body.profile.is_verified, false);
    assert.equal(state.profiles.get('cp_1').is_verified, 0);

    // Invalid boolean -> 400
    const resInvalid = createMockRes();
    await CreatorController.adminVerifyProfile(
      { params: { id: 'cp_1' }, body: { isVerified: 'yes' }, user: { id: 'adm_1' } },
      resInvalid
    );
    assert.equal(resInvalid.statusCode, 400);

    // Missing profile -> 404
    const resMissing = createMockRes();
    await CreatorController.adminVerifyProfile(
      { params: { id: 'cp_unknown' }, body: { isVerified: true }, user: { id: 'adm_1' } },
      resMissing
    );
    assert.equal(resMissing.statusCode, 404);
  });

  await t.test('3. adminListPayouts & adminReviewPayout enforce APPROVED/REJECTED only (no PAID), 409 state guard, and audit log', async (st) => {
    const state = seedState();
    st.mock.method(CreatorController, '_getPool', () => createFakePool(state));

    // List all payouts
    const listRes = createMockRes();
    await CreatorController.adminListPayouts({ query: {} }, listRes);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.payouts.length, 3);
    const po1 = listRes.body.payouts.find((p) => p.id === 'po_pending_1');
    assert.equal(po1.creator_name, 'Ava Creator');
    assert.equal(po1.creator_email, 'ava@zunme.ai');
    assert.equal(po1.amount, 150);

    // Filter PENDING
    const pendingRes = createMockRes();
    await CreatorController.adminListPayouts({ query: { status: 'PENDING' } }, pendingRes);
    assert.equal(pendingRes.statusCode, 200);
    assert.equal(pendingRes.body.payouts.length, 2);

    // Reject PAID (live transfer excluded)
    const paidRes = createMockRes();
    await CreatorController.adminReviewPayout(
      { params: { id: 'po_pending_1' }, body: { status: 'PAID' }, user: { id: 'adm_1' } },
      paidRes
    );
    assert.equal(paidRes.statusCode, 400);
    assert.match(paidRes.body.error, /APPROVED or REJECTED/i);

    // Approve po_pending_1
    const approveRes = createMockRes();
    await CreatorController.adminReviewPayout(
      { params: { id: 'po_pending_1' }, body: { status: 'APPROVED' }, user: { id: 'adm_1', email: 'admin@zunme.ai' }, ip: '127.0.0.1' },
      approveRes
    );
    assert.equal(approveRes.statusCode, 200);
    assert.equal(approveRes.body.payout.status, 'APPROVED');
    assert.ok(approveRes.body.payout.processed_at);
    assert.equal(state.payouts.get('po_pending_1').status, 'APPROVED');

    // Re-updating an already APPROVED payout -> 409 Conflict
    const conflictRes = createMockRes();
    await CreatorController.adminReviewPayout(
      { params: { id: 'po_pending_1' }, body: { status: 'REJECTED' }, user: { id: 'adm_1' } },
      conflictRes
    );
    assert.equal(conflictRes.statusCode, 409);

    // Reject po_pending_2
    const rejectRes = createMockRes();
    await CreatorController.adminReviewPayout(
      { params: { id: 'po_pending_2' }, body: { status: 'REJECTED', note: 'Bank details incomplete' }, user: { id: 'adm_1', email: 'admin@zunme.ai' } },
      rejectRes
    );
    assert.equal(rejectRes.statusCode, 200);
    assert.equal(rejectRes.body.payout.status, 'REJECTED');
    assert.equal(state.auditLogs.filter((l) => l.event_type === 'CREATOR_PAYOUT_REVIEWED').length, 2);

    // Missing payout -> 404
    const missingRes = createMockRes();
    await CreatorController.adminReviewPayout(
      { params: { id: 'po_missing' }, body: { status: 'APPROVED' }, user: { id: 'adm_1' } },
      missingRes
    );
    assert.equal(missingRes.statusCode, 404);
  });

  await t.test('4. Express apiRouter mounts all 4 Admin Creator Governance routes behind ADMIN/SUPER_ADMIN RBAC', async () => {
    const expectedRoutes = [
      { method: 'get', path: '/admin/creator/profiles' },
      { method: 'patch', path: '/admin/creator/profiles/:id/verify' },
      { method: 'get', path: '/admin/creator/payouts' },
      { method: 'patch', path: '/admin/creator/payouts/:id/status' }
    ];

    for (const expected of expectedRoutes) {
      const layer = apiRouter.stack.find(
        (l) => l.route && l.route.path === expected.path && l.route.methods[expected.method]
      );
      assert.ok(layer, `Expected route ${expected.method.toUpperCase()} ${expected.path} to be mounted`);
      assert.ok(layer.route.stack.length >= 2, `Expected RBAC middleware before handler on ${expected.path}`);

      const rbacMiddleware = layer.route.stack[0].handle;

      // Unauthenticated -> 401
      const resUnauth = createMockRes();
      let nextCalled = false;
      await rbacMiddleware({ headers: {} }, resUnauth, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, false);
      assert.equal(resUnauth.statusCode, 401);

      // Standard USER -> 403
      const resUser = createMockRes();
      nextCalled = false;
      await rbacMiddleware({ user: { id: 'u1', role: 'USER' } }, resUser, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, false);
      assert.equal(resUser.statusCode, 403);

      // ADMIN -> allowed
      const resAdmin = createMockRes();
      nextCalled = false;
      await rbacMiddleware({ user: { id: 'a1', role: 'ADMIN' } }, resAdmin, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, true);

      // SUPER_ADMIN -> allowed
      const resSuper = createMockRes();
      nextCalled = false;
      await rbacMiddleware({ user: { id: 'sa1', role: 'SUPER_ADMIN' } }, resSuper, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, true);
    }
  });
});
