import crypto from 'crypto';

/**
 * Short-lived, signed, public HTTPS media URLs for Meta publishing.
 *
 * Meta's servers must fetch media from a public HTTPS URL, but uploaded files are only served to their
 * owner through the authenticated attachments route. The publisher validates ownership first, then mints a
 * stateless HMAC token for exactly one attachment with a short expiry. No storage path or credential is exposed;
 * the public route re-reads the attachment record and streams only allow-listed image/video types.
 */

export const DEFAULT_MEDIA_TTL_SECONDS = 60 * 60; // 1 hour: covers IG container processing + retries
const TOKEN_PREFIX = 'v1';

export class MediaUrlError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MediaUrlError';
    this.code = code;
  }
}

function getSigningKey() {
  const secret = process.env.SOCIAL_MEDIA_SIGNING_KEY || process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!secret || secret.length < 16) {
    throw new MediaUrlError('MEDIA_SIGNING_UNCONFIGURED', 'A signing secret is not configured on the server.');
  }
  // Domain-separated so a media token can never double as any other HMAC in the system.
  return crypto.createHash('sha256').update(`zunmi-social-public-media:${secret}`).digest();
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function hmac(payload) {
  return crypto.createHmac('sha256', getSigningKey()).update(payload).digest();
}

export function signMediaToken({ attachmentId, ttlSeconds = DEFAULT_MEDIA_TTL_SECONDS, now = new Date() }) {
  if (!attachmentId || !/^[A-Za-z0-9_-]{1,64}$/.test(String(attachmentId))) {
    throw new MediaUrlError('MEDIA_INVALID_ID', 'Invalid attachment id.');
  }
  const exp = Math.floor(now.getTime() / 1000) + Math.max(60, Math.floor(ttlSeconds));
  const payload = `${TOKEN_PREFIX}.${attachmentId}.${exp}`;
  return `${b64url(payload)}.${b64url(hmac(payload))}`;
}

/** Returns { attachmentId, expiresAt } or null when the token is malformed, tampered with, or expired. */
export function verifyMediaToken(token, now = new Date()) {
  try {
    if (typeof token !== 'string' || token.length > 400) return null;
    const [payloadB64, sigB64, extra] = token.split('.');
    if (!payloadB64 || !sigB64 || extra !== undefined) return null;
    const payload = Buffer.from(payloadB64, 'base64url').toString('utf8');
    const expected = hmac(payload);
    const given = Buffer.from(sigB64, 'base64url');
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    const [version, attachmentId, expStr] = payload.split('.');
    const exp = Number(expStr);
    if (version !== TOKEN_PREFIX || !attachmentId || !Number.isFinite(exp)) return null;
    if (exp * 1000 <= now.getTime()) return null;
    return { attachmentId, expiresAt: new Date(exp * 1000) };
  } catch {
    return null;
  }
}

const EXT_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov'
};

/**
 * Builds the public URL Meta will fetch. Requires a public HTTPS BACKEND_PUBLIC_URL (never localhost/plain http).
 * The URL is ASCII-only (Meta requirement) and ends in a media extension.
 */
export function buildPublicMediaUrl({ attachmentId, mimeType, ttlSeconds, now = new Date(), baseUrl = process.env.BACKEND_PUBLIC_URL }) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw new MediaUrlError('PUBLIC_URL_NOT_CONFIGURED', 'BACKEND_PUBLIC_URL is not configured, so media cannot be served to Meta.');
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local') || /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(host);
  if (parsed.protocol !== 'https:' || isLocal) {
    throw new MediaUrlError('PUBLIC_URL_NOT_HTTPS', 'BACKEND_PUBLIC_URL must be a public HTTPS address for Meta to fetch media.');
  }
  const token = signMediaToken({ attachmentId, ttlSeconds, now });
  const ext = EXT_BY_MIME[String(mimeType || '').toLowerCase()] || '';
  return `${base}/api/public/media/${token}/media${ext}`;
}
