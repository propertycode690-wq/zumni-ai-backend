import crypto from 'node:crypto';
import { getPool } from '../db/pool.js';

const ALLOWED_ROLES = ['OWNER', 'ADMIN', 'EDITOR', 'VIEWER'];
const ALLOWED_STATUSES = ['ACTIVE', 'INVITED', 'INACTIVE'];
const ADMIN_ROLES = new Set(['OWNER', 'ADMIN']);

function permissionsForRole(role) {
  if (role === 'OWNER' || role === 'ADMIN') {
    return ['view', 'create', 'update', 'delete', 'manage', 'admin'];
  }
  if (role === 'EDITOR') {
    return ['view', 'create', 'update'];
  }
  return ['view'];
}

async function resolveUserOrg(pool, user) {
  const userId = user?.id;
  const email = user?.email || `${userId}@local.zunme`;
  const [memberRows] = await pool.query(
    `SELECT om.organization_id, om.role, om.status
     FROM organization_members om
     WHERE (om.user_id = ? OR om.email = ?) AND om.status = 'ACTIVE'
     ORDER BY om.created_at ASC
     LIMIT 1`,
    [userId, email]
  );

  if (memberRows && memberRows.length > 0) {
    const orgId = memberRows[0].organization_id;
    const [orgRows] = await pool.query('SELECT * FROM organizations WHERE id = ? LIMIT 1', [orgId]);
    if (orgRows && orgRows.length > 0) {
      return { org: orgRows[0], role: memberRows[0].role };
    }
  }

  // Auto-initialize personal/business organization for authenticated user
  const orgId = `org_${crypto.randomBytes(6).toString('hex')}`;
  const memId = `mem_${crypto.randomBytes(6).toString('hex')}`;
  const orgName = user?.name ? `${user.name}'s Workspace` : 'My Organization';

  await pool.query(
    `INSERT INTO organizations (id, owner_user_id, name, contact_email)
     VALUES (?, ?, ?, ?)`,
    [orgId, userId, orgName.slice(0, 160), email.slice(0, 160)]
  );
  await pool.query(
    `INSERT INTO organization_members (id, organization_id, user_id, email, role, status, invited_by)
     VALUES (?, ?, ?, ?, 'OWNER', 'ACTIVE', ?)`,
    [memId, orgId, userId, email.slice(0, 160), userId]
  );

  const [created] = await pool.query('SELECT * FROM organizations WHERE id = ? LIMIT 1', [orgId]);
  return { org: created[0], role: 'OWNER' };
}

