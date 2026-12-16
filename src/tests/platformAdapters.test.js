// Platform adapter architecture tests (registry, Facebook adapter, Instagram adapter, engine integration).
// SAFETY: no database or network. DATABASE_URL is forced to an unreachable dummy BEFORE imports; the DB is the in-memory fake
// and Meta is a scripted fetch stub. These verify LOGIC against MOCKS only; they are NOT proof of real Meta publishing.
process.env.DATABASE_URL = 'mysql://nobody:nopass@127.0.0.1:1/none_test_only';
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = 'test-only-key-0123456789abcdef0123';
process.env.JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef0123456789';
process.env.BACKEND_PUBLIC_URL = 'https://api.example.test';

import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { encryptToken } = await import('../services/social/tokenCrypto.js');
const { resetMetaSchemaCapabilityCache } = await import('../services/social/metaAccountService.js');
const { makeDb } = await import('./helpers/fakePublishingDb.js');
const registry = await import('../services/social/platformAdapterRegistry.js');
const { facebookAdapter } = await import('../services/social/facebookAdapter.js');
const { instagramAdapter } = await import('../services/social/instagramAdapter.js');
const { PublishError } = await import('../services/social/publishErrors.js');
const pub = await import('../services/social/socialPublisherService.js');
const { runAutoPublishPass } = await import('../services/social/socialAutoPublisher.js');

const { publishPost, resetPublishingCapabilityCache } = pub;
const NOW = new Date('2030-06-15T16:00:00Z');
const minutes = (n) => new Date(NOW.getTime() + n * 60000);
const mysql = (d) => `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)}`;
const TOKEN = 'TOKEN_PLAINTEXT_ZZZZZZZZZZZZ';

const fbPageAcc = (o = {}) => ({ id: 'acc_fb1', user_id: 'u1', platform: 'facebook', platform_account_id: 'PAGE1', account_type: 'FB_PAGE', account_name: 'Page', oauth_connected: 1, status: 'CONNECTED', publish_ready: 1, access_token_encrypted: encryptToken(TOKEN), token_expires_at: null, readiness_checked_at: NOW, readiness_json: '{}', ...o });
const igAcc = (o = {}) => ({ id: 'acc_ig1', user_id: 'u1', platform: 'instagram', platform_account_id: 'IG1', account_type: 'IG_BUSINESS', account_name: '@b', oauth_connected: 1, status: 'CONNECTED', publish_ready: 1, access_token_encrypted: encryptToken(TOKEN), token_expires_at: new Date('2031-01-01'), readiness_checked_at: NOW, readiness_json: '{}', ...o });
const post = (o = {}) => ({ id: 'post1', user_id: 'u1', assigned_creator_id: 'u1', approval_status: 'APPROVED', status: 'SCHEDULED', cancelled_at: null, platform: 'facebook', platforms_json: JSON.stringify(['facebook']), title: 'T', content: 'Hello', has_media: 0, attachment_id: null, media_url: null, scheduled_at_utc: mysql(minutes(-60)), timezone: 'UTC', target_accounts_json: JSON.stringify({ facebook: 'acc_fb1' }), ...o });

function makeFetch(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = { host: u.host, path: u.pathname, method: init.method || 'GET', query: Object.fromEntries(u.searchParams), body: init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {} };
    calls.push(call);
    const r = handler(call) || {};
    if (r.throw) throw new Error('ECONNRESET');
    const status = r.status || 200;
    return { ok: status < 400, status, json: async () => r.body ?? {} };
  };
  return { fetch, calls };
}
const mediaUrl = () => 'https://api.example.test/api/public/media/tok/file.jpg';
const IMG = { kind: 'image', mime: 'image/jpeg', size: 1000, attachmentId: 'att1' };
const VID = { kind: 'video', mime: 'video/mp4', size: 5000, attachmentId: 'att2' };
const NONE = { kind: 'none', mime: null, size: 0, attachmentId: null };
const baseDeps = (extra = {}) => ({ sleep: async () => {}, pollIntervalMs: 1, pollBudgetMs: 3, now: () => NOW, ...extra });

