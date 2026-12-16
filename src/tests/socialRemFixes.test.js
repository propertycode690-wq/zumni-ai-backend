// REM-02 regression tests: dedicated token key enforcement + reminder atomicity.
// SAFETY: no database or network (mock pool, dummy DATABASE_URL).
process.env.DATABASE_URL = 'mysql://nobody:nopass@127.0.0.1:1/none_test_only';
process.env.JWT_SECRET = 'jwt-secret-that-must-never-be-used-for-oauth-tokens-0123456789';
delete process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';

const crypto = await import('../services/social/tokenCrypto.js');
const sched = await import('../services/social/socialSchedulerService.js');

const KEY = 'dedicated-test-key-0123456789abcdef-XYZ';
let savedKey;
afterEach(() => {
  if (savedKey === undefined) delete process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
  else process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = savedKey;
});
savedKey = undefined;

/* ------------------------------ dedicated key, no JWT_SECRET fallback ------------------------------ */

test('without SOCIAL_TOKEN_ENCRYPTION_KEY, JWT_SECRET is NOT used: encrypt and decrypt refuse with TOKEN_KEY_MISSING', () => {
  delete process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
  assert.equal(crypto.getTokenKeySource(), 'missing');
  assert.equal(crypto.isTokenKeyConfigured(), false);
  assert.throws(() => crypto.encryptToken('secret-token-value'), (e) => e.code === 'TOKEN_KEY_MISSING' && !/jwt/i.test(e.message));
  assert.throws(() => crypto.decryptToken('aaaa:bbbb:cccc'), { code: 'TOKEN_KEY_MISSING' });
});

test('a key shorter than 32 characters is rejected (treated as missing)', () => {
  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = 'short-key-1234567';
  assert.equal(crypto.getTokenKeySource(), 'missing');
  assert.throws(() => crypto.encryptToken('abc-token'), { code: 'TOKEN_KEY_MISSING' });
  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = '   '.padEnd(40, ' ');
  assert.equal(crypto.getTokenKeySource(), 'missing', 'whitespace-only is not a key');
});

test('a dedicated key round-trips, and a token cannot be decrypted with a different key or with JWT_SECRET', () => {
  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = KEY;
  assert.equal(crypto.getTokenKeySource(), 'dedicated');
  const enc = crypto.encryptToken('abc-token');
  assert.equal(crypto.decryptToken(enc), 'abc-token');
  assert.equal(crypto.decryptToken(`v1:${enc}`), 'abc-token');

  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = `${KEY}-rotated`;
  assert.throws(() => crypto.decryptToken(enc), 'a different key must not decrypt');

  // A token produced with a key derived from JWT_SECRET (the old fallback) is NOT readable any more: such accounts must reconnect.
  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = KEY;
  const jwtKey = nodeCrypto.createHash('sha256').update(process.env.JWT_SECRET).digest();
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', jwtKey, iv);
  const body = Buffer.concat([cipher.update('legacy-token', 'utf8'), cipher.final()]);
  const legacyPayload = `${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body.toString('base64')}`;
  assert.throws(() => crypto.decryptToken(legacyPayload), 'tokens encrypted with the old JWT_SECRET key are not decryptable');
});

test('key state is reported by category only and never contains key material', () => {
  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = KEY;
  assert.ok(!JSON.stringify([crypto.getTokenKeySource(), crypto.isTokenKeyConfigured()]).includes(KEY));
  delete process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
  try { crypto.encryptToken('x'); } catch (e) { assert.ok(!String(e.message).includes(process.env.JWT_SECRET)); }
});

test('the scheduler start-up warns (does not crash) when the dedicated key is missing', () => {
  delete process.env.SOCIAL_TOKEN_ENCRYPTION_KEY;
  const real = { si: global.setInterval, st: global.setTimeout, ci: global.clearInterval, ct: global.clearTimeout, warn: console.warn, log: console.log };
  const warns = [];
  const live = new Set();
  global.setInterval = () => { const h = {}; live.add(h); return h; };
  global.setTimeout = () => { const h = {}; live.add(h); return h; };
  global.clearInterval = (h) => live.delete(h);
  global.clearTimeout = (h) => live.delete(h);
  console.warn = (...a) => warns.push(a.join(' '));
  console.log = () => {};
  try {
    assert.doesNotThrow(() => sched.startSocialScheduler());
    assert.ok(warns.some((w) => /SOCIAL_TOKEN_ENCRYPTION_KEY/.test(w) && !w.includes(process.env.JWT_SECRET)));
    sched.stopSocialScheduler();
  } finally {
    global.setInterval = real.si; global.setTimeout = real.st; global.clearInterval = real.ci; global.clearTimeout = real.ct;
    console.warn = real.warn; console.log = real.log;
  }
});

/* ------------------------------ reminder atomicity ------------------------------ */

function reminderPool({ failNotification = false } = {}) {
  const db = { failNotification, reminders: new Map(), notifications: new Map(), log: [] };
  db.query = async (sql, params = []) => {
    const t = String(sql).replace(/\s+/g, ' ').trim();
    db.log.push(t);
    if (t.startsWith('INSERT IGNORE INTO social_reminders')) {
      const [id, post_id, , type, scheduled] = params;
      const dup = [...db.reminders.values()].some((r) => r.post_id === post_id && r.type === type && r.scheduled === scheduled);
      if (dup) return [{ affectedRows: 0 }];
      db.reminders.set(id, { id, post_id, type, scheduled });
      return [{ affectedRows: 1 }];
    }
    if (t.startsWith('INSERT INTO social_notifications')) {
      if (db.failNotification) throw new Error('notification insert failed');
      db.notifications.set(params[0], { id: params[0] });
      return [{ affectedRows: 1 }];
    }
    if (t.startsWith('UPDATE social_reminders SET notification_id')) return [{ affectedRows: 1 }];
    if (t.startsWith('DELETE FROM social_notifications')) { db.notifications.delete(params[0]); return [{ affectedRows: 1 }]; }
    if (t.startsWith('DELETE FROM social_reminders')) { db.reminders.delete(params[0]); return [{ affectedRows: 1 }]; }
    throw new Error(`unhandled SQL ${t.slice(0, 60)}`);
  };
  return db;
}
const args = { postId: 'p1', userId: 'u1', reminderType: 'DUE_TIME', scheduledForUtcStr: '2030-01-01 10:00:00', notifType: 'SCHEDULE_DUE_MANUAL', title: 't', message: 'm' };

test('reminder: success creates exactly one reminder and one notification; a duplicate tick is a no-op', async () => {
  const db = reminderPool();
  assert.equal(await sched.tryInsertReminderAndNotify(db, args), true);
  assert.equal(await sched.tryInsertReminderAndNotify(db, args), false);
  assert.equal(db.reminders.size, 1);
  assert.equal(db.notifications.size, 1);
});

test('reminder: if the notification cannot be written, the reminder row is rolled back so the next tick retries (not lost forever)', async () => {
  const db = reminderPool({ failNotification: true });
  await assert.rejects(sched.tryInsertReminderAndNotify(db, args), /notification insert failed/);
  assert.equal(db.reminders.size, 0, 'no orphan dedupe row left behind');
  // recovery: the notification path works on the next tick and the SAME reminder is now delivered
  db.failNotification = false;
  assert.equal(await sched.tryInsertReminderAndNotify(db, args), true);
  assert.equal(db.reminders.size, 1);
  assert.equal(db.notifications.size, 1);
});
