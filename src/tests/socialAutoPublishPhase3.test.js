// Phase 3 (automatic scheduled publishing) targeted tests.
// SAFETY: no database or network. DATABASE_URL is forced to an unreachable dummy BEFORE imports; the DB is the in-memory fake
// in helpers/fakePublishingDb.js and Meta is a scripted fetch stub. These verify LOGIC against MOCKS only; they are not proof of
// real Meta publishing.
process.env.DATABASE_URL = 'mysql://nobody:nopass@127.0.0.1:1/none_test_only';
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = 'test-only-key-0123456789abcdef0123';
process.env.JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef0123456789';
process.env.BACKEND_PUBLIC_URL = 'https://api.example.test';

import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { encryptToken } = await import('../services/social/tokenCrypto.js');
const { resetMetaSchemaCapabilityCache } = await import('../services/social/metaAccountService.js');
const { makeDb } = await import('./helpers/fakePublishingDb.js');
const pub = await import('../services/social/socialPublisherService.js');
const { runAutoPublishPass } = await import('../services/social/socialAutoPublisher.js');
const sched = await import('../services/social/socialSchedulerService.js');
const { persistPostTargets } = await import('../controllers/socialController.js');

const { publishPost, resetPublishingCapabilityCache, computeNextRetryAt, extractTargetIds, MAX_AUTO_ATTEMPTS } = pub;

const PAGE_TOKEN = 'PAGE_TOKEN_PLAINTEXT_AAAAAAAAAA';
const IG_TOKEN = 'IG_TOKEN_PLAINTEXT_CCCCCCCCCCCC';
const NOW = new Date('2030-06-15T16:00:00Z');
const minutes = (n) => new Date(NOW.getTime() + n * 60000);
const IMG = { id: 'att1', mime_type: 'image/jpeg', file_size: 1000, storage_path: 'x/y.jpg' };

const mysql = (d) => `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)}`;

function post(o = {}) {
  return {
    id: 'post1', user_id: 'u1', assigned_creator_id: 'u1', assigned_reviewer_id: 'rev1', approval_status: 'APPROVED', status: 'SCHEDULED',
    cancelled_at: null, platform: 'facebook', platforms_json: JSON.stringify(['facebook']), title: 'T', content: 'Hello world',
    has_media: 0, attachment_id: null, media_url: null, scheduled_at_utc: mysql(minutes(-60)), timezone: 'UTC',
    target_accounts_json: JSON.stringify({ facebook: 'acc_fb1' }), ...o
  };
}
const igPost = (o = {}) => post({ platforms_json: JSON.stringify(['instagram']), platform: 'instagram', has_media: 1, attachment_id: 'att1', target_accounts_json: JSON.stringify({ instagram: 'acc_ig1' }), ...o });
const fbPage = (o = {}) => ({
  id: 'acc_fb1', user_id: 'u1', platform: 'facebook', platform_account_id: 'PAGE1', account_type: 'FB_PAGE', account_name: 'My Page', oauth_connected: 1,
  status: 'CONNECTED', publish_ready: 1, access_token_encrypted: encryptToken(PAGE_TOKEN), token_expires_at: null, readiness_checked_at: NOW, readiness_json: '{}', ...o
});
const igAcc = (o = {}) => ({
  id: 'acc_ig1', user_id: 'u1', platform: 'instagram', platform_account_id: 'IG1', account_type: 'IG_BUSINESS', account_name: '@brand', oauth_connected: 1,
  status: 'CONNECTED', publish_ready: 1, access_token_encrypted: encryptToken(IG_TOKEN), token_expires_at: new Date('2031-01-01'), readiness_checked_at: NOW, readiness_json: '{}', ...o
});

function makeMeta(script = {}) {
  const calls = [];
  const state = { statusSeq: script.statusSeq || ['FINISHED'], i: 0 };
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    const call = { host: u.host, path: u.pathname, method, query: Object.fromEntries(u.searchParams), body: init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {} };
    calls.push(call);
    const respond = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (script.handler) { const r = script.handler(call, state); if (r) { if (r.throw) throw new Error('ECONNRESET'); return respond(r.status || 200, r.body); } }
    if (method === 'POST' && u.pathname.endsWith('/feed')) return respond(200, { id: 'PAGE1_POST1' });
    if (method === 'POST' && u.pathname.endsWith('/photos')) return respond(200, { id: 'PHOTO1', post_id: 'PAGE1_PHOTOPOST1' });
    if (method === 'POST' && u.pathname.endsWith('/media')) return respond(200, { id: 'CONT1' });
    if (method === 'POST' && u.pathname.endsWith('/media_publish')) return respond(200, { id: 'MEDIA1' });
    if (method === 'GET' && u.searchParams.get('fields') === 'status_code,status') {
      const code = state.statusSeq[Math.min(state.i, state.statusSeq.length - 1)]; state.i += 1;
      return respond(200, { status_code: code, status: code === 'ERROR' ? 'Error: 2207026' : undefined });
    }
    if (method === 'GET' && u.searchParams.get('fields') === 'permalink') return respond(200, { permalink: 'https://www.instagram.com/p/ABC/' });
    if (method === 'GET' && u.pathname.endsWith('/feed')) return respond(200, { data: [] });
    return respond(404, { error: { code: 100, message: 'unscripted' } });
  };
  return { fetch, calls, state, writes: () => calls.filter((c) => c.method === 'POST').length };
}

