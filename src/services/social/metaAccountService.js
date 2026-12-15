import crypto from 'crypto';
import { getPool } from '../../db/pool.js';
import { encryptToken, decryptToken } from './tokenCrypto.js';

/**
 * Facebook Pages + Instagram Business Login account service (Phase 1).
 *
 * - Facebook Login and Instagram Business Login stay separate flows (OAuth security rule).
 * - Token values are never logged and never placed in errors/redirects.
 * - New columns (migration 028) are only written when the schema actually has them
 *   (see getMetaSchemaCapability) so this code is safe to deploy before the migration is applied.
 *
 * Meta docs verified (developers.facebook.com): Graph v27.0 current, v21.0 available until 2027-01-21.
 */

export const META_GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v27.0';
const FB_GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
const IG_GRAPH = 'https://graph.instagram.com';
const IG_GRAPH_VERSIONED = `https://graph.instagram.com/${META_GRAPH_VERSION}`;

export const ACCOUNT_TYPES = Object.freeze({
  FB_USER: 'FB_USER',
  FB_PAGE: 'FB_PAGE',
  IG_BUSINESS: 'IG_BUSINESS',
  IG_CREATOR: 'IG_CREATOR',
  IG_UNSUPPORTED: 'IG_UNSUPPORTED'
});

const DAY_MS = 24 * 60 * 60 * 1000;
const FB_PUBLISH_SCOPES = ['pages_show_list', 'pages_manage_posts'];
const FB_PUBLISH_TASKS = ['CREATE_CONTENT', 'MANAGE'];
const IG_PUBLISH_SCOPES = ['instagram_business_basic', 'instagram_business_content_publish'];
const MAX_PAGE_FETCHES = 20;

export class MetaOAuthError extends Error {
  constructor(code, safeMessage, { status = 400, metaCode = null } = {}) {
    super(safeMessage);
    this.name = 'MetaOAuthError';
    this.code = code;
    this.safeMessage = safeMessage;
    this.statusCode = status;
    this.metaCode = metaCode;
  }
}

/* -------------------------------------------------------------------------- */
/* Schema capability (migration 028 may not be applied yet)                   */
/* -------------------------------------------------------------------------- */

const REQUIRED_COLUMNS = ['account_type', 'parent_account_id', 'publish_ready', 'readiness_json', 'page_tasks_json', 'token_type'];
let capabilityCache = { value: null, at: 0 };

export function resetMetaSchemaCapabilityCache() {
  capabilityCache = { value: null, at: 0 };
}

