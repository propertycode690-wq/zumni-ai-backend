import express from 'express';
import cors from 'cors';
import { config, getCorsAllowedOrigins, normalizeOrigin } from './config/index.js';
import { apiRouter } from './routes/apiRouter.js';
import { errorHandler } from './middleware/errorHandler.js';
import { observabilityMiddleware } from './middleware/observabilityMiddleware.js';
import { securityHeadersMiddleware, globalApiRateLimiter } from './middleware/securityMiddleware.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('json replacer', (_key, value) => (typeof value === 'bigint' ? value.toString() : value));

  // Security Headers & Observability
  app.use(securityHeadersMiddleware);
  app.use(observabilityMiddleware);

  // CORS configuration (Strict environment-based allowlist)
  app.use((req, res, next) => {
    res.vary('Origin');
    next();
  });
  app.use(
    cors({
      origin(requestOrigin, callback) {
        if (!requestOrigin) {
          return callback(null, true);
        }
        const normalized = normalizeOrigin(requestOrigin);
        if (!normalized) {
          return callback(null, false);
        }
        const allowedOrigins = new Set(getCorsAllowedOrigins());
        if (allowedOrigins.has(normalized)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-User-Id',
        'x-user-id',
        'X-Guest-Mode',
        'x-guest-mode',
        'x-software-id',
        'x-integration-key',
        'x-software-token',
        'x-tenant-id',
        'x-api-key',
        'x-request-id',
        'x-correlation-id',
        'Accept',
        'Origin',
        'X-Requested-With',
        'Range'
      ],
      exposedHeaders: ['Content-Type', 'Authorization', 'X-Accel-Buffering', 'Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Disposition'],
      credentials: true
    })
  );

  // Terminate disallowed/unhandled OPTIONS preflights before rate limiting,
  // authentication middleware, or guest database session creation.
  app.use((req, res, next) => {
    if (req.method === 'OPTIONS') {
      return res.status(403).json({
        success: false,
        error: 'Origin not allowed by CORS policy.',
        code: 'CORS_ORIGIN_DENIED'
      });
    }
    return next();
  });

  // Body parsers
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // Basic request logger in dev
  if (config.env === 'development') {
    app.use((req, res, next) => {
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
      next();
    });
  }

  // Mount API router with global rate limiter
  app.use('/api', globalApiRateLimiter, apiRouter);

  // 404 Handler for API routes
  app.use('/api', (req, res) => {
    res.status(404).json({ success: false, error: `Route not found: ${req.method} ${req.originalUrl}` });
  });

  // Central error handler
  app.use(errorHandler);

  return app;
}
