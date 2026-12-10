import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

import { createApp } from '../app.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { clearGlobalRateLimitsForTest } from '../middleware/securityMiddleware.js';
import { closePool } from '../db/pool.js';

const ENV_KEYS = ['NODE_ENV', 'GLOBAL_RATE_LIMIT_MAX', 'GLOBAL_RATE_LIMIT_WINDOW_MS'];

function snapshotEnv() {
  const s = {};
  for (const k of ENV_KEYS) s[k] = process.env[k];
  return s;
}

function restoreEnv(s) {
  for (const k of ENV_KEYS) {
    if (s[k] === undefined) delete process.env[k];
    else process.env[k] = s[k];
  }
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function stopServer(server) {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(() => resolve()));
}

describe('TASK-007: Security Headers, Global Rate Limit & Error Sanitization', () => {
  let envSnap;
  let mainServer;
  let mainBaseUrl;
  let errServer;
  let errBaseUrl;

  before(async () => {
    envSnap = snapshotEnv();

    const startedMain = await startServer(createApp());
    mainServer = startedMain.server;
    mainBaseUrl = startedMain.baseUrl;

    const errApp = express();
    errApp.get('/boom', () => {
      const err = new Error("ER_ACCESS_DENIED_ERROR: Access denied for user 'root'@'10.0.0.5' secret=sk-12345 at C:\\secret\\path.js");
      err.status = 500;
      throw err;
    });
    errApp.use(errorHandler);
    const startedErr = await startServer(errApp);
    errServer = startedErr.server;
    errBaseUrl = startedErr.baseUrl;
  });

  after(async () => {
    restoreEnv(envSnap);
    clearGlobalRateLimitsForTest();
    await stopServer(mainServer);
    await stopServer(errServer);
    await closePool().catch(() => {});
  });

  beforeEach(() => {
    restoreEnv(envSnap);
    clearGlobalRateLimitsForTest();
    process.env.NODE_ENV = 'development';
    process.env.GLOBAL_RATE_LIMIT_MAX = '300';
    process.env.GLOBAL_RATE_LIMIT_WINDOW_MS = '60000';
  });

  it('1. sets required HTTP security headers and disables X-Powered-By', async () => {
    const res = await fetch(`${mainBaseUrl}/api/auth/me`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('x-dns-prefetch-control'), 'off');
    assert.equal(res.headers.get('x-download-options'), 'noopen');
    assert.equal(res.headers.get('x-permitted-cross-domain-policies'), 'none');
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.match(String(res.headers.get('permissions-policy') || ''), /camera=\(\)/);
  });

  it('2. enforces global API rate limit (429 + Retry-After) while exempting /api/health', async () => {
    process.env.GLOBAL_RATE_LIMIT_MAX = '3';

    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${mainBaseUrl}/api/auth/me`);
      assert.equal(r.status, 200);
    }

    const blocked = await fetch(`${mainBaseUrl}/api/auth/me`);
    const blockedData = await blocked.json();
    assert.equal(blocked.status, 429);
    assert.equal(blockedData.code, 'RATE_LIMIT_EXCEEDED');
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1);

    // /api/health remains exempt from global rate limit
    const healthRes = await fetch(`${mainBaseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
  });

  it('3. sanitizes 500 errors in production (no SQL details, secrets, internal paths, or stack traces)', async () => {
    process.env.NODE_ENV = 'production';

    const res = await fetch(`${errBaseUrl}/boom`);
    const raw = await res.text();
    const data = JSON.parse(raw);

    assert.equal(res.status, 500);
    assert.equal(data.success, false);
    assert.equal(data.error, 'An unexpected internal error occurred.');
    assert.equal(data.stack, undefined);
    assert.ok(!raw.includes('ER_ACCESS_DENIED_ERROR'));
    assert.ok(!raw.includes('sk-12345'));
    assert.ok(!raw.includes('10.0.0.5'));
  });
});