const deps = (meta, extra = {}) => ({
  fetch: meta.fetch, sleep: async () => {}, pollIntervalMs: 1, pollBudgetMs: 3,
  getAttachment: async (id, uid) => (id === 'att1' && uid === 'u1' ? IMG : null), fileExists: () => true, recheckReadiness: async () => null, ...extra
});

function setup({ posts = [post()], accounts = [fbPage(), igAcc()] } = {}) {
  const db = makeDb();
  db.posts.push(...posts);
  db.accounts.push(...accounts);
  return db;
}

const runPass = (db, meta, now = NOW, extra = {}) => runAutoPublishPass({ pool: db, now, deps: deps(meta, extra) });
const asUser = (meta, now) => ({ ...deps(meta), now: () => now });

let savedEnv;
beforeEach(() => {
  savedEnv = { ...process.env };
  process.env.SOCIAL_AUTO_PUBLISH_ENABLED = 'true';
  resetMetaSchemaCapabilityCache();
  resetPublishingCapabilityCache();
});
afterEach(() => { process.env = savedEnv; });

/* ------------------------------ selection / eligibility ------------------------------ */

test('only APPROVED posts that are due are published; future and unscheduled posts are skipped', async () => {
  const db = setup({ posts: [
    post({ id: 'due' }),
    post({ id: 'future', scheduled_at_utc: mysql(minutes(30)) }),
    post({ id: 'nosched', scheduled_at_utc: null }),
    post({ id: 'notargets', target_accounts_json: null })
  ] });
  const meta = makeMeta();
  const out = await runPass(db, meta);
  assert.equal(meta.writes(), 1);
  assert.equal(db.posts.find((p) => p.id === 'due').status, 'PUBLISHED');
  assert.equal(db.posts.find((p) => p.id === 'future').status, 'SCHEDULED');
  assert.equal(db.posts.find((p) => p.id === 'nosched').status, 'SCHEDULED');
  assert.equal(out.published, 1);
});

test('DRAFT / PENDING / REJECTED / CHANGES_REQUESTED approval and CANCELLED / DRAFT status are never published', async () => {
  const bad = [
    post({ id: 'a', approval_status: 'DRAFT' }), post({ id: 'b', approval_status: 'PENDING_APPROVAL' }),
    post({ id: 'c', approval_status: 'REJECTED' }), post({ id: 'd', approval_status: 'CHANGES_REQUESTED' }),
    post({ id: 'e', status: 'CANCELLED', cancelled_at: new Date() }), post({ id: 'f', status: 'DRAFT' })
  ];
  const db = setup({ posts: bad });
  const meta = makeMeta();
  await runPass(db, meta);
  assert.equal(meta.calls.length, 0);
  assert.equal(db.pubs.length, 0);
});

test('timezone: a post for 09:00 America/New_York is not published at 12:59Z and is published at 13:00Z', async () => {
  const utc = sched.toUtcDate('2030-06-15', '09:00', 'America/New_York');
  assert.equal(utc.toISOString(), '2030-06-15T13:00:00.000Z');
  const db = setup({ posts: [post({ scheduled_at_utc: sched.formatUtcForMySQL(utc), timezone: 'America/New_York' })] });
  const meta = makeMeta();
  await runPass(db, meta, new Date('2030-06-15T12:59:59Z'));
  assert.equal(meta.writes(), 0, 'must not publish early');
  await runPass(db, meta, new Date('2030-06-15T13:00:00Z'));
  assert.equal(meta.writes(), 1);
  assert.equal(db.posts[0].status, 'PUBLISHED');
});

test('timezone: Asia/Kolkata (UTC+5:30) and winter New York convert to the correct UTC instant', () => {
  assert.equal(sched.toUtcDate('2030-06-15', '09:00', 'Asia/Kolkata').toISOString(), '2030-06-15T03:30:00.000Z');
  assert.equal(sched.toUtcDate('2030-01-15', '09:00', 'America/New_York').toISOString(), '2030-01-15T14:00:00.000Z');
});

test('publishPost(auto) re-checks due time, approval, cancellation, account ownership and readiness immediately before publishing', async () => {
  const meta = makeMeta();
  let db = setup({ posts: [post({ scheduled_at_utc: mysql(minutes(10)) })] });
  await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', auto: true, deps: asUser(meta, NOW) }), { code: 'NOT_DUE' });

  db = setup({ posts: [post({ approval_status: 'REJECTED' })] });
  await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', auto: true, deps: asUser(meta, NOW) }), { code: 'NOT_APPROVED' });

  db = setup({ posts: [post({ status: 'CANCELLED' })] });
  await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', auto: true, deps: asUser(meta, NOW) }), { code: 'POST_CANCELLED' });

  db = setup({ accounts: [fbPage({ user_id: 'someone_else' })] });
  await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', auto: true, deps: asUser(meta, NOW) }), { code: 'ACCOUNT_NOT_FOUND' });

  db = setup({ accounts: [fbPage({ publish_ready: 0 })] });
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', auto: true, deps: asUser(meta, NOW) });
  assert.equal(out.results[0].status, 'FAILED');
  assert.equal(out.results[0].errorCode, 'ACCOUNT_NOT_READY');
  assert.equal(out.results[0].retryable, false);
  assert.equal(meta.calls.length, 0);
});

