import { ACCOUNT_TYPES, checkAccountReadiness } from './metaAccountService.js';
import { PublishError, sanitizeMetaMessage } from './publishErrors.js';
import { callMeta, IG_GRAPH } from './metaGraphClient.js';
import { getPlatformOAuthConfig } from './socialOAuthService.js';

/**
 * Instagram (Business Login) adapter. Two-step publishing: create a media container, wait for FINISHED, then media_publish.
 * A container is NOT a published post. An existing container is reused on retry, so interrupted/ambiguous attempts are safe
 * to retry automatically (interruptedAttemptPolicy/ambiguousWritePolicy = 'retry').
 * Meta docs: POST /{ig-id}/media, GET /{container}?fields=status_code,status, POST /{ig-id}/media_publish.
 */

const CAPTION_MAX = 2200;
const IMAGE_MAX = 8 * 1024 * 1024;
const VIDEO_MAX = 300 * 1024 * 1024;
const VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime']);
const TYPES = [ACCOUNT_TYPES.IG_BUSINESS, ACCOUNT_TYPES.IG_CREATOR];

function assertPublishable(account) {
  if (account.platform !== 'instagram' || !TYPES.includes(account.account_type)) {
    throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'Only a connected Instagram Business or Creator account can publish.');
  }
  if (!account.platform_account_id) {
    throw new PublishError('ACCOUNT_NOT_PUBLISHABLE', 'The Instagram account id is missing. Reconnect the account.');
  }
}

async function containerStatus({ containerId, token, deps }) {
  const d = await callMeta({ url: `${IG_GRAPH}/${encodeURIComponent(containerId)}`, method: 'GET', params: { fields: 'status_code,status' }, token, deps });
  return { statusCode: String(d.status_code || '').toUpperCase(), detail: d.status ? String(d.status).slice(0, 200) : null };
}

/**
 * Drives an Instagram container to a published media id. NEVER treats container creation as success.
 * Returns { published:true, externalId, url } or { processing:true, containerId } when Meta is still working.
 */
async function run({ account, token, caption, media, existingContainerId, onContainer, mediaUrl, deps }) {
  assertPublishable(account);
  const igId = account.platform_account_id;
  let containerId = existingContainerId || null;

  if (containerId) {
    // A container from an earlier attempt may already be done: never create a second one (prevents duplicates).
    const st = await containerStatus({ containerId, token, deps });
    if (st.statusCode === 'PUBLISHED') return { published: true, externalId: null, url: null, note: 'ALREADY_PUBLISHED' };
    if (st.statusCode === 'ERROR' || st.statusCode === 'EXPIRED') containerId = null; // discard, start clean
    else if (st.statusCode !== 'FINISHED' && st.statusCode !== 'IN_PROGRESS') containerId = null;
  }

  if (!containerId) {
    const url = mediaUrl(media);
    const params = media.kind === 'image'
      ? { image_url: url, caption }
      : { media_type: 'REELS', video_url: url, caption };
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
    const st = await containerStatus({ containerId, token, deps });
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

export const instagramAdapter = Object.freeze({
  platform: 'instagram',
  label: 'Instagram',
  publishableAccountTypes: Object.freeze(TYPES),
  interruptedAttemptPolicy: 'retry',
  ambiguousWritePolicy: 'retry',
  ambiguousMessage: null,
  supportsPolling: true,
  supportsReconcile: false,
  reconcileMessages: null,

  validateAccountReadiness(account) {
    assertPublishable(account);
  },

  async refreshReadiness({ pool, account }) {
    const cfg = getPlatformOAuthConfig(account.platform);
    if (!cfg || !cfg.clientId || !cfg.clientSecret) return null;
    return checkAccountReadiness({ pool, cfg, account });
  },

  validateContent({ media, caption }) {
    if (media.kind === 'none') throw new PublishError('MEDIA_REQUIRED', 'Instagram posts need an image or video.');
    if (caption.length > CAPTION_MAX) throw new PublishError('CAPTION_INVALID', `Instagram captions are limited to ${CAPTION_MAX} characters.`);
    if (media.kind === 'image') {
      if (media.mime !== 'image/jpeg') throw new PublishError('MEDIA_INVALID', 'Instagram only accepts JPEG images. Convert the image to JPEG.');
      if (media.size > IMAGE_MAX) throw new PublishError('MEDIA_INVALID', 'Instagram images must be 8 MB or smaller.');
    } else {
      if (!VIDEO_MIMES.has(media.mime)) throw new PublishError('MEDIA_INVALID', 'Instagram videos must be MP4 or MOV.');
      if (media.size > VIDEO_MAX) throw new PublishError('MEDIA_INVALID', 'Instagram videos must be 300 MB or smaller.');
    }
  },

  /** Publishes, or resumes an existing container (row.container_id). May return { processing:true, containerId }. */
  async publish({ account, token, caption, media, row, onContainer, mediaUrl, deps }) {
    return run({ account, token, caption, media, existingContainerId: row?.container_id || null, onContainer, mediaUrl, deps });
  },

  /** Advances a container that was still processing; never creates a new container while a usable one exists. */
  async pollStatus({ account, token, caption, media, row, onContainer, mediaUrl, deps }) {
    return run({ account, token, caption, media, existingContainerId: row?.container_id || null, onContainer, mediaUrl, deps: { ...deps, pollBudgetMs: 0 } });
  }
});
