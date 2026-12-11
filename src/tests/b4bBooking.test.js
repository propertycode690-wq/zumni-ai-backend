import test from 'node:test';
import assert from 'node:assert/strict';
import { B4bBookingController } from '../controllers/b4bBookingController.js';
import { getPool } from '../db/pool.js';

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };
}

test('B4bBookingController.createBooking validates auth, required fields, persists booking, and handles idempotency', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  const bookings = new Map();

  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT * FROM b4b_bookings WHERE user_id = ? AND idempotency_key = ?')) {
      const match = [...bookings.values()].find((b) => b.user_id === params[0] && b.idempotency_key === params[1]);
      return [match ? [match] : [], []];
    }
    if (s.startsWith('INSERT INTO b4b_bookings')) {
      const [id, user_id, organization_id, brand_name, topic, preferred_date, preferred_time, format, team_size, contact_name, contact_email, contact_phone, notes, idempotency_key] = params;
      bookings.set(id, { id, user_id, organization_id, brand_name, topic, preferred_date, preferred_time, format, team_size, contact_name, contact_email, contact_phone, notes, status: 'CONFIRMED', idempotency_key });
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith('SELECT * FROM b4b_bookings WHERE id = ?')) {
      const b = bookings.get(params[0]);
      return [b ? [b] : [], []];
    }
    return [[], []];
  };

  try {
    // 1. Unauthenticated rejected
    const res401 = createRes();
    await B4bBookingController.createBooking({ user: null, body: {} }, res401);
    assert.equal(res401.statusCode, 401);

    // 2. Missing required fields rejected
    const res400 = createRes();
    await B4bBookingController.createBooking({ user: { id: 'usr_1' }, body: { topic: 'Onboarding' } }, res400);
    assert.equal(res400.statusCode, 400);

    // 3. Valid creation
    const res201 = createRes();
    await B4bBookingController.createBooking({
      user: { id: 'usr_1', organizationId: 'org_1' },
      headers: { 'idempotency-key': 'idem_1' },
      body: {
        topic: 'AI Onboarding',
        preferredDate: '2026-12-20',
        preferredTime: '11:00 AM EST',
        format: 'VIDEO',
        contactName: 'Alice',
        contactEmail: 'alice@example.com'
      }
    }, res201);
    assert.equal(res201.statusCode, 201);
    assert.equal(res201.body.success, true);
    assert.equal(res201.body.booking.user_id, 'usr_1');
    assert.equal(res201.body.booking.organization_id, 'org_1');

    // 4. Duplicate idempotency key returns existing booking
    const resDup = createRes();
    await B4bBookingController.createBooking({
      user: { id: 'usr_1', organizationId: 'org_1' },
      headers: { 'idempotency-key': 'idem_1' },
      body: {
        topic: 'AI Onboarding',
        preferredDate: '2026-12-20',
        preferredTime: '11:00 AM EST',
        contactName: 'Alice',
        contactEmail: 'alice@example.com'
      }
    }, resDup);
    assert.equal(resDup.statusCode, 200);
    assert.equal(resDup.body.duplicate, true);
    assert.equal(bookings.size, 1);
  } finally {
    pool.query = origQuery;
  }
});

test('B4bBookingController.getBookingById enforces user/org isolation and returns 404 for unauthorized or missing', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  const row = { id: 'b4b_1', user_id: 'usr_owner', organization_id: 'org_1', status: 'CONFIRMED' };

  pool.query = async (_sql, params = []) => {
    return [params[0] === 'b4b_1' ? [row] : [], []];
  };

  try {
    // Owner can access
    const resOwner = createRes();
    await B4bBookingController.getBookingById({ user: { id: 'usr_owner', organizationId: 'org_1' }, params: { id: 'b4b_1' } }, resOwner);
    assert.equal(resOwner.statusCode, 200);

    // Other user in different org gets 404
    const resOther = createRes();
    await B4bBookingController.getBookingById({ user: { id: 'usr_other', organizationId: 'org_2' }, params: { id: 'b4b_1' } }, resOther);
    assert.equal(resOther.statusCode, 404);

    // Nonexistent gets 404
    const resMissing = createRes();
    await B4bBookingController.getBookingById({ user: { id: 'usr_owner' }, params: { id: 'b4b_missing' } }, resMissing);
    assert.equal(resMissing.statusCode, 404);
  } finally {
    pool.query = origQuery;
  }
});
