import { getPrismaPool as getPool } from '../db/prisma.js';
import crypto from 'crypto';

export class MerchantController {
  /**
   * GET /api/merchant/profile
   * Returns current user's merchant store profile and sales overview.
   */
  static async getProfile(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      let [rows] = await pool.query('SELECT * FROM merchant_profiles WHERE user_id = ?', [userId]);

      if (rows.length === 0) {
        // Create initial merchant profile
        const id = 'mer_' + crypto.randomBytes(6).toString('hex');
        await pool.query(
          `INSERT INTO merchant_profiles (id, user_id, store_name, payout_account, status)
           VALUES (?, ?, ?, ?, 'ACTIVE')`,
          [id, userId, 'Zunme Merchant Store', 'Direct ACH / Stripe Connect']
        );
        [rows] = await pool.query('SELECT * FROM merchant_profiles WHERE id = ?', [id]);
      }

      const p = rows[0];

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
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { storeName, payoutAccount } = req.body || {};

      await pool.query(
        'UPDATE merchant_profiles SET store_name = COALESCE(?, store_name), payout_account = COALESCE(?, payout_account) WHERE user_id = ?',
        [storeName ?? null, payoutAccount ?? null, userId]
      );

      return res.status(200).json({ success: true, message: 'Merchant profile updated.' });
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
      const pool = getPool();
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
}
