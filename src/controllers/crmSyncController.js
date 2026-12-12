import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';
import { encryptCredentials, CrmSyncConfigError } from '../services/crmSyncCrypto.js';

const ALLOWED_STATUSES = new Set(['ACTIVE', 'DISABLED']);
const ALLOWED_ENTITY_TYPES = new Set(['CONTACT', 'DEAL']);

function sanitizeMapping(row) {
  if (!row) return null;
  return {
    id: row.id,
    connectionId: row.connection_id,
    entityType: row.entity_type,
    internalField: row.internal_field,
    externalField: row.external_field,
    isRequired: Boolean(row.is_required),
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  };
}

function sanitizeConnection(row) {
  if (!row) return null;
  let configJson = null;
  if (row.config_json) {
    try {
      configJson = typeof row.config_json === 'string' ? JSON.parse(row.config_json) : row.config_json;
    } catch {
      configJson = null;
    }
  }
  return {
    id: row.id,
    userId: row.user_id,
    organizationId: row.organization_id || null,
    provider: row.provider,
    name: row.name,
    status: row.status,
    config: configJson,
    hasCredentials: Boolean(row.encrypted_credentials),
    lastSyncAt: row.last_sync_at || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  };
}

function getAuthContext(req) {
  const userId = req.user?.id;
  const organizationId = req.user?.organizationId || req.user?.organization_id || null;
  return { userId, organizationId };
}

function canAccessConnection(row, userId, organizationId) {
  if (!row || !userId) return false;
  if (row.organization_id) {
    return Boolean(organizationId && row.organization_id === organizationId);
  }
  return row.user_id === userId;
}

