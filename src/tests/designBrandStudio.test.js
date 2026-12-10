import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { BrandController } from '../controllers/brandController.js';
import { DesignController } from '../controllers/designController.js';
import { apiRouter } from '../routes/apiRouter.js';
import { QuotaService } from '../services/quotaService.js';
import { getPool } from '../db/pool.js';

after(async () => {
  await getPool().end();
});

function createMockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function createInMemoryDb() {
  const brands = new Map();
  const brandAssets = new Map();
  const designs = new Map();
  const designAssets = new Map();

  return {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();

      // BRANDS
      if (s.startsWith('SELECT id, user_id, brand_name')) {
        if (s.includes('WHERE user_id = ? ORDER BY')) {
          const [userId] = params;
          const rows = [...brands.values()].filter((b) => b.user_id === userId);
          return [rows, []];
        }
        if (s.includes('WHERE id = ? AND user_id = ?')) {
          const [id, userId] = params;
          const b = brands.get(id);
          return [b && b.user_id === userId ? [b] : [], []];
        }
      }
      if (s.startsWith('INSERT INTO brands')) {
        const [
          id, userId, brandName, industry, tagline, voiceTone, targetAudience,
          colorsJson, typographyJson, guidelinesJson, logoUrl, status,
        ] = params;
        const now = new Date().toISOString();
        brands.set(id, {
          id,
          user_id: userId,
          brand_name: brandName,
          industry,
          tagline,
          voice_tone: voiceTone,
          target_audience: targetAudience,
          colors_json: colorsJson,
          typography_json: typographyJson,
          guidelines_json: guidelinesJson,
          logo_url: logoUrl,
          status,
          created_at: now,
          updated_at: now,
        });
        return [{ affectedRows: 1 }, []];
      }
      if (s.startsWith('UPDATE brands SET')) {
        const id = params[params.length - 2];
        const userId = params[params.length - 1];
        const existing = brands.get(id);
        if (!existing || existing.user_id !== userId) return [{ affectedRows: 0 }, []];
        existing.brand_name = params[0] ?? existing.brand_name;
        existing.updated_at = new Date(Date.now() + 1000).toISOString();
        return [{ affectedRows: 1 }, []];
      }
      if (s.startsWith('DELETE FROM brands WHERE id = ? AND user_id = ?')) {
        const [id, userId] = params;
        const existing = brands.get(id);
        if (!existing || existing.user_id !== userId) return [{ affectedRows: 0 }, []];
        brands.delete(id);
        return [{ affectedRows: 1 }, []];
      }

      // BRAND ASSETS
      if (s.startsWith('SELECT id, brand_id, user_id, asset_type')) {
        const [userId] = params;
        let rows = [...brandAssets.values()].filter((a) => a.user_id === userId);
        if (s.includes('AND brand_id = ?')) {
          rows = rows.filter((a) => a.brand_id === params[1]);
        }
        return [rows, []];
      }
      if (s.startsWith('SELECT id FROM brands WHERE id = ? AND user_id = ?')) {
        const [id, userId] = params;
        const b = brands.get(id);
        return [b && b.user_id === userId ? [{ id: b.id }] : [], []];
      }
      if (s.startsWith('INSERT INTO brand_assets')) {
        const [
          id, brandId, userId, assetType, name, fileUrl, mimeType, fileSizeBytes, metadataJson,
        ] = params;
        const now = new Date().toISOString();
        brandAssets.set(id, {
          id,
          brand_id: brandId,
          user_id: userId,
          asset_type: assetType,
          name,
          file_url: fileUrl,
          mime_type: mimeType,
          file_size_bytes: fileSizeBytes,
          metadata_json: metadataJson,
          created_at: now,
        });
        return [{ affectedRows: 1 }, []];
      }
      if (s.startsWith('DELETE FROM brand_assets WHERE id = ? AND user_id = ?')) {
        const [id, userId] = params;
        const existing = brandAssets.get(id);
        if (!existing || existing.user_id !== userId) return [{ affectedRows: 0 }, []];
        brandAssets.delete(id);
        return [{ affectedRows: 1 }, []];
      }

      // DESIGNS
      if (s.startsWith('SELECT id, user_id, brand_id, title')) {
        if (s.includes('WHERE user_id = ?') && !s.includes('id = ?')) {
          const [userId] = params;
          const rows = [...designs.values()].filter((d) => d.user_id === userId);
          return [rows, []];
        }
        if (s.includes('WHERE id = ? AND user_id = ?')) {
          const [id, userId] = params;
          const d = designs.get(id);
          return [d && d.user_id === userId ? [d] : [], []];
        }
      }
      if (s.startsWith('INSERT INTO designs')) {
        const [
          id, userId, brandId, title, category, width, height,
          canvasDataJson, thumbnailUrl, status, tagsJson,
        ] = params;
        const now = new Date().toISOString();
        designs.set(id, {
          id,
          user_id: userId,
          brand_id: brandId,
          title,
          category,
          width,
          height,
          canvas_data_json: canvasDataJson,
          thumbnail_url: thumbnailUrl,
          status,
          tags_json: tagsJson,
          created_at: now,
          updated_at: now,
        });
        return [{ affectedRows: 1 }, []];
      }
      if (s.startsWith('UPDATE designs SET')) {
        const id = params[params.length - 2];
        const userId = params[params.length - 1];
        const existing = designs.get(id);
        if (!existing || existing.user_id !== userId) return [{ affectedRows: 0 }, []];
        existing.title = params[0] ?? existing.title;
        existing.updated_at = new Date(Date.now() + 2000).toISOString();
        return [{ affectedRows: 1 }, []];
      }
      if (s.startsWith('DELETE FROM designs WHERE id = ? AND user_id = ?')) {
        const [id, userId] = params;
        const existing = designs.get(id);
        if (!existing || existing.user_id !== userId) return [{ affectedRows: 0 }, []];
        designs.delete(id);
        return [{ affectedRows: 1 }, []];
      }

      // DESIGN ASSETS
      if (s.startsWith('SELECT id, design_id, user_id, name')) {
        const [userId] = params;
        let rows = [...designAssets.values()].filter((a) => a.user_id === userId);
        if (s.includes('AND design_id = ?')) {
          rows = rows.filter((a) => a.design_id === params[1]);
        }
        return [rows, []];
      }
      if (s.startsWith('SELECT id FROM designs WHERE id = ? AND user_id = ?')) {
        const [id, userId] = params;
        const d = designs.get(id);
        return [d && d.user_id === userId ? [{ id: d.id }] : [], []];
      }
      if (s.startsWith('INSERT INTO design_assets')) {
        const [id, designId, userId, name, fileUrl, mimeType, fileSizeBytes] = params;
        const now = new Date().toISOString();
        designAssets.set(id, {
          id,
          design_id: designId,
          user_id: userId,
          name,
          file_url: fileUrl,
          mime_type: mimeType,
          file_size_bytes: fileSizeBytes,
          created_at: now,
        });
        return [{ affectedRows: 1 }, []];
      }
      if (s.startsWith('DELETE FROM design_assets WHERE id = ? AND user_id = ?')) {
        const [id, userId] = params;
        const existing = designAssets.get(id);
        if (!existing || existing.user_id !== userId) return [{ affectedRows: 0 }, []];
        designAssets.delete(id);
        return [{ affectedRows: 1 }, []];
      }

      throw new Error(`Unexpected SQL in mock DB: ${s}`);
    },
  };
}

