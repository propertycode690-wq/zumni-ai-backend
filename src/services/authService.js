import crypto from 'crypto';
import { getPrisma, getPrismaPool as getPool } from '../db/prisma.js';
import { config } from '../config/index.js';
import { EmailService } from './emailService.js';

function getJwtSecret() {
  const secret = (process.env.JWT_SECRET || config.auth?.jwtSecret || '').trim();
  if (!secret || secret.length < 32) {
    throw new Error('JWT_SECRET is not configured or is shorter than 32 characters.');
  }
  return secret;
}

export class AuthService {
  /**
   * Hash a plain-text password using native scrypt with a unique random salt.
   */
  static hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${hash}`;
  }

  /**
   * Securely verify a plain-text password against a stored salt:hash string.
   */
  static verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) return false;
    const [salt, key] = storedHash.split(':');
    const keyBuffer = Buffer.from(key, 'hex');
    const derivedKey = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
  }

  static normalizeRole(role) {
    const upper = typeof role === 'string' ? role.trim().toUpperCase() : 'USER';
    return ['USER', 'ADMIN', 'SUPER_ADMIN'].includes(upper) ? upper : 'USER';
  }

  /**
   * Check whether a plan_badge value represents a suspended account (case-insensitive).
   */
  static isSuspendedBadge(planBadge) {
    return typeof planBadge === 'string' && planBadge.trim().toLowerCase() === 'suspended';
  }

  /**
   * Check whether a user record is currently suspended.
   */
  static isSuspended(user) {
    return this.isSuspendedBadge(user?.plan_badge);
  }

  /**
   * Generate a signed base64url authentication token (HMAC-SHA256).
   */
  static generateToken(user) {
    const secret = getJwtSecret();
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const role = this.normalizeRole(user.role);
    const now = Date.now();
    const payload = Buffer.from(
      JSON.stringify({
        sub: user.id,
        id: user.id,
        email: user.email,
        name: user.name,
        role,
        tokenVersion: Number(user.token_version ?? 0),
        iat: now,
        exp: now + 30 * 24 * 60 * 60 * 1000 // 30 days validity
      })
    ).toString('base64url');

    const signature = crypto
      .createHmac('sha256', secret)
      .update(`${header}.${payload}`)
      .digest('base64url');

    return `${header}.${payload}.${signature}`;
  }

  /**
   * Increment token_version for a user to immediately revoke all existing JWTs.
   */
  static async revokeAllSessions(userId) {
    const prisma = getPrisma();
    const updated = await prisma.users.update({
      where: { id: userId },
      data: { token_version: { increment: 1 } },
      select: { id: true, token_version: true }
    });
    return updated;
  }

  /**
   * Verify and decode a token. Returns null if invalid, malformed, unsupported alg, or expired.
   */
  static verifyToken(tokenStr) {
    if (!tokenStr || typeof tokenStr !== 'string') return null;
    const parts = tokenStr.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, signatureB64] = parts;
    if (!headerB64 || !payloadB64 || !signatureB64) return null;

    let header;
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    } catch {
      return null;
    }

    if (!header || typeof header !== 'object' || header.alg !== 'HS256' || header.typ !== 'JWT') {
      return null;
    }

    const secret = getJwtSecret();
    const expectedDigest = crypto
      .createHmac('sha256', secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();

    let providedDigest;
    try {
      providedDigest = Buffer.from(signatureB64, 'base64url');
    } catch {
      return null;
    }

    if (
      providedDigest.length !== expectedDigest.length ||
      providedDigest.toString('base64url') !== signatureB64 ||
      !crypto.timingSafeEqual(providedDigest, expectedDigest)
    ) {
      return null;
    }

    try {
      const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      if (
        !decoded ||
        typeof decoded !== 'object' ||
        typeof decoded.id !== 'string' ||
        !decoded.id.trim() ||
        typeof decoded.email !== 'string' ||
        !decoded.email.trim() ||
        typeof decoded.exp !== 'number' ||
        !Number.isFinite(decoded.exp)
      ) {
        return null;
      }
      if (Date.now() >= decoded.exp) {
        return null; // Expired
      }
      return decoded;
    } catch {
      return null;
    }
  }

  /**
   * Register a new user account.
   */
  static async register({ name, email, password }) {
    if (!email || !email.includes('@')) {
      throw new Error('Please provide a valid email address.');
    }
    if (!password || password.length < 6) {
      throw new Error('Password must be at least 6 characters long.');
    }
    const cleanName = (name || email.split('@')[0]).trim();

    const prisma = getPrisma();

    // Check if email already registered
    const existing = await prisma.users.findUnique({
      where: { email: email.toLowerCase().trim() },
      select: { id: true }
    });
    if (existing) {
      throw new Error('An account with this email address already exists. Please log in.');
    }

    // Compute initials (e.g. "Rohit Sharma" -> "RS", "Rohit" -> "RO")
    const words = cleanName.split(/\s+/).filter(Boolean);
    let initials = 'AM';
    if (words.length >= 2) {
      initials = (words[0][0] + words[1][0]).toUpperCase();
    } else if (words.length === 1 && words[0].length >= 2) {
      initials = words[0].slice(0, 2).toUpperCase();
    } else if (words.length === 1) {
      initials = words[0][0].toUpperCase() + 'I';
    }

    const userId = `user_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const passwordHash = this.hashPassword(password);
    const cleanEmail = email.toLowerCase().trim();

