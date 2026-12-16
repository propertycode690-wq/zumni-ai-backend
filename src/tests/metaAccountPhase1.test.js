// Phase 1 (Facebook + Instagram) targeted tests.
// SAFETY: no database access. DATABASE_URL is forced to an unreachable dummy BEFORE any import, the pool is a
// recording fake, and global fetch is stubbed per test. No real tokens are used.
process.env.DATABASE_URL = 'mysql://nobody:nopass@127.0.0.1:1/none_test_only';
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = 'test-only-key-0123456789abcdef0123';
process.env.JWT_SECRET = 'test-only-jwt-secret-0123456789abcdef0123456789';

import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { encryptToken, decryptToken, getTokenKeySource } = await import('../services/social/tokenCrypto.js');
const meta = await import('../services/social/metaAccountService.js');
const { buildTeamMembersForRole } = await import('../controllers/socialController.js');

const {
  ACCOUNT_TYPES,
  MetaOAuthError,
  resetMetaSchemaCapabilityCache,
  normalizeInstagramCodeResponse,
  normalizeInstagramAccountType,
  evaluateFacebookPageReadiness,
  evaluateInstagramReadiness,
  isReconnectRequired,
  connectFacebook,
  connectInstagram,
  refreshInstagramAccount,
  refreshDueInstagramTokens,
  checkAccountReadiness,
  disconnectFacebookAccount
} = meta;

const CFG = { platform: 'facebook', clientId: 'APPID', clientSecret: 'APPSECRET', callbackUrl: 'https://example.test/cb' };
const IG_CFG = { platform: 'instagram', clientId: 'IGAPP', clientSecret: 'IGSECRET', callbackUrl: 'https://example.test/cb' };
const SHORT = 'SHORT_TOKEN_PLAINTEXT';
const LONG = 'LONG_TOKEN_PLAINTEXT';
const PAGE_TOK_A = 'PAGE_A_TOKEN_PLAINTEXT';
const PAGE_TOK_B = 'PAGE_B_TOKEN_PLAINTEXT';
const PLAINTEXTS = [SHORT, LONG, PAGE_TOK_A, PAGE_TOK_B, 'IG_SHORT_PLAINTEXT', 'IG_LONG_PLAINTEXT', 'IG_REFRESHED_PLAINTEXT'];

/* ------------------------------ fakes ------------------------------ */

function makePool({ capable = true, selects = [] } = {}) {
  const log = [];
  return {
    log,
    async query(sql, params = []) {
      log.push({ sql: String(sql), params });
      const text = String(sql);
      if (text.includes('information_schema.COLUMNS')) {
        return [capable ? Array.from({ length: 6 }, (_, i) => ({ COLUMN_NAME: `c${i}` })) : []];
      }
      if (/^\s*SELECT/i.test(text)) {
        const hit = selects.find((s) => s.match.test(text));
        return [hit ? hit.rows(params) : []];
      }
      return [{ affectedRows: 1 }];
    },
    inserts() {
      return log
        .filter((l) => /^\s*INSERT INTO social_accounts/i.test(l.sql))
        .map((l) => {
          const cols = l.sql.match(/\(([^)]+)\) VALUES/)[1].split(',').map((c) => c.trim());
          const rec = {};
          cols.forEach((c, i) => { rec[c] = l.params[i]; });
          return rec;
        });
    },
    updates() {
      return log.filter((l) => /^\s*UPDATE social_accounts/i.test(l.sql));
    },
    deletes() {
      return log.filter((l) => /^\s*DELETE FROM social_accounts/i.test(l.sql));
    }
  };
}

const realFetch = globalThis.fetch;
let calls;

function stubFetch(handler) {
  calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    calls.push({ url: String(url), host: u.host, path: u.pathname, method: opts.method || 'GET', body: opts.body ? String(opts.body) : '', params: u.searchParams });
    const out = await handler(u, opts);
    return { ok: out.status ? out.status < 400 : true, status: out.status || 200, json: async () => out.body };
  };
}

beforeEach(() => resetMetaSchemaCapabilityCache());
afterEach(() => { globalThis.fetch = realFetch; });

