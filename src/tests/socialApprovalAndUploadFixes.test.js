import test from 'node:test';
import assert from 'node:assert/strict';

import { AttachmentService } from '../services/attachmentService.js';
import { SocialController } from '../controllers/socialController.js';
import { getPool } from '../db/pool.js';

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

test('SocialController.reviewPost: rejects CREATOR and REVIEWER with 403, allows ADMIN and SUPER_ADMIN', async () => {
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  let currentTeamRole = 'CREATOR';
  pool.query = async (sql) => {
    const s = String(sql);
    if (s.includes('FROM social_team_members')) {
      return [[{ team_role: currentTeamRole }]];
    }
    if (s.includes('SELECT * FROM social_posts WHERE id = ?')) {
      return [[{
        id: 'post_1',
        user_id: 'usr_creator',
        assigned_creator_id: 'usr_creator',
        assigned_reviewer_id: 'usr_reviewer',
        approval_status: 'PENDING_APPROVAL'
      }]];
    }
    return [{ affectedRows: 1 }];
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

    // ADMIN allowed (200)
    const resAdmin = createMockRes();
    await SocialController.reviewPost(
      { user: { id: 'usr_admin', role: 'ADMIN', email: 'a@example.com' }, params: { id: 'post_1' }, body: { decision: 'APPROVED' } },
      resAdmin
    );
    assert.equal(resAdmin.statusCode, 200);
    assert.equal(resAdmin.body.approvalStatus, 'APPROVED');

    // SUPER_ADMIN allowed (200)
    const resSuper = createMockRes();
    await SocialController.reviewPost(
      { user: { id: 'usr_sa', role: 'SUPER_ADMIN', email: 'sa@example.com' }, params: { id: 'post_1' }, body: { decision: 'REJECTED', comment: 'Needs polish' } },
      resSuper
    );
    assert.equal(resSuper.statusCode, 200);
    assert.equal(resSuper.body.approvalStatus, 'REJECTED');
  } finally {
    pool.query = origQuery;
  }
});
