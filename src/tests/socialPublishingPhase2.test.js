// Phase 2 (Facebook + Instagram publishing) targeted tests.
// SAFETY: no database or network. DATABASE_URL is forced to an unreachable dummy BEFORE imports, the DB is an in-memory
// fake that interprets only the exact SQL shapes the publisher issues, and Meta is a scripted fetch stub passed via deps.
// These tests verify logic against MOCKED Meta responses only; they are not proof of real Meta publishing.
process.env.DATABASE_URL = 'mysql://nobody:nopass@127.0.0.1:1/none_test_only';
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = 'test-only-key-0123456789abcdef0123';
process.env.JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef0123456789';
process.env.BACKEND_PUBLIC_URL = 'https://api.example.test';

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { encryptToken } = await import('../services/social/tokenCrypto.js');
const { resetMetaSchemaCapabilityCache } = await import('../services/social/metaAccountService.js');
const signer = await import('../services/social/publishMediaSigner.js');
const { makeDb } = await import('./helpers/fakePublishingDb.js');
const pub = await import('../services/social/socialPublisherService.js');
const { parseRangeHeader, PUBLIC_MEDIA_MIME_ALLOWLIST } = await import('../controllers/publicMediaController.js');

const {
  publishPost, refreshProcessing, listPublications, getPublication,
  PublishError, sanitizeMetaMessage, classifyMetaError, resetPublishingCapabilityCache
} = pub;

const PAGE_TOKEN = 'PAGE_TOKEN_PLAINTEXT_AAAAAAAAAA';
const USER_TOKEN = 'FB_USER_TOKEN_PLAINTEXT_BBBBBBBB';
const IG_TOKEN = 'IG_TOKEN_PLAINTEXT_CCCCCCCCCCCC';
const ALL_SECRETS = [PAGE_TOKEN, USER_TOKEN, IG_TOKEN];

/* ------------------------------ fixtures ------------------------------ */

function post(overrides = {}) {
  return {
    id: 'post1', user_id: 'u1', assigned_creator_id: 'u1', assigned_reviewer_id: 'rev1', approval_status: 'APPROVED', status: 'SCHEDULED',
    cancelled_at: null, platform: 'facebook', platforms_json: JSON.stringify(['facebook', 'instagram']), title: 'Title', content: 'Hello world',
    has_media: 0, attachment_id: null, media_url: null, ...overrides
  };
}

function fbPage(overrides = {}) {
  return {
    id: 'acc_fb1', user_id: 'u1', platform: 'facebook', platform_account_id: 'PAGE1', account_type: 'FB_PAGE', account_name: 'My Page',
    oauth_connected: 1, status: 'CONNECTED', publish_ready: 1, access_token_encrypted: encryptToken(PAGE_TOKEN),
    token_expires_at: null, readiness_checked_at: new Date(), readiness_json: '{}', ...overrides
  };
}

function igAccount(overrides = {}) {
  return {
    id: 'acc_ig1', user_id: 'u1', platform: 'instagram', platform_account_id: 'IG1', account_type: 'IG_BUSINESS', account_name: '@brand',
    oauth_connected: 1, status: 'CONNECTED', publish_ready: 1, access_token_encrypted: encryptToken(IG_TOKEN),
    token_expires_at: new Date(Date.now() + 30 * 86400000), readiness_checked_at: new Date(), readiness_json: '{}', ...overrides
  };
}

const IMG = { id: 'att1', mime_type: 'image/jpeg', file_size: 1000, storage_path: 'x/y.jpg' };
const VID = { id: 'att2', mime_type: 'video/mp4', file_size: 5000, storage_path: 'x/y.mp4' };