let saved;
beforeEach(() => { saved = { ...process.env }; resetMetaSchemaCapabilityCache(); resetPublishingCapabilityCache(); });
afterEach(() => { process.env = saved; registry.unregisterPlatformAdapter('linkedin_test'); });

/* ------------------------------ registry ------------------------------ */

test('registry resolves Facebook and Instagram adapters (case-insensitive) and lists supported platforms', () => {
  assert.equal(registry.getPlatformAdapter('facebook'), facebookAdapter);
  assert.equal(registry.getPlatformAdapter('INSTAGRAM'), instagramAdapter);
  assert.deepEqual(registry.supportedPlatforms().sort(), ['facebook', 'instagram']);
  assert.equal(registry.hasPlatformAdapter('facebook'), true);
  assert.equal(registry.getPlatformAdapter('linkedin'), null);
});

test('both built-in adapters satisfy the documented contract', () => {
  assert.deepEqual(registry.validateAdapter(facebookAdapter), []);
  assert.deepEqual(registry.validateAdapter(instagramAdapter), []);
  assert.equal(facebookAdapter.interruptedAttemptPolicy, 'protect');
  assert.equal(instagramAdapter.interruptedAttemptPolicy, 'retry');
});

test('unsupported platform: requirePlatformAdapter throws PLATFORM_UNSUPPORTED naming the supported list', () => {
  assert.throws(() => registry.requirePlatformAdapter('tiktok'), (e) => e instanceof PublishError && e.code === 'PLATFORM_UNSUPPORTED' && /facebook/.test(e.safeMessage));
  assert.throws(() => registry.requirePlatformAdapter(undefined), { code: 'PLATFORM_UNSUPPORTED' });
});

test('registration rejects invalid adapters and duplicates; replace is explicit', () => {
  assert.throws(() => registry.registerPlatformAdapter({ platform: 'Bad Name' }), /Invalid platform adapter/);
  assert.throws(() => registry.registerPlatformAdapter({ ...facebookAdapter, publish: undefined, platform: 'linkedin_test' }), /publish\(\) is required/);
  assert.throws(() => registry.registerPlatformAdapter({ ...facebookAdapter, supportsPolling: true, platform: 'linkedin_test' }), /pollStatus/);
  assert.throws(() => registry.registerPlatformAdapter(facebookAdapter), /already registered/);
  assert.doesNotThrow(() => registry.registerPlatformAdapter(facebookAdapter, { replace: true }));
});

test('policy queries and SQL lists come from the adapters (no hardcoded platform names in the engine)', () => {
  assert.deepEqual(registry.platformsWhere((a) => a.interruptedAttemptPolicy === 'retry'), ['instagram']);
  assert.deepEqual(registry.platformsWhere((a) => a.supportsReconcile), ['facebook']);
  assert.equal(registry.sqlPlatformList(['facebook']), "'facebook'");
  assert.equal(registry.sqlPlatformList(["x'; DROP TABLE y;--"]), "''", 'unsafe ids can never reach SQL');
  assert.equal(pub.reconcilablePlatformsSql(), "'facebook'");
});

/* ------------------------------ Facebook adapter ------------------------------ */

test('facebook adapter: account readiness accepts only a Page with an id', () => {
  assert.doesNotThrow(() => facebookAdapter.validateAccountReadiness(fbPageAcc()));
  assert.throws(() => facebookAdapter.validateAccountReadiness(fbPageAcc({ account_type: 'FB_USER' })), { code: 'ACCOUNT_NOT_PUBLISHABLE' });
  assert.throws(() => facebookAdapter.validateAccountReadiness(fbPageAcc({ platform_account_id: null })), { code: 'ACCOUNT_NOT_PUBLISHABLE' });
});

