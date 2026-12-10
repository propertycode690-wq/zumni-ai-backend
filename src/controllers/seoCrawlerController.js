import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 6500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'instance-data'
]);

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + (parts[3] >>> 0);
}

function inCidr4(ipInt, baseStr, maskBits) {
  const baseInt = ipv4ToInt(baseStr);
  if (baseInt === null || ipInt === null) return false;
  const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function extractMappedIpv4(ip) {
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice(7);
    if (net.isIPv4(tail)) return tail;
    // Handle hex form e.g. ::ffff:7f00:0001
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isInteger(hi) && Number.isInteger(lo) && hi >= 0 && hi <= 0xffff && lo >= 0 && lo <= 0xffff) {
        return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
    }
  }
  return null;
}

export function isBlockedIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return true;
  const ip = rawIp.trim().split('%')[0].toLowerCase(); // strip zone id

  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    if (n === null) return true;
    return (
      inCidr4(n, '0.0.0.0', 8) ||        // "This" network
      inCidr4(n, '10.0.0.0', 8) ||       // RFC1918 Private
      inCidr4(n, '100.64.0.0', 10) ||    // CGNAT (RFC6598)
      inCidr4(n, '127.0.0.0', 8) ||      // Loopback
      inCidr4(n, '169.254.0.0', 16) ||   // Link-local & Cloud Metadata
      inCidr4(n, '172.16.0.0', 12) ||    // RFC1918 Private
      inCidr4(n, '192.0.0.0', 24) ||     // IETF Protocol Assignments
      inCidr4(n, '192.0.2.0', 24) ||     // TEST-NET-1
      inCidr4(n, '192.88.99.0', 24) ||   // 6to4 Relay Anycast
      inCidr4(n, '192.168.0.0', 16) ||   // RFC1918 Private
      inCidr4(n, '198.18.0.0', 15) ||    // Benchmarking
      inCidr4(n, '198.51.100.0', 24) ||  // TEST-NET-2
      inCidr4(n, '203.0.113.0', 24) ||   // TEST-NET-3
      inCidr4(n, '224.0.0.0', 4) ||      // Multicast
      inCidr4(n, '240.0.0.0', 4)         // Reserved & Broadcast
    );
  }

  if (net.isIPv6(ip)) {
    const mapped4 = extractMappedIpv4(ip);
    if (mapped4) return isBlockedIp(mapped4);

    if (ip === '::' || ip === '::1') return true;
    // Expand or check leading hextet
    const firstHextet = ip.split(':')[0] || '0';
    const firstVal = parseInt(firstHextet, 16);
    if (!Number.isInteger(firstVal)) return true;

    if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
    if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
    if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    if (ip.startsWith('64:ff9b:')) return true;      // NAT64
    if (ip.startsWith('100::')) return true;         // Discard-only
    return false;
  }

  return true;
}

export async function validateCrawlTarget(rawUrl, dnsLookup = dns.promises.lookup) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    const err = new Error('A valid website URL is required.');
    err.status = 400;
    throw err;
  }

  let targetUrl = rawUrl.trim();
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(targetUrl)) {
    targetUrl = 'https://' + targetUrl;
  }

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    const err = new Error('Malformed URL provided.');
    err.status = 400;
    throw err;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('Only HTTP and HTTPS URLs are permitted.');
    err.status = 400;
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error('URLs with embedded credentials are not permitted.');
    err.status = 400;
    throw err;
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    const err = new Error('Target host is not permitted.');
    err.status = 400;
    throw err;
  }

  // If literal IP, validate directly
  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      const err = new Error('Target IP address is not permitted.');
      err.status = 400;
      throw err;
    }
    return {
      url: parsed.toString(),
      parsed,
      pinnedAddress: hostname,
      pinnedFamily: net.isIPv6(hostname) ? 6 : 4
    };
  }

  // Resolve all DNS records and validate every address
  let records;
  try {
    records = await dnsLookup(hostname, { all: true });
  } catch {
    const err = new Error('Unable to resolve target hostname.');
    err.status = 400;
    throw err;
  }

  if (!Array.isArray(records) || records.length === 0) {
    const err = new Error('Target hostname did not resolve to any address.');
    err.status = 400;
    throw err;
  }

  for (const rec of records) {
    if (!rec?.address || isBlockedIp(rec.address)) {
      const err = new Error('Target host resolves to a restricted network address.');
      err.status = 400;
      throw err;
    }
  }

  return {
    url: parsed.toString(),
    parsed,
    pinnedAddress: records[0].address,
    pinnedFamily: records[0].family || (net.isIPv6(records[0].address) ? 6 : 4)
  };
}

