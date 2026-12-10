/**
 * Global HTTP Security Headers & API Rate Limiter Middleware (TASK-007)
 */

const globalRateBuckets = new Map();
const MAX_GLOBAL_BUCKET_KEYS = 10000;

function parsePositiveInt(val, fallback) {
  const n = parseInt(String(val ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Download-Options', 'noopen');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

  const isProd = (process.env.NODE_ENV || 'development').toLowerCase() === 'production';
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  if (isProd || isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }

  next();
}

export function globalApiRateLimiter(req, res, next) {
  // Never throttle health checks
  if (req.path === '/health' || req.originalUrl === '/api/health') {
    return next();
  }

  const maxRequests = parsePositiveInt(process.env.GLOBAL_RATE_LIMIT_MAX, 300);
  const windowMs = parsePositiveInt(process.env.GLOBAL_RATE_LIMIT_WINDOW_MS, 60_000);
  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const windowStart = now - windowMs;

  if (globalRateBuckets.size > MAX_GLOBAL_BUCKET_KEYS) {
    for (const [key, timestamps] of globalRateBuckets.entries()) {
      if (!timestamps.some((ts) => ts > windowStart)) {
        globalRateBuckets.delete(key);
      }
    }
  }

  const recent = (globalRateBuckets.get(clientIp) || []).filter((ts) => ts > windowStart);
  if (recent.length >= maxRequests) {
    globalRateBuckets.set(clientIp, recent);
    const retryAfterSeconds = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({
      success: false,
      error: `Too many requests. Please retry in ${retryAfterSeconds}s.`,
      code: 'RATE_LIMIT_EXCEEDED'
    });
  }

  recent.push(now);
  globalRateBuckets.set(clientIp, recent);
  next();
}

export function clearGlobalRateLimitsForTest() {
  globalRateBuckets.clear();
}