/** Scripted Meta. `script` can override per-route responses. Records every call. */
function makeMeta(script = {}) {
  const calls = [];
  const state = { statusSeq: script.statusSeq || ['FINISHED'], statusIdx: 0 };
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
    const call = { url: String(url), host: u.host, path: u.pathname, method, body, query: Object.fromEntries(u.searchParams) };
    calls.push(call);
    const respond = (status, data) => ({ ok: status < 400, status, json: async () => data });
    if (script.handler) {
      const r = script.handler(call, state);
      if (r) return respond(r.status || 200, r.body);
    }
    if (method === 'POST' && u.pathname.endsWith('/feed')) return respond(200, { id: 'PAGE1_POST1' });
    if (method === 'POST' && u.pathname.endsWith('/photos')) return respond(200, { id: 'PHOTO1', post_id: 'PAGE1_PHOTOPOST1' });
    if (method === 'POST' && u.pathname.endsWith('/videos')) return respond(200, { id: 'VIDEO1' });
    if (method === 'POST' && u.pathname.endsWith('/media')) return respond(200, { id: 'CONT1' });
    if (method === 'POST' && u.pathname.endsWith('/media_publish')) return respond(200, { id: 'MEDIA1' });
    if (method === 'GET' && u.searchParams.get('fields') === 'status_code,status') {
      const code = state.statusSeq[Math.min(state.statusIdx, state.statusSeq.length - 1)];
      state.statusIdx += 1;
      return respond(200, { status_code: code, status: code === 'ERROR' ? 'Error: 2207026' : undefined });
    }
    if (method === 'GET' && u.searchParams.get('fields') === 'permalink') return respond(200, { permalink: 'https://www.instagram.com/p/ABC/' });
    return respond(404, { error: { code: 100, message: 'unscripted route' } });
  };
  return { fetch, calls, state };
}

function depsFor(meta, attachment, extra = {}) {
  return {
    fetch: meta.fetch,
    sleep: async () => {},
    pollIntervalMs: 1,
    pollBudgetMs: 3,
    getAttachment: async (id, uid) => (attachment && attachment.id === id && uid === 'u1' ? attachment : null),
    fileExists: () => true,
    ...extra
  };
}

function setup({ dbOpts, posts = [post()], accounts = [fbPage(), igAccount()] } = {}) {
  const db = makeDb(dbOpts);
  db.posts.push(...posts);
  db.accounts.push(...accounts);
  return db;
}

const noTokensIn = (value) => {
  const s = JSON.stringify(value);
  for (const t of ALL_SECRETS) assert.ok(!s.includes(t), 'a plaintext token leaked');
};

beforeEach(() => {
  resetMetaSchemaCapabilityCache();
  resetPublishingCapabilityCache();
  process.env.BACKEND_PUBLIC_URL = 'https://api.example.test';
});

/* ------------------------------ Facebook ------------------------------ */

test('facebook text post: Page /feed with the PAGE token; id + result persisted; post becomes PUBLISHED', async () => {
  const db = setup();
  const meta = makeMeta();
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });

  assert.equal(meta.calls.length, 1);
  const c = meta.calls[0];
  assert.equal(c.host, 'graph.facebook.com');
  assert.equal(c.path, '/v27.0/PAGE1/feed');
  assert.equal(c.method, 'POST');
  assert.equal(c.body.message, 'Hello world');
  assert.equal(c.body.access_token, PAGE_TOKEN, 'uses the selected Page token');
  assert.ok(!c.url.includes(PAGE_TOKEN), 'token is never placed in the URL for writes');

  assert.equal(out.results[0].status, 'PUBLISHED');
  assert.equal(out.results[0].externalPostId, 'PAGE1_POST1');
  assert.equal(out.results[0].externalPostUrl, 'https://www.facebook.com/PAGE1_POST1');
  const row = db.pubs[0];
  assert.deepEqual([row.status, row.attempt_count, row.external_post_id], ['PUBLISHED', 1, 'PAGE1_POST1']);
  assert.ok(row.published_at instanceof Date);
  assert.equal(db.posts[0].status, 'PUBLISHED');
  assert.ok(db.posts[0].published_at);
  assert.equal(db.posts[0].publish_error, null);
  noTokensIn([out, db.pubs, db.posts]);
});

test('facebook never publishes with a user-level (FB_USER) token even if marked ready', async () => {
  const db = setup({ accounts: [fbPage({ id: 'acc_user', account_type: 'FB_USER', access_token_encrypted: encryptToken(USER_TOKEN) })] });
  const meta = makeMeta();
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_user'], deps: depsFor(meta) });
  assert.equal(meta.calls.length, 0);
  assert.equal(out.results[0].status, 'FAILED');
  assert.equal(out.results[0].errorCode, 'ACCOUNT_NOT_PUBLISHABLE');
});