test('facebook adapter: content validation (text, JPEG/PNG/GIF, size, video types)', () => {
  const ok = (media, caption = 'hi') => facebookAdapter.validateContent({ media, caption });
  assert.doesNotThrow(() => ok(NONE));
  assert.throws(() => ok(NONE, ''), { code: 'POST_EMPTY' });
  assert.doesNotThrow(() => ok({ ...IMG, mime: 'image/png' }));
  assert.throws(() => ok({ ...IMG, mime: 'image/webp' }), { code: 'MEDIA_INVALID' });
  assert.throws(() => ok({ ...IMG, size: 11 * 1024 * 1024 }), { code: 'MEDIA_INVALID' });
  assert.doesNotThrow(() => ok(VID));
  assert.throws(() => ok({ ...VID, mime: 'video/webm' }), { code: 'MEDIA_INVALID' });
});

test('facebook adapter: publish text / photo / video use the Page token and the right edge', async () => {
  const f = makeFetch((c) => (c.path.endsWith('/photos') ? { body: { id: 'P1', post_id: 'PAGE1_9' } } : c.path.endsWith('/videos') ? { body: { id: 'V1' } } : { body: { id: 'PAGE1_1' } }));
  const ctx = (media) => ({ account: fbPageAcc(), token: TOKEN, caption: 'Hello', media, post: { title: 'T' }, mediaUrl, deps: baseDeps({ fetch: f.fetch }) });
  assert.deepEqual(await facebookAdapter.publish(ctx(NONE)), { published: true, externalId: 'PAGE1_1', url: 'https://www.facebook.com/PAGE1_1' });
  assert.equal((await facebookAdapter.publish(ctx(IMG))).externalId, 'PAGE1_9');
  assert.equal((await facebookAdapter.publish(ctx(VID))).externalId, 'V1');
  assert.deepEqual(f.calls.map((c) => c.path.split('/').pop()), ['feed', 'photos', 'videos']);
  assert.ok(f.calls.every((c) => c.host === 'graph.facebook.com' && c.body.access_token === TOKEN && !JSON.stringify(c.query).includes(TOKEN)));
});

test('facebook adapter: failures are typed; a lost write or an id-less response is flagged ambiguous', async () => {
  const ctx = (fetch) => ({ account: fbPageAcc(), token: TOKEN, caption: 'Hello', media: NONE, post: {}, mediaUrl, deps: baseDeps({ fetch }) });
  await assert.rejects(facebookAdapter.publish(ctx(makeFetch(() => ({ status: 400, body: { error: { code: 200, message: 'perm' } } })).fetch)), (e) => e.code === 'PERMISSION_DENIED' && !e.ambiguous);
  await assert.rejects(facebookAdapter.publish(ctx(makeFetch(() => ({ throw: true })).fetch)), (e) => e.code === 'META_UNREACHABLE' && e.ambiguous === true);
  await assert.rejects(facebookAdapter.publish(ctx(makeFetch(() => ({ body: {} })).fetch)), (e) => e.code === 'META_INVALID_RESPONSE' && e.ambiguous === true);
  await assert.rejects(facebookAdapter.publish({ ...ctx(makeFetch(() => ({})).fetch), account: fbPageAcc({ account_type: 'FB_USER' }) }), { code: 'ACCOUNT_NOT_PUBLISHABLE' });
});

test('facebook adapter: reconcile matches only published, Page-authored, same-text posts inside the window', async () => {
  const t = (m) => minutes(m).toISOString();
  const data = [
    { id: 'unpub', message: 'Hello', created_time: t(-5), is_published: false },
    { id: 'visitor', message: 'Hello', created_time: t(-5), is_published: true, from: { id: 'SOMEONE' } },
    { id: 'old', message: 'Hello', created_time: t(-500), is_published: true, from: { id: 'PAGE1' } },
    { id: 'other', message: 'Different', created_time: t(-5), is_published: true, from: { id: 'PAGE1' } },
    { id: 'hit', message: 'Hello', created_time: t(-5), is_published: true, from: { id: 'PAGE1' } }
  ];
  const f = makeFetch(() => ({ body: { data } }));
  const window = { sinceMs: minutes(-12).getTime(), untilMs: minutes(3).getTime() };
  const found = await facebookAdapter.reconcile({ account: fbPageAcc(), token: TOKEN, caption: 'Hello', window, deps: baseDeps({ fetch: f.fetch }) });
  assert.equal(found.externalId, 'hit');
  assert.match(f.calls[0].query.fields, /is_published/);
  const none = await facebookAdapter.reconcile({ account: fbPageAcc(), token: TOKEN, caption: 'Nope', window, deps: baseDeps({ fetch: f.fetch }) });
  assert.equal(none, null);
  await assert.rejects(facebookAdapter.reconcile({ account: fbPageAcc(), token: TOKEN, caption: 'Hello', window, deps: baseDeps({ fetch: makeFetch(() => ({ status: 403, body: { error: { code: 10, message: 'x' } } })).fetch }) }));
});

