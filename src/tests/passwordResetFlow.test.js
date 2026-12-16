import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthController } from '../controllers/authController.js';
import { AuthService } from '../services/authService.js';
import { EmailService } from '../services/emailService.js';
import { apiRouter } from '../routes/apiRouter.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    }
  };
}

function createFakePool(state) {
  return {
    async query(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();

      if (normalized.startsWith('SELECT id, name, email, plan_badge FROM users WHERE LOWER(email) = ?')) {
        const found = [...state.users.values()].find((u) => u.email.toLowerCase() === params[0]);
        return [found ? [{ ...found }] : [], []];
      }

      if (normalized.startsWith('SELECT id, email, plan_badge FROM users WHERE id = ?')) {
        const found = state.users.get(params[0]);
        return [found ? [{ ...found }] : [], []];
      }

      if (normalized.startsWith('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL')) {
        for (const t of state.tokens.values()) {
          if (t.user_id === params[0] && !t.used_at) t.used_at = new Date();
        }
        return [{ affectedRows: 1 }, []];
      }

      if (normalized.startsWith('INSERT INTO password_reset_tokens')) {
        const [id, user_id, token_hash, expires_at, requested_ip] = params;
        state.tokens.set(token_hash, { id, user_id, token_hash, expires_at, used_at: null, requested_ip });
        return [{ affectedRows: 1 }, []];
      }

      if (normalized.startsWith('SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ?')) {
        const rec = state.tokens.get(params[0]);
        return [rec ? [{ ...rec }] : [], []];
      }

      if (normalized.startsWith('UPDATE users SET password_hash = ? WHERE id = ?')) {
        const [hash, id] = params;
        const u = state.users.get(id);
        if (u) u.password_hash = hash;
        return [{ affectedRows: u ? 1 : 0 }, []];
      }

      if (normalized.startsWith('INSERT INTO software_integration_audit_logs')) {
        state.auditLogs.push({ id: params[0], user: params[1], details: JSON.parse(params[2]) });
        return [{ affectedRows: 1 }, []];
      }

      throw new Error(`Unexpected SQL in mock: ${normalized}`);
    }
  };
}

test('Password Reset Email Flow Suite', async (t) => {
  await t.test('1. Returns 503 honestly when SMTP is not configured', async (st) => {
    st.mock.method(EmailService, 'isConfigured', () => false);
    AuthController._resetRateBuckets = new Map();

    const res = createMockRes();
    await AuthController.forgotPassword({ body: { email: 'user@zunme.ai' }, ip: '127.0.0.1' }, res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.code, 'EMAIL_SERVICE_UNCONFIGURED');
  });

  await t.test('2. Full flow: request reset -> SHA-256 token stored -> email sent -> verify -> reset password -> single-use enforced', async (st) => {
    const state = {
      users: new Map([
        [
          'usr_1',
          {
            id: 'usr_1',
            name: 'Anmol User',
            email: 'anmol@zunme.ai',
            plan_badge: 'Pro Member',
            password_hash: AuthService.hashPassword('OldPassword123')
          }
        ]
      ]),
      tokens: new Map(),
      auditLogs: []
    };

    const sentEmails = [];
    st.mock.method(AuthService, '_getPool', () => createFakePool(state));
    st.mock.method(EmailService, 'isConfigured', () => true);
    st.mock.method(EmailService, 'sendPasswordResetEmail', async (payload) => {
      sentEmails.push(payload);
    });
    AuthController._resetRateBuckets = new Map();

    // Unknown email still returns generic 200 and sends NO email (anti-enumeration)
    const unknownRes = createMockRes();
    await AuthController.forgotPassword({ body: { email: 'nobody@zunme.ai' }, ip: '127.0.0.1' }, unknownRes);
    assert.equal(unknownRes.statusCode, 200);
    assert.equal(sentEmails.length, 0);

    // Known user -> sends email with raw token, DB stores only SHA-256 hash
    const knownRes = createMockRes();
    await AuthController.forgotPassword({ body: { email: 'anmol@zunme.ai' }, ip: '127.0.0.1' }, knownRes);
    assert.equal(knownRes.statusCode, 200);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'anmol@zunme.ai');

    const url = new URL(sentEmails[0].resetUrl);
    const rawToken = url.searchParams.get('token');
    assert.ok(rawToken && rawToken.length >= 32);
    assert.equal(state.tokens.has(rawToken), false, 'Raw token must NEVER be stored directly in DB');
    assert.equal(state.tokens.size, 1);

    // Verify token endpoint returns valid=true
    const verifyOk = createMockRes();
    await AuthController.verifyResetToken({ query: { token: rawToken } }, verifyOk);
    assert.equal(verifyOk.statusCode, 200);
    assert.equal(verifyOk.body.valid, true);

    // Complete password reset
    const resetRes = createMockRes();
    await AuthController.resetPassword(
      { body: { token: rawToken, newPassword: 'BrandNewPassword99!' }, ip: '127.0.0.1' },
      resetRes
    );
    assert.equal(resetRes.statusCode, 200);
    assert.equal(resetRes.body.success, true);
    assert.equal(AuthService.verifyPassword('BrandNewPassword99!', state.users.get('usr_1').password_hash), true);
    assert.equal(state.auditLogs.length, 1);

    // Reusing the same token must fail with 400
    const verifyUsed = createMockRes();
    await AuthController.verifyResetToken({ query: { token: rawToken } }, verifyUsed);
    assert.equal(verifyUsed.body.valid, false);

    const reuseRes = createMockRes();
    await AuthController.resetPassword(
      { body: { token: rawToken, newPassword: 'AnotherPassword1!' }, ip: '127.0.0.1' },
      reuseRes
    );
    assert.equal(reuseRes.statusCode, 400);
  });

  await t.test('3. Express apiRouter mounts all 3 public password reset routes', () => {
    const routes = [
      { method: 'post', path: '/auth/forgot-password' },
      { method: 'get', path: '/auth/reset-password/verify' },
      { method: 'post', path: '/auth/reset-password' }
    ];
    for (const r of routes) {
      const layer = apiRouter.stack.find(
        (l) => l.route && l.route.path === r.path && l.route.methods[r.method]
      );
      assert.ok(layer, `Expected public route ${r.method.toUpperCase()} ${r.path} to be mounted`);
    }
  });
});