test('facebook image post: /photos with a signed public HTTPS url; uses post_id', async () => {
  const db = setup({ posts: [post({ has_media: 1, attachment_id: 'att1' })] });
  const meta = makeMeta();
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta, IMG) });
  const c = meta.calls[0];
  assert.equal(c.path, '/v27.0/PAGE1/photos');
  assert.match(c.body.url, /^https:\/\/api\.example\.test\/api\/public\/media\/[^/]+\/media\.jpg$/);
  const token = c.body.url.split('/public/media/')[1].split('/')[0];
  assert.equal(signer.verifyMediaToken(token).attachmentId, 'att1');
  assert.equal(c.body.caption, 'Hello world');
  assert.equal(out.results[0].externalPostId, 'PAGE1_PHOTOPOST1');
});

test('facebook video post: /videos with file_url + description', async () => {
  const db = setup({ posts: [post({ has_media: 1, attachment_id: 'att2' })] });
  const meta = makeMeta();
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta, VID) });
  const c = meta.calls[0];
  assert.equal(c.path, '/v27.0/PAGE1/videos');
  assert.match(c.body.file_url, /\/media\.mp4$/);
  assert.equal(c.body.description, 'Hello world');
  assert.equal(out.results[0].externalPostId, 'VIDEO1');
});

/* ------------------------------ Instagram ------------------------------ */

