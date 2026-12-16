import { AuthService } from '../services/authService.js';
import { PlatformSettingsService } from '../services/platformSettingsService.js';
import { getPrisma } from '../db/prisma.js';
import { config } from '../config/index.js';

export class AuthController {
  /**
   * POST /api/auth/register
   * Body: { name, email, password }
   */
  static async register(req, res) {
    try {
      const settings = await PlatformSettingsService.getSettings();
      if (settings.maintenance_mode) {
        return res.status(503).json({
          success: false,
          code: 'PLATFORM_MAINTENANCE',
          error: 'Platform is currently undergoing scheduled maintenance. Please try again later.'
        });
      }
      const { name, email, password } = req.body;
      const result = await AuthService.register({ name, email, password });
      return res.status(201).json({
        success: true,
        message: 'Account created successfully!',
        ...result
      });
    } catch (err) {
      return res.status(400).json({
        success: false,
        error: err.message || 'Registration failed.'
      });
    }
  }

  /**
   * POST /api/auth/login
   * Body: { email, password }
   */
  static async login(req, res) {
    try {
      const { email, password } = req.body;
      const result = await AuthService.login({ email, password });
      const settings = await PlatformSettingsService.getSettings();
      if (settings.maintenance_mode && String(result.user?.role || '').toUpperCase() !== 'SUPER_ADMIN') {
        return res.status(503).json({
          success: false,
          code: 'PLATFORM_MAINTENANCE',
          error: 'Platform is currently undergoing scheduled maintenance. Please try again later.'
        });
      }
      return res.json({
        success: true,
        message: 'Logged in successfully!',
        ...result
      });
    } catch (err) {
      const statusCode = err.statusCode || 401;
      return res.status(statusCode).json({
        success: false,
        error: err.message || 'Login failed.'
      });
    }
  }