function performPinnedRequest(target, userAgent, transportOverride = null) {
  const { parsed, pinnedAddress, pinnedFamily } = target;
  const isHttps = parsed.protocol === 'https:';
  const transport = transportOverride || (isHttps ? https : http);

  return new Promise((resolve, reject) => {
    const reqOpts = {
      protocol: parsed.protocol,
      hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        'User-Agent': userAgent,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Host': parsed.host
      },
      // Pin outbound connection to the validated DNS address to prevent DNS rebinding
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') {
          return opts(null, pinnedAddress, pinnedFamily);
        }
        if (opts && opts.all) {
          return cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
        }
        return cb(null, pinnedAddress, pinnedFamily);
      },
      servername: isHttps && !net.isIP(parsed.hostname.replace(/^\[|\]$/g, '')) ? parsed.hostname : undefined,
      timeout: REQUEST_TIMEOUT_MS
    };

    const req = transport.request(reqOpts, (res) => {
      const chunks = [];
      let totalBytes = 0;

      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          req.destroy(new Error('Response size limit exceeded.'));
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          statusText: res.statusMessage || '',
          headers: res.headers || {},
          body: Buffer.concat(chunks).toString('utf8')
        });
      });

      res.on('error', reject);
    });

    req.on('timeout', () => {
      req.destroy(new Error('Request timed out.'));
    });

    req.on('error', reject);
    req.end();
  });
}

export class SeoCrawlerController {
  // Injectable hooks for deterministic unit testing
  static _dnsLookup = dns.promises.lookup;
  static _request = performPinnedRequest;

  /**
   * Live SEO URL Crawler & Diagnostic Endpoint: POST /api/seo/crawl
   * Protected against SSRF, DNS rebinding, private IP redirects, and oversized payloads.
   */
  static async crawlUrl(req, res) {
    try {
      const { url, device = 'desktop' } = req.body || {};
      const userAgent =
        device === 'smartphone'
          ? 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36 (ZunmeBot/2.0)'
          : 'Mozilla/5.0 (compatible; ZunmeBot/2.0; +https://zunme.ai/crawler)';

      const startTime = performance.now();
      let currentTarget = await validateCrawlTarget(url, SeoCrawlerController._dnsLookup);
      let response;
      let redirects = 0;

      while (true) {
        try {
          response = await SeoCrawlerController._request(currentTarget, userAgent);
        } catch (fetchErr) {
          return res.status(502).json({
            success: false,
            error: fetchErr.message === 'Response size limit exceeded.'
              ? 'Target response exceeded maximum allowed size.'
              : 'Unable to reach target host.'
          });
        }

        const isRedirect = [301, 302, 303, 307, 308].includes(response.status);
        const locationHeader = response.headers?.location;
        if (isRedirect && locationHeader) {
          redirects += 1;
          if (redirects > MAX_REDIRECTS) {
            return res.status(400).json({
              success: false,
              error: 'Too many redirects while fetching target URL.'
            });
          }
          let nextUrl;
          try {
            nextUrl = new URL(locationHeader, currentTarget.url).toString();
          } catch {
            return res.status(400).json({
              success: false,
              error: 'Invalid redirect destination.'
            });
          }
          currentTarget = await validateCrawlTarget(nextUrl, SeoCrawlerController._dnsLookup);
          continue;
        }
        break;
      }

      const renderTime = `${Math.round(performance.now() - startTime)}ms`;
      const html = response.body || '';

      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : 'No <title> tag found';

      const descMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i)
        || html.match(/<meta[^>]*content=["']([^"']*)["'][^>]*name=["']description["']/i);
      const description = descMatch ? descMatch[1].trim() : 'No meta description configured.';

      const robotsMatch = html.match(/<meta[^>]*name=["']robots["'][^>]*content=["']([^"']*)["']/i);
      const robots = robotsMatch ? robotsMatch[1].trim() : 'index, follow (default)';

      const canonicalMatch = html.match(/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']*)["']/i);
      const canonical = canonicalMatch ? canonicalMatch[1].trim() : currentTarget.url;

      const safeHeaders = {};
      for (const [k, v] of Object.entries(response.headers || {})) {
        safeHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
      }

      return res.json({
        success: true,
        url: currentTarget.url,
        device,
        httpStatus: response.status,
        renderTime,
        statusText: response.statusText,
        title,
        description,
        canonical,
        meta: {
          ssl: currentTarget.url.startsWith('https://'),
          robots,
          contentLength: html.length,
          contentType: safeHeaders['content-type'] || 'text/html'
        },
        headers: safeHeaders
      });
    } catch (err) {
      const status = err.status || 500;
      return res.status(status).json({
        success: false,
        error: status === 400 ? err.message : 'Crawl request failed.'
      });
    }
  }
}
