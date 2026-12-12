import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';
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
      const prisma = getPrisma();
      const where = { user_id: userId };
      if (category && category !== 'all') where.category = String(category);
      if (search && String(search).trim()) where.title = { contains: String(search).trim() };
      const rows = await prisma.designs.findMany({
        where,
        orderBy: { updated_at: 'desc' }
      });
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
      const prisma = getPrisma();
      const row = await prisma.designs.findFirst({
        where: { id: designId, user_id: userId }
      });
      if (!row) {
        return res.status(404).json({ success: false, error: 'Design not found.' });
      }
      return res.status(200).json({ success: true, design: formatDesignRow(row) });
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

      const prisma = getPrisma();
      const brandId = body.brandId ? String(body.brandId).trim() : null;
      if (brandId) {
        const bRow = await prisma.brands.findFirst({
          where: { id: brandId, user_id: userId },
          select: { id: true }
        });
        if (!bRow) {
          return res.status(404).json({ success: false, error: 'Referenced brand not found.' });
        }
      }

      const id = 'des_' + crypto.randomBytes(6).toString('hex');
      const created = await prisma.designs.create({
        data: {
          id,
          user_id: userId,
          brand_id: brandId,
          brand_name: body.brandName ? String(body.brandName).slice(0, 160) : null,
          template_id: body.templateId ? String(body.templateId).slice(0, 64) : null,
          template_name: body.templateName ? String(body.templateName).slice(0, 160) : null,
          title,
          category: String(body.category || 'social').slice(0, 64),
          width: Math.round(width),
          height: Math.round(height),
          aspect_label: String(body.aspectLabel || '1:1').slice(0, 64),
          thumbnail_url: body.thumbnailUrl ? String(body.thumbnailUrl) : null,
          document_json: JSON.stringify(body.document),
          tags_json: Array.isArray(body.tags) ? JSON.stringify(body.tags) : null
        }
      });

      return res.status(201).json({ success: true, design: formatDesignRow(created) });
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
      const prisma = getPrisma();

      const ex = await prisma.designs.findFirst({
        where: { id: designId, user_id: userId }
      });
      if (!ex) {
        return res.status(404).json({ success: false, error: 'Design not found.' });
      }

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

      const updated = await prisma.designs.update({
        where: { id: designId },
        data: {
          title: nextTitle,
          category: body.category !== undefined ? String(body.category).slice(0, 64) : ex.category,
          brand_id: body.brandId !== undefined ? (body.brandId ? String(body.brandId) : null) : ex.brand_id,
          width: body.width !== undefined ? Math.round(Number(body.width)) : ex.width,
          height: body.height !== undefined ? Math.round(Number(body.height)) : ex.height,
          aspect_label: body.aspectLabel !== undefined ? String(body.aspectLabel).slice(0, 64) : ex.aspect_label,
          thumbnail_url: body.thumbnailUrl !== undefined ? (body.thumbnailUrl ? String(body.thumbnailUrl) : null) : ex.thumbnail_url,
          document_json: body.document !== undefined ? JSON.stringify(body.document) : ex.document_json,
          tags_json: body.tags !== undefined ? JSON.stringify(body.tags) : ex.tags_json
        }
      });

      return res.status(200).json({ success: true, design: formatDesignRow(updated) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update design.' });
    }
  }

  static async duplicateDesign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { designId } = req.params;
      const prisma = getPrisma();

      const src = await prisma.designs.findFirst({
        where: { id: designId, user_id: userId }
      });
      if (!src) {
        return res.status(404).json({ success: false, error: 'Design not found.' });
      }
      const newId = 'des_' + crypto.randomBytes(6).toString('hex');
      const copyTitle = `${src.title} (Copy)`.slice(0, 255);

      const created = await prisma.designs.create({
        data: {
          id: newId,
          user_id: userId,
          brand_id: src.brand_id,
          brand_name: src.brand_name,
          template_id: src.template_id,
          template_name: src.template_name,
          title: copyTitle,
          category: src.category,
          width: src.width,
          height: src.height,
          aspect_label: src.aspect_label,
          thumbnail_url: src.thumbnail_url,
          document_json: src.document_json,
          tags_json: src.tags_json
        }
      });

      return res.status(201).json({ success: true, design: formatDesignRow(created) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to duplicate design.' });
    }
  }

  static async deleteDesign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { designId } = req.params;
      const prisma = getPrisma();
      const result = await prisma.designs.deleteMany({ where: { id: designId, user_id: userId } });
      if (!result || result.count === 0) {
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
      const prisma = getPrisma();
      const rows = await prisma.design_assets.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' }
      });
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
      const prisma = getPrisma();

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

      let createdAsset;
      try {
        createdAsset = await prisma.design_assets.create({
          data: {
            id,
            user_id: userId,
            design_id: null,
            title: title.slice(0, 255),
            asset_url: assetUrl,
            mime_type: file.mimetype || null,
            file_size: fileSize
          }
        });
      } catch (dbErr) {
        if (quotaReserved) {
          await QuotaService.releaseQuota(userId, 'storage', fileSize).catch(() => {});
        }
        throw dbErr;
      }

      return res.status(201).json({ success: true, asset: formatDesignAssetRow(createdAsset) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to upload design asset.' });
    }
  }

  static async deleteDesignAsset(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, error: 'Authentication required.' });
      const { assetId } = req.params;
      const prisma = getPrisma();
      const existing = await prisma.design_assets.findFirst({
        where: { id: assetId, user_id: userId },
        select: { file_size: true }
      });
      const result = await prisma.design_assets.deleteMany({ where: { id: assetId, user_id: userId } });
      if (!result || result.count === 0) {
        return res.status(404).json({ success: false, error: 'Design asset not found.' });
      }
      const deletedSize = Number(existing?.file_size || 0);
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
