import dns from 'dns/promises';
import https from 'https';
import net from 'net';

export const MAX_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_BYTES = 1_048_576; // 1 MB

export class CrmSyncHttpError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'CrmSyncHttpError';
    this.statusCode = statusCode;
  }
}

export function isPrivateOrReservedIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');

  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  if (net.isIPv6(normalized)) {
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
    if (normalized.startsWith('fe80:')) return true; // Link-local fe80::/10
    if (normalized.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(normalized.slice(7));
    }
    return false;
  }

  return true;
}

export async function validateOutboundUrl(rawUrl, { lookup = dns.lookup } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new CrmSyncHttpError('A valid HTTPS URL is required.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new CrmSyncHttpError('Invalid URL format.');
  }

  if (parsed.protocol !== 'https:') {
    throw new CrmSyncHttpError('Only HTTPS URLs are permitted.');
  }

  if (parsed.username || parsed.password) {
    throw new CrmSyncHttpError('Embedded credentials in URLs are not permitted.');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new CrmSyncHttpError('Localhost and local hostnames are not permitted.');
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new CrmSyncHttpError('Private, loopback, or reserved IP addresses are not permitted.');
    }
    return { url: parsed.toString(), resolvedIp: hostname };
  }

  let addresses;
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new CrmSyncHttpError('Failed to resolve destination hostname.', 502);
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new CrmSyncHttpError('Destination hostname resolved to no addresses.', 502);
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new CrmSyncHttpError('Destination resolved to a private or reserved IP address.');
    }
  }

  return { url: parsed.toString(), resolvedIp: addresses[0].address };
}

async function readStreamWithLimit(body, maxBytes) {
  const reader = body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CrmSyncHttpError(`Response body exceeds maximum allowed size of ${maxBytes} bytes.`, 502);
      }
      chunks.push(Buffer.from(chunk));
    }
  } finally {
    reader.releaseLock?.();
  }

  return Buffer.concat(chunks).toString('utf8');
}

function pinnedHttpsRequest(url, resolvedIp, { method, headers, body, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const family = net.isIPv6(resolvedIp) ? 6 : 4;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        timeout: timeoutMs,
        lookup: (_hostname, _opts, cb) => cb(null, resolvedIp, family)
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          req.destroy();
          return fail(new CrmSyncHttpError('Redirects are not permitted.', 502));
        }

        const contentLength = Number(res.headers['content-length'] || 0);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          req.destroy();
          return fail(new CrmSyncHttpError(`Response exceeds maximum allowed size of ${maxBytes} bytes.`, 502));
        }

        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            res.destroy();
            req.destroy();
            return fail(new CrmSyncHttpError(`Response body exceeds maximum allowed size of ${maxBytes} bytes.`, 502));
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if (text) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            data: json
          });
        });

        res.on('error', (err) => fail(err));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      fail(new CrmSyncHttpError('Outbound request timed out.', 504));
    });

    req.on('error', (err) => fail(err));

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

export async function secureFetchJson(rawUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = undefined,
    timeoutMs = MAX_TIMEOUT_MS,
    maxBytes = MAX_RESPONSE_BYTES,
    fetchImpl = null,
    lookup = dns.lookup
  } = options;

  const { url, resolvedIp } = await validateOutboundUrl(rawUrl, { lookup });
  const boundedTimeout = Math.min(Math.max(Number(timeoutMs) || MAX_TIMEOUT_MS, 100), MAX_TIMEOUT_MS);

  if (!fetchImpl) {
    return pinnedHttpsRequest(url, resolvedIp, {
      method,
      headers,
      body,
      timeoutMs: boundedTimeout,
      maxBytes
    });
  }

  const response = await fetchImpl(url, {
    method,
    headers,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(boundedTimeout),
    resolvedIp
  });

  const contentLength = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new CrmSyncHttpError(`Response exceeds maximum allowed size of ${maxBytes} bytes.`, 502);
  }

  let text = '';
  if (response.body && typeof response.body.getReader === 'function') {
    text = await readStreamWithLimit(response.body, maxBytes);
  } else if (typeof response.text === 'function') {
    text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new CrmSyncHttpError(`Response body exceeds maximum allowed size of ${maxBytes} bytes.`, 502);
    }
  }

  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }

  return {
    ok: response.ok,
    status: response.status,
    data: json
  };
}