function allSqlAndLogsContainNoPlaintext(pool) {
  const blob = JSON.stringify(pool.log.map((l) => l.sql));
  for (const t of PLAINTEXTS) assert.ok(!blob.includes(t), `SQL text must not contain ${t}`);
}

/* ------------------------------ token crypto ------------------------------ */

test('crypto: legacy 3-part token round-trips and still decrypts unchanged', () => {
  const enc = encryptToken('abc-token');
  assert.equal(enc.split(':').length, 3, 'writes remain legacy format in Phase 1');
  assert.equal(decryptToken(enc), 'abc-token');
});

test('crypto: versioned v1: prefix is readable (future format)', () => {
  const enc = encryptToken('abc-token');
  assert.equal(decryptToken(`v1:${enc}`), 'abc-token');
});

test('crypto: tampered / malformed token fails without echoing the payload', () => {
  const enc = encryptToken('abc-token');
  const tampered = enc.slice(0, -4) + 'AAAA';
  assert.throws(() => decryptToken(tampered));
  assert.throws(() => decryptToken('not-a-token'), (e) => !String(e.message).includes('not-a-token'));
});

test('crypto: key source reports category only', () => {
  assert.equal(getTokenKeySource(), 'dedicated');
});

/* ------------------------------ pure helpers ------------------------------ */

test('instagram code response: both documented shapes normalise', () => {
  const wrapped = normalizeInstagramCodeResponse({ data: [{ access_token: 'T', user_id: 7, permissions: 'instagram_business_basic,instagram_business_content_publish' }] });
  const flat = normalizeInstagramCodeResponse({ access_token: 'T', user_id: '7', permissions: ['instagram_business_basic'] });
  assert.equal(wrapped.accessToken, 'T');
  assert.equal(wrapped.userId, '7');
  assert.deepEqual(wrapped.permissions, ['instagram_business_basic', 'instagram_business_content_publish']);
  assert.deepEqual(flat.permissions, ['instagram_business_basic']);
  assert.equal(normalizeInstagramCodeResponse({}), null);
});

test('instagram account type mapping is case-insensitive; non professional is unsupported', () => {
  assert.equal(normalizeInstagramAccountType('BUSINESS'), ACCOUNT_TYPES.IG_BUSINESS);
  assert.equal(normalizeInstagramAccountType('Business'), ACCOUNT_TYPES.IG_BUSINESS);
  assert.equal(normalizeInstagramAccountType('Media_Creator'), ACCOUNT_TYPES.IG_CREATOR);
  assert.equal(normalizeInstagramAccountType('PERSONAL'), ACCOUNT_TYPES.IG_UNSUPPORTED);
  assert.equal(normalizeInstagramAccountType(undefined), ACCOUNT_TYPES.IG_UNSUPPORTED);
});

test('facebook page readiness: needs valid token, scopes and a content task', () => {
  const ok = evaluateFacebookPageReadiness({
    tasks: ['CREATE_CONTENT'],
    tokenInfo: { isValid: true, expiresAt: null },
    grantedScopes: ['pages_show_list', 'pages_manage_posts']
  });
  assert.equal(ok.ready, true);
  const noTask = evaluateFacebookPageReadiness({ tasks: ['ANALYZE'], tokenInfo: { isValid: true, expiresAt: null }, grantedScopes: ['pages_show_list', 'pages_manage_posts'] });
  assert.deepEqual(noTask.reasons, ['MISSING_PAGE_TASK']);
  const noScope = evaluateFacebookPageReadiness({ tasks: ['MANAGE'], tokenInfo: { isValid: true, expiresAt: null }, grantedScopes: ['pages_show_list'] });
  assert.deepEqual(noScope.reasons, ['MISSING_PERMISSIONS']);
  const unverified = evaluateFacebookPageReadiness({ tasks: ['MANAGE'], tokenInfo: null, grantedScopes: ['pages_show_list', 'pages_manage_posts'] });
  assert.ok(unverified.reasons.includes('TOKEN_UNVERIFIED'));
  assert.equal(unverified.ready, false, 'OAuth connection alone must not mean publish-ready');
  const expired = evaluateFacebookPageReadiness({ tasks: ['MANAGE'], tokenInfo: { isValid: true, expiresAt: new Date(Date.now() - 1000) }, grantedScopes: ['pages_show_list', 'pages_manage_posts'] });
  assert.ok(expired.reasons.includes('TOKEN_INVALID_OR_EXPIRED'));
});

