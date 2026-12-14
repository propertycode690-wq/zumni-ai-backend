import { getPrismaPool as getPool } from '../db/prisma.js';
import crypto from 'crypto';

function requireAuthenticatedUserId(req, res) {
  const rawId = req.user?.id;
  const userId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!req.user || req.user.isGuest === true || !userId) {
    res.status(401).json({ success: false, error: 'Authentication required.' });
    return null;
  }
  return userId;
}

export class AdsController {
  /**
   * GET /api/ads/campaigns
   */
  static async listCampaigns(req, res) {
    try {
      const userId = requireAuthenticatedUserId(req, res);
      if (!userId) return;
      const pool = getPool();
      const [rows] = await pool.query(
        'SELECT * FROM ad_campaigns WHERE user_id = ? ORDER BY created_at DESC',
        [userId]
      );
      return res.status(200).json({ success: true, campaigns: rows });
    } catch (err) {
      console.error('[AdsController] listCampaigns error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/ads/campaigns
   */
  static async createCampaign(req, res) {
    try {
      const userId = requireAuthenticatedUserId(req, res);
      if (!userId) return;
      const pool = getPool();
      const { name, objective, budgetAmount, budgetType, startDate } = req.body;

      if (!name) {
        return res.status(400).json({ success: false, error: 'Campaign name is required.' });
      }

      const id = 'adcamp_' + crypto.randomBytes(4).toString('hex');
      await pool.query(
        `INSERT INTO ad_campaigns (id, user_id, name, objective, status, budget_amount, budget_type, start_date)
         VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?)`,
        [id, userId, name, objective || 'Lead Generation', Number(budgetAmount || 500), budgetType || 'DAILY', startDate || '2026-11-01']
      );

      return res.status(201).json({
        success: true,
        campaign: { id, name, objective: objective || 'Lead Generation', status: 'ACTIVE', budgetAmount }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/ads/campaigns/:id
   */
  static async getCampaign(req, res) {
    try {
      const userId = requireAuthenticatedUserId(req, res);
      if (!userId) return;
      const pool = getPool();
      const { id } = req.params;
      const [rows] = await pool.query('SELECT * FROM ad_campaigns WHERE id = ? AND user_id = ?', [id, userId]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found.' });
      }
      const [creatives] = await pool.query('SELECT * FROM ad_creatives WHERE campaign_id = ?', [id]);
      return res.status(200).json({ success: true, campaign: rows[0], creatives });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/ads/campaigns/:id
   */
  static async updateCampaign(req, res) {
    try {
      const userId = requireAuthenticatedUserId(req, res);
      if (!userId) return;
      const pool = getPool();
      const { id } = req.params;
      const { name, status, budgetAmount } = req.body;

      const [result] = await pool.query(
        `UPDATE ad_campaigns
         SET name = COALESCE(?, name),
             status = COALESCE(?, status),
             budget_amount = COALESCE(?, budget_amount)
         WHERE id = ? AND user_id = ?`,
        [name || null, status || null, budgetAmount !== undefined ? Number(budgetAmount) : null, id, userId]
      );

      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found or unauthorized.' });
      }

      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/ads/campaigns/:id
   */
  static async deleteCampaign(req, res) {
    try {
      const userId = requireAuthenticatedUserId(req, res);
      if (!userId) return;
      const pool = getPool();
      const { id } = req.params;
      const [result] = await pool.query('DELETE FROM ad_campaigns WHERE id = ? AND user_id = ?', [id, userId]);
      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found or unauthorized.' });
      }
      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/ads/overview
   * Returns DB-backed wallet balance (from merchant_profiles) and keyword auctions (from seo_keywords).
   */
  static async getOverview(req, res) {
    try {
      const userId = requireAuthenticatedUserId(req, res);
      if (!userId) return;
      const pool = getPool();

      const [merchantRows] = await pool.query(
        'SELECT available_balance FROM merchant_profiles WHERE user_id = ? LIMIT 1',
        [userId]
      );
      const walletBalance = Number(merchantRows?.[0]?.available_balance || 0);

      const [kwRows] = await pool.query(
        `SELECT k.keyword, k.search_volume, k.cpc, k.difficulty_score
         FROM seo_keywords k
         JOIN seo_projects p ON k.project_id = p.id
         WHERE p.user_id = ?
         ORDER BY k.created_at DESC
         LIMIT 10`,
        [userId]
      );

      const auctions = (kwRows || []).map((k) => {
        const avgCpc = Number(k.cpc || 0.5);
        const qs = Number((10 - Math.min(9, Number(k.difficulty_score || 30) / 15)).toFixed(1));
        return {
          keyword: k.keyword,
          monthlyVolume: String(k.search_volume || '0'),
          avgCpc,
          competition: Number(k.difficulty_score || 0) >= 60 ? 'HIGH' : Number(k.difficulty_score || 0) >= 35 ? 'MEDIUM' : 'LOW',
          myBid: avgCpc,
          qualityScore: qs,
          adRank: Number((avgCpc * qs).toFixed(2)),
          status: 'WINNING'
        };
      });

      const [payoutRows] = await pool.query(
        `SELECT cp.id, COALESCE(u.name, 'Creator') AS creator_name, cp.amount, cp.status
         FROM creator_payouts cp
         LEFT JOIN users u ON cp.creator_id = u.id
         WHERE cp.creator_id = ?
         ORDER BY cp.created_at DESC
         LIMIT 20`,
        [userId]
      );

      const payouts = (payoutRows || []).map((p) => {
        const share = Number(p.amount || 0);
        return {
          id: String(p.id),
          creatorName: String(p.creator_name || 'Creator'),
          assetTitle: 'Creator Payout',
          impressions: 0,
          clicks: 0,
          grossRevenue: Number((share / 0.7).toFixed(2)),
          creatorShare: share,
          status: String(p.status || 'PENDING').toUpperCase() === 'PAID' ? 'PAID' : 'PENDING'
        };
      });

      const [txRows] = await pool.query(
        `SELECT id, amount, status, created_at
         FROM merchant_transactions
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT 10`,
        [userId]
      );

      const invoices = (txRows || []).map((t) => ({
        id: String(t.id),
        date: t.created_at ? new Date(t.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '',
        amount: `$${Number(t.amount || 0).toFixed(2)}`,
        status: String(t.status || 'PAID')
      }));

      return res.status(200).json({
        success: true,
        walletBalance,
        auctions,
        payouts,
        invoices
      });
    } catch (err) {
      console.error('[AdsController] getOverview error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

