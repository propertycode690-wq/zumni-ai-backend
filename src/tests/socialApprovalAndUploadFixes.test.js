// SAFETY: this suite must never reach a real database. DATABASE_URL is forced to an unreachable dummy BEFORE any import, and
// the Prisma raw-query methods (what the social controller's pool really calls) are replaced with an in-memory mock.
process.env.DATABASE_URL = 'mysql://nobody:nopass@127.0.0.1:1/none_test_only';

import test from 'node:test';
import assert from 'node:assert/strict';

const { AttachmentService } = await import('../services/attachmentService.js');
const { SocialController } = await import('../controllers/socialController.js');
const { getPrisma } = await import('../db/prisma.js');

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

test('AttachmentService.serializeAttachment: converts BigInt file_size to string for safe JSON serialization', () => {
  const serialized = AttachmentService.serializeAttachment({
    id: 'att_1',
    filename: 'photo.png',
    file_size: 9007199254740993n
  });

  assert.equal(serialized.file_size, '9007199254740993');
  assert.equal(serialized.url, '/api/attachments/att_1/file');
  assert.doesNotThrow(() => JSON.stringify({ success: true, attachments: [serialized] }));
});

test('SocialController.reviewPost: rejects CREATOR and REVIEWER with 403, allows ADMIN and SUPER_ADMIN (mocked DB only)', async () => {
  // The controller uses getPrismaPool(), which builds a fresh wrapper on every call around the shared Prisma client.
  // Patching the mysql2 pool (the previous approach) never intercepted it, so the test would have queried a real database.
  const prisma = getPrisma();
  const origQueryRaw = prisma.$queryRawUnsafe.bind(prisma);
  const origExecRaw = prisma.$executeRawUnsafe.bind(prisma);

  let currentTeamRole = 'CREATOR';
  const executed = [];
  const freshPost = () => ({
    id: 'post_1',
    user_id: 'usr_creator',
    assigned_creator_id: 'usr_creator',
    assigned_reviewer_id: 'usr_reviewer',
    title: 'Launch post',
    approval_status: 'PENDING_APPROVAL'
  });
  let postRow = freshPost();
  prisma.$queryRawUnsafe = async (sql) => {
    const s = String(sql);
    if (s.includes('FROM social_team_members')) return [{ team_role: currentTeamRole }];
    if (s.includes('SELECT * FROM social_posts WHERE id = ?')) return [{ ...postRow }];
    return [];
  };
  prisma.$executeRawUnsafe = async (sql, ...params) => {
    executed.push(String(sql));
    // Reflect the approval decision like the real UPDATE would (first bound parameter is the decision).
    if (String(sql).includes('UPDATE social_posts') && String(sql).includes('approval_status = ?')) postRow.approval_status = params[0];
    return 1;
  };

  try {
    // CREATOR blocked (403)
    currentTeamRole = 'CREATOR';
    const resCreator = createMockRes();
    await SocialController.reviewPost(
      { user: { id: 'usr_creator', role: 'USER', email: 'c@example.com' }, params: { id: 'post_1' }, body: { decision: 'APPROVED' } },
      resCreator
    );
    assert.equal(resCreator.statusCode, 403);

    // REVIEWER blocked (403) even when assigned_reviewer_id matches
    currentTeamRole = 'REVIEWER';
    const resReviewer = createMockRes();
    await SocialController.reviewPost(
      { user: { id: 'usr_reviewer', role: 'USER', email: 'r@example.com' }, params: { id: 'post_1' }, body: { decision: 'APPROVED' } },
      resReviewer
    );
    assert.equal(resReviewer.statusCode, 403);
    assert.equal(executed.length, 0, 'a rejected reviewer must not write anything');

    // ADMIN allowed (200)
    const resAdmin = createMockRes();
    await SocialController.reviewPost(
      { user: { id: 'usr_admin', role: 'ADMIN', email: 'a@example.com' }, params: { id: 'post_1' }, body: { decision: 'APPROVED' } },
      resAdmin
    );
    assert.equal(resAdmin.statusCode, 200);
    assert.equal(resAdmin.body.success, true);
    assert.equal(resAdmin.body.post.approval_status, 'APPROVED');

    // SUPER_ADMIN allowed (200); a decision can only be made from PENDING_APPROVAL, so reset the mocked post first
    postRow = freshPost();
    const resSuper = createMockRes();
    await SocialController.reviewPost(
      { user: { id: 'usr_sa', role: 'SUPER_ADMIN', email: 'sa@example.com' }, params: { id: 'post_1' }, body: { decision: 'REJECTED', comment: 'Needs polish' } },
      resSuper
    );
    assert.equal(resSuper.statusCode, 200);
    assert.equal(resSuper.body.post.approval_status, 'REJECTED');

    // A post that is no longer PENDING_APPROVAL cannot be reviewed again (400), even by an ADMIN
    const resAgain = createMockRes();
    await SocialController.reviewPost(
      { user: { id: 'usr_admin', role: 'ADMIN', email: 'a@example.com' }, params: { id: 'post_1' }, body: { decision: 'APPROVED' } },
      resAgain
    );
    assert.equal(resAgain.statusCode, 400);
    assert.ok(executed.length > 0, 'approved/rejected decisions are persisted through the (mocked) client');
  } finally {
    prisma.$queryRawUnsafe = origQueryRaw;
    prisma.$executeRawUnsafe = origExecRaw;
  }
});
