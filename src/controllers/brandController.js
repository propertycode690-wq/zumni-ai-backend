import crypto from 'crypto';
import { getPool } from '../db/pool.js';
import { QuotaService, QuotaExceededError } from '../services/quotaService.js';

function formatBrandRow(r) {
  let metadata = {};
  try { metadata = r.metadata ? JSON.parse(r.metadata) : {}; } catch {}
  return {
    id: r.id,
    userId: r.user_id,
    brandName: r.brand_name,
    tagline: r.tagline || '',
    industry: r.industry || '',
    targetAudience: r.target_audience || '',
    voiceTone: r.voice_tone || '',
    primaryColor: r.primary_color || '#6E56CF',
    secondaryColor: r.secondary_color || '#111625',
    accentColor: r.accent_color || '#38BDF8',
    headingFont: r.heading_font || 'Inter',
    bodyFont: r.body_font || 'Inter',
    logoUrl: r.logo_url || null,
    guidelinesText: r.guidelines_text || '',
    metadata,
    status: r.status || 'ACTIVE',
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

function formatBrandAssetRow(r) {
  let spec = null;
  try { spec = r.spec_json ? JSON.parse(r.spec_json) : null; } catch {}
  return {
    id: r.id,
    userId: r.user_id,
    brandId: r.brand_id || null,
    title: r.title,
    category: r.category,
    assetUrl: r.asset_url || null,
    mimeType: r.mime_type || null,
    fileSize: Number(r.file_size || 0),
    spec,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

export class BrandController {
  static async listBrands(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const pool = getPool();
      const [rows] = await pool.query(
        'SELECT * FROM brands WHERE user_id = ? ORDER BY updated_at DESC',
        [userId]
      );
      const brands = (rows || []).map(formatBrandRow);
      return res.status(200).json({ success: true, brands, count: brands.length });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load brands.' });
    }
  }

  static async getBrand(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { brandId } = req.params;
      const pool = getPool();
      const [rows] = await pool.query(
        'SELECT * FROM brands WHERE id = ? AND user_id = ? LIMIT 1',
        [brandId, userId]
      );
      if (!rows || rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Brand not found.' });
      }
      const [assetRows] = await pool.query(
        'SELECT * FROM brand_assets WHERE brand_id = ? AND user_id = ? ORDER BY created_at DESC',
        [brandId, userId]
      );
      return res.status(200).json({
        success: true,
        brand: formatBrandRow(rows[0]),
        assets: (assetRows || []).map(formatBrandAssetRow)
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load brand.' });
    }
  }

  static async createBrand(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const body = req.body || {};
      const brandName = typeof body.brandName === 'string' ? body.brandName.trim() : '';
      if (!brandName || brandName.length > 160) {
        return res.status(400).json({ success: false, error: 'brandName is required (max 160 chars).' });
      }

      const id = 'brand_' + crypto.randomBytes(6).toString('hex');
      const pool = getPool();
      await pool.query(
        `INSERT INTO brands
         (id, user_id, brand_name, tagline, industry, target_audience, voice_tone, primary_color, secondary_color, accent_color, heading_font, body_font, logo_url, guidelines_text, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          userId,
          brandName,
          String(body.tagline || '').slice(0, 255),
          String(body.industry || '').slice(0, 120),
          body.targetAudience ? String(body.targetAudience) : null,
          String(body.voiceTone || '').slice(0, 120),
          String(body.primaryColor || '#6E56CF').slice(0, 32),
          String(body.secondaryColor || '#111625').slice(0, 32),
          String(body.accentColor || '#38BDF8').slice(0, 32),
          String(body.headingFont || 'Inter').slice(0, 120),
          String(body.bodyFont || 'Inter').slice(0, 120),
          body.logoUrl ? String(body.logoUrl) : null,
          body.guidelinesText ? String(body.guidelinesText) : null,
          body.metadata ? JSON.stringify(body.metadata) : null
        ]
      );

      const [rows] = await pool.query('SELECT * FROM brands WHERE id = ? LIMIT 1', [id]);
      return res.status(201).json({ success: true, brand: formatBrandRow(rows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to create brand.' });
    }
  }

  static async updateBrand(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { brandId } = req.params;
      const body = req.body || {};
      const pool = getPool();

      const [existingRows] = await pool.query(
        'SELECT * FROM brands WHERE id = ? AND user_id = ? LIMIT 1',
        [brandId, userId]
      );
      if (!existingRows || existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Brand not found.' });
      }
      const ex = existingRows[0];

      const nextName = body.brandName !== undefined ? String(body.brandName).trim() : ex.brand_name;
      if (!nextName || nextName.length > 160) {
        return res.status(400).json({ success: false, error: 'brandName must be a non-empty string (max 160 chars).' });
      }

      await pool.query(
        `UPDATE brands SET
           brand_name = ?,
           tagline = ?,
           industry = ?,
           target_audience = ?,
           voice_tone = ?,
           primary_color = ?,
           secondary_color = ?,
           accent_color = ?,
           heading_font = ?,
           body_font = ?,
           logo_url = ?,
           guidelines_text = ?,
           metadata = ?
         WHERE id = ? AND user_id = ?`,
        [
          nextName,
          body.tagline !== undefined ? String(body.tagline).slice(0, 255) : ex.tagline,
          body.industry !== undefined ? String(body.industry).slice(0, 120) : ex.industry,
          body.targetAudience !== undefined ? (body.targetAudience ? String(body.targetAudience) : null) : ex.target_audience,
          body.voiceTone !== undefined ? String(body.voiceTone).slice(0, 120) : ex.voice_tone,
          body.primaryColor !== undefined ? String(body.primaryColor).slice(0, 32) : ex.primary_color,
          body.secondaryColor !== undefined ? String(body.secondaryColor).slice(0, 32) : ex.secondary_color,
          body.accentColor !== undefined ? String(body.accentColor).slice(0, 32) : ex.accent_color,
          body.headingFont !== undefined ? String(body.headingFont).slice(0, 120) : ex.heading_font,
          body.bodyFont !== undefined ? String(body.bodyFont).slice(0, 120) : ex.body_font,
          body.logoUrl !== undefined ? (body.logoUrl ? String(body.logoUrl) : null) : ex.logo_url,
          body.guidelinesText !== undefined ? (body.guidelinesText ? String(body.guidelinesText) : null) : ex.guidelines_text,
          body.metadata !== undefined ? JSON.stringify(body.metadata) : ex.metadata,
          brandId,
          userId
        ]
      );

      const [updatedRows] = await pool.query('SELECT * FROM brands WHERE id = ? LIMIT 1', [brandId]);
      return res.status(200).json({ success: true, brand: formatBrandRow(updatedRows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update brand.' });
    }
  }

  static async deleteBrand(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { brandId } = req.params;
      const pool = getPool();
      const [result] = await pool.query('DELETE FROM brands WHERE id = ? AND user_id = ?', [brandId, userId]);
      if (!result || result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Brand not found.' });
      }
      return res.status(200).json({ success: true, id: brandId });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to delete brand.' });
    }
  }

  static async listBrandAssets(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { brandId, category } = req.query || {};
      const pool = getPool();
      let sql = 'SELECT * FROM brand_assets WHERE user_id = ?';
      const params = [userId];
      if (brandId) {
        sql += ' AND brand_id = ?';
        params.push(String(brandId));
      }
      if (category && category !== 'all') {
        sql += ' AND category = ?';
        params.push(String(category));
      }
      sql += ' ORDER BY created_at DESC';
      const [rows] = await pool.query(sql, params);
      const assets = (rows || []).map(formatBrandAssetRow);
      return res.status(200).json({ success: true, assets, count: assets.length });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load brand assets.' });
    }
  }

  static async createOrUploadBrandAsset(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const body = req.body || {};
      const category = typeof body.category === 'string' ? body.category.trim() : '';
      if (!category || category.length > 64) {
        return res.status(400).json({ success: false, error: 'category is required (max 64 chars).' });
      }

      const file = req.file;
      const title =
        (typeof body.title === 'string' && body.title.trim()) ||
        (file?.originalname ? String(file.originalname) : '') ||
        'Brand Asset';

      const pool = getPool();
      const brandId = body.brandId ? String(body.brandId).trim() : null;
      if (brandId) {
        const [brandRows] = await pool.query(
          'SELECT id FROM brands WHERE id = ? AND user_id = ? LIMIT 1',
          [brandId, userId]
        );
        if (!brandRows || brandRows.length === 0) {
          return res.status(404).json({ success: false, error: 'Target brand not found.' });
        }
      }

      const id = 'basset_' + crypto.randomBytes(6).toString('hex');
      const assetUrl = file ? `/uploads/${file.filename}` : (body.assetUrl ? String(body.assetUrl) : null);
      const mimeType = file ? file.mimetype : null;
      const fileSize = file ? Number(file.size || 0) : 0;
      const specJson = body.spec ? JSON.stringify(body.spec) : null;

      let quotaReserved = false;
      if (fileSize > 0) {
        try {
          await QuotaService.consumeQuota(userId, 'storage', fileSize, {
            details: { endpoint: 'brands-assets', brandId },
          });
          quotaReserved = true;
        } catch (qErr) {
          if (qErr instanceof QuotaExceededError) {
            return res.status(429).json({ success: false, error: qErr.message, code: 'QUOTA_EXCEEDED' });
          }
          throw qErr;
        }
      }

      try {
        await pool.query(
          `INSERT INTO brand_assets (id, user_id, brand_id, title, category, asset_url, mime_type, file_size, spec_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, userId, brandId, title.slice(0, 255), category, assetUrl, mimeType, fileSize, specJson]
        );
      } catch (dbErr) {
        if (quotaReserved) {
          await QuotaService.releaseQuota(userId, 'storage', fileSize).catch(() => {});
        }
        throw dbErr;
      }

      const [rows] = await pool.query('SELECT * FROM brand_assets WHERE id = ? LIMIT 1', [id]);
      return res.status(201).json({ success: true, asset: formatBrandAssetRow(rows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to create brand asset.' });
    }
  }

  static async deleteBrandAsset(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { assetId } = req.params;
      const pool = getPool();
      const [existingRows] = await pool.query(
        'SELECT file_size FROM brand_assets WHERE id = ? AND user_id = ? LIMIT 1',
        [assetId, userId]
      );
      const [result] = await pool.query('DELETE FROM brand_assets WHERE id = ? AND user_id = ?', [assetId, userId]);
      if (!result || result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Brand asset not found.' });
      }
      const deletedSize = Number(existingRows?.[0]?.file_size || 0);
      if (deletedSize > 0) {
        await QuotaService.releaseQuota(userId, 'storage', deletedSize).catch(() => {});
      }
      return res.status(200).json({ success: true, id: assetId });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to delete brand asset.' });
    }
  }

  static async generateAiSuggestions(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { brandName, industry, targetAudience, archetype, mode } = req.body || {};
      if (!brandName || !String(brandName).trim()) {
        return res.status(400).json({ success: false, error: 'brandName is required.' });
      }
      const cleanName = String(brandName).trim();
      const content =
        mode === 'guidelines'
          ? `Brand Guidelines for ${cleanName}: Maintain consistent primary/accent contrast, clean ${archetype || 'modern'} typography, and clear messaging for ${targetAudience || 'core customers'}.`
          : `Positioning for ${cleanName} (${industry || 'Technology'}): Empower ${targetAudience || 'growth teams'} with a ${archetype || 'confident'} brand voice and memorable visual identity.`;
      return res.status(200).json({ success: true, content, provider: 'zunme-brand-template' });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to generate brand suggestions.' });
    }
  }
}
