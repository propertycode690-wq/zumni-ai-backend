/**
 * Platform-neutral publishing errors. Every adapter and the shared engine throw/handle PublishError so the engine can map
 * any provider failure to a stable code, a safe (secret-free) message and a retry decision without knowing the provider.
 */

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

/** Removes anything that looks like a credential from provider-supplied text. */
export function sanitizeProviderMessage(text, secrets = []) {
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

/** Backwards-compatible name used by the Meta code and its tests. */
export const sanitizeMetaMessage = sanitizeProviderMessage;
