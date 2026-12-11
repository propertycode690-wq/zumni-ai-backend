import { getPool } from '../db/pool.js';
import { decryptCredentials } from './crmSyncCrypto.js';
import { createCrmAdapter } from './crmAdapters/webhookAdapter.js';

export const MAX_BATCH_SIZE = 100;

export class CrmSyncValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'CrmSyncValidationError';
    this.statusCode = statusCode;
  }
}

export function validateBatchSize(batchSize) {
  if (batchSize === undefined || batchSize === null) return MAX_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize <= 0 || batchSize > MAX_BATCH_SIZE) {
    throw new CrmSyncValidationError(
      `batchSize must be an integer between 1 and ${MAX_BATCH_SIZE}.`,
      400
    );
  }
  return batchSize;
}

function canAccessConnection(row, userId, organizationId) {
  if (!row || !userId) return false;
  if (row.organization_id) {
    return Boolean(organizationId && row.organization_id === organizationId);
  }
  return row.user_id === userId;
}

export const CrmSyncService = {
  validateBatchSize,

  async loadAuthorizedConnection(connectionId, { userId, organizationId }) {
    if (!connectionId || !userId) {
      throw new CrmSyncValidationError('Connection ID and authenticated user are required.', 400);
    }
    const pool = getPool();
    const [rows] = await pool.query('SELECT * FROM crm_sync_connections WHERE id = ? LIMIT 1', [connectionId]);
    const row = rows?.[0];

    if (!canAccessConnection(row, userId, organizationId)) {
      throw new CrmSyncValidationError('CRM connection not found.', 404);
    }
    if (row.status !== 'ACTIVE') {
      throw new CrmSyncValidationError('CRM connection is disabled.', 409);
    }

    let config = null;
    if (row.config_json) {
      try {
        config = typeof row.config_json === 'string' ? JSON.parse(row.config_json) : row.config_json;
      } catch {
        config = null;
      }
    }

    return {
      id: row.id,
      userId: row.user_id,
      organizationId: row.organization_id || null,
      provider: row.provider,
      name: row.name,
      status: row.status,
      config,
      encryptedCredentials: row.encrypted_credentials
    };
  },

  async loadMappings(connectionId) {
    const pool = getPool();
    const [rows] = await pool.query(
      'SELECT id, connection_id, entity_type, internal_field, external_field, is_required FROM crm_sync_mappings WHERE connection_id = ? ORDER BY entity_type ASC, internal_field ASC',
      [connectionId]
    );
    return (rows || []).map((m) => ({
      id: m.id,
      connectionId: m.connection_id,
      entityType: m.entity_type,
      internalField: m.internal_field,
      externalField: m.external_field,
      isRequired: Boolean(m.is_required)
    }));
  },

  async prepareSyncContext(connectionId, authContext, { batchSize } = {}) {
    const validatedBatchSize = validateBatchSize(batchSize);
    const connection = await this.loadAuthorizedConnection(connectionId, authContext);
    const mappings = await this.loadMappings(connection.id);
    if (mappings.length === 0) {
      throw new CrmSyncValidationError('No active field mappings configured for this connection.', 400);
    }
    const credentials = decryptCredentials(connection.encryptedCredentials);
    const adapter = createCrmAdapter(connection, credentials);
    await adapter.validateConfig();

    return {
      connection: {
        id: connection.id,
        userId: connection.userId,
        organizationId: connection.organizationId,
        provider: connection.provider,
        name: connection.name,
        status: connection.status,
        config: connection.config
      },
      mappings,
      batchSize: validatedBatchSize
    };
  }
};