/* ------------------------------ Instagram adapter ------------------------------ */

test('instagram adapter: account readiness accepts Business/Creator with an id only', () => {
  assert.doesNotThrow(() => instagramAdapter.validateAccountReadiness(igAcc()));
  assert.doesNotThrow(() => instagramAdapter.validateAccountReadiness(igAcc({ account_type: 'IG_CREATOR' })));
  assert.throws(() => instagramAdapter.validateAccountReadiness(igAcc({ account_type: 'IG_UNSUPPORTED' })), { code: 'ACCOUNT_NOT_PUBLISHABLE' });
  assert.throws(() => instagramAdapter.validateAccountReadiness(igAcc({ platform_account_id: '' })), { code: 'ACCOUNT_NOT_PUBLISHABLE' });
});

test('instagram adapter: content validation (media required, JPEG only, caption/size limits, video types)', () => {
  const v = (media, caption = 'hi') => instagramAdapter.validateContent({ media, caption });
  assert.throws(() => v(NONE), { code: 'MEDIA_REQUIRED' });
  assert.doesNotThrow(() => v(IMG));
  assert.throws(() => v({ ...IMG, mime: 'image/png' }), { code: 'MEDIA_INVALID' });
  assert.throws(() => v({ ...IMG, size: 9 * 1024 * 1024 }), { code: 'MEDIA_INVALID' });
  assert.throws(() => v(IMG, 'x'.repeat(2201)), { code: 'CAPTION_INVALID' });
  assert.doesNotThrow(() => v(VID));
  assert.throws(() => v({ ...VID, size: 301 * 1024 * 1024 }), { code: 'MEDIA_INVALID' });
});

test('instagram adapter: container -> FINISHED -> media_publish; container creation alone is never success', async () => {
  const f = makeFetch((c) => {
    if (c.method === 'POST' && c.path.endsWith('/media')) return { body: { id: 'CONT1' } };
    if (c.method === 'POST' && c.path.endsWith('/media_publish')) return { body: { id: 'MEDIA1' } };
    if (c.query.fields === 'status_code,status') return { body: { status_code: 'FINISHED' } };
    if (c.query.fields === 'permalink') return { body: { permalink: 'https://www.instagram.com/p/X/' } };
    return null;
  });
  const saw = [];
  const out = await instagramAdapter.publish({ account: igAcc(), token: TOKEN, caption: 'c', media: IMG, row: {}, onContainer: async (id) => saw.push(id), mediaUrl, deps: baseDeps({ fetch: f.fetch }) });
  assert.deepEqual(out, { published: true, externalId: 'MEDIA1', url: 'https://www.instagram.com/p/X/' });
  assert.deepEqual(saw, ['CONT1']);

  const slow = makeFetch((c) => (c.method === 'POST' && c.path.endsWith('/media') ? { body: { id: 'CONT2' } } : c.query.fields === 'status_code,status' ? { body: { status_code: 'IN_PROGRESS' } } : null));
  const pending = await instagramAdapter.publish({ account: igAcc(), token: TOKEN, caption: 'c', media: IMG, row: {}, mediaUrl, deps: baseDeps({ fetch: slow.fetch }) });
  assert.deepEqual(pending, { processing: true, containerId: 'CONT2' });
  assert.equal(slow.calls.filter((c) => c.path.endsWith('/media_publish')).length, 0);
});