export async function getMetaSchemaCapability(pool = getPool()) {
  const now = Date.now();
  if (capabilityCache.value === true) return true;
  if (capabilityCache.value === false && now - capabilityCache.at < 60_000) return false;
  const [rows] = await pool.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'social_accounts' AND COLUMN_NAME IN (${REQUIRED_COLUMNS.map(() => '?').join(',')})`,
    REQUIRED_COLUMNS
  );
  const ok = Array.isArray(rows) && rows.length === REQUIRED_COLUMNS.length;
  capabilityCache = { value: ok, at: now };
  return ok;
}

/* -------------------------------------------------------------------------- */
/* HTTP helper (never leaks URLs/tokens)                                      */
/* -------------------------------------------------------------------------- */

async function graphRequest(url, { method = 'GET', headers, body } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers, body });
  } catch {
    throw new MetaOAuthError('META_UNREACHABLE', 'Could not reach Meta. Please try again later.', { status: 502 });
  }
  const data = await res.json().catch(() => ({}));
  const errObj = data?.error && typeof data.error === 'object' ? data.error : null;
  if (!res.ok || errObj || (typeof data.error === 'string' && data.error)) {
    const metaCode = errObj?.code ?? null;
    const isAuth = metaCode === 190 || res.status === 401;
    throw new MetaOAuthError(
      isAuth ? 'META_TOKEN_INVALID' : 'META_API_ERROR',
      isAuth ? 'The Meta access token is invalid or expired. Please reconnect the account.' : 'Meta rejected the request. Please try again or reconnect the account.',
      { status: isAuth ? 401 : 400, metaCode }
    );
  }
  return data;
}

function toForm(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null) p.set(k, String(v));
  return p;
}

function secondsToDate(seconds) {
  return typeof seconds === 'number' && seconds > 0 ? new Date(Date.now() + seconds * 1000) : null;
}

function epochToDate(epochSeconds) {
  return typeof epochSeconds === 'number' && epochSeconds > 0 ? new Date(epochSeconds * 1000) : null;
}

function parseScopeList(value) {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') return value.split(/[,\s]+/).filter(Boolean);
  return [];
}

function newAccountId() {
  return 'soc_' + crypto.randomBytes(6).toString('hex');
}

/* -------------------------------------------------------------------------- */
/* Facebook Login API calls                                                   */
/* -------------------------------------------------------------------------- */

export async function facebookExchangeCode(cfg, code) {
  const qs = toForm({ client_id: cfg.clientId, redirect_uri: cfg.callbackUrl, client_secret: cfg.clientSecret, code });
  const d = await graphRequest(`${FB_GRAPH}/oauth/access_token?${qs.toString()}`);
  if (!d.access_token) throw new MetaOAuthError('META_API_ERROR', 'Meta did not return an access token.');
  return { accessToken: d.access_token, expiresIn: d.expires_in ?? null };
}

export async function facebookExchangeLongLived(cfg, shortToken) {
  const qs = toForm({ grant_type: 'fb_exchange_token', client_id: cfg.clientId, client_secret: cfg.clientSecret, fb_exchange_token: shortToken });
  const d = await graphRequest(`${FB_GRAPH}/oauth/access_token?${qs.toString()}`);
  if (!d.access_token) throw new MetaOAuthError('META_API_ERROR', 'Meta did not return a long-lived token.');
  return { accessToken: d.access_token, expiresIn: d.expires_in ?? null };
}

/** debug_token with an app access token. Returns null if the check itself could not be completed. */
export async function facebookDebugToken(cfg, inputToken) {
  try {
    const qs = toForm({ input_token: inputToken, access_token: `${cfg.clientId}|${cfg.clientSecret}` });
    const d = await graphRequest(`${FB_GRAPH}/debug_token?${qs.toString()}`);
    const info = d?.data;
    if (!info) return null;
    return {
      isValid: info.is_valid !== false,
      expiresAt: epochToDate(info.expires_at),
      dataAccessExpiresAt: epochToDate(info.data_access_expires_at),
      scopes: parseScopeList(info.scopes),
      userId: info.user_id ? String(info.user_id) : null
    };
  } catch {
    return null;
  }
}

export async function facebookFetchProfile(userToken) {
  const qs = toForm({ fields: 'id,name', access_token: userToken });
  const d = await graphRequest(`${FB_GRAPH}/me?${qs.toString()}`);
  if (!d.id) throw new MetaOAuthError('META_API_ERROR', 'Could not read the Facebook profile.');
  return { id: String(d.id), name: d.name || 'Facebook Account' };
}

/** GET /me/accounts following paging.next (graph.facebook.com only). */
export async function facebookListPages(userToken) {
  const first = toForm({ fields: 'id,name,access_token,category,tasks', limit: 100, access_token: userToken });
  let url = `${FB_GRAPH}/me/accounts?${first.toString()}`;
  const pages = [];
  for (let i = 0; i < MAX_PAGE_FETCHES && url; i += 1) {
    const d = await graphRequest(url);
    for (const p of d.data || []) {
      if (p?.id && p?.access_token) {
        pages.push({
          id: String(p.id),
          name: p.name || `Page ${p.id}`,
          category: p.category || null,
          accessToken: p.access_token,
          tasks: Array.isArray(p.tasks) ? p.tasks.map((t) => String(t).toUpperCase()) : []
        });
      }
    }
    const next = d?.paging?.next;
    url = next && /^https:\/\/graph\.facebook\.com\//.test(next) ? next : null;
  }
  return pages;
}

/* -------------------------------------------------------------------------- */
/* Instagram Business Login API calls                                         */
/* -------------------------------------------------------------------------- */

/** Accepts both documented shapes: {data:[{access_token,user_id,permissions}]} and the flat legacy shape. */
export function normalizeInstagramCodeResponse(d) {
  const entry = Array.isArray(d?.data) ? d.data[0] : d;
  if (!entry?.access_token) return null;
  return {
    accessToken: entry.access_token,
    userId: entry.user_id ? String(entry.user_id) : null,
    permissions: parseScopeList(entry.permissions)
  };
}

export async function instagramExchangeCode(cfg, code) {
  const body = toForm({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: 'authorization_code',
    redirect_uri: cfg.callbackUrl,
    code
  });
  const d = await graphRequest('https://api.instagram.com/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString()
  });
  const normalized = normalizeInstagramCodeResponse(d);
  if (!normalized) throw new MetaOAuthError('META_API_ERROR', 'Instagram did not return an access token.');
  return normalized;
}

export async function instagramExchangeLongLived(cfg, shortToken) {
  const qs = toForm({ grant_type: 'ig_exchange_token', client_secret: cfg.clientSecret, access_token: shortToken });
  const d = await graphRequest(`${IG_GRAPH}/access_token?${qs.toString()}`);
  if (!d.access_token) throw new MetaOAuthError('META_API_ERROR', 'Instagram did not return a long-lived token.');
  return { accessToken: d.access_token, expiresIn: d.expires_in ?? null };
}

export async function instagramRefreshToken(token) {
  const qs = toForm({ grant_type: 'ig_refresh_token', access_token: token });
  const d = await graphRequest(`${IG_GRAPH}/refresh_access_token?${qs.toString()}`);
  if (!d.access_token) throw new MetaOAuthError('META_API_ERROR', 'Instagram did not return a refreshed token.');
  return { accessToken: d.access_token, expiresIn: d.expires_in ?? null };
}

export async function instagramFetchProfile(token) {
  const qs = toForm({ fields: 'user_id,username,name,account_type,profile_picture_url', access_token: token });
  const d = await graphRequest(`${IG_GRAPH_VERSIONED}/me?${qs.toString()}`);
  const id = d.user_id || d.id;
  if (!id) throw new MetaOAuthError('META_API_ERROR', 'Could not read the Instagram profile.');
  return {
    id: String(id),
    username: d.username ? String(d.username).replace(/^@/, '') : null,
    name: d.name || d.username || 'Instagram Account',
    accountType: d.account_type || null,
    avatarUrl: d.profile_picture_url || null
  };
}

export function normalizeInstagramAccountType(raw) {
  const t = String(raw || '').trim().toUpperCase();
  if (t === 'BUSINESS') return ACCOUNT_TYPES.IG_BUSINESS;
  if (t === 'MEDIA_CREATOR' || t === 'CREATOR') return ACCOUNT_TYPES.IG_CREATOR;
  return ACCOUNT_TYPES.IG_UNSUPPORTED;
}

/* -------------------------------------------------------------------------- */
/* Readiness (pure)                                                           */
/* -------------------------------------------------------------------------- */

function buildReadiness(checks, reasons, now) {
  return { ready: reasons.length === 0, checkedAt: now.toISOString(), checks, reasons };
}

export function evaluateFacebookPageReadiness({ tasks = [], tokenInfo, grantedScopes = [], now = new Date() }) {
  const reasons = [];
  const tokenValid = Boolean(tokenInfo && tokenInfo.isValid && (!tokenInfo.expiresAt || tokenInfo.expiresAt.getTime() > now.getTime()));
  if (!tokenInfo) reasons.push('TOKEN_UNVERIFIED');
  else if (!tokenValid) reasons.push('TOKEN_INVALID_OR_EXPIRED');
  const scopesOk = FB_PUBLISH_SCOPES.every((s) => grantedScopes.includes(s));
  if (!scopesOk) reasons.push('MISSING_PERMISSIONS');
  const tasksOk = FB_PUBLISH_TASKS.some((t) => tasks.includes(t));
  if (!tasksOk) reasons.push('MISSING_PAGE_TASK');
  return buildReadiness({ tokenValid, scopesOk, tasksOk }, reasons, now);
}

export function evaluateInstagramReadiness({ accountType, scopes = [], tokenExpiresAt = null, now = new Date() }) {
  const reasons = [];
  const accountTypeOk = accountType === ACCOUNT_TYPES.IG_BUSINESS || accountType === ACCOUNT_TYPES.IG_CREATOR;
  if (!accountTypeOk) reasons.push('NOT_PROFESSIONAL_ACCOUNT');
  const scopesKnown = scopes.length > 0;
  const scopesOk = scopesKnown && IG_PUBLISH_SCOPES.every((s) => scopes.includes(s));
  if (!scopesKnown) reasons.push('SCOPES_UNVERIFIED');
  else if (!scopesOk) reasons.push('MISSING_PERMISSIONS');
  const tokenValid = !tokenExpiresAt || tokenExpiresAt.getTime() > now.getTime();
  if (!tokenValid) reasons.push('TOKEN_INVALID_OR_EXPIRED');
  return buildReadiness({ tokenValid, scopesOk, accountTypeOk }, reasons, now);
}

/** Facebook rows connected before Page discovery existed carry no account_type. */
export function isReconnectRequired(row) {
  return Boolean(row && row.platform === 'facebook' && row.oauth_connected && !row.account_type);
}

/* -------------------------------------------------------------------------- */
/* Persistence helpers                                                        */
/* -------------------------------------------------------------------------- */

async function upsertAccount(pool, { existingId, userId, values }) {
  const cols = Object.keys(values);
  if (existingId) {
    const sets = cols.map((c) => `${c} = ?`).join(', ');
    await pool.query(`UPDATE social_accounts SET ${sets}, last_synced_at = NOW(), last_error = NULL WHERE id = ? AND user_id = ?`, [
      ...cols.map((c) => values[c]),
      existingId,
      userId
    ]);
    return existingId;
  }
  const id = newAccountId();
  const allCols = ['id', 'user_id', ...cols];
  await pool.query(
    `INSERT INTO social_accounts (${allCols.join(', ')}, last_synced_at) VALUES (${allCols.map(() => '?').join(', ')}, NOW())`,
    [id, userId, ...cols.map((c) => values[c])]
  );
  return id;
}

/* -------------------------------------------------------------------------- */
/* Facebook connection: long-lived user token + Page discovery                */
/* -------------------------------------------------------------------------- */

export async function connectFacebook({ pool = getPool(), cfg, userId, code }) {
  if (!(await getMetaSchemaCapability(pool))) {
    throw new MetaOAuthError('MIGRATION_REQUIRED', 'Facebook Page connection is not available yet. The database update has not been applied.', { status: 503 });
  }
  const now = new Date();
  const short = await facebookExchangeCode(cfg, code);
  const long = await facebookExchangeLongLived(cfg, short.accessToken);
  const userDebug = await facebookDebugToken(cfg, long.accessToken);
  const profile = await facebookFetchProfile(long.accessToken);
  const grantedScopes = userDebug?.scopes?.length ? userDebug.scopes : [];
  const userExpiresAt = userDebug?.expiresAt || secondsToDate(long.expiresIn);
  const pages = await facebookListPages(long.accessToken);

  // Parent: the user-level connection. Legacy (account_type NULL) rows for the same Facebook user are upgraded in place.
  const [parentRows] = await pool.query(
    `SELECT id FROM social_accounts
     WHERE user_id = ? AND platform = 'facebook' AND platform_account_id = ? AND (account_type = ? OR account_type IS NULL)
     ORDER BY (account_type IS NULL) ASC LIMIT 1`,
    [userId, profile.id, ACCOUNT_TYPES.FB_USER]
  );
  const parentId = await upsertAccount(pool, {
    existingId: parentRows[0]?.id || null,
    userId,
    values: {
      platform: 'facebook',
      platform_account_id: profile.id,
      account_type: ACCOUNT_TYPES.FB_USER,
      parent_account_id: null,
      account_name: profile.name,
      account_handle: profile.name,
      profile_url: `https://facebook.com/${profile.id}`,
      status: 'CONNECTED',
      oauth_connected: 1,
      access_token_encrypted: encryptToken(long.accessToken),
      refresh_token_encrypted: null,
      token_type: 'FB_LONG_LIVED_USER',
      token_issued_at: now,
      token_expires_at: userExpiresAt,
      scopes: grantedScopes.join(','),
      publish_ready: 0,
      readiness_json: JSON.stringify({ kind: 'connection', pages: pages.length, dataAccessExpiresAt: userDebug?.dataAccessExpiresAt?.toISOString() || null }),
      readiness_checked_at: now
    }
  });

  const result = [];
  for (const page of pages) {
    const pageDebug = await facebookDebugToken(cfg, page.accessToken);
    const readiness = evaluateFacebookPageReadiness({ tasks: page.tasks, tokenInfo: pageDebug, grantedScopes, now });
    const [childRows] = await pool.query(
      `SELECT id FROM social_accounts WHERE user_id = ? AND platform = 'facebook' AND platform_account_id = ? AND account_type = ? LIMIT 1`,
      [userId, page.id, ACCOUNT_TYPES.FB_PAGE]
    );
    const childId = await upsertAccount(pool, {
      existingId: childRows[0]?.id || null,
      userId,
      values: {
        platform: 'facebook',
        platform_account_id: page.id,
        account_type: ACCOUNT_TYPES.FB_PAGE,
        parent_account_id: parentId,
        account_name: page.name,
        account_handle: page.name,
        profile_url: `https://facebook.com/${page.id}`,
        status: readiness.checks.tokenValid || !pageDebug ? 'CONNECTED' : 'NEEDS_REAUTH',
        oauth_connected: 1,
        access_token_encrypted: encryptToken(page.accessToken),
        refresh_token_encrypted: null,
        token_type: 'FB_PAGE',
        token_issued_at: now,
        token_expires_at: pageDebug?.expiresAt || null,
        scopes: grantedScopes.join(','),
        page_tasks_json: JSON.stringify(page.tasks),
        publish_ready: readiness.ready ? 1 : 0,
        readiness_json: JSON.stringify(readiness),
        readiness_checked_at: now
      }
    });
    result.push({ id: childId, pageId: page.id, name: page.name, ready: readiness.ready });
  }

  // Pages the user can no longer access: flag, never delete.
  const keepIds = pages.map((p) => p.id);
  await pool.query(
    `UPDATE social_accounts SET status = 'NEEDS_REAUTH', publish_ready = 0, last_error = 'PAGE_NO_LONGER_ACCESSIBLE'
     WHERE user_id = ? AND parent_account_id = ? AND account_type = ?
     ${keepIds.length ? `AND platform_account_id NOT IN (${keepIds.map(() => '?').join(',')})` : ''}`,
    [userId, parentId, ACCOUNT_TYPES.FB_PAGE, ...keepIds]
  );

  return { platform: 'facebook', parentId, count: result.length, pages: result };
}

