import { getPool } from '../db/pool.js';
import crypto from 'crypto';
import { AuthService } from '../services/authService.js';

function normalizeUsdPrice(rawPrice) {
  if (rawPrice === null || rawPrice === undefined || typeof rawPrice === 'boolean' || typeof rawPrice === 'object') {
    return { valid: false, error: 'Price must be a valid non-negative USD amount.' };
  }
  const str = String(rawPrice).trim();
  if (!str) {
    return { valid: false, error: 'Price is required.' };
  }
  if (str.startsWith('-')) {
    return { valid: false, error: 'Price cannot be negative.' };
  }
  const cleaned = str.replace(/^\$\s*/, '').replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) {
    return { valid: false, error: 'Price must be a valid non-negative USD amount (e.g. 29, $29, $29.99).' };
  }
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0) {
    return { valid: false, error: 'Price must be a finite non-negative number.' };
  }
  const formatted = Number.isInteger(num) ? `$${num}` : `$${num.toFixed(2)}`;
  if (formatted.length > 32) {
    return { valid: false, error: 'Price exceeds maximum length.' };
  }
  return { valid: true, value: formatted };
}

function validatePlanFeatures(rawFeatures) {
  if (rawFeatures === undefined) {
    return { valid: true, value: [] };
  }
  if (!Array.isArray(rawFeatures)) {
    return { valid: false, error: 'Features must be an array of strings.' };
  }
  const cleaned = rawFeatures
    .map((f) => (typeof f === 'string' ? f.trim() : ''))
    .filter(Boolean);
  return { valid: true, value: cleaned };
}

async function recordPlanAudit(pool, req, action, resource) {
  try {
    const auditId = 'audit_' + crypto.randomBytes(6).toString('hex');
    const actor = req.user?.email || req.user?.name || 'SuperAdmin';
    const role = req.user?.role || 'SUPER_ADMIN';
    await pool.query(
      `INSERT INTO settings_audit_logs (id, actor, role, action, resource, ip_address, status)
       VALUES (?, ?, ?, ?, ?, ?, 'SUCCESS')`,
      [auditId, String(actor).slice(0, 128), String(role).slice(0, 64), action, String(resource).slice(0, 255), req.ip || '127.0.0.1']
    );
  } catch {}
}

