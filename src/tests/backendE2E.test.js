import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { apiRouter } from '../routes/apiRouter.js';
import { getPool } from '../db/pool.js';

let server;
let baseUrl;

test('Backend E2E: Express apiRouter boots and serves /api/models', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);

  server = app.listen(0);
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}/api`;

  const res = await fetch(`${baseUrl}/models`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.success, true);
  assert.ok(Array.isArray(data.models));
});

test('Backend E2E: protected domain routes enforce 401 when unauthenticated', async () => {
  const protectedEndpoints = [
    ['GET', '/social/accounts'],
    ['GET', '/ads/campaigns'],
    ['GET', '/store/orders'],
    ['GET', '/mail/accounts'],
    ['GET', '/support/tickets'],
    ['GET', '/notifications'],
    ['GET', '/admin/ai-tools'],
    ['GET', '/admin/seo/overview'],
    ['GET', '/seo/projects'],
    ['POST', '/images/generate'],
    ['DELETE', '/warehouse/templates/t1'],
  ];

  for (const [method, endpoint] of protectedEndpoints) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
    });
    assert.equal(res.status, 401, `Expected 401 for ${method} ${endpoint}, got ${res.status}`);
  }
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await getPool().end().catch(() => {});
});