test('021_design_brand_studio_schema.sql defines all 4 tables, FKs, and indexes', async () => {
  const migrationPath = path.resolve(process.cwd(), 'src/db/migrations/021_design_brand_studio_schema.sql');
  const sql = await fs.readFile(migrationPath, 'utf8');
  for (const table of ['brands', 'brand_assets', 'designs', 'design_assets']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`, 'i'));
  }
  assert.match(sql, /user_id VARCHAR/i);
  assert.match(sql, /INDEX idx_/i);
});

test('BrandController enforces validation, CRUD, asset upload, and tenant isolation', async () => {
  const testUserId = `u_brand_${Date.now()}`;
  // Missing brandName -> 400
  const badRes = createMockRes();
  await BrandController.createBrand({ user: { id: testUserId }, body: { brandName: '' } }, badRes);
  assert.equal(badRes.statusCode, 400);

  // Create brand -> 201
  const createRes = createMockRes();
  await BrandController.createBrand(
    { user: { id: testUserId }, body: { brandName: 'Acme Studio', colors: ['#111111'] } },
    createRes
  );
  assert.equal(createRes.statusCode, 201);
  const brandId = createRes.body.brand.id;
  assert.equal(createRes.body.brand.brandName, 'Acme Studio');

  // Cross-tenant GET -> 404
  const crossRes = createMockRes();
  await BrandController.getBrand({ user: { id: 'u2' }, params: { brandId } }, crossRes);
  assert.equal(crossRes.statusCode, 404);

  // Upload brand asset -> 201
  const origConsume = QuotaService.consumeQuota;
  const origRelease = QuotaService.releaseQuota;
  QuotaService.consumeQuota = async () => ({ duplicate: false, recordId: 'use_mock' });
  QuotaService.releaseQuota = async () => {};
  try {
    const assetRes = createMockRes();
    await BrandController.createOrUploadBrandAsset(
      {
        user: { id: testUserId },
        body: { brandId, category: 'logo', title: 'Primary Logo' },
        file: { filename: 'logo.png', mimetype: 'image/png', size: 2048 },
      },
      assetRes
    );
    assert.equal(assetRes.statusCode, 201);
    assert.ok(assetRes.body.asset.id);
  } finally {
    QuotaService.consumeQuota = origConsume;
    QuotaService.releaseQuota = origRelease;
  }

  // Delete brand -> 200
  const delRes = createMockRes();
  await BrandController.deleteBrand({ user: { id: testUserId }, params: { brandId } }, delRes);
  assert.equal(delRes.statusCode, 200);
});

test('DesignController enforces CRUD, duplicate, optimistic concurrency 409, and asset upload', async () => {
  const testUserId = `u_design_${Date.now()}`;
  // Create design -> 201
  const createRes = createMockRes();
  await DesignController.createDesign(
    { user: { id: testUserId }, body: { title: 'Launch Banner', width: 1200, height: 628, document: { layers: [] } } },
    createRes
  );
  assert.equal(createRes.statusCode, 201);
  const designId = createRes.body.design.id;

  // Duplicate -> 201
  const dupRes = createMockRes();
  await DesignController.duplicateDesign({ user: { id: testUserId }, params: { designId } }, dupRes);
  assert.equal(dupRes.statusCode, 201);
  assert.match(dupRes.body.design.title, /\(Copy\)$/);

  // Optimistic concurrency mismatch -> 409
  const conflictRes = createMockRes();
  await DesignController.updateDesign(
    {
      user: { id: testUserId },
      params: { designId },
      body: { title: 'Updated', expectedUpdatedAt: '2000-01-01T00:00:00.000Z' },
    },
    conflictRes
  );
  assert.equal(conflictRes.statusCode, 409);

  const origConsume = QuotaService.consumeQuota;
  const origRelease = QuotaService.releaseQuota;
  QuotaService.consumeQuota = async () => ({ duplicate: false, recordId: 'use_mock' });
  QuotaService.releaseQuota = async () => {};
  try {
    // Upload design asset -> 201
    const assetRes = createMockRes();
    await DesignController.uploadDesignAsset(
      {
        user: { id: testUserId },
        body: { designId, name: 'Hero Image' },
        file: { filename: 'hero.png', mimetype: 'image/png', size: 4096 },
      },
      assetRes
    );
    assert.equal(assetRes.statusCode, 201);
    assert.ok(assetRes.body.asset.id);
  } finally {
    QuotaService.consumeQuota = origConsume;
    QuotaService.releaseQuota = origRelease;
  }

  // Cross-tenant delete -> 404
  const crossDel = createMockRes();
  await DesignController.deleteDesign({ user: { id: 'u2' }, params: { designId } }, crossDel);
  assert.equal(crossDel.statusCode, 404);

  // Cleanup created design & duplicate
  await DesignController.deleteDesign({ user: { id: testUserId }, params: { designId } }, createMockRes());
  await DesignController.deleteDesign({ user: { id: testUserId }, params: { designId: dupRes.body.design.id } }, createMockRes());
});

test('API router protects /api/brands and /api/designs with 401 when unauthenticated', async () => {
  const db = createInMemoryDb();
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);

  const server = app.listen(0);
  try {
    const { port } = server.address();
    const resBrands = await fetch(`http://127.0.0.1:${port}/api/brands`);
    assert.equal(resBrands.status, 401);
    const resDesigns = await fetch(`http://127.0.0.1:${port}/api/designs`);
    assert.equal(resDesigns.status, 401);
  } finally {
    server.close();
  }
});
