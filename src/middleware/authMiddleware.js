import crypto from 'crypto';
import { getPrisma } from '../db/prisma.js';
import { AuthService } from '../services/authService.js';
import { config } from '../config/index.js';
import { PlatformSettingsService } from '../services/platformSettingsService.js';

function getGuestSigningSecret() {
  return (process.env.JWT_SECRET || config.auth?.jwtSecret || '').trim();
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) cookies[k] = decodeURIComponent(v);
    }
  }
  return cookies;
}

function signGuestId(guestId) {
  const secret = getGuestSigningSecret();
  const sig = crypto.createHmac('sha256', secret).update(`guest:${guestId}`).digest('base64url');
  return `${guestId}.${sig}`;
}

function verifySignedGuestToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const guestId = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  if (!/^guest_[a-f0-9]{16,32}$/.test(guestId) || !sigB64) return null;

  const secret = getGuestSigningSecret();
  if (!secret) return null;

  const expectedDigest = crypto.createHmac('sha256', secret).update(`guest:${guestId}`).digest();
  let providedDigest;
  try {
    providedDigest = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }
  if (
    providedDigest.length !== expectedDigest.length ||
    providedDigest.toString('base64url') !== sigB64 ||
    !crypto.timingSafeEqual(providedDigest, expectedDigest)
  ) {
    return null;
  }
  return guestId;
}

/**
 * Authentication & Session Isolation Middleware
 *
 * - If Bearer Token is provided: Validates JWT + authoritative DB user role (isGuest: false).
 * - Invalid/expired Bearer tokens return 401 and never fall back to guest mode.
 * - If unauthenticated: Assigns an isolated, server-signed guest_<id> session (never trusts X-User-Id).
 */
export async function authMiddleware(req, res, next) {
  // 1. Check Authorization Header (Registered Logged-in User)
  const authHeader = req.headers['authorization'];
  if (authHeader !== undefined) {
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        error: 'Invalid Authorization header format.'
      });
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'Authentication token is missing.'
      });
    }

    let decoded = null;
    try {
      decoded = AuthService.verifyToken(token);
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: err.message || 'Authentication configuration error.'
      });
    }

    if (decoded && decoded.id) {
      let userRow = null;
      try {
        const prisma = getPrisma();
        const userFound = await prisma.users.findUnique({
          where: { id: decoded.id },
          select: { id: true, role: true, plan_badge: true, token_version: true }
        });
        if (!userFound) {
          return res.status(401).json({
            success: false,
            error: 'User account no longer exists. Please sign in again.'
          });
        }
        const currentTokenVersion = Number(userFound.token_version ?? 0);
        const tokenVersion = typeof decoded.tokenVersion === 'number' ? decoded.tokenVersion : 0;
        if (tokenVersion !== currentTokenVersion) {
          return res.status(401).json({
            success: false,
            code: 'TOKEN_REVOKED',
            error: 'Session has been revoked. Please sign in again.'
          });
        }
        userRow = userFound;
      } catch (err) {
        console.error('[AuthMiddleware] Database verification failed:', err.message);
        return res.status(503).json({
          success: false,
          error: 'Authentication verification temporarily unavailable. Please try again.'
        });
      }

      if (AuthService.isSuspended(userRow)) {
        return res.status(403).json({
          success: false,
          error: 'Your account has been suspended. Please contact an administrator.'
        });
      }

      const settings = await PlatformSettingsService.getSettings();
      const timeoutMinutes = Number(settings.session_timeout_minutes) || 120;
      if (timeoutMinutes > 0 && typeof decoded.iat === 'number') {
        const iatMs = decoded.iat > 1e12 ? decoded.iat : decoded.iat * 1000;
        if (Date.now() - iatMs > timeoutMinutes * 60 * 1000) {
          return res.status(401).json({
            success: false,
            code: 'SESSION_TIMEOUT',
            error: 'Session has expired due to platform timeout policy. Please sign in again.'
          });
        }
      }

      const role = AuthService.normalizeRole(userRow.role);

      req.user = {
        id: decoded.id,
        name: decoded.name || 'User',
        email: decoded.email,
        role,
        isGuest: false
      };
      return next();
    }

    // Invalid, expired, or manipulated Bearer token must NOT silently become a guest session
    return res.status(401).json({
      success: false,
      error: 'Invalid or expired authentication token.'
    });
  }

  // 2. Unauthenticated Visitor / Guest Mode (Isolated Server-Issued Guest Session)
  // Never trust client-supplied X-User-Id headers to prevent registered-user impersonation.
  const cookies = parseCookies(req.headers['cookie']);
  const candidateGuestToken = cookies.zunme_guest_sid || req.headers['x-guest-session'];
  let guestUserId = verifySignedGuestToken(candidateGuestToken);

  if (!guestUserId) {
    guestUserId = `guest_${crypto.randomBytes(12).toString('hex')}`;
    const signedGuestToken = signGuestId(guestUserId);
    res.setHeader(
      'Set-Cookie',
      `zunme_guest_sid=${encodeURIComponent(signedGuestToken)}; Path=/; HttpOnly; SameSite=Lax`
    );
    res.setHeader('X-Guest-Session', signedGuestToken);
  }

  req.user = {
    id: guestUserId,
    name: 'Guest',
    email: `${guestUserId}@guest.local`,
    role: 'USER',
    isGuest: true
  };

  try {
    const prisma = getPrisma();
    await prisma.users.upsert({
      where: { id: guestUserId },
      update: {},
      create: {
        id: guestUserId,
        name: 'Guest',
        email: req.user.email,
        avatar_initials: 'GU',
        plan_badge: 'Guest',
        role: 'USER'
      }
    });
  } catch {
    // Non-blocking
  }

  next();
}

/**
 * Require valid JWT authentication (Strictly non-guest).
 */
export function requireAuth(req, res, next) {
  if (!req.user || req.user.isGuest) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Please sign in with valid credentials.'
    });
  }
  next();
}

/**
 * Require specific role(s) for access (Authorization / RBAC).
 * Super Admin always has full access.
 */
export function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || req.user.isGuest) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required. Please sign in to perform this action.'
      });
    }

    const userRole = (req.user.role || 'USER').toUpperCase();
    const normalizedAllowed = allowedRoles.map((r) => r.toUpperCase());

    // SUPER_ADMIN has master access to all protected resources
    if (userRole === 'SUPER_ADMIN' || normalizedAllowed.includes(userRole)) {
      return next();
    }

    return res.status(403).json({
      success: false,
      error: `Access Denied: You do not have permission to perform this action. Required role: [${allowedRoles.join(', ')}]. Current role: ${userRole}.`
    });
  };
}