test('instagram adapter: pollStatus reuses the container without creating a new one and handles ERROR / EXPIRED', async () => {
  const statusOf = (code) => makeFetch((c) => (c.query.fields === 'status_code,status' ? { body: { status_code: code } } : c.method === 'POST' && c.path.endsWith('/media') ? { body: { id: 'NEW' } } : c.path.endsWith('/media_publish') ? { body: { id: 'M' } } : null));
  const ctx = (f) => ({ account: igAcc(), token: TOKEN, caption: 'c', media: IMG, row: { container_id: 'CONT9' }, mediaUrl, deps: baseDeps({ fetch: f.fetch }) });
  let f = statusOf('FINISHED');
  assert.equal((await instagramAdapter.pollStatus(ctx(f))).externalId, 'M');
  assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/media')).length, 0);
  f = statusOf('IN_PROGRESS');
  assert.deepEqual(await instagramAdapter.pollStatus(ctx(f)), { processing: true, containerId: 'CONT9' });
  f = statusOf('ERROR');
  await assert.rejects(instagramAdapter.pollStatus(ctx(f)), { code: 'MEDIA_PROCESSING_FAILED', retryable: false });
  f = statusOf('EXPIRED');
  await assert.rejects(instagramAdapter.pollStatus(ctx(f)), { code: 'CONTAINER_EXPIRED', retryable: true }); // stub reports EXPIRED for every container
  assert.equal(f.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/media')).length, 1, 'the expired container was discarded and replaced');
  f = statusOf('PUBLISHED');
  assert.equal((await instagramAdapter.pollStatus(ctx(f))).note, 'ALREADY_PUBLISHED');
});

/* ------------------------------ engine integration through the registry ------------------------------ */

function fakePlatform(overrides = {}) {
  const calls = [];
  const adapter = {
    platform: 'linkedin_test', label: 'LinkedIn (test double)', publishableAccountTypes: ['LI_ORG'],
    interruptedAttemptPolicy: 'protect', ambiguousWritePolicy: 'protect', ambiguousMessage: 'LinkedIn outcome unclear.',
    supportsPolling: false, supportsReconcile: true,
    reconcileMessages: { notFound: 'LI: nothing found.', unverified: 'LI: cannot verify.' },
    validateAccountReadiness: (a) => { if (a.account_type !== 'LI_ORG') throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'Needs an organization.'); },
    validateContent: ({ caption }) => { if (caption.length > 3000) throw new PublishError('CAPTION_INVALID', 'Too long.'); },
    publish: async (ctx) => { calls.push(['publish', ctx.caption]); return { published: true, externalId: 'urn:li:share:1', url: 'https://linkedin.example/1' }; },
    reconcile: async () => { calls.push(['reconcile']); return null; },
    ...overrides
  };
  return { adapter, calls };
}
const liAcc = (o = {}) => ({ id: 'acc_li1', user_id: 'u1', platform: 'linkedin_test', platform_account_id: 'ORG1', account_type: 'LI_ORG', account_name: 'Org', oauth_connected: 1, status: 'CONNECTED', publish_ready: 1, access_token_encrypted: encryptToken(TOKEN), token_expires_at: null, readiness_checked_at: NOW, readiness_json: '{}', ...o });
const liPost = (o = {}) => post({ platform: 'linkedin_test', platforms_json: JSON.stringify(['linkedin_test']), target_accounts_json: JSON.stringify({ linkedin_test: 'acc_li1' }), ...o });
function engineDb(posts, accounts) {
  const db = makeDb(); db.posts.push(...posts); db.accounts.push(...accounts); return db;
}

test('extensibility: a newly registered platform publishes through the unchanged engine (claims, persistence, status)', async () => {
  const { adapter, calls } = fakePlatform();
  registry.registerPlatformAdapter(adapter);
  const db = engineDb([liPost()], [liAcc()]);
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_li1'], deps: baseDeps() });
  assert.equal(out.results[0].status, 'PUBLISHED');
  assert.equal(out.results[0].externalPostId, 'urn:li:share:1');
  assert.equal(db.posts[0].status, 'PUBLISHED');
  assert.deepEqual(calls, [['publish', 'Hello']]);
  await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_li1'], deps: baseDeps() });
  assert.equal(calls.length, 1, 'idempotent: never re-sent');
});

