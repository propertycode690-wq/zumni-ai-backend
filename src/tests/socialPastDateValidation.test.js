import test from 'node:test';
import assert from 'node:assert/strict';

import { SocialController } from '../controllers/socialController.js';
import { getPrisma } from '../db/prisma.js';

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

test('SocialController: rejects past scheduled datetime in createPost, updatePost, and reschedulePost with 400', async () => {
  const prisma = getPrisma();
  const origQueryRaw = prisma.$queryRawUnsafe.bind(prisma);
  const origExecRaw = prisma.$executeRawUnsafe.bind(prisma);

  prisma.$queryRawUnsafe = async (sql) => {
    const s = String(sql);
    if (s.includes('SELECT timezone FROM social_user_settings')) {
      return [{ timezone: 'Asia/Kolkata' }];
    }
    if (s.includes('SELECT team_role FROM social_team_members')) {
      return [{ team_role: 'CREATOR' }];
    }
    if (s.includes('SELECT * FROM social_posts WHERE id = ?')) {
      return [{
        id: 'post_past_1',
        user_id: 'usr_1',
        assigned_creator_id: 'usr_1',
        status: 'SCHEDULED',
        approval_status: 'DRAFT',
        scheduled_date: '2026-12-20',
        scheduled_time: '10:00',
        timezone: 'UTC'
      }];
    }
    return [];
  };
  prisma.$executeRawUnsafe = async () => 1;

  try {
    // Past date in createPost -> 400
    const resCreate = createMockRes();
    await SocialController.createPost({
      user: { id: 'usr_1' },
      body: {
        title: 'Past post',
        content: 'Body',
        platforms: ['linkedin'],
        scheduledDate: '2020-01-01',
        scheduledTime: '10:00',
        status: 'SCHEDULED'
      }
    }, resCreate);
    assert.equal(resCreate.statusCode, 400);
    assert.match(resCreate.body.error, /past/i);

    // Past date in updatePost -> 400
    const resUpdate = createMockRes();
    await SocialController.updatePost({
      user: { id: 'usr_1' },
      params: { id: 'post_past_1' },
      body: { scheduledDate: '2020-01-01', scheduledTime: '10:00', status: 'SCHEDULED' }
    }, resUpdate);
    assert.equal(resUpdate.statusCode, 400);
    assert.match(resUpdate.body.error, /past/i);

    // Past date in reschedulePost -> 400
    const resResched = createMockRes();
    await SocialController.reschedulePost({
      user: { id: 'usr_1', isGuest: false },
      params: { id: 'post_past_1' },
      body: { scheduledDate: '2020-01-01', scheduledTime: '10:00' }
    }, resResched);
    assert.equal(resResched.statusCode, 400);
    assert.match(resResched.body.error, /past/i);

    // Future date in createPost -> 201
    const resFuture = createMockRes();
    await SocialController.createPost({
      user: { id: 'usr_1' },
      body: {
        title: 'Future post',
        content: 'Body',
        platforms: ['linkedin'],
        scheduledDate: '2099-12-31',
        scheduledTime: '12:00',
        status: 'SCHEDULED'
      }
    }, resFuture);
    assert.equal(resFuture.statusCode, 201);
  } finally {
    prisma.$queryRawUnsafe = origQueryRaw;
    prisma.$executeRawUnsafe = origExecRaw;
  }
});