test('instagram readiness: professional account + both scopes + live token', () => {
  const future = new Date(Date.now() + 86400000);
  assert.equal(evaluateInstagramReadiness({ accountType: ACCOUNT_TYPES.IG_BUSINESS, scopes: ['instagram_business_basic', 'instagram_business_content_publish'], tokenExpiresAt: future }).ready, true);
  assert.ok(evaluateInstagramReadiness({ accountType: ACCOUNT_TYPES.IG_UNSUPPORTED, scopes: ['instagram_business_basic', 'instagram_business_content_publish'], tokenExpiresAt: future }).reasons.includes('NOT_PROFESSIONAL_ACCOUNT'));
  assert.ok(evaluateInstagramReadiness({ accountType: ACCOUNT_TYPES.IG_CREATOR, scopes: ['instagram_business_basic'], tokenExpiresAt: future }).reasons.includes('MISSING_PERMISSIONS'));
  assert.ok(evaluateInstagramReadiness({ accountType: ACCOUNT_TYPES.IG_CREATOR, scopes: [], tokenExpiresAt: future }).reasons.includes('SCOPES_UNVERIFIED'));
});

test('reconnect required only for legacy connected Facebook rows without account_type', () => {
  assert.equal(isReconnectRequired({ platform: 'facebook', oauth_connected: 1, account_type: null }), true);
  assert.equal(isReconnectRequired({ platform: 'facebook', oauth_connected: 1 }), true);
  assert.equal(isReconnectRequired({ platform: 'facebook', oauth_connected: 1, account_type: 'FB_PAGE' }), false);
  assert.equal(isReconnectRequired({ platform: 'facebook', oauth_connected: 0, account_type: null }), false);
  assert.equal(isReconnectRequired({ platform: 'instagram', oauth_connected: 1, account_type: null }), false);
});

/* ------------------------------ Facebook connect ------------------------------ */

