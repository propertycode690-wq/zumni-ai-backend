import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createApp } from '../app.js';
import { getCorsAllowedOrigins, normalizeOrigin } from '../config/index.js';
import { closePool } from '../db/pool.js';

const ENV_KEYS = ['NODE_ENV', 'FRONTEND_URL', 'CORS_ALLOWED_ORIGINS'];

function snapshotEnv() {
  const snap = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap) {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

function requestRaw(baseUrl, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: { Connection: 'close', ...headers }
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          resolve({ status: res.statusCode, headers: res.headers, body });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('TASK-001: Strict Environment-Based CORS Allowlist', () => {
  let envSnap;
  let server;
  let baseUrl;

  before(async () => {
    envSnap = snapshotEnv();
    const app = createApp();
    await new Promise((resolve) => {
      server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    restoreEnv(envSnap);
    if (typeof server?.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(() => resolve()));
    await closePool().catch(() => {});
  });

  beforeEach(() => {
    restoreEnv(envSnap);
    process.env.NODE_ENV = 'development';
    process.env.FRONTEND_URL = 'http://localhost:5173';
    delete process.env.CORS_ALLOWED_ORIGINS;
  });

  it('1. allows configured FRONTEND_URL origin with credentials and Vary: Origin', async () => {
    const res = await requestRaw(baseUrl, 'GET', '/api/auth/me', {
      Origin: 'http://localhost:5173'
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.equal(res.headers['access-control-allow-credentials'], 'true');
    assert.match(String(res.headers['vary'] || ''), /Origin/i);
  });

  it('2. allows additional origins configured via CORS_ALLOWED_ORIGINS', async () => {
    process.env.CORS_ALLOWED_ORIGINS = 'http://127.0.0.1:8080, https://staging.zunme.local/';

    const res = await requestRaw(baseUrl, 'GET', '/api/auth/me', {
      Origin: 'https://staging.zunme.local'
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], 'https://staging.zunme.local');
    assert.equal(res.headers['access-control-allow-credentials'], 'true');
  });

  it('3. rejects arbitrary malicious origin without Access-Control-Allow-Origin or credentials', async () => {
    const res = await requestRaw(baseUrl, 'GET', '/api/auth/me', {
      Origin: 'https://evil.attacker.example'
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers['access-control-allow-credentials'], undefined);
    assert.match(String(res.headers['vary'] || ''), /Origin/i);
  });

  it('4. handles OPTIONS preflight correctly for allowed and rejected origins', async () => {
    const allowedPreflight = await requestRaw(baseUrl, 'OPTIONS', '/api/office/ai/assist', {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Authorization, Content-Type'
    });
    assert.equal(allowedPreflight.status, 204);
    assert.equal(allowedPreflight.headers['access-control-allow-origin'], 'http://localhost:5173');
    assert.equal(allowedPreflight.headers['access-control-allow-credentials'], 'true');
    assert.match(String(allowedPreflight.headers['access-control-allow-methods'] || ''), /POST/);
    assert.match(String(allowedPreflight.headers['access-control-allow-headers'] || ''), /Authorization/i);

    const rejectedPreflight = await requestRaw(baseUrl, 'OPTIONS', '/api/office/ai/assist', {
      Origin: 'https://evil.attacker.example',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Authorization, Content-Type'
    });
    assert.equal(rejectedPreflight.status, 403, 'Rejected preflight must return explicit 403 rejection');
    assert.equal(rejectedPreflight.headers['access-control-allow-origin'], undefined);
    assert.equal(rejectedPreflight.headers['access-control-allow-credentials'], undefined);
    assert.equal(rejectedPreflight.headers['set-cookie'], undefined, 'Rejected preflight must not reach authMiddleware or issue guest cookies');
    assert.equal(rejectedPreflight.headers['x-guest-session'], undefined, 'Rejected preflight must not create a guest session');
    assert.match(String(rejectedPreflight.headers['vary'] || ''), /Origin/i);
    const rejectedBody = JSON.parse(rejectedPreflight.body);
    assert.equal(rejectedBody.success, false);
    assert.equal(rejectedBody.code, 'CORS_ORIGIN_DENIED');
  });

  it('5. allows requests without an Origin header without bypassing auth', async () => {
    const publicRes = await requestRaw(baseUrl, 'GET', '/api/auth/me');
    assert.equal(publicRes.status, 200);
    assert.equal(publicRes.headers['access-control-allow-origin'], undefined);

    const protectedRes = await requestRaw(baseUrl, 'GET', '/api/office/ai/status');
    assert.equal(protectedRes.status, 401);
  });

  it('6. in development mode, allows localhost:5174 and 127.0.0.1:5174 dev origins including preflight', async () => {
    process.env.NODE_ENV = 'development';
    process.env.FRONTEND_URL = 'http://localhost:5173';
    delete process.env.CORS_ALLOWED_ORIGINS;

    const preflight5174 = await requestRaw(baseUrl, 'OPTIONS', '/api/auth/login', {
      Origin: 'http://localhost:5174',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Content-Type, Authorization'
    });
    assert.equal(preflight5174.status, 204);
    assert.equal(preflight5174.headers['access-control-allow-origin'], 'http://localhost:5174');
    assert.equal(preflight5174.headers['access-control-allow-credentials'], 'true');

    const getLoopback5174 = await requestRaw(baseUrl, 'GET', '/api/auth/me', {
      Origin: 'http://127.0.0.1:5174'
    });
    assert.equal(getLoopback5174.status, 200);
    assert.equal(getLoopback5174.headers['access-control-allow-origin'], 'http://127.0.0.1:5174');
  });

  it('7. in production mode, does NOT implicitly allow localhost/127.0.0.1 dev origins (5173, 5174, 4173)', async () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://app.zunme.local';
    delete process.env.CORS_ALLOWED_ORIGINS;

    const prodAllowed = await requestRaw(baseUrl, 'GET', '/api/auth/me', {
      Origin: 'https://app.zunme.local'
    });
    assert.equal(prodAllowed.headers['access-control-allow-origin'], 'https://app.zunme.local');
    assert.equal(prodAllowed.headers['access-control-allow-credentials'], 'true');

    const devRejected5173 = await requestRaw(baseUrl, 'GET', '/api/auth/me', {
      Origin: 'http://localhost:5173'
    });
    assert.equal(devRejected5173.headers['access-control-allow-origin'], undefined);
    assert.equal(devRejected5173.headers['access-control-allow-credentials'], undefined);

    const devPreflightRejected5174 = await requestRaw(baseUrl, 'OPTIONS', '/api/auth/login', {
      Origin: 'http://localhost:5174',
      'Access-Control-Request-Method': 'POST'
    });
    assert.equal(devPreflightRejected5174.status, 403);
    assert.equal(devPreflightRejected5174.headers['access-control-allow-origin'], undefined);
    assert.equal(devPreflightRejected5174.headers['set-cookie'], undefined);

    const previewRejected = await requestRaw(baseUrl, 'GET', '/api/auth/me', {
      Origin: 'http://127.0.0.1:4173'
    });
    assert.equal(previewRejected.headers['access-control-allow-origin'], undefined);
  });

  it('8. rejected OPTIONS preflight on /api/auth/login stops before rate-limit / auth middleware', async () => {
    const res = await requestRaw(baseUrl, 'OPTIONS', '/api/auth/login', {
      Origin: 'https://untrusted.origin.test',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Content-Type'
    });

    assert.equal(res.status, 403);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(res.headers['x-guest-session'], undefined);
    const body = JSON.parse(res.body);
    assert.equal(body.code, 'CORS_ORIGIN_DENIED');
  });

  it('9. normalizes trailing slashes, whitespace, and ignores wildcard * entries', () => {
    assert.equal(normalizeOrigin('  http://localhost:5173///  '), 'http://localhost:5173');
    assert.equal(normalizeOrigin('*'), '');

    const origins = getCorsAllowedOrigins({
      NODE_ENV: 'production',
      FRONTEND_URL: '  https://app.zunme.local/  ',
      CORS_ALLOWED_ORIGINS: ' * , https://admin.zunme.local/// ,   '
    });
    assert.deepEqual(origins, ['https://app.zunme.local', 'https://admin.zunme.local']);
  });
});