export const CrmSyncController = {
  async createConnection(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const body = req.body || {};
      const provider = typeof body.provider === 'string' ? body.provider.trim().toLowerCase() : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const credentials = body.credentials;
      const config = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : null;

      if (!provider || !name || !credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
        return res.status(400).json({
          success: false,
          error: 'provider, name, and credentials object are required.'
        });
      }

      const encrypted = encryptCredentials(credentials);
      const prisma = getPrisma();

      const existing = await prisma.crm_sync_connections.findFirst({
        where: { user_id: userId, provider, name },
        select: { id: true }
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          error: 'A CRM connection with this provider and name already exists.'
        });
      }

      const id = `crmc_${crypto.randomUUID().slice(0, 12)}`;
      const created = await prisma.crm_sync_connections.create({
        data: {
          id,
          user_id: userId,
          organization_id: organizationId,
          provider,
          name,
          status: 'ACTIVE',
          encrypted_credentials: encrypted,
          config_json: config ? JSON.stringify(config) : null
        }
      });

      return res.status(201).json({
        success: true,
        connection: sanitizeConnection(created || {
          id,
          user_id: userId,
          organization_id: organizationId,
          provider,
          name,
          status: 'ACTIVE',
          encrypted_credentials: encrypted,
          config_json: config
        })
      });
    } catch (err) {
      if (err instanceof CrmSyncConfigError) {
        return res.status(500).json({ success: false, error: err.message });
      }
      return res.status(500).json({ success: false, error: 'Failed to create CRM connection.' });
    }
  },

  async listConnections(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const prisma = getPrisma();
      const rows = await prisma.crm_sync_connections.findMany({
        where: organizationId
          ? { OR: [{ organization_id: organizationId }, { organization_id: null, user_id: userId }] }
          : { organization_id: null, user_id: userId },
        orderBy: { created_at: 'desc' }
      });

      return res.status(200).json({
        success: true,
        connections: (rows || []).map(sanitizeConnection)
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load CRM connections.' });
    }
  },

  async getConnectionById(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id } = req.params;
      const prisma = getPrisma();
      const row = await prisma.crm_sync_connections.findUnique({ where: { id } });

      if (!canAccessConnection(row, userId, organizationId)) {
        return res.status(404).json({ success: false, error: 'CRM connection not found.' });
      }

      return res.status(200).json({ success: true, connection: sanitizeConnection(row) });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load CRM connection.' });
    }
  },

  async updateConnection(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id } = req.params;
      const prisma = getPrisma();
      const row = await prisma.crm_sync_connections.findUnique({ where: { id } });

      if (!canAccessConnection(row, userId, organizationId)) {
        return res.status(404).json({ success: false, error: 'CRM connection not found.' });
      }

      const body = req.body || {};
      const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : row.name;
      const nextConfig = body.config !== undefined
        ? (body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? JSON.stringify(body.config) : null)
        : row.config_json;
      const nextEncrypted = body.credentials !== undefined
        ? encryptCredentials(body.credentials)
        : row.encrypted_credentials;

      const updated = await prisma.crm_sync_connections.update({
        where: { id },
        data: {
          name: nextName,
          encrypted_credentials: nextEncrypted,
          config_json: nextConfig
        }
      });

      return res.status(200).json({
        success: true,
        connection: sanitizeConnection(updated || { ...row, name: nextName, encrypted_credentials: nextEncrypted, config_json: nextConfig })
      });
    } catch (err) {
      if (err instanceof CrmSyncConfigError) {
        return res.status(500).json({ success: false, error: err.message });
      }
      return res.status(500).json({ success: false, error: 'Failed to update CRM connection.' });
    }
  },

  async updateConnectionStatus(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const body = req.body || {};
      let nextStatus = null;
      if (typeof body.enabled === 'boolean') {
        nextStatus = body.enabled ? 'ACTIVE' : 'DISABLED';
      } else if (typeof body.status === 'string' && ALLOWED_STATUSES.has(body.status.toUpperCase())) {
        nextStatus = body.status.toUpperCase();
      }

      if (!nextStatus) {
        return res.status(400).json({
          success: false,
          error: 'Valid status (ACTIVE|DISABLED) or enabled (boolean) is required.'
        });
      }

      const { id } = req.params;
      const prisma = getPrisma();
      const row = await prisma.crm_sync_connections.findUnique({ where: { id } });

      if (!canAccessConnection(row, userId, organizationId)) {
        return res.status(404).json({ success: false, error: 'CRM connection not found.' });
      }

      const updated = await prisma.crm_sync_connections.update({
        where: { id },
        data: { status: nextStatus }
      });
      return res.status(200).json({
        success: true,
        connection: sanitizeConnection(updated || { ...row, status: nextStatus })
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update CRM connection status.' });
    }
  },

  async listMappings(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id } = req.params;
      const prisma = getPrisma();
      const connRow = await prisma.crm_sync_connections.findUnique({ where: { id } });
      if (!canAccessConnection(connRow, userId, organizationId)) {
        return res.status(404).json({ success: false, error: 'CRM connection not found.' });
      }

      const rows = await prisma.crm_sync_mappings.findMany({
        where: { connection_id: id },
        orderBy: [{ entity_type: 'asc' }, { internal_field: 'asc' }]
      });
      return res.status(200).json({
        success: true,
        mappings: (rows || []).map(sanitizeMapping)
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to load CRM field mappings.' });
    }
  },

  async createMapping(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id } = req.params;
      const prisma = getPrisma();
      const connRow = await prisma.crm_sync_connections.findUnique({ where: { id } });
      if (!canAccessConnection(connRow, userId, organizationId)) {
        return res.status(404).json({ success: false, error: 'CRM connection not found.' });
      }

      const body = req.body || {};
      const entityType = typeof body.entityType === 'string' ? body.entityType.trim().toUpperCase() : '';
      const internalField = typeof body.internalField === 'string' ? body.internalField.trim() : '';
      const externalField = typeof body.externalField === 'string' ? body.externalField.trim() : '';
      const isRequired = Boolean(body.isRequired);

      if (!ALLOWED_ENTITY_TYPES.has(entityType)) {
        return res.status(400).json({ success: false, error: 'entityType must be CONTACT or DEAL.' });
      }
      if (!internalField || internalField.length > 128 || !externalField || externalField.length > 128) {
        return res.status(400).json({
          success: false,
          error: 'internalField and externalField are required and must be at most 128 characters.'
        });
      }

      const existing = await prisma.crm_sync_mappings.findFirst({
        where: { connection_id: id, entity_type: entityType, internal_field: internalField },
        select: { id: true }
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          error: 'A mapping for this entityType and internalField already exists on this connection.'
        });
      }

      const mappingId = `crmm_${crypto.randomUUID().slice(0, 12)}`;
      const created = await prisma.crm_sync_mappings.create({
        data: {
          id: mappingId,
          connection_id: id,
          entity_type: entityType,
          internal_field: internalField,
          external_field: externalField,
          is_required: Boolean(isRequired)
        }
      });

      return res.status(201).json({
        success: true,
        mapping: sanitizeMapping(created || {
          id: mappingId,
          connection_id: id,
          entity_type: entityType,
          internal_field: internalField,
          external_field: externalField,
          is_required: isRequired ? 1 : 0
        })
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to create CRM field mapping.' });
    }
  },

  async updateMapping(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id, mappingId } = req.params;
      const prisma = getPrisma();
      const connRow = await prisma.crm_sync_connections.findUnique({ where: { id } });
      if (!canAccessConnection(connRow, userId, organizationId)) {
        return res.status(404).json({ success: false, error: 'CRM connection not found.' });
      }

      const existing = await prisma.crm_sync_mappings.findFirst({
        where: { id: mappingId, connection_id: id }
      });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'CRM field mapping not found.' });
      }

      const body = req.body || {};
      const nextExternal = body.externalField !== undefined
        ? (typeof body.externalField === 'string' ? body.externalField.trim() : '')
        : existing.external_field;
      const nextRequired = body.isRequired !== undefined ? (body.isRequired ? 1 : 0) : existing.is_required;

      if (!nextExternal || nextExternal.length > 128) {
        return res.status(400).json({
          success: false,
          error: 'externalField must be a non-empty string of at most 128 characters.'
        });
      }

      const updated = await prisma.crm_sync_mappings.update({
        where: { id: mappingId },
        data: { external_field: nextExternal, is_required: Boolean(nextRequired) }
      });

      return res.status(200).json({
        success: true,
        mapping: sanitizeMapping(updated || { ...existing, external_field: nextExternal, is_required: nextRequired })
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to update CRM field mapping.' });
    }
  },

  async deleteMapping(req, res) {
    try {
      const { userId, organizationId } = getAuthContext(req);
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      const { id, mappingId } = req.params;
      const prisma = getPrisma();
      const connRow = await prisma.crm_sync_connections.findUnique({ where: { id } });
      if (!canAccessConnection(connRow, userId, organizationId)) {
        return res.status(404).json({ success: false, error: 'CRM connection not found.' });
      }

      const result = await prisma.crm_sync_mappings.deleteMany({
        where: { id: mappingId, connection_id: id }
      });
      if (!result || result.count === 0) {
        return res.status(404).json({ success: false, error: 'CRM field mapping not found.' });
      }

      return res.status(200).json({ success: true, deletedId: mappingId });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to delete CRM field mapping.' });
    }
  }
};