/* -------------------------------------------------------------------------- */
/* Instagram connection                                                       */
/* -------------------------------------------------------------------------- */

export async function connectInstagram({ pool = getPool(), cfg, userId, code }) {
  const cap = await getMetaSchemaCapability(pool);
  const now = new Date();
  const short = await instagramExchangeCode(cfg, code);
  const long = await instagramExchangeLongLived(cfg, short.accessToken);
  const profile = await instagramFetchProfile(long.accessToken);
  const accountType = normalizeInstagramAccountType(profile.accountType);
  const expiresAt = secondsToDate(long.expiresIn);
  const scopes = short.permissions.length ? short.permissions : [];
  const readiness = evaluateInstagramReadiness({ accountType, scopes, tokenExpiresAt: expiresAt, now });

  const [rows] = await pool.query(
    `SELECT id FROM social_accounts WHERE user_id = ? AND platform = 'instagram' AND platform_account_id = ? LIMIT 1`,
    [userId, profile.id]
  );

  const values = {
    platform: 'instagram',
    platform_account_id: profile.id,
    account_name: profile.name,
    account_handle: profile.username ? `@${profile.username}` : `@ig_${profile.id}`,
    avatar_url: profile.avatarUrl,
    profile_url: profile.username ? `https://instagram.com/${profile.username}` : null,
    status: 'CONNECTED',
    oauth_connected: 1,
    access_token_encrypted: encryptToken(long.accessToken),
    token_expires_at: expiresAt,
    scopes: scopes.join(',') || null
  };
  if (cap) {
    Object.assign(values, {
      account_type: accountType,
      parent_account_id: null,
      token_type: 'IG_LONG_LIVED',
      token_issued_at: now,
      publish_ready: readiness.ready ? 1 : 0,
      readiness_json: JSON.stringify(readiness),
      readiness_checked_at: now
    });
  }
  const id = await upsertAccount(pool, { existingId: rows[0]?.id || null, userId, values });
  return { platform: 'instagram', id, count: 1, ready: readiness.ready, accountType };
}

