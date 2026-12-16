import { getPrismaPool as getPool } from '../db/prisma.js';
import crypto from 'crypto';

const VALID_PRODUCT_STATUSES = ['ACTIVE_ORGANIC', 'ACTIVE_BOOSTED', 'DRAFT'];
const VALID_PRODUCT_CATEGORIES = [
  'AI Content',
  'Animation',
  'Cartoon',
  'Images / Photos',
  'Videos / AI Videos',
  'AI Builder',
  'General Goods'
];
const DEFAULT_PRODUCT_IMAGE =
  'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?auto=format&fit=crop&w=300&q=80';

function mapProductRow(row) {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    userId: row.user_id,
    sku: row.sku,
    title: row.title,
    category: row.category || 'AI Content',
    price: Number(row.price ?? 0),
    inventory: Number(row.inventory ?? 0),
    status: VALID_PRODUCT_STATUSES.includes(String(row.status || '').toUpperCase())
      ? String(row.status).toUpperCase()
      : 'ACTIVE_ORGANIC',
    views: Number(row.views ?? 0),
    sales: Number(row.sales ?? 0),
    imageUrl: row.image_url || DEFAULT_PRODUCT_IMAGE,
    description: row.description || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at
  };
}

export class MerchantController {
  static _getPool() {
    return getPool();
  }

  static async _ensureMerchantProfile(pool, userId) {
    let [rows] = await pool.query('SELECT * FROM merchant_profiles WHERE user_id = ?', [userId]);
    if (!rows || rows.length === 0) {
      const id = 'mer_' + crypto.randomBytes(6).toString('hex');
      await pool.query(
        `INSERT INTO merchant_profiles (id, user_id, store_name, payout_account, status)
         VALUES (?, ?, ?, ?, 'ACTIVE')`,
        [id, userId, 'Zunme Merchant Store', 'Direct ACH / Stripe Connect']
      );
      [rows] = await pool.query('SELECT * FROM merchant_profiles WHERE id = ?', [id]);
    }
    return rows[0];
  }

