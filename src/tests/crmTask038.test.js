import test from 'node:test';
import assert from 'node:assert/strict';
import { getPool } from '../db/pool.js';
import { CrmService } from '../services/crmService.js';

test('TASK-038: CRM Won-Deals (WON) & BANT Authority (jobTitle) Suite', async (t) => {
  const pool = getPool();
  const origQuery = pool.query;
  const origGetContacts = CrmService.getContacts;

  t.after(() => {
    pool.query = origQuery;
    CrmService.getContacts = origGetContacts;
  });

  await t.test('1. getAdminStats queries stage = WON and returns accurate wonDealsCount & wonDealsValue', async () => {
    let dealSql = '';
    pool.query = async (sql) => {
      if (sql.includes('FROM crm_contacts')) {
        return [[{ totalContacts: 5, totalLeads: 3, totalPartners: 2, activeCrmUsers: 2 }]];
      }
      if (sql.includes('FROM crm_deals')) {
        dealSql = sql;
        return [[{ totalDeals: 4, totalPipelineValue: 25000, wonDealsCount: 2, wonDealsValue: 15000 }]];
      }
      if (sql.includes('FROM crm_projects')) {
        return [[{ totalProjects: 2, completedProjects: 1 }]];
      }
      if (sql.includes('FROM crm_tasks')) {
        return [[{ totalTasks: 6, completedTasks: 3, overdueTasks: 1 }]];
      }
      if (sql.includes('FROM crm_activities')) {
        return [[{ totalActivities: 10 }]];
      }
      return [[]];
    };

    const stats = await CrmService.getAdminStats();
    assert.match(dealSql, /stage\s*=\s*'WON'/);
    assert.doesNotMatch(dealSql, /CLOSED_WON/);
    assert.equal(stats.wonDealsCount, 2);
    assert.equal(stats.wonDealsValue, 15000);
  });

  await t.test('2. LEAD_QUALIFICATION classifies BANT authority from l.jobTitle and handles null safely', async () => {
    CrmService.getContacts = async () => ({
      contacts: [
        { id: 'c1', firstName: 'Alice', lastName: 'Ng', company: 'Acme', email: 'a@acme.test', score: 85, estimatedValue: 5000, status: 'NEW', jobTitle: 'CEO & Founder' },
        { id: 'c2', firstName: 'Bob', lastName: 'Lee', company: 'Beta', email: 'b@beta.test', score: 65, estimatedValue: 2000, status: 'NEW', jobTitle: 'Marketing Coordinator' },
        { id: 'c3', firstName: 'Cara', lastName: 'Jo', company: 'Gamma', email: 'c@gamma.test', score: 50, estimatedValue: 1000, status: 'NEW', jobTitle: null }
      ]
    });

    const result = await CrmService.getCopilotInsights({ userId: 'u1', action: 'LEAD_QUALIFICATION' });
    assert.equal(result.action, 'LEAD_QUALIFICATION');
    assert.equal(result.data.leads.length, 3);
    assert.equal(result.data.leads[0].bant.authority, 'Key Decision-Maker');
    assert.equal(result.data.leads[1].bant.authority, 'Influencer / Champion');
    assert.equal(result.data.leads[2].bant.authority, 'Influencer / Champion');
  });
});