export const OrganizationController = {
  async getMyOrganization(req, res) {
    try {
      const pool = getPool();
      const { org, role } = await resolveUserOrg(pool, req.user);
      return res.status(200).json({
        success: true,
        organization: org,
        role,
        permissions: permissionsForRole(role),
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load organization.' });
    }
  },

  async updateMyOrganization(req, res) {
    try {
      const pool = getPool();
      const { org, role } = await resolveUserOrg(pool, req.user);
      if (!ADMIN_ROLES.has(role)) {
        return res.status(403).json({ success: false, error: 'Admin or Owner role required to update organization settings.' });
      }

      const body = req.body || {};
      const name = typeof body.name === 'string' ? body.name.trim() : org.name;
      if (!name || name.length > 160) {
        return res.status(400).json({ success: false, error: 'Valid organization name (max 160 chars) is required.' });
      }

      await pool.query(
        `UPDATE organizations
         SET name = ?, logo_url = ?, contact_email = ?, contact_phone = ?, address = ?, website = ?, timezone = ?, date_format = ?, locale = ?
         WHERE id = ?`,
        [
          name,
          body.logoUrl !== undefined ? String(body.logoUrl || '').slice(0, 512) || null : org.logo_url,
          body.contactEmail !== undefined ? String(body.contactEmail || '').slice(0, 160) || null : org.contact_email,
          body.contactPhone !== undefined ? String(body.contactPhone || '').slice(0, 64) || null : org.contact_phone,
          body.address !== undefined ? String(body.address || '') || null : org.address,
          body.website !== undefined ? String(body.website || '').slice(0, 255) || null : org.website,
          body.timezone ? String(body.timezone).slice(0, 64) : org.timezone,
          body.dateFormat ? String(body.dateFormat).slice(0, 32) : org.date_format,
          body.locale ? String(body.locale).slice(0, 32) : org.locale,
          org.id,
        ]
      );

      const [updated] = await pool.query('SELECT * FROM organizations WHERE id = ? LIMIT 1', [org.id]);
      return res.status(200).json({ success: true, organization: updated[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update organization.' });
    }
  },

  async listMembers(req, res) {
    try {
      const pool = getPool();
      const { org, role } = await resolveUserOrg(pool, req.user);
      const [rows] = await pool.query(
        `SELECT id, organization_id, user_id, email, role, status, invited_by, created_at, updated_at
         FROM organization_members
         WHERE organization_id = ?
         ORDER BY created_at ASC`,
        [org.id]
      );
      return res.status(200).json({ success: true, members: rows || [], role });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load organization members.' });
    }
  },

  async inviteMember(req, res) {
    try {
      const pool = getPool();
      const { org, role: actorRole } = await resolveUserOrg(pool, req.user);
      if (!ADMIN_ROLES.has(actorRole)) {
        return res.status(403).json({ success: false, error: 'Admin or Owner role required to invite members.' });
      }

      const body = req.body || {};
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const targetRole = typeof body.role === 'string' ? body.role.toUpperCase() : 'VIEWER';

      if (!email || !email.includes('@') || email.length > 160) {
        return res.status(400).json({ success: false, error: 'Valid email is required.' });
      }
      if (!ALLOWED_ROLES.includes(targetRole) || (targetRole === 'OWNER' && actorRole !== 'OWNER')) {
        return res.status(400).json({ success: false, error: 'Invalid or unauthorized role assignment.' });
      }

      const [existing] = await pool.query(
        'SELECT id FROM organization_members WHERE organization_id = ? AND email = ? LIMIT 1',
        [org.id, email]
      );
      if (existing && existing.length > 0) {
        return res.status(409).json({ success: false, error: 'Member already exists in this organization.' });
      }

      const id = `mem_${crypto.randomBytes(6).toString('hex')}`;
      await pool.query(
        `INSERT INTO organization_members (id, organization_id, user_id, email, role, status, invited_by)
         VALUES (?, ?, NULL, ?, ?, 'INVITED', ?)`,
        [id, org.id, email, targetRole, req.user.id]
      );

      const [rows] = await pool.query('SELECT * FROM organization_members WHERE id = ? LIMIT 1', [id]);
      return res.status(201).json({ success: true, member: rows[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to invite member.' });
    }
  },

  async updateMember(req, res) {
    try {
      const pool = getPool();
      const { org, role: actorRole } = await resolveUserOrg(pool, req.user);
      if (!ADMIN_ROLES.has(actorRole)) {
        return res.status(403).json({ success: false, error: 'Admin or Owner role required to update members.' });
      }

      const { memberId } = req.params;
      const body = req.body || {};
      const nextRole = body.role !== undefined ? String(body.role).toUpperCase() : undefined;
      const nextStatus = body.status !== undefined ? String(body.status).toUpperCase() : undefined;

      if (nextRole !== undefined && (!ALLOWED_ROLES.includes(nextRole) || (nextRole === 'OWNER' && actorRole !== 'OWNER'))) {
        return res.status(400).json({ success: false, error: 'Invalid or unauthorized role.' });
      }
      if (nextStatus !== undefined && !ALLOWED_STATUSES.includes(nextStatus)) {
        return res.status(400).json({ success: false, error: 'Invalid member status.' });
      }

      const [targetRows] = await pool.query(
        'SELECT * FROM organization_members WHERE id = ? AND organization_id = ? LIMIT 1',
        [memberId, org.id]
      );
      if (!targetRows || targetRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Member not found.' });
      }
      const target = targetRows[0];

      // Protect last active admin/owner
      const isDemotingAdmin =
        ADMIN_ROLES.has(target.role) &&
        target.status === 'ACTIVE' &&
        ((nextRole !== undefined && !ADMIN_ROLES.has(nextRole)) || (nextStatus !== undefined && nextStatus !== 'ACTIVE'));

      if (isDemotingAdmin) {
        const [[cntRow]] = await pool.query(
          `SELECT COUNT(*) AS cnt FROM organization_members
           WHERE organization_id = ? AND status = 'ACTIVE' AND role IN ('OWNER', 'ADMIN')`,
          [org.id]
        );
        if (Number(cntRow?.cnt || 0) <= 1) {
          return res.status(400).json({ success: false, error: 'Cannot demote or deactivate the last active administrator.' });
        }
      }

      await pool.query(
        `UPDATE organization_members
         SET role = COALESCE(?, role), status = COALESCE(?, status)
         WHERE id = ? AND organization_id = ?`,
        [nextRole ?? null, nextStatus ?? null, memberId, org.id]
      );

      const [updated] = await pool.query('SELECT * FROM organization_members WHERE id = ? LIMIT 1', [memberId]);
      return res.status(200).json({ success: true, member: updated[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update member.' });
    }
  },

  async removeMember(req, res) {
    try {
      const pool = getPool();
      const { org, role: actorRole } = await resolveUserOrg(pool, req.user);
      if (!ADMIN_ROLES.has(actorRole)) {
        return res.status(403).json({ success: false, error: 'Admin or Owner role required to remove members.' });
      }

      const { memberId } = req.params;
      const [targetRows] = await pool.query(
        'SELECT * FROM organization_members WHERE id = ? AND organization_id = ? LIMIT 1',
        [memberId, org.id]
      );
      if (!targetRows || targetRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Member not found.' });
      }
      const target = targetRows[0];

      if (ADMIN_ROLES.has(target.role) && target.status === 'ACTIVE') {
        const [[cntRow]] = await pool.query(
          `SELECT COUNT(*) AS cnt FROM organization_members
           WHERE organization_id = ? AND status = 'ACTIVE' AND role IN ('OWNER', 'ADMIN')`,
          [org.id]
        );
        if (Number(cntRow?.cnt || 0) <= 1) {
          return res.status(400).json({ success: false, error: 'Cannot remove the last active administrator.' });
        }
      }

      await pool.query('DELETE FROM organization_members WHERE id = ? AND organization_id = ?', [memberId, org.id]);
      return res.status(200).json({ success: true, id: memberId });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to remove member.' });
    }
  },
};
