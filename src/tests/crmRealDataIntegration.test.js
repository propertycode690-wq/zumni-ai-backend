import test from 'node:test';
import assert from 'node:assert/strict';
import { CrmService } from '../services/crmService.js';
import { TavilyService } from '../services/search/tavilyService.js';
import { PlatformSettingsService } from '../services/platformSettingsService.js';
import { CrmSyncController } from '../controllers/crmSyncController.js';
import { CrmSyncService } from '../services/crmSyncService.js';
import { encryptCredentials } from '../services/crmSyncCrypto.js';
import { createCrmAdapter } from '../services/crmAdapters/webhookAdapter.js';

function createRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };
}

test('CrmService.getMetrics returns averageLeadScore=0 on empty contacts table instead of fake 50', async (t) => {
  t.after(() => { CrmService._poolOverride = null; });
  CrmService._poolOverride = {
    async query(sql) {
      if (sql.includes('FROM crm_deals')) {
        return [[{ activeDealsCount: 0, totalPipelineValue: 0, wonDealsCount: 0, wonDealsValue: 0, lostDealsCount: 0, totalDealsCount: 0 }]];
      }
      if (sql.includes('GROUP BY stage')) {
        return [[]];
      }
      if (sql.includes('FROM crm_contacts')) {
        return [[{ totalContactsCount: 0, newLeadsCount: 0, totalPartnersCount: 0, averageScore: 0, totalLeadEstimatedValue: 0 }]];
      }
      return [[]];
    }
  };

  const metrics = await CrmService.getMetrics({ userId: 'usr_1', tenantId: 'ten_1' });
  assert.equal(metrics.averageLeadScore, 0);
  assert.equal(metrics.totalContactsCount, 0);
  assert.equal(metrics.activeDealsCount, 0);
});

test('CrmService.getProjects attaches real crm_tasks in a single batch query', async (t) => {
  const queries = [];
  t.after(() => { CrmService._poolOverride = null; });
  CrmService._poolOverride = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('FROM crm_projects p')) {
        return [[
          {
            id: 'proj_1',
            tenant_id: 'ten_1',
            user_id: 'usr_1',
            name: 'Website Revamp',
            category: 'Marketing',
            status: 'IN_PROGRESS',
            due_date: '2026-12-30',
            progress: 50,
            tasks_count: 2,
            completed_tasks_count: 1,
            created_at: new Date('2026-12-01T00:00:00Z')
          }
        ]];
      }
      if (sql.includes('FROM crm_tasks')) {
        return [[
          {
            id: 'tsk_1',
            tenant_id: 'ten_1',
            user_id: 'usr_1',
            title: 'Draft landing copy',
            status: 'COMPLETED',
            priority: 'HIGH',
            related_type: 'PROJECT',
            related_id: 'proj_1',
            created_at: new Date('2026-12-02T00:00:00Z')
          },
          {
            id: 'tsk_2',
            tenant_id: 'ten_1',
            user_id: 'usr_1',
            title: 'Connect analytics',
            status: 'PENDING',
            priority: 'MEDIUM',
            related_type: 'PROJECT',
            related_id: 'proj_1',
            created_at: new Date('2026-12-03T00:00:00Z')
          }
        ]];
      }
      return [[]];
    }
  };

  const projects = await CrmService.getProjects({ userId: 'usr_1', tenantId: 'ten_1' });
  assert.equal(projects.length, 1);
  assert.equal(projects[0].tasks.length, 2);
  assert.equal(projects[0].tasks[0].title, 'Draft landing copy');
  assert.equal(projects[0].tasks[1].status, 'PENDING');
  assert.equal(queries.length, 2);
});

