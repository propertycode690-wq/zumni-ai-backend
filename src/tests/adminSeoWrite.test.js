import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { SeoController } from '../controllers/seoController.js';
import { apiRouter } from '../routes/apiRouter.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

test('REM-05: Admin SEO Write CRUD, Validation, Auth Hardening & Route RBAC', async (t) => {
  const origGetPool = SeoController._getPool;

  t.after(() => {
    SeoController._getPool = origGetPool;
  });

  await t.test('1. User-scoped listProjects and createProject enforce 401 without req.user (no usr_creator fallback)', async () => {
    SeoController._getPool = () => ({
      async query() {
        throw new Error('DB should not be queried when unauthenticated');
      }
    });

    const resList = createMockRes();
    await SeoController.listProjects({}, resList);
    assert.equal(resList.statusCode, 401);
    assert.equal(resList.body.success, false);

    const resCreate = createMockRes();
    await SeoController.createProject({ body: { name: 'X', domain: 'x.com' } }, resCreate);
    assert.equal(resCreate.statusCode, 401);
    assert.equal(resCreate.body.success, false);
  });

  await t.test('2. Admin SEO Project CRUD (list, create, update, delete + 400/404 validation)', async () => {
    const projects = new Map();
    const keywords = new Map([
      ['kw_child', { id: 'kw_child', project_id: 'seop_1', keyword: 'child kw' }]
    ]);
    projects.set('seop_1', {
      id: 'seop_1',
      user_id: 'usr_a',
      name: 'Existing Project',
      domain: 'existing.io',
      target_country: 'US',
      created_at: '2026-12-10T00:00:00Z'
    });

    SeoController._getPool = () => ({
      async query(sql, params = []) {
        if (sql.startsWith('DELETE FROM seo_keywords WHERE project_id = ?')) {
          let removed = 0;
          for (const [kId, kw] of keywords.entries()) {
            if (kw.project_id === params[0]) {
              keywords.delete(kId);
              removed++;
            }
          }
          return [{ affectedRows: removed }];
        }
        if (sql.startsWith('DELETE FROM seo_projects WHERE id = ?')) {
          const existed = projects.delete(params[0]);
          return [{ affectedRows: existed ? 1 : 0 }];
        }
        if (sql.includes('FROM seo_projects p')) {
          return [[...projects.values()].map((p) => ({ ...p, keyword_count: [...keywords.values()].filter((k) => k.project_id === p.id).length }))];
        }
        if (sql.startsWith('INSERT INTO seo_projects')) {
          const [id, user_id, name, domain, target_country] = params;
          projects.set(id, { id, user_id, name, domain, target_country, created_at: new Date().toISOString() });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('SELECT') && sql.includes('FROM seo_projects WHERE id = ?')) {
          const found = projects.get(params[0]);
          return [found ? [found] : []];
        }
        if (sql.startsWith('UPDATE seo_projects SET')) {
          const [name, domain, target_country, id] = params;
          const cur = projects.get(id);
          if (cur) projects.set(id, { ...cur, name, domain, target_country });
          return [{ affectedRows: cur ? 1 : 0 }];
        }
        return [{ affectedRows: 1 }];
      }
    });

    // List
    const listRes = createMockRes();
    await SeoController.adminListProjects({ user: { id: 'adm_1', role: 'ADMIN' } }, listRes);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.projects.length, 1);
    assert.equal(listRes.body.projects[0].keywordCount, 1);

    // Create validation 400
    const badCreateRes = createMockRes();
    await SeoController.adminCreateProject({ user: { id: 'adm_1' }, body: { name: 'Missing Domain' } }, badCreateRes);
    assert.equal(badCreateRes.statusCode, 400);

    // Create 201
    const createRes = createMockRes();
    await SeoController.adminCreateProject(
      { user: { id: 'adm_1', email: 'admin@zunme.ai' }, body: { name: 'Growth Hub', domain: 'zunme.ai', targetCountry: 'uk' } },
      createRes
    );
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.project.name, 'Growth Hub');
    assert.equal(createRes.body.project.targetCountry, 'UK');
    const createdId = createRes.body.project.id;

    // Update 404
    const missUpdate = createMockRes();
    await SeoController.adminUpdateProject({ params: { id: 'seop_missing' }, body: { name: 'X' } }, missUpdate);
    assert.equal(missUpdate.statusCode, 404);

    // Update 200
    const updateRes = createMockRes();
    await SeoController.adminUpdateProject(
      { params: { id: createdId }, user: { email: 'admin@zunme.ai' }, body: { name: 'Growth Hub v2', domain: 'docs.zunme.ai' } },
      updateRes
    );
    assert.equal(updateRes.statusCode, 200);
    assert.equal(updateRes.body.project.name, 'Growth Hub v2');
    assert.equal(updateRes.body.project.domain, 'docs.zunme.ai');

    // Delete 200 (also deletes child keywords of seop_1)
    const delRes = createMockRes();
    await SeoController.adminDeleteProject({ params: { id: 'seop_1' }, user: { email: 'admin@zunme.ai' } }, delRes);
    assert.equal(delRes.statusCode, 200);
    assert.equal(projects.has('seop_1'), false);
    assert.equal(keywords.has('kw_child'), false);
  });

  await t.test('3. Admin SEO Keyword CRUD (create, update across tenants, delete + 400/404 validation)', async () => {
    const projects = new Map([['seop_1', { id: 'seop_1', name: 'Main' }]]);
    const keywords = new Map();

    SeoController._getPool = () => ({
      async query(sql, params = []) {
        if (sql.startsWith('DELETE FROM seo_keywords WHERE id = ?')) {
          const existed = keywords.delete(params[0]);
          return [{ affectedRows: existed ? 1 : 0 }];
        }
        if (sql.startsWith('SELECT') && sql.includes('FROM seo_projects WHERE id = ?')) {
          const p = projects.get(params[0]);
          return [p ? [p] : []];
        }
        if (sql.startsWith('SELECT') && sql.includes('FROM seo_projects ORDER BY created_at ASC')) {
          return [[...projects.values()]];
        }
        if (sql.startsWith('INSERT INTO seo_keywords')) {
          const [id, project_id, keyword, search_volume, difficulty, difficulty_score, cpc, intent, status] = params;
          keywords.set(id, {
            id,
            project_id,
            keyword,
            search_volume,
            difficulty,
            difficulty_score,
            cpc,
            intent,
            status,
            created_at: new Date().toISOString()
          });
          return [{ affectedRows: 1 }];
        }
        if (sql.startsWith('SELECT') && sql.includes('FROM seo_keywords WHERE id = ?')) {
          const k = keywords.get(params[0]);
          return [k ? [k] : []];
        }
        if (sql.startsWith('UPDATE seo_keywords')) {
          const [project_id, keyword, search_volume, difficulty, difficulty_score, cpc, intent, status, id] = params;
          const cur = keywords.get(id);
          if (cur) {
            keywords.set(id, { ...cur, project_id, keyword, search_volume, difficulty, difficulty_score, cpc, intent, status });
          }
          return [{ affectedRows: cur ? 1 : 0 }];
        }
        return [{ affectedRows: 1 }];
      }
    });

    // Validation 400
    const badKw = createMockRes();
    await SeoController.adminCreateKeyword({ user: { id: 'adm_1' }, body: { keyword: '   ' } }, badKw);
    assert.equal(badKw.statusCode, 400);

    // Invalid projectId 404
    const badProjKw = createMockRes();
    await SeoController.adminCreateKeyword({ user: { id: 'adm_1' }, body: { keyword: 'test kw', projectId: 'seop_missing' } }, badProjKw);
    assert.equal(badProjKw.statusCode, 404);

    // Create 201 (score clamped to 100)
    const createKw = createMockRes();
    await SeoController.adminCreateKeyword(
      {
        user: { id: 'adm_1', email: 'admin@zunme.ai' },
        body: {
          keyword: 'ai automation suite',
          projectId: 'seop_1',
          searchVolume: '18,000/mo',
          difficulty: 'Hard',
          difficultyScore: 150,
          cpc: '$4.80',
          intent: 'Commercial',
          status: 'Targeted'
        }
      },
      createKw
    );
    assert.equal(createKw.statusCode, 201);
    assert.equal(createKw.body.keyword.difficultyScore, 100);
    const kwId = createKw.body.keyword.id;

    // Update 200
    const updKw = createMockRes();
    await SeoController.adminUpdateKeyword(
      {
        params: { id: kwId },
        user: { email: 'admin@zunme.ai' },
        body: { status: 'Published', difficulty: 'Moderate', difficultyScore: 52 }
      },
      updKw
    );
    assert.equal(updKw.statusCode, 200);
    assert.equal(updKw.body.keyword.status, 'Published');
    assert.equal(updKw.body.keyword.difficultyScore, 52);

    // Delete 200 then 404 on repeat
    const delKw = createMockRes();
    await SeoController.adminDeleteKeyword({ params: { id: kwId }, user: { email: 'admin@zunme.ai' } }, delKw);
    assert.equal(delKw.statusCode, 200);

    const delMiss = createMockRes();
    await SeoController.adminDeleteKeyword({ params: { id: kwId }, user: { email: 'admin@zunme.ai' } }, delMiss);
    assert.equal(delMiss.statusCode, 404);
  });

  await t.test('4. Express apiRouter mounts all 7 Admin SEO routes behind ADMIN/SUPER_ADMIN RBAC', async () => {
    const expectedRoutes = [
      { method: 'get', path: '/admin/seo/projects' },
      { method: 'post', path: '/admin/seo/projects' },
      { method: 'patch', path: '/admin/seo/projects/:id' },
      { method: 'delete', path: '/admin/seo/projects/:id' },
      { method: 'post', path: '/admin/seo/keywords' },
      { method: 'patch', path: '/admin/seo/keywords/:id' },
      { method: 'delete', path: '/admin/seo/keywords/:id' }
    ];

    SeoController._getPool = () => ({
      async query(sql) {
        if (sql.includes('FROM seo_projects')) return [[]];
        return [{ affectedRows: 1 }];
      }
    });

    for (const expected of expectedRoutes) {
      const layer = apiRouter.stack.find(
        (l) => l.route && l.route.path === expected.path && l.route.methods[expected.method]
      );
      assert.ok(layer, `Route ${expected.method.toUpperCase()} ${expected.path} must be mounted`);
      assert.ok(layer.route.stack.length >= 2, `Route ${expected.path} must include RBAC middleware before handler`);

      const rbacMiddleware = layer.route.stack[0].handle;

      // Unauthenticated -> 401
      const resUnauth = createMockRes();
      let nextCalled = false;
      rbacMiddleware({ user: null }, resUnauth, () => { nextCalled = true; });
      assert.equal(nextCalled, false);
      assert.equal(resUnauth.statusCode, 401);

      // Standard USER -> 403
      const resUser = createMockRes();
      rbacMiddleware({ user: { id: 'u1', role: 'USER', isGuest: false } }, resUser, () => { nextCalled = true; });
      assert.equal(nextCalled, false);
      assert.equal(resUser.statusCode, 403);

      // ADMIN -> next() allowed
      const resAdmin = createMockRes();
      rbacMiddleware({ user: { id: 'a1', role: 'ADMIN', isGuest: false } }, resAdmin, () => { nextCalled = true; });
      assert.equal(nextCalled, true);

      // SUPER_ADMIN -> next() allowed
      nextCalled = false;
      const resSa = createMockRes();
      rbacMiddleware({ user: { id: 'sa1', role: 'SUPER_ADMIN', isGuest: false } }, resSa, () => { nextCalled = true; });
      assert.equal(nextCalled, true);
    }
  });
});
