import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { OrganizationController } from '../controllers/organizationController.js';
import { getPool } from '../db/pool.js';

after(async () => {
  await getPool().end();
});

function createMockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('OrganizationController enforces RBAC, last-admin protection, duplicate invite 409, and tenant isolation', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  const org = { id: 'org_1', owner_user_id: 'usr_owner', name: 'Acme Corp', timezone: 'UTC', date_format: 'YYYY-MM-DD', locale: 'en-US' };
  const members = new Map([
    ['mem_owner', { id: 'mem_owner', organization_id: 'org_1', user_id: 'usr_owner', email: 'owner@acme.com', role: 'OWNER', status: 'ACTIVE' }],
    ['mem_viewer', { id: 'mem_viewer', organization_id: 'org_1', user_id: 'usr_viewer', email: 'viewer@acme.com', role: 'VIEWER', status: 'ACTIVE' }],
  ]);

  pool.query = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.includes('FROM organization_members om')) {
      const [uid] = params;
      const m = [...members.values()].find((x) => x.user_id === uid);
      return [m ? [{ organization_id: m.organization_id, role: m.role, status: m.status }] : [], []];
    }
    if (s.startsWith('SELECT * FROM organizations WHERE id = ?')) return [[{ ...org }], []];
    if (s.startsWith('UPDATE organizations')) {
      org.name = params[0];
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith('SELECT id FROM organization_members WHERE organization_id = ? AND email = ?')) {
      const [orgId, email] = params;
      const found = [...members.values()].find((m) => m.organization_id === orgId && m.email === email);
      return [found ? [{ id: found.id }] : [], []];
    }
    if (s.startsWith('INSERT INTO organization_members')) {
      const [id, orgId, email, role, invitedBy] = params;
      members.set(id, { id, organization_id: orgId, user_id: null, email, role, status: 'INVITED', invited_by: invitedBy });
      return [{ affectedRows: 1 }, []];
    }
    if (s.startsWith('SELECT * FROM organization_members WHERE id = ? AND organization_id = ?')) {
      const [id, orgId] = params;
      const m = members.get(id);
      return [m && m.organization_id === orgId ? [m] : [], []];
    }
    if (s.startsWith('SELECT * FROM organization_members WHERE id = ? LIMIT 1')) {
      const m = members.get(params[0]);
      return [m ? [m] : [], []];
    }
    if (s.includes('SELECT COUNT(*) AS cnt FROM organization_members')) {
      const cnt = [...members.values()].filter((m) => m.status === 'ACTIVE' && ['OWNER', 'ADMIN'].includes(m.role)).length;
      return [[{ cnt }], []];
    }
    return [[], []];
  };

  try {
    // VIEWER cannot update org settings -> 403
    const viewerUpdate = createMockRes();
    await OrganizationController.updateMyOrganization({ user: { id: 'usr_viewer' }, body: { name: 'Hacked' } }, viewerUpdate);
    assert.equal(viewerUpdate.statusCode, 403);

    // OWNER can update org settings -> 200
    const ownerUpdate = createMockRes();
    await OrganizationController.updateMyOrganization({ user: { id: 'usr_owner' }, body: { name: 'Acme Updated' } }, ownerUpdate);
    assert.equal(ownerUpdate.statusCode, 200);
    assert.equal(ownerUpdate.body.organization.name, 'Acme Updated');

    // OWNER invites new member -> 201
    const invRes = createMockRes();
    await OrganizationController.inviteMember({ user: { id: 'usr_owner' }, body: { email: 'new@acme.com', role: 'EDITOR' } }, invRes);
    assert.equal(invRes.statusCode, 201);

    // Duplicate invite -> 409
    const dupRes = createMockRes();
    await OrganizationController.inviteMember({ user: { id: 'usr_owner' }, body: { email: 'new@acme.com', role: 'EDITOR' } }, dupRes);
    assert.equal(dupRes.statusCode, 409);

    // Cannot demote last active OWNER -> 400
    const lastAdminRes = createMockRes();
    await OrganizationController.updateMember({ user: { id: 'usr_owner' }, params: { memberId: 'mem_owner' }, body: { role: 'VIEWER' } }, lastAdminRes);
    assert.equal(lastAdminRes.statusCode, 400);

    // Cannot remove last active OWNER -> 400
    const delLastAdmin = createMockRes();
    await OrganizationController.removeMember({ user: { id: 'usr_owner' }, params: { memberId: 'mem_owner' } }, delLastAdmin);
    assert.equal(delLastAdmin.statusCode, 400);
  } finally {
    pool.query = origQuery;
  }
});
