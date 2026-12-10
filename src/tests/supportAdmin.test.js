import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { SupportController } from '../controllers/supportController.js';
import { getPool } from '../db/pool.js';

after(async () => {
  await getPool().end();
});

function createMockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('SupportController.adminUpdateTicket validates status, returns 404 on missing ticket, and records audit_logs', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  // Invalid status -> 400
  const badRes = createMockRes();
  await SupportController.adminUpdateTicket({ params: { id: 't1' }, body: { status: 'BOGUS' }, user: { id: 'adm_1' } }, badRes);
  assert.equal(badRes.statusCode, 400);

  // Missing ticket -> 404
  pool.query = async () => [[], []];
  try {
    const res404 = createMockRes();
    await SupportController.adminUpdateTicket({ params: { id: 'missing' }, body: { status: 'RESOLVED' }, user: { id: 'adm_1' } }, res404);
    assert.equal(res404.statusCode, 404);

    // Valid status update -> 200 + audit_logs insert
    let auditInserted = null;
    pool.query = async (sql, params = []) => {
      if (sql.includes('SELECT id, status, priority FROM support_tickets')) {
        return [[{ id: 't1', status: 'OPEN', priority: 'HIGH' }], []];
      }
      if (sql.includes('UPDATE support_tickets')) return [{ affectedRows: 1 }, []];
      if (sql.includes('INSERT INTO settings_audit_logs')) {
        auditInserted = params;
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    };

    const okRes = createMockRes();
    await SupportController.adminUpdateTicket({ params: { id: 't1' }, body: { status: 'RESOLVED' }, user: { id: 'adm_1', role: 'ADMIN' } }, okRes);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.status, 'RESOLVED');
    assert.ok(auditInserted);
    assert.match(auditInserted[3], /support_ticket:t1 \(OPEN -> RESOLVED\)/);
  } finally {
    pool.query = origQuery;
  }
});

test('SupportController.adminListTickets supports status, priority, category, and search filters safely', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  // Invalid filter -> 400
  const badFilter = createMockRes();
  await SupportController.adminListTickets({ query: { status: 'INVALID' } }, badFilter);
  assert.equal(badFilter.statusCode, 400);

  let capturedSql = '';
  let capturedParams = [];
  pool.query = async (sql, params = []) => {
    capturedSql = sql;
    capturedParams = params;
    return [[{ id: 't1', status: 'OPEN', priority: 'HIGH', category: 'BILLING' }], []];
  };

  try {
    const res = createMockRes();
    await SupportController.adminListTickets(
      { query: { status: 'OPEN', priority: 'HIGH', category: 'BILLING', search: 'invoice' } },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.match(capturedSql, /AND status = \?/);
    assert.match(capturedSql, /AND priority = \?/);
    assert.match(capturedSql, /AND category = \?/);
    assert.match(capturedSql, /AND \(id LIKE \? OR subject LIKE \?/);
    assert.equal(capturedParams[0], 'OPEN');
    assert.equal(capturedParams[1], 'HIGH');
    assert.equal(capturedParams[2], 'BILLING');
    assert.equal(capturedParams[3], '%invoice%');
  } finally {
    pool.query = origQuery;
  }
});
