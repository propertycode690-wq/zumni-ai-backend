import { getPool } from '../../db/pool.js';
import {
  publishPost,
  reconcilePublication,
  abandonIneligiblePublications,
  resyncPost,
  reconcilablePlatformsSql,
  getPublishingSchemaCapability,
  MAX_AUTO_ATTEMPTS
} from './socialPublisherService.js';

/**
 * Automatic publishing pass (Phase 3). Pure of timers/locks: the scheduler wraps it in a DB lock.
 * Every publish goes through publishPost({ auto: true }), which re-verifies approval, ownership, due time, readiness,
 * and claims each (post, account) row atomically, so a duplicate pass can never double-post.
 */

export const DEFAULT_BATCH = 25;

export function maxLateHours() {
  const n = Number(process.env.SOCIAL_AUTO_PUBLISH_MAX_LATE_HOURS || 24);
  return Number.isFinite(n) && n > 0 ? n : 24;
}

function isEligible(post) {
  return Boolean(post)
    && String(post.approval_status || '').toUpperCase() === 'APPROVED'
    && String(post.status || '').toUpperCase() !== 'CANCELLED'
    && !post.cancelled_at;
}

export async function runAutoPublishPass({ pool = getPool(), now = new Date(), batchSize = DEFAULT_BATCH, deps = {}, publish = publishPost } = {}) {
  const summary = { due: 0, retried: 0, reconciled: 0, missed: 0, abandoned: 0, published: 0, failed: 0, errors: 0 };
  const cap = await getPublishingSchemaCapability(pool);
  if (!cap.publications || !cap.postColumns) return { ...summary, skipped: 'SCHEMA_NOT_READY' };

  const runDeps = { ...deps, now: () => now };
  const cutoff = new Date(now.getTime() - maxLateHours() * 3600 * 1000);

  // 1. Providers without idempotency (e.g. Facebook): look for ambiguous/interrupted attempts on the Page before anything can be retried.
  const [ambiguous] = await pool.query(
    `SELECT * FROM social_post_publications
     WHERE platform IN (${reconcilablePlatformsSql()}) AND account_id IS NOT NULL AND status = 'FAILED' AND error_code IN ('ATTEMPT_INTERRUPTED','ATTEMPT_AMBIGUOUS')
     ORDER BY last_attempt_at ASC LIMIT ?`,
    [batchSize]
  );
  const touched = new Set();
  for (const row of ambiguous) {
    try {
      const [posts] = await pool.query('SELECT * FROM social_posts WHERE id = ? AND user_id = ?', [row.post_id, row.user_id]);
      if (!posts[0]) continue;
      const r = await reconcilePublication({ pool, row, post: posts[0], deps: runDeps });
      if (r.reconciled) { summary.reconciled += 1; touched.add(row.post_id); }
    } catch {
      summary.errors += 1;
    }
  }
  for (const id of touched) {
    try { await resyncPost({ pool, postId: id, deps: runDeps }); } catch { summary.errors += 1; }
  }

  // 2. Posts whose window has been missed (never auto-publish a very late post): fail visibly instead of posting late.
  const [missed] = await pool.query(
    `SELECT id FROM social_posts
     WHERE UPPER(status) = 'SCHEDULED' AND approval_status = 'APPROVED' AND cancelled_at IS NULL
       AND scheduled_at_utc IS NOT NULL AND scheduled_at_utc < ? AND target_accounts_json IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM social_post_publications p WHERE p.post_id = social_posts.id AND p.status <> 'PENDING')
     LIMIT ?`,
    [cutoff, batchSize]
  );
  for (const m of missed) {
    if (cap.postColumns) {
      const [upd] = await pool.query(
        `UPDATE social_posts SET status = 'FAILED', publish_error = ? WHERE id = ? AND UPPER(status) = 'SCHEDULED'`,
        [`Missed schedule: not published automatically because it was more than ${maxLateHours()}h overdue. Publish manually if still wanted.`, m.id]
      );
      if (Number(upd?.affectedRows || 0) > 0) summary.missed += 1;
    }
  }

  // 3. Candidates: due new posts + posts with retry/recovery work.
  const [due] = await pool.query(
    `SELECT id, user_id FROM social_posts
     WHERE UPPER(status) = 'SCHEDULED' AND approval_status = 'APPROVED' AND cancelled_at IS NULL
       AND scheduled_at_utc IS NOT NULL AND scheduled_at_utc <= ? AND scheduled_at_utc >= ?
       AND target_accounts_json IS NOT NULL
     ORDER BY scheduled_at_utc ASC LIMIT ?`,
    [now, cutoff, batchSize]
  );
  const [work] = await pool.query(
    `SELECT DISTINCT post_id AS id, user_id FROM social_post_publications
     WHERE account_id IS NOT NULL AND ((status = 'FAILED' AND retryable = 1 AND next_retry_at IS NOT NULL AND next_retry_at <= ? AND attempt_count < ?)
        OR (status = 'PROCESSING' AND (claimed_until IS NULL OR claimed_until < ?))
        OR (status = 'PUBLISHING' AND claimed_until < ?))
     LIMIT ?`,
    [now, MAX_AUTO_ATTEMPTS, now, now, batchSize]
  );
  summary.due = due.length;

  const queue = new Map();
  for (const r of due) queue.set(r.id, { id: r.id, userId: r.user_id, kind: 'due' });
  for (const r of work) if (!queue.has(r.id)) queue.set(r.id, { id: r.id, userId: r.user_id, kind: 'retry' });

  for (const item of [...queue.values()].slice(0, batchSize)) {
    try {
      const [posts] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [item.id]);
      const post = posts[0];
      if (!isEligible(post)) {
        // Approval revoked / cancelled after it was queued: stop all pending work for it.
        await abandonIneligiblePublications(pool, { postId: item.id, code: 'POST_NO_LONGER_ELIGIBLE', message: 'The post is no longer approved for publishing.', now });
        await resyncPost({ pool, postId: item.id, deps: runDeps });
        summary.abandoned += 1;
        continue;
      }
      if (item.kind === 'retry') summary.retried += 1;
      const out = await publish({ pool, userId: post.user_id, postId: item.id, auto: true, deps: runDeps });
      for (const r of out.results || []) {
        if (r.status === 'PUBLISHED') summary.published += 1;
        else if (r.status === 'FAILED') summary.failed += 1;
      }
    } catch (err) {
      // Per-post isolation: one bad post never stops the batch. Only the safe code is kept.
      summary.errors += 1;
      if (err?.code === 'NOT_DUE') { summary.errors -= 1; summary.deferred = (summary.deferred || 0) + 1; }
    }
  }
  return summary;
}
