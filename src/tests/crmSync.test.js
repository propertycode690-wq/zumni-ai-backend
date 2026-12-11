import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptCredentials, decryptCredentials, CrmSyncConfigError } from '../services/crmSyncCrypto.js';
import { CrmSyncController } from '../controllers/crmSyncController.js';
import { getPool } from '../db/pool.js';

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };
}

test('crmSyncCrypto encrypts/decrypts with unique IV and fails securely when CRM_SYNC_ENCRYPTION_KEY is missing', () => {
  const origKey = process.env.CRM_SYNC_ENCRYPTION_KEY;
  delete process.env.CRM_SYNC_ENCRYPTION_KEY;

  try {
    assert.throws(
      () => encryptCredentials({ apiKey: 'secret_123' }),
      (err) => err instanceof CrmSyncConfigError
    );

    process.env.CRM_SYNC_ENCRYPTION_KEY = 'test-crm-sync-encryption-key-32bytes';
    const enc1 = encryptCredentials({ apiKey: 'secret_123' });
    const enc2 = encryptCredentials({ apiKey: 'secret_123' });
    assert.notEqual(enc1, enc2); // unique IV
    assert.deepEqual(decryptCredentials(enc1), { apiKey: 'secret_123' });
  } finally {
    if (origKey === undefined) delete process.env.CRM_SYNC_ENCRYPTION_KEY;
    else process.env.CRM_SYNC_ENCRYPTION_KEY = origKey;
  }
});

test('CrmSyncController CRUD, status toggle, duplicate 409, and user/org isolation', async () => {
  const origKey = process.env.CRM_SYNC_ENCRYPTION_KEY;
  process.env.CRM_SYNC_ENCRYPTION_KEY = 'test-crm-sync-encryption-key-32bytes';
  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  const connections = new Map();

  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id FROM crm_sync_connections WHERE user_id = ? AND provider = ? AND name = ?')) {
      const match = [...connections.values()].find((c) => c.user_id === params[0] && c.provider === params[1] && c.name === params[2]);
      return [match ? [{ id: match.id }] : [], []];
    }
    if (s.startsWith('INSERT INTO crm_sync_connections')) {
      const [id, user_id, organization_id, provider, name, encrypted_credentials, config_json] = params;
      connections.set(id, { id, user_id, organization_id, provider, name, status: 'ACTIVE', encrypted_credentials, config_json });
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith('SELECT * FROM crm_sync_connections WHERE id = ?')) {
      const c = connections.get(params[0]);
      return [c ? [c] : [], []];
    }
    if (s.startsWith('SELECT * FROM crm_sync_connections WHERE organization_id = ?')) {
      return [[...connections.values()].filter((c) => c.organization_id === params[0] || (!c.organization_id && c.user_id === params[1])), []];
    }
    if (s.startsWith('SELECT * FROM crm_sync_connections WHERE organization_id IS NULL AND user_id = ?')) {
      return [[...connections.values()].filter((c) => !c.organization_id && c.user_id === params[0]), []];
    }
    if (s.startsWith('UPDATE crm_sync_connections SET name = ?')) {
      const c = connections.get(params[3]);
      if (c) { c.name = params[0]; c.encrypted_credentials = params[1]; c.config_json = params[2]; }
      return [{ affectedRows: c ? 1 : 0 }, []];
    }
    if (s.startsWith('UPDATE crm_sync_connections SET status = ?')) {
      const c = connections.get(params[1]);
      if (c) { c.status = params[0]; }
      return [{ affectedRows: c ? 1 : 0 }, []];
    }
    return [[], []];
  };

  try {
    // 1. Unauthenticated rejected
    const res401 = createRes();
    await CrmSyncController.createConnection({ user: null, body: {} }, res401);
    assert.equal(res401.statusCode, 401);

    // 2. Invalid input rejected
    const res400 = createRes();
    await CrmSyncController.createConnection({ user: { id: 'usr_1' }, body: { provider: 'webhook' } }, res400);
    assert.equal(res400.statusCode, 400);

    // 3. Valid creation (never returns encrypted_credentials)
    const res201 = createRes();
    await CrmSyncController.createConnection({
      user: { id: 'usr_1', organizationId: 'org_1' },
      body: { provider: 'webhook', name: 'Primary', credentials: { apiKey: 'k1' } }
    }, res201);
    assert.equal(res201.statusCode, 201);
    assert.equal(res201.body.connection.hasCredentials, true);
    assert.equal(res201.body.connection.encrypted_credentials, undefined);
    const connId = res201.body.connection.id;

    // 4. Duplicate rejected with 409
    const res409 = createRes();
    await CrmSyncController.createConnection({
      user: { id: 'usr_1', organizationId: 'org_1' },
      body: { provider: 'webhook', name: 'Primary', credentials: { apiKey: 'k1' } }
    }, res409);
    assert.equal(res409.statusCode, 409);

    // 5. Cross-org access denied with 404
    const resCross = createRes();
    await CrmSyncController.getConnectionById({ user: { id: 'usr_2', organizationId: 'org_2' }, params: { id: connId } }, resCross);
    assert.equal(resCross.statusCode, 404);

    // 6. Status toggle to DISABLED
    const resStatus = createRes();
    await CrmSyncController.updateConnectionStatus({
      user: { id: 'usr_1', organizationId: 'org_1' },
      params: { id: connId },
      body: { status: 'DISABLED' }
    }, resStatus);
    assert.equal(resStatus.statusCode, 200);
    assert.equal(resStatus.body.connection.status, 'DISABLED');
  } finally {
    pool.query = origQuery;
    if (origKey === undefined) delete process.env.CRM_SYNC_ENCRYPTION_KEY;
    else process.env.CRM_SYNC_ENCRYPTION_KEY = origKey;
  }
});

