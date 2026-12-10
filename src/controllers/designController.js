import crypto from 'crypto';
import { getPool } from '../db/pool.js';
import { QuotaService, QuotaExceededError } from '../services/quotaService.js';

function formatDesignRow(r) {
  let document = {};
  let tags = [];
  try { document = r.document_json ? JSON.parse(r.document_json) : {}; } catch {}
  try { tags = r.tags_json ? JSON.parse(r.tags_json) : []; } catch {}
  return {
    id: r.id,
    userId: r.user_id,
    brandId: r.brand_id || null,
    brandName: r.brand_name || null,
    templateId: r.template_id || null,
    templateName: r.template_name || null,
    title: r.title,
    category: r.category || 'social',
    width: Number(r.width || 1080),
    height: Number(r.height || 1080),
    aspectLabel: r.aspect_label || '1:1',
    thumbnailUrl: r.thumbnail_url || null,
    document,
    tags,
    status: r.status || 'ACTIVE',
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

function formatDesignAssetRow(r) {
  return {
    id: r.id,
    userId: r.user_id,
    designId: r.design_id || null,
    title: r.title,
    assetUrl: r.asset_url,
    mimeType: r.mime_type || null,
    fileSize: Number(r.file_size || 0),
    createdAt: r.created_at
  };
}

export class DesignController {
  static async listDesigns(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { category, search } = req.query || {};
      const pool = getPool();
      let sql = 'SELECT * FROM designs WHERE user_id = ?';
      const params = [userId];
      if (category && category !== 'all') {
        sql += ' AND category = ?';
        params.push(String(category));
      }
      if (search && String(search).trim()) {
        sql += ' AND title LIKE ?';
        params.push(`%${String(search).trim()}%`);
      }
      sql += ' ORDER BY updated_at DESC';
      const [rows] = await pool.query(sql, params);
      const designs = (rows || []).map(formatDesignRow);
      return res.status(200).json({ success: true, designs, count: designs.length });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load designs.' });
    }
  }

  static async getDesign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { designId } = req.params;
      const pool = getPool();
      const [rows] = await pool.query(
        'SELECT * FROM designs WHERE id = ? AND user_id = ? LIMIT 1',
        [designId, userId]
      );
      if (!rows || rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Design not found.' });
      }
      return res.status(200).json({ success: true, design: formatDesignRow(rows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load design.' });
    }
  }

  static async createDesign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const body = req.body || {};
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title || title.length > 255) {
        return res.status(400).json({ success: false, error: 'title is required (max 255 chars).' });
      }
      if (body.document === undefined || typeof body.document !== 'object' || body.document === null) {
        return res.status(400).json({ success: false, error: 'document object is required.' });
      }
      const width = Number(body.width);
      const height = Number(body.height);
      if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
        return res.status(400).json({ success: false, error: 'Valid positive width and height are required.' });
      }

      const pool = getPool();
      const brandId = body.brandId ? String(body.brandId).trim() : null;
      if (brandId) {
        const [bRows] = await pool.query('SELECT id FROM brands WHERE id = ? AND user_id = ? LIMIT 1', [brandId, userId]);
        if (!bRows || bRows.length === 0) {
          return res.status(404).json({ success: false, error: 'Referenced brand not found.' });
        }
      }

      const id = 'des_' + crypto.randomBytes(6).toString('hex');
      await pool.query(
        `INSERT INTO designs
         (id, user_id, brand_id, brand_name, template_id, template_name, title, category, width, height, aspect_label, thumbnail_url, document_json, tags_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          userId,
          brandId,
          body.brandName ? String(body.brandName).slice(0, 160) : null,
          body.templateId ? String(body.templateId).slice(0, 64) : null,
          body.templateName ? String(body.templateName).slice(0, 160) : null,
          title,
          String(body.category || 'social').slice(0, 64),
          Math.round(width),
          Math.round(height),
          String(body.aspectLabel || '1:1').slice(0, 64),
          body.thumbnailUrl ? String(body.thumbnailUrl) : null,
          JSON.stringify(body.document),
          Array.isArray(body.tags) ? JSON.stringify(body.tags) : null
        ]
      );

      const [rows] = await pool.query('SELECT * FROM designs WHERE id = ? LIMIT 1', [id]);
      return res.status(201).json({ success: true, design: formatDesignRow(rows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to create design.' });
    }
  }

  static async updateDesign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { designId } = req.params;
      const body = req.body || {};
      const pool = getPool();

      const [existingRows] = await pool.query(
        'SELECT * FROM designs WHERE id = ? AND user_id = ? LIMIT 1',
        [designId, userId]
      );
      if (!existingRows || existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Design not found.' });
      }
      const ex = existingRows[0];

      if (body.expectedUpdatedAt && !body.forceOverwrite) {
        const currentIso = new Date(ex.updated_at).toISOString();
        const expectedIso = new Date(body.expectedUpdatedAt).toISOString();
        if (currentIso !== expectedIso) {
          return res.status(409).json({
            success: false,
            error: 'Design was modified elsewhere. Reload or force overwrite.'
          });
        }
      }

      const nextTitle = body.title !== undefined ? String(body.title).trim() : ex.title;
      if (!nextTitle || nextTitle.length > 255) {
        return res.status(400).json({ success: false, error: 'title must be non-empty (max 255 chars).' });
      }

      await pool.query(
        `UPDATE designs SET
           title = ?,
           category = ?,
           brand_id = ?,
           width = ?,
           height = ?,
           aspect_label = ?,
           thumbnail_url = ?,
           document_json = ?,
           tags_json = ?
         WHERE id = ? AND user_id = ?`,
        [
          nextTitle,
          body.category !== undefined ? String(body.category).slice(0, 64) : ex.category,
          body.brandId !== undefined ? (body.brandId ? String(body.brandId) : null) : ex.brand_id,
          body.width !== undefined ? Math.round(Number(body.width)) : ex.width,
          body.height !== undefined ? Math.round(Number(body.height)) : ex.height,
          body.aspectLabel !== undefined ? String(body.aspectLabel).slice(0, 64) : ex.aspect_label,
          body.thumbnailUrl !== undefined ? (body.thumbnailUrl ? String(body.thumbnailUrl) : null) : ex.thumbnail_url,
          body.document !== undefined ? JSON.stringify(body.document) : ex.document_json,
          body.tags !== undefined ? JSON.stringify(body.tags) : ex.tags_json,
          designId,
          userId
        ]
      );

      const [updatedRows] = await pool.query('SELECT * FROM designs WHERE id = ? LIMIT 1', [designId]);
      return res.status(200).json({ success: true, design: formatDesignRow(updatedRows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update design.' });
    }
  }

  static async duplicateDesign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { designId } = req.params;
      const pool = getPool();

      const [rows] = await pool.query(
        'SELECT * FROM designs WHERE id = ? AND user_id = ? LIMIT 1',
        [designId, userId]
      );
      if (!rows || rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Design not found.' });
      }
      const src = rows[0];
      const newId = 'des_' + crypto.randomBytes(6).toString('hex');
      const copyTitle = `${src.title} (Copy)`.slice(0, 255);

      await pool.query(
        `INSERT INTO designs
         (id, user_id, brand_id, brand_name, template_id, template_name, title, category, width, height, aspect_label, thumbnail_url, document_json, tags_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId,
          userId,
          src.brand_id,
          src.brand_name,
          src.template_id,
          src.template_name,
          copyTitle,
          src.category,
          src.width,
          src.height,
          src.aspect_label,
          src.thumbnail_url,
          src.document_json,
          src.tags_json
        ]
      );

      const [createdRows] = await pool.query('SELECT * FROM designs WHERE id = ? LIMIT 1', [newId]);
      return res.status(201).json({ success: true, design: formatDesignRow(createdRows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to duplicate design.' });
    }
  }

  static async deleteDesign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { designId } = req.params;
      const pool = getPool();
      const [result] = await pool.query('DELETE FROM designs WHERE id = ? AND user_id = ?', [designId, userId]);
      if (!result || result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Design not found.' });
      }
      return res.status(200).json({ success: true, id: designId });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to delete design.' });
    }
  }

  static async listDesignAssets(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const pool = getPool();
      const [rows] = await pool.query(
        'SELECT * FROM design_assets WHERE user_id = ? ORDER BY created_at DESC',
        [userId]
      );
      const assets = (rows || []).map(formatDesignAssetRow);
      return res.status(200).json({ success: true, assets, count: assets.length });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load design assets.' });
    }
  }

  static async uploadDesignAsset(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const file = req.file;
      if (!file) {
        return res.status(400).json({ success: false, error: 'Asset file is required.' });
      }
      const title = (typeof req.body?.title === 'string' && req.body.title.trim()) || file.originalname || 'Design Asset';
      const id = 'dasset_' + crypto.randomBytes(6).toString('hex');
      const assetUrl = `/uploads/${file.filename}`;
      const fileSize = Number(file.size || 0);
      const pool = getPool();

      let quotaReserved = false;
      if (fileSize > 0) {
        try {
          await QuotaService.consumeQuota(userId, 'storage', fileSize, {
            details: { endpoint: 'designs-assets' },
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
          `INSERT INTO design_assets (id, user_id, design_id, title, asset_url, mime_type, file_size)
           VALUES (?, ?, NULL, ?, ?, ?, ?)`,
          [id, userId, title.slice(0, 255), assetUrl, file.mimetype || null, fileSize]
        );
      } catch (dbErr) {
        if (quotaReserved) {
          await QuotaService.releaseQuota(userId, 'storage', fileSize).catch(() => {});
        }
        throw dbErr;
      }

      const [rows] = await pool.query('SELECT * FROM design_assets WHERE id = ? LIMIT 1', [id]);
      return res.status(201).json({ success: true, asset: formatDesignAssetRow(rows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to upload design asset.' });
    }
  }

  static async deleteDesignAsset(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { assetId } = req.params;
      const pool = getPool();
      const [existingRows] = await pool.query(
        'SELECT file_size FROM design_assets WHERE id = ? AND user_id = ? LIMIT 1',
        [assetId, userId]
      );
      const [result] = await pool.query('DELETE FROM design_assets WHERE id = ? AND user_id = ?', [assetId, userId]);
      if (!result || result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Design asset not found.' });
      }
      const deletedSize = Number(existingRows?.[0]?.file_size || 0);
      if (deletedSize > 0) {
        await QuotaService.releaseQuota(userId, 'storage', deletedSize).catch(() => {});
      }
      return res.status(200).json({ success: true, id: assetId });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to delete design asset.' });
    }
  }

  static async generateAiCopy(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { topic, existingText, mode, brandName } = req.body || {};
      const subject = String(topic || existingText || brandName || 'your product').trim();
      return res.status(200).json({
        success: true,
        provider: 'zunme-design-template',
        suggestions: {
          headlines: [`Elevate ${subject}`, `Built for ${subject} Teams`],
          subheadlines: [`Launch faster with ${brandName || 'Zunme AI'}.`],
          ctas: ['Get Started', 'Learn More'],
          mode: mode || 'campaign_pack'
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to generate design copy.' });
    }
  }
}
