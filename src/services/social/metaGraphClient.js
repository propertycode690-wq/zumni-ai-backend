import { META_GRAPH_VERSION } from './metaAccountService.js';
import { PublishError, sanitizeMetaMessage } from './publishErrors.js';

/**
 * Shared Meta Graph transport + error classification for the Facebook and Instagram adapters.
 * Tokens go in POST bodies / GET params to Meta only and are redacted from any provider-supplied text.
 */
export const FB_GRAPH = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
export const IG_GRAPH = `https://graph.instagram.com/${META_GRAPH_VERSION}`;

function nowOf(deps) {
  return deps.now ? deps.now() : new Date();
}
export { nowOf };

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

export async function callMeta({ url, method = 'POST', params = {}, token, deps }) {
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