export class PlanController {
  /**
   * GET /api/admin/plans (also public / authenticated for user checkout)
   */
  static async listPlans(req, res) {
    try {
      const pool = getPool();
      const [rows] = await pool.query(`
        SELECT p.*, COALESCE(s.cnt, 0) AS real_active_subscribers
        FROM pricing_plans p
        LEFT JOIN (
          SELECT plan_id, COUNT(*) AS cnt
          FROM user_subscriptions
          WHERE status = 'ACTIVE'
          GROUP BY plan_id
        ) s ON s.plan_id = p.id
        ORDER BY real_active_subscribers DESC, p.created_at ASC
      `);

      const plans = rows.map((r) => {
        let features = [];
        try { features = JSON.parse(r.features) || []; } catch {}
        return {
          id: r.id,
          name: r.name,
          price: r.price,
          billingPeriod: r.billing_period,
          description: r.description,
          features,
          badge: r.badge,
          isCurrent: Boolean(r.is_current),
          activeSubscribers: Number(r.real_active_subscribers || 0)
        };
      });

      return res.status(200).json({ success: true, plans });
    } catch (err) {
      console.error('[PlanController] listPlans error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/admin/plans
   */
  static async createPlan(req, res) {
    try {
      const pool = getPool();
      const { id, name, price, billingPeriod, description, features, badge } = req.body || {};

      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (!cleanName || cleanName.length > 128) {
        return res.status(400).json({
          success: false,
          error: 'Plan name is required and must be 128 characters or fewer.'
        });
      }

      const priceCheck = normalizeUsdPrice(price);
      if (!priceCheck.valid) {
        return res.status(400).json({ success: false, error: priceCheck.error });
      }

      const cleanBilling = billingPeriod === undefined ? 'per month' : (typeof billingPeriod === 'string' ? billingPeriod.trim() : '');
      if (!cleanBilling || cleanBilling.length > 64) {
        return res.status(400).json({
          success: false,
          error: 'Billing period is required and must be 64 characters or fewer.'
        });
      }

      if (description !== undefined && typeof description !== 'string') {
        return res.status(400).json({ success: false, error: 'Description must be a string.' });
      }
      const cleanDescription = typeof description === 'string' ? description.trim() : '';

      const featuresCheck = validatePlanFeatures(features);
      if (!featuresCheck.valid) {
        return res.status(400).json({ success: false, error: featuresCheck.error });
      }

      let cleanBadge = null;
      if (badge !== undefined && badge !== null) {
        if (typeof badge !== 'string') {
          return res.status(400).json({ success: false, error: 'Badge must be a string.' });
        }
        const trimmedBadge = badge.trim();
        if (trimmedBadge.length > 64) {
          return res.status(400).json({ success: false, error: 'Badge must be 64 characters or fewer.' });
        }
        cleanBadge = trimmedBadge || null;
      }

      const planId = typeof id === 'string' && id.trim() ? id.trim() : 'plan_' + crypto.randomBytes(4).toString('hex');
      if (planId.length > 64) {
        return res.status(400).json({ success: false, error: 'Plan ID must be 64 characters or fewer.' });
      }

      const [existingRows] = await pool.query('SELECT id FROM pricing_plans WHERE id = ? LIMIT 1', [planId]);
      if (existingRows && existingRows.length > 0) {
        return res.status(409).json({ success: false, error: 'A pricing plan with this ID already exists.' });
      }

      const featStr = JSON.stringify(featuresCheck.value);
      await pool.query(
        `INSERT INTO pricing_plans (id, name, price, billing_period, description, features, badge, is_current, active_subscribers)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
        [planId, cleanName, priceCheck.value, cleanBilling, cleanDescription, featStr, cleanBadge]
      );

      await recordPlanAudit(pool, req, 'PLAN_CREATE', `Created plan ${planId} (${cleanName}, ${priceCheck.value} ${cleanBilling})`);

      return res.status(201).json({
        success: true,
        planId,
        plan: {
          id: planId,
          name: cleanName,
          price: priceCheck.value,
          billingPeriod: cleanBilling,
          description: cleanDescription,
          features: featuresCheck.value,
          badge: cleanBadge,
          isCurrent: false,
          activeSubscribers: 0
        }
      });
    } catch (err) {
      if (err?.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ success: false, error: 'A pricing plan with this ID already exists.' });
      }
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/admin/plans/:id
   */
  static async updatePlan(req, res) {
    try {
      const pool = getPool();
      const { id } = req.params;
      const body = req.body || {};

      const [existingRows] = await pool.query('SELECT * FROM pricing_plans WHERE id = ? LIMIT 1', [id]);
      if (!existingRows || existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Pricing plan not found.' });
      }
      const existing = existingRows[0];

      let nextName = existing.name;
      if (body.name !== undefined) {
        const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
        if (!cleanName || cleanName.length > 128) {
          return res.status(400).json({ success: false, error: 'Plan name must be a non-empty string (max 128 chars).' });
        }
        nextName = cleanName;
      }

      let nextPrice = existing.price;
      if (body.price !== undefined) {
        const priceCheck = normalizeUsdPrice(body.price);
        if (!priceCheck.valid) {
          return res.status(400).json({ success: false, error: priceCheck.error });
        }
        nextPrice = priceCheck.value;
      }

      let nextBilling = existing.billing_period;
      if (body.billingPeriod !== undefined) {
        const cleanBilling = typeof body.billingPeriod === 'string' ? body.billingPeriod.trim() : '';
        if (!cleanBilling || cleanBilling.length > 64) {
          return res.status(400).json({ success: false, error: 'Billing period must be a non-empty string (max 64 chars).' });
        }
        nextBilling = cleanBilling;
      }

      let nextDescription = existing.description;
      if (body.description !== undefined) {
        if (typeof body.description !== 'string') {
          return res.status(400).json({ success: false, error: 'Description must be a string.' });
        }
        nextDescription = body.description.trim();
      }

      let existingFeatures = [];
      try { existingFeatures = JSON.parse(existing.features) || []; } catch {}
      let nextFeatures = existingFeatures;
      if (body.features !== undefined) {
        const featuresCheck = validatePlanFeatures(body.features);
        if (!featuresCheck.valid) {
          return res.status(400).json({ success: false, error: featuresCheck.error });
        }
        nextFeatures = featuresCheck.value;
      }

      let nextBadge = existing.badge ?? null;
      if ('badge' in body) {
        if (body.badge === null || body.badge === '') {
          nextBadge = null;
        } else if (typeof body.badge === 'string') {
          const trimmed = body.badge.trim();
          if (trimmed.length > 64) {
            return res.status(400).json({ success: false, error: 'Badge must be 64 characters or fewer.' });
          }
          nextBadge = trimmed || null;
        } else {
          return res.status(400).json({ success: false, error: 'Badge must be a string or null.' });
        }
      }

      const nextIsCurrent = body.isCurrent !== undefined ? (body.isCurrent ? 1 : 0) : Number(existing.is_current || 0);
      const nextActiveSubscribers = body.activeSubscribers !== undefined ? Number(body.activeSubscribers || 0) : Number(existing.active_subscribers || 0);

      await pool.query(
        `UPDATE pricing_plans
         SET name = ?,
             price = ?,
             billing_period = ?,
             description = ?,
             features = ?,
             badge = ?,
             is_current = ?,
             active_subscribers = ?
         WHERE id = ?`,
        [
          nextName,
          nextPrice,
          nextBilling,
          nextDescription,
          JSON.stringify(nextFeatures),
          nextBadge,
          nextIsCurrent,
          nextActiveSubscribers,
          id
        ]
      );

      await recordPlanAudit(pool, req, 'PLAN_UPDATE', `Updated plan ${id} (${nextName}, ${nextPrice} ${nextBilling})`);

      return res.status(200).json({
        success: true,
        id,
        plan: {
          id,
          name: nextName,
          price: nextPrice,
          billingPeriod: nextBilling,
          description: nextDescription,
          features: nextFeatures,
          badge: nextBadge,
          isCurrent: Boolean(nextIsCurrent),
          activeSubscribers: nextActiveSubscribers
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/admin/plans/:id
   */
  static async deletePlan(req, res) {
    try {
      const pool = getPool();
      const { id } = req.params;

      const [existingRows] = await pool.query('SELECT id, name FROM pricing_plans WHERE id = ? LIMIT 1', [id]);
      if (!existingRows || existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Pricing plan not found.' });
      }
      const existing = existingRows[0];

      const [subRefRows] = await pool.query(
        'SELECT COUNT(*) AS refCount FROM user_subscriptions WHERE plan_id = ?',
        [id]
      );
      if (Number(subRefRows?.[0]?.refCount || 0) > 0) {
        return res.status(409).json({
          success: false,
          error: 'Cannot delete plan referenced by active or historical subscriptions.'
        });
      }

      await pool.query('DELETE FROM pricing_plans WHERE id = ?', [id]);
      await recordPlanAudit(pool, req, 'PLAN_DELETE', `Deleted plan ${id} (${existing.name})`);

      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/subscriptions/me
   * Returns current user's active plan subscription and entitlements.
   */
  static async getMySubscription(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';

      const [userRows] = await pool.query('SELECT plan_badge FROM users WHERE id = ?', [userId]);
      const planBadge = userRows[0]?.plan_badge || 'Active Member';

      const [subRows] = await pool.query(
        `SELECT us.*, p.name as plan_name, p.price, p.billing_period, p.features
         FROM user_subscriptions us
         JOIN pricing_plans p ON us.plan_id = p.id
         WHERE us.user_id = ? AND us.status = 'ACTIVE'
         ORDER BY us.started_at DESC LIMIT 1`,
        [userId]
      );

      let sub = subRows[0] || null;
      if (sub && sub.features) {
        try { sub.features = JSON.parse(sub.features); } catch {}
      }

      return res.status(200).json({
        success: true,
        planBadge,
        subscription: sub || {
          plan_name: planBadge,
          price: '$29',
          billing_period: 'per month',
          status: 'ACTIVE'
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/admin/users/:id/assign-plan
   * Validates planId against pricing_plans, replaces prior ACTIVE subscriptions transactionally,
   * updates users.plan_badge with canonical plan name, and records an audit event.
   */
  static async assignPlan(req, res) {
    let conn;
    try {
      const pool = getPool();
      const { id } = req.params;
      const { planId, planName } = req.body || {};

      const [existingRows] = await pool.query('SELECT id, role, plan_badge FROM users WHERE id = ?', [id]);
      if (!existingRows || existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }

      const existingUser = existingRows[0];
      const targetRole = AuthService.normalizeRole(existingUser.role);
      const actorRole = AuthService.normalizeRole(req.user?.role);

      if (targetRole === 'SUPER_ADMIN' && actorRole !== 'SUPER_ADMIN') {
        return res.status(403).json({
          success: false,
          error: 'Only SUPER_ADMIN may modify Super Admin accounts.'
        });
      }

      if (typeof planName === 'string' && AuthService.isSuspendedBadge(planName.trim())) {
        return res.status(400).json({
          success: false,
          error: 'Plan assignment cannot be used to suspend an account.'
        });
      }

      if (AuthService.isSuspended(existingUser)) {
        return res.status(400).json({
          success: false,
          error: 'Cannot assign a plan to a suspended account. Reactivate the account first.'
        });
      }

      const requestedPlanId = typeof planId === 'string' ? planId.trim() : '';
      if (!requestedPlanId) {
        return res.status(400).json({
          success: false,
          error: 'Valid planId is required.'
        });
      }

      const [planRows] = await pool.query(
        'SELECT id, name FROM pricing_plans WHERE id = ? LIMIT 1',
        [requestedPlanId]
      );
      if (!planRows || planRows.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Selected pricing plan does not exist.'
        });
      }

      const canonicalPlanName = String(planRows[0].name || '').trim();
      if (!canonicalPlanName || AuthService.isSuspendedBadge(canonicalPlanName)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid pricing plan name.'
        });
      }
      const nextBadge = canonicalPlanName.slice(0, 50);

      conn = await pool.getConnection();
      await conn.beginTransaction();

      // Lock user row and deactivate all existing ACTIVE subscriptions before inserting new one
      await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [id]);
      await conn.query(
        `UPDATE user_subscriptions
         SET status = 'REPLACED',
             expires_at = COALESCE(expires_at, NOW())
         WHERE user_id = ? AND status = 'ACTIVE'`,
        [id]
      );

      await conn.query('UPDATE users SET plan_badge = ? WHERE id = ?', [nextBadge, id]);

      const subId = 'sub_' + crypto.randomBytes(6).toString('hex');
      await conn.query(
        `INSERT INTO user_subscriptions (id, user_id, plan_id, status)
         VALUES (?, ?, ?, 'ACTIVE')`,
        [subId, id, requestedPlanId]
      );

      const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await conn.query(
        `INSERT INTO software_integration_audit_logs
         (id, software_id, tenant_id, user_id, event_type, details, ip_address)
         VALUES (?, 'platform-admin', 'default', ?, 'USER_PLAN_ASSIGNED', ?, ?)`,
        [
          logId,
          req.user?.email || 'admin@zunme.ai',
          JSON.stringify({
            targetUserId: id,
            previousPlanBadge: existingUser.plan_badge || null,
            planId: requestedPlanId,
            planName: canonicalPlanName,
            subscriptionId: subId
          }),
          req.ip || '127.0.0.1'
        ]
      );

      await conn.commit();

      return res.status(200).json({
        success: true,
        userId: id,
        planId: requestedPlanId,
        planName: canonicalPlanName,
        planBadge: nextBadge,
        subscriptionId: subId
      });
    } catch (err) {
      if (conn) {
        try { await conn.rollback(); } catch {}
      }
      console.error('[PlanController] assignPlan error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to assign plan.' });
    } finally {
      if (conn) {
        try { conn.release(); } catch {}
      }
    }
  }
}