test('the pass abandons work for a post that lost approval after being queued and never sends it', async () => {
  const db = setup({ posts: [post({ status: 'PUBLISHING', approval_status: 'REJECTED' })] });
  db.pubs.push({ id: 'p1', post_id: 'post1', user_id: 'u1', account_id: 'acc_fb1', platform: 'facebook', status: 'FAILED', retryable: 1, attempt_count: 1,
    next_retry_at: minutes(-1), claimed_until: null, created_at: new Date(), error_code: 'RATE_LIMITED' });
  const meta = makeMeta();
  const out = await runPass(db, meta);
  assert.equal(meta.calls.length, 0);
  assert.equal(out.abandoned, 1);
  assert.equal(db.pubs[0].error_code, 'POST_NO_LONGER_ELIGIBLE');
  assert.equal(db.pubs[0].retryable, 0);
});

test('a cancelled post keeps CANCELLED status when its leftover work is abandoned', async () => {
  const db = setup({ posts: [post({ status: 'CANCELLED', cancelled_at: new Date() })] });
  db.pubs.push({ id: 'p1', post_id: 'post1', user_id: 'u1', account_id: 'acc_fb1', platform: 'facebook', status: 'FAILED', retryable: 1, attempt_count: 1,
    next_retry_at: minutes(-1), claimed_until: null, created_at: new Date(), error_code: 'RATE_LIMITED' });
  await runPass(db, makeMeta());
  assert.equal(db.posts[0].status, 'CANCELLED');
});

test('missed window: a post more than 24h overdue is not auto-published; it is marked FAILED with a clear reason', async () => {
  const db = setup({ posts: [post({ scheduled_at_utc: mysql(minutes(-60 * 30)) })] });
  const meta = makeMeta();
  const out = await runPass(db, meta);
  assert.equal(meta.calls.length, 0);
  assert.equal(out.missed, 1);
  assert.equal(db.posts[0].status, 'FAILED');
  assert.match(db.posts[0].publish_error, /Missed schedule/);
});

/* ------------------------------ concurrency / idempotency / locking ------------------------------ */

test('concurrent passes publish exactly once (per-publication atomic claim)', async () => {
  const db = setup();
  const meta = makeMeta();
  await Promise.all([runPass(db, meta), runPass(db, meta), runPass(db, meta)]);
  assert.equal(meta.calls.filter((c) => c.path.endsWith('/feed')).length, 1);
  assert.equal(db.pubs.length, 1);
  assert.equal(db.pubs[0].status, 'PUBLISHED');
});

test('idempotency: later passes and a direct re-publish never send an already-published account again', async () => {
  const db = setup();
  const meta = makeMeta();
  await runPass(db, meta);
  await runPass(db, meta, minutes(5));
  await publishPost({ pool: db, userId: 'u1', postId: 'post1', auto: true, deps: asUser(meta, minutes(10)) });
  assert.equal(meta.writes(), 1);
});

test('tick lock: a second instance is refused while the first holds the lock, and takes over after expiry', async () => {
  const db = setup({ posts: [] });
  const seen = [];
  const pass = async () => { seen.push('ran'); return { ok: 1 }; };
  const base = { pool: db, now: NOW, pass };
  assert.equal(await sched.acquireSchedulerLock(db, 150, 'social_auto_publisher', 'inst-A', NOW.getTime()), true);
  const blocked = await sched.runAutoPublishTick({ ...base, instanceId: 'inst-B' });
  assert.deepEqual(blocked, { skipped: true, reason: 'locked_by_another_instance' });
  assert.equal(seen.length, 0);
  const later = new Date(NOW.getTime() + 151 * 1000);
  const ran = await sched.runAutoPublishTick({ ...base, now: later, instanceId: 'inst-B' });
  assert.deepEqual(ran, { ok: 1 });
  assert.equal(await sched.acquireSchedulerLock(db, 150, 'social_auto_publisher', 'inst-A', later.getTime()), true, 'released after the run');
});

test('tick guards: disabled by default (kill switch) and an overlapping tick in the same process is skipped', async () => {
  const db = setup({ posts: [] });
  process.env.SOCIAL_AUTO_PUBLISH_ENABLED = 'false';
  assert.deepEqual(await sched.runAutoPublishTick({ pool: db, now: NOW, instanceId: 'A', pass: async () => ({}) }), { skipped: true, reason: 'disabled' });
  process.env.SOCIAL_AUTO_PUBLISH_ENABLED = 'true';
  let release;
  const gate = new Promise((r) => { release = r; });
  const first = sched.runAutoPublishTick({ pool: db, now: NOW, instanceId: 'A', pass: async () => { await gate; return { n: 1 }; } });
  const second = await sched.runAutoPublishTick({ pool: db, now: NOW, instanceId: 'A', pass: async () => ({}) });
  assert.deepEqual(second, { skipped: true, reason: 'previous_tick_running' });
  release();
  assert.deepEqual(await first, { n: 1 });
});

test('a failing tick releases its lock and reports an error without throwing', async () => {
  const db = setup({ posts: [] });
  const out = await sched.runAutoPublishTick({ pool: db, now: NOW, instanceId: 'A', pass: async () => { throw new Error('boom'); } });
  assert.deepEqual(out, { error: true });
  assert.equal(await sched.acquireSchedulerLock(db, 150, 'social_auto_publisher', 'B', NOW.getTime() + 1000), true);
});