    await prisma.users.create({
      data: {
        id: userId,
        name: cleanName,
        email: cleanEmail,
        password_hash: passwordHash,
        avatar_initials: initials,
        plan_badge: 'Pro Member',
        role: 'USER'
      }
    });

    const user = {
      id: userId,
      name: cleanName,
      email: cleanEmail,
      role: 'USER',
      avatar_initials: initials,
      plan_badge: 'Pro Member'
    };

    const token = this.generateToken(user);
    return { user, token };
  }

  /**
   * Log in an existing user with email and password.
   */
  static async login({ email, password }) {
    if (!email || !password) {
      throw new Error('Please enter both email and password.');
    }

    const prisma = getPrisma();
    const cleanEmail = email.toLowerCase().trim();

    const rows = await prisma.users.findMany({
      where: {
        OR: [{ email: cleanEmail }, { name: email.trim() }]
      },
      select: {
        id: true,
        name: true,
        email: true,
        password_hash: true,
        avatar_initials: true,
        plan_badge: true,
        role: true,
        created_at: true
      }
    });

    if (!rows || rows.length === 0) {
      throw new Error('No account found with this email or username.');
    }

    const userRow =
      rows.find((r) => (r.email || '').toLowerCase() === cleanEmail) || rows[0];

    if (!userRow.password_hash) {
      throw new Error('This account does not have a password set. Please register or contact support.');
    }

    const isValid = this.verifyPassword(password, userRow.password_hash);
    if (!isValid) {
      throw new Error('Incorrect password. Please try again.');
    }

    if (this.isSuspended(userRow)) {
      const err = new Error('Your account has been suspended. Please contact an administrator.');
      err.statusCode = 403;
      throw err;
    }

    const role = this.normalizeRole(userRow.role);

    const user = {
      id: userRow.id,
      name: userRow.name,
      email: userRow.email,
      role,
      avatar_initials: userRow.avatar_initials || 'KU',
      plan_badge: userRow.plan_badge || 'Pro Member'
    };

    const token = this.generateToken(user);
    return { user, token };
  }

  /**
   * Fetch user details by ID.
   */
  static async getUserById(userId) {
    const prisma = getPrisma();
    return prisma.users.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        avatar_initials: true,
        plan_badge: true,
        role: true,
        created_at: true
      }
    });
  }

  static computeInitials(name) {
    const words = (name || '').trim().split(/\s+/).filter(Boolean);
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
    if (words.length === 1 && words[0].length >= 2) return words[0].slice(0, 2).toUpperCase();
    if (words.length === 1) return words[0][0].toUpperCase() + 'I';
    return 'KU';
  }

  /**
   * Update authenticated user's display name in MySQL.
   */
  static async updateProfile(userId, { name }) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName || cleanName.length > 100) {
      throw new Error('Full name must be between 1 and 100 characters.');
    }
    const initials = this.computeInitials(cleanName);
    const prisma = getPrisma();
    const updated = await prisma.users
      .update({
        where: { id: userId },
        data: { name: cleanName, avatar_initials: initials },
        select: {
          id: true,
          name: true,
          email: true,
          avatar_initials: true,
          plan_badge: true,
          role: true,
          created_at: true
        }
      })
      .catch((err) => {
        if (err?.code === 'P2025') return null;
        throw err;
      });
    if (!updated) {
      throw new Error('User account not found.');
    }
    return {
      ...updated,
      role: this.normalizeRole(updated.role)
    };
  }

  /**
   * Change password for an authenticated user with an existing password_hash.
   */
  static async changePassword(userId, { currentPassword, newPassword }) {
    if (!currentPassword || typeof currentPassword !== 'string') {
      throw new Error('Current password is required.');
    }
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters long.');
    }
    const prisma = getPrisma();
    const userRow = await prisma.users.findUnique({
      where: { id: userId },
      select: { id: true, password_hash: true }
    });
    if (!userRow) {
      throw new Error('User account not found.');
    }
    if (!userRow.password_hash) {
      throw new Error('Password changes are not supported for passwordless demo accounts.');
    }
    if (!this.verifyPassword(currentPassword, userRow.password_hash)) {
      throw new Error('Current password is incorrect.');
    }
    const nextHash = this.hashPassword(newPassword);
    await prisma.users.update({
      where: { id: userId },
      data: { password_hash: nextHash }
    });
    return { success: true, message: 'Password updated successfully.' };
  }

  static _getPool() {
    return getPool();
  }

  static _hashResetToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
  }

  /**
   * Request a password reset email with a single-use 30-minute SHA-256 hashed token.
   */
  static async requestPasswordReset({ email, ip = '127.0.0.1' }) {
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      const err = new Error('Please enter a valid email address.');
      err.statusCode = 400;
      throw err;
    }

    if (!EmailService.isConfigured()) {
      const err = new Error('Password recovery email service (SMTP) is not configured on this server.');
      err.statusCode = 503;
      err.code = 'EMAIL_SERVICE_UNCONFIGURED';
      throw err;
    }

    const genericResponse = {
      success: true,
      message: 'If an active account exists for that email, a password reset link has been sent.'
    };

    const pool = AuthService._getPool();
    const [userRows] = await pool.query(
      'SELECT id, name, email, plan_badge FROM users WHERE LOWER(email) = ? LIMIT 1',
      [cleanEmail]
    );

    if (!userRows || userRows.length === 0) {
      return genericResponse;
    }

    const userRow = userRows[0];
    if (AuthService.isSuspended(userRow)) {
      return genericResponse;
    }

    const expiresMinutes = 30;
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = AuthService._hashResetToken(rawToken);
    const tokenId = `prt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const expiresAt = new Date(Date.now() + expiresMinutes * 60 * 1000);

    // Invalidate any previously issued unused tokens for this user
    await pool.query(
      'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
      [userRow.id]
    );

    await pool.query(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, requested_ip)
       VALUES (?, ?, ?, ?, ?)`,
      [tokenId, userRow.id, tokenHash, expiresAt, String(ip || '127.0.0.1').slice(0, 64)]
    );

    const resetUrl = `${EmailService.getFrontendBaseUrl()}/reset-password?token=${encodeURIComponent(rawToken)}`;
    await EmailService.sendPasswordResetEmail({
      to: userRow.email,
      name: userRow.name,
      resetUrl,
      expiresMinutes
    });

    return genericResponse;
  }

  /**
   * Verify whether a password reset token is currently valid, unused, and unexpired.
   */
  static async verifyPasswordResetToken(rawToken) {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token || token.length < 16) {
      return { success: true, valid: false };
    }

    const tokenHash = AuthService._hashResetToken(token);
    const pool = AuthService._getPool();
    const [rows] = await pool.query(
      `SELECT id, user_id, expires_at, used_at
       FROM password_reset_tokens
       WHERE token_hash = ?
       LIMIT 1`,
      [tokenHash]
    );

    if (!rows || rows.length === 0) {
      return { success: true, valid: false };
    }

    const record = rows[0];
    const isUnused = !record.used_at;
    const isUnexpired = new Date(record.expires_at).getTime() > Date.now();
    return { success: true, valid: isUnused && isUnexpired };
  }

  /**
   * Complete a password reset using a valid single-use reset token.
   */
  static async resetPassword({ token, newPassword, ip = '127.0.0.1' }) {
    const cleanToken = typeof token === 'string' ? token.trim() : '';
    if (!cleanToken || cleanToken.length < 16) {
      const err = new Error('Reset link is invalid or expired.');
      err.statusCode = 400;
      throw err;
    }

    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      const err = new Error('New password must be at least 6 characters long.');
      err.statusCode = 400;
      throw err;
    }

    const tokenHash = AuthService._hashResetToken(cleanToken);
    const pool = AuthService._getPool();
    const [tokenRows] = await pool.query(
      `SELECT id, user_id, expires_at, used_at
       FROM password_reset_tokens
       WHERE token_hash = ?
       LIMIT 1`,
      [tokenHash]
    );

    if (!tokenRows || tokenRows.length === 0) {
      const err = new Error('Reset link is invalid or expired.');
      err.statusCode = 400;
      throw err;
    }

    const tokenRecord = tokenRows[0];
    if (tokenRecord.used_at || new Date(tokenRecord.expires_at).getTime() <= Date.now()) {
      const err = new Error('Reset link is invalid or has expired. Please request a new one.');
      err.statusCode = 400;
      throw err;
    }

    const [userRows] = await pool.query(
      'SELECT id, email, plan_badge FROM users WHERE id = ? LIMIT 1',
      [tokenRecord.user_id]
    );
    if (!userRows || userRows.length === 0) {
      const err = new Error('User account not found.');
      err.statusCode = 404;
      throw err;
    }

    if (AuthService.isSuspended(userRows[0])) {
      const err = new Error('Your account has been suspended. Please contact an administrator.');
      err.statusCode = 403;
      throw err;
    }

    const nextHash = AuthService.hashPassword(newPassword);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [nextHash, userRows[0].id]);
    await pool.query(
      'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
      [userRows[0].id]
    );

    try {
      const logId = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await pool.query(
        `INSERT INTO software_integration_audit_logs
         (id, software_id, tenant_id, user_id, event_type, details, ip_address)
         VALUES (?, 'platform-auth', 'default', ?, 'PASSWORD_RESET_COMPLETED', ?, ?)`,
        [
          logId,
          userRows[0].email || userRows[0].id,
          JSON.stringify({ userId: userRows[0].id }),
          String(ip || '127.0.0.1').slice(0, 64)
        ]
      );
    } catch {}

    return {
      success: true,
      message: 'Password updated successfully. You can now sign in with your new password.'
    };
  }
}