  /**
   * GET /api/merchant/profile
   * Returns current user's merchant store profile and sales overview.
   */
  static async getProfile(req, res) {
    try {
      const pool = MerchantController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const p = await MerchantController._ensureMerchantProfile(pool, userId);

      // Aggregate transactions for gross revenue (amount) and net payout balance (net_payout)
      const [txRows] = await pool.query(
        `SELECT
           COALESCE(SUM(amount), 0) AS gross,
           COALESCE(SUM(net_payout), 0) AS bal
         FROM merchant_transactions
         WHERE merchant_id = ?`,
        [p.id]
      );
      const revenue = Number(txRows[0]?.gross ?? 0);
      const balance = Number(txRows[0]?.bal ?? 0);

      return res.status(200).json({
        success: true,
        profile: {
          id: p.id,
          userId: p.user_id,
          storeName: p.store_name,
          payoutAccount: p.payout_account,
          status: p.status,
          grossRevenue: revenue,
          balance: balance,
          createdAt: p.created_at
        }
      });
    } catch (err) {
      console.error('[MerchantController] getProfile error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to retrieve merchant profile and balance.' });
    }
  }

  /**
   * PATCH /api/merchant/profile
   */
  static async updateProfile(req, res) {
    try {
      const pool = MerchantController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { storeName, payoutAccount } = req.body || {};

      const hasStoreName = storeName !== undefined;
      const hasPayoutAccount = payoutAccount !== undefined;

      if (!hasStoreName && !hasPayoutAccount) {
        return res.status(400).json({ success: false, error: 'Provide storeName or payoutAccount to update.' });
      }

      const trimmedStoreName = hasStoreName ? String(storeName).trim() : null;
      const trimmedPayoutAccount = hasPayoutAccount ? String(payoutAccount).trim() : null;

      if (hasStoreName && (!trimmedStoreName || trimmedStoreName.length > 128)) {
        return res.status(400).json({ success: false, error: 'Store name must be between 1 and 128 characters.' });
      }
      if (hasPayoutAccount && (!trimmedPayoutAccount || trimmedPayoutAccount.length > 128)) {
        return res.status(400).json({ success: false, error: 'Payout account must be between 1 and 128 characters.' });
      }

      const existing = await MerchantController._ensureMerchantProfile(pool, userId);

      await pool.query(
        'UPDATE merchant_profiles SET store_name = COALESCE(?, store_name), payout_account = COALESCE(?, payout_account) WHERE user_id = ?',
        [trimmedStoreName, trimmedPayoutAccount, userId]
      );

      const nextStoreName = trimmedStoreName ?? existing.store_name;
      const nextPayoutAccount = trimmedPayoutAccount ?? existing.payout_account;

      return res.status(200).json({
        success: true,
        message: 'Merchant profile updated.',
        profile: {
          id: existing.id,
          userId: existing.user_id,
          storeName: nextStoreName,
          payoutAccount: nextPayoutAccount,
          status: existing.status,
          createdAt: existing.created_at
        }
      });
    } catch (err) {
      console.error('[MerchantController] updateProfile error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to update merchant profile.' });
    }
  }

  /**
   * GET /api/merchant/transactions
   */
  static async listTransactions(req, res) {
    try {
      const pool = MerchantController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      // Find merchant id strictly owned by authenticated user
      const [mRows] = await pool.query('SELECT id FROM merchant_profiles WHERE user_id = ?', [userId]);
      const merchantId = mRows[0]?.id;

      if (!merchantId) {
        return res.status(200).json({ success: true, transactions: [] });
      }

      const [txRows] = await pool.query(
        'SELECT * FROM merchant_transactions WHERE merchant_id = ? ORDER BY created_at DESC',
        [merchantId]
      );

      return res.status(200).json({ success: true, transactions: txRows });
    } catch (err) {
      console.error('[MerchantController] listTransactions error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to retrieve merchant transactions.' });
    }
  }

  /**
   * GET /api/merchant/products
   * Lists products strictly owned by the authenticated merchant user.
   */
  static async listProducts(req, res) {
    try {
      const pool = MerchantController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const search = typeof req.query?.search === 'string' ? req.query.search.trim() : '';
      const category = typeof req.query?.category === 'string' ? req.query.category.trim() : '';
      const status = typeof req.query?.status === 'string' ? req.query.status.trim().toUpperCase() : '';

      const whereClauses = ['user_id = ?'];
      const params = [userId];

      if (category && category !== 'All') {
        whereClauses.push('category = ?');
        params.push(category);
      }

      if (status && status !== 'ALL') {
        if (!VALID_PRODUCT_STATUSES.includes(status)) {
          return res.status(400).json({ success: false, error: 'Invalid product status filter.' });
        }
        whereClauses.push('status = ?');
        params.push(status);
      }

      if (search) {
        whereClauses.push('(title LIKE ? OR sku LIKE ? OR description LIKE ?)');
        params.push(`%${search}%`, `%${search}%`, `%${search}%`);
      }

      const [rows] = await pool.query(
        `SELECT id, merchant_id, user_id, sku, title, category, price, inventory, status, views, sales, image_url, description, created_at, updated_at
         FROM merchant_products
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY created_at DESC`,
        params
      );

      return res.status(200).json({
        success: true,
        products: (rows || []).map(mapProductRow)
      });
    } catch (err) {
      console.error('[MerchantController] listProducts error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to retrieve merchant products.' });
    }
  }

  /**
   * POST /api/merchant/products
   * Creates a new merchant product persisted in MariaDB.
   */
  static async createProduct(req, res) {
    try {
      const pool = MerchantController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { title, sku, category, price, inventory, status, imageUrl, description } = req.body || {};

      const trimmedTitle = typeof title === 'string' ? title.trim() : '';
      if (!trimmedTitle || trimmedTitle.length > 255) {
        return res.status(400).json({ success: false, error: 'Product title is required (max 255 characters).' });
      }

      const numericPrice = price === undefined || price === '' ? 0 : Number(price);
      if (!Number.isFinite(numericPrice) || numericPrice < 0) {
        return res.status(400).json({ success: false, error: 'Price must be a valid non-negative number.' });
      }

      const numericInventory = inventory === undefined || inventory === '' ? 0 : Number(inventory);
      if (!Number.isInteger(numericInventory) || numericInventory < 0) {
        return res.status(400).json({ success: false, error: 'Inventory must be a non-negative integer.' });
      }

      const normalizedStatus = status ? String(status).trim().toUpperCase() : 'ACTIVE_ORGANIC';
      if (!VALID_PRODUCT_STATUSES.includes(normalizedStatus)) {
        return res.status(400).json({
          success: false,
          error: `Status must be one of: ${VALID_PRODUCT_STATUSES.join(', ')}.`
        });
      }

      const normalizedCategory =
        typeof category === 'string' && VALID_PRODUCT_CATEGORIES.includes(category.trim())
          ? category.trim()
          : 'AI Content';

      const normalizedSku =
        typeof sku === 'string' && sku.trim()
          ? sku.trim().slice(0, 64)
          : `ZUN-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${Date.now().toString().slice(-3)}`;

      const normalizedImageUrl =
        typeof imageUrl === 'string' && imageUrl.trim() ? imageUrl.trim() : DEFAULT_PRODUCT_IMAGE;
      const normalizedDescription = typeof description === 'string' ? description.trim() : '';

      const profile = await MerchantController._ensureMerchantProfile(pool, userId);
      const id = 'mprod_' + crypto.randomBytes(6).toString('hex');

      await pool.query(
        `INSERT INTO merchant_products
         (id, merchant_id, user_id, sku, title, category, price, inventory, status, views, sales, image_url, description)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
        [
          id,
          profile.id,
          userId,
          normalizedSku,
          trimmedTitle,
          normalizedCategory,
          Number(numericPrice.toFixed(2)),
          numericInventory,
          normalizedStatus,
          normalizedImageUrl,
          normalizedDescription
        ]
      );

      const [rows] = await pool.query(
        'SELECT id, merchant_id, user_id, sku, title, category, price, inventory, status, views, sales, image_url, description, created_at, updated_at FROM merchant_products WHERE id = ?',
        [id]
      );

      const created = rows?.[0]
        ? mapProductRow(rows[0])
        : {
            id,
            merchantId: profile.id,
            userId,
            sku: normalizedSku,
            title: trimmedTitle,
            category: normalizedCategory,
            price: Number(numericPrice.toFixed(2)),
            inventory: numericInventory,
            status: normalizedStatus,
            views: 0,
            sales: 0,
            imageUrl: normalizedImageUrl,
            description: normalizedDescription,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };

      return res.status(201).json({ success: true, product: created });
    } catch (err) {
      console.error('[MerchantController] createProduct error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to create merchant product.' });
    }
  }

  /**
   * PATCH /api/merchant/products/:id
   * Updates a product owned strictly by the authenticated merchant user.
   */
  static async updateProduct(req, res) {
    try {
      const pool = MerchantController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id } = req.params;
      const [existingRows] = await pool.query(
        'SELECT id, merchant_id, user_id, sku, title, category, price, inventory, status, views, sales, image_url, description, created_at, updated_at FROM merchant_products WHERE id = ? AND user_id = ?',
        [id, userId]
      );

      if (!existingRows || existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Merchant product not found.' });
      }

      const existing = existingRows[0];
      const { title, sku, category, price, inventory, status, imageUrl, description } = req.body || {};

      let nextTitle = existing.title;
      if (title !== undefined) {
        const trimmed = String(title).trim();
        if (!trimmed || trimmed.length > 255) {
          return res.status(400).json({ success: false, error: 'Product title must be between 1 and 255 characters.' });
        }
        nextTitle = trimmed;
      }

      let nextSku = existing.sku;
      if (sku !== undefined) {
        const trimmed = String(sku).trim();
        if (!trimmed || trimmed.length > 64) {
          return res.status(400).json({ success: false, error: 'SKU must be between 1 and 64 characters.' });
        }
        nextSku = trimmed;
      }

      let nextCategory = existing.category;
      if (category !== undefined) {
        const trimmed = String(category).trim();
        if (!VALID_PRODUCT_CATEGORIES.includes(trimmed)) {
          return res.status(400).json({ success: false, error: 'Invalid product category.' });
        }
        nextCategory = trimmed;
      }

      let nextPrice = Number(existing.price ?? 0);
      if (price !== undefined) {
        const num = Number(price);
        if (!Number.isFinite(num) || num < 0) {
          return res.status(400).json({ success: false, error: 'Price must be a valid non-negative number.' });
        }
        nextPrice = Number(num.toFixed(2));
      }

      let nextInventory = Number(existing.inventory ?? 0);
      if (inventory !== undefined) {
        const num = Number(inventory);
        if (!Number.isInteger(num) || num < 0) {
          return res.status(400).json({ success: false, error: 'Inventory must be a non-negative integer.' });
        }
        nextInventory = num;
      }

      let nextStatus = existing.status;
      if (status !== undefined) {
        const normalized = String(status).trim().toUpperCase();
        if (!VALID_PRODUCT_STATUSES.includes(normalized)) {
          return res.status(400).json({
            success: false,
            error: `Status must be one of: ${VALID_PRODUCT_STATUSES.join(', ')}.`
          });
        }
        nextStatus = normalized;
      }

      const nextImageUrl =
        imageUrl !== undefined
          ? (String(imageUrl).trim() || DEFAULT_PRODUCT_IMAGE)
          : existing.image_url;

      const nextDescription =
        description !== undefined ? String(description).trim() : existing.description;

      await pool.query(
        `UPDATE merchant_products
         SET sku = ?, title = ?, category = ?, price = ?, inventory = ?, status = ?, image_url = ?, description = ?
         WHERE id = ? AND user_id = ?`,
        [
          nextSku,
          nextTitle,
          nextCategory,
          nextPrice,
          nextInventory,
          nextStatus,
          nextImageUrl,
          nextDescription,
          id,
          userId
        ]
      );

      const [updatedRows] = await pool.query(
        'SELECT id, merchant_id, user_id, sku, title, category, price, inventory, status, views, sales, image_url, description, created_at, updated_at FROM merchant_products WHERE id = ? AND user_id = ?',
        [id, userId]
      );

      const updated = updatedRows?.[0]
        ? mapProductRow(updatedRows[0])
        : mapProductRow({
            ...existing,
            sku: nextSku,
            title: nextTitle,
            category: nextCategory,
            price: nextPrice,
            inventory: nextInventory,
            status: nextStatus,
            image_url: nextImageUrl,
            description: nextDescription,
            updated_at: new Date().toISOString()
          });

      return res.status(200).json({ success: true, product: updated });
    } catch (err) {
      console.error('[MerchantController] updateProduct error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to update merchant product.' });
    }
  }

  /**
   * DELETE /api/merchant/products/:id
   * Deletes a product owned strictly by the authenticated merchant user.
   */
  static async deleteProduct(req, res) {
    try {
      const pool = MerchantController._getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id } = req.params;
      const [result] = await pool.query(
        'DELETE FROM merchant_products WHERE id = ? AND user_id = ?',
        [id, userId]
      );

      if (!result || Number(result.affectedRows || 0) === 0) {
        return res.status(404).json({ success: false, error: 'Merchant product not found.' });
      }

      return res.status(200).json({ success: true, id, message: 'Product listing deleted.' });
    } catch (err) {
      console.error('[MerchantController] deleteProduct error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to delete merchant product.' });
    }
  }
}