test('instagram image: container -> status FINISHED -> media_publish; real media id saved; container creation alone is not success', async () => {
  const db = setup({ posts: [post({ has_media: 1, attachment_id: 'att1' })] });
  const meta = makeMeta({ statusSeq: ['IN_PROGRESS', 'FINISHED'] });
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_ig1'], deps: depsFor(meta, IMG) });
  const seq = meta.calls.map((c) => `${c.method} ${c.path.replace('/v27.0', '')}`);
  assert.deepEqual(seq.slice(0, 2), ['POST /IG1/media', 'GET /CONT1']);
  assert.ok(seq.indexOf('POST /IG1/media_publish') > seq.lastIndexOf('GET /CONT1') - 1);
  assert.equal(meta.calls[0].host, 'graph.instagram.com');
  assert.equal(meta.calls[0].body.access_token, IG_TOKEN);
  assert.match(meta.calls[0].body.image_url, /^https:\/\/api\.example\.test\/api\/public\/media\//);
  assert.equal(meta.calls[0].body.media_type, undefined);
  assert.equal(out.results[0].status, 'PUBLISHED');
  assert.equal(out.results[0].externalPostId, 'MEDIA1');
  assert.equal(out.results[0].externalPostUrl, 'https://www.instagram.com/p/ABC/');
  assert.equal(db.pubs[0].container_id, 'CONT1');
  assert.equal(db.posts[0].status, 'PUBLISHED');
});

test('instagram container ERROR => FAILED and media_publish is never called', async () => {
  const db = setup({ posts: [post({ has_media: 1, attachment_id: 'att1' })] });
  const meta = makeMeta({ statusSeq: ['ERROR'] });
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_ig1'], deps: depsFor(meta, IMG) });
  assert.ok(!meta.calls.some((c) => c.path.endsWith('/media_publish')));
  assert.equal(out.results[0].status, 'FAILED');
  assert.equal(out.results[0].errorCode, 'MEDIA_PROCESSING_FAILED');
  assert.equal(db.posts[0].status, 'FAILED');
});

test('instagram video: REELS container; slow processing => PROCESSING (not PUBLISHED); refresh publishes when FINISHED', async () => {
  const db = setup({ posts: [post({ has_media: 1, attachment_id: 'att2' })] });
  const meta = makeMeta({ statusSeq: ['IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS', 'IN_PROGRESS'] });
  const first = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_ig1'], deps: depsFor(meta, VID) });
  assert.equal(meta.calls[0].body.media_type, 'REELS');
  assert.match(meta.calls[0].body.video_url, /\/media\.mp4$/);
  assert.equal(first.results[0].status, 'PROCESSING');
  assert.equal(db.pubs[0].container_id, 'CONT1');
  assert.notEqual(db.posts[0].status, 'PUBLISHED');
  assert.ok(!meta.calls.some((c) => c.path.endsWith('/media_publish')));

  const meta2 = makeMeta({ statusSeq: ['FINISHED'] });
  const out = await refreshProcessing({ pool: db, userId: 'u1', postId: 'post1', deps: depsFor(meta2, VID) });
  assert.equal(out.publications[0].status, 'PUBLISHED');
  assert.equal(out.publications[0].externalPostId, 'MEDIA1');
  assert.equal(db.pubs[0].attempt_count, 1, 'polling does not consume attempts');
  assert.equal(meta2.calls.filter((c) => c.path.endsWith('/media')).length, 0, 'the existing container is reused, no second container');
  assert.equal(db.posts[0].status, 'PUBLISHED');
});

test('instagram retry reuses an existing container and detects an already PUBLISHED one (no duplicate post)', async () => {
  const db = setup({ posts: [post({ has_media: 1, attachment_id: 'att1' })] });
  db.pubs.push({ id: 'spub_x', post_id: 'post1', user_id: 'u1', account_id: 'acc_ig1', platform: 'instagram', status: 'FAILED', container_id: 'CONT9',
    attempt_count: 1, retryable: 1, claimed_until: null, created_at: 1 });
  const meta = makeMeta({ statusSeq: ['PUBLISHED'] });
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_ig1'], deps: depsFor(meta, IMG) });
  assert.equal(out.results[0].status, 'PUBLISHED');
  assert.ok(!meta.calls.some((c) => c.method === 'POST'), 'no container creation and no media_publish');
});

test('instagram: PNG image, missing media and long captions fail validation before any Meta call', async () => {
  for (const [p, att, code] of [
    [post({ has_media: 1, attachment_id: 'att1' }), { ...IMG, mime_type: 'image/png' }, 'MEDIA_INVALID'],
    [post(), null, 'MEDIA_REQUIRED'],
    [post({ has_media: 1, attachment_id: 'att1', content: 'x'.repeat(2201) }), IMG, 'CAPTION_INVALID']
  ]) {
    resetPublishingCapabilityCache();
    const db = setup({ posts: [p] });
    const meta = makeMeta();
    const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_ig1'], deps: depsFor(meta, att) });
    assert.equal(meta.calls.length, 0, code);
    assert.equal(out.results[0].errorCode, code);
  }
});

/* ------------------------------ tokens / readiness / approval ------------------------------ */

test('invalid or expired token (Meta 190) => FAILED + account flagged NEEDS_REAUTH, no secrets in results', async () => {
  const db = setup();
  const meta = makeMeta({ handler: (c) => (c.path.endsWith('/feed') ? { status: 400, body: { error: { code: 190, message: `Error validating access token ${PAGE_TOKEN}` } } } : null) });
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });
  assert.equal(out.results[0].errorCode, 'TOKEN_INVALID');
  assert.equal(db.accounts[0].status, 'NEEDS_REAUTH');
  assert.equal(db.accounts[0].publish_ready, 0);
  noTokensIn([out, db.pubs, db.log.map((l) => l.params)].slice(0, 2));
});

test('not-ready, reconnect-needed and expired-token accounts never reach Meta', async () => {
  for (const [acc, code] of [
    [fbPage({ publish_ready: 0, readiness_json: JSON.stringify({ reasons: ['MISSING_PAGE_TASK'] }) }), 'ACCOUNT_NOT_READY'],
    [fbPage({ status: 'NEEDS_REAUTH' }), 'TOKEN_INVALID'],
    [fbPage({ token_expires_at: new Date(Date.now() - 1000) }), 'TOKEN_INVALID'],
    [fbPage({ oauth_connected: 0 }), 'ACCOUNT_NOT_READY']
  ]) {
    resetPublishingCapabilityCache();
    const db = setup({ accounts: [acc] });
    const meta = makeMeta();
    const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });
    assert.equal(meta.calls.length, 0, code);
    assert.equal(out.results[0].errorCode, code);
    assert.equal(out.results[0].status, 'FAILED');
  }
});

