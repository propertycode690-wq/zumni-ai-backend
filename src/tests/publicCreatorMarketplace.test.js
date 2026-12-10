import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { CreatorController } from '../controllers/creatorController.js';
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

test('CreatorController.listPublicCreators returns only approved profiles/submissions, paginates, and excludes private fields', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async (sql) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT COUNT(*) AS total FROM creator_profiles')) {
      return [[{ total: 1 }], []];
    }
    if (s.includes('FROM creator_profiles cp')) {
      assert.match(s, /s\.status = 'APPROVED'/);
      assert.doesNotMatch(s, /total_earnings|pending_balance|email|feedback/);
      return [[{
        id: 'cp_1',
        user_id: 'usr_1',
        display_name: 'Alex Creator',
        bio: 'AI Designer',
        tier_level: 'Pro',
        is_verified: 1,
        followers_count: 120,
        created_at: '2026-12-01',
      }], []];
    }
    if (s.includes('FROM creator_submissions')) {
      assert.match(s, /status = 'APPROVED'/);
      return [[{
        id: 'sub_1',
        creator_id: 'usr_1',
        title: 'Approved Pack',
        type: 'TEMPLATE',
        category: 'Design',
        downloads: 42,
        submitted_at: '2026-12-02',
      }], []];
    }
    return [[], []];
  };

  try {
    const res = createMockRes();
    await CreatorController.listPublicCreators({ query: { page: '1', limit: '5' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.creators.length, 1);
    assert.equal(res.body.pagination.total, 1);
    const c = res.body.creators[0];
    assert.equal(c.displayName, 'Alex Creator');
    assert.equal(c.submissions.length, 1);
    assert.equal(c.total_earnings, undefined);
    assert.equal(c.pending_balance, undefined);
    assert.equal(c.email, undefined);
    assert.equal(c.submissions[0].feedback, undefined);
  } finally {
    pool.query = origQuery;
  }
});

test('CreatorController.getPublicCreatorProfile returns 404 for missing/unapproved profile and 500 on SQL error', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async () => [[], []];
  try {
    const res404 = createMockRes();
    await CreatorController.getPublicCreatorProfile({ params: { creatorId: 'unapproved_user' } }, res404);
    assert.equal(res404.statusCode, 404);

    pool.query = async () => { throw new Error('SQL failure'); };
    const res500 = createMockRes();
    await CreatorController.getPublicCreatorProfile({ params: { creatorId: 'usr_1' } }, res500);
    assert.equal(res500.statusCode, 500);
  } finally {
    pool.query = origQuery;
  }
});
