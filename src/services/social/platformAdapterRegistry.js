import { PublishError } from './publishErrors.js';
import { facebookAdapter } from './facebookAdapter.js';
import { instagramAdapter } from './instagramAdapter.js';

/**
 * Platform adapter registry. The shared publishing engine (socialPublisherService.js) never branches on a platform name:
 * it asks this registry for the adapter and uses the contract below. Adding LinkedIn / X / YouTube = write one adapter that
 * satisfies the contract and register it here; no engine change.
 *
 * ADAPTER CONTRACT
 *   Data (required):
 *     platform                 lowercase id matching social_accounts.platform, /^[a-z][a-z0-9_]*$/
 *     label                    human name
 *     publishableAccountTypes  account_type values that may publish (non-empty array)
 *     interruptedAttemptPolicy 'retry' | 'protect'  - crash mid-publish: auto-retry is safe ('retry') or must be reconciled/manual ('protect')
 *     ambiguousWritePolicy     'retry' | 'protect'  - lost/unclear write response, same meaning
 *   Data (optional):
 *     ambiguousMessage         message stored when a 'protect' platform has an ambiguous write
 *     supportsPolling          true when publish can return { processing:true } and needs pollStatus
 *     supportsReconcile        true when reconcile() exists
 *     reconcileMessages        { notFound, unverified } stored by the engine after reconciliation
 *   Functions:
 *     validateAccountReadiness(account)            required. Platform rules only; throws PublishError. (The engine already checked
 *                                                  OAuth connected, token expiry, NEEDS_REAUTH and publish_ready.)
 *     validateContent({ media, caption, post })    required. Throws PublishError for content the platform will reject.
 *     publish({ account, token, caption, media, post, row, onContainer, mediaUrl, deps })
 *                                                  required. Resolves { published:true, externalId, url } or, for polling
 *                                                  platforms, { processing:true, containerId }. Throws PublishError. Must set
 *                                                  error.ambiguous = true when a write may have been accepted without a clear answer.
 *     refreshReadiness({ pool, account })          optional. Re-checks provider-side readiness (engine reloads the account after).
 *     pollStatus({ ...same as publish })           required when supportsPolling.
 *     reconcile({ account, token, caption, window:{sinceMs,untilMs}, deps })
 *                                                  required when supportsReconcile. Resolves { externalId, url, publishedAt } | null;
 *                                                  throws when the provider cannot be read (engine records "unverified").
 *   The engine owns: claims/fencing, retry/backoff, idempotency, status transitions, persistence, secrets handling.
 */

const SAFE_ID = /^[a-z][a-z0-9_]*$/;
const adapters = new Map();

export function validateAdapter(adapter) {
  const problems = [];
  if (!adapter || typeof adapter !== 'object') return ['adapter must be an object'];
  if (typeof adapter.platform !== 'string' || !SAFE_ID.test(adapter.platform)) problems.push('platform must be a lowercase id');
  if (typeof adapter.label !== 'string' || !adapter.label) problems.push('label is required');
  if (!Array.isArray(adapter.publishableAccountTypes) || adapter.publishableAccountTypes.length === 0) problems.push('publishableAccountTypes must be a non-empty array');
  for (const key of ['interruptedAttemptPolicy', 'ambiguousWritePolicy']) {
    if (!['retry', 'protect'].includes(adapter[key])) problems.push(`${key} must be 'retry' or 'protect'`);
  }
  for (const fn of ['validateAccountReadiness', 'validateContent', 'publish']) {
    if (typeof adapter[fn] !== 'function') problems.push(`${fn}() is required`);
  }
  if (adapter.supportsPolling && typeof adapter.pollStatus !== 'function') problems.push('pollStatus() is required when supportsPolling');
  if (adapter.supportsReconcile && typeof adapter.reconcile !== 'function') problems.push('reconcile() is required when supportsReconcile');
  return problems;
}

export function registerPlatformAdapter(adapter, { replace = false } = {}) {
  const problems = validateAdapter(adapter);
  if (problems.length) throw new Error(`Invalid platform adapter: ${problems.join('; ')}`);
  if (adapters.has(adapter.platform) && !replace) throw new Error(`A platform adapter for "${adapter.platform}" is already registered`);
  adapters.set(adapter.platform, adapter);
  return adapter;
}

export function unregisterPlatformAdapter(platform) {
  return adapters.delete(String(platform || '').toLowerCase());
}

export function getPlatformAdapter(platform) {
  return adapters.get(String(platform || '').toLowerCase()) || null;
}

export function hasPlatformAdapter(platform) {
  return adapters.has(String(platform || '').toLowerCase());
}

export function requirePlatformAdapter(platform) {
  const adapter = getPlatformAdapter(platform);
  if (!adapter) {
    const supported = supportedPlatforms();
    throw new PublishError('PLATFORM_UNSUPPORTED', `Publishing to "${String(platform || 'unknown').slice(0, 32)}" is not supported. Supported: ${supported.join(', ') || 'none'}.`);
  }
  return adapter;
}

export function supportedPlatforms() {
  return [...adapters.keys()];
}

export function listPlatformAdapters() {
  return [...adapters.values()];
}

/** Platform ids whose adapter satisfies `predicate` (used to build SQL lists and engine decisions). */
export function platformsWhere(predicate) {
  return listPlatformAdapters().filter(predicate).map((a) => a.platform);
}

/** Safe SQL literal list for validated platform ids, e.g. 'facebook','instagram'. Never empty (matches nothing). */
export function sqlPlatformList(platforms) {
  const safe = platforms.filter((p) => SAFE_ID.test(p));
  return safe.length ? safe.map((p) => `'${p}'`).join(',') : "''";
}

registerPlatformAdapter(facebookAdapter);
registerPlatformAdapter(instagramAdapter);