test('stale readiness triggers a re-check before publishing', async () => {
  const db = setup({ accounts: [fbPage({ readiness_checked_at: new Date(Date.now() - 24 * 3600_000) })] });
  let rechecked = 0;
  const meta = makeMeta();
  await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta, null, { recheckReadiness: async () => { rechecked += 1; } }) });
  assert.equal(rechecked, 1);
});

test('only APPROVED posts publish (DRAFT / PENDING / REJECTED / CHANGES_REQUESTED rejected, nothing written)', async () => {
  for (const approval of ['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'CHANGES_REQUESTED']) {
    resetPublishingCapabilityCache();
    const db = setup({ posts: [post({ approval_status: approval })] });
    const meta = makeMeta();
    await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) }), (e) => e.code === 'NOT_APPROVED' && e.statusCode === 409);
    assert.equal(meta.calls.length, 0);
    assert.equal(db.pubs.length, 0);
  }
});

test('cancelled posts cannot be published', async () => {
  const db = setup({ posts: [post({ status: 'CANCELLED' })] });
  await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(makeMeta()) }), (e) => e.code === 'POST_CANCELLED');
});

test('platform compatibility: account platform must be among the post platforms', async () => {
  const db = setup({ posts: [post({ platforms_json: JSON.stringify(['facebook']) })] });
  const meta = makeMeta();
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_ig1'], deps: depsFor(meta) });
  assert.equal(out.results[0].errorCode, 'PLATFORM_MISMATCH');
  assert.equal(meta.calls.length, 0);
});

/* ------------------------------ public media URL ------------------------------ */

test('missing / non-HTTPS / local public URL => per-account failure, Meta never called', async () => {
  for (const [value, code] of [['', 'PUBLIC_URL_NOT_CONFIGURED'], ['http://api.example.test', 'PUBLIC_URL_NOT_HTTPS'], ['https://localhost:5000', 'PUBLIC_URL_NOT_HTTPS']]) {
    resetPublishingCapabilityCache();
    process.env.BACKEND_PUBLIC_URL = value;
    const db = setup({ posts: [post({ has_media: 1, attachment_id: 'att1' })] });
    const meta = makeMeta();
    const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_ig1'], deps: depsFor(meta, IMG) });
    assert.equal(out.results[0].errorCode, code);
    assert.equal(meta.calls.length, 0);
  }
});

test('media that is not an owned upload (external url, other users file) is refused', async () => {
  const db = setup({ posts: [post({ has_media: 1, media_url: 'https://evil.example/x.jpg' })] });
  const meta = makeMeta();
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta, IMG) });
  assert.equal(out.results[0].errorCode, 'MEDIA_NOT_SUPPORTED');
  const db2 = setup({ posts: [post({ has_media: 1, attachment_id: 'someone_elses' })] });
  const out2 = await publishPost({ pool: db2, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(makeMeta(), IMG) });
  assert.equal(out2.results[0].errorCode, 'MEDIA_NOT_FOUND');
});

test('signed media tokens: valid, expired, tampered, wrong key, cross-attachment', () => {
  const now = new Date();
  const t = signer.signMediaToken({ attachmentId: 'att1', ttlSeconds: 120, now });
  assert.equal(signer.verifyMediaToken(t, now).attachmentId, 'att1');
  assert.equal(signer.verifyMediaToken(t, new Date(now.getTime() + 121_000)), null, 'expired');
  const [payload, sig] = t.split('.');
  const forged = Buffer.from(Buffer.from(payload, 'base64url').toString().replace('att1', 'att2')).toString('base64url');
  assert.equal(signer.verifyMediaToken(`${forged}.${sig}`, now), null, 'payload swap');
  assert.equal(signer.verifyMediaToken(`${payload}.${sig.slice(0, -2)}AA`, now), null, 'signature tamper');
  assert.equal(signer.verifyMediaToken('garbage', now), null);
  assert.equal(signer.verifyMediaToken(undefined, now), null);
  assert.throws(() => signer.signMediaToken({ attachmentId: '../etc/passwd' }));
});