function facebookHandler({ pages, userScopes = ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'], next = null } = {}) {
  return (u) => {
    const p = u.pathname;
    if (p.endsWith('/oauth/access_token')) {
      return { body: u.searchParams.get('grant_type') === 'fb_exchange_token' ? { access_token: LONG, expires_in: 5183944 } : { access_token: SHORT, expires_in: 3600 } };
    }
    if (p.endsWith('/debug_token')) {
      const input = u.searchParams.get('input_token');
      if (input === LONG) return { body: { data: { is_valid: true, expires_at: Math.floor(Date.now() / 1000) + 5000000, data_access_expires_at: Math.floor(Date.now() / 1000) + 7000000, scopes: userScopes, user_id: 'FBUSER1' } } };
      return { body: { data: { is_valid: true, expires_at: 0, scopes: [] } } };
    }
    if (p.endsWith('/me/accounts')) {
      return { body: { data: pages, paging: next ? { next } : {} } };
    }
    if (p.endsWith('/me')) return { body: { id: 'FBUSER1', name: 'Test User' } };
    return { status: 404, body: { error: { code: 100 } } };
  };
}

const PAGES = [
  { id: 'P1', name: 'Page One', access_token: PAGE_TOK_A, tasks: ['CREATE_CONTENT', 'MANAGE'] },
  { id: 'P2', name: 'Page Two', access_token: PAGE_TOK_B, tasks: ['ANALYZE'] }
];

test('facebook connect: GET code exchange, long-lived exchange, multi-page discovery, parent/child rows', async () => {
  stubFetch(facebookHandler({ pages: PAGES }));
  const pool = makePool();
  const out = await connectFacebook({ pool, cfg: CFG, userId: 'u1', code: 'CODE' });

  const codeCall = calls.find((c) => c.path.endsWith('/oauth/access_token') && c.params.get('code'));
  assert.equal(codeCall.method, 'GET');
  assert.ok(calls.find((c) => c.params.get('grant_type') === 'fb_exchange_token'), 'long-lived exchange used');
  assert.ok(calls.some((c) => c.path.endsWith('/me/accounts')), '/me/accounts called');
  assert.ok(calls.every((c) => c.path.startsWith('/v27.0/')), 'Graph v27.0 used');

  const ins = pool.inserts();
  assert.equal(ins.length, 3, '1 parent + 2 pages');
  const parent = ins.find((r) => r.account_type === 'FB_USER');
  const pageRows = ins.filter((r) => r.account_type === 'FB_PAGE');
  assert.equal(pageRows.length, 2);
  assert.ok(pageRows.every((r) => r.parent_account_id === parent.id && r.user_id === 'u1'));
  assert.equal(out.count, 2);

  // tokens encrypted at rest, decryptable, never plaintext
  assert.notEqual(parent.access_token_encrypted, LONG);
  assert.equal(decryptToken(parent.access_token_encrypted), LONG);
  assert.equal(decryptToken(pageRows[0].access_token_encrypted), PAGE_TOK_A);

  // readiness: P1 ready (CREATE_CONTENT), P2 not (task missing)
  const p1 = pageRows.find((r) => r.platform_account_id === 'P1');
  const p2 = pageRows.find((r) => r.platform_account_id === 'P2');
  assert.equal(p1.publish_ready, 1);
  assert.equal(p2.publish_ready, 0);
  assert.equal(parent.publish_ready, 0, 'parent is never a publish target');
  allSqlAndLogsContainNoPlaintext(pool);
});

test('facebook connect: pagination follows paging.next on graph.facebook.com only', async () => {
  let page = 0;
  stubFetch((u) => {
    if (u.pathname.endsWith('/me/accounts')) {
      page += 1;
      if (page === 1) return { body: { data: [PAGES[0]], paging: { next: 'https://graph.facebook.com/v27.0/me/accounts?after=X' } } };
      return { body: { data: [PAGES[1]], paging: { next: 'https://evil.example/steal' } } };
    }
    return facebookHandler({ pages: [] })(u);
  });
  const pool = makePool();
  const out = await connectFacebook({ pool, cfg: CFG, userId: 'u1', code: 'CODE' });
  assert.equal(out.count, 2);
  assert.ok(!calls.some((c) => c.host === 'evil.example'), 'never follows foreign next URLs');
});

test('facebook connect: reconnect updates existing rows instead of duplicating and upgrades a legacy row', async () => {
  stubFetch(facebookHandler({ pages: [PAGES[0]] }));
  const pool = makePool({
    selects: [
      { match: /platform_account_id = \? AND \(account_type = \?/, rows: () => [{ id: 'soc_legacy_user_row' }] },
      { match: /AND account_type = \? LIMIT 1/, rows: () => [{ id: 'soc_existing_page' }] }
    ]
  });
  await connectFacebook({ pool, cfg: CFG, userId: 'u1', code: 'CODE' });
  assert.equal(pool.inserts().length, 0, 'no duplicate inserts');
  const ups = pool.updates().filter((u) => u.sql.includes('WHERE id = ? AND user_id = ?') && u.sql.includes('account_type = ?'));
  assert.equal(ups.length, 2);
  const parentUp = ups.find((u) => u.params.includes('FB_USER'));
  assert.ok(parentUp.params.includes('soc_legacy_user_row'), 'legacy row upgraded in place');
  assert.ok(parentUp.params.includes('u1'), 'update scoped to the user');
});

test('facebook connect: pages no longer accessible are flagged, never deleted', async () => {
  stubFetch(facebookHandler({ pages: [PAGES[0]] }));
  const pool = makePool();
  await connectFacebook({ pool, cfg: CFG, userId: 'u1', code: 'CODE' });
  const stale = pool.updates().find((u) => u.sql.includes('PAGE_NO_LONGER_ACCESSIBLE'));
  assert.ok(stale && stale.sql.includes('NOT IN'));
  assert.equal(pool.deletes().length, 0);
});

test('facebook connect: requires migration 028 columns (clear error, nothing written, no Meta calls)', async () => {
  stubFetch(facebookHandler({ pages: PAGES }));
  const pool = makePool({ capable: false });
  await assert.rejects(connectFacebook({ pool, cfg: CFG, userId: 'u1', code: 'CODE' }), (e) => e instanceof MetaOAuthError && e.code === 'MIGRATION_REQUIRED');
  assert.equal(pool.inserts().length, 0);
  assert.equal(calls.length, 0);
});

test('errors never contain provider text or tokens', async () => {
  stubFetch(() => ({ status: 400, body: { error: { message: `bad token ${LONG}`, code: 100 } } }));
  const pool = makePool();
  await assert.rejects(connectFacebook({ pool, cfg: CFG, userId: 'u1', code: 'CODE' }), (e) => !JSON.stringify({ m: e.message, s: e.safeMessage }).includes(LONG));
});

/* ------------------------------ Instagram connect ------------------------------ */

function instagramHandler({ wrapped = false, accountType = 'BUSINESS', permissions = 'instagram_business_basic,instagram_business_content_publish' } = {}) {
  return (u) => {
    if (u.host === 'api.instagram.com') {
      const entry = { access_token: 'IG_SHORT_PLAINTEXT', user_id: 178, permissions };
      return { body: wrapped ? { data: [entry] } : entry };
    }
    if (u.pathname === '/access_token') return { body: { access_token: 'IG_LONG_PLAINTEXT', token_type: 'bearer', expires_in: 5183944 } };
    if (u.pathname === '/refresh_access_token') return { body: { access_token: 'IG_REFRESHED_PLAINTEXT', token_type: 'bearer', expires_in: 5183944 } };
    if (u.pathname.endsWith('/me')) return { body: { user_id: '178', username: 'brand', name: 'Brand', account_type: accountType } };
    return { status: 404, body: { error: { code: 100 } } };
  };
}

for (const wrapped of [false, true]) {
  test(`instagram connect (${wrapped ? 'wrapped' : 'flat'} code response): long-lived exchange + readiness`, async () => {
    stubFetch(instagramHandler({ wrapped }));
    const pool = makePool();
    const out = await connectInstagram({ pool, cfg: IG_CFG, userId: 'u1', code: 'CODE' });
    const codeCall = calls.find((c) => c.host === 'api.instagram.com');
    assert.equal(codeCall.method, 'POST');
    const longCall = calls.find((c) => c.path === '/access_token');
    assert.equal(longCall.params.get('grant_type'), 'ig_exchange_token');
    assert.equal(longCall.host, 'graph.instagram.com');
    const row = pool.inserts()[0];
    assert.equal(row.account_type, 'IG_BUSINESS');
    assert.equal(row.publish_ready, 1);
    assert.equal(decryptToken(row.access_token_encrypted), 'IG_LONG_PLAINTEXT');
    assert.ok(row.token_expires_at instanceof Date && row.token_expires_at.getTime() > Date.now() + 50 * 86400000);
    assert.equal(out.ready, true);
    allSqlAndLogsContainNoPlaintext(pool);
  });
}

test('instagram connect: personal account is connected but NOT publish-ready', async () => {
  stubFetch(instagramHandler({ accountType: 'PERSONAL' }));
  const pool = makePool();
  const out = await connectInstagram({ pool, cfg: IG_CFG, userId: 'u1', code: 'CODE' });
  assert.equal(out.ready, false);
  assert.equal(pool.inserts()[0].publish_ready, 0);
});

test('instagram connect before migration 028 writes only legacy columns', async () => {
  stubFetch(instagramHandler());
  const pool = makePool({ capable: false });
  await connectInstagram({ pool, cfg: IG_CFG, userId: 'u1', code: 'CODE' });
  const row = pool.inserts()[0];
  assert.ok(!('account_type' in row) && !('publish_ready' in row) && !('parent_account_id' in row));
  assert.equal(row.oauth_connected, 1);
});

/* ------------------------------ Instagram refresh ------------------------------ */

function igAccount(overrides = {}) {
  return {
    id: 'soc_ig1',
    user_id: 'u1',
    platform: 'instagram',
    oauth_connected: 1,
    status: 'CONNECTED',
    access_token_encrypted: encryptToken('IG_LONG_PLAINTEXT'),
    token_expires_at: new Date(Date.now() + 5 * 86400000),
    token_issued_at: new Date(Date.now() - 3 * 86400000),
    ...overrides
  };
}

test('instagram refresh: uses ig_refresh_token on graph.instagram.com and re-encrypts', async () => {
  stubFetch(instagramHandler());
  const pool = makePool();
  await refreshInstagramAccount({ pool, account: igAccount() });
  const call = calls[0];
  assert.equal(call.host, 'graph.instagram.com');
  assert.equal(call.path, '/refresh_access_token');
  assert.equal(call.params.get('grant_type'), 'ig_refresh_token');
  const up = pool.updates()[0];
  assert.ok(up.params.includes('u1') && up.params.includes('soc_ig1'));
  const encrypted = up.params.find((p) => typeof p === 'string' && p.split(':').length === 3);
  assert.equal(decryptToken(encrypted), 'IG_REFRESHED_PLAINTEXT');
  allSqlAndLogsContainNoPlaintext(pool);
});

test('instagram refresh: tokens younger than 24h and expired tokens are rejected without calling Meta', async () => {
  stubFetch(instagramHandler());
  const pool = makePool();
  await assert.rejects(refreshInstagramAccount({ pool, account: igAccount({ token_issued_at: new Date(Date.now() - 3600000) }) }), (e) => e.code === 'TOKEN_TOO_NEW');
  await assert.rejects(refreshInstagramAccount({ pool, account: igAccount({ token_expires_at: new Date(Date.now() - 1000) }) }), (e) => e.code === 'TOKEN_EXPIRED');
  assert.equal(calls.length, 0);
});

test('scheduler pass: refreshes due tokens, skips too-new, flags failures, never throws', async () => {
  const accounts = [igAccount({ id: 'a1' }), igAccount({ id: 'a2', token_issued_at: new Date(Date.now() - 3600000) }), igAccount({ id: 'a3' })];
  stubFetch((u) => {
    if (u.pathname === '/refresh_access_token' && calls.filter((c) => c.path === '/refresh_access_token').length === 2) {
      return { status: 400, body: { error: { code: 190 } } };
    }
    return instagramHandler()(u);
  });
  const pool = makePool({ selects: [{ match: /platform = 'instagram' AND oauth_connected = 1/, rows: () => accounts }] });
  const summary = await refreshDueInstagramTokens({ pool });
  assert.deepEqual(summary, { checked: 3, refreshed: 1, skipped: 1, failed: 1 });
  assert.ok(pool.updates().some((u) => u.sql.includes("status = 'NEEDS_REAUTH'")));
});

/* ------------------------------ readiness API service ------------------------------ */

test('readiness check: legacy Facebook row => RECONNECT_REQUIRED, no Meta call, no write', async () => {
  stubFetch(() => ({ body: {} }));
  const pool = makePool();
  const r = await checkAccountReadiness({ pool, cfg: CFG, account: { id: 'x', user_id: 'u1', platform: 'facebook', oauth_connected: 1, account_type: null } });
  assert.deepEqual(r.reasons, ['RECONNECT_REQUIRED']);
  assert.equal(calls.length, 0);
  assert.equal(pool.updates().length, 0);
});

test('readiness check: invalid Page token marks NEEDS_REAUTH', async () => {
  stubFetch(() => ({ status: 400, body: { error: { code: 190 } } }));
  // debug_token swallow => TOKEN_UNVERIFIED (not ready); instagram path surfaces 190 => NEEDS_REAUTH
  const pool = makePool();
  const r = await checkAccountReadiness({ pool, cfg: IG_CFG, account: igAccount({ account_type: 'IG_BUSINESS', scopes: 'instagram_business_basic,instagram_business_content_publish' }) });
  assert.ok(r.reasons.includes('TOKEN_INVALID_OR_EXPIRED'));
  assert.ok(pool.updates().some((u) => u.sql.includes("status = 'NEEDS_REAUTH'")));
});

test('readiness check: valid Instagram professional account becomes ready and is persisted', async () => {
  stubFetch(instagramHandler());
  const pool = makePool();
  const r = await checkAccountReadiness({ pool, cfg: IG_CFG, account: igAccount({ account_type: 'IG_BUSINESS', scopes: 'instagram_business_basic,instagram_business_content_publish' }) });
  assert.equal(r.ready, true);
  const up = pool.updates().find((u) => u.sql.includes('publish_ready = ?'));
  assert.equal(up.params[0], 1);
});

/* ------------------------------ disconnect (parent/child) ------------------------------ */

test('disconnect one Page: deletes only that row, no Meta revoke, parent and siblings untouched', async () => {
  stubFetch(() => ({ body: {} }));
  const pool = makePool();
  const res = await disconnectFacebookAccount({ pool, account: { id: 'page1', user_id: 'u1', account_type: 'FB_PAGE', parent_account_id: 'parent1' }, scope: 'account' });
  assert.equal(calls.length, 0);
  assert.equal(pool.deletes().length, 1);
  assert.deepEqual(pool.deletes()[0].params, ['page1', 'u1']);
  assert.equal(res.revocation.revoked, false);
});

test('disconnect connection: revokes once, removes children then parent, scoped to user', async () => {
  stubFetch(() => ({ body: { success: true } }));
  const parent = { id: 'parent1', user_id: 'u1', platform: 'facebook', platform_account_id: 'FBUSER1', account_type: 'FB_USER', access_token_encrypted: encryptToken(LONG) };
  const pool = makePool({ selects: [{ match: /SELECT \* FROM social_accounts WHERE id = \?/, rows: () => [parent] }] });
  const res = await disconnectFacebookAccount({ pool, account: { id: 'page1', user_id: 'u1', account_type: 'FB_PAGE', parent_account_id: 'parent1' }, scope: 'connection' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'DELETE');
  assert.ok(calls[0].path.endsWith('/FBUSER1/permissions'));
  assert.equal(res.revocation.revoked, true);
  const dels = pool.deletes();
  assert.ok(dels[0].sql.includes('parent_account_id = ?') && dels[0].params.includes('u1'));
  assert.deepEqual(dels[1].params, ['parent1', 'u1']);
});

test('disconnect connection: Meta revoke failure does not block local removal', async () => {
  stubFetch(() => ({ status: 400, body: { error: { code: 190 } } }));
  const parent = { id: 'parent1', user_id: 'u1', platform: 'facebook', platform_account_id: 'FBUSER1', account_type: 'FB_USER', access_token_encrypted: encryptToken(LONG) };
  const pool = makePool();
  const res = await disconnectFacebookAccount({ pool, account: parent, scope: 'connection' });
  assert.equal(res.revocation.revoked, false);
  assert.equal(pool.deletes().length, 2);
});

test('tenant isolation: a Page whose parent is not owned by the same user is not cascaded', async () => {
  stubFetch(() => ({ body: {} }));
  const pool = makePool(); // parent lookup returns nothing for (parent_id, user_id)
  const res = await disconnectFacebookAccount({ pool, account: { id: 'page1', user_id: 'u1', account_type: 'FB_PAGE', parent_account_id: 'someone_elses_parent' }, scope: 'connection' });
  assert.equal(res.revocation.reason, 'PARENT_MISSING');
  assert.equal(pool.deletes().length, 1);
  assert.equal(calls.length, 0);
});

/* ------------------------------ /social/team ------------------------------ */

const TEAM = [
  { id: 'a1', name: 'Admin', email: 'a@x.test', systemRole: 'ADMIN', teamRole: 'ADMIN' },
  { id: 'r1', name: 'Reviewer', email: 'r@x.test', systemRole: 'USER', teamRole: 'REVIEWER' },
  { id: 'c1', name: 'Creator One', email: 'c1@x.test', systemRole: 'USER', teamRole: 'CREATOR' },
  { id: 'c2', name: 'Creator Two', email: 'c2@x.test', systemRole: 'USER', teamRole: 'CREATOR' }
];

test('team list: admin gets the full unchanged list', () => {
  assert.equal(buildTeamMembersForRole(TEAM, 'ADMIN', 'a1'), TEAM);
});

test('team list: non-admin sees only self, reviewers and admins, with no emails or other users', () => {
  const out = buildTeamMembersForRole(TEAM, 'CREATOR', 'c1');
  assert.deepEqual(out.map((m) => m.id).sort(), ['a1', 'c1', 'r1']);
  assert.ok(out.every((m) => m.email === ''));
  assert.ok(!out.some((m) => m.id === 'c2'), 'other creators are not exposed');
  assert.equal(out.find((m) => m.id === 'c1').systemRole, 'USER');
  assert.equal(out.find((m) => m.id === 'a1').systemRole, '');
  assert.ok(!JSON.stringify(out).includes('@x.test'));
});
