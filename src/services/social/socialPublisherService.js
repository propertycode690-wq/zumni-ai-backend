import crypto from 'crypto';
import fs from 'fs';
import { getPool } from '../../db/pool.js';
import { decryptToken } from './tokenCrypto.js';
import { META_GRAPH_VERSION, getMetaSchemaCapability, checkAccountReadiness, ACCOUNT_TYPES } from './metaAccountService.js';
import { buildPublicMediaUrl, MediaUrlError } from './publishMediaSigner.js';
import { getPlatformOAuthConfig } from './socialOAuthService.js';

/**
 * Real Facebook Page + Instagram publishing (Phase 2).
 *
 * Meta docs verified (developers.facebook.com, Graph v27.0):
 *  - Facebook Page: POST /{page-id}/feed (message), /{page-id}/photos (url, caption -> {id, post_id}),
 *    /{page-id}/videos (file_url, description -> {id}). Page access token only, CREATE_CONTENT task.
 *  - Instagram (Instagram Login host graph.instagram.com): POST /{ig-id}/media (image_url | media_type=REELS + video_url, caption)
 *    -> container id; GET /{container-id}?fields=status_code,status (FINISHED|IN_PROGRESS|ERROR|EXPIRED|PUBLISHED);
 *    POST /{ig-id}/media_publish (creation_id) -> media id. A container is NOT a published post.
 *
 * Safety: tokens are decrypted only inside this module, sent in POST bodies/GET params to Meta only, and never logged
 * or returned. One (post, account) pair has exactly one publication row; publishing is claimed atomically.
 */

const FB_GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
const IG_GRAPH = `https://graph.instagram.com/${META_GRAPH_VERSION}`;

export const PUB_STATUS = Object.freeze({
  PENDING: 'PENDING',
  PUBLISHING: 'PUBLISHING',
  PROCESSING: 'PROCESSING',
  PUBLISHED: 'PUBLISHED',
  FAILED: 'FAILED'
});

const CLAIM_TTL_MS = 5 * 60 * 1000;

/** Automatic retry policy (Phase 3). Manual "Retry" by a user ignores these limits. */
export const BACKOFF_MINUTES = [2, 5, 15, 30, 60];
const parsedMaxAttempts = Number(process.env.SOCIAL_AUTO_PUBLISH_MAX_ATTEMPTS);
export const MAX_AUTO_ATTEMPTS = Number.isFinite(parsedMaxAttempts) && parsedMaxAttempts >= 1 ? Math.floor(parsedMaxAttempts) : 5;
export const AMBIGUOUS_CODES = ['ATTEMPT_INTERRUPTED', 'ATTEMPT_AMBIGUOUS'];

export function isAutoPublishEnabled() {
  return String(process.env.SOCIAL_AUTO_PUBLISH_ENABLED || '').toLowerCase() === 'true';
}

/** Backoff after the Nth failed attempt (1-based). Rate limits wait at least 15 minutes. */
export function computeNextRetryAt(attemptCount, code, now) {
  const idx = Math.min(Math.max(1, attemptCount), BACKOFF_MINUTES.length) - 1;
  let minutes = BACKOFF_MINUTES[idx];
  if (code === 'RATE_LIMITED') minutes = Math.max(minutes, 15);
  return new Date(now.getTime() + minutes * 60 * 1000);
}

/** target_accounts_json accepts { platform: accountId | accountId[] } or a plain id array. Returns unique ids. */
export function extractTargetIds(raw) {
  const value = typeof raw === 'string' ? parseJson(raw, null) : raw;
  const out = [];
  const push = (v) => { if (typeof v === 'string' && v.length > 0 && v.length <= 64) out.push(v); };
  if (Array.isArray(value)) value.forEach(push);
  else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) (Array.isArray(v) ? v : [v]).forEach(push);
  }
  return [...new Set(out)];
}
const READINESS_STALE_MS = 6 * 60 * 60 * 1000;
const IG_CAPTION_MAX = 2200;
const IG_IMAGE_MAX = 8 * 1024 * 1024;
const IG_VIDEO_MAX = 300 * 1024 * 1024;
const FB_IMAGE_MAX = 10 * 1024 * 1024;
const FB_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif']);
const VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime']);