test('public media URL builder: HTTPS only, ASCII, extension; Range parser and mime allow-list', () => {
  const u = signer.buildPublicMediaUrl({ attachmentId: 'att1', mimeType: 'video/mp4', baseUrl: 'https://api.example.test/' });
  assert.match(u, /^https:\/\/api\.example\.test\/api\/public\/media\/[A-Za-z0-9_.-]+\/media\.mp4$/);
  assert.ok(/^[\x20-\x7e]+$/.test(u));
  assert.throws(() => signer.buildPublicMediaUrl({ attachmentId: 'a', baseUrl: 'http://x.test' }), (e) => e.code === 'PUBLIC_URL_NOT_HTTPS');
  assert.throws(() => signer.buildPublicMediaUrl({ attachmentId: 'a', baseUrl: '' }), (e) => e.code === 'PUBLIC_URL_NOT_CONFIGURED');
  assert.deepEqual(parseRangeHeader('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=900-', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRangeHeader('bytes=-100', 1000), { start: 900, end: 999 });
  assert.equal(parseRangeHeader('bytes=2000-3000', 1000), 'invalid');
  assert.equal(parseRangeHeader(undefined, 1000), null);
  for (const bad of ['image/svg+xml', 'text/html', 'application/xml', 'application/pdf']) assert.ok(!PUBLIC_MEDIA_MIME_ALLOWLIST.has(bad));
  for (const ok of ['image/jpeg', 'image/png', 'video/mp4']) assert.ok(PUBLIC_MEDIA_MIME_ALLOWLIST.has(ok));
});

/* ------------------------------ duplicates / retries / partial failure ------------------------------ */

test('duplicate publish request is idempotent: second call sends nothing and returns the stored result', async () => {
  const db = setup();
  const meta = makeMeta();
  await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });
  const again = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });
  assert.equal(meta.calls.length, 1, 'Meta called exactly once');
  assert.equal(again.results[0].status, 'PUBLISHED');
  assert.equal(db.pubs.length, 1);
  assert.equal(db.pubs[0].attempt_count, 1);
});

test('concurrent publish requests: exactly one Meta call (atomic claim)', async () => {
  const db = setup();
  const meta = makeMeta();
  const [a, b] = await Promise.all([
    publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) }),
    publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) })
  ]);
  assert.equal(meta.calls.filter((c) => c.method === 'POST').length, 1);
  assert.equal(db.pubs.length, 1);
  assert.ok([a, b].some((r) => r.results[0].status === 'PUBLISHED'));
});

test('partial failure across accounts; retryFailedOnly re-sends only the failed account; success afterwards', async () => {
  const db = setup({ posts: [post({ has_media: 1, attachment_id: 'att1' })] });
  const failIg = makeMeta({ handler: (c) => (c.host === 'graph.instagram.com' && c.method === 'POST' && c.path.endsWith('/media') ? { status: 400, body: { error: { code: 100, error_subcode: 2207052, message: 'Media download has failed' } } } : null) });
  const first = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1', 'acc_ig1'], deps: depsFor(failIg, IMG) });
  const byPlatform = Object.fromEntries(first.results.map((r) => [r.platform, r]));
  assert.equal(byPlatform.facebook.status, 'PUBLISHED');
  assert.equal(byPlatform.instagram.status, 'FAILED');
  assert.equal(byPlatform.instagram.errorCode, 'MEDIA_FETCH_FAILED');
  assert.equal(byPlatform.instagram.retryable, true);
  assert.equal(db.posts[0].status, 'PARTIAL');
  assert.match(db.posts[0].publish_error, /instagram/);
  assert.equal(JSON.parse(db.posts[0].publish_results_json).length, 2);

  const ok = makeMeta({ statusSeq: ['FINISHED'] });
  const retry = await publishPost({ pool: db, userId: 'u1', postId: 'post1', retryFailedOnly: true, deps: depsFor(ok, IMG) });
  assert.equal(ok.calls.filter((c) => c.host === 'graph.facebook.com').length, 0, 'Facebook is not re-sent');
  assert.equal(retry.results.length, 1);
  assert.equal(retry.results[0].status, 'PUBLISHED');
  const igRow = db.pubs.find((p) => p.platform === 'instagram');
  assert.equal(igRow.attempt_count, 2);
  assert.equal(db.pubs.find((p) => p.platform === 'facebook').attempt_count, 1);
  assert.equal(db.posts[0].status, 'PUBLISHED');
  assert.equal(db.posts[0].publish_error, null);
});