test('CrmService.getCopilotInsights PROSPECT_RESEARCH returns structuredProspect=null with zero fabricated contacts when DB is empty and providers unavailable', async (t) => {
  const origTavilyAvailable = TavilyService.isAvailable;
  const origGetSettings = PlatformSettingsService.getSettings;
  t.after(() => {
    CrmService._poolOverride = null;
    CrmService._resolveAiProvider = null;
    TavilyService.isAvailable = origTavilyAvailable;
    PlatformSettingsService.getSettings = origGetSettings;
  });

  CrmService._poolOverride = { async query() { return [[]]; } };
  TavilyService.isAvailable = () => false;
  PlatformSettingsService.getSettings = async () => ({ default_model: 'test-model' });
  CrmService._resolveAiProvider = () => ({
    async generateResponse() {
      throw new Error('Ollama offline');
    }
  });

  const res = await CrmService.getCopilotInsights({
    userId: 'usr_1',
    tenantId: 'ten_1',
    action: 'PROSPECT_RESEARCH',
    query: 'Nonexistent Labs'
  });

  assert.equal(res.structuredProspect, null);
  assert.equal(res.data.matchedContactsCount, 0);
  assert.equal(res.response.includes('Alex Morgan'), false);
  assert.match(res.response, /No existing CRM contacts or deals matched/);
});

test('CrmService.getCopilotInsights PROSPECT_RESEARCH returns real matched contact and AI summary when present', async (t) => {
  const origTavilyAvailable = TavilyService.isAvailable;
  const origGetSettings = PlatformSettingsService.getSettings;
  t.after(() => {
    CrmService._poolOverride = null;
    CrmService._resolveAiProvider = null;
    TavilyService.isAvailable = origTavilyAvailable;
    PlatformSettingsService.getSettings = origGetSettings;
  });

  CrmService._poolOverride = {
    async query(sql) {
      if (sql.includes('FROM crm_contacts')) {
        return [[{
          id: 'cnt_9',
          tenant_id: 'ten_1',
          user_id: 'usr_1',
          first_name: 'Maya',
          last_name: 'Lin',
          email: 'maya@starlight.test',
          phone: '+14155550199',
          company: 'Starlight AI',
          job_title: 'CTO',
          type: 'LEAD',
          status: 'QUALIFIED',
          score: 91,
          estimated_value: 45000,
          notes: 'Met at summit',
          created_at: new Date('2026-12-01T00:00:00Z')
        }]];
      }
      return [[]];
    }
  };
  TavilyService.isAvailable = () => false;
  PlatformSettingsService.getSettings = async () => ({ default_model: 'llama3.2' });
  CrmService._resolveAiProvider = () => ({
    async generateResponse() {
      return { content: 'Verified CRM record found: Maya Lin (CTO at Starlight AI).' };
    }
  });

  const res = await CrmService.getCopilotInsights({
    userId: 'usr_1',
    tenantId: 'ten_1',
    action: 'PROSPECT_RESEARCH',
    query: 'Research Starlight AI'
  });

  assert.equal(res.structuredProspect?.email, 'maya@starlight.test');
  assert.equal(res.structuredProspect?.leadScore, 91);
  assert.equal(res.data.matchedContactsCount, 1);
  assert.match(res.response, /Maya Lin/);
});