export class PublishError extends Error {
  constructor(code, safeMessage, { retryable = false, status = 400, metaCode = null, subcode = null, reauth = false, ambiguous = false } = {}) {
    super(safeMessage);
    this.name = 'PublishError';
    this.code = code;
    this.safeMessage = safeMessage;
    this.retryable = retryable;
    this.statusCode = status;
    this.metaCode = metaCode;
    this.subcode = subcode;
    this.reauth = reauth;
    // true when a WRITE may have been accepted by Meta even though we got no definitive answer (network loss / 5xx-style transient)
    this.ambiguous = ambiguous;
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Removes anything that looks like a credential from provider-supplied text. */
export function sanitizeMetaMessage(text, secrets = []) {
  let out = String(text || '');
  for (const s of secrets) {
    if (s && typeof s === 'string' && s.length >= 6) out = out.split(s).join('[redacted]');
  }
  out = out
    .replace(/access_token=[^&\s"']+/gi, 'access_token=[redacted]')
    .replace(/\b(EA[A-Za-z0-9]{20,}|IG[A-Za-z0-9_-]{20,})\b/g, '[redacted]')
    .replace(/[A-Za-z0-9_\-]{48,}/g, '[redacted]');
  return out.replace(/\s+/g, ' ').trim().slice(0, 300);
}

const RATE_CODES = new Set([4, 17, 32, 341, 613, 80001, 80002]);

/** Maps a Meta error object to a typed PublishError. */
export function classifyMetaError(errObj, httpStatus, secrets = []) {
  const code = Number(errObj?.code);
  const sub = errObj?.error_subcode !== undefined ? Number(errObj.error_subcode) : null;
  const detail = sanitizeMetaMessage(errObj?.error_user_msg || errObj?.message || '', secrets);
  const withDetail = (base) => (detail ? `${base} (Meta: ${detail})` : base);
  const opts = { metaCode: Number.isFinite(code) ? code : null, subcode: sub, status: httpStatus || 400 };

  if (code === 190 || code === 102 || httpStatus === 401) {
    return new PublishError('TOKEN_INVALID', 'The access token is invalid or expired. Reconnect the account.', { ...opts, status: 401, reauth: true });
  }
  if (RATE_CODES.has(code)) {
    return new PublishError('RATE_LIMITED', 'Meta rate limit reached. Try again later.', { ...opts, status: 429, retryable: true });
  }
  if (sub === 2207042) {
    return new PublishError('DAILY_LIMIT_REACHED', 'The Instagram daily publishing limit has been reached.', { ...opts, retryable: false });
  }
  if (sub === 2207027 || code === 9007) {
    return new PublishError('MEDIA_NOT_READY', 'Instagram is still processing the media. Try again shortly.', { ...opts, retryable: true });
  }
  if (sub === 2207052 || sub === 2207003 || code === 389) {
    return new PublishError('MEDIA_FETCH_FAILED', 'Meta could not download the media from the public URL.', { ...opts, retryable: true });
  }
  if (sub === 2207004 || sub === 2207005 || sub === 2207009 || sub === 2207026 || code === 324 || code === 382) {
    return new PublishError('MEDIA_INVALID', withDetail('Meta rejected the media format, size or ratio.'), opts);
  }
  if (sub === 2207010 || sub === 2207040) {
    return new PublishError('CAPTION_INVALID', withDetail('The caption exceeds Instagram limits.'), opts);
  }
  if (sub === 2207050 || sub === 2207051 || code === 368) {
    return new PublishError('ACCOUNT_RESTRICTED', withDetail('Meta restricted publishing for this account or content.'), opts);
  }
  if (code === 506) {
    return new PublishError('DUPLICATE_CONTENT', 'Facebook rejected this as a duplicate of a recent post.', opts);
  }
  if (code === 10 || (code >= 200 && code <= 299)) {
    return new PublishError('PERMISSION_DENIED', withDetail('Missing permission or Page role to publish.'), { ...opts, status: 403 });
  }
  if (code === 1 || code === 2 || errObj?.is_transient === true) {
    return new PublishError('META_TRANSIENT', 'Meta had a temporary problem. Try again.', { ...opts, retryable: true });
  }
  return new PublishError('META_API_ERROR', withDetail('Meta rejected the request.'), opts);
}

async function callMeta({ url, method = 'POST', params = {}, token, deps }) {
  const doFetch = deps.fetch || globalThis.fetch;
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') form.set(k, String(v));
  let target = url;
  const init = {
    method,
    headers: { Accept: 'application/json' },
    ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(30_000) } : {})
  };
  if (method === 'POST') {
    form.set('access_token', token); // body, never URL, for writes
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = form.toString();
  } else {
    form.set('access_token', token);
    target = `${url}?${form.toString()}`;
  }
  let res;
  try {
    res = await doFetch(target, init);
  } catch {
    throw new PublishError('META_UNREACHABLE', 'Could not reach Meta. Try again later.', { retryable: true, status: 502, ambiguous: method === 'POST' });
  }
  let parseFailed = false;
  const data = await res.json().catch(() => {
    parseFailed = true;
    return {};
  });
  if (!res.ok || data?.error || parseFailed) {
    const e = classifyMetaError(data?.error || {}, res.status, [token]);
    if (method === 'POST' && (e.code === 'META_TRANSIENT' || res.status >= 500 || parseFailed)) {
      e.ambiguous = true;
      e.retryable = true;
    }
    throw e;
  }
  return data;
}

function nowOf(deps) {
  return deps.now ? deps.now() : new Date();
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function parseJson(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function postPlatforms(post) {
  const list = parseJson(post.platforms_json, null);
  const arr = Array.isArray(list) && list.length ? list : [post.platform];
  return arr.map((p) => String(p || '').toLowerCase());
}

function isPostParticipant(post, userId, { includeReviewer = false } = {}) {
  return post.user_id === userId || post.assigned_creator_id === userId || (includeReviewer && post.assigned_reviewer_id === userId);
}

/* -------------------------------------------------------------------------- */
/* Schema capability                                                          */
/* -------------------------------------------------------------------------- */

const POST_COLUMNS = ['published_at', 'publish_error', 'publish_results_json', 'target_accounts_json'];
let pubCapCache = { value: null, at: 0 };

export function resetPublishingCapabilityCache() {
  pubCapCache = { value: null, at: 0 };
}

export async function getPublishingSchemaCapability(pool) {
  const now = Date.now();
  if (pubCapCache.value && pubCapCache.value.publications && now - pubCapCache.at < 3600_000) return pubCapCache.value;
  if (pubCapCache.value && !pubCapCache.value.publications && now - pubCapCache.at < 60_000) return pubCapCache.value;
  const [rows] = await pool.query(
    `SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()
       AND (TABLE_NAME = 'social_post_publications' OR (TABLE_NAME = 'social_posts' AND COLUMN_NAME IN (${POST_COLUMNS.map(() => '?').join(',')})))`,
    POST_COLUMNS
  );
  const list = Array.isArray(rows) ? rows : [];
  const value = {
    publications: list.some((r) => r.TABLE_NAME === 'social_post_publications'),
    postColumns: list.filter((r) => r.TABLE_NAME === 'social_posts').length === POST_COLUMNS.length
  };
  pubCapCache = { value, at: now };
  return value;
}

/* -------------------------------------------------------------------------- */
/* Media resolution + validation                                              */
/* -------------------------------------------------------------------------- */

function attachmentIdFromPost(post) {
  if (post.attachment_id) return String(post.attachment_id);
  const m = /^\/api\/attachments\/([A-Za-z0-9_-]{1,64})\/file$/.exec(String(post.media_url || ''));
  return m ? m[1] : null;
}

/**
 * Resolves the post's media to a validated attachment. Only uploaded attachments (ownership-checked) are publishable;
 * arbitrary external URLs and local paths are never forwarded to Meta.
 */
export async function resolvePostMedia(post, deps) {
  const wantsMedia = Boolean(post.has_media || post.attachment_id || post.media_url);
  if (!wantsMedia) return { kind: 'none' };
  const attachmentId = attachmentIdFromPost(post);
  if (!attachmentId) {
    throw new PublishError('MEDIA_NOT_SUPPORTED', 'Only uploaded media can be published. Re-attach the file from your library.');
  }
  const getAttachment = deps.getAttachment || (async (id, uid) => (await import('../attachmentService.js')).AttachmentService.getAttachmentById(id, uid));
  const attachment = await getAttachment(attachmentId, post.user_id);
  if (!attachment) {
    throw new PublishError('MEDIA_NOT_FOUND', 'The attached media was not found or is not owned by the post owner.');
  }
  const mime = String(attachment.mime_type || '').toLowerCase();
  const kind = mime.startsWith('video/') ? 'video' : mime.startsWith('image/') ? 'image' : 'unknown';
  if (kind === 'unknown') throw new PublishError('MEDIA_INVALID', 'The attached file is not an image or video.');
  const exists = deps.fileExists || ((p) => fs.existsSync(p));
  if (attachment.storage_path && !exists(attachment.storage_path)) {
    throw new PublishError('MEDIA_NOT_FOUND', 'The media file is missing from storage.');
  }
  return { kind, mime, attachmentId, size: Number(attachment.file_size ?? attachment.size ?? 0) || 0 };
}

function validateMediaForPlatform(platform, media, caption) {
  if (platform === 'instagram') {
    if (media.kind === 'none') throw new PublishError('MEDIA_REQUIRED', 'Instagram posts need an image or video.');
    if (caption.length > IG_CAPTION_MAX) throw new PublishError('CAPTION_INVALID', `Instagram captions are limited to ${IG_CAPTION_MAX} characters.`);
    if (media.kind === 'image') {
      if (media.mime !== 'image/jpeg') throw new PublishError('MEDIA_INVALID', 'Instagram only accepts JPEG images. Convert the image to JPEG.');
      if (media.size > IG_IMAGE_MAX) throw new PublishError('MEDIA_INVALID', 'Instagram images must be 8 MB or smaller.');
    } else {
      if (!VIDEO_MIMES.has(media.mime)) throw new PublishError('MEDIA_INVALID', 'Instagram videos must be MP4 or MOV.');
      if (media.size > IG_VIDEO_MAX) throw new PublishError('MEDIA_INVALID', 'Instagram videos must be 300 MB or smaller.');
    }
    return;
  }
  // facebook
  if (media.kind === 'none') {
    if (!caption) throw new PublishError('POST_EMPTY', 'The post has no text or media to publish.');
    return;
  }
  if (media.kind === 'image') {
    if (!FB_IMAGE_MIMES.has(media.mime)) throw new PublishError('MEDIA_INVALID', 'Facebook photo posts accept JPEG, PNG or GIF images.');
    if (media.size > FB_IMAGE_MAX) throw new PublishError('MEDIA_INVALID', 'Facebook images must be 10 MB or smaller.');
  } else if (!VIDEO_MIMES.has(media.mime)) {
    throw new PublishError('MEDIA_INVALID', 'Facebook videos must be MP4 or MOV.');
  }
}

function mediaPublicUrl(media, deps) {
  try {
    return (deps.buildMediaUrl || buildPublicMediaUrl)({ attachmentId: media.attachmentId, mimeType: media.mime, now: nowOf(deps) });
  } catch (err) {
    if (err instanceof MediaUrlError) {
      throw new PublishError(err.code, err.message);
    }
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/* Platform publishers                                                        */
/* -------------------------------------------------------------------------- */

async function publishFacebookPage({ account, token, caption, media, title, deps }) {
  if (account.account_type !== ACCOUNT_TYPES.FB_PAGE) {
    throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'Only a connected Facebook Page can publish. A personal Facebook login cannot.');
  }
  const pageId = account.platform_account_id;
  if (!pageId) throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'The Facebook Page id is missing. Reconnect the Page.');

  if (media.kind === 'none') {
    const d = await callMeta({ url: `${FB_GRAPH}/${encodeURIComponent(pageId)}/feed`, params: { message: caption }, token, deps });
    if (!d?.id) throw new PublishError('META_INVALID_RESPONSE', 'Facebook did not return a post id.', { retryable: true, ambiguous: true });
    return { externalId: String(d.id), url: `https://www.facebook.com/${d.id}` };
  }
  const fileUrl = mediaPublicUrl(media, deps);
  if (media.kind === 'image') {
    const d = await callMeta({ url: `${FB_GRAPH}/${encodeURIComponent(pageId)}/photos`, params: { url: fileUrl, caption, published: 'true' }, token, deps });
    const id = d?.post_id || d?.id;
    if (!id) throw new PublishError('META_INVALID_RESPONSE', 'Facebook did not return a photo post id.', { retryable: true, ambiguous: true });
    return { externalId: String(id), url: `https://www.facebook.com/${id}` };
  }
  const d = await callMeta({
    url: `${FB_GRAPH}/${encodeURIComponent(pageId)}/videos`,
    params: { file_url: fileUrl, description: caption, title: title ? String(title).slice(0, 100) : undefined, published: 'true' },
    token,
    deps
  });
  if (!d?.id) throw new PublishError('META_INVALID_RESPONSE', 'Facebook did not return a video id.', { retryable: true, ambiguous: true });
  // Video id is returned immediately; Facebook finishes transcoding asynchronously (best-effort URL).
  return { externalId: String(d.id), url: `https://www.facebook.com/watch/?v=${d.id}` };
}

async function igContainerStatus({ containerId, token, deps }) {
  const d = await callMeta({ url: `${IG_GRAPH}/${encodeURIComponent(containerId)}`, method: 'GET', params: { fields: 'status_code,status' }, token, deps });
  return { statusCode: String(d.status_code || '').toUpperCase(), detail: d.status ? String(d.status).slice(0, 200) : null };
}

/**
 * Drives an Instagram container to a published media id. NEVER treats container creation as success.
 * Returns { published:true, externalId, url } or { processing:true, containerId } when Meta is still working.
 */
async function runInstagram({ account, token, caption, media, existingContainerId, onContainer, deps }) {
  if (account.platform !== 'instagram' || ![ACCOUNT_TYPES.IG_BUSINESS, ACCOUNT_TYPES.IG_CREATOR].includes(account.account_type)) {
    throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'Only a connected Instagram Business or Creator account can publish.');
  }
  const igId = account.platform_account_id;
  if (!igId) throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'The Instagram account id is missing. Reconnect the account.');

  let containerId = existingContainerId || null;

  if (containerId) {
    // A container from an earlier attempt may already be done: never create a second one (prevents duplicates).
    const st = await igContainerStatus({ containerId, token, deps });
    if (st.statusCode === 'PUBLISHED') return { published: true, externalId: null, url: null, note: 'ALREADY_PUBLISHED' };
    if (st.statusCode === 'ERROR' || st.statusCode === 'EXPIRED') containerId = null; // discard, start clean
    else if (st.statusCode !== 'FINISHED' && st.statusCode !== 'IN_PROGRESS') containerId = null;
  }

  if (!containerId) {
    const mediaUrl = mediaPublicUrl(media, deps);
    const params = media.kind === 'image'
      ? { image_url: mediaUrl, caption }
      : { media_type: 'REELS', video_url: mediaUrl, caption };
    const created = await callMeta({ url: `${IG_GRAPH}/${encodeURIComponent(igId)}/media`, params, token, deps });
    if (!created?.id) throw new PublishError('META_INVALID_RESPONSE', 'Instagram did not return a container id.', { retryable: true });
    containerId = String(created.id);
    if (onContainer) await onContainer(containerId);
  }

  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const interval = deps.pollIntervalMs ?? 3000;
  const budget = deps.pollBudgetMs ?? 45_000;
  let waited = 0;
  for (;;) {
    const st = await igContainerStatus({ containerId, token, deps });
    if (st.statusCode === 'FINISHED') break;
    if (st.statusCode === 'PUBLISHED') return { published: true, externalId: null, url: null, note: 'ALREADY_PUBLISHED' };
    if (st.statusCode === 'ERROR') {
      throw new PublishError('MEDIA_PROCESSING_FAILED', `Instagram could not process the media${st.detail ? ` (${sanitizeMetaMessage(st.detail, [token])})` : ''}.`, { retryable: false });
    }
    if (st.statusCode === 'EXPIRED') {
      throw new PublishError('CONTAINER_EXPIRED', 'The Instagram media container expired. Retry to create a new one.', { retryable: true });
    }
    if (waited >= budget) return { processing: true, containerId };
    await sleep(interval);
    waited += interval;
  }

  const pub = await callMeta({ url: `${IG_GRAPH}/${encodeURIComponent(igId)}/media_publish`, params: { creation_id: containerId }, token, deps });
  if (!pub?.id) throw new PublishError('META_INVALID_RESPONSE', 'Instagram did not return a published media id.', { retryable: true, ambiguous: true });
  const mediaId = String(pub.id);
  let permalink = null;
  try {
    const p = await callMeta({ url: `${IG_GRAPH}/${encodeURIComponent(mediaId)}`, method: 'GET', params: { fields: 'permalink' }, token, deps });
    permalink = typeof p.permalink === 'string' && /^https:\/\//.test(p.permalink) ? p.permalink : null;
  } catch {
    // permalink is best-effort; the media id is the proof of publication
  }
  return { published: true, externalId: mediaId, url: permalink };
}

/* -------------------------------------------------------------------------- */
/* Persistence of publications                                                */
/* -------------------------------------------------------------------------- */

export function toResult(row, accountLabel) {
  return {
    publicationId: row.id,
    accountId: row.account_id,
    accountName: row.account_label || accountLabel || null,
    platform: row.platform,
    status: row.status,
    externalPostId: row.external_post_id || null,
    externalPostUrl: row.external_post_url || null,
    error: row.error_message || null,
    errorCode: row.error_code || null,
    retryable: Boolean(row.retryable),
    attemptCount: Number(row.attempt_count || 0),
    lastAttemptAt: row.last_attempt_at || null,
    nextRetryAt: row.next_retry_at || null,
    triggerSource: row.trigger_source || null,
    publishedAt: row.published_at || null
  };
}

async function ensurePublicationRow(pool, { postId, userId, account, trigger = 'MANUAL' }) {
  await pool.query(
    `INSERT IGNORE INTO social_post_publications (id, post_id, user_id, account_id, platform, account_label, status, trigger_source)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
    [newId('spub'), postId, userId, account.id, account.platform, String(account.account_name || account.account_handle || '').slice(0, 160), trigger]
  );
}

/**
 * Atomic claim. Exactly one caller can move a row PENDING/FAILED/(expired PUBLISHING)/(idle PROCESSING) -> PUBLISHING.
 * PUBLISHED rows are never claimable, so a duplicate request cannot publish twice.
 */
async function claimPublication(pool, { postId, accountId, userId, now, countAttempt = true, auto = false }) {
  const until = new Date(now.getTime() + CLAIM_TTL_MS);
  if (auto) {
    // Automatic claim honours the retry policy: a FAILED row is only claimable when it is retryable, its backoff has
    // elapsed and attempts remain. Ambiguous Facebook attempts are retryable = 0 and therefore never auto-claimed.
    const [res] = await pool.query(
      `UPDATE social_post_publications
       SET status = 'PUBLISHING', attempt_count = attempt_count + CASE WHEN status = 'PROCESSING' THEN 0 ELSE ? END, last_attempt_at = ?, claimed_until = ?, trigger_source = 'AUTO'
       WHERE post_id = ? AND account_id = ? AND user_id = ?
         AND (status = 'PENDING'
              OR (status = 'FAILED' AND retryable = 1 AND next_retry_at IS NOT NULL AND next_retry_at <= ? AND attempt_count < ?)
              OR (status = 'PROCESSING' AND (claimed_until IS NULL OR claimed_until < ?)))`,
      [countAttempt ? 1 : 0, now, until, postId, accountId, userId, now, MAX_AUTO_ATTEMPTS, now]
    );
    return Number(res?.affectedRows || 0) === 1;
  }
  const [res] = await pool.query(
    `UPDATE social_post_publications
     SET status = 'PUBLISHING', attempt_count = attempt_count + ?, last_attempt_at = ?, claimed_until = ?
     WHERE post_id = ? AND account_id = ? AND user_id = ?
       AND (status = 'PENDING' OR status = 'FAILED'
            OR (status = 'PROCESSING' AND (claimed_until IS NULL OR claimed_until < ?))
            OR (status = 'PUBLISHING' AND claimed_until < ?))`,
    [countAttempt ? 1 : 0, now, until, postId, accountId, userId, now, now]
  );
  return Number(res?.affectedRows || 0) === 1;
}

async function loadPublication(pool, { postId, accountId, userId }) {
  const [rows] = await pool.query(
    'SELECT * FROM social_post_publications WHERE post_id = ? AND account_id = ? AND user_id = ? LIMIT 1',
    [postId, accountId, userId]
  );
  return rows[0] || null;
}

async function writePublication(pool, row, fields, { fenced = false, expectedStatuses = null } = {}) {
  const cols = Object.keys(fields);
  let where = 'WHERE id = ? AND user_id = ?';
  const whereParams = [row.id, row.user_id];
  if (fenced) {
    where += " AND status = 'PUBLISHING' AND claimed_until = ?";
    whereParams.push(row.claimed_until);
  } else if (Array.isArray(expectedStatuses) && expectedStatuses.length > 0) {
    where += ` AND status IN (${expectedStatuses.map(() => '?').join(',')})`;
    whereParams.push(...expectedStatuses);
  }
  const [res] = await pool.query(
    `UPDATE social_post_publications SET ${cols.map((c) => `${c} = ?`).join(', ')} ${where}`,
    [...cols.map((c) => fields[c]), ...whereParams]
  );
  return Number(res?.affectedRows ?? 1) > 0;
}

/**
 * A stale PUBLISHING claim means the previous worker died mid-attempt.
 *  - Instagram: safe to retry automatically (an existing container is reused, a published container is detected).
 *  - Facebook: Meta may have accepted the post, and Graph has no idempotency key, so it is NOT auto-retried; the
 *    reconciliation pass checks the Page feed, otherwise an explicit user retry is required.
 */
async function recoverInterrupted(pool, { postId, userId, now }) {
  await pool.query(
    `UPDATE social_post_publications
     SET status = 'FAILED', error_code = 'ATTEMPT_INTERRUPTED', claimed_until = NULL,
         retryable = CASE WHEN platform = 'instagram' THEN 1 ELSE 0 END,
         next_retry_at = CASE WHEN platform = 'instagram' THEN ? ELSE NULL END,
         error_message = 'A previous attempt was interrupted. Check the destination before retrying to avoid a duplicate.'
     WHERE post_id = ? AND user_id = ? AND status = 'PUBLISHING' AND claimed_until < ?`,
    [now, postId, userId, now]
  );
}

/* -------------------------------------------------------------------------- */
/* Post-level summary                                                         */
/* -------------------------------------------------------------------------- */

/**
 * POST STATUS LIFECYCLE (single source of truth; the frontend renders exactly these values)
 *   SCHEDULED  no publication attempt has started yet (or the schedule/content was edited and failed accounts were reset)
 *   PUBLISHING at least one account is in flight OR waiting for an automatic retry (auto-publishing enabled,
 *              retryable failure, attempts left). Nothing has finally failed yet.
 *   PUBLISHED  every account published.
 *   PARTIAL    nothing in flight/waiting, at least one account PUBLISHED and at least one FAILED for good.
 *   FAILED     nothing in flight/waiting, no account published, at least one FAILED for good.
 *   CANCELLED  untouched by publishing.
 * "FAILED for good" = non-retryable, retries exhausted, or retryable while auto-publishing is disabled (needs a manual retry).
 * Priority: PUBLISHED > PUBLISHING > PARTIAL > FAILED. Account rows keep their own status, nextRetryAt and error.
 */
async function syncPostSummary(pool, { postId, cap, now }) {
  const [rows] = await pool.query('SELECT * FROM social_post_publications WHERE post_id = ? ORDER BY created_at ASC', [postId]);
  const results = rows.map((r) => toResult(r));
  // Removed/retired targets stay in history but must not block the remaining accounts from reaching PUBLISHED.
  const activeRows = rows.filter((r) => !(r.status === PUB_STATUS.FAILED && (r.error_code === 'TARGET_REMOVED' || r.error_code === 'ACCOUNT_REMOVED')));
  const published = activeRows.filter((r) => r.status === PUB_STATUS.PUBLISHED).length;
  const failed = activeRows.filter((r) => r.status === PUB_STATUS.FAILED);
  // A failed row that the automatic publisher will still retry is "in flight", not failed.
  const autoOn = isAutoPublishEnabled();
  const willAutoRetry = (r) => autoOn && r.status === PUB_STATUS.FAILED && Number(r.retryable) === 1 && Number(r.attempt_count) < MAX_AUTO_ATTEMPTS;
  const inFlight = activeRows.filter((r) => [PUB_STATUS.PENDING, PUB_STATUS.PUBLISHING, PUB_STATUS.PROCESSING].includes(r.status) || willAutoRetry(r)).length;

  let postStatus = null;
  if (activeRows.length > 0 && published === activeRows.length) postStatus = 'PUBLISHED';
  else if (inFlight > 0) postStatus = 'PUBLISHING';
  else if (failed.length > 0) postStatus = published > 0 ? 'PARTIAL' : 'FAILED';

  // A cancelled post keeps its CANCELLED status; only the per-account results are refreshed.
  const [postRows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [postId]);
  if (postRows[0] && (String(postRows[0].status || '').toUpperCase() === 'CANCELLED' || postRows[0].cancelled_at)) postStatus = null;

  if (postStatus && cap.postColumns) {
    const errorText = failed.length ? failed.map((r) => `${r.platform}: ${r.error_message || r.error_code}`).join(' | ').slice(0, 490) : null;
    await pool.query(
      `UPDATE social_posts SET status = ?, published_at = ?, publish_error = ?, publish_results_json = ? WHERE id = ?`,
      [postStatus, postStatus === 'PUBLISHED' ? now : null, errorText, JSON.stringify(results), postId]
    );
  } else if (cap.postColumns) {
    await pool.query('UPDATE social_posts SET publish_results_json = ? WHERE id = ?', [JSON.stringify(results), postId]);
  } else if (postStatus) {
    await pool.query('UPDATE social_posts SET status = ? WHERE id = ?', [postStatus, postId]);
  }
  return { postStatus: postStatus || null, results };
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

async function loadAuthorizedPost(pool, { postId, userId, forPublish }) {
  const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [postId]);
  const post = rows[0];
  // Same response for "missing" and "not yours" so ids cannot be probed.
  if (!post || !isPostParticipant(post, userId, { includeReviewer: !forPublish })) {
    throw new PublishError('POST_NOT_FOUND', 'Post not found or unauthorized.', { status: 404 });
  }
  return post;
}

async function requireSchema(pool) {
  const meta = await getMetaSchemaCapability(pool);
  const cap = await getPublishingSchemaCapability(pool);
  if (!meta || !cap.publications) {
    throw new PublishError('MIGRATION_REQUIRED', 'Publishing is not available yet: the database update has not been applied.', { status: 503 });
  }
  return cap;
}

async function ensureReadiness(pool, account, deps) {
  const stale = !account.readiness_checked_at || nowOf(deps).getTime() - new Date(account.readiness_checked_at).getTime() > READINESS_STALE_MS;
  if (!stale) return account;
  const recheck = deps.recheckReadiness || (async (acc) => {
    const cfg = getPlatformOAuthConfig(acc.platform);
    if (!cfg || !cfg.clientId || !cfg.clientSecret) return null;
    return checkAccountReadiness({ pool, cfg, account: acc });
  });
  try {
    await recheck(account);
  } catch {
    // keep stored readiness; the publish call itself will surface token problems
  }
  const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [account.id, account.user_id]);
  return rows[0] || account;
}

function assertAccountReady(account, now) {
  if (account.platform !== 'facebook' && account.platform !== 'instagram') {
    throw new PublishError('PLATFORM_UNSUPPORTED', 'Only Facebook and Instagram accounts can be published to.');
  }
  if (!account.oauth_connected || !account.access_token_encrypted) {
    throw new PublishError('ACCOUNT_NOT_READY', 'This account is not connected through OAuth. Connect it first.');
  }
  if (account.status === 'NEEDS_REAUTH') {
    throw new PublishError('TOKEN_INVALID', 'This account needs to be reconnected.', { reauth: true });
  }
  if (account.token_expires_at && new Date(account.token_expires_at).getTime() <= now.getTime()) {
    throw new PublishError('TOKEN_INVALID', 'The access token has expired. Reconnect the account.', { reauth: true });
  }
  if (!account.publish_ready) {
    const reasons = parseJson(account.readiness_json, null)?.reasons;
    throw new PublishError('ACCOUNT_NOT_READY', `This account is not publish-ready${Array.isArray(reasons) && reasons.length ? ` (${reasons.join(', ')})` : ''}. Run a readiness check.`);
  }
}

async function executeOne({ pool, post, account, row, caption, media, deps, now }) {
  const token = decryptToken(account.access_token_encrypted);
  const platform = account.platform;
  validateMediaForPlatform(platform, media, caption);

  if (platform === 'facebook') {
    return { ...(await publishFacebookPage({ account, token, caption, media, title: post.title, deps })), published: true };
  }
  return runInstagram({
    account,
    token,
    caption,
    media,
    existingContainerId: row.container_id || null,
    onContainer: (containerId) => writePublication(pool, row, { container_id: containerId }, { fenced: true }),
    deps
  });
}

async function persistOutcome(pool, row, account, outcome, now) {
  if (outcome.published) {
    await writePublication(pool, row, {
      status: PUB_STATUS.PUBLISHED,
      external_post_id: outcome.externalId || null,
      external_post_url: outcome.url || null,
      published_at: now,
      claimed_until: null,
      error_code: null,
      error_message: null,
      retryable: 0,
      next_retry_at: null
    }, { fenced: true });
  } else if (outcome.processing) {
    await writePublication(pool, row, {
      status: PUB_STATUS.PROCESSING,
      container_id: outcome.containerId,
      claimed_until: null,
      error_code: null,
      error_message: null,
      retryable: 0
    }, { fenced: true });
  }
}

async function persistFailure(pool, row, account, err, now) {
  const e = err instanceof PublishError ? err : new PublishError('PUBLISH_FAILED', 'Publishing failed unexpectedly.', { status: 500 });
  console.warn(`[SocialPublisher] publication ${row.id} failed: ${e.code}${e.metaCode ? ` (meta ${e.metaCode}${e.subcode ? `/${e.subcode}` : ''})` : ''}`);
  let code = e.code;
  let message = e.safeMessage;
  let retryable = e.retryable;
  const isFacebook = (account?.platform || row.platform) === 'facebook';
  if (isFacebook && e.ambiguous) {
    // Meta may have created the post. Never auto-retry; reconcile against the Page feed or require an explicit retry.
    code = 'ATTEMPT_AMBIGUOUS';
    message = 'Facebook did not confirm whether the post was created. It will be checked against the Page; retry manually only if it is missing.';
    retryable = false;
  }
  let nextRetryAt = null;
  if (retryable) {
    if (Number(row.attempt_count) >= MAX_AUTO_ATTEMPTS) {
      retryable = false;
      code = 'RETRIES_EXHAUSTED';
      message = `Gave up after ${row.attempt_count} attempts: ${message}`;
    } else {
      nextRetryAt = computeNextRetryAt(Number(row.attempt_count) || 1, e.code, now);
    }
  }
  await writePublication(pool, row, {
    status: PUB_STATUS.FAILED,
    error_code: code,
    error_message: message.slice(0, 490),
    retryable: retryable ? 1 : 0,
    next_retry_at: nextRetryAt,
    claimed_until: null
  }, { fenced: true });
  if (e.reauth && account) {
    await pool.query(
      "UPDATE social_accounts SET status = 'NEEDS_REAUTH', publish_ready = 0, last_error = ? WHERE id = ? AND user_id = ?",
      ['TOKEN_INVALID', account.id, account.user_id]
    );
  }
}

/**
 * Publish an APPROVED post to the selected accounts (or retry / resume existing publications).
 * Safe to call repeatedly: PUBLISHED publications are returned as-is and never re-sent.
 */
export async function publishPost({ pool = getPool(), userId, postId, accountIds = null, retryFailedOnly = false, auto = false, deps = {} }) {
  const cap = await requireSchema(pool);
  const post = await loadAuthorizedPost(pool, { postId, userId, forPublish: true });
  const trigger = auto ? 'AUTO' : 'MANUAL';

  if (String(post.status || '').toUpperCase() === 'CANCELLED' || post.cancelled_at) {
    throw new PublishError('POST_CANCELLED', 'A cancelled post cannot be published.', { status: 409 });
  }
  if (String(post.approval_status || '').toUpperCase() !== 'APPROVED') {
    throw new PublishError('NOT_APPROVED', 'Only APPROVED posts can be published.', { status: 409 });
  }

  const now = nowOf(deps);
  if (auto) {
    // Automatic publishing re-verifies the schedule at the moment of publishing: never early, never without a due time.
    const due = post.scheduled_at_utc ? new Date(String(post.scheduled_at_utc).includes('T') || post.scheduled_at_utc instanceof Date ? post.scheduled_at_utc : `${String(post.scheduled_at_utc).replace(' ', 'T')}Z`) : null;
    // Applies to retries too: a post rescheduled into the future holds all automatic work until its new time.
    if (!due || Number.isNaN(due.getTime()) || due.getTime() > now.getTime()) {
      throw new PublishError('NOT_DUE', 'The scheduled time has not arrived yet.', { status: 409 });
    }
  }
  await recoverInterrupted(pool, { postId, userId, now });

  // Target resolution: explicit ids -> existing publications (resume/retry) -> error
  let targetIds = Array.isArray(accountIds) ? [...new Set(accountIds.filter(Boolean).map(String))] : [];
  if (targetIds.length === 0) {
    const [existing] = await pool.query('SELECT * FROM social_post_publications WHERE post_id = ? AND user_id = ?', [postId, userId]);
    targetIds = existing
      .filter((r) => r.account_id && (auto || !retryFailedOnly || r.status === PUB_STATUS.FAILED || r.status === PUB_STATUS.PROCESSING))
      .map((r) => r.account_id);
    if (auto) targetIds = [...new Set([...extractTargetIds(post.target_accounts_json), ...targetIds])];
  }
  if (targetIds.length === 0) {
    throw new PublishError('NO_TARGET_ACCOUNTS', 'Select at least one Facebook Page or Instagram account to publish to.');
  }
  if (targetIds.length > 10) {
    throw new PublishError('TOO_MANY_TARGETS', 'Select at most 10 accounts per publish request.');
  }

  // Account ownership: every target must belong to the acting user. If a single explicit account is missing, fail 404;
  // in multi-target or auto runs, isolate missing/deleted accounts so healthy accounts still publish.
  const accounts = [];
  const missingTargetIds = [];
  for (const id of targetIds) {
    const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [id, userId]);
    if (!rows[0]) {
      if (targetIds.length === 1) {
        throw new PublishError('ACCOUNT_NOT_FOUND', 'A selected account was not found or is not yours.', { status: 404 });
      }
      missingTargetIds.push(id);
      continue;
    }
    accounts.push(rows[0]);
  }
  for (const missingId of missingTargetIds) {
    await pool.query(
      `UPDATE social_post_publications
       SET status = 'FAILED', retryable = 0, claimed_until = NULL, next_retry_at = NULL,
           error_code = 'ACCOUNT_REMOVED', error_message = 'This connected account was disconnected or removed.'
       WHERE post_id = ? AND account_id = ? AND user_id = ? AND status <> 'PUBLISHED'`,
      [postId, missingId, userId]
    );
  }

  const platforms = postPlatforms(post);
  const caption = String(post.content || post.title || '').trim();
  let mediaResolved = null;
  let mediaError = null;
  try {
    mediaResolved = await resolvePostMedia(post, deps);
  } catch (err) {
    mediaError = err;
  }

  const outcomes = [];
  for (const rawAccount of accounts) {
    await ensurePublicationRow(pool, { postId, userId, account: rawAccount, trigger });
    const claimed = await claimPublication(pool, { postId, accountId: rawAccount.id, userId, now, auto });
    let row = await loadPublication(pool, { postId, accountId: rawAccount.id, userId });

    if (!claimed) {
      // PUBLISHED (duplicate request) or actively PUBLISHING elsewhere: report, never re-send.
      outcomes.push(toResult(row, rawAccount.account_name));
      continue;
    }

    let account = rawAccount;
    try {
      if (!platforms.includes(account.platform)) {
        throw new PublishError('PLATFORM_MISMATCH', `This post is not set up for ${account.platform}.`);
      }
      account = await ensureReadiness(pool, account, deps);
      assertAccountReady(account, now);
      if (mediaError) throw mediaError;
      const outcome = await executeOne({ pool, post, account, row, caption, media: mediaResolved, deps, now });
      await persistOutcome(pool, row, account, outcome, now);
    } catch (err) {
      await persistFailure(pool, row, account, err, now);
    }
    row = await loadPublication(pool, { postId, accountId: rawAccount.id, userId });
    outcomes.push(toResult(row, rawAccount.account_name));
  }

  const summary = await syncPostSummary(pool, { postId, cap, now });
  return { postId, postStatus: summary.postStatus, results: outcomes, publications: summary.results };
}

/** Advances Instagram containers that were still processing when the original request returned. */
export async function refreshProcessing({ pool = getPool(), userId, postId, deps = {} }) {
  const cap = await requireSchema(pool);
  const post = await loadAuthorizedPost(pool, { postId, userId, forPublish: true });
  if (String(post.status || '').toUpperCase() === 'CANCELLED' || post.cancelled_at) {
    throw new PublishError('POST_CANCELLED', 'A cancelled post cannot be published.', { status: 409 });
  }
  if (String(post.approval_status || '').toUpperCase() !== 'APPROVED') {
    throw new PublishError('NOT_APPROVED', 'Only APPROVED posts can be published.', { status: 409 });
  }
  const now = nowOf(deps);
  if (String(post.status || '').toUpperCase() === 'SCHEDULED' && post.scheduled_at_utc) {
    const due = new Date(String(post.scheduled_at_utc).includes('T') || post.scheduled_at_utc instanceof Date ? post.scheduled_at_utc : `${String(post.scheduled_at_utc).replace(' ', 'T')}Z`);
    if (!Number.isNaN(due.getTime()) && due.getTime() > now.getTime()) {
      throw new PublishError('NOT_DUE', 'The post was rescheduled to the future and cannot be published yet.', { status: 409 });
    }
  }
  const [rows] = await pool.query('SELECT * FROM social_post_publications WHERE post_id = ? AND user_id = ?', [postId, userId]);
  const processing = rows.filter((r) => r.status === PUB_STATUS.PROCESSING && r.account_id);

  let media = null;
  for (const pending of processing) {
    const claimed = await claimPublication(pool, { postId, accountId: pending.account_id, userId, now, countAttempt: false });
    if (!claimed) continue;
    const row = await loadPublication(pool, { postId, accountId: pending.account_id, userId });
    const [accRows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [pending.account_id, userId]);
    const account = accRows[0];
    try {
      if (!account) throw new PublishError('ACCOUNT_NOT_FOUND', 'The account was removed.');
      assertAccountReady(account, now);
      if (!media) media = await resolvePostMedia(post, deps);
      const caption = String(post.content || post.title || '').trim();
      const outcome = await executeOne({ pool, post, account, row, caption, media, deps: { ...deps, pollBudgetMs: 0 }, now });
      await persistOutcome(pool, row, account, outcome, now);
    } catch (err) {
      await persistFailure(pool, row, account, err, now);
    }
  }
  const summary = await syncPostSummary(pool, { postId, cap, now });
  return { postId, postStatus: summary.postStatus, publications: summary.results };
}

export async function listPublications({ pool = getPool(), userId, postId }) {
  const cap = await getPublishingSchemaCapability(pool);
  const post = await loadAuthorizedPost(pool, { postId, userId, forPublish: false });
  if (!cap.publications) return { postId, postStatus: post.status || null, publications: [], schemaReady: false };
  const [rows] = await pool.query('SELECT * FROM social_post_publications WHERE post_id = ? ORDER BY created_at ASC', [postId]);
  return { postId, postStatus: post.status || null, publications: rows.map((r) => toResult(r)), schemaReady: true };
}

export async function getPublication({ pool = getPool(), userId, publicationId }) {
  const cap = await getPublishingSchemaCapability(pool);
  if (!cap.publications) throw new PublishError('MIGRATION_REQUIRED', 'Publishing is not available yet: the database update has not been applied.', { status: 503 });
  const [rows] = await pool.query('SELECT * FROM social_post_publications WHERE id = ?', [publicationId]);
  const row = rows[0];
  if (!row) throw new PublishError('PUBLICATION_NOT_FOUND', 'Publication not found.', { status: 404 });
  // Authorize through the parent post (owner / creator / reviewer), never through the id alone.
  await loadAuthorizedPost(pool, { postId: row.post_id, userId, forPublish: false }).catch(() => {
    throw new PublishError('PUBLICATION_NOT_FOUND', 'Publication not found.', { status: 404 });
  });
  return toResult(row);
}

/**
 * Facebook has no idempotency key. After an interrupted/ambiguous attempt, look for the post on the Page before anyone
 * retries. A match (same text, created at/after the attempt) is recorded as PUBLISHED. No match leaves the row FAILED with
 * OUTCOME_UNKNOWN: it is never auto-retried, a user must confirm with an explicit retry.
 * LIMITATION: matching is by identical text + time window against /{page-id}/feed (recent 25). Edited text, identical repeated text, or a feed read that needs permissions we may not hold all end as OUTCOME_UNKNOWN (never an automatic resend).
 */
export async function reconcileFacebookPublication({ pool = getPool(), row, post, deps = {} }) {
  const now = nowOf(deps);
  const [accRows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [row.account_id, row.user_id]);
  const account = accRows[0];
  if (!account || account.account_type !== ACCOUNT_TYPES.FB_PAGE || !account.access_token_encrypted) return { reconciled: false, reason: 'ACCOUNT_UNAVAILABLE' };
  const caption = String(post.content || post.title || '').trim();
  const since = row.last_attempt_at ? new Date(row.last_attempt_at).getTime() - 2 * 60 * 1000 : 0;
  const until = row.last_attempt_at ? new Date(row.last_attempt_at).getTime() + 15 * 60 * 1000 : now.getTime();
  try {
    const token = decryptToken(account.access_token_encrypted);
    // Documented edge: GET /{page-id}/feed (Meta Page Feed reference). It also lists visitor posts and may include unpublished
    // posts, so results are filtered to is_published !== false and (when reported) authored by the Page itself.
    const data = await callMeta({
      url: `${FB_GRAPH}/${encodeURIComponent(account.platform_account_id)}/feed`,
      method: 'GET',
      params: { fields: 'id,message,created_time,is_published,from', limit: 25 },
      token,
      deps
    });
    const match = (data.data || [])
      .filter((p) => {
        if (!p || !p.id || p.is_published === false) return false;
        if (p.from?.id && String(p.from.id) !== String(account.platform_account_id)) return false;
        const createdMs = new Date(p.created_time).getTime();
        return createdMs >= since && createdMs <= until && String(p.message || '').trim() === caption;
      })
      .sort((a, b) => new Date(a.created_time) - new Date(b.created_time))[0];
    if (match) {
      await writePublication(pool, row, {
        status: PUB_STATUS.PUBLISHED,
        external_post_id: String(match.id),
        external_post_url: `https://www.facebook.com/${match.id}`,
        published_at: new Date(match.created_time),
        claimed_until: null,
        error_code: null,
        error_message: null,
        retryable: 0,
        next_retry_at: null
      }, { expectedStatuses: ['FAILED'] });
      return { reconciled: true, found: true };
    }
    await writePublication(pool, row, {
      status: PUB_STATUS.FAILED,
      error_code: 'OUTCOME_UNKNOWN',
      error_message: 'No matching post was found on the Facebook Page. If it is still missing, retry manually.'.slice(0, 490),
      retryable: 0,
      next_retry_at: null
    }, { expectedStatuses: ['FAILED'] });
    return { reconciled: true, found: false };
  } catch {
    // Reading the feed needs pages_read_engagement (+ pages_read_user_content per Meta docs); if it is unavailable we cannot
    // verify. Record that ONCE (so we do not poll forever) and keep the row protected: still not retryable automatically.
    await writePublication(pool, row, {
      status: PUB_STATUS.FAILED,
      error_code: 'OUTCOME_UNKNOWN',
      error_message: 'Could not verify on Facebook whether this was posted. Check the Page, then retry manually only if it is missing.',
      retryable: 0,
      next_retry_at: null
    }, { expectedStatuses: ['FAILED'] }).catch(() => {});
    return { reconciled: true, found: false, unverified: true };
  }
}