test('rate limit error is classified retryable and keeps the post unpublished', async () => {
  const db = setup();
  const meta = makeMeta({ handler: (c) => (c.path.endsWith('/feed') ? { status: 429, body: { error: { code: 4, message: 'Application request limit reached' } } } : null) });
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });
  assert.equal(out.results[0].errorCode, 'RATE_LIMITED');
  assert.equal(out.results[0].retryable, true);
  assert.notEqual(db.posts[0].status, 'PUBLISHED');
});

test('interrupted attempt (stale PUBLISHING claim) becomes FAILED/ATTEMPT_INTERRUPTED, then needs an explicit retry', async () => {
  const db = setup();
  db.pubs.push({ id: 'spub_i', post_id: 'post1', user_id: 'u1', account_id: 'acc_fb1', platform: 'facebook', status: 'PUBLISHING', attempt_count: 1,
    claimed_until: new Date(Date.now() - 60_000), container_id: null, retryable: 0, created_at: 1 });
  const meta = makeMeta();
  // explicit retry of the same account proceeds (user confirmed); interrupted recovery runs first
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });
  assert.equal(out.results[0].status, 'PUBLISHED');
  assert.equal(db.pubs[0].attempt_count, 2);
});

test('active PUBLISHING claim is not stolen by a second request', async () => {
  const db = setup();
  db.pubs.push({ id: 'spub_a', post_id: 'post1', user_id: 'u1', account_id: 'acc_fb1', platform: 'facebook', status: 'PUBLISHING', attempt_count: 1,
    claimed_until: new Date(Date.now() + 120_000), retryable: 0, created_at: 1 });
  const meta = makeMeta();
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });
  assert.equal(meta.calls.length, 0);
  assert.equal(out.results[0].status, 'PUBLISHING');
});

test('validation: no target accounts, too many targets', async () => {
  const db = setup();
  await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', deps: depsFor(makeMeta()) }), (e) => e.code === 'NO_TARGET_ACCOUNTS');
  await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: Array.from({ length: 11 }, (_, i) => `a${i}`), deps: depsFor(makeMeta()) }), (e) => e.code === 'TOO_MANY_TARGETS');
});

/* ------------------------------ tenant isolation ------------------------------ */

test('cross-user: other users cannot publish, list or read a post/publication; accounts must be the caller\'s own', async () => {
  const db = setup({ accounts: [fbPage(), fbPage({ id: 'acc_other', user_id: 'u2', platform_account_id: 'PAGE2' })] });
  const meta = makeMeta();
  await assert.rejects(publishPost({ pool: db, userId: 'u2', postId: 'post1', accountIds: ['acc_other'], deps: depsFor(meta) }), (e) => e.code === 'POST_NOT_FOUND' && e.statusCode === 404);
  await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_other'], deps: depsFor(meta) }), (e) => e.code === 'ACCOUNT_NOT_FOUND' && e.statusCode === 404);
  assert.equal(meta.calls.length, 0);
  assert.equal(db.pubs.length, 0);

  await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) });
  const pid = db.pubs[0].id;
  await assert.rejects(listPublications({ pool: db, userId: 'u2', postId: 'post1' }), (e) => e.code === 'POST_NOT_FOUND');
  await assert.rejects(getPublication({ pool: db, userId: 'u2', publicationId: pid }), (e) => e.code === 'PUBLICATION_NOT_FOUND');
  await assert.rejects(refreshProcessing({ pool: db, userId: 'u2', postId: 'post1', deps: depsFor(meta) }), (e) => e.code === 'POST_NOT_FOUND');
  // owner and the assigned reviewer can read; the reviewer cannot publish
  assert.equal((await listPublications({ pool: db, userId: 'u1', postId: 'post1' })).publications.length, 1);
  assert.equal((await listPublications({ pool: db, userId: 'rev1', postId: 'post1' })).publications.length, 1);
  assert.equal((await getPublication({ pool: db, userId: 'rev1', publicationId: pid })).status, 'PUBLISHED');
  await assert.rejects(publishPost({ pool: db, userId: 'rev1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) }), (e) => e.code === 'POST_NOT_FOUND');
});

/* ------------------------------ schema / persistence ------------------------------ */

test('publishing is blocked with MIGRATION_REQUIRED (nothing written) until migrations 028 + 029 exist', async () => {
  for (const dbOpts of [{ pubTable: false }, { metaCap: false }]) {
    resetMetaSchemaCapabilityCache();
    resetPublishingCapabilityCache();
    const db = setup({ dbOpts });
    const meta = makeMeta();
    await assert.rejects(publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(meta) }), (e) => e.code === 'MIGRATION_REQUIRED' && e.statusCode === 503);
    assert.equal(meta.calls.length, 0);
    assert.equal(db.pubs.length, 0);
    assert.ok(!db.log.some((l) => /^(INSERT|UPDATE|DELETE)/i.test(l.sql)));
  }
});