test('CrmSyncController Field Mapping CRUD, validation, duplicate 409, and cross-tenant 404', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  const connections = new Map([
    ['crmc_1', { id: 'crmc_1', user_id: 'usr_1', organization_id: 'org_1', provider: 'webhook', name: 'Primary', status: 'ACTIVE' }],
    ['crmc_2', { id: 'crmc_2', user_id: 'usr_2', organization_id: 'org_2', provider: 'webhook', name: 'Other', status: 'ACTIVE' }]
  ]);
  const mappings = new Map();

  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT * FROM crm_sync_connections WHERE id = ?')) {
      const c = connections.get(params[0]);
      return [c ? [c] : [], []];
    }
    if (s.startsWith('SELECT * FROM crm_sync_mappings WHERE connection_id = ?')) {
      return [[...mappings.values()].filter((m) => m.connection_id === params[0]), []];
    }
    if (s.startsWith('SELECT id FROM crm_sync_mappings WHERE connection_id = ? AND entity_type = ? AND internal_field = ?')) {
      const match = [...mappings.values()].find((m) => m.connection_id === params[0] && m.entity_type === params[1] && m.internal_field === params[2]);
      return [match ? [{ id: match.id }] : [], []];
    }
    if (s.startsWith('INSERT INTO crm_sync_mappings')) {
      const [id, connection_id, entity_type, internal_field, external_field, is_required] = params;
      mappings.set(id, { id, connection_id, entity_type, internal_field, external_field, is_required });
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith('SELECT * FROM crm_sync_mappings WHERE id = ? AND connection_id = ?')) {
      const m = mappings.get(params[0]);
      return [m && m.connection_id === params[1] ? [m] : [], []];
    }
    if (s.startsWith('SELECT * FROM crm_sync_mappings WHERE id = ?')) {
      const m = mappings.get(params[0]);
      return [m ? [m] : [], []];
    }
    if (s.startsWith('UPDATE crm_sync_mappings SET external_field = ?')) {
      const m = mappings.get(params[2]);
      if (m && m.connection_id === params[3]) {
        m.external_field = params[0];
        m.is_required = params[1];
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 0 }, []];
    }
    if (s.startsWith('DELETE FROM crm_sync_mappings WHERE id = ? AND connection_id = ?')) {
      const m = mappings.get(params[0]);
      if (m && m.connection_id === params[1]) {
        mappings.delete(params[0]);
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 0 }, []];
    }
    return [[], []];
  };

  try {
    // 1. Unauthenticated rejected
    const res401 = createRes();
    await CrmSyncController.listMappings({ user: null, params: { id: 'crmc_1' } }, res401);
    assert.equal(res401.statusCode, 401);

    // 2. Invalid entityType rejected
    const res400 = createRes();
    await CrmSyncController.createMapping({
      user: { id: 'usr_1', organizationId: 'org_1' },
      params: { id: 'crmc_1' },
      body: { entityType: 'INVALID', internalField: 'email', externalField: 'Email' }
    }, res400);
    assert.equal(res400.statusCode, 400);

    // 3. Valid create
    const res201 = createRes();
    await CrmSyncController.createMapping({
      user: { id: 'usr_1', organizationId: 'org_1' },
      params: { id: 'crmc_1' },
      body: { entityType: 'CONTACT', internalField: 'email', externalField: 'Email', isRequired: true }
    }, res201);
    assert.equal(res201.statusCode, 201);
    const mappingId = res201.body.mapping.id;

    // 4. Duplicate rejected with 409
    const res409 = createRes();
    await CrmSyncController.createMapping({
      user: { id: 'usr_1', organizationId: 'org_1' },
      params: { id: 'crmc_1' },
      body: { entityType: 'CONTACT', internalField: 'email', externalField: 'Email2' }
    }, res409);
    assert.equal(res409.statusCode, 409);

    // 5. Cross-tenant access denied with 404
    const resCross = createRes();
    await CrmSyncController.listMappings({ user: { id: 'usr_2', organizationId: 'org_2' }, params: { id: 'crmc_1' } }, resCross);
    assert.equal(resCross.statusCode, 404);

    // 6. Update mapping
    const resUpd = createRes();
    await CrmSyncController.updateMapping({
      user: { id: 'usr_1', organizationId: 'org_1' },
      params: { id: 'crmc_1', mappingId },
      body: { externalField: 'Primary_Email', isRequired: false }
    }, resUpd);
    assert.equal(resUpd.statusCode, 200);
    assert.equal(resUpd.body.mapping.externalField, 'Primary_Email');
    assert.equal(resUpd.body.mapping.isRequired, false);

    // 7. Delete mapping
    const resDel = createRes();
    await CrmSyncController.deleteMapping({
      user: { id: 'usr_1', organizationId: 'org_1' },
      params: { id: 'crmc_1', mappingId }
    }, resDel);
    assert.equal(resDel.statusCode, 200);
    assert.equal(resDel.body.deletedId, mappingId);
  } finally {
    pool.query = origQuery;
  }
});
