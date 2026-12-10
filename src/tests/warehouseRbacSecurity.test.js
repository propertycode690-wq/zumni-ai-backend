import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

import { createApp } from '../app.js';
import { WarehouseController } from '../controllers/warehouseController.js';
import { AuthService } from '../services/authService.js';
import { getPool, closePool } from '../db/pool.js';

const MOCK_USERS = {
  wh_user_std: { id: 'wh_user_std', name: 'WH Std User', email: 'wh_std@test.local', role: 'USER', plan_badge: 'Workspace Member' },
  wh_user_admin: { id: 'wh_user_admin', name: 'WH Admin', email: 'wh_admin@test.local', role: 'ADMIN', plan_badge: 'Admin' },
  wh_user_super: { id: 'wh_user_super', name: 'WH SuperAdmin', email: 'wh_super@test.local', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }
};

const MOCK_TEMPLATES = [
  {
    id: 'wh_rbac_approved_1',
    title: 'WH_RBAC_Approved_Alpha',
    description: 'Public approved template',
    category: 'Automation',
    creator_name: 'Creator A',
    creator_id: 'wh_user_std',
    is_verified_creator: 1,
    tags: '["rbac_test"]',
    licensing: 'Commercial Pro',
    downloads: 10,
    likes: 2,
    format: 'Workflow',
    rating: 4.9,
    moderation_status: 'APPROVED',
    is_saved: 0,
    created_at: '2026-12-08T00:00:00.000Z'
  },
  {
    id: 'wh_rbac_pending_1',
    title: 'WH_RBAC_Pending_Beta',
    description: 'Unapproved pending template',
    category: 'Automation',
    creator_name: 'Creator A',
    creator_id: 'wh_user_std',
    is_verified_creator: 1,
    tags: '["rbac_test"]',
    licensing: 'Commercial Pro',
    downloads: 5,
    likes: 1,
    format: 'Workflow',
    rating: 4.5,
    moderation_status: 'PENDING',
    is_saved: 0,
    created_at: '2026-12-08T00:00:00.000Z'
  },
  {
    id: 'wh_rbac_flagged_1',
    title: 'WH_RBAC_Flagged_Gamma',
    description: 'Flagged restricted template',
    category: 'Marketing',
    creator_name: 'Creator A',
    creator_id: 'wh_user_std',
    is_verified_creator: 1,
    tags: '["rbac_test"]',
    licensing: 'Standard Community',
    downloads: 1,
    likes: 0,
    format: 'Prompt',
    rating: 3.0,
    moderation_status: 'FLAGGED',
    is_saved: 0,
    created_at: '2026-12-08T00:00:00.000Z'
  }
];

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