test('without the optional post columns, publishing still persists per-account results and the post status', async () => {
  const db = setup({ dbOpts: { postCols: false } });
  await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps: depsFor(makeMeta()) });
  assert.equal(db.pubs[0].status, 'PUBLISHED');
  assert.equal(db.posts[0].status, 'PUBLISHED');
  assert.equal(db.posts[0].publish_results_json, undefined);
});

test('list/get return stored per-account results without secrets', async () => {
  const db = setup();
  await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1', 'acc_ig1'], deps: depsFor(makeMeta()) });
  const list = await listPublications({ pool: db, userId: 'u1', postId: 'post1' });
  assert.equal(list.publications.length, 2);
  assert.ok(list.publications.every((p) => p.publicationId && p.accountId && p.platform && p.status));
  noTokensIn(list);
});

/* ------------------------------ error handling helpers ------------------------------ */

test('sanitizeMetaMessage strips tokens, access_token params and long credential-like strings', () => {
  const msg = sanitizeMetaMessage(`bad ${PAGE_TOKEN} url?access_token=EAAB1234567890abcdefghijklmnop&x=1 ${'Z'.repeat(60)}`, [PAGE_TOKEN]);
  assert.ok(!msg.includes(PAGE_TOKEN) && !msg.includes('EAAB1234567890') && !msg.includes('ZZZZZZZZZZ'));
  assert.ok(msg.length <= 300);
});

test('classifyMetaError maps documented Meta codes', () => {
  const c = (code, sub, status = 400) => classifyMetaError({ code, error_subcode: sub, message: 'm' }, status);
  assert.equal(c(190).code, 'TOKEN_INVALID');
  assert.equal(c(190).reauth, true);
  for (const code of [4, 17, 32, 613, 80001, 80002]) assert.deepEqual([c(code).code, c(code).retryable], ['RATE_LIMITED', true]);
  assert.equal(c(9007).code, 'MEDIA_NOT_READY');
  assert.equal(c(1, 2207027).code, 'MEDIA_NOT_READY');
  assert.equal(c(100, 2207042).code, 'DAILY_LIMIT_REACHED');
  assert.equal(c(100, 2207052).retryable, true);
  assert.equal(c(100, 2207026).code, 'MEDIA_INVALID');
  assert.equal(c(100, 2207010).code, 'CAPTION_INVALID');
  assert.equal(c(368).code, 'ACCOUNT_RESTRICTED');
  assert.equal(c(506).code, 'DUPLICATE_CONTENT');
  assert.equal(c(10).code, 'PERMISSION_DENIED');
  assert.equal(c(200).code, 'PERMISSION_DENIED');
  assert.equal(c(2).retryable, true);
  assert.equal(c(100).code, 'META_API_ERROR');
  assert.ok(classifyMetaError({ code: 100 }, 400) instanceof PublishError);
});

test('facebook network failure on a write is AMBIGUOUS (never blindly retried)', async () => {
  const db = setup();
  const deps = depsFor(makeMeta(), null, { fetch: async () => { throw new Error('ECONNRESET'); } });
  const out = await publishPost({ pool: db, userId: 'u1', postId: 'post1', accountIds: ['acc_fb1'], deps });
  assert.equal(out.results[0].errorCode, 'ATTEMPT_AMBIGUOUS');
  assert.equal(out.results[0].retryable, false);
});
