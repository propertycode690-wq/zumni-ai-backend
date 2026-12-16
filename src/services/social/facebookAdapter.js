import { ACCOUNT_TYPES, checkAccountReadiness } from './metaAccountService.js';
import { PublishError } from './publishErrors.js';
import { callMeta, FB_GRAPH } from './metaGraphClient.js';
import { getPlatformOAuthConfig } from './socialOAuthService.js';

/**
 * Facebook Page adapter. Publishes to a connected Page with the Page access token (never a personal login).
 * Graph has NO idempotency key, so an ambiguous write is protected from automatic retry and reconciled against the Page feed.
 * Meta docs: POST /{page-id}/feed | /photos | /videos ; read-back GET /{page-id}/feed (pages_read_engagement covers the Page's own posts; pages_read_user_content is for others' content and is NOT confirmed necessary - verify live).
 */

const IMAGE_MAX = 10 * 1024 * 1024;
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif']);
const VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime']);

function assertPublishable(account) {
  if (account.account_type !== ACCOUNT_TYPES.FB_PAGE) {
    throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'Only a connected Facebook Page can publish. A personal Facebook login cannot.');
  }
  if (!account.platform_account_id) {
    throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'The Facebook Page id is missing. Reconnect the Page.');
  }
}

export const facebookAdapter = Object.freeze({
  platform: 'facebook',
  label: 'Facebook Page',
  publishableAccountTypes: Object.freeze([ACCOUNT_TYPES.FB_PAGE]),
  /** After a crash mid-publish: 'protect' = never auto-retry (reconcile or manual), 'retry' = safe to retry automatically. */
  interruptedAttemptPolicy: 'protect',
  /** After a lost/unclear write response: same meaning as above. */
  ambiguousWritePolicy: 'protect',
  ambiguousMessage: 'Facebook did not confirm whether the post was created. It will be checked against the Page; retry manually only if it is missing.',
  supportsPolling: false,
  supportsReconcile: true,
  reconcileMessages: Object.freeze({
    notFound: 'No matching post was found on the Facebook Page. If it is still missing, retry manually.',
    unverified: 'Could not verify on Facebook whether this was posted. Check the Page, then retry manually only if it is missing.'
  }),

  /** Platform-specific readiness rules (generic OAuth/token/publish_ready checks stay in the engine). */
  validateAccountReadiness(account) {
    assertPublishable(account);
  },

  /** Re-checks provider-side readiness (permissions, Page tasks). Returns nothing; the engine reloads the account row. */
  async refreshReadiness({ pool, account }) {
    const cfg = getPlatformOAuthConfig(account.platform);
    if (!cfg || !cfg.clientId || !cfg.clientSecret) return null;
    return checkAccountReadiness({ pool, cfg, account });
  },

  validateContent({ media, caption }) {
    if (media.kind === 'none') {
      if (!caption) throw new PublishError('POST_EMPTY', 'The post has no text or media to publish.');
      return;
    }
    if (media.kind === 'image') {
      if (!IMAGE_MIMES.has(media.mime)) throw new PublishError('MEDIA_INVALID', 'Facebook photo posts accept JPEG, PNG or GIF images.');
      if (media.size > IMAGE_MAX) throw new PublishError('MEDIA_INVALID', 'Facebook images must be 10 MB or smaller.');
    } else if (!VIDEO_MIMES.has(media.mime)) {
      throw new PublishError('MEDIA_INVALID', 'Facebook videos must be MP4 or MOV.');
    }
  },

  /** Returns { published:true, externalId, url }. Throws PublishError. */
  async publish({ account, token, caption, media, post, mediaUrl, deps }) {
    assertPublishable(account);
    const pageId = account.platform_account_id;

    if (media.kind === 'none') {
      const d = await callMeta({ url: `${FB_GRAPH}/${encodeURIComponent(pageId)}/feed`, params: { message: caption }, token, deps });
      if (!d?.id) throw new PublishError('META_INVALID_RESPONSE', 'Facebook did not return a post id.', { retryable: true, ambiguous: true });
      return { published: true, externalId: String(d.id), url: `https://www.facebook.com/${d.id}` };
    }
    const fileUrl = mediaUrl(media);
    if (media.kind === 'image') {
      const d = await callMeta({ url: `${FB_GRAPH}/${encodeURIComponent(pageId)}/photos`, params: { url: fileUrl, caption, published: 'true' }, token, deps });
      const id = d?.post_id || d?.id;
      if (!id) throw new PublishError('META_INVALID_RESPONSE', 'Facebook did not return a photo post id.', { retryable: true, ambiguous: true });
      return { published: true, externalId: String(id), url: `https://www.facebook.com/${id}` };
    }
    const d = await callMeta({
      url: `${FB_GRAPH}/${encodeURIComponent(pageId)}/videos`,
      params: { file_url: fileUrl, description: caption, title: post?.title ? String(post.title).slice(0, 100) : undefined, published: 'true' },
      token,
      deps
    });
    if (!d?.id) throw new PublishError('META_INVALID_RESPONSE', 'Facebook did not return a video id.', { retryable: true, ambiguous: true });
    // Video id is returned immediately; Facebook finishes transcoding asynchronously (best-effort URL).
    return { published: true, externalId: String(d.id), url: `https://www.facebook.com/watch/?v=${d.id}` };
  },

  /**
   * Looks for a post that an interrupted/ambiguous attempt may have created.
   * `window` = { sinceMs, untilMs }. Returns { externalId, url, publishedAt } or null. Throws if the feed cannot be read.
   * LIMITATION: identical text within the time window; GET /{page-id}/feed also lists visitor posts and unpublished posts,
   * so results are filtered to is_published !== false and (when reported) authored by the Page.
   */
  async reconcile({ account, token, caption, window, deps }) {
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
        return createdMs >= window.sinceMs && createdMs <= window.untilMs && String(p.message || '').trim() === caption;
      })
      .sort((a, b) => new Date(a.created_time) - new Date(b.created_time))[0];
    if (!match) return null;
    return { externalId: String(match.id), url: `https://www.facebook.com/${match.id}`, publishedAt: new Date(match.created_time) };
  }
});