test('scheduler start/stop: auto-publish timers exist only when enabled, start is idempotent, stop clears all', () => {
  const real = { si: global.setInterval, st: global.setTimeout, ci: global.clearInterval, ct: global.clearTimeout, log: console.log };
  const live = new Set();
  global.setInterval = (fn, ms) => { const h = { fn, ms, unref() {} }; live.add(h); return h; };
  global.setTimeout = (fn, ms) => { const h = { fn, ms, unref() {} }; live.add(h); return h; };
  global.clearInterval = (h) => live.delete(h);
  global.clearTimeout = (h) => live.delete(h);
  console.log = () => {};
  try {
    process.env.SOCIAL_AUTO_PUBLISH_ENABLED = 'false';
    sched.startSocialScheduler();
    const withoutAuto = live.size;
    sched.stopSocialScheduler();
    assert.equal(live.size, 0);
    process.env.SOCIAL_AUTO_PUBLISH_ENABLED = 'true';
    sched.startSocialScheduler();
    assert.equal(live.size, withoutAuto + 2, 'enabling adds a startup timeout and an interval');
    sched.startSocialScheduler();
    assert.equal(live.size, withoutAuto + 2);
    sched.stopSocialScheduler();
    assert.equal(live.size, 0);
  } finally {
    global.setInterval = real.si; global.setTimeout = real.st; global.clearInterval = real.ci; global.clearTimeout = real.ct; console.log = real.log;
  }
});

/* ------------------------------ retries / backoff / permanent failures ------------------------------ */

test('backoff schedule: 2, 5, 15, 30, 60 minutes; rate limits wait at least 15 minutes', () => {
  const at = (n, code) => (computeNextRetryAt(n, code, NOW) - NOW) / 60000;
  assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => at(n)), [2, 5, 15, 30, 60, 60]);
  assert.equal(at(1, 'RATE_LIMITED'), 15);
  assert.equal(at(4, 'RATE_LIMITED'), 30);
});

const igMediaFail = (sub) => (c) => (c.method === 'POST' && c.path.endsWith('/media') ? { status: 400, body: { error: { code: 100, error_subcode: sub, message: 'x' } } } : null);

test('temporary failure (Instagram media fetch) is retried only after its backoff, then succeeds; no duplicate publish', async () => {
  const db = setup({ posts: [igPost()] });
  let failing = true;
  const meta = makeMeta({ handler: (c, s) => (failing ? igMediaFail(2207052)(c, s) : null) });
  await runPass(db, meta);
  const row = db.pubs[0];
  assert.equal(row.status, 'FAILED');
  assert.equal(row.retryable, 1);
  assert.equal(row.attempt_count, 1);
  assert.equal((row.next_retry_at - NOW) / 60000, 2);
  assert.equal(db.posts[0].status, 'PUBLISHING', 'a failure with retries left is in flight, not failed');

  const before = meta.calls.length;
  await runPass(db, meta, minutes(1));
  assert.equal(meta.calls.length, before, 'must wait for the backoff');

  failing = false;
  await runPass(db, meta, minutes(2));
  assert.equal(db.pubs[0].status, 'PUBLISHED');
  assert.equal(db.pubs[0].attempt_count, 2);
  assert.equal(db.posts[0].status, 'PUBLISHED');
  assert.equal(meta.calls.filter((c) => c.path.endsWith('/media_publish')).length, 1);
});

