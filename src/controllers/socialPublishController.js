import { getPool } from '../db/pool.js';
import {
  PublishError,
  publishPost,
  refreshProcessing,
  listPublications,
  getPublication
} from '../services/social/socialPublisherService.js';

function fail(res, err) {
  if (err instanceof PublishError) {
    return res.status(err.statusCode || 400).json({ success: false, error: err.safeMessage, code: err.code });
  }
  console.error('[SocialPublish] unexpected error:', err?.name || 'Error');
  return res.status(500).json({ success: false, error: 'Publishing request failed.', code: 'PUBLISH_FAILED' });
}

function requireUser(req, res) {
  const userId = req.user?.id;
  if (!userId || req.user?.isGuest) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return null;
  }
  return userId;
}

function summarize(results) {
  const inFlight = results.some((r) => r.status === 'PUBLISHING' || r.status === 'PROCESSING' || r.status === 'PENDING');
  const failed = results.filter((r) => r.status === 'FAILED').length;
  const published = results.filter((r) => r.status === 'PUBLISHED').length;
  return { inFlight, failed, published, allPublished: results.length > 0 && published === results.length };
}

export class SocialPublishController {
  /**
   * POST /api/social/posts/:id/publish
   * Body: { accountIds?: string[], targetAccountIds?: { [platform]: accountId }, retryFailedOnly?: boolean }
   * Publishes an APPROVED post to the selected, publish-ready Facebook Pages / Instagram accounts of the caller.
   */
  static async publish(req, res) {
    try {
      const userId = requireUser(req, res);
      if (!userId) return undefined;
      const body = req.body || {};
      const ids = [
        ...(Array.isArray(body.accountIds) ? body.accountIds : []),
        ...(body.targetAccountIds && typeof body.targetAccountIds === 'object' ? Object.values(body.targetAccountIds) : [])
      ].filter((v) => typeof v === 'string' && v.length > 0 && v.length <= 64);

      const out = await publishPost({
        pool: getPool(),
        userId,
        postId: req.params.id,
        accountIds: ids.length ? ids : null,
        retryFailedOnly: Boolean(body.retryFailedOnly)
      });
      const s = summarize(out.results);
      const ok = s.failed === 0;
      return res.status(s.inFlight ? 202 : 200).json({
        success: ok,
        error: ok ? undefined : 'Publishing failed for one or more accounts. See per-account results.',
        post: { id: out.postId, status: out.postStatus },
        results: out.results,
        allPublished: s.allPublished,
        inProgress: s.inFlight
      });
    } catch (err) {
      return fail(res, err);
    }
  }

  /** POST /api/social/posts/:id/publications/refresh - advances Instagram containers still processing. */
  static async refresh(req, res) {
    try {
      const userId = requireUser(req, res);
      if (!userId) return undefined;
      const out = await refreshProcessing({ pool: getPool(), userId, postId: req.params.id });
      const s = summarize(out.publications);
      return res.status(200).json({ success: true, post: { id: out.postId, status: out.postStatus }, results: out.publications, inProgress: s.inFlight, allPublished: s.allPublished });
    } catch (err) {
      return fail(res, err);
    }
  }

  /** GET /api/social/posts/:id/publications - per-account publishing status for a post. */
  static async list(req, res) {
    try {
      const userId = requireUser(req, res);
      if (!userId) return undefined;
      const out = await listPublications({ pool: getPool(), userId, postId: req.params.id });
      const s = summarize(out.publications);
      return res.status(200).json({ success: true, post: { id: out.postId, status: out.postStatus }, results: out.publications, inProgress: s.inFlight, schemaReady: out.schemaReady });
    } catch (err) {
      return fail(res, err);
    }
  }

  /** GET /api/social/publications/:publicationId - one account's publishing result. */
  static async getOne(req, res) {
    try {
      const userId = requireUser(req, res);
      if (!userId) return undefined;
      const result = await getPublication({ pool: getPool(), userId, publicationId: req.params.publicationId });
      return res.status(200).json({ success: true, result });
    } catch (err) {
      return fail(res, err);
    }
  }
}