describe('TASK-002: Warehouse Public RBAC Security (/api/warehouse/templates)', () => {
  let pool;
  let originalQuery;
  let capturedQueries = [];
  let mainServer;
  let mainBaseUrl;
  let directServer;
  let directBaseUrl;
  let userToken;
  let adminToken;
  let superAdminToken;

  before(async () => {
    pool = getPool();
    originalQuery = pool.query.bind(pool);

    // Deterministic in-memory SQL handler verifying both SQL predicates and HTTP responses
    pool.query = async (sql, params = []) => {
      const sqlStr = String(sql);

      if (sqlStr.includes('FROM users WHERE id = ?')) {
        const u = MOCK_USERS[params[0]];
        return [u ? [u] : []];
      }

      if (sqlStr.includes('INSERT IGNORE INTO users')) {
        return [{ affectedRows: 1 }];
      }

      if (sqlStr.includes('FROM warehouse_templates')) {
        capturedQueries.push({ sql: sqlStr, params: [...params] });

        let rows = [...MOCK_TEMPLATES];
        if (sqlStr.includes("moderation_status = 'APPROVED'")) {
          rows = rows.filter((r) => r.moderation_status === 'APPROVED');
        }

        let idx = 0;
        if (sqlStr.includes('AND category = ?')) {
          const cat = params[idx++];
          rows = rows.filter((r) => r.category === cat);
        }

        if (sqlStr.includes('title LIKE ?')) {
          const wild = String(params[idx] || '').replace(/%/g, '').toLowerCase();
          rows = rows.filter(
            (r) =>
              r.title.toLowerCase().includes(wild) ||
              r.description.toLowerCase().includes(wild) ||
              r.creator_name.toLowerCase().includes(wild) ||
              r.tags.toLowerCase().includes(wild)
          );
        }

        return [rows];
      }

      return [[]];
    };

    userToken = AuthService.generateToken(MOCK_USERS.wh_user_std);
    adminToken = AuthService.generateToken(MOCK_USERS.wh_user_admin);
    superAdminToken = AuthService.generateToken(MOCK_USERS.wh_user_super);

    const startedMain = await startServer(createApp());
    mainServer = startedMain.server;
    mainBaseUrl = startedMain.baseUrl;

    const directApp = express();
    directApp.get('/missing-user', WarehouseController.listTemplates);
    directApp.get(
      '/spoofed-guest',
      (req, _res, next) => {
        req.user = { id: 'guest_spoof', role: 'ADMIN', isGuest: true };
        next();
      },
      WarehouseController.listTemplates
    );
    const startedDirect = await startServer(directApp);
    directServer = startedDirect.server;
    directBaseUrl = startedDirect.baseUrl;
  });

  after(async () => {
    if (pool && originalQuery) {
      pool.query = originalQuery;
    }
    await stopServer(mainServer);
    await stopServer(directServer);
    await closePool().catch(() => {});
  });

  it('1. guest without includeAll receives ONLY APPROVED templates', async () => {
    capturedQueries = [];
    const res = await fetch(`${mainBaseUrl}/api/warehouse/templates`);
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.equal(data.success, true);
    assert.deepEqual(
      data.templates.map((t) => ({ id: t.id, moderationStatus: t.moderationStatus })),
      [{ id: 'wh_rbac_approved_1', moderationStatus: 'APPROVED' }]
    );
    assert.match(capturedQueries[0].sql, /moderation_status = 'APPROVED'/);
  });

  it('2. guest with includeAll=true, includeAll=false, and includeAll=1 receives ONLY APPROVED templates', async () => {
    for (const val of ['true', 'false', '1', 'yes']) {
      capturedQueries = [];
      const res = await fetch(`${mainBaseUrl}/api/warehouse/templates?includeAll=${val}`);
      const data = await res.json();

      assert.equal(res.status, 200);
      assert.deepEqual(
        data.templates.map((t) => ({ id: t.id, moderationStatus: t.moderationStatus })),
        [{ id: 'wh_rbac_approved_1', moderationStatus: 'APPROVED' }],
        `Guest with includeAll=${val} must only see APPROVED`
      );
      assert.match(capturedQueries[0].sql, /moderation_status = 'APPROVED'/);
    }
  });

  it('3. missing req.user and guest with spoofed ADMIN role receive ONLY APPROVED templates', async () => {
    const rMissing = await fetch(`${directBaseUrl}/missing-user?includeAll=true`);
    const dMissing = await rMissing.json();
    assert.equal(rMissing.status, 200);
    assert.deepEqual(
      dMissing.templates.map((t) => t.id),
      ['wh_rbac_approved_1']
    );

    const rSpoof = await fetch(`${directBaseUrl}/spoofed-guest?includeAll=true`);
    const dSpoof = await rSpoof.json();
    assert.equal(rSpoof.status, 200);
    assert.deepEqual(
      dSpoof.templates.map((t) => t.id),
      ['wh_rbac_approved_1']
    );
  });

  it('4. authenticated USER with includeAll=true and includeAll=false receives ONLY APPROVED templates', async () => {
    for (const val of ['true', 'false']) {
      capturedQueries = [];
      const res = await fetch(`${mainBaseUrl}/api/warehouse/templates?includeAll=${val}`, {
        headers: { Authorization: `Bearer ${userToken}` }
      });
      const data = await res.json();

      assert.equal(res.status, 200);
      assert.deepEqual(
        data.templates.map((t) => ({ id: t.id, moderationStatus: t.moderationStatus })),
        [{ id: 'wh_rbac_approved_1', moderationStatus: 'APPROVED' }],
        `USER with includeAll=${val} must only see APPROVED`
      );
      assert.match(capturedQueries[0].sql, /moderation_status = 'APPROVED'/);
    }
  });

  it('5. ADMIN sees APPROVED, PENDING, and FLAGGED templates by default', async () => {
    capturedQueries = [];
    const res = await fetch(`${mainBaseUrl}/api/warehouse/templates`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(
      data.templates.map((t) => t.moderationStatus).sort(),
      ['APPROVED', 'FLAGGED', 'PENDING']
    );
    assert.doesNotMatch(capturedQueries[0].sql, /moderation_status = 'APPROVED'/);
  });

  it('6. SUPER_ADMIN sees APPROVED, PENDING, and FLAGGED templates by default', async () => {
    capturedQueries = [];
    const res = await fetch(`${mainBaseUrl}/api/warehouse/templates`, {
      headers: { Authorization: `Bearer ${superAdminToken}` }
    });
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.deepEqual(
      data.templates.map((t) => t.moderationStatus).sort(),
      ['APPROVED', 'FLAGGED', 'PENDING']
    );
    assert.doesNotMatch(capturedQueries[0].sql, /moderation_status = 'APPROVED'/);
  });

  it('7. preserves category and search filters while enforcing RBAC', async () => {
    // Marketing only has FLAGGED -> USER with includeAll=true gets 0, ADMIN gets 1
    const userRes = await fetch(
      `${mainBaseUrl}/api/warehouse/templates?category=Marketing&search=WH_RBAC_&includeAll=true`,
      { headers: { Authorization: `Bearer ${userToken}` } }
    );
    const userData = await userRes.json();
    assert.equal(userRes.status, 200);
    assert.equal(userData.templates.length, 0);

    const adminRes = await fetch(
      `${mainBaseUrl}/api/warehouse/templates?category=Marketing&search=WH_RBAC_`,
      { headers: { Authorization: `Bearer ${adminToken}` } }
    );
    const adminData = await adminRes.json();
    assert.equal(adminRes.status, 200);
    assert.deepEqual(
      adminData.templates.map((t) => ({ id: t.id, moderationStatus: t.moderationStatus })),
      [{ id: 'wh_rbac_flagged_1', moderationStatus: 'FLAGGED' }]
    );

    // Automation has APPROVED + PENDING -> guest gets only APPROVED
    const guestRes = await fetch(`${mainBaseUrl}/api/warehouse/templates?category=Automation&search=Beta`);
    const guestData = await guestRes.json();
    assert.equal(guestRes.status, 200);
    assert.equal(guestData.templates.length, 0);

    const guestApprovedRes = await fetch(`${mainBaseUrl}/api/warehouse/templates?category=Automation&search=Alpha`);
    const guestApprovedData = await guestApprovedRes.json();
    assert.equal(guestApprovedRes.status, 200);
    assert.deepEqual(
      guestApprovedData.templates.map((t) => t.id),
      ['wh_rbac_approved_1']
    );
  });
});