test('WebhookCrmAdapter.syncRecords and CrmSyncController testConnection/runSync execute real mapped webhook calls and update last_sync_at only on 2xx', async (t) => {
  const origKey = process.env.CRM_SYNC_ENCRYPTION_KEY;
  const origLoad = CrmSyncService.loadAuthorizedConnection;
  const origPrepare = CrmSyncService.prepareSyncContext;
  const origMark = CrmSyncService.markConnectionSynced;
  const origCreateAdapter = CrmSyncService.createAdapter;
  const origGetContacts = CrmService.getContacts;
  const origGetDeals = CrmService.getDeals;

  t.after(() => {
    if (origKey === undefined) delete process.env.CRM_SYNC_ENCRYPTION_KEY;
    else process.env.CRM_SYNC_ENCRYPTION_KEY = origKey;
    CrmSyncService.loadAuthorizedConnection = origLoad;
    CrmSyncService.prepareSyncContext = origPrepare;
    CrmSyncService.markConnectionSynced = origMark;
    CrmSyncService.createAdapter = origCreateAdapter;
    CrmService.getContacts = origGetContacts;
    CrmService.getDeals = origGetDeals;
  });

  process.env.CRM_SYNC_ENCRYPTION_KEY = 'test-crm-sync-encryption-key-32bytes';
  const encryptedCredentials = encryptCredentials({ apiKey: 'bearer_secret' });

  const capturedRequests = [];
  const markCalls = [];

  const mockHttp = {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (url, init) => {
      capturedRequests.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return {
        ok: true,
        status: 200,
        headers: { get: () => '2' },
        text: async () => '{}'
      };
    }
  };

  CrmSyncService.loadAuthorizedConnection = async (id) => ({
    id,
    userId: 'usr_1',
    organizationId: 'org_1',
    provider: 'webhook',
    name: 'Partner Webhook',
    status: 'ACTIVE',
    config: { endpointUrl: 'https://api.example.com/crm-webhook' },
    encryptedCredentials
  });
  CrmSyncService.prepareSyncContext = async (id) => ({
    connection: { id, userId: 'usr_1', organizationId: 'org_1', provider: 'webhook', status: 'ACTIVE', config: { endpointUrl: 'https://api.example.com/crm-webhook' } },
    mappings: [
      { entityType: 'CONTACT', internalField: 'email', externalField: 'contact_email' },
      { entityType: 'DEAL', internalField: 'value', externalField: 'deal_amount' }
    ],
    batchSize: 50
  });
  CrmSyncService.markConnectionSynced = async (id, syncedAt) => {
    markCalls.push({ id, syncedAt });
  };
  CrmSyncService.createAdapter = (conn, creds) => createCrmAdapter(conn, creds, mockHttp);
  CrmService.getContacts = async () => ({ contacts: [{ id: 'c1', email: 'real@company.test', name: 'Real Contact' }] });
  CrmService.getDeals = async () => ([{ id: 'd1', title: 'Real Deal', value: 12000 }]);

  // 1. Test Connection
  const resTest = createRes();
  await CrmSyncController.testConnection(
    { user: { id: 'usr_1', organizationId: 'org_1' }, params: { id: 'conn_1' } },
    resTest
  );
  assert.equal(resTest.statusCode, 200);
  assert.equal(resTest.body.reachable, true);
  assert.equal(capturedRequests[0].method, 'GET');

  // 2. Run Sync (2xx updates markConnectionSynced)
  const resSync = createRes();
  await CrmSyncController.runSync(
    { user: { id: 'usr_1', organizationId: 'org_1', tenantId: 'ten_1' }, params: { id: 'conn_1' }, body: { batchSize: 50 } },
    resSync
  );
  assert.equal(resSync.statusCode, 200);
  assert.deepEqual(resSync.body.stats, { contactsSynced: 1, dealsSynced: 1 });
  assert.equal(capturedRequests[1].method, 'POST');
  assert.deepEqual(capturedRequests[1].body.contacts, [{ contact_email: 'real@company.test' }]);
  assert.deepEqual(capturedRequests[1].body.deals, [{ deal_amount: 12000 }]);
  assert.equal(markCalls.length, 1);

  // 3. Non-2xx external failure must NOT update last_sync_at
  CrmSyncService.createAdapter = (conn, creds) => createCrmAdapter(conn, creds, {
    lookup: mockHttp.lookup,
    fetchImpl: async () => ({ ok: false, status: 503, headers: { get: () => '2' }, text: async () => '{}' })
  });
  const resFail = createRes();
  await CrmSyncController.runSync(
    { user: { id: 'usr_1', organizationId: 'org_1', tenantId: 'ten_1' }, params: { id: 'conn_1' }, body: { batchSize: 50 } },
    resFail
  );
  assert.equal(resFail.statusCode, 502);
  assert.equal(markCalls.length, 1);
});
