import crypto from 'crypto';
import fs from 'fs';
import { getPool } from '../../db/pool.js';
import { decryptToken } from './tokenCrypto.js';
import { getMetaSchemaCapability } from './metaAccountService.js';
import { PublishError, sanitizeMetaMessage } from './publishErrors.js';
import { classifyMetaError } from './metaGraphClient.js';
import { getPlatformAdapter, requirePlatformAdapter, supportedPlatforms, platformsWhere, sqlPlatformList } from './platformAdapterRegistry.js';

// Re-exported so existing importers keep working; the implementations live in the neutral modules above.
export { PublishError, sanitizeMetaMessage, classifyMetaError, supportedPlatforms };
import { buildPublicMediaUrl, MediaUrlError } from './publishMediaSigner.js';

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
  const retrySafe = sqlPlatformList(platformsWhere((a) => a.interruptedAttemptPolicy === 'retry'));
  await pool.query(
    `UPDATE social_post_publications
     SET status = 'FAILED', error_code = 'ATTEMPT_INTERRUPTED', claimed_until = NULL,
         retryable = CASE WHEN platform IN (${retrySafe}) THEN 1 ELSE 0 END,
         next_retry_at = CASE WHEN platform IN (${retrySafe}) THEN ? ELSE NULL END,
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
  // A row whose account was deleted (FK ON DELETE SET NULL leaves account_id NULL) can never be worked again: it is history, not
  // in-flight work, otherwise the post would stay PUBLISHING forever.
  const activeRows = rows.filter((r) => {
    if (r.status === PUB_STATUS.FAILED && (r.error_code === 'TARGET_REMOVED' || r.error_code === 'ACCOUNT_REMOVED')) return false;
    if (!r.account_id && r.status !== PUB_STATUS.PUBLISHED) return false;
    return true;
  });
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
  const adapter = getPlatformAdapter(account.platform);
  const recheck = deps.recheckReadiness || (async (acc) => (adapter?.refreshReadiness ? adapter.refreshReadiness({ pool, account: acc }) : null));
  try {
    await recheck(account);
  } catch {
    // keep stored readiness; the publish call itself will surface token problems
  }
  const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [account.id, account.user_id]);
  return rows[0] || account;
}

function assertAccountReady(account, now) {
  const adapter = requirePlatformAdapter(account.platform);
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
  adapter.validateAccountReadiness(account);
}

/** Runs one publication through its platform adapter. `resume` = advance an in-flight container instead of starting. */
async function executeOne({ pool, post, account, row, caption, media, deps, now, resume = false }) {
  const adapter = requirePlatformAdapter(account.platform);
  const token = decryptToken(account.access_token_encrypted);
  adapter.validateContent({ media, caption, post });
  const ctx = {
    account,
    token,
    caption,
    media,
    post,
    row,
    mediaUrl: (m) => mediaPublicUrl(m, deps),
    onContainer: (containerId) => writePublication(pool, row, { container_id: containerId }, { fenced: true }),
    deps
  };
  if (resume && adapter.supportsPolling) return adapter.pollStatus(ctx);
  return adapter.publish(ctx);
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
  const adapter = getPlatformAdapter(account?.platform || row.platform);
  if (adapter?.ambiguousWritePolicy === 'protect' && e.ambiguous) {
    // The provider may have created the post and offers no idempotency key: never auto-retry; reconcile or require an explicit retry.
    code = 'ATTEMPT_AMBIGUOUS';
    message = adapter.ambiguousMessage || 'The provider did not confirm whether the post was created. Check the destination before retrying.';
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
    throw new PublishError('NO_TARGET_ACCOUNTS', `Select at least one connected account to publish to (${supportedPlatforms().join(', ')}).`);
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

/** Advances in-flight publications (e.g. Instagram containers) that were still processing when the original request returned. */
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
      const outcome = await executeOne({ pool, post, account, row, caption, media, deps, now, resume: true });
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
 * Providers without an idempotency key (policy 'protect', e.g. Facebook) can leave an unclear outcome after an interrupted or
 * ambiguous attempt. Ask the adapter whether the post exists before anyone retries. A match is recorded as PUBLISHED. No match
 * leaves the row FAILED with OUTCOME_UNKNOWN: never auto-retried, a user must confirm with an explicit retry. If the provider
 * cannot be read, that is recorded ONCE (no endless polling) and the row stays protected.
 */
export async function reconcilePublication({ pool = getPool(), row, post, deps = {} }) {
  const now = nowOf(deps);
  const adapter = getPlatformAdapter(row.platform);
  if (!adapter?.supportsReconcile) return { reconciled: false, reason: 'RECONCILE_NOT_SUPPORTED' };
  const [accRows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [row.account_id, row.user_id]);
  const account = accRows[0];
  if (!account || !adapter.publishableAccountTypes.includes(account.account_type) || !account.access_token_encrypted) return { reconciled: false, reason: 'ACCOUNT_UNAVAILABLE' };
  const caption = String(post.content || post.title || '').trim();
  const since = row.last_attempt_at ? new Date(row.last_attempt_at).getTime() - 2 * 60 * 1000 : 0;
  const until = row.last_attempt_at ? new Date(row.last_attempt_at).getTime() + 15 * 60 * 1000 : now.getTime();
  const msgs = adapter.reconcileMessages || {};
  try {
    const token = decryptToken(account.access_token_encrypted);
    const found = await adapter.reconcile({ account, token, caption, window: { sinceMs: since, untilMs: until }, deps });
    if (found) {
      await writePublication(pool, row, {
        status: PUB_STATUS.PUBLISHED,
        external_post_id: found.externalId,
        external_post_url: found.url || null,
        published_at: found.publishedAt || now,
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
      error_message: String(msgs.notFound || 'No matching post was found at the destination. If it is still missing, retry manually.').slice(0, 490),
      retryable: 0,
      next_retry_at: null
    }, { expectedStatuses: ['FAILED'] });
    return { reconciled: true, found: false };
  } catch {
    await writePublication(pool, row, {
      status: PUB_STATUS.FAILED,
      error_code: 'OUTCOME_UNKNOWN',
      error_message: String(msgs.unverified || 'Could not verify at the destination whether this was posted. Check it, then retry manually only if it is missing.').slice(0, 490),
      retryable: 0,
      next_retry_at: null
    }, { expectedStatuses: ['FAILED'] }).catch(() => {});
    return { reconciled: true, found: false, unverified: true };
  }
}

/** Backwards-compatible name (Facebook was the first adapter with reconciliation). */
export const reconcileFacebookPublication = reconcilePublication;

/** SQL fragment: platforms whose adapter can reconcile (used by the auto-publisher's scan). */
export function reconcilablePlatformsSql() {
  return sqlPlatformList(platformsWhere((a) => a.supportsReconcile));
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
    const isFbUnknown = getPlatformAdapter(r.platform)?.interruptedAttemptPolicy === 'protect' && r.status === PUB_STATUS.FAILED && FB_AMBIGUOUS_CODES.includes(r.error_code);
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
