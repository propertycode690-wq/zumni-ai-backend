import { getPrismaPool as getPool } from '../db/prisma.js';
import crypto from 'crypto';

export class CreatorController {
  /**
   * GET /api/creator/profile
   */
  static async getProfile(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      let [rows] = await pool.query('SELECT * FROM creator_profiles WHERE user_id = ?', [userId]);

      if (rows.length === 0) {
        // Auto-provision new creator profile with zero earnings and zero pending balance
        const id = 'cp_' + crypto.randomBytes(6).toString('hex');
        const name = req.user?.name || 'Creator Member';
        await pool.query(
          `INSERT INTO creator_profiles (id, user_id, display_name, bio, tier_level, is_verified, total_earnings, pending_balance, followers_count)
           VALUES (?, ?, ?, '', 'Tier 1', 0, 0.00, 0.00, 0)`,
          [id, userId, name]
        );
        [rows] = await pool.query('SELECT * FROM creator_profiles WHERE user_id = ?', [userId]);
      }

      return res.status(200).json({ success: true, profile: rows[0] });
    } catch (err) {
      console.error('[CreatorController] getProfile error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to retrieve creator profile.' });
    }
  }

  /**
   * PATCH /api/creator/profile
   */
  static async updateProfile(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { displayName, bio, tierLevel } = req.body || {};

      await pool.query(
        `UPDATE creator_profiles
         SET display_name = COALESCE(?, display_name),
             bio = COALESCE(?, bio),
             tier_level = COALESCE(?, tier_level)
         WHERE user_id = ?`,
        [displayName ?? null, bio ?? null, tierLevel ?? null, userId]
      );

      return res.status(200).json({ success: true, message: 'Profile updated.' });
    } catch (err) {
      console.error('[CreatorController] updateProfile error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to update creator profile.' });
    }
  }

  /**
   * GET /api/creator/submissions
   */
  static async listSubmissions(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const [rows] = await pool.query(
        'SELECT * FROM creator_submissions WHERE creator_id = ? ORDER BY submitted_at DESC',
        [userId]
      );
      return res.status(200).json({ success: true, submissions: rows });
    } catch (err) {
      console.error('[CreatorController] listSubmissions error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to retrieve creator submissions.' });
    }
  }

  /**
   * POST /api/creator/submissions
   */
  static async createSubmission(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { title, type, category } = req.body || {};

      if (!title || !category) {
        return res.status(400).json({ success: false, error: 'Title and category are required.' });
      }

      const id = 'sub_' + crypto.randomBytes(4).toString('hex');
      await pool.query(
        `INSERT INTO creator_submissions (id, creator_id, title, type, category, status, downloads, feedback)
         VALUES (?, ?, ?, ?, ?, 'IN_REVIEW', 0, 'Under routine moderation review by Operations.')`,
        [id, userId, title, type || 'Template', category]
      );

      return res.status(201).json({
        success: true,
        submission: {
          id,
          title,
          type: type || 'Template',
          category,
          status: 'IN_REVIEW',
          submittedAt: new Date().toISOString()
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/creator/earnings
   */
  static async getEarnings(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const [profRows] = await pool.query(
        'SELECT total_earnings, pending_balance FROM creator_profiles WHERE user_id = ?',
        [userId]
      );

      const [payoutRows] = await pool.query(
        `SELECT
           COUNT(*) AS totalTransactions,
           COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) = 'PAID' THEN amount ELSE 0 END), 0) AS paidEarnings,
           COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('PENDING', 'APPROVED') THEN amount ELSE 0 END), 0) AS pendingPayouts
         FROM creator_payouts
         WHERE creator_id = ?`,
        [userId]
      );

      const totalEarnings = Number(profRows[0]?.total_earnings ?? 0);
      const pendingBalance = Number(profRows[0]?.pending_balance ?? 0);
      const paidEarnings = Number(payoutRows[0]?.paidEarnings ?? 0);
      const pendingPayouts = Number(payoutRows[0]?.pendingPayouts ?? 0);
      const totalTransactions = Number(payoutRows[0]?.totalTransactions ?? 0);
      const availableBalance = Math.max(
        0,
        Number((pendingBalance - pendingPayouts - paidEarnings).toFixed(2))
      );

      return res.status(200).json({
        success: true,
        earnings: {
          totalEarnings,
          pendingBalance,
          availableBalance,
          paidEarnings,
          pendingPayouts,
          totalTransactions,
          currency: 'USD',
          creatorSplitPercentage: 60,
          payoutSchedule: 'Monthly on 1st'
        }
      });
    } catch (err) {
      console.error('[CreatorController] getEarnings error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to retrieve creator earnings.' });
    }
  }

  /**
   * GET /api/creator/payouts & POST /api/creator/payouts
   */
  static async listPayouts(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const [rows] = await pool.query(
        'SELECT * FROM creator_payouts WHERE creator_id = ? ORDER BY requested_at DESC',
        [userId]
      );
      return res.status(200).json({ success: true, payouts: rows });
    } catch (err) {
      console.error('[CreatorController] listPayouts error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to retrieve creator payouts.' });
    }
  }

  static async requestPayout(req, res) {
    let conn;
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { amount, payoutMethod } = req.body || {};
      const numericAmount = Number(amount);

      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        return res.status(400).json({ success: false, error: 'Valid payout amount required.' });
      }

      conn = await pool.getConnection();
      await conn.beginTransaction();

      // Lock creator profile row so concurrent payout requests serialize cleanly
      const [profRows] = await conn.query(
        'SELECT pending_balance FROM creator_profiles WHERE user_id = ? FOR UPDATE',
        [userId]
      );
      const [poRows] = await conn.query(
        "SELECT COALESCE(SUM(amount), 0) AS totalCommitted FROM creator_payouts WHERE creator_id = ? AND UPPER(COALESCE(status, '')) IN ('PENDING', 'APPROVED', 'PAID') FOR UPDATE",
        [userId]
      );
      const profileBalance = Number(profRows[0]?.pending_balance ?? 0);
      const alreadyCommitted = Number(poRows[0]?.totalCommitted || 0);
      const availableBalance = Math.max(0, Number((profileBalance - alreadyCommitted).toFixed(2)));

      if (numericAmount > availableBalance) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({
          success: false,
          error: `Requested payout ($${numericAmount.toFixed(2)}) exceeds available verified balance ($${availableBalance.toFixed(2)}).`
        });
      }

      const id = 'po_' + crypto.randomBytes(6).toString('hex');
      const method = payoutMethod || 'Direct Bank / ACH';
      await conn.query(
        `INSERT INTO creator_payouts (id, creator_id, amount, status, payout_method)
         VALUES (?, ?, ?, 'PENDING', ?)`,
        [id, userId, numericAmount, method]
      );

      await conn.commit();
      conn.release();

      return res.status(201).json({
        success: true,
        payoutId: id,
        payout: {
          id,
          creator_id: userId,
          amount: numericAmount,
          status: 'PENDING',
          payout_method: method,
          requested_at: new Date().toISOString()
        },
        message: 'Payout request dispatched. Status: PENDING review by operations.'
      });
    } catch (err) {
      if (conn) {
        try { await conn.rollback(); conn.release(); } catch {}
      }
      console.error('[CreatorController] requestPayout error:', err.code || 'DB_ERROR', err.message);
      return res.status(500).json({ success: false, error: 'Failed to submit payout request.' });
    }
  }

  /**
   * Admin Endpoints: /api/admin/creator/submissions
   */
  static async adminListSubmissions(req, res) {
    try {
      const pool = getPool();
      const [rows] = await pool.query('SELECT * FROM creator_submissions ORDER BY submitted_at DESC');

      const creatorMap = new Map();
      const creatorIds = [...new Set((rows || []).map((r) => r.creator_id).filter(Boolean))];
      if (creatorIds.length > 0) {
        try {
          const placeholders = creatorIds.map(() => '?').join(',');
          const [userRows] = await pool.query(
            `SELECT id, name, email FROM users WHERE id IN (${placeholders})`,
            creatorIds
          );
          for (const u of userRows || []) {
            creatorMap.set(String(u.id), { name: u.name, email: u.email });
          }
        } catch {}
      }

      const submissions = (rows || []).map((r) => {
        const creator = creatorMap.get(String(r.creator_id));
        return {
          ...r,
          creator_name: creator?.name || null,
          creator_email: creator?.email || null
        };
      });

      return res.status(200).json({ success: true, submissions });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async adminReviewSubmission(req, res) {
    try {
      const pool = getPool();
      const { id } = req.params;
      const { status, feedback } = req.body || {};

      const [existing] = await pool.query('SELECT id, status, feedback FROM creator_submissions WHERE id = ?', [id]);
      if (existing.length === 0) {
        return res.status(404).json({ success: false, error: 'Submission not found.' });
      }

      const rawStatus = status !== undefined ? String(status).trim().toUpperCase() : undefined;
      const normalizedStatus = rawStatus === 'REJECTED' ? 'CHANGES_REQUESTED' : rawStatus;
      const validStatuses = ['APPROVED', 'CHANGES_REQUESTED', 'IN_REVIEW'];
      if (normalizedStatus !== undefined && !validStatuses.includes(normalizedStatus)) {
        return res.status(400).json({ success: false, error: 'Invalid submission status.' });
      }

      const nextStatus = normalizedStatus || existing[0].status;
      const nextFeedback = feedback !== undefined ? String(feedback).trim() : null;

      await pool.query(
        `UPDATE creator_submissions
         SET status = COALESCE(?, status),
             feedback = COALESCE(?, feedback)
         WHERE id = ?`,
        [nextStatus, nextFeedback, id]
      );

      try {
        const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        await pool.query(
          `INSERT INTO software_integration_audit_logs
           (id, software_id, tenant_id, user_id, event_type, details, ip_address)
           VALUES (?, 'creator-management', 'default', ?, 'CREATOR_SUBMISSION_REVIEWED', ?, ?)`,
          [
            logId,
            req.user?.email || 'admin@zunme.ai',
            JSON.stringify({ submissionId: id, status: nextStatus, feedback: nextFeedback }),
            req.ip || '127.0.0.1'
          ]
        );
      } catch {}

      return res.status(200).json({
        success: true,
        id,
        status: nextStatus,
        feedback: nextFeedback !== null ? nextFeedback : existing[0].feedback
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/creators/public
   * Public marketplace listing of approved creators & their approved submissions.
   */
  static async listPublicCreators(req, res) {
    try {
      const pool = getPool();
      const page = Math.max(1, parseInt(String(req.query?.page || '1'), 10) || 1);
      const limit = Math.min(50, Math.max(1, parseInt(String(req.query?.limit || '12'), 10) || 12));
      const offset = (page - 1) * limit;
      const search = typeof req.query?.search === 'string' ? req.query.search.trim() : '';

      let whereSql = `EXISTS (
        SELECT 1 FROM creator_submissions s
        WHERE s.creator_id = cp.user_id AND s.status = 'APPROVED'
      )`;
      const params = [];
      if (search) {
        whereSql += ` AND (cp.display_name LIKE ? OR cp.bio LIKE ?)`;
        params.push(`%${search}%`, `%${search}%`);
      }

      const [countRows] = await pool.query(
        `SELECT COUNT(*) AS total FROM creator_profiles cp WHERE ${whereSql}`,
        params
      );
      const total = Number(countRows?.[0]?.total || 0);

      const [profileRows] = await pool.query(
        `SELECT cp.id, cp.user_id, cp.display_name, cp.bio, cp.tier_level, cp.is_verified, cp.followers_count, cp.created_at
         FROM creator_profiles cp
         WHERE ${whereSql}
         ORDER BY cp.followers_count DESC, cp.created_at DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );

      const creatorUserIds = (profileRows || []).map((p) => p.user_id).filter(Boolean);
      const submissionsByCreator = new Map();
      if (creatorUserIds.length > 0) {
        const placeholders = creatorUserIds.map(() => '?').join(',');
        const [subRows] = await pool.query(
          `SELECT id, creator_id, title, type, category, downloads, submitted_at
           FROM creator_submissions
           WHERE creator_id IN (${placeholders}) AND status = 'APPROVED'
           ORDER BY downloads DESC, submitted_at DESC`,
          creatorUserIds
        );
        for (const s of subRows || []) {
          if (!submissionsByCreator.has(s.creator_id)) submissionsByCreator.set(s.creator_id, []);
          submissionsByCreator.get(s.creator_id).push({
            id: s.id,
            title: s.title,
            type: s.type,
            category: s.category,
            downloads: Number(s.downloads || 0),
            submittedAt: s.submitted_at,
          });
        }
      }

      const creators = (profileRows || []).map((cp) => ({
        id: cp.id,
        userId: cp.user_id,
        displayName: cp.display_name,
        bio: cp.bio,
        tierLevel: cp.tier_level,
        isVerified: Boolean(cp.is_verified),
        followersCount: Number(cp.followers_count || 0),
        createdAt: cp.created_at,
        submissions: submissionsByCreator.get(cp.user_id) || [],
      }));

      return res.status(200).json({
        success: true,
        creators,
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load public creators.' });
    }
  }

  /**
   * GET /api/creators/public/:creatorId
   * Public detail for a single approved creator profile and their approved submissions.
   */
  static async getPublicCreatorProfile(req, res) {
    try {
      const { creatorId } = req.params;
      if (!creatorId || typeof creatorId !== 'string') {
        return res.status(400).json({ success: false, error: 'Invalid creatorId.' });
      }
      const pool = getPool();
      const [rows] = await pool.query(
        `SELECT cp.id, cp.user_id, cp.display_name, cp.bio, cp.tier_level, cp.is_verified, cp.followers_count, cp.created_at
         FROM creator_profiles cp
         WHERE (cp.id = ? OR cp.user_id = ?)
           AND EXISTS (
             SELECT 1 FROM creator_submissions s
             WHERE s.creator_id = cp.user_id AND s.status = 'APPROVED'
           )
         LIMIT 1`,
        [creatorId, creatorId]
      );

      if (!rows || rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Creator profile not found.' });
      }

      const cp = rows[0];
      const [subRows] = await pool.query(
        `SELECT id, creator_id, title, type, category, downloads, submitted_at
         FROM creator_submissions
         WHERE creator_id = ? AND status = 'APPROVED'
         ORDER BY downloads DESC, submitted_at DESC`,
        [cp.user_id]
      );

      return res.status(200).json({
        success: true,
        creator: {
          id: cp.id,
          userId: cp.user_id,
          displayName: cp.display_name,
          bio: cp.bio,
          tierLevel: cp.tier_level,
          isVerified: Boolean(cp.is_verified),
          followersCount: Number(cp.followers_count || 0),
          createdAt: cp.created_at,
          submissions: (subRows || []).map((s) => ({
            id: s.id,
            title: s.title,
            type: s.type,
            category: s.category,
            downloads: Number(s.downloads || 0),
            submittedAt: s.submitted_at,
          })),
        },
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load creator profile.' });
    }
  }
}