  /**
   * GET /api/auth/me
   * Requires Authorization header. Returns current logged-in user or guest info.
   */
  static async me(req, res) {
    try {
      if (!req.user || req.user.isGuest) {
        return res.json({
          success: true,
          authenticated: false,
          user: null,
          isGuest: true
        });
      }

      const user = await AuthService.getUserById(req.user.id);
      if (!user) {
        return res.status(404).json({
          success: false,
          authenticated: false,
          error: 'User account not found.'
        });
      }

      if (AuthService.isSuspended(user)) {
        return res.status(403).json({
          success: false,
          authenticated: false,
          error: 'Your account has been suspended. Please contact an administrator.'
        });
      }

      const role = AuthService.normalizeRole(user.role);

      return res.json({
        success: true,
        authenticated: true,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role,
          avatar_initials: user.avatar_initials,
          plan_badge: user.plan_badge,
          created_at: user.created_at
        },
        isGuest: false
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/auth/persona-login
   * Authenticates predefined client-demo personas via server-controlled mappings.
   * Disabled in real production or when ENABLE_DEMO_PERSONA_LOGIN is not 'true'.
   */
  static async personaLogin(req, res) {
    try {
      const currentEnv = (process.env.NODE_ENV || config.env || 'development').toLowerCase();
      const demoFlag = process.env.ENABLE_DEMO_PERSONA_LOGIN !== undefined
        ? process.env.ENABLE_DEMO_PERSONA_LOGIN === 'true'
        : Boolean(config.auth?.enableDemoPersonaLogin);

      if (currentEnv === 'production' || !demoFlag) {
        return res.status(403).json({
          success: false,
          error: 'One-click demo persona login is disabled in this environment. Please sign in with email and password.'
        });
      }

      const { persona, role } = req.body || {};
      const target = (persona || role || '').toString().trim().toLowerCase();

      // Strictly server-controlled persona -> account + role mapping (never trust client role/email/id)
      const personaMap = {
        super_admin: { email: 'superadmin@zunme.ai', role: 'SUPER_ADMIN' },
        'super admin': { email: 'superadmin@zunme.ai', role: 'SUPER_ADMIN' },
        'super admin governance': { email: 'superadmin@zunme.ai', role: 'SUPER_ADMIN' },
        admin: { email: 'admin@zunme.ai', role: 'ADMIN' },
        'admin operations hub': { email: 'admin@zunme.ai', role: 'ADMIN' },
        user: { email: 'alex.creator@zunme.ai', role: 'USER' },
        'user ai workspace': { email: 'alex.creator@zunme.ai', role: 'USER' },
        creator: { email: 'alex.creator@zunme.ai', role: 'USER' },
        ads: { email: 'ads@zunme.ai', role: 'USER' },
        'zunme ads platform': { email: 'ads@zunme.ai', role: 'USER' },
        social: { email: 'social@zunme.ai', role: 'USER' },
        'social & content scheduler': { email: 'social@zunme.ai', role: 'USER' },
        business: { email: 'business@zunme.ai', role: 'USER' },
        'business & crm hub': { email: 'business@zunme.ai', role: 'USER' }
      };

      const mappedPersona = personaMap[target];
      if (!mappedPersona) {
        return res.status(400).json({ success: false, error: 'Invalid persona identifier.' });
      }

      const prisma = getPrisma();
      const user = await prisma.users.findUnique({
        where: { email: mappedPersona.email }
      });
      if (!user) {
        return res.status(404).json({ success: false, error: 'Persona account not found in database.' });
      }
      if (AuthService.isSuspended(user)) {
        return res.status(403).json({
          success: false,
          error: 'Your account has been suspended. Please contact an administrator.'
        });
      }
      const dbRole = AuthService.normalizeRole(user.role);
      if (dbRole !== mappedPersona.role) {
        return res.status(403).json({
          success: false,
          error: 'Persona account role mismatch in database.'
        });
      }
      const assignedRole = dbRole;
      const settings = await PlatformSettingsService.getSettings();
      if (settings.maintenance_mode && assignedRole !== 'SUPER_ADMIN') {
        return res.status(503).json({
          success: false,
          code: 'PLATFORM_MAINTENANCE',
          error: 'Platform is currently undergoing scheduled maintenance. Please try again later.'
        });
      }

      const token = AuthService.generateToken({
        id: user.id,
        name: user.name,
        email: user.email,
        role: assignedRole
      });

      return res.json({
        success: true,
        message: 'Authenticated persona successfully!',
        token,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: assignedRole,
          avatar_initials: user.avatar_initials,
          plan_badge: user.plan_badge,
          created_at: user.created_at
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/auth/profile
   * Updates the authenticated user's profile name in MySQL.
   */
  static async updateProfile(req, res) {
    try {
      const { name } = req.body || {};
      const user = await AuthService.updateProfile(req.user.id, { name });
      return res.json({
        success: true,
        message: 'Profile updated successfully.',
        user
      });
    } catch (err) {
      const status = err.message === 'User account not found.' ? 404 : 400;
      return res.status(status).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/auth/change-password
   * Updates password for authenticated user with current password verification.
   */
  static async changePassword(req, res) {
    try {
      const { currentPassword, newPassword } = req.body || {};
      const result = await AuthService.changePassword(req.user.id, { currentPassword, newPassword });
      return res.json(result);
    } catch (err) {
      const status = err.message === 'Current password is incorrect.' ? 401 : 400;
      return res.status(status).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/auth/logout-all
   * Revokes all active JWT sessions for the authenticated user.
   */
  static async logoutAll(req, res) {
    try {
      await AuthService.revokeAllSessions(req.user.id);
      return res.json({
        success: true,
        message: 'All active sessions have been revoked.'
      });
    } catch (err) {
      return res.status(500).json({
        success: false,
        error: err.message || 'Failed to revoke sessions.'
      });
    }
  }

  /**
   * POST /api/auth/forgot-password
   * Body: { email }
   */
  static async forgotPassword(req, res) {
    try {
      const { email } = req.body || {};
      const ip = req.ip || '127.0.0.1';
      const now = Date.now();
      const windowMs = 15 * 60 * 1000;
      const maxAttempts = 5;
      const key = `${ip}:${String(email || '').trim().toLowerCase()}`;

      if (!AuthController._resetRateBuckets) {
        AuthController._resetRateBuckets = new Map();
      }
      const recent = (AuthController._resetRateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
      if (recent.length >= maxAttempts) {
        return res.status(429).json({
          success: false,
          error: 'Too many password reset requests. Please try again in 15 minutes.'
        });
      }
      recent.push(now);
      AuthController._resetRateBuckets.set(key, recent);

      const result = await AuthService.requestPasswordReset({ email, ip });
      return res.status(200).json(result);
    } catch (err) {
      const status = err.statusCode || 500;
      return res.status(status).json({
        success: false,
        code: err.code || undefined,
        error: err.message || 'Failed to process password reset request.'
      });
    }
  }

  /**
   * GET /api/auth/reset-password/verify?token=...
   */
  static async verifyResetToken(req, res) {
    try {
      const token = req.query?.token;
      const result = await AuthService.verifyPasswordResetToken(token);
      return res.status(200).json(result);
    } catch (err) {
      return res.status(500).json({ success: false, valid: false, error: 'Failed to verify reset token.' });
    }
  }

  /**
   * POST /api/auth/reset-password
   * Body: { token, newPassword }
   */
  static async resetPassword(req, res) {
    try {
      const { token, newPassword } = req.body || {};
      const result = await AuthService.resetPassword({
        token,
        newPassword,
        ip: req.ip || '127.0.0.1'
      });
      return res.status(200).json(result);
    } catch (err) {
      const status = err.statusCode || 400;
      return res.status(status).json({
        success: false,
        error: err.message || 'Failed to reset password.'
      });
    }
  }
}