test('retries are capped: after the maximum attempts the failure becomes permanent (RETRIES_EXHAUSTED)', async () => {
  const db = setup({ posts: [igPost()] });
  const meta = makeMeta({ handler: igMediaFail(2207052) });
  let t = NOW;
  for (let i = 0; i < MAX_AUTO_ATTEMPTS + 2; i += 1) {
    await runPass(db, meta, t);
    t = db.pubs[0].next_retry_at ? new Date(db.pubs[0].next_retry_at) : new Date(t.getTime() + 3600_000);
  }
  const row = db.pubs[0];
  assert.equal(row.attempt_count, MAX_AUTO_ATTEMPTS);
  assert.equal(row.error_code, 'RETRIES_EXHAUSTED');
  assert.equal(row.retryable, 0);
  assert.equal(db.posts[0].status, 'FAILED');
  assert.equal(meta.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/media')).length, MAX_AUTO_ATTEMPTS);
});

test('permanent failure (invalid media) is not retried and has no retry time', async () => {
  const db = setup({ posts: [igPost()] });
  const meta = makeMeta({ handler: igMediaFail(2207026) });
  await runPass(db, meta);
  assert.equal(db.pubs[0].status, 'FAILED');
  assert.equal(db.pubs[0].retryable, 0);
  assert.equal(db.pubs[0].next_retry_at, null);
  const before = meta.calls.length;
  await runPass(db, meta, minutes(500));
  assert.equal(meta.calls.length, before);
  assert.equal(db.posts[0].status, 'FAILED');
});

test('rate limit failure backs off at least 15 minutes', async () => {
  const db = setup();
  const meta = makeMeta({ handler: (c) => (c.method === 'POST' ? { status: 400, body: { error: { code: 4, message: 'limit' } } } : null) });
  await runPass(db, meta);
  assert.equal(db.pubs[0].error_code, 'RATE_LIMITED');
  assert.equal((db.pubs[0].next_retry_at - NOW) / 60000, 15);
});

/* ------------------------------ partial success ------------------------------ */

test('partial success: Facebook published, Instagram permanently failed -> post PARTIAL; Facebook is never re-sent', async () => {
  const db = setup({ posts: [post({ platforms_json: JSON.stringify(['facebook', 'instagram']), has_media: 1, attachment_id: 'att1',
    target_accounts_json: JSON.stringify({ facebook: 'acc_fb1', instagram: 'acc_ig1' }) })] });
  const meta = makeMeta({ handler: igMediaFail(2207026) });
  await runPass(db, meta);
  const by = Object.fromEntries(db.pubs.map((r) => [r.platform, r]));
  assert.equal(by.facebook.status, 'PUBLISHED');
  assert.equal(by.instagram.status, 'FAILED');
  assert.equal(db.posts[0].status, 'PARTIAL');
  await runPass(db, meta, minutes(100));
  assert.equal(meta.calls.filter((c) => c.host === 'graph.facebook.com' && c.method === 'POST').length, 1);
});

test('multiple accounts per platform publish independently; one failure does not block the other', async () => {
  const db = setup({
    posts: [post({ target_accounts_json: JSON.stringify({ facebook: ['acc_fb1', 'acc_fb2'] }) })],
    accounts: [fbPage(), fbPage({ id: 'acc_fb2', platform_account_id: 'PAGE2', account_name: 'Second', access_token_encrypted: encryptToken('PAGE2_TOKEN_PLAINTEXT_ZZZZZZZZ') })]
  });
  const meta = makeMeta({ handler: (c) => (c.path.includes('PAGE2') && c.method === 'POST' ? { status: 400, body: { error: { code: 200, message: 'perm' } } } : null) });
  await runPass(db, meta);
  assert.equal(db.pubs.length, 2);
  assert.equal(db.pubs.find((r) => r.account_id === 'acc_fb1').status, 'PUBLISHED');
  assert.equal(db.pubs.find((r) => r.account_id === 'acc_fb2').status, 'FAILED');
  assert.equal(db.posts[0].status, 'PARTIAL');
});

/* ------------------------------ Facebook interrupted / ambiguous ------------------------------ */

const interruptedFb = (db) => db.pubs.push({ id: 'p1', post_id: 'post1', user_id: 'u1', account_id: 'acc_fb1', platform: 'facebook', status: 'PUBLISHING',
  attempt_count: 1, last_attempt_at: minutes(-10), claimed_until: minutes(-5), retryable: 0, next_retry_at: null, created_at: new Date(), error_code: null });

test('facebook interrupted attempt: not blindly republished; no match on the Page -> OUTCOME_UNKNOWN, manual retry required', async () => {
  const db = setup({ posts: [post({ status: 'PUBLISHING' })] });
  interruptedFb(db);
  const meta = makeMeta();
  await runPass(db, meta); // recovers the stale claim
  assert.equal(db.pubs[0].error_code, 'ATTEMPT_INTERRUPTED');
  assert.equal(db.pubs[0].retryable, 0);
  await runPass(db, meta, minutes(1)); // reconciles against the Page
  assert.equal(db.pubs[0].error_code, 'OUTCOME_UNKNOWN');
  assert.equal(db.pubs[0].retryable, 0);
  await runPass(db, meta, minutes(120)); // never auto-retried
  assert.equal(meta.writes(), 0);
  assert.equal(db.posts[0].status, 'FAILED');
  const manual = await publishPost({ pool: db, userId: 'u1', postId: 'post1', retryFailedOnly: true, deps: asUser(meta, minutes(130)) });
  assert.equal(manual.results[0].status, 'PUBLISHED');
  assert.equal(meta.writes(), 1);
});

test('facebook interrupted attempt: a matching Page post is reconciled as PUBLISHED without sending again', async () => {
  const db = setup({ posts: [post({ status: 'PUBLISHING' })] });
  interruptedFb(db);
  const meta = makeMeta({ handler: (c) => (c.method === 'GET' && c.path.endsWith('/feed')
    ? { body: { data: [{ id: 'PAGE1_777', message: 'Hello world', created_time: minutes(-8).toISOString(), is_published: true, from: { id: 'PAGE1' } }, { id: 'PAGE1_old', message: 'Hello world', created_time: minutes(-5000).toISOString() }] } } : null) });
  await runPass(db, meta);
  await runPass(db, meta, minutes(1));
  assert.equal(db.pubs[0].status, 'PUBLISHED');
  assert.equal(db.pubs[0].external_post_id, 'PAGE1_777');
  assert.equal(db.posts[0].status, 'PUBLISHED');
  assert.equal(meta.writes(), 0);
});

test('facebook network loss on the write is AMBIGUOUS: not retried automatically, reconciled afterwards', async () => {
  const db = setup();
  const meta = makeMeta({ handler: (c) => (c.method === 'POST' ? { throw: true } : null) });
  await runPass(db, meta);
  assert.equal(db.pubs[0].error_code, 'ATTEMPT_AMBIGUOUS');
  assert.equal(db.pubs[0].retryable, 0);
  assert.equal(db.pubs[0].next_retry_at, null);
  await runPass(db, meta, minutes(60));
  assert.equal(meta.writes(), 1, 'only the original (lost) attempt was ever sent');
  assert.equal(db.pubs[0].error_code, 'OUTCOME_UNKNOWN');
});

/* ------------------------------ Instagram containers ------------------------------ */

const processingIg = (db, o = {}) => db.pubs.push({ id: 'p1', post_id: 'post1', user_id: 'u1', account_id: 'acc_ig1', platform: 'instagram', status: 'PROCESSING',
  container_id: 'CONT9', attempt_count: 1, last_attempt_at: minutes(-10), claimed_until: minutes(-5), retryable: 0, next_retry_at: null, created_at: new Date(), ...o });

test('instagram recovery: an idle PROCESSING container is reused (no new container) and published once FINISHED', async () => {
  const db = setup({ posts: [igPost({ status: 'PUBLISHING' })] });
  processingIg(db);
  const meta = makeMeta({ statusSeq: ['FINISHED'] });
  await runPass(db, meta);
  assert.equal(meta.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/media')).length, 0);
  assert.equal(meta.calls.filter((c) => c.path.endsWith('/media_publish')).length, 1);
  assert.equal(db.pubs[0].status, 'PUBLISHED');
  assert.equal(db.posts[0].status, 'PUBLISHED');
});

test('instagram container still IN_PROGRESS stays PROCESSING (post PUBLISHING) and is picked up again later', async () => {
  const db = setup({ posts: [igPost({ status: 'PUBLISHING' })] });
  processingIg(db);
  const meta = makeMeta({ statusSeq: ['IN_PROGRESS'] });
  await runPass(db, meta);
  assert.equal(db.pubs[0].status, 'PROCESSING');
  assert.equal(db.posts[0].status, 'PUBLISHING');
  assert.equal(meta.calls.filter((c) => c.path.endsWith('/media_publish')).length, 0);
  meta.state.statusSeq = ['FINISHED'];
  await runPass(db, meta, minutes(10));
  assert.equal(db.pubs[0].status, 'PUBLISHED');
});

test('instagram container ERROR never calls media_publish and never reports success', async () => {
  const db = setup({ posts: [igPost({ status: 'PUBLISHING' })] });
  processingIg(db);
  const meta = makeMeta({ statusSeq: ['ERROR'] });
  await runPass(db, meta);
  assert.equal(meta.calls.filter((c) => c.path.endsWith('/media_publish') && c.body.creation_id === 'CONT9').length, 0);
  assert.notEqual(db.pubs[0].status, 'PUBLISHED');
});

test('instagram container EXPIRED is not published; the old container is discarded', async () => {
  const db = setup({ posts: [igPost({ status: 'PUBLISHING' })] });
  processingIg(db);
  const meta = makeMeta({ handler: (c) => (c.method === 'GET' && c.path.includes('CONT9') && c.query.fields === 'status_code,status' ? { body: { status_code: 'EXPIRED' } } : null) });
  await runPass(db, meta);
  assert.equal(meta.calls.filter((c) => c.path.endsWith('/media_publish') && c.body.creation_id === 'CONT9').length, 0);
});

test('instagram interrupted mid-publish (stale PUBLISHING) is retried automatically and reuses the container', async () => {
  const db = setup({ posts: [igPost({ status: 'PUBLISHING' })] });
  processingIg(db, { status: 'PUBLISHING' });
  const meta = makeMeta({ statusSeq: ['FINISHED'] });
  await runPass(db, meta);
  assert.equal(meta.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/media')).length, 0);
  assert.equal(db.pubs[0].status, 'PUBLISHED');
});

/* ------------------------------ helpers / safety ------------------------------ */

test('extractTargetIds accepts maps with strings or arrays, plain arrays and JSON strings; ignores junk and de-duplicates', () => {
  assert.deepEqual(extractTargetIds({ facebook: 'a', instagram: ['b', 'a', 7, null] }), ['a', 'b']);
  assert.deepEqual(extractTargetIds(['x', 'y', 'x']), ['x', 'y']);
  assert.deepEqual(extractTargetIds('{"facebook":"a"}'), ['a']);
  assert.deepEqual(extractTargetIds('not json'), []);
  assert.deepEqual(extractTargetIds(null), []);
});

test('persistPostTargets keeps only the caller\'s own facebook/instagram accounts', async () => {
  const db = setup({ accounts: [fbPage(), igAcc(), fbPage({ id: 'acc_other', user_id: 'u2' }), fbPage({ id: 'acc_li', platform: 'linkedin' })] });
  await persistPostTargets(db, { postId: 'post1', userId: 'u1', targetAccountIds: { facebook: 'acc_fb1', instagram: 'acc_ig1', linkedin: 'acc_li' } });
  assert.deepEqual(JSON.parse(db.posts[0].target_accounts_json), { facebook: 'acc_fb1', instagram: 'acc_ig1' });
  await persistPostTargets(db, { postId: 'post1', userId: 'u1', targetAccountIds: { facebook: 'acc_other' } });
  assert.equal(db.posts[0].target_accounts_json, null, 'foreign account ids are dropped');
  db.posts[0].target_accounts_json = '{"facebook":"acc_fb1"}';
  await persistPostTargets(db, { postId: 'post1', userId: 'u1', targetAccountIds: undefined });
  assert.equal(db.posts[0].target_accounts_json, '{"facebook":"acc_fb1"}', 'undefined leaves the value untouched');
});

test('the pass does nothing before the migration is applied (no publications table)', async () => {
  const db = makeDb({ pubTable: false });
  db.posts.push(post());
  const out = await runAutoPublishPass({ pool: db, now: NOW, deps: deps(makeMeta()) });
  assert.equal(out.skipped, 'SCHEMA_NOT_READY');
});

test('no plaintext token appears in stored publication rows, results JSON or captured logs', async () => {
  const logs = [];
  const real = { w: console.warn, e: console.error, l: console.log };
  console.warn = (...a) => logs.push(a.join(' ')); console.error = (...a) => logs.push(a.join(' ')); console.log = (...a) => logs.push(a.join(' '));
  try {
    const db = setup();
    const meta = makeMeta({ handler: (c) => (c.method === 'POST' ? { status: 400, body: { error: { code: 4, message: `limit for ${PAGE_TOKEN}` } } } : null) });
    await runPass(db, meta);
    const blob = JSON.stringify([db.pubs, db.posts, logs]);
    assert.ok(!blob.includes(PAGE_TOKEN) && !blob.includes(IG_TOKEN));
  } finally { console.warn = real.w; console.error = real.e; console.log = real.l; }
});

/* ------------------------------ follow-ups: lifecycle, edits, reconciliation, reminders ------------------------------ */

const { resetPublicationsAfterEdit } = pub;
const bothPost = (o = {}) => post({ platforms_json: JSON.stringify(['facebook', 'instagram']), has_media: 1, attachment_id: 'att1',
  target_accounts_json: JSON.stringify({ facebook: 'acc_fb1', instagram: 'acc_ig1' }), ...o });

test('lifecycle: an account waiting for retry keeps the post PUBLISHING (not PARTIAL/FAILED); final outcome is PARTIAL', async () => {
  const db = setup({ posts: [bothPost()] });
  const meta = makeMeta({ handler: igMediaFail(2207052) });
  await runPass(db, meta);
  assert.equal(db.pubs.find((r) => r.platform === 'facebook').status, 'PUBLISHED');
  assert.equal(db.pubs.find((r) => r.platform === 'instagram').retryable, 1);
  assert.equal(db.posts[0].status, 'PUBLISHING');
  let t = NOW;
  for (let i = 0; i < MAX_AUTO_ATTEMPTS + 1; i += 1) {
    t = new Date(db.pubs.find((r) => r.platform === 'instagram').next_retry_at || t.getTime() + 3600_000);
    await runPass(db, meta, t);
  }
  assert.equal(db.posts[0].status, 'PARTIAL');
});

test('lifecycle: with auto-publishing disabled a retryable failure is FAILED/PARTIAL (needs a manual retry), never stuck PUBLISHING', async () => {
  process.env.SOCIAL_AUTO_PUBLISH_ENABLED = 'false';
  const db = setup({ posts: [bothPost()] });
  const meta = makeMeta({ handler: igMediaFail(2207052) });
  await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1', 'acc_ig1'], deps: asUser(meta, NOW) });
  assert.equal(db.posts[0].status, 'PARTIAL');
});

test('edit after failure: failed account is reset and published later; the already-published account is never re-sent', async () => {
  const db = setup({ posts: [bothPost()] });
  const meta = makeMeta({ handler: igMediaFail(2207026) });
  await runPass(db, meta);
  assert.equal(db.posts[0].status, 'PARTIAL');
  const fbBefore = { ...db.pubs.find((r) => r.platform === 'facebook') };
  db.posts[0].content = 'Edited caption';
  const out = await resetPublicationsAfterEdit({ pool: db, postId: 'post1', contentChanged: true, deps: { now: () => NOW } });
  assert.equal(out.reset, 1);
  const ig = db.pubs.find((r) => r.platform === 'instagram');
  assert.deepEqual([ig.status, ig.attempt_count, ig.retryable, ig.error_code, ig.container_id], ['PENDING', 0, 0, null, null]);
  assert.deepEqual(db.pubs.find((r) => r.platform === 'facebook'), fbBefore, 'published row untouched');
  assert.equal(db.posts[0].status, 'SCHEDULED');
  const ok = makeMeta();
  await runPass(db, ok, minutes(1));
  assert.equal(db.pubs.find((r) => r.platform === 'instagram').status, 'PUBLISHED');
  assert.equal(ok.calls.filter((c) => c.host === 'graph.facebook.com' && c.method === 'POST').length, 0, 'facebook not re-sent');
  assert.equal(db.posts[0].status, 'PUBLISHED');
});

test('reschedule into the future holds all automatic work (including retries) until the new time', async () => {
  const db = setup({ posts: [igPost()] });
  await runPass(db, makeMeta({ handler: igMediaFail(2207026) }));
  db.posts[0].scheduled_at_utc = mysql(minutes(120));
  await resetPublicationsAfterEdit({ pool: db, postId: 'post1', scheduleChanged: true, deps: { now: () => NOW } });
  const ok = makeMeta();
  await runPass(db, ok, minutes(60));
  assert.equal(ok.calls.length, 0);
  await runPass(db, ok, minutes(121));
  assert.equal(db.pubs[0].status, 'PUBLISHED');
});

test('edit protections: Facebook unknown outcome survives a schedule-only edit, is reset on a content edit; active claims and removed targets handled', async () => {
  const db = setup({ posts: [post()] });
  db.pubs.push({ id: 'p1', post_id: 'post1', user_id: 'u1', account_id: 'acc_fb1', platform: 'facebook', status: 'FAILED', error_code: 'OUTCOME_UNKNOWN',
    retryable: 0, attempt_count: 1, claimed_until: null, next_retry_at: null, created_at: new Date() });
  db.posts[0].status = 'FAILED';
  let out = await resetPublicationsAfterEdit({ pool: db, postId: 'post1', scheduleChanged: true, deps: { now: () => NOW } });
  assert.deepEqual([out.reset, out.protectedAmbiguous, db.pubs[0].status], [0, 1, 'FAILED']);
  out = await resetPublicationsAfterEdit({ pool: db, postId: 'post1', contentChanged: true, deps: { now: () => NOW } });
  assert.deepEqual([out.reset, db.pubs[0].status], [1, 'PENDING']);
  db.pubs[0].status = 'PUBLISHING'; db.pubs[0].claimed_until = minutes(3);
  out = await resetPublicationsAfterEdit({ pool: db, postId: 'post1', contentChanged: true, deps: { now: () => NOW } });
  assert.deepEqual([out.reset, db.pubs[0].status], [0, 'PUBLISHING']);
  db.pubs[0].status = 'FAILED'; db.pubs[0].claimed_until = null; db.pubs[0].error_code = 'X';
  db.posts[0].target_accounts_json = JSON.stringify({ facebook: 'acc_other' });
  out = await resetPublicationsAfterEdit({ pool: db, postId: 'post1', targetsChanged: true, deps: { now: () => NOW } });
  assert.deepEqual([out.removed, db.pubs[0].error_code, db.pubs[0].retryable], [1, 'TARGET_REMOVED', 0]);
});

test('reconciliation reads /{page}/feed, ignores unpublished and foreign-authored posts, and never resends', async () => {
  const db = setup({ posts: [post({ status: 'PUBLISHING' })] });
  interruptedFb(db);
  const t = minutes(-8).toISOString();
  const meta = makeMeta({ handler: (c) => (c.method === 'GET' && c.path.endsWith('/feed')
    ? { body: { data: [{ id: 'A', message: 'Hello world', created_time: t, is_published: false, from: { id: 'PAGE1' } }, { id: 'B', message: 'Hello world', created_time: t, is_published: true, from: { id: 'VISITOR' } }] } } : null) });
  await runPass(db, meta);
  await runPass(db, meta, minutes(1));
  const gets = meta.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/feed'));
  assert.equal(gets.length, 1);
  assert.match(gets[0].query.fields, /is_published/);
  assert.equal(db.pubs[0].error_code, 'OUTCOME_UNKNOWN');
  assert.equal(meta.writes(), 0);
});

test('reconciliation that cannot read the feed (permission error) is recorded once, stays protected, and is not polled again', async () => {
  const db = setup({ posts: [post({ status: 'PUBLISHING' })] });
  interruptedFb(db);
  const meta = makeMeta({ handler: (c) => (c.method === 'GET' && c.path.endsWith('/feed') ? { status: 403, body: { error: { code: 10, message: 'perm' } } } : null) });
  await runPass(db, meta);
  await runPass(db, meta, minutes(1));
  await runPass(db, meta, minutes(100));
  assert.equal(meta.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/feed')).length, 1);
  assert.equal(db.pubs[0].error_code, 'OUTCOME_UNKNOWN');
  assert.equal(db.pubs[0].retryable, 0);
  assert.equal(meta.writes(), 0);
});

test('reminders: auto-managed posts never say "publish manually"; manual posts keep the old wording', async () => {
  const c = { title: 'Launch', dateStr: '2030-06-15', timeStr: '09:00', tz: 'UTC' };
  for (const kind of ['REMINDER_24H', 'DUE_TIME', 'OVERDUE']) {
    const auto = sched.reminderCopy(kind, { ...c, auto: true });
    assert.doesNotMatch(`${auto.title} ${auto.message}`, /manual/i, kind);
    assert.match(sched.reminderCopy(kind, { ...c, auto: false }).message, /manual/i, kind);
  }
  const db = setup({ posts: [post({ id: 'a' }), post({ id: 'b', target_accounts_json: null }), post({ id: 'c', approval_status: 'DRAFT' })] });
  assert.deepEqual([...await sched.loadAutoManagedPostIds(db)], ['a']);
  process.env.SOCIAL_AUTO_PUBLISH_ENABLED = 'false';
  assert.equal((await sched.loadAutoManagedPostIds(db)).size, 0, 'kill switch off -> reminders stay manual');
});

/* ------------------------------ REM-02: orphaned publication rows (account deleted -> account_id NULL) ------------------------------ */

test('orphaned rows (account deleted, account_id NULL) never keep a post PUBLISHING and are never scanned', async () => {
  const db = setup({ posts: [bothPost()] });
  const meta = makeMeta();
  await runPass(db, meta);
  assert.equal(db.posts[0].status, 'PUBLISHED');
  // the Instagram account is later deleted and a new failed/retryable row exists for it with the FK nulled
  const ig = db.pubs.find((r) => r.platform === 'instagram');
  Object.assign(ig, { account_id: null, status: 'FAILED', retryable: 1, attempt_count: 1, next_retry_at: minutes(-1), error_code: 'RATE_LIMITED' });
  db.posts[0].status = 'PUBLISHING';
  const before = meta.calls.length;
  const out = await runPass(db, meta, minutes(5));
  assert.equal(meta.calls.length, before, 'orphans are never sent');
  assert.equal(out.retried, 0, 'orphans are not selected as retry work');
  await pub.resyncPost({ pool: db, postId: 'post1', deps: { now: () => minutes(5) } });
  assert.equal(db.posts[0].status, 'PUBLISHED', 'the remaining healthy account decides the post status');
});

test('an orphaned ambiguous Facebook row is not re-scanned by reconciliation every tick', async () => {
  const db = setup({ posts: [post({ status: 'PUBLISHING' })] });
  db.pubs.push({ id: 'p1', post_id: 'post1', user_id: 'u1', account_id: null, platform: 'facebook', status: 'FAILED', error_code: 'ATTEMPT_AMBIGUOUS',
    retryable: 0, attempt_count: 1, last_attempt_at: minutes(-5), claimed_until: null, next_retry_at: null, created_at: new Date() });
  const meta = makeMeta();
  const out = await runPass(db, meta);
  assert.equal(out.reconciled, 0);
  assert.equal(meta.calls.length, 0);
});
