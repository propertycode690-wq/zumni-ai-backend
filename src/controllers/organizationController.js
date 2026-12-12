import crypto from 'node:crypto';
import { getPrisma } from '../db/prisma.js';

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

async function resolveUserOrg(prisma, user) {
  const userId = user?.id;
  const email = user?.email || `${userId}@local.zunme`;
  const memberRow = await prisma.organization_members.findFirst({
    where: {
      status: 'ACTIVE',
      OR: [{ user_id: userId }, { email }]
    },
    select: { organization_id: true, role: true, status: true },
    orderBy: { created_at: 'asc' }
  });

  if (memberRow) {
    const orgRow = await prisma.organizations.findUnique({ where: { id: memberRow.organization_id } });
    if (orgRow) {
      return { org: orgRow, role: memberRow.role };
    }
  }

  // Auto-initialize personal/business organization for authenticated user
  const orgId = `org_${crypto.randomBytes(6).toString('hex')}`;
  const memId = `mem_${crypto.randomBytes(6).toString('hex')}`;
  const orgName = user?.name ? `${user.name}'s Workspace` : 'My Organization';

  const created = await prisma.organizations.create({
    data: {
      id: orgId,
      owner_user_id: userId,
      name: orgName.slice(0, 160),
      contact_email: email.slice(0, 160)
    }
  });
  await prisma.organization_members.create({
    data: {
      id: memId,
      organization_id: orgId,
      user_id: userId,
      email: email.slice(0, 160),
      role: 'OWNER',
      status: 'ACTIVE',
      invited_by: userId
    }
  });

  return { org: created, role: 'OWNER' };
}

export const OrganizationController = {
  async getMyOrganization(req, res) {
    try {
      const prisma = getPrisma();
      const { org, role } = await resolveUserOrg(prisma, req.user);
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
      const prisma = getPrisma();
      const { org, role } = await resolveUserOrg(prisma, req.user);
      if (!ADMIN_ROLES.has(role)) {
        return res.status(403).json({ success: false, error: 'Admin or Owner role required to update organization settings.' });
      }

      const body = req.body || {};
      const name = typeof body.name === 'string' ? body.name.trim() : org.name;
      if (!name || name.length > 160) {
        return res.status(400).json({ success: false, error: 'Valid organization name (max 160 chars) is required.' });
      }

      const updated = await prisma.organizations.update({
        where: { id: org.id },
        data: {
          name,
          logo_url: body.logoUrl !== undefined ? String(body.logoUrl || '').slice(0, 512) || null : org.logo_url,
          contact_email: body.contactEmail !== undefined ? String(body.contactEmail || '').slice(0, 160) || null : org.contact_email,
          contact_phone: body.contactPhone !== undefined ? String(body.contactPhone || '').slice(0, 64) || null : org.contact_phone,
          address: body.address !== undefined ? String(body.address || '') || null : org.address,
          website: body.website !== undefined ? String(body.website || '').slice(0, 255) || null : org.website,
          timezone: body.timezone ? String(body.timezone).slice(0, 64) : org.timezone,
          date_format: body.dateFormat ? String(body.dateFormat).slice(0, 32) : org.date_format,
          locale: body.locale ? String(body.locale).slice(0, 32) : org.locale
        }
      });

      return res.status(200).json({ success: true, organization: updated });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update organization.' });
    }
  },

  async listMembers(req, res) {
    try {
      const prisma = getPrisma();
      const { org, role } = await resolveUserOrg(prisma, req.user);
      const rows = await prisma.organization_members.findMany({
        where: { organization_id: org.id },
        select: {
          id: true,
          organization_id: true,
          user_id: true,
          email: true,
          role: true,
          status: true,
          invited_by: true,
          created_at: true,
          updated_at: true
        },
        orderBy: { created_at: 'asc' }
      });
      return res.status(200).json({ success: true, members: rows || [], role });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load organization members.' });
    }
  },

  async inviteMember(req, res) {
    try {
      const prisma = getPrisma();
      const { org, role: actorRole } = await resolveUserOrg(prisma, req.user);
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

      const existing = await prisma.organization_members.findFirst({
        where: { organization_id: org.id, email },
        select: { id: true }
      });
      if (existing) {
        return res.status(409).json({ success: false, error: 'Member already exists in this organization.' });
      }

      const id = `mem_${crypto.randomBytes(6).toString('hex')}`;
      const created = await prisma.organization_members.create({
        data: {
          id,
          organization_id: org.id,
          user_id: null,
          email,
          role: targetRole,
          status: 'INVITED',
          invited_by: req.user.id
        }
      });

      return res.status(201).json({ success: true, member: created });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to invite member.' });
    }
  },

  async updateMember(req, res) {
    try {
      const prisma = getPrisma();
      const { org, role: actorRole } = await resolveUserOrg(prisma, req.user);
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

      const target = await prisma.organization_members.findFirst({
        where: { id: memberId, organization_id: org.id }
      });
      if (!target) {
        return res.status(404).json({ success: false, error: 'Member not found.' });
      }

      // Protect last active admin/owner
      const isDemotingAdmin =
        ADMIN_ROLES.has(target.role) &&
        target.status === 'ACTIVE' &&
        ((nextRole !== undefined && !ADMIN_ROLES.has(nextRole)) || (nextStatus !== undefined && nextStatus !== 'ACTIVE'));

      if (isDemotingAdmin) {
        const cnt = await prisma.organization_members.count({
          where: {
            organization_id: org.id,
            status: 'ACTIVE',
            role: { in: ['OWNER', 'ADMIN'] }
          }
        });
        if (cnt <= 1) {
          return res.status(400).json({ success: false, error: 'Cannot demote or deactivate the last active administrator.' });
        }
      }

      const updateData = {};
      if (nextRole !== undefined) updateData.role = nextRole;
      if (nextStatus !== undefined) updateData.status = nextStatus;

      const updated = Object.keys(updateData).length > 0
        ? await prisma.organization_members.update({ where: { id: memberId }, data: updateData })
        : target;

      return res.status(200).json({ success: true, member: updated });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update member.' });
    }
  },

  async removeMember(req, res) {
    try {
      const prisma = getPrisma();
      const { org, role: actorRole } = await resolveUserOrg(prisma, req.user);
      if (!ADMIN_ROLES.has(actorRole)) {
        return res.status(403).json({ success: false, error: 'Admin or Owner role required to remove members.' });
      }

      const { memberId } = req.params;
      const target = await prisma.organization_members.findFirst({
        where: { id: memberId, organization_id: org.id }
      });
      if (!target) {
        return res.status(404).json({ success: false, error: 'Member not found.' });
      }

      if (ADMIN_ROLES.has(target.role) && target.status === 'ACTIVE') {
        const cnt = await prisma.organization_members.count({
          where: {
            organization_id: org.id,
            status: 'ACTIVE',
            role: { in: ['OWNER', 'ADMIN'] }
          }
        });
        if (cnt <= 1) {
          return res.status(400).json({ success: false, error: 'Cannot remove the last active administrator.' });
        }
      }

      await prisma.organization_members.deleteMany({
        where: { id: memberId, organization_id: org.id }
      });
      return res.status(200).json({ success: true, id: memberId });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to remove member.' });
    }
  },
};
