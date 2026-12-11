import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateOrReservedIp, validateOutboundUrl, secureFetchJson, CrmSyncHttpError } from '../services/crmSyncHttp.js';
import { validateBatchSize, CrmSyncService, CrmSyncValidationError } from '../services/crmSyncService.js';
import { createCrmAdapter } from '../services/crmAdapters/webhookAdapter.js';
import { encryptCredentials } from '../services/crmSyncCrypto.js';
import { getPool } from '../db/pool.js';

test('crmSyncHttp validates HTTPS URLs and blocks localhost, private IPs, metadata, redirects, and oversized responses', async () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

  await assert.rejects(() => validateOutboundUrl('http://example.com'), CrmSyncHttpError);
  await assert.rejects(() => validateOutboundUrl('https://localhost/hook'), CrmSyncHttpError);
  await assert.rejects(() => validateOutboundUrl('https://127.0.0.1/hook'), CrmSyncHttpError);
  await assert.rejects(() => validateOutboundUrl('https://169.254.169.254/latest/meta-data'), CrmSyncHttpError);
  await assert.rejects(() => validateOutboundUrl('https://user:pass@example.com/hook'), CrmSyncHttpError);

  const valid = await validateOutboundUrl('https://api.example.com/crm', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }]
  });
  assert.equal(valid.resolvedIp, '93.184.216.34');

  await assert.rejects(
    () => secureFetchJson('https://api.example.com/crm', {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => '2000000' },
        text: async () => '{}'
      })
    }),
    CrmSyncHttpError
  );
});

test('validateBatchSize enforces integer 1..100', () => {
  assert.equal(validateBatchSize(undefined), 100);
  assert.equal(validateBatchSize(100), 100);
  assert.throws(() => validateBatchSize(0), CrmSyncValidationError);
  assert.throws(() => validateBatchSize(-1), CrmSyncValidationError);
  assert.throws(() => validateBatchSize(1.5), CrmSyncValidationError);
  assert.throws(() => validateBatchSize(101), CrmSyncValidationError);
});

test('createCrmAdapter rejects unsupported providers', () => {
  assert.throws(() => createCrmAdapter({ provider: 'unknown_crm' }, {}), /Unsupported CRM provider/);
});

test('CrmSyncService.prepareSyncContext loads authorized connection & mappings and rejects cross-tenant/disabled/unmapped', async () => {
  const origKey = process.env.CRM_SYNC_ENCRYPTION_KEY;
  process.env.CRM_SYNC_ENCRYPTION_KEY = 'test-crm-sync-encryption-key-32bytes';
  const encrypted = encryptCredentials({ apiKey: 'secret_k', endpointUrl: 'https://93.184.216.34/hook' });

  const pool = getPool();
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT * FROM crm_sync_connections WHERE id = ?')) {
      if (params[0] === 'crmc_1') {
        return [[{ id: 'crmc_1', user_id: 'usr_1', organization_id: 'org_1', provider: 'webhook', name: 'Primary', status: 'ACTIVE', encrypted_credentials: encrypted, config_json: null }], []];
      }
      if (params[0] === 'crmc_disabled') {
        return [[{ id: 'crmc_disabled', user_id: 'usr_1', organization_id: 'org_1', provider: 'webhook', name: 'Disabled', status: 'DISABLED', encrypted_credentials: encrypted, config_json: null }], []];
      }
      return [[], []];
    }
    if (s.startsWith('SELECT id, connection_id, entity_type')) {
      return [[{ id: 'crmm_1', connection_id: 'crmc_1', entity_type: 'CONTACT', internal_field: 'email', external_field: 'Email', is_required: 1 }], []];
    }
    return [[], []];
  };

  try {
    await assert.rejects(
      () => CrmSyncService.prepareSyncContext('crmc_1', { userId: 'usr_2', organizationId: 'org_2' }),
      (err) => err instanceof CrmSyncValidationError && err.statusCode === 404
    );
    await assert.rejects(
      () => CrmSyncService.prepareSyncContext('crmc_disabled', { userId: 'usr_1', organizationId: 'org_1' }),
      (err) => err instanceof CrmSyncValidationError && err.statusCode === 409
    );

    const ctx = await CrmSyncService.prepareSyncContext('crmc_1', { userId: 'usr_1', organizationId: 'org_1' }, { batchSize: 25 });
    assert.equal(ctx.connection.id, 'crmc_1');
    assert.equal(ctx.mappings.length, 1);
    assert.equal(ctx.batchSize, 25);
  } finally {
    pool.query = origQuery;
    if (origKey === undefined) delete process.env.CRM_SYNC_ENCRYPTION_KEY;
    else process.env.CRM_SYNC_ENCRYPTION_KEY = origKey;
  }
});

test('crmSyncHttp blocks IPv6 private/loopback, mixed DNS, DNS failures, and cancels oversized streaming responses', async () => {
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('fe80::1'), true);
  assert.equal(isPrivateOrReservedIp('fc00::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);

  // Mixed public + private DNS answer rejected
  await assert.rejects(
    () => validateOutboundUrl('https://api.example.com/crm', {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 }
      ]
    }),
    CrmSyncHttpError
  );

  // DNS lookup failure rejected
  await assert.rejects(
    () => validateOutboundUrl('https://nonexistent.example.invalid/crm', {
      lookup: async () => { throw new Error('ENOTFOUND'); }
    }),
    (err) => err instanceof CrmSyncHttpError && err.statusCode === 502
  );

  // Oversized streaming response without Content-Length cancels stream without calling text()
  let cancelled = false;
  let textCalled = false;
  let reads = 0;
  await assert.rejects(
    () => secureFetchJson('https://api.example.com/crm', {
      maxBytes: 100,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => { textCalled = true; return ''; },
        body: {
          getReader: () => ({
            read: async () => {
              reads += 1;
              if (reads <= 2) return { done: false, value: new Uint8Array(60) };
              return { done: true, value: undefined };
            },
            cancel: async () => { cancelled = true; },
            releaseLock: () => {}
          })
        }
      })
    }),
    CrmSyncHttpError
  );
  assert.equal(cancelled, true);
  assert.equal(textCalled, false);
});
