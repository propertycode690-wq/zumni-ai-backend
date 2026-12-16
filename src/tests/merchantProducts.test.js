import test from 'node:test';
import assert from 'node:assert/strict';
import { MerchantController } from '../controllers/merchantController.js';
import { apiRouter } from '../routes/apiRouter.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    }
  };
}

function createFakePool(state) {
  return {
    async query(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();

      // Merchant profile SELECT by user_id
      if (normalized.startsWith('SELECT * FROM merchant_profiles WHERE user_id = ?')) {
        const found = [...state.profiles.values()].find((p) => p.user_id === params[0]);
        return [found ? [{ ...found }] : [], []];
      }

      // Merchant profile SELECT by id
      if (normalized.startsWith('SELECT * FROM merchant_profiles WHERE id = ?')) {
        const found = state.profiles.get(params[0]);
        return [found ? [{ ...found }] : [], []];
      }

      // Merchant profile INSERT
      if (normalized.startsWith('INSERT INTO merchant_profiles')) {
        const [id, user_id, store_name, payout_account] = params;
        state.profiles.set(id, {
          id,
          user_id,
          store_name,
          payout_account,
          status: 'ACTIVE',
          created_at: '2026-12-16T10:00:00.000Z'
        });
        return [{ affectedRows: 1 }, []];
      }

      // Merchant profile UPDATE
      if (normalized.startsWith('UPDATE merchant_profiles SET store_name = COALESCE')) {
        const [storeName, payoutAccount, userId] = params;
        const found = [...state.profiles.values()].find((p) => p.user_id === userId);
        if (found) {
          if (storeName !== null) found.store_name = storeName;
          if (payoutAccount !== null) found.payout_account = payoutAccount;
        }
        return [{ affectedRows: found ? 1 : 0 }, []];
      }

      // Merchant products DELETE (check before SELECTs)
      if (normalized.startsWith('DELETE FROM merchant_products WHERE id = ? AND user_id = ?')) {
        const [id, userId] = params;
        const existing = state.products.get(id);
        if (!existing || existing.user_id !== userId) {
          return [{ affectedRows: 0 }, []];
        }
        state.products.delete(id);
        return [{ affectedRows: 1 }, []];
      }

      // Merchant products INSERT
      if (normalized.startsWith('INSERT INTO merchant_products')) {
        const [id, merchant_id, user_id, sku, title, category, price, inventory, status, image_url, description] = params;
        state.products.set(id, {
          id,
          merchant_id,
          user_id,
          sku,
          title,
          category,
          price,
          inventory,
          status,
          views: 0,
          sales: 0,
          image_url,
          description,
          created_at: '2026-12-16T10:00:00.000Z',
          updated_at: '2026-12-16T10:00:00.000Z'
        });
        return [{ affectedRows: 1 }, []];
      }

      // Merchant products UPDATE
      if (normalized.startsWith('UPDATE merchant_products SET sku = ?')) {
        const [sku, title, category, price, inventory, status, image_url, description, id, userId] = params;
        const existing = state.products.get(id);
        if (!existing || existing.user_id !== userId) {
          return [{ affectedRows: 0 }, []];
        }
        Object.assign(existing, {
          sku,
          title,
          category,
          price,
          inventory,
          status,
          image_url,
          description,
          updated_at: '2026-12-16T11:00:00.000Z'
        });
        return [{ affectedRows: 1 }, []];
      }

      // Merchant products SELECT single by id AND user_id
      if (normalized.startsWith('SELECT id, merchant_id, user_id, sku, title, category, price, inventory, status, views, sales, image_url, description, created_at, updated_at FROM merchant_products WHERE id = ? AND user_id = ?')) {
        const [id, userId] = params;
        const existing = state.products.get(id);
        return [existing && existing.user_id === userId ? [{ ...existing }] : [], []];
      }

      // Merchant products SELECT single by id
      if (normalized.startsWith('SELECT id, merchant_id, user_id, sku, title, category, price, inventory, status, views, sales, image_url, description, created_at, updated_at FROM merchant_products WHERE id = ?')) {
        const existing = state.products.get(params[0]);
        return [existing ? [{ ...existing }] : [], []];
      }

      // Merchant products SELECT list
      if (normalized.startsWith('SELECT id, merchant_id, user_id, sku, title, category, price, inventory, status, views, sales, image_url, description, created_at, updated_at FROM merchant_products WHERE')) {
        const userId = params[0];
        let rows = [...state.products.values()].filter((p) => p.user_id === userId);
        let idx = 1;
        if (normalized.includes('category = ?')) {
          const cat = params[idx++];
          rows = rows.filter((p) => p.category === cat);
        }
        if (normalized.includes('status = ?')) {
          const st = params[idx++];
          rows = rows.filter((p) => p.status === st);
        }
        if (normalized.includes('(title LIKE ? OR sku LIKE ? OR description LIKE ?)')) {
          const pattern = String(params[idx]).replace(/%/g, '').toLowerCase();
          rows = rows.filter(
            (p) =>
              p.title.toLowerCase().includes(pattern) ||
              p.sku.toLowerCase().includes(pattern) ||
              String(p.description || '').toLowerCase().includes(pattern)
          );
        }
        return [rows.map((p) => ({ ...p })), []];
      }

      throw new Error(`Unexpected SQL in test mock: ${normalized}`);
    }
  };
}

