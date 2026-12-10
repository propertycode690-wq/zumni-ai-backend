import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

import { createApp } from '../app.js';
import { AdsController } from '../controllers/adsController.js';
import { AuthService } from '../services/authService.js';
import { getPool, closePool } from '../db/pool.js';

const MOCK_USERS = {
  ads_user_a: { id: 'ads_user_a', name: 'Ads User A', email: 'ads_a@test.local', role: 'USER', plan_badge: 'Workspace Member' },
  ads_user_b: { id: 'ads_user_b', name: 'Ads User B', email: 'ads_b@test.local', role: 'USER', plan_badge: 'Workspace Member' }
};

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

describe('TASK-004: Ads Controller Auth Security (/api/ads/campaigns)', () => {
  let pool;
  let originalQuery;
  let campaigns = [];
  let adsSqlCalls = [];
  let mainServer;
  let mainBaseUrl;
  let directServer;
  let directBaseUrl;
  let userAToken;

  before(async () => {
    pool = getPool();
    originalQuery = pool.query.bind(pool);

    pool.query = async (sql, params = []) => {
      const sqlStr = String(sql);

      if (sqlStr.includes('FROM users WHERE id = ?')) {
        const u = MOCK_USERS[params[0]];
        return [u ? [u] : []];
      }
      if (sqlStr.includes('INSERT IGNORE INTO users')) {
        return [{ affectedRows: 1 }];
      }

      if (sqlStr.includes('ad_campaigns') || sqlStr.includes('ad_creatives')) {
        adsSqlCalls.push({ sql: sqlStr, params: [...params] });

        if (sqlStr.startsWith('SELECT * FROM ad_campaigns WHERE user_id = ?')) {
          return [campaigns.filter((c) => c.user_id === params[0])];
        }
        if (sqlStr.startsWith('INSERT INTO ad_campaigns')) {
          const [id, user_id, name, objective, budget_amount, budget_type, start_date] = params;
          campaigns.push({ id, user_id, name, objective, status: 'ACTIVE', budget_amount, budget_type, start_date });
          return [{ affectedRows: 1 }];
        }
        if (sqlStr.startsWith('SELECT * FROM ad_campaigns WHERE id = ? AND user_id = ?')) {
          const [id, userId] = params;
          return [campaigns.filter((c) => c.id === id && c.user_id === userId)];
        }
        if (sqlStr.startsWith('SELECT * FROM ad_creatives WHERE campaign_id = ?')) {
          return [[]];
        }
        if (sqlStr.startsWith('UPDATE ad_campaigns')) {
          const [name, status, budgetAmount, id, userId] = params;
          const idx = campaigns.findIndex((c) => c.id === id && c.user_id === userId);
          if (idx === -1) return [{ affectedRows: 0 }];
          if (name !== null) campaigns[idx].name = name;
          if (status !== null) campaigns[idx].status = status;
          if (budgetAmount !== null) campaigns[idx].budget_amount = budgetAmount;
          return [{ affectedRows: 1 }];
        }
        if (sqlStr.startsWith('DELETE FROM ad_campaigns WHERE id = ? AND user_id = ?')) {
          const [id, userId] = params;
          const beforeLen = campaigns.length;
          campaigns = campaigns.filter((c) => !(c.id === id && c.user_id === userId));
          return [{ affectedRows: beforeLen - campaigns.length }];
        }
      }

      return [[]];
    };

    userAToken = AuthService.generateToken(MOCK_USERS.ads_user_a);

    const startedMain = await startServer(createApp());
    mainServer = startedMain.server;
    mainBaseUrl = startedMain.baseUrl;

    // Direct controller harness (bypasses route requireAuth) to verify controller-level fail-closed guards
    const directApp = express();
    directApp.use(express.json());
    directApp.use((req, _res, next) => {
      const mode = req.headers['x-test-auth-mode'];
      if (mode === 'guest') {
        req.user = { id: 'usr_creator', role: 'USER', isGuest: true };
      } else if (mode === 'empty-id') {
        req.user = { id: '   ', role: 'USER', isGuest: false };
      } else if (mode === 'numeric-id') {
        req.user = { id: 123, role: 'USER', isGuest: false };
      } else if (mode === 'missing-id') {
        req.user = { role: 'USER', isGuest: false };
      }
      // else req.user remains undefined
      next();
    });
    directApp.get('/campaigns', AdsController.listCampaigns);
    directApp.post('/campaigns', AdsController.createCampaign);
    directApp.get('/campaigns/:id', AdsController.getCampaign);
    directApp.patch('/campaigns/:id', AdsController.updateCampaign);
    directApp.delete('/campaigns/:id', AdsController.deleteCampaign);

    const startedDirect = await startServer(directApp);
    directServer = startedDirect.server;
    directBaseUrl = startedDirect.baseUrl;
  });

  after(async () => {
    if (pool && originalQuery) pool.query = originalQuery;
    await stopServer(mainServer);
    await stopServer(directServer);
    await closePool().catch(() => {});
  });

  beforeEach(() => {
    adsSqlCalls = [];
    campaigns = [
      {
        id: 'adcamp_user_b_1',
        user_id: 'ads_user_b',
        name: 'User B Confidential Campaign',
        objective: 'Sales',
        status: 'ACTIVE',
        budget_amount: 1000,
        budget_type: 'DAILY',
        start_date: '2026-12-01'
      },
      {
        id: 'adcamp_creator_1',
        user_id: 'usr_creator',
        name: 'Creator Campaign',
        objective: 'Traffic',
        status: 'ACTIVE',
        budget_amount: 500,
        budget_type: 'DAILY',
        start_date: '2026-12-01'
      }
    ];
  });

  it('1. all five controller methods reject missing req.user, guest, and invalid user IDs with 401 and zero SQL calls', async () => {
    const modes = ['missing-user', 'guest', 'empty-id', 'numeric-id', 'missing-id'];
    const requests = [
      { method: 'GET', path: '/campaigns' },
      { method: 'POST', path: '/campaigns', body: { name: 'Injected Campaign' } },
      { method: 'GET', path: '/campaigns/adcamp_creator_1' },
      { method: 'PATCH', path: '/campaigns/adcamp_creator_1', body: { name: 'Hacked' } },
      { method: 'DELETE', path: '/campaigns/adcamp_creator_1' }
    ];

    for (const mode of modes) {
      for (const reqSpec of requests) {
        const res = await fetch(`${directBaseUrl}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: {
            'Content-Type': 'application/json',
            ...(mode !== 'missing-user' ? { 'x-test-auth-mode': mode } : {})
          },
          body: reqSpec.body ? JSON.stringify(reqSpec.body) : undefined
        });
        const data = await res.json();
        assert.equal(res.status, 401, `Expected 401 for ${reqSpec.method} ${reqSpec.path} in mode=${mode}`);
        assert.deepEqual(data, { success: false, error: 'Authentication required.' });
      }
    }

    assert.equal(adsSqlCalls.length, 0, 'Unauthenticated/guest/invalid requests must execute zero SQL queries');
  });

  it('2. route-level unauthenticated requests to all five /api/ads/campaigns* endpoints return 401 with zero Ads SQL', async () => {
    const routes = [
      { method: 'GET', path: '/api/ads/campaigns' },
      { method: 'POST', path: '/api/ads/campaigns', body: { name: 'Guest Campaign' } },
      { method: 'GET', path: '/api/ads/campaigns/adcamp_creator_1' },
      { method: 'PATCH', path: '/api/ads/campaigns/adcamp_creator_1', body: { name: 'Hacked' } },
      { method: 'DELETE', path: '/api/ads/campaigns/adcamp_creator_1' }
    ];

    for (const r of routes) {
      const res = await fetch(`${mainBaseUrl}${r.path}`, {
        method: r.method,
        headers: { 'Content-Type': 'application/json' },
        body: r.body ? JSON.stringify(r.body) : undefined
      });
      assert.equal(res.status, 401, `Expected 401 for ${r.method} ${r.path}`);
    }

    assert.equal(adsSqlCalls.length, 0);
  });

  it('3. authenticated User A can CRUD own campaigns with SQL always bound to User A ID and never usr_creator', async () => {
    // Create
    const createRes = await fetch(`${mainBaseUrl}/api/ads/campaigns`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({ name: 'User A Launch', objective: 'Leads', budgetAmount: 250 })
    });
    const createData = await createRes.json();
    assert.equal(createRes.status, 201);
    assert.equal(createData.success, true);
    const createdId = createData.campaign.id;

    // List
    const listRes = await fetch(`${mainBaseUrl}/api/ads/campaigns`, {
      headers: { Authorization: `Bearer ${userAToken}` }
    });
    const listData = await listRes.json();
    assert.equal(listRes.status, 200);
    assert.deepEqual(listData.campaigns.map((c) => c.id), [createdId]);

    // Get
    const getRes = await fetch(`${mainBaseUrl}/api/ads/campaigns/${createdId}`, {
      headers: { Authorization: `Bearer ${userAToken}` }
    });
    assert.equal(getRes.status, 200);

    // Update
    const patchRes = await fetch(`${mainBaseUrl}/api/ads/campaigns/${createdId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({ name: 'User A Launch v2', budgetAmount: 400 })
    });
    assert.equal(patchRes.status, 200);

    // Delete
    const delRes = await fetch(`${mainBaseUrl}/api/ads/campaigns/${createdId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userAToken}` }
    });
    assert.equal(delRes.status, 200);

    // Verify SQL parameters always used ads_user_a and never usr_creator
    assert.ok(adsSqlCalls.length >= 5);
    for (const call of adsSqlCalls) {
      assert.ok(!call.params.includes('usr_creator'), 'SQL must never bind usr_creator fallback');
      if (!call.sql.includes('ad_creatives')) {
        assert.ok(call.params.includes('ads_user_a'), `Expected ads_user_a in SQL params for ${call.sql}`);
      }
    }
  });

  it('4. User A cannot access, update, or delete User B campaign (404)', async () => {
    const getRes = await fetch(`${mainBaseUrl}/api/ads/campaigns/adcamp_user_b_1`, {
      headers: { Authorization: `Bearer ${userAToken}` }
    });
    assert.equal(getRes.status, 404);

    const patchRes = await fetch(`${mainBaseUrl}/api/ads/campaigns/adcamp_user_b_1`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({ name: 'Hijacked' })
    });
    assert.equal(patchRes.status, 404);

    const delRes = await fetch(`${mainBaseUrl}/api/ads/campaigns/adcamp_user_b_1`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userAToken}` }
    });
    assert.equal(delRes.status, 404);

    // Ensure User B campaign remained untouched
    assert.equal(
      campaigns.find((c) => c.id === 'adcamp_user_b_1')?.name,
      'User B Confidential Campaign'
    );
  });
});