/** Marks never-published work of a post that is no longer eligible (unapproved / cancelled) so it is not polled forever. */
export async function abandonIneligiblePublications(pool, { postId, code, message, now = new Date() }) {
  await pool.query(
    `UPDATE social_post_publications
     SET status = 'FAILED', retryable = 0, claimed_until = NULL, next_retry_at = NULL, error_code = ?, error_message = ?
     WHERE post_id = ? AND (status IN ('PENDING','PROCESSING') OR (status = 'FAILED' AND retryable = 1) OR (status = 'PUBLISHING' AND claimed_until < ?))`,
    [code, String(message).slice(0, 490), postId, now]
  );
}

/** Recomputes and stores the post-level status from its publication rows (used after reconciliation / abandonment). */
export async function resyncPost({ pool = getPool(), postId, deps = {} }) {
  const cap = await requireSchema(pool);
  return syncPostSummary(pool, { postId, cap, now: nowOf(deps) });
}

const FB_AMBIGUOUS_CODES = ['ATTEMPT_AMBIGUOUS', 'ATTEMPT_INTERRUPTED', 'OUTCOME_UNKNOWN'];

/**
 * After a user edits or reschedules a post: make previously FAILED accounts eligible again, WITHOUT ever touching accounts
 * that already published (those stay PUBLISHED and are never re-sent).
 *  - FAILED rows -> PENDING (attempts reset, error cleared, container discarded).
 *  - Facebook rows whose outcome is unknown (ambiguous/interrupted/unknown) are reset only if the CONTENT changed (the old
 *    attempt cannot be a duplicate of new text); a schedule-only edit keeps them protected for a manual retry.
 *  - Idle Instagram PROCESSING rows are reset only if content changed (their container holds the old media/caption).
 *  - Rows in flight (active claim) are never touched.
 *  - If target accounts changed, unpublished rows for accounts no longer targeted are closed (TARGET_REMOVED).
 */
