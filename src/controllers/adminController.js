import crypto from 'crypto';
import { getPrismaPool as getPool } from '../db/prisma.js';
import { AuthService } from '../services/authService.js';

export class AdminController {
  static _getPool() {
    return getPool();
  }

  /**
   * GET /api/admin/metrics
   * Returns live dynamic platform telemetry and database counts.
   */
  static async getMetrics(req, res) {
    try {
      const reqStart = performance.now();
      const pool = getPool();

      // 1. Registered user metrics (exclude ephemeral anonymous guest visitor rows)
      const [userRows] = await pool.query(`
        SELECT 
          COUNT(*) as totalUsers,
          SUM(CASE WHEN LOWER(COALESCE(plan_badge, '')) != 'suspended' THEN 1 ELSE 0 END) as activeUsers,
          SUM(CASE WHEN LOWER(COALESCE(plan_badge, '')) = 'suspended' THEN 1 ELSE 0 END) as suspendedUsers,
          SUM(CASE WHEN role IN ('ADMIN', 'SUPER_ADMIN') OR plan_badge IN ('Super Admin', 'Admin') THEN 1 ELSE 0 END) as staffAdmins
        FROM users
        WHERE LOWER(COALESCE(plan_badge, '')) != 'guest'
          AND COALESCE(email, '') NOT LIKE '%@guest.local'
      `);

      // Ephemeral guest sessions count + 30d/60d registration growth
      let guestSessions = 0;
      let usersLast30Days = 0;
      let usersPrev30Days = 0;
      try {
        const [guestRows] = await pool.query(`
          SELECT COUNT(*) AS guestSessions
          FROM users
          WHERE LOWER(COALESCE(plan_badge, '')) = 'guest'
             OR COALESCE(email, '') LIKE '%@guest.local'
        `);
        guestSessions = Number(guestRows[0]?.guestSessions || 0);
      } catch {}

      try {
        const [growthWinRows] = await pool.query(`
          SELECT
            SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 ELSE 0 END) AS last30,
            SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 60 DAY)
                      AND created_at < DATE_SUB(NOW(), INTERVAL 30 DAY) THEN 1 ELSE 0 END) AS prev30
          FROM users
          WHERE LOWER(COALESCE(plan_badge, '')) != 'guest'
            AND COALESCE(email, '') NOT LIKE '%@guest.local'
        `);
        usersLast30Days = Number(growthWinRows[0]?.last30 || 0);
        usersPrev30Days = Number(growthWinRows[0]?.prev30 || 0);
      } catch {}

      // Monthly registered user signups over the last 6 calendar months
      const monthlyGrowth = [];
      try {
        const [monthlyRows] = await pool.query(`
          SELECT
            DATE_FORMAT(created_at, '%Y-%m') AS ym,
            COUNT(*) AS count
          FROM users
          WHERE LOWER(COALESCE(plan_badge, '')) != 'guest'
            AND COALESCE(email, '') NOT LIKE '%@guest.local'
            AND created_at >= DATE_SUB(DATE_FORMAT(NOW(), '%Y-%m-01'), INTERVAL 5 MONTH)
          GROUP BY ym
          ORDER BY ym ASC
        `);
        const countByYm = new Map(
          (monthlyRows || []).map((r) => [String(r.ym), Number(r.count || 0)])
        );
        const now = new Date();
        for (let offset = 5; offset >= 0; offset -= 1) {
          const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
          const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
          const monthLabel = d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
          monthlyGrowth.push({
            ym,
            month: monthLabel,
            count: countByYm.get(ym) || 0
          });
        }
      } catch {}

      // 2. Platform activity metrics
      const [convRows] = await pool.query('SELECT COUNT(*) as totalConversations FROM conversations');
      const [msgRows] = await pool.query('SELECT COUNT(*) as totalMessages FROM messages');
      const [searchRows] = await pool.query('SELECT COUNT(*) as totalSearches FROM search_history');

      // 3. Software integrations
      const [integRows] = await pool.query(`
        SELECT 
          COUNT(*) as totalIntegrations,
          SUM(CASE WHEN integration_status IN ('ACTIVE', 'CONFIGURED') THEN 1 ELSE 0 END) as activeIntegrations
        FROM software_integrations
      `);

      // 4. Audit logs counts (real total + last 24h + failed count across both audit tables)
      let integrationAuditCount = 0;
      let integrationAudit24h = 0;
      try {
        const [auditRows] = await pool.query(`
          SELECT
            COUNT(*) as count,
            SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN 1 ELSE 0 END) as last24h
          FROM software_integration_audit_logs
        `);
        integrationAuditCount = Number(auditRows[0]?.count || 0);
        integrationAudit24h = Number(auditRows[0]?.last24h || 0);
      } catch {}

      let settingsAuditCount = 0;
      let settingsAudit24h = 0;
      let failedAuditLogsCount = 0;
      try {
        const [sAuditRows] = await pool.query(`
          SELECT
            COUNT(*) as count,
            SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR) THEN 1 ELSE 0 END) as last24h,
            SUM(CASE WHEN UPPER(COALESCE(status, '')) = 'FAILED' THEN 1 ELSE 0 END) as failedCount
          FROM settings_audit_logs
        `);
        settingsAuditCount = Number(sAuditRows[0]?.count || 0);
        settingsAudit24h = Number(sAuditRows[0]?.last24h || 0);
        failedAuditLogsCount = Number(sAuditRows[0]?.failedCount || 0);
      } catch {}

      const auditLogCount = integrationAuditCount + settingsAuditCount;
      const auditLogsLast24h = integrationAudit24h + settingsAudit24h;

      const totalUsers = Number(userRows[0]?.totalUsers || 0);
      const activeUsers = Number(userRows[0]?.activeUsers || 0);
      const suspendedUsers = Number(userRows[0]?.suspendedUsers || 0);
      const staffAdmins = Number(userRows[0]?.staffAdmins || 0);
      const totalConversations = Number(convRows[0]?.totalConversations || 0);
      const totalMessages = Number(msgRows[0]?.totalMessages || 0);
      const totalSearches = Number(searchRows[0]?.totalSearches || 0);
      const totalIntegrations = Number(integRows[0]?.totalIntegrations || 0);
      const activeIntegrations = Number(integRows[0]?.activeIntegrations || 0);

      // 5. Dynamic MRR & active subscriptions strictly from user_subscriptions + pricing_plans
      let estimatedMRR = 0;
      let activePaidSubscriptions = 0;
      let totalActiveSubscriptions = 0;
      let activePaidUsers = 0;
      try {
        const [mrrRows] = await pool.query(`
          SELECT
            COUNT(*) AS totalActiveSubscriptions,
            COUNT(DISTINCT CASE
              WHEN COALESCE(CAST(REPLACE(REPLACE(p.price, '$', ''), ',', '') AS DECIMAL(10,2)), 0) > 0
              THEN us.user_id
              ELSE NULL
            END) AS activePaidUsers,
            SUM(CASE
              WHEN COALESCE(CAST(REPLACE(REPLACE(p.price, '$', ''), ',', '') AS DECIMAL(10,2)), 0) > 0
              THEN 1
              ELSE 0
            END) AS activePaidSubscriptions,
            COALESCE(SUM(CAST(REPLACE(REPLACE(p.price, '$', ''), ',', '') AS DECIMAL(10,2))), 0) AS mrr
          FROM user_subscriptions us
          JOIN pricing_plans p ON us.plan_id = p.id
          WHERE us.status = 'ACTIVE'
        `);
        estimatedMRR = Number(mrrRows[0]?.mrr || 0);
        activePaidSubscriptions = Number(mrrRows[0]?.activePaidSubscriptions || 0);
        totalActiveSubscriptions = Number(mrrRows[0]?.totalActiveSubscriptions || 0);
        activePaidUsers = Number(mrrRows[0]?.activePaidUsers || 0);
      } catch {}

      // 6. Platform-wide Library Asset Count
      const [[libCountRow]] = await pool.query('SELECT COUNT(*) AS cnt FROM library_items');
      const totalLibraryItems = Number(libCountRow?.cnt || 0);

      // 7. Real DB round-trip latency measurement
      let dbConnected = true;
      let dbLatencyMs = 0;
      try {
        const dbStart = performance.now();
        await pool.query('SELECT 1');
        dbLatencyMs = Math.max(1, Math.round(performance.now() - dbStart));
      } catch {
        dbConnected = false;
      }

      const apiLatencyMs = Math.max(1, Math.round(performance.now() - reqStart));
      const userGrowthMomPercent =
        usersPrev30Days > 0
          ? Math.round(((usersLast30Days - usersPrev30Days) / usersPrev30Days) * 1000) / 10
          : null;
      const avgDailySignups = Math.round((usersLast30Days / 30) * 10) / 10;
      const paidConversionRate =
        totalUsers > 0 ? Math.round((activePaidUsers / totalUsers) * 1000) / 10 : 0;

      return res.status(200).json({
        success: true,
        metrics: {
          totalUsers,
          activeUsers,
          suspendedUsers,
          staffAdmins,
          guestSessions,
          usersLast30Days,
          usersPrev30Days,
          userGrowthMomPercent,
          avgDailySignups,
          paidConversionRate,
          monthlyGrowth,
          totalConversations,
          totalMessages,
          totalSearches,
          totalLibraryItems,
          totalIntegrations,
          activeIntegrations,
          auditLogCount,
          auditLogsLast24h,
          failedAuditLogsCount,
          dbConnected,
          dbLatencyMs,
          apiLatencyMs,
          uptimeSeconds: Math.floor(process.uptime()),
          estimatedMRR,
          activePaidSubscriptions,
          totalActiveSubscriptions
        }
      });
    } catch (err) {
      console.error('[AdminController] getMetrics error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/users
   * Returns list of all registered users from MySQL.
   */
  static async getUsers(req, res) {
    try {
      const pool = getPool();

      const [rows] = await pool.query(`
        SELECT u.id, u.name, u.email, u.plan_badge, u.role, u.created_at,
               COUNT(DISTINCT c.id) as conversationsCount
        FROM users u
        LEFT JOIN conversations c ON c.user_id = u.id
        WHERE LOWER(COALESCE(u.plan_badge, '')) != 'guest'
          AND COALESCE(u.email, '') NOT LIKE '%@guest.local'
        GROUP BY u.id, u.name, u.email, u.plan_badge, u.role, u.created_at
        ORDER BY u.created_at DESC
      `);

      const savedCountByUser = new Map();
      try {
        const [libCounts] = await pool.query(`
          SELECT user_id, COUNT(*) as cnt
          FROM library_items
          GROUP BY user_id
        `);
        for (const row of libCounts) {
          savedCountByUser.set(String(row.user_id), Number(row.cnt || 0));
        }
      } catch {}

      const activeSubByUser = new Map();
      try {
        const [subRows] = await pool.query(`
          SELECT us.user_id, us.plan_id, p.name AS plan_name
          FROM user_subscriptions us
          JOIN pricing_plans p ON p.id = us.plan_id
          WHERE us.status = 'ACTIVE'
          ORDER BY us.started_at DESC, us.id DESC
        `);
        for (const s of subRows) {
          const uid = String(s.user_id);
          if (!activeSubByUser.has(uid)) {
            activeSubByUser.set(uid, {
              planId: String(s.plan_id),
              planName: String(s.plan_name)
            });
          }
        }
      } catch {}

      const users = rows.map((u) => {
        const role = AuthService.normalizeRole(u.role);
        const isSuspended = AuthService.isSuspended(u);
        const activeSub = activeSubByUser.get(String(u.id));

        return {
          id: u.id,
          fullName: u.name || 'User',
          email: u.email,
          role,
          status: isSuspended ? 'SUSPENDED' : 'ACTIVE',
          planBadge: u.plan_badge || 'Active Member',
          planId: activeSub?.planId || null,
          planName: activeSub?.planName || u.plan_badge || null,
          joinedDate: u.created_at
            ? new Date(u.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
            : 'Nov 2026',
          conversationsCount: Number(u.conversationsCount || 0),
          savedItemsCount: savedCountByUser.get(String(u.id)) || 0
        };
      });

      return res.status(200).json({ success: true, users });
    } catch (err) {
      console.error('[AdminController] getUsers error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/admin/users
   * Directly creates a new user account (SUPER_ADMIN only).
   */
  static async createUser(req, res) {
    try {
      const actorRole = AuthService.normalizeRole(req.user?.role);
      if (actorRole !== 'SUPER_ADMIN') {
        return res.status(403).json({
          success: false,
          error: 'Only SUPER_ADMIN may directly create users.'
        });
      }

      const pool = AdminController._getPool();
      const { name, email, password, role, planId } = req.body || {};

      const cleanName = typeof name === 'string' ? name.trim() : '';
      if (cleanName.length < 2 || cleanName.length > 120) {
        return res.status(400).json({
          success: false,
          error: 'Full name must be between 2 and 120 characters.'
        });
      }

      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(cleanEmail) || cleanEmail.length > 191) {
        return res.status(400).json({
          success: false,
          error: 'Please enter a valid email address.'
        });
      }

      if (typeof password !== 'string' || password.length < 8) {
        return res.status(400).json({
          success: false,
          error: 'Password must be at least 8 characters long.'
        });
      }

      const validRoles = ['USER', 'ADMIN', 'SUPER_ADMIN'];
      const normalizedRole = role !== undefined ? String(role).trim().toUpperCase() : 'USER';
      if (!validRoles.includes(normalizedRole)) {
        return res.status(400).json({
          success: false,
          error: 'Role must be USER, ADMIN, or SUPER_ADMIN.'
        });
      }

      const [existingRows] = await pool.query(
        'SELECT id FROM users WHERE LOWER(email) = ? LIMIT 1',
        [cleanEmail]
      );
      if (existingRows && existingRows.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'An account with this email already exists.'
        });
      }

      let resolvedPlan = null;
      const cleanPlanId = typeof planId === 'string' ? planId.trim() : '';
      if (cleanPlanId) {
        const [planRows] = await pool.query(
          'SELECT id, name FROM pricing_plans WHERE id = ? LIMIT 1',
          [cleanPlanId]
        );
        if (!planRows || planRows.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'Selected pricing plan was not found.'
          });
        }
        resolvedPlan = {
          id: String(planRows[0].id),
          name: String(planRows[0].name)
        };
      }

      const userId = `user_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const passwordHash = AuthService.hashPassword(password);
      const initials = AuthService.computeInitials(cleanName);
      const defaultBadge =
        resolvedPlan?.name ||
        (normalizedRole === 'SUPER_ADMIN'
          ? 'Super Admin'
          : normalizedRole === 'ADMIN'
            ? 'Admin'
            : 'Pro Member');

      await pool.query(
        `INSERT INTO users (id, name, email, password_hash, avatar_initials, plan_badge, role)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [userId, cleanName, cleanEmail, passwordHash, initials, defaultBadge, normalizedRole]
      );

      if (resolvedPlan) {
        try {
          const subId = `sub_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          await pool.query(
            `INSERT INTO user_subscriptions (id, user_id, plan_id, status, started_at)
             VALUES (?, ?, ?, 'ACTIVE', NOW())`,
            [subId, userId, resolvedPlan.id]
          );
        } catch (subErr) {
          console.error('[AdminController] createUser subscription insert warning:', subErr.message);
        }
      }

      try {
        const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        await pool.query(
          `INSERT INTO software_integration_audit_logs
           (id, software_id, tenant_id, user_id, event_type, details, ip_address)
           VALUES (?, 'platform-admin', 'default', ?, 'USER_CREATED_BY_SUPER_ADMIN', ?, ?)`,
          [
            logId,
            req.user?.email || req.user?.id || 'superadmin@zunme.ai',
            JSON.stringify({
              targetUserId: userId,
              email: cleanEmail,
              role: normalizedRole,
              planId: resolvedPlan?.id || null
            }),
            req.ip || '127.0.0.1'
          ]
        );
      } catch {}

      const joinedDate = new Date().toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
      });

      return res.status(201).json({
        success: true,
        message: `User ${cleanEmail} created with role ${normalizedRole}.`,
        user: {
          id: userId,
          fullName: cleanName,
          email: cleanEmail,
          role: normalizedRole,
          status: 'ACTIVE',
          planBadge: defaultBadge,
          planId: resolvedPlan?.id || null,
          planName: resolvedPlan?.name || defaultBadge,
          joinedDate,
          conversationsCount: 0,
          savedItemsCount: 0
        }
      });
    } catch (err) {
      console.error('[AdminController] createUser error:', err.message);
      return res.status(500).json({ success: false, error: 'Failed to create user.' });
    }
  }

  /**
   * PATCH /api/admin/users/:id
   * Updates user status or role in MySQL.
   */
  static async updateUserStatus(req, res) {
    try {
      const { id } = req.params;
      const { status, role } = req.body;
      const pool = getPool();

      const [existingRows] = await pool.query('SELECT id, role, plan_badge FROM users WHERE id = ?', [id]);
      if (existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }
      const existingUser = existingRows[0];
      const existingRole = AuthService.normalizeRole(existingUser.role);

      // Only SUPER_ADMIN can assign/change privileged roles or modify a SUPER_ADMIN account
      const actorRole = AuthService.normalizeRole(req.user?.role);
      if ((role !== undefined || existingRole === 'SUPER_ADMIN') && actorRole !== 'SUPER_ADMIN') {
        return res.status(403).json({
          success: false,
          error: 'Only SUPER_ADMIN may modify user roles or Super Admin accounts.'
        });
      }

      const normalizedStatus = status !== undefined ? String(status).trim().toUpperCase() : undefined;
      if (normalizedStatus === 'SUSPENDED' && String(id) === String(req.user?.id)) {
        return res.status(400).json({
          success: false,
          error: 'You cannot suspend your own account.'
        });
      }

      const validRoles = ['USER', 'ADMIN', 'SUPER_ADMIN'];
      const requestedRole = role !== undefined ? String(role).trim().toUpperCase() : undefined;
      if (requestedRole !== undefined && !validRoles.includes(requestedRole)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid role specified.'
        });
      }
      const nextRole = requestedRole || existingRole;

      const isTargetActiveSuperAdmin =
        existingRole === 'SUPER_ADMIN' && !AuthService.isSuspended(existingUser);
      const willDeactivateOrDemoteSuperAdmin =
        normalizedStatus === 'SUSPENDED' || nextRole !== 'SUPER_ADMIN';

      if (isTargetActiveSuperAdmin && willDeactivateOrDemoteSuperAdmin) {
        const [saRows] = await pool.query(
          `SELECT COUNT(*) AS activeSuperAdmins
           FROM users
           WHERE UPPER(role) = 'SUPER_ADMIN'
             AND LOWER(COALESCE(plan_badge, '')) != 'suspended'`
        );
        const activeSuperAdmins = Number(saRows[0]?.activeSuperAdmins || 0);
        if (activeSuperAdmins <= 1) {
          return res.status(400).json({
            success: false,
            error: 'Cannot suspend or demote the last active Super Admin account.'
          });
        }
      }

      if (
        requestedRole !== undefined &&
        requestedRole !== existingRole &&
        String(id) === String(req.user?.id)
      ) {
        return res.status(400).json({
          success: false,
          error: 'You cannot change your own role while signed in.'
        });
      }

      let targetBadge = existingUser.plan_badge || 'Pro Member';
      if (normalizedStatus === 'SUSPENDED') {
        targetBadge = 'Suspended';
      } else if (normalizedStatus === 'ACTIVE' && AuthService.isSuspended(existingUser)) {
        if (nextRole === 'SUPER_ADMIN') {
          targetBadge = 'Super Admin';
        } else if (nextRole === 'ADMIN') {
          targetBadge = 'Admin';
        } else {
          targetBadge = 'Pro Member';
        }
      }

      await pool.query('UPDATE users SET plan_badge = ?, role = ? WHERE id = ?', [targetBadge, nextRole, id]);

      const previousStatus = AuthService.isSuspended(existingUser) ? 'SUSPENDED' : 'ACTIVE';
      const statusChanged = normalizedStatus !== undefined && normalizedStatus !== previousStatus;
      const roleChanged = requestedRole !== undefined && nextRole !== existingRole;
      const eventType = roleChanged && !statusChanged ? 'USER_ROLE_CHANGE' : 'USER_STATUS_CHANGE';

      const auditDetails = {
        targetUserId: id,
        newBadge: targetBadge
      };
      if (normalizedStatus !== undefined) {
        auditDetails.previousStatus = previousStatus;
        auditDetails.newStatus = normalizedStatus;
      }
      if (requestedRole !== undefined) {
        auditDetails.previousRole = existingRole;
        auditDetails.newRole = nextRole;
      }

      // Record audit log entry
      try {
        const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        await pool.query(
          `INSERT INTO software_integration_audit_logs 
           (id, software_id, tenant_id, user_id, event_type, details, ip_address)
           VALUES (?, 'platform-admin', 'default', ?, ?, ?, ?)`,
          [
            logId,
            req.user?.email || 'admin@zunme.ai',
            eventType,
            JSON.stringify(auditDetails),
            req.ip || '127.0.0.1'
          ]
        );
      } catch {}

      const responseMessage =
        roleChanged && !statusChanged
          ? `User ${id} role successfully updated from ${existingRole} to ${nextRole}.`
          : normalizedStatus !== undefined
            ? `User ${id} status successfully updated to ${normalizedStatus}.`
            : `User ${id} governance record updated.`;

      return res.status(200).json({
        success: true,
        role: nextRole,
        status: normalizedStatus || previousStatus,
        planBadge: targetBadge,
        message: responseMessage
      });
    } catch (err) {
      console.error('[AdminController] updateUserStatus error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/admin/audit-logs
   * Returns paginated live dynamic audit trails from database.
   */
  static async getAuditLogs(req, res) {
    try {
      const pool = getPool();

      const rawPage = Number.parseInt(String(req.query?.page ?? '1'), 10);
      const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;

      const rawLimit = Number.parseInt(String(req.query?.limit ?? '50'), 10);
      const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 100) : 50;

      const search = typeof req.query?.search === 'string' ? req.query.search.trim() : '';
      const rawStatus = typeof req.query?.status === 'string' ? req.query.status.trim().toUpperCase() : '';
      const statusFilter = ['SUCCESS', 'WARNING', 'FAILED'].includes(rawStatus) ? rawStatus : '';

      const baseUnionSql = `
        SELECT
          sa.id COLLATE utf8mb4_unicode_ci AS id,
          COALESCE(NULLIF(TRIM(sa.user_id), ''), 'system') COLLATE utf8mb4_unicode_ci AS actor,
          u.role COLLATE utf8mb4_unicode_ci AS db_role,
          NULL AS stored_role,
          sa.event_type COLLATE utf8mb4_unicode_ci AS action,
          sa.software_id COLLATE utf8mb4_unicode_ci AS resource,
          sa.details COLLATE utf8mb4_unicode_ci AS raw_details,
          sa.ip_address COLLATE utf8mb4_unicode_ci AS ip_address,
          NULL AS stored_status,
          sa.created_at AS created_at,
          'software' COLLATE utf8mb4_unicode_ci AS source_table
        FROM software_integration_audit_logs sa
        LEFT JOIN users u
          ON u.email COLLATE utf8mb4_unicode_ci = sa.user_id COLLATE utf8mb4_unicode_ci
          OR u.id COLLATE utf8mb4_unicode_ci = sa.user_id COLLATE utf8mb4_unicode_ci

        UNION ALL

        SELECT
          sl.id COLLATE utf8mb4_unicode_ci AS id,
          sl.actor COLLATE utf8mb4_unicode_ci AS actor,
          u2.role COLLATE utf8mb4_unicode_ci AS db_role,
          sl.role COLLATE utf8mb4_unicode_ci AS stored_role,
          sl.action COLLATE utf8mb4_unicode_ci AS action,
          sl.resource COLLATE utf8mb4_unicode_ci AS resource,
          NULL AS raw_details,
          sl.ip_address COLLATE utf8mb4_unicode_ci AS ip_address,
          sl.status COLLATE utf8mb4_unicode_ci AS stored_status,
          sl.created_at AS created_at,
          'settings' COLLATE utf8mb4_unicode_ci AS source_table
        FROM settings_audit_logs sl
        LEFT JOIN users u2
          ON u2.email COLLATE utf8mb4_unicode_ci = sl.actor COLLATE utf8mb4_unicode_ci
          OR u2.id COLLATE utf8mb4_unicode_ci = sl.actor COLLATE utf8mb4_unicode_ci
      `;

      const whereClauses = [];
      const whereParams = [];

      if (search) {
        const likePattern = `%${search}%`;
        whereClauses.push(
          '(combined.actor LIKE ? OR combined.action LIKE ? OR combined.resource LIKE ? OR COALESCE(combined.ip_address, \'\') LIKE ?)'
        );
        whereParams.push(likePattern, likePattern, likePattern, likePattern);
      }

      if (statusFilter) {
        whereClauses.push(
          `(UPPER(COALESCE(combined.stored_status, '')) = ? OR (combined.stored_status IS NULL AND JSON_VALID(combined.raw_details) AND UPPER(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(combined.raw_details, '$.status')), '')) = ?))`
        );
        whereParams.push(statusFilter, statusFilter);
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

      const [countRows] = await pool.query(
        `SELECT COUNT(*) AS total FROM (${baseUnionSql}) AS combined ${whereSql}`,
        whereParams
      );
      const total = Number(countRows?.[0]?.total || 0);
      const totalPages = total > 0 ? Math.ceil(total / limit) : 0;
      const offset = (page - 1) * limit;

      const [rows] = await pool.query(
        `SELECT * FROM (${baseUnionSql}) AS combined ${whereSql} ORDER BY combined.created_at DESC, combined.source_table ASC, combined.id DESC LIMIT ? OFFSET ?`,
        [...whereParams, limit, offset]
      );

      const auditLogs = (rows || []).map((r) => {
        let parsedDetails = null;
        if (r.raw_details !== null && r.raw_details !== undefined && String(r.raw_details).trim() !== '') {
          try {
            parsedDetails = JSON.parse(r.raw_details);
          } catch {
            parsedDetails = String(r.raw_details);
          }
        }

        let resolvedStatus = null;
        if (r.stored_status) {
          resolvedStatus = String(r.stored_status).toUpperCase();
        } else if (
          parsedDetails &&
          typeof parsedDetails === 'object' &&
          !Array.isArray(parsedDetails) &&
          typeof parsedDetails.status === 'string' &&
          parsedDetails.status.trim()
        ) {
          resolvedStatus = parsedDetails.status.trim().toUpperCase();
        }

        return {
          id: r.id,
          actor: r.actor || 'system',
          role: r.db_role || r.stored_role || null,
          action: r.action || 'SYSTEM_ACTION',
          resource: r.resource || 'Platform Core',
          ipAddress: r.ip_address || '127.0.0.1',
          timestamp: r.created_at || new Date().toISOString(),
          status: resolvedStatus,
          details: parsedDetails
        };
      });

      return res.status(200).json({
        success: true,
        auditLogs,
        pagination: {
          page,
          limit,
          total,
          totalPages
        }
      });
    } catch (err) {
      console.error('[AdminController] getAuditLogs error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