test('engine delegates readiness and content rules to the adapter (typed, permanent failures)', async () => {
  const { adapter, calls } = fakePlatform();
  registry.registerPlatformAdapter(adapter);
  let db = engineDb([liPost()], [liAcc({ account_type: 'LI_PERSON' })]);
  let out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_li1'], deps: baseDeps() });
  assert.equal(out.results[0].errorCode, 'ACCOUNT_NOT_PUBLISHABLE');
  assert.equal(out.results[0].retryable, false);
  db = engineDb([liPost({ content: 'x'.repeat(3001) })], [liAcc()]);
  out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_li1'], deps: baseDeps() });
  assert.equal(out.results[0].errorCode, 'CAPTION_INVALID');
  assert.equal(calls.length, 0);
});

test('engine applies the adapter ambiguity policy: protect -> ATTEMPT_AMBIGUOUS (not retryable); retry -> keeps normal backoff', async () => {
  const lost = () => { throw Object.assign(new PublishError('META_UNREACHABLE', 'net', { retryable: true }), { ambiguous: true }); };
  registry.registerPlatformAdapter(fakePlatform({ publish: lost }).adapter);
  let db = engineDb([liPost()], [liAcc()]);
  let out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_li1'], deps: baseDeps() });
  assert.equal(out.results[0].errorCode, 'ATTEMPT_AMBIGUOUS');
  assert.equal(out.results[0].retryable, false);
  assert.match(db.pubs[0].error_message, /LinkedIn outcome unclear/);

  registry.registerPlatformAdapter(fakePlatform({ publish: lost, ambiguousWritePolicy: 'retry' }).adapter, { replace: true });
  db = engineDb([liPost()], [liAcc()]);
  out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_li1'], deps: baseDeps() });
  assert.equal(out.results[0].errorCode, 'META_UNREACHABLE');
  assert.equal(out.results[0].retryable, true);
  assert.ok(db.pubs[0].next_retry_at);
});

test('engine routes reconciliation to the adapter; the auto-publisher scans only reconcilable platforms', async () => {
  const { adapter, calls } = fakePlatform();
  registry.registerPlatformAdapter(adapter);
  process.env.SOCIAL_AUTO_PUBLISH_ENABLED = 'true';
  const db = engineDb([liPost({ status: 'PUBLISHING' })], [liAcc()]);
  db.pubs.push({ id: 'p1', post_id: 'post1', user_id: 'u1', account_id: 'acc_li1', platform: 'linkedin_test', status: 'FAILED', error_code: 'ATTEMPT_AMBIGUOUS',
    retryable: 0, attempt_count: 1, last_attempt_at: minutes(-5), claimed_until: null, next_retry_at: null, created_at: new Date() });
  await runAutoPublishPass({ pool: db, now: NOW, deps: baseDeps() });
  assert.deepEqual(calls, [['reconcile']]);
  assert.equal(db.pubs[0].error_code, 'OUTCOME_UNKNOWN');
  assert.equal(db.pubs[0].error_message, 'LI: nothing found.');
  assert.equal(db.pubs[0].retryable, 0);
});

test('unsupported platform in the engine fails the account permanently without any provider call', async () => {
  const db = engineDb([post({ platform: 'tiktok', platforms_json: JSON.stringify(['tiktok']) })], [fbPageAcc({ id: 'acc_tt', platform: 'tiktok', account_type: 'TT' })]);
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_tt'], deps: baseDeps() });
  assert.equal(out.results[0].status, 'FAILED');
  assert.equal(out.results[0].errorCode, 'PLATFORM_UNSUPPORTED');
  assert.equal(out.results[0].retryable, false);
});

test('no plaintext token reaches stored rows or the provider-facing error text through the adapter path', async () => {
  const f = makeFetch(() => ({ status: 400, body: { error: { code: 100, message: `bad token ${TOKEN}` } } }));
  const db = engineDb([post()], [fbPageAcc()]);
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: baseDeps({ fetch: f.fetch }) });
  assert.equal(out.results[0].status, 'FAILED');
  assert.ok(!JSON.stringify([db.pubs, db.posts, out]).includes(TOKEN));
});