export async function resetPublicationsAfterEdit({ pool = getPool(), postId, contentChanged = false, scheduleChanged = false, targetsChanged = false, deps = {} }) {
  const result = { reset: 0, protectedAmbiguous: 0, removed: 0 };
  if (!contentChanged && !scheduleChanged && !targetsChanged) return result;
  const cap = await getPublishingSchemaCapability(pool);
  if (!cap.publications) return result;
  const now = nowOf(deps);
  const [rows] = await pool.query('SELECT * FROM social_post_publications WHERE post_id = ? ORDER BY created_at ASC', [postId]);
  const [postRows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [postId]);
  const targets = new Set(extractTargetIds(postRows[0]?.target_accounts_json));
  const claimedNow = (r) => r.claimed_until && new Date(r.claimed_until).getTime() > now.getTime();

  for (const r of rows) {
    if (r.status === PUB_STATUS.PUBLISHED || claimedNow(r)) continue;
    if (targetsChanged && targets.size > 0 && r.account_id && !targets.has(r.account_id)) {
      await writePublication(pool, r, { status: PUB_STATUS.FAILED, retryable: 0, next_retry_at: null, claimed_until: null,
        error_code: 'TARGET_REMOVED', error_message: 'This account was removed from the post.' }, { expectedStatuses: ['PENDING', 'PROCESSING', 'FAILED', 'PUBLISHING'] });
      result.removed += 1;
      continue;
    }
    const isFbUnknown = r.platform === 'facebook' && r.status === PUB_STATUS.FAILED && FB_AMBIGUOUS_CODES.includes(r.error_code);
    const eligible = ((r.status === PUB_STATUS.FAILED || r.status === PUB_STATUS.PUBLISHING) && (!isFbUnknown || contentChanged))
      || (r.status === PUB_STATUS.PROCESSING && contentChanged);
    if (!eligible) {
      if (isFbUnknown) result.protectedAmbiguous += 1;
      continue;
    }
    const wrote = await writePublication(pool, r, { status: PUB_STATUS.PENDING, retryable: 0, attempt_count: 0, next_retry_at: null, claimed_until: null,
      container_id: null, error_code: null, error_message: null }, { expectedStatuses: ['FAILED', 'PROCESSING', 'PUBLISHING'] });
    if (wrote) result.reset += 1;
  }
  if (result.reset > 0) {
    // Back to "waiting for its (new) schedule"; the publisher will recompute the real status when it runs.
    if (cap.postColumns) {
      await pool.query("UPDATE social_posts SET status = 'SCHEDULED', publish_error = NULL WHERE id = ? AND status IN ('FAILED','PARTIAL','PUBLISHING')", [postId]);
    } else {
      await pool.query("UPDATE social_posts SET status = 'SCHEDULED' WHERE id = ? AND status IN ('FAILED','PARTIAL','PUBLISHING')", [postId]);
    }
  }
  return result;
}
