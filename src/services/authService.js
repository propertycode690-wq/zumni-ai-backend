import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';
import { config } from '../config/index.js';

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
}