/* -------------------------------------------------------------------------- */
/* Refresh, readiness re-check, scheduler pass                                */
/* -------------------------------------------------------------------------- */

function tokenAgeMs(account, now = new Date()) {
  const ref = account.token_last_refreshed_at || account.token_issued_at || account.last_synced_at || account.connected_at;
  const t = ref ? new Date(ref).getTime() : NaN;
  return Number.isNaN(t) ? Infinity : now.getTime() - t;
}

export async function refreshInstagramAccount({ pool = getPool(), account, now = new Date() }) {
  if (account.platform !== 'instagram') throw new MetaOAuthError('UNSUPPORTED', 'Only Instagram tokens can be refreshed.');
  if (!account.access_token_encrypted) throw new MetaOAuthError('NO_TOKEN', 'No token stored. Please reconnect the account.');
  if (account.token_expires_at && new Date(account.token_expires_at).getTime() <= now.getTime()) {
    throw new MetaOAuthError('TOKEN_EXPIRED', 'The Instagram token has expired and cannot be refreshed. Please reconnect.', { status: 401 });
  }
  if (tokenAgeMs(account, now) < DAY_MS) {
    throw new MetaOAuthError('TOKEN_TOO_NEW', 'Instagram tokens can only be refreshed after 24 hours.', { status: 429 });
  }
  const cap = await getMetaSchemaCapability(pool);
  const refreshed = await instagramRefreshToken(decryptToken(account.access_token_encrypted));
  const expiresAt = secondsToDate(refreshed.expiresIn);
  const sets = ['access_token_encrypted = ?', 'token_expires_at = ?', "status = 'CONNECTED'", 'last_synced_at = NOW()', 'last_error = NULL'];
  const params = [encryptToken(refreshed.accessToken), expiresAt];
  if (cap) {
    sets.push('token_last_refreshed_at = ?');
    params.push(now);
  }
  await pool.query(`UPDATE social_accounts SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, [...params, account.id, account.user_id]);
  return { expiresAt };
}

async function markNeedsReauth(pool, account, code) {
  await pool.query(
    `UPDATE social_accounts SET status = 'NEEDS_REAUTH', last_error = ? ${(await getMetaSchemaCapability(pool)) ? ', publish_ready = 0' : ''} WHERE id = ? AND user_id = ?`,
    [String(code).slice(0, 120), account.id, account.user_id]
  );
}

/** Re-check publishing readiness for one account. Writes only status/readiness columns. */
export async function checkAccountReadiness({ pool = getPool(), cfg, account, now = new Date() }) {
  if (isReconnectRequired(account)) {
    return { ready: false, checkedAt: now.toISOString(), checks: {}, reasons: ['RECONNECT_REQUIRED'] };
  }
  const cap = await getMetaSchemaCapability(pool);
  if (!cap) {
    return { ready: false, checkedAt: now.toISOString(), checks: {}, reasons: ['MIGRATION_REQUIRED'] };
  }
  if (!account.access_token_encrypted) {
    return { ready: false, checkedAt: now.toISOString(), checks: {}, reasons: ['NO_TOKEN'] };
  }
  let readiness;
  try {
    const token = decryptToken(account.access_token_encrypted);
    if (account.account_type === ACCOUNT_TYPES.FB_PAGE) {
      const info = await facebookDebugToken(cfg, token);
      const tasks = safeJsonArray(account.page_tasks_json);
      readiness = evaluateFacebookPageReadiness({ tasks, tokenInfo: info, grantedScopes: parseScopeList(account.scopes), now });
    } else if (account.platform === 'instagram') {
      const profile = await instagramFetchProfile(token);
      const type = normalizeInstagramAccountType(profile.accountType);
      readiness = evaluateInstagramReadiness({
        accountType: type,
        scopes: parseScopeList(account.scopes),
        tokenExpiresAt: account.token_expires_at ? new Date(account.token_expires_at) : null,
        now
      });
      if (type !== account.account_type) {
        await pool.query('UPDATE social_accounts SET account_type = ? WHERE id = ? AND user_id = ?', [type, account.id, account.user_id]);
      }
    } else {
      readiness = { ready: false, checkedAt: now.toISOString(), checks: {}, reasons: ['NOT_A_PUBLISH_TARGET'] };
    }
  } catch (err) {
    if (err instanceof MetaOAuthError && err.code === 'META_TOKEN_INVALID') {
      await markNeedsReauth(pool, account, 'TOKEN_INVALID');
      return { ready: false, checkedAt: now.toISOString(), checks: {}, reasons: ['TOKEN_INVALID_OR_EXPIRED'] };
    }
    throw err;
  }
  await pool.query(
    'UPDATE social_accounts SET publish_ready = ?, readiness_json = ?, readiness_checked_at = ? WHERE id = ? AND user_id = ?',
    [readiness.ready ? 1 : 0, JSON.stringify(readiness), now, account.id, account.user_id]
  );
  return readiness;
}

function safeJsonArray(raw) {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v.map((x) => String(x).toUpperCase()) : [];
  } catch {
    return [];
  }
}

/**
 * Scheduler pass: refresh Instagram long-lived tokens that expire within `windowDays`.
 * Independent of reminders and publishing. Per-account failures never abort the pass.
 */
export async function refreshDueInstagramTokens({ pool = getPool(), now = new Date(), windowDays = 7 } = {}) {
  const summary = { checked: 0, refreshed: 0, skipped: 0, failed: 0 };
  const horizon = new Date(now.getTime() + windowDays * DAY_MS);
  const [rows] = await pool.query(
    `SELECT * FROM social_accounts
     WHERE platform = 'instagram' AND oauth_connected = 1 AND status = 'CONNECTED'
       AND access_token_encrypted IS NOT NULL AND token_expires_at IS NOT NULL
       AND token_expires_at > ? AND token_expires_at <= ?`,
    [now, horizon]
  );
  for (const account of rows) {
    summary.checked += 1;
    try {
      await refreshInstagramAccount({ pool, account, now });
      summary.refreshed += 1;
    } catch (err) {
      if (err instanceof MetaOAuthError && err.code === 'TOKEN_TOO_NEW') {
        summary.skipped += 1;
      } else {
        summary.failed += 1;
        await markNeedsReauth(pool, account, err.code || 'REFRESH_FAILED').catch(() => {});
      }
    }
  }
  return summary;
}

/* -------------------------------------------------------------------------- */
/* Disconnect (parent/child aware)                                            */
/* -------------------------------------------------------------------------- */

async function revokeFacebookUserPermissions(parent) {
  try {
    const token = decryptToken(parent.access_token_encrypted);
    const qs = toForm({ access_token: token });
    await graphRequest(`${FB_GRAPH}/${encodeURIComponent(parent.platform_account_id)}/permissions?${qs.toString()}`, { method: 'DELETE' });
    return { revoked: true };
  } catch (err) {
    return { revoked: false, reason: err.code || 'REVOKE_FAILED' };
  }
}

/**
 * scope 'account'    -> remove only this row. A Page never triggers a Meta revoke and never touches its parent/siblings.
 * scope 'connection' -> revoke the Facebook user grant, delete the parent and all its Pages.
 * Rows without an account_type (legacy/manual/Instagram) are handled by the caller's existing logic.
 */
export async function disconnectFacebookAccount({ pool = getPool(), account, scope = 'account' }) {
  if (account.account_type === ACCOUNT_TYPES.FB_PAGE && scope !== 'connection') {
    await pool.query('DELETE FROM social_accounts WHERE id = ? AND user_id = ?', [account.id, account.user_id]);
    return { removed: 1, scope: 'account', revocation: { revoked: false, reason: 'PAGE_ONLY' } };
  }
  let parent = account;
  if (account.account_type === ACCOUNT_TYPES.FB_PAGE) {
    const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [account.parent_account_id, account.user_id]);
    if (!rows[0]) {
      await pool.query('DELETE FROM social_accounts WHERE id = ? AND user_id = ?', [account.id, account.user_id]);
      return { removed: 1, scope: 'account', revocation: { revoked: false, reason: 'PARENT_MISSING' } };
    }
    parent = rows[0];
  }
  const revocation = await revokeFacebookUserPermissions(parent);
  await pool.query('DELETE FROM social_accounts WHERE parent_account_id = ? AND user_id = ?', [parent.id, account.user_id]);
  await pool.query('DELETE FROM social_accounts WHERE id = ? AND user_id = ?', [parent.id, account.user_id]);
  return { removed: 'connection', scope: 'connection', revocation };
}