test('TASK-031: Merchant Profile Persistence & Product CRUD Suite', async (t) => {
  await t.test('1. PATCH /merchant/profile validates input, auto-provisions if missing, and persists updates', async (st) => {
    const state = { profiles: new Map(), products: new Map() };
    st.mock.method(MerchantController, '_getPool', () => createFakePool(state));

    // Unauthenticated -> 401
    const unauthRes = createMockRes();
    await MerchantController.updateProfile({ body: { storeName: 'Test' } }, unauthRes);
    assert.equal(unauthRes.statusCode, 401);

    // Empty body -> 400
    const emptyRes = createMockRes();
    await MerchantController.updateProfile({ user: { id: 'usr_m1' }, body: {} }, emptyRes);
    assert.equal(emptyRes.statusCode, 400);

    // Blank storeName -> 400
    const blankRes = createMockRes();
    await MerchantController.updateProfile({ user: { id: 'usr_m1' }, body: { storeName: '   ' } }, blankRes);
    assert.equal(blankRes.statusCode, 400);

    // Valid update auto-provisions profile and saves storeName + payoutAccount
    const okRes = createMockRes();
    await MerchantController.updateProfile(
      { user: { id: 'usr_m1' }, body: { storeName: 'Apex Digital Goods', payoutAccount: 'Bank ACH ****8821' } },
      okRes
    );
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.success, true);
    assert.equal(okRes.body.profile.storeName, 'Apex Digital Goods');
    assert.equal(okRes.body.profile.payoutAccount, 'Bank ACH ****8821');
    assert.equal(state.profiles.size, 1);
  });

  await t.test('2. Merchant Product CRUD lifecycle (create, list, filter, update, boost toggle, delete) + validation', async (st) => {
    const state = { profiles: new Map(), products: new Map() };
    st.mock.method(MerchantController, '_getPool', () => createFakePool(state));

    // Validation failures
    const badTitle = createMockRes();
    await MerchantController.createProduct({ user: { id: 'usr_1' }, body: { title: '  ', price: 10 } }, badTitle);
    assert.equal(badTitle.statusCode, 400);

    const badPrice = createMockRes();
    await MerchantController.createProduct({ user: { id: 'usr_1' }, body: { title: 'Pack', price: -5 } }, badPrice);
    assert.equal(badPrice.statusCode, 400);

    const badStatus = createMockRes();
    await MerchantController.createProduct({ user: { id: 'usr_1' }, body: { title: 'Pack', price: 10, status: 'INVALID' } }, badStatus);
    assert.equal(badStatus.statusCode, 400);

    // Create product
    const createRes = createMockRes();
    await MerchantController.createProduct(
      {
        user: { id: 'usr_1' },
        body: {
          sku: 'ZUN-TEST-001',
          title: '3D Character Rig Pack',
          category: 'Animation',
          price: 49.5,
          inventory: 25,
          status: 'ACTIVE_ORGANIC',
          description: 'Production rig kit'
        }
      },
      createRes
    );
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.body.success, true);
    const createdId = createRes.body.product.id;
    assert.ok(createdId.startsWith('mprod_'));
    assert.equal(createRes.body.product.price, 49.5);
    assert.equal(createRes.body.product.inventory, 25);
    assert.equal(createRes.body.product.status, 'ACTIVE_ORGANIC');

    // List products
    const listRes = createMockRes();
    await MerchantController.listProducts({ user: { id: 'usr_1' }, query: {} }, listRes);
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.products.length, 1);
    assert.equal(listRes.body.products[0].sku, 'ZUN-TEST-001');

    // Update product & toggle to ACTIVE_BOOSTED
    const updateRes = createMockRes();
    await MerchantController.updateProduct(
      {
        user: { id: 'usr_1' },
        params: { id: createdId },
        body: { title: '3D Character Rig Pack v2', price: 59, status: 'ACTIVE_BOOSTED', inventory: 40 }
      },
      updateRes
    );
    assert.equal(updateRes.statusCode, 200);
    assert.equal(updateRes.body.product.title, '3D Character Rig Pack v2');
    assert.equal(updateRes.body.product.price, 59);
    assert.equal(updateRes.body.product.status, 'ACTIVE_BOOSTED');
    assert.equal(updateRes.body.product.inventory, 40);

    // Filter by status
    const boostedRes = createMockRes();
    await MerchantController.listProducts({ user: { id: 'usr_1' }, query: { status: 'ACTIVE_BOOSTED' } }, boostedRes);
    assert.equal(boostedRes.statusCode, 200);
    assert.equal(boostedRes.body.products.length, 1);

    // Delete product
    const deleteRes = createMockRes();
    await MerchantController.deleteProduct({ user: { id: 'usr_1' }, params: { id: createdId } }, deleteRes);
    assert.equal(deleteRes.statusCode, 200);
    assert.equal(deleteRes.body.id, createdId);
    assert.equal(state.products.size, 0);
  });

  await t.test('3. Strict per-user isolation blocks cross-merchant read, update, and delete (IDOR protection)', async (st) => {
    const state = { profiles: new Map(), products: new Map() };
    st.mock.method(MerchantController, '_getPool', () => createFakePool(state));

    const createRes = createMockRes();
    await MerchantController.createProduct(
      { user: { id: 'usr_owner' }, body: { title: 'Owner Asset', price: 20, inventory: 5 } },
      createRes
    );
    const prodId = createRes.body.product.id;

    // User B list sees 0 products
    const listOther = createMockRes();
    await MerchantController.listProducts({ user: { id: 'usr_other' }, query: {} }, listOther);
    assert.equal(listOther.statusCode, 200);
    assert.equal(listOther.body.products.length, 0);

    // User B update -> 404
    const updateOther = createMockRes();
    await MerchantController.updateProduct(
      { user: { id: 'usr_other' }, params: { id: prodId }, body: { title: 'Hacked' } },
      updateOther
    );
    assert.equal(updateOther.statusCode, 404);
    assert.equal(state.products.get(prodId).title, 'Owner Asset');

    // User B delete -> 404
    const deleteOther = createMockRes();
    await MerchantController.deleteProduct({ user: { id: 'usr_other' }, params: { id: prodId } }, deleteOther);
    assert.equal(deleteOther.statusCode, 404);
    assert.equal(state.products.size, 1);
  });

  await t.test('4. Express apiRouter mounts all 4 /merchant/products routes behind requireAuth', async () => {
    const expectedRoutes = [
      { method: 'get', path: '/merchant/products' },
      { method: 'post', path: '/merchant/products' },
      { method: 'patch', path: '/merchant/products/:id' },
      { method: 'delete', path: '/merchant/products/:id' }
    ];

    for (const expected of expectedRoutes) {
      const layer = apiRouter.stack.find(
        (l) => l.route && l.route.path === expected.path && l.route.methods[expected.method]
      );
      assert.ok(layer, `Expected route ${expected.method.toUpperCase()} ${expected.path} to be mounted`);
      assert.ok(layer.route.stack.length >= 2, `Expected requireAuth middleware before handler on ${expected.path}`);

      const authMiddleware = layer.route.stack[0].handle;
      const resUnauth = createMockRes();
      let nextCalled = false;
      await authMiddleware({ headers: {} }, resUnauth, () => {
        nextCalled = true;
      });
      assert.equal(nextCalled, false);
      assert.equal(resUnauth.statusCode, 401);
    }
  });
});
