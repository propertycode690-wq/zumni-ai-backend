import { getPrismaPool as getPool } from '../db/prisma.js';
import { config } from '../config/index.js';
import { AttachmentService } from '../services/attachmentService.js';
import { encryptToken } from '../services/social/tokenCrypto.js';
import {
  ACCOUNT_TYPES,
  MetaOAuthError,
  connectFacebook,
  connectInstagram,
  refreshInstagramAccount,
  checkAccountReadiness,
  disconnectFacebookAccount,
  isReconnectRequired
} from '../services/social/metaAccountService.js';
import {
  SUPPORTED_OAUTH_PLATFORMS,
  getPlatformOAuthConfig,
  isPlatformConfigured,
  createAuthorizationSession,
  consumeOAuthState,
  exchangeCodeForTokens,
  fetchPlatformProfile,
  refreshPlatformAccessToken,
  revokePlatformToken
} from '../services/social/socialOAuthService.js';
import {
  generateSocialContent,
  checkSocialAiRateLimit,
  VALID_MODES,
  SOCIAL_PLATFORM_LIMITS
} from '../services/social/socialAiService.js';
import {
  normalizeTimeZone,
  toUtcDate,
  formatUtcForMySQL,
  formatDateInTimeZone,
  parseMySqlUtcDate,
  runSchedulerTick
} from '../services/social/socialSchedulerService.js';
import crypto from 'crypto';
import { getPublishingSchemaCapability, resetPublicationsAfterEdit } from '../services/social/socialPublisherService.js';
import { hasPlatformAdapter } from '../services/social/platformAdapterRegistry.js';

/**
 * Persists the Facebook/Instagram accounts a post should be auto-published to (Phase 3).
 * Only accounts owned by the user on a platform with a publishing adapter are kept; anything else is silently dropped.
 * No-op until the publishing migration is applied.
 */
export async function persistPostTargets(pool, { postId, userId, targetAccountIds }) {
  if (targetAccountIds === undefined) return { saved: false };
  try {
    const cap = await getPublishingSchemaCapability(pool);
    if (!cap.postColumns) return { saved: false };
    const raw = targetAccountIds && typeof targetAccountIds === 'object' ? targetAccountIds : {};
    const clean = {};
    for (const [platform, value] of Object.entries(raw)) {
      const key = String(platform).toLowerCase();
      if (!hasPlatformAdapter(key)) continue;
      const ids = [...new Set((Array.isArray(value) ? value : [value]).filter((v) => typeof v === 'string' && v && v.length <= 64))].slice(0, 5);
      const owned = [];
      for (const id of ids) {
        const [rows] = await pool.query('SELECT id FROM social_accounts WHERE id = ? AND user_id = ? AND platform = ?', [id, userId, key]);
        if (rows[0]) owned.push(id);
      }
      if (owned.length) clean[key] = owned.length === 1 ? owned[0] : owned;
    }
    const json = Object.keys(clean).length ? JSON.stringify(clean) : null;
    await pool.query('UPDATE social_posts SET target_accounts_json = ? WHERE id = ? AND (user_id = ? OR assigned_creator_id = ?)', [json, postId, userId, userId]);
    return { saved: true };
  } catch {
    return { saved: false };
  }
}

function parseJsonSafe(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** Facebook user-level connection rows are an internal parent of discovered Pages; they are never shown as accounts. */
function isHiddenParentRow(row) {
  return row?.account_type === ACCOUNT_TYPES.FB_USER;
}

/**
 * Reduced team list for non-admin users: no emails, and only people who can legitimately be assigned
 * (themselves, REVIEWERs and ADMINs). Admins receive the full list unchanged.
 */
export function buildTeamMembersForRole(members, myRole, myUserId) {
  if (myRole === 'ADMIN') return members;
  return members
    .filter((m) => m.id === myUserId || m.teamRole === 'ADMIN' || m.teamRole === 'REVIEWER')
    .map((m) => ({
      id: m.id,
      name: m.name,
      email: '',
      systemRole: m.id === myUserId ? m.systemRole : '',
      teamRole: m.teamRole
    }));
}

function sanitizeAccountRow(row) {
  const isExpired = Boolean(
    row.token_expires_at && new Date(row.token_expires_at).getTime() <= Date.now()
  );
  const reconnectRequired = isReconnectRequired(row);
  const effectiveStatus = !row.oauth_connected
    ? 'MANUALLY ADDED'
    : isExpired
      ? 'NEEDS_REAUTH'
      : row.status;

  return {
    id: row.id,
    user_id: row.user_id,
    platform: row.platform,
    platform_account_id: row.platform_account_id || null,
    account_name: row.account_name || row.account_handle,
    account_handle: row.account_handle,
    avatar_url: row.avatar_url || null,
    profile_url: row.profile_url || null,
    description: row.description || null,
    status: effectiveStatus,
    oauth_connected: Boolean(row.oauth_connected),
    token_expires_at: row.token_expires_at || null,
    is_token_expired: isExpired,
    has_refresh_token: Boolean(row.refresh_token_encrypted),
    scopes: row.scopes || null,
    connected_at: row.connected_at,
    last_synced_at: row.last_synced_at || null,
    last_error: row.last_error || null,
    account_type: row.account_type || null,
    parent_account_id: row.parent_account_id || null,
    reconnect_required: reconnectRequired,
    publish_ready: Boolean(row.publish_ready) && !isExpired && !reconnectRequired,
    readiness: parseJsonSafe(row.readiness_json),
    readiness_checked_at: row.readiness_checked_at || null,
    page_tasks: parseJsonSafe(row.page_tasks_json, [])
  };
}

export class SocialController {
  /**
   * GET /api/social/accounts
   */
  static async listAccounts(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const [rows] = await pool.query('SELECT * FROM social_accounts WHERE user_id = ? ORDER BY connected_at DESC', [userId]);
      return res.status(200).json({ success: true, accounts: rows.filter((r) => !isHiddenParentRow(r)).map(sanitizeAccountRow) });
    } catch (err) {
      console.error('[SocialController] listAccounts error:', err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/oauth/status
   */
  static async getOAuthStatus(req, res) {
    const platforms = {};
    for (const plt of SUPPORTED_OAUTH_PLATFORMS) {
      const cfg = getPlatformOAuthConfig(plt);
      platforms[plt] = {
        configured: isPlatformConfigured(cfg),
        label: cfg.label,
        requiredEnvVars: cfg.requiredEnvVars,
        callbackUrl: cfg.callbackUrl,
        scopes: cfg.scopes,
        supportsRefresh: cfg.supportsRefresh
      };
    }
    return res.status(200).json({ success: true, platforms });
  }

  /**
   * GET /api/social/oauth/:platform/authorize
   */
  static async authorizeOAuth(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required to connect social accounts.' });
      }
      const { platform } = req.params;
      const redirectAfter = typeof req.query.redirect === 'string' ? req.query.redirect : '/social/channels';
      const session = await createAuthorizationSession({ userId, platform, redirectAfter });
      return res.status(200).json({ success: true, ...session });
    } catch (err) {
      return res.status(err.statusCode || 500).json({
        success: false,
        error: err.message,
        code: err.code || undefined,
        requiredEnvVars: err.requiredEnvVars || undefined
      });
    }
  }

  /**
   * GET /api/social/oauth/:platform/callback
   * Public OAuth redirect callback authenticated via single-use CSRF state in MySQL.
   */
  static async handleOAuthCallback(req, res) {
    const platform = String(req.params.platform || '').toLowerCase();
    const frontendBase = (config.frontendUrl || 'http://localhost:5173').replace(/\/$/, '');
    const failRedirect = (reason) =>
      res.redirect(`${frontendBase}/social/channels?oauth=error&platform=${encodeURIComponent(platform)}&reason=${encodeURIComponent(reason)}`);

    try {
      const { code, state, error, error_description } = req.query;

      if (error) {
        return failRedirect(String(error) === 'access_denied' ? 'Authorization was cancelled.' : 'Authorization failed. Please try again.');
      }

      if (!code || !state) {
        return failRedirect('Missing authorization code or OAuth state parameter.');
      }

      const stateResult = await consumeOAuthState(String(state), platform);
      if (!stateResult) {
        return failRedirect('Invalid OAuth state (CSRF validation failed).');
      }
      if (stateResult.expired) {
        return failRedirect('OAuth state expired. Please try connecting again.');
      }

      const { user_id: userId, code_verifier: codeVerifier } = stateResult.record;
      const cfg = getPlatformOAuthConfig(platform);
      if (!cfg || !isPlatformConfigured(cfg)) {
        return failRedirect(`${platform} OAuth credentials are not configured on the server.`);
      }

      // Facebook Login (Pages) and Instagram Business Login are separate flows handled by the Meta account service.
      if (cfg.platform === 'facebook' || cfg.platform === 'instagram') {
        const connect = cfg.platform === 'facebook' ? connectFacebook : connectInstagram;
        const outcome = await connect({ pool: getPool(), cfg, userId, code: String(code) });
        return res.redirect(
          `${frontendBase}/social/channels?oauth=success&platform=${encodeURIComponent(cfg.platform)}&accounts=${encodeURIComponent(String(outcome.count))}`
        );
      }

      const tokens = await exchangeCodeForTokens(cfg, String(code), codeVerifier);
      const profile = await fetchPlatformProfile(cfg, tokens.accessToken);
      const expiresAt = tokens.expiresIn ? new Date(Date.now() + tokens.expiresIn * 1000) : null;

      const pool = getPool();
      const [existing] = await pool.query(
        'SELECT id FROM social_accounts WHERE user_id = ? AND platform = ? AND platform_account_id = ?',
        [userId, cfg.platform, profile.platformAccountId]
      );

      if (existing.length > 0) {
        await pool.query(
          `UPDATE social_accounts
           SET account_name = ?,
               account_handle = ?,
               avatar_url = ?,
               profile_url = ?,
               status = 'CONNECTED',
               oauth_connected = 1,
               access_token_encrypted = ?,
               refresh_token_encrypted = COALESCE(?, refresh_token_encrypted),
               token_expires_at = ?,
               scopes = ?,
               last_synced_at = NOW(),
               last_error = NULL
           WHERE id = ? AND user_id = ?`,
          [
            profile.name,
            profile.handle,
            profile.avatarUrl,
            profile.profileUrl,
            encryptToken(tokens.accessToken),
            tokens.refreshToken ? encryptToken(tokens.refreshToken) : null,
            expiresAt,
            tokens.scope || null,
            existing[0].id,
            userId
          ]
        );
      } else {
        const id = 'soc_' + crypto.randomBytes(6).toString('hex');
        await pool.query(
          `INSERT INTO social_accounts
           (id, user_id, platform, platform_account_id, account_name, account_handle, avatar_url, profile_url, status, oauth_connected, access_token_encrypted, refresh_token_encrypted, token_expires_at, scopes, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CONNECTED', 1, ?, ?, ?, ?, NOW())`,
          [
            id,
            userId,
            cfg.platform,
            profile.platformAccountId,
            profile.name,
            profile.handle,
            profile.avatarUrl,
            profile.profileUrl,
            encryptToken(tokens.accessToken),
            tokens.refreshToken ? encryptToken(tokens.refreshToken) : null,
            expiresAt,
            tokens.scope || null
          ]
        );
      }

      return res.redirect(
        `${frontendBase}/social/channels?oauth=success&platform=${encodeURIComponent(cfg.platform)}&handle=${encodeURIComponent(profile.handle)}`
      );
    } catch (err) {
      console.error('[SocialController] handleOAuthCallback error:', err.code || err.name || 'error');
      return failRedirect(err instanceof MetaOAuthError ? err.safeMessage : 'OAuth connection failed. Please try again.');
    }
  }

  /**
   * POST /api/social/accounts/:id/refresh
   */
  static async refreshAccountToken(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [id, userId]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Social account not found or unauthorized.' });
      }

      const account = rows[0];
      if (account.platform === 'facebook' || account.platform === 'instagram') {
        // Meta flows: Instagram refreshes via ig_refresh_token; Facebook tokens are re-validated (no refresh grant).
        try {
          if (account.platform === 'instagram') {
            await refreshInstagramAccount({ pool, account });
          } else {
            const cfg = getPlatformOAuthConfig('facebook');
            await checkAccountReadiness({ pool, cfg, account });
          }
          const [updated] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [id, userId]);
          return res.status(200).json({ success: true, account: sanitizeAccountRow(updated[0]) });
        } catch (metaErr) {
          const safe = metaErr instanceof MetaOAuthError ? metaErr.safeMessage : 'Token refresh failed. Please reconnect the account.';
          if (!(metaErr instanceof MetaOAuthError && metaErr.code === 'TOKEN_TOO_NEW')) {
            await pool.query(
              `UPDATE social_accounts SET status = 'NEEDS_REAUTH', last_error = ? WHERE id = ? AND user_id = ?`,
              [String(metaErr.code || 'REFRESH_FAILED').slice(0, 120), id, userId]
            );
          }
          return res.status(metaErr.statusCode || 400).json({ success: false, error: safe, code: metaErr.code || undefined });
        }
      }

      try {
        await refreshPlatformAccessToken(account);
        const [updated] = await pool.query('SELECT * FROM social_accounts WHERE id = ?', [id]);
        return res.status(200).json({ success: true, account: sanitizeAccountRow(updated[0]) });
      } catch (refreshErr) {
        await pool.query(
          `UPDATE social_accounts SET status = 'NEEDS_REAUTH', last_error = ? WHERE id = ? AND user_id = ?`,
          [refreshErr.message.slice(0, 490), id, userId]
        );
        return res.status(400).json({ success: false, error: refreshErr.message });
      }
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/accounts/connect
   * Saves a manually linked social channel in MySQL with status = 'MANUALLY ADDED' and oauth_connected = 0.
   * Never marks an account CONNECTED without real OAuth.
   */
  static async connectAccount(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { platform, accountName, profileUrl, description, accountHandle, avatarUrl } = req.body;

      if (!platform || (!accountName && !accountHandle)) {
        return res.status(400).json({ success: false, error: 'Platform and Account Name are required.' });
      }
      if (!profileUrl || !/^https?:\/\/.+/i.test(String(profileUrl).trim())) {
        return res.status(400).json({ success: false, error: 'A valid Profile URL starting with http:// or https:// is required.' });
      }

      const id = 'soc_' + crypto.randomBytes(4).toString('hex');
      const cleanPlatform = String(platform).trim().toLowerCase();
      const cleanName = String(accountName || accountHandle).trim();
      const cleanProfileUrl = String(profileUrl).trim();
      const cleanDescription = description ? String(description).trim().slice(0, 500) : null;
      const derivedHandle = accountHandle
        ? String(accountHandle).trim()
        : cleanProfileUrl.replace(/^https?:\/\/(www\.)?[^/]+\/?/i, '').replace(/\/$/, '') || cleanName;

      await pool.query(
        `INSERT INTO social_accounts (id, user_id, platform, account_name, account_handle, avatar_url, profile_url, description, status, oauth_connected)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'MANUALLY ADDED', 0)`,
        [id, userId, cleanPlatform, cleanName, derivedHandle, avatarUrl || null, cleanProfileUrl, cleanDescription]
      );

      const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ?', [id]);
      return res.status(201).json({ success: true, account: sanitizeAccountRow(rows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/social/accounts/:id
   * Updates a manually linked social channel owned by the logged-in user.
   */
  static async updateAccount(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const { platform, accountName, profileUrl, description } = req.body;

      if (profileUrl !== undefined && !/^https?:\/\/.+/i.test(String(profileUrl).trim())) {
        return res.status(400).json({ success: false, error: 'A valid Profile URL starting with http:// or https:// is required.' });
      }

      const cleanPlatform = platform ? String(platform).trim().toLowerCase() : null;
      const cleanName = accountName ? String(accountName).trim() : null;
      const cleanProfileUrl = profileUrl ? String(profileUrl).trim() : null;
      const cleanDescription = description !== undefined ? (description ? String(description).trim().slice(0, 500) : null) : undefined;
      const derivedHandle = cleanProfileUrl
        ? (cleanProfileUrl.replace(/^https?:\/\/(www\.)?[^/]+\/?/i, '').replace(/\/$/, '') || cleanName)
        : null;

      const [result] = await pool.query(
        `UPDATE social_accounts
         SET platform = COALESCE(?, platform),
             account_name = COALESCE(?, account_name),
             account_handle = COALESCE(?, account_handle),
             profile_url = COALESCE(?, profile_url),
             description = ${cleanDescription !== undefined ? '?' : 'description'}
         WHERE id = ? AND user_id = ?`,
        cleanDescription !== undefined
          ? [cleanPlatform, cleanName, derivedHandle, cleanProfileUrl, cleanDescription, id, userId]
          : [cleanPlatform, cleanName, derivedHandle, cleanProfileUrl, id, userId]
      );

      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Social account not found or unauthorized.' });
      }

      const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ?', [id]);
      return res.status(200).json({ success: true, account: sanitizeAccountRow(rows[0]) });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/social/accounts/:id
   */
  static async disconnectAccount(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [id, userId]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Social account not found or unauthorized.' });
      }

      // Facebook Page rows: remove only this Page. Never revoke the shared Facebook grant, never touch the parent or sibling Pages.
      if (rows[0].account_type === ACCOUNT_TYPES.FB_PAGE) {
        const result = await disconnectFacebookAccount({ pool, account: rows[0], scope: 'account' });
        return res.status(200).json({ success: true, id, revocation: result.revocation });
      }

      const revocation = await revokePlatformToken(rows[0]);
      await pool.query('DELETE FROM social_accounts WHERE id = ? AND user_id = ?', [id, userId]);
      return res.status(200).json({ success: true, id, revocation });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/social/accounts/:id/connection
   * Disconnects the whole Facebook connection behind a Page (revokes the grant, removes the parent and all its Pages).
   * For non-Facebook-Page accounts it behaves like a normal disconnect.
   */
  static async disconnectConnection(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [id, userId]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Social account not found or unauthorized.' });
      }
      if (rows[0].platform !== 'facebook' || !rows[0].account_type) {
        return SocialController.disconnectAccount(req, res);
      }
      const result = await disconnectFacebookAccount({ pool, account: rows[0], scope: 'connection' });
      return res.status(200).json({ success: true, id, revocation: result.revocation });
    } catch (err) {
      return res.status(500).json({ success: false, error: 'Failed to disconnect the Facebook connection.' });
    }
  }

  /**
   * POST /api/social/accounts/:id/check-readiness
   * Re-checks token validity, permissions and account type. A connected account is not assumed publish-ready.
   */
  static async checkReadiness(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const [rows] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [id, userId]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Social account not found or unauthorized.' });
      }
      const account = rows[0];
      if (account.platform !== 'facebook' && account.platform !== 'instagram') {
        return res.status(400).json({ success: false, error: 'Readiness checks are only available for Facebook and Instagram accounts.' });
      }
      const cfg = getPlatformOAuthConfig(account.platform);
      if (!isPlatformConfigured(cfg)) {
        return res.status(400).json({ success: false, error: `${cfg.label} OAuth is not configured on the server.`, code: 'OAUTH_NOT_CONFIGURED' });
      }
      const readiness = await checkAccountReadiness({ pool, cfg, account });
      const [updated] = await pool.query('SELECT * FROM social_accounts WHERE id = ? AND user_id = ?', [id, userId]);
      return res.status(200).json({ success: true, readiness, account: sanitizeAccountRow(updated[0]) });
    } catch (err) {
      const safe = err instanceof MetaOAuthError ? err.safeMessage : 'Readiness check failed.';
      return res.status(err.statusCode || 500).json({ success: false, error: safe, code: err.code || undefined });
    }
  }

  /**
   * GET /api/social/posts & POST /api/social/posts
   */
  static async listPosts(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const [rows] = await pool.query(
        `SELECT * FROM social_posts
         WHERE user_id = ? OR assigned_creator_id = ? OR assigned_reviewer_id = ?
         ORDER BY scheduled_date ASC`,
        [userId, userId, userId]
      );
      const userMap = await SocialController.fetchUsersMap(pool);
      const enriched = rows.map((r) => SocialController.enrichPostWithUsers(r, userMap));
      return res.status(200).json({ success: true, posts: enriched });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static validateFutureSchedule(scheduledDate, scheduledTime, timeZone) {
    const utcDate = toUtcDate(scheduledDate, scheduledTime || '09:00', timeZone || 'UTC');
    if (!(utcDate instanceof Date) || Number.isNaN(utcDate.getTime())) {
      return { valid: false, utcDate: null, error: 'Invalid scheduled date or time.' };
    }
    if (utcDate.getTime() < Date.now() - 60_000) {
      return {
        valid: false,
        utcDate,
        error: 'Scheduled date and time cannot be in the past.'
      };
    }
    return { valid: true, utcDate, error: null };
  }

  static async createPost(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const {
        platform,
        platforms,
        title,
        content,
        format,
        hasMedia,
        attachmentId,
        mediaUrl,
        mediaType,
        scheduledDate,
        scheduledTime,
        status
      } = req.body;

      if (!title || !scheduledDate) {
        return res.status(400).json({ success: false, error: 'Title and scheduledDate are required.' });
      }

      let resolvedMediaUrl = mediaUrl || null;
      let resolvedMediaType = mediaType || null;
      let resolvedHasMedia = Boolean(hasMedia || attachmentId || mediaUrl);

      if (attachmentId) {
        const attachment = await AttachmentService.getAttachmentById(attachmentId, userId);
        if (!attachment) {
          return res.status(404).json({ success: false, error: 'Attachment not found or unauthorized.' });
        }
        resolvedMediaUrl = resolvedMediaUrl || `/api/attachments/${attachment.id}/file`;
        resolvedMediaType = resolvedMediaType || (attachment.mime_type?.startsWith('video/') ? 'video' : 'image');
        resolvedHasMedia = true;
      }

      const rawStatus = String(status || 'SCHEDULED').toUpperCase();
      const safeStatus = rawStatus === 'DRAFT' ? 'DRAFT' : 'SCHEDULED';

      const [tzRows] = await pool.query('SELECT timezone FROM social_user_settings WHERE user_id = ?', [userId]);
      const resolvedTz = normalizeTimeZone(req.body?.timezone || tzRows[0]?.timezone || 'UTC');
      const finalSchedTime = scheduledTime || '09:00';
      if (safeStatus === 'SCHEDULED') {
        const schedCheck = SocialController.validateFutureSchedule(scheduledDate, finalSchedTime, resolvedTz);
        if (!schedCheck.valid) {
          return res.status(400).json({ success: false, error: schedCheck.error });
        }
      }
      const utcDate = toUtcDate(scheduledDate, finalSchedTime, resolvedTz);
      const scheduledAtUtcStr = formatUtcForMySQL(utcDate);

      const primaryPlatform = platform || (Array.isArray(platforms) && platforms[0]) || 'linkedin';
      const platformsJson = Array.isArray(platforms) && platforms.length > 0
        ? JSON.stringify(platforms)
        : JSON.stringify([primaryPlatform]);

      const id = 'post_' + crypto.randomBytes(4).toString('hex');
      await pool.query(
        `INSERT INTO social_posts (id, user_id, assigned_creator_id, approval_status, platform, platforms_json, title, content, format, has_media, attachment_id, media_url, media_type, scheduled_date, scheduled_time, scheduled_at_utc, timezone, status)
         VALUES (?, ?, ?, 'DRAFT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          userId,
          userId,
          primaryPlatform,
          platformsJson,
          title,
          content || '',
          format || (resolvedHasMedia ? (resolvedMediaType === 'video' ? 'Video Post' : 'Image Post') : 'Post'),
          resolvedHasMedia ? 1 : 0,
          attachmentId || null,
          resolvedMediaUrl,
          resolvedMediaType,
          scheduledDate,
          finalSchedTime,
          scheduledAtUtcStr,
          resolvedTz,
          safeStatus
        ]
      );

      await persistPostTargets(pool, { postId: id, userId, targetAccountIds: req.body?.targetAccountIds });
      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      return res.status(201).json({ success: true, post: rows[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async updatePost(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const { id } = req.params;
      const {
        platform,
        platforms,
        title,
        content,
        format,
        status,
        scheduledDate,
        scheduledTime,
        hasMedia,
        attachmentId,
        mediaUrl,
        mediaType,
        clearMedia
      } = req.body;

      let resolvedMediaUrl = mediaUrl;
      let resolvedMediaType = mediaType;

      if (attachmentId) {
        const attachment = await AttachmentService.getAttachmentById(attachmentId, userId);
        if (!attachment) {
          return res.status(404).json({ success: false, error: 'Attachment not found or unauthorized.' });
        }
        resolvedMediaUrl = resolvedMediaUrl || `/api/attachments/${attachment.id}/file`;
        resolvedMediaType = resolvedMediaType || (attachment.mime_type?.startsWith('video/') ? 'video' : 'image');
      }

      const rawStatus = status ? String(status).toUpperCase() : null;
      const safeStatus = rawStatus
        ? (['DRAFT', 'FAILED', 'CANCELLED', 'SCHEDULED'].includes(rawStatus) ? rawStatus : 'SCHEDULED')
        : null;

      const primaryPlatform = platform || (Array.isArray(platforms) && platforms[0]) || null;
      const platformsJson = Array.isArray(platforms) && platforms.length > 0 ? JSON.stringify(platforms) : null;

      const [existingRows] = await pool.query(
        'SELECT * FROM social_posts WHERE id = ? AND (user_id = ? OR assigned_creator_id = ?)',
        [id, userId, userId]
      );
      if (existingRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found or unauthorized.' });
      }
      const existingPost = existingRows[0];
      if (existingPost.approval_status === 'PENDING_APPROVAL') {
        return res.status(400).json({
          success: false,
          error: 'Post is currently pending approval. Wait for review or request changes before editing.'
        });
      }

      const contentChanged =
        (title !== undefined && title !== existingPost.title) ||
        (content !== undefined && content !== existingPost.content) ||
        Boolean(clearMedia || attachmentId !== undefined || mediaUrl !== undefined || platforms !== undefined);
      const nextApprovalStatus =
        existingPost.approval_status === 'APPROVED' && contentChanged ? 'DRAFT' : null;

      const hasMediaFieldProvided = hasMedia !== undefined || attachmentId !== undefined || mediaUrl !== undefined || clearMedia;
      const nextHasMedia = clearMedia ? 0 : (hasMediaFieldProvided ? ((hasMedia || attachmentId || mediaUrl) ? 1 : 0) : null);

      const nextSchedDate = scheduledDate || existingPost.scheduled_date;
      const nextSchedTime = scheduledTime || existingPost.scheduled_time || '09:00';
      const nextTz = req.body?.timezone ? normalizeTimeZone(req.body.timezone) : (existingPost.timezone || 'UTC');
      const schedChanged = Boolean(scheduledDate || scheduledTime || req.body?.timezone);
      const effectiveNextStatus = safeStatus || existingPost.status;
      if (schedChanged && effectiveNextStatus === 'SCHEDULED') {
        const schedCheck = SocialController.validateFutureSchedule(nextSchedDate, nextSchedTime, nextTz);
        if (!schedCheck.valid) {
          return res.status(400).json({ success: false, error: schedCheck.error });
        }
      }
      const nextSchedUtcStr = schedChanged ? formatUtcForMySQL(toUtcDate(nextSchedDate, nextSchedTime, nextTz)) : null;

      if (schedChanged || safeStatus === 'CANCELLED') {
        await pool.query(
          "UPDATE social_reminders SET status = 'CANCELLED' WHERE post_id = ? AND status = 'PENDING'",
          [id]
        );
      }

      const [result] = await pool.query(
        `UPDATE social_posts
         SET platform = COALESCE(?, platform),
             platforms_json = COALESCE(?, platforms_json),
             title = COALESCE(?, title),
             content = COALESCE(?, content),
             format = COALESCE(?, format),
             has_media = COALESCE(?, has_media),
             attachment_id = ${clearMedia ? 'NULL' : (attachmentId !== undefined ? '?' : 'attachment_id')},
             media_url = ${clearMedia ? 'NULL' : (resolvedMediaUrl !== undefined ? '?' : 'media_url')},
             media_type = ${clearMedia ? 'NULL' : (resolvedMediaType !== undefined ? '?' : 'media_type')},
             status = COALESCE(?, status),
             approval_status = COALESCE(?, approval_status),
             scheduled_date = COALESCE(?, scheduled_date),
             scheduled_time = COALESCE(?, scheduled_time),
             scheduled_at_utc = COALESCE(?, scheduled_at_utc),
             timezone = COALESCE(?, timezone),
             cancelled_at = ${safeStatus === 'CANCELLED' ? 'CURRENT_TIMESTAMP' : (safeStatus === 'SCHEDULED' ? 'NULL' : 'cancelled_at')}
         WHERE id = ?`,
        [
          primaryPlatform,
          platformsJson,
          title || null,
          content !== undefined ? content : null,
          format || null,
          nextHasMedia,
          ...(!clearMedia && attachmentId !== undefined ? [attachmentId || null] : []),
          ...(!clearMedia && resolvedMediaUrl !== undefined ? [resolvedMediaUrl || null] : []),
          ...(!clearMedia && resolvedMediaType !== undefined ? [resolvedMediaType || null] : []),
          safeStatus,
          nextApprovalStatus,
          scheduledDate || null,
          scheduledTime || null,
          nextSchedUtcStr,
          req.body?.timezone ? nextTz : null,
          id
        ]
      );

      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Post not found or unauthorized.' });
      }

      await persistPostTargets(pool, { postId: id, userId, targetAccountIds: req.body?.targetAccountIds });
      // Edited/rescheduled after a failure: make failed accounts eligible again (never touches published accounts).
      try {
        const prev = existingRows[0];
        const prevContentEmpty = !String(prev.content || '').trim();
        const contentChanged = (content !== undefined && String(content) !== String(prev.content || ''))
          || (prevContentEmpty && title !== undefined && title !== null && String(title) !== String(prev.title || ''))
          || clearMedia === true
          || (attachmentId !== undefined && (attachmentId || null) !== (prev.attachment_id || null))
          || (mediaUrl !== undefined && (mediaUrl || null) !== (prev.media_url || null));
        await resetPublicationsAfterEdit({
          pool, postId: id, contentChanged, scheduleChanged: Boolean(nextSchedUtcStr) && nextSchedUtcStr !== formatUtcForMySQL(parseMySqlUtcDate(prev.scheduled_at_utc)), targetsChanged: req.body?.targetAccountIds !== undefined
        });
      } catch {
        // never fail the edit because of publication bookkeeping
      }
      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      return res.status(200).json({ success: true, id, post: rows[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async deletePost(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const { id } = req.params;
      const [result] = await pool.query('DELETE FROM social_posts WHERE id = ? AND user_id = ?', [id, userId]);
      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Post not found or unauthorized.' });
      }
      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/calendar
   */
  static async getCalendar(req, res) {
    try {
      const pool = getPool();
      const userId = req.user?.id || 'usr_creator';
      const [rows] = await pool.query(
        `SELECT id, title, content, platform, platforms_json, scheduled_date as date, scheduled_time, status, format, has_media, attachment_id, media_url, media_type
         FROM social_posts
         WHERE user_id = ?
         ORDER BY scheduled_date ASC, scheduled_time ASC`,
        [userId]
      );
      return res.status(200).json({ success: true, events: rows });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/ai/generate
   * Generates social captions, hashtags, or complete posts using the configured AI provider.
   */
  static async generateAiContent(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required for AI social generation.' });
      }

      if (!checkSocialAiRateLimit(userId)) {
        return res.status(429).json({
          success: false,
          error: 'Rate limit exceeded. Please wait a minute before generating more AI content.'
        });
      }

      const {
        mode = 'full_post',
        topic,
        description = '',
        targetAudience = '',
        platform = 'instagram',
        tone = 'professional',
        length = 'medium',
        objective = 'Engagement'
      } = req.body || {};

      if (!topic || typeof topic !== 'string' || !topic.trim()) {
        return res.status(400).json({ success: false, error: 'A valid topic is required.' });
      }
      if (topic.trim().length > 500) {
        return res.status(400).json({ success: false, error: 'Topic must be 500 characters or fewer.' });
      }
      if (typeof description === 'string' && description.length > 2000) {
        return res.status(400).json({ success: false, error: 'Description must be 2,000 characters or fewer.' });
      }
      if (!VALID_MODES.includes(mode)) {
        return res.status(400).json({ success: false, error: `Invalid mode. Supported: ${VALID_MODES.join(', ')}.` });
      }
      if (!SOCIAL_PLATFORM_LIMITS[String(platform).toLowerCase()]) {
        return res.status(400).json({
          success: false,
          error: `Unsupported platform '${platform}'. Supported: ${Object.keys(SOCIAL_PLATFORM_LIMITS).join(', ')}.`
        });
      }

      const result = await generateSocialContent({
        mode,
        topic: topic.trim(),
        description: String(description || '').trim(),
        targetAudience: String(targetAudience || '').trim(),
        platform: String(platform).toLowerCase(),
        tone,
        length,
        objective
      });

      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      const msg = err?.message || 'AI generation failed.';
      const isTimeout = /timed out/i.test(msg);
      const isUnconfigured = /not configured|API key|unavailable|OLLAMA_BASE_URL/i.test(msg);
      return res.status(isTimeout ? 504 : isUnconfigured ? 503 : 500).json({
        success: false,
        code: isUnconfigured ? 'AI_PROVIDER_NOT_CONFIGURED' : isTimeout ? 'AI_TIMEOUT' : 'AI_GENERATION_FAILED',
        error: msg
      });
    }
  }

  /**
   * Helper: parse and validate date range filters for analytics
   */
  static resolveAnalyticsDateRange(query) {
    const range = String(query.range || '30d').toLowerCase();
    const validRanges = ['7d', '30d', '90d', 'custom', 'all'];
    if (!validRanges.includes(range)) {
      throw Object.assign(new Error(`Invalid range '${range}'. Supported: ${validRanges.join(', ')}.`), { statusCode: 400 });
    }

    const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
    let startDate = null;
    let endDate = null;

    if (range === 'custom') {
      if (!query.startDate || !query.endDate || !isoDateRe.test(String(query.startDate)) || !isoDateRe.test(String(query.endDate))) {
        throw Object.assign(new Error('Valid startDate and endDate (YYYY-MM-DD) are required for custom range.'), { statusCode: 400 });
      }
      startDate = String(query.startDate);
      endDate = String(query.endDate);
      if (startDate > endDate) {
        throw Object.assign(new Error('startDate cannot be after endDate.'), { statusCode: 400 });
      }
    } else if (range !== 'all') {
      const days = range === '7d' ? 7 : range === '90d' ? 90 : 30;
      const now = new Date();
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const start = new Date(end);
      start.setDate(start.getDate() - (days - 1));
      const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      startDate = fmt(start);
      endDate = fmt(end);
    }

    const platform = String(query.platform || 'ALL').toLowerCase();
    const supportedPlatforms = ['all', 'instagram', 'facebook', 'linkedin', 'twitter', 'youtube', 'tiktok'];
    if (!supportedPlatforms.includes(platform)) {
      throw Object.assign(new Error(`Unsupported platform filter '${query.platform}'.`), { statusCode: 400 });
    }

    return { range, startDate, endDate, platform };
  }

  static async queryAnalyticsDataset(userId, { startDate, endDate, platform }) {
    const pool = getPool();
    const [allPosts] = await pool.query(
      'SELECT * FROM social_posts WHERE user_id = ? ORDER BY created_at DESC',
      [userId]
    );
    const [allAccounts] = await pool.query(
      'SELECT * FROM social_accounts WHERE user_id = ? ORDER BY connected_at DESC',
      [userId]
    );

    const parsedPosts = allPosts.map((p) => {
      let platforms = [String(p.platform || 'linkedin').toLowerCase()];
      if (typeof p.platforms_json === 'string' && p.platforms_json.trim()) {
        try {
          const arr = JSON.parse(p.platforms_json);
          if (Array.isArray(arr) && arr.length > 0) {
            platforms = arr.map((item) => String(item).toLowerCase());
          }
        } catch {}
      }
      const createdDate = p.created_at
        ? new Date(p.created_at).toISOString().split('T')[0]
        : String(p.scheduled_date || '').split('T')[0];
      const scheduledDate = String(p.scheduled_date || '').split('T')[0];
      const rawStatus = String(p.status || 'SCHEDULED').toUpperCase();
      const status = ['DRAFT', 'SCHEDULED', 'PUBLISHED', 'FAILED'].includes(rawStatus) ? rawStatus : 'SCHEDULED';

      return {
        id: p.id,
        title: p.title || '',
        content: p.content || '',
        platform: String(p.platform || 'linkedin').toLowerCase(),
        platforms,
        status,
        hasMedia: Boolean(p.has_media),
        mediaType: p.media_type || null,
        createdDate,
        scheduledDate,
        scheduledTime: p.scheduled_time || '09:00',
        views: null,
        likes: null,
        comments: null,
        shares: null,
        engagementRate: null,
        metricsAvailable: false
      };
    });

    const filteredPosts = parsedPosts.filter((p) => {
      if (platform !== 'all' && !p.platforms.includes(platform)) return false;
      if (startDate && endDate) {
        const refDate = p.scheduledDate || p.createdDate;
        if (refDate < startDate || refDate > endDate) return false;
      }
      return true;
    });

    const filteredAccounts = allAccounts.filter((a) =>
      platform === 'all' ? true : String(a.platform || '').toLowerCase() === platform
    );

    return { filteredPosts, filteredAccounts, allAccounts };
  }

  /**
   * GET /api/social/analytics
   */
  static async getAnalytics(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required for social analytics.' });
      }

      const filters = SocialController.resolveAnalyticsDateRange(req.query || {});
      const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '20'), 10) || 20));

      const { filteredPosts, filteredAccounts, allAccounts } = await SocialController.queryAnalyticsDataset(userId, filters);

      const byStatus = { DRAFT: 0, SCHEDULED: 0, PUBLISHED: 0, FAILED: 0 };
      for (const p of filteredPosts) {
        byStatus[p.status] = (byStatus[p.status] || 0) + 1;
      }

      const platformsList = ['instagram', 'facebook', 'linkedin', 'twitter', 'youtube', 'tiktok'];
      const byPlatform = platformsList.map((plt) => {
        const pltPosts = filteredPosts.filter((p) => p.platforms.includes(plt));
        const pltAccounts = allAccounts.filter((a) => String(a.platform || '').toLowerCase() === plt);
        const oauthCount = pltAccounts.filter((a) => Boolean(a.oauth_connected)).length;
        return {
          platform: plt,
          total: pltPosts.length,
          draft: pltPosts.filter((p) => p.status === 'DRAFT').length,
          scheduled: pltPosts.filter((p) => p.status === 'SCHEDULED').length,
          published: pltPosts.filter((p) => p.status === 'PUBLISHED').length,
          failed: pltPosts.filter((p) => p.status === 'FAILED').length,
          accountsCount: pltAccounts.length,
          manuallyAddedCount: pltAccounts.length - oauthCount,
          oauthConnectedCount: oauthCount
        };
      });

      const timelineMap = new Map();
      for (const p of filteredPosts) {
        const day = p.scheduledDate || p.createdDate;
        if (!day) continue;
        timelineMap.set(day, (timelineMap.get(day) || 0) + 1);
      }
      const postsOverTime = Array.from(timelineMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, count]) => ({ date, count }));

      const oauthConnectedAccounts = filteredAccounts.filter((a) => Boolean(a.oauth_connected)).length;
      const manuallyAddedAccounts = filteredAccounts.length - oauthConnectedAccounts;

      const total = filteredPosts.length;
      const totalPages = Math.max(1, Math.ceil(total / limit));
      const safePage = Math.min(page, totalPages);
      const offset = (safePage - 1) * limit;
      const paginatedPosts = filteredPosts.slice(offset, offset + limit);

      return res.status(200).json({
        success: true,
        filters,
        overview: {
          totalPosts: total,
          draftPosts: byStatus.DRAFT,
          scheduledPosts: byStatus.SCHEDULED,
          publishedPosts: byStatus.PUBLISHED,
          failedPosts: byStatus.FAILED,
          totalAccounts: filteredAccounts.length,
          manuallyAddedAccounts,
          oauthConnectedAccounts
        },
        byStatus,
        byPlatform,
        postsOverTime,
        liveMetricsStatus: {
          available: oauthConnectedAccounts > 0 && false, // No live platform telemetry API connected
          message: 'Live platform analytics are unavailable for manually added accounts.'
        },
        pagination: {
          page: safePage,
          limit,
          total,
          totalPages
        },
        posts: paginatedPosts
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/analytics/export
   */
  static async exportAnalyticsCsv(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required to export analytics.' });
      }

      const filters = SocialController.resolveAnalyticsDateRange(req.query || {});
      const { filteredPosts } = await SocialController.queryAnalyticsDataset(userId, filters);

      const escapeCsv = (val) => {
        const s = String(val ?? '');
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };

      const header = [
        'Post ID',
        'Title',
        'Caption',
        'Platforms',
        'Status',
        'Created Date',
        'Scheduled Date',
        'Scheduled Time',
        'Views',
        'Likes',
        'Comments',
        'Shares',
        'Engagement Rate',
        'Data Source'
      ].join(',');

      const lines = filteredPosts.map((p) =>
        [
          p.id,
          p.title,
          p.content,
          p.platforms.join(' | '),
          p.status,
          p.createdDate,
          p.scheduledDate,
          p.scheduledTime,
          'N/A (No API)',
          'N/A (No API)',
          'N/A (No API)',
          'N/A (No API)',
          'N/A (No API)',
          'Internal Zunme MySQL'
        ]
          .map(escapeCsv)
          .join(',')
      );

      const csv = [header, ...lines].join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="zunme-social-analytics.csv"');
      return res.status(200).send(csv);
    } catch (err) {
      return res.status(err.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  // ==========================================================================
  // SOCIAL MEDIA CAMPAIGN MANAGEMENT (Task 9)
  // ==========================================================================

  static formatCampaignRow(row, assignedPosts = []) {
    let platforms = [];
    try {
      const parsed = JSON.parse(row.platforms_json || '[]');
      if (Array.isArray(parsed)) platforms = parsed.map((p) => String(p).toLowerCase());
    } catch {}
    return {
      id: row.id,
      userId: row.user_id,
      name: row.name,
      description: row.description || '',
      objective: row.objective || 'Brand Awareness',
      targetAudience: row.target_audience || '',
      startDate: row.start_date,
      endDate: row.end_date,
      platforms,
      status: row.status || 'DRAFT',
      assignedReviewerId: row.assigned_reviewer_id || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      postCount: assignedPosts.length,
      draftCount: assignedPosts.filter((p) => String(p.status).toUpperCase() === 'DRAFT').length,
      scheduledCount: assignedPosts.filter((p) => String(p.status).toUpperCase() === 'SCHEDULED').length,
      publishedCount: assignedPosts.filter((p) => String(p.status).toUpperCase() === 'PUBLISHED').length,
      failedCount: assignedPosts.filter((p) => String(p.status).toUpperCase() === 'FAILED').length,
      pendingApprovalCount: assignedPosts.filter((p) => String(p.approval_status || 'DRAFT').toUpperCase() === 'PENDING_APPROVAL').length,
      approvedCount: assignedPosts.filter((p) => String(p.approval_status || 'DRAFT').toUpperCase() === 'APPROVED').length
    };
  }

  /**
   * GET /api/social/campaigns
   */
  static async listCampaigns(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const [campaignRows] = await pool.query(
        'SELECT * FROM social_campaigns WHERE user_id = ? ORDER BY created_at DESC',
        [userId]
      );
      const [linkRows] = await pool.query(
        `SELECT scp.campaign_id, sp.id as post_id, sp.status, sp.approval_status
         FROM social_campaign_posts scp
         JOIN social_posts sp ON sp.id = scp.post_id
         WHERE scp.user_id = ?`,
        [userId]
      );

      const postsByCampaign = new Map();
      for (const lr of linkRows) {
        if (!postsByCampaign.has(lr.campaign_id)) postsByCampaign.set(lr.campaign_id, []);
        postsByCampaign.get(lr.campaign_id).push(lr);
      }

      const campaigns = campaignRows.map((c) =>
        SocialController.formatCampaignRow(c, postsByCampaign.get(c.id) || [])
      );

      const overview = {
        totalCampaigns: campaigns.length,
        activeCampaigns: campaigns.filter((c) => c.status === 'ACTIVE').length,
        draftCampaigns: campaigns.filter((c) => c.status === 'DRAFT').length,
        pausedCampaigns: campaigns.filter((c) => c.status === 'PAUSED').length,
        completedCampaigns: campaigns.filter((c) => c.status === 'COMPLETED').length,
        totalPostsAssigned: linkRows.length
      };

      return res.status(200).json({ success: true, overview, campaigns });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/campaigns
   */
  static async createCampaign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const {
        name,
        description = '',
        objective = 'Brand Awareness',
        targetAudience = '',
        startDate,
        endDate,
        platforms = ['instagram'],
        status = 'DRAFT'
      } = req.body || {};

      if (!name || !String(name).trim()) {
        return res.status(400).json({ success: false, error: 'Campaign name is required.' });
      }
      if (!startDate || !endDate) {
        return res.status(400).json({ success: false, error: 'Start date and end date are required.' });
      }
      if (String(startDate) > String(endDate)) {
        return res.status(400).json({ success: false, error: 'Start date cannot be after end date.' });
      }

      const validStatuses = ['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED'];
      const safeStatus = validStatuses.includes(String(status).toUpperCase())
        ? String(status).toUpperCase()
        : 'DRAFT';

      const safePlatforms = Array.isArray(platforms) && platforms.length > 0
        ? platforms.map((p) => String(p).toLowerCase())
        : ['instagram'];

      const id = 'scamp_' + crypto.randomBytes(5).toString('hex');
      const pool = getPool();
      await pool.query(
        `INSERT INTO social_campaigns (id, user_id, name, description, objective, target_audience, start_date, end_date, platforms_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          userId,
          String(name).trim(),
          String(description || '').trim(),
          String(objective || 'Brand Awareness').trim(),
          String(targetAudience || '').trim(),
          String(startDate),
          String(endDate),
          JSON.stringify(safePlatforms),
          safeStatus
        ]
      );

      const [rows] = await pool.query('SELECT * FROM social_campaigns WHERE id = ?', [id]);
      return res.status(201).json({
        success: true,
        campaign: SocialController.formatCampaignRow(rows[0], [])
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/campaigns/:id
   */
  static async getCampaignDetail(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const pool = getPool();
      const [cRows] = await pool.query(
        'SELECT * FROM social_campaigns WHERE id = ? AND user_id = ?',
        [id, userId]
      );
      if (cRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found or unauthorized.' });
      }

      const [postRows] = await pool.query(
        `SELECT sp.*
         FROM social_campaign_posts scp
         JOIN social_posts sp ON sp.id = scp.post_id
         WHERE scp.campaign_id = ? AND scp.user_id = ?
         ORDER BY sp.scheduled_date ASC, sp.scheduled_time ASC`,
        [id, userId]
      );
      const userMap = await SocialController.fetchUsersMap(pool);
      const enrichedPosts = postRows.map((r) => SocialController.enrichPostWithUsers(r, userMap));

      return res.status(200).json({
        success: true,
        campaign: SocialController.formatCampaignRow(cRows[0], enrichedPosts),
        posts: enrichedPosts,
        liveMetricsStatus: {
          available: false,
          message: 'Live platform analytics are unavailable for manually added accounts.'
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/social/campaigns/:id
   */
  static async updateCampaign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const { name, description, objective, targetAudience, startDate, endDate, platforms, status } = req.body || {};

      if (startDate && endDate && String(startDate) > String(endDate)) {
        return res.status(400).json({ success: false, error: 'Start date cannot be after end date.' });
      }

      const validStatuses = ['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED'];
      const safeStatus = status && validStatuses.includes(String(status).toUpperCase())
        ? String(status).toUpperCase()
        : null;

      const platformsJson = Array.isArray(platforms) && platforms.length > 0
        ? JSON.stringify(platforms.map((p) => String(p).toLowerCase()))
        : null;

      const pool = getPool();
      const [result] = await pool.query(
        `UPDATE social_campaigns
         SET name = COALESCE(?, name),
             description = COALESCE(?, description),
             objective = COALESCE(?, objective),
             target_audience = COALESCE(?, target_audience),
             start_date = COALESCE(?, start_date),
             end_date = COALESCE(?, end_date),
             platforms_json = COALESCE(?, platforms_json),
             status = COALESCE(?, status)
         WHERE id = ? AND user_id = ?`,
        [
          name ? String(name).trim() : null,
          description !== undefined ? String(description).trim() : null,
          objective ? String(objective).trim() : null,
          targetAudience !== undefined ? String(targetAudience).trim() : null,
          startDate || null,
          endDate || null,
          platformsJson,
          safeStatus,
          id,
          userId
        ]
      );

      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found or unauthorized.' });
      }

      const [cRows] = await pool.query('SELECT * FROM social_campaigns WHERE id = ?', [id]);
      const [postRows] = await pool.query(
        `SELECT sp.id, sp.status FROM social_campaign_posts scp JOIN social_posts sp ON sp.id = scp.post_id WHERE scp.campaign_id = ?`,
        [id]
      );
      return res.status(200).json({
        success: true,
        campaign: SocialController.formatCampaignRow(cRows[0], postRows)
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/social/campaigns/:id
   */
  static async deleteCampaign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const pool = getPool();
      const [result] = await pool.query('DELETE FROM social_campaigns WHERE id = ? AND user_id = ?', [id, userId]);
      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found or unauthorized.' });
      }
      return res.status(200).json({ success: true, id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/campaigns/:id/posts
   */
  static async assignPostToCampaign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id: campaignId } = req.params;
      const { postId } = req.body || {};
      if (!postId) {
        return res.status(400).json({ success: false, error: 'postId is required.' });
      }

      const pool = getPool();
      const [cRows] = await pool.query('SELECT id FROM social_campaigns WHERE id = ? AND user_id = ?', [campaignId, userId]);
      if (cRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found or unauthorized.' });
      }

      const [pRows] = await pool.query('SELECT id FROM social_posts WHERE id = ? AND user_id = ?', [postId, userId]);
      if (pRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found or unauthorized.' });
      }

      const [dup] = await pool.query(
        'SELECT id FROM social_campaign_posts WHERE campaign_id = ? AND post_id = ?',
        [campaignId, postId]
      );
      if (dup.length > 0) {
        return res.status(409).json({ success: false, error: 'Post is already assigned to this campaign.' });
      }

      const linkId = 'scp_' + crypto.randomBytes(5).toString('hex');
      await pool.query(
        'INSERT INTO social_campaign_posts (id, campaign_id, post_id, user_id) VALUES (?, ?, ?, ?)',
        [linkId, campaignId, postId, userId]
      );

      return res.status(201).json({ success: true, id: linkId, campaignId, postId });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ success: false, error: 'Post is already assigned to this campaign.' });
      }
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * DELETE /api/social/campaigns/:id/posts/:postId
   */
  static async removePostFromCampaign(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id: campaignId, postId } = req.params;
      const pool = getPool();
      const [result] = await pool.query(
        'DELETE FROM social_campaign_posts WHERE campaign_id = ? AND post_id = ? AND user_id = ?',
        [campaignId, postId, userId]
      );
      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Campaign post assignment not found or unauthorized.' });
      }
      return res.status(200).json({ success: true, campaignId, postId });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/campaigns/:id/export
   */
  static async exportCampaignCsv(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const pool = getPool();
      const [cRows] = await pool.query('SELECT * FROM social_campaigns WHERE id = ? AND user_id = ?', [id, userId]);
      if (cRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found or unauthorized.' });
      }
      const campaign = SocialController.formatCampaignRow(cRows[0]);
      const [postRows] = await pool.query(
        `SELECT sp.*,
                cu.name AS creator_name, cu.email AS creator_email,
                ru.name AS reviewer_name, ru.email AS reviewer_email
         FROM social_campaign_posts scp
         JOIN social_posts sp ON sp.id = scp.post_id
         LEFT JOIN users cu ON cu.id = COALESCE(sp.assigned_creator_id, sp.user_id)
         LEFT JOIN users ru ON ru.id = sp.assigned_reviewer_id
         WHERE scp.campaign_id = ? AND scp.user_id = ?
         ORDER BY sp.scheduled_date ASC, sp.scheduled_time ASC`,
        [id, userId]
      );

      const escapeCsv = (val) => {
        const s = String(val ?? '');
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };

      const header = [
        'Campaign ID',
        'Campaign Name',
        'Campaign Status',
        'Objective',
        'Target Audience',
        'Start Date',
        'End Date',
        'Campaign Platforms',
        'Post ID',
        'Post Title',
        'Post Status',
        'Scheduled Date',
        'Scheduled Time',
        'Views',
        'Likes',
        'Comments',
        'Shares',
        'Engagement Rate'
      ].join(',');

      const rows = postRows.length > 0
        ? postRows.map((p) => [
            campaign.id,
            campaign.name,
            campaign.status,
            campaign.objective,
            campaign.targetAudience,
            campaign.startDate,
            campaign.endDate,
            campaign.platforms.join(' | '),
            p.id,
            p.title,
            p.status,
            p.scheduled_date,
            p.scheduled_time || '09:00',
            'N/A (No API)',
            'N/A (No API)',
            'N/A (No API)',
            'N/A (No API)',
            'N/A (No API)'
          ])
        : [[
            campaign.id,
            campaign.name,
            campaign.status,
            campaign.objective,
            campaign.targetAudience,
            campaign.startDate,
            campaign.endDate,
            campaign.platforms.join(' | '),
            'No posts assigned',
            '', '', '', '', 'N/A', 'N/A', 'N/A', 'N/A', 'N/A'
          ]];

      const csv = [header, ...rows.map((r) => r.map(escapeCsv).join(','))].join('\r\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="campaign-${campaign.id}.csv"`);
      return res.status(200).send(csv);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  // ==========================================================================
  // CONTENT APPROVAL & TEAM COLLABORATION (Task 10)
  // ==========================================================================

  static async fetchUsersMap(pool) {
    const [uRows] = await pool.query('SELECT id, name, email, role FROM users');
    const map = new Map();
    for (const u of uRows) {
      map.set(u.id, u);
    }
    return map;
  }

  static enrichPostWithUsers(post, userMap) {
    const creatorId = post.assigned_creator_id || post.user_id;
    const creator = creatorId ? userMap.get(creatorId) : null;
    const reviewerId = post.reviewed_by || post.assigned_reviewer_id;
    const reviewer = reviewerId ? userMap.get(reviewerId) : null;
    return {
      ...post,
      creator_name: creator?.name || null,
      creator_email: creator?.email || null,
      reviewer_name: reviewer?.name || null,
      reviewer_email: reviewer?.email || null
    };
  }

  static async getEffectiveSocialRole(pool, reqUser) {
    if (!reqUser?.id || reqUser?.isGuest) return 'GUEST';
    const sysRole = String(reqUser.role || 'USER').toUpperCase();
    if (sysRole === 'ADMIN' || sysRole === 'SUPER_ADMIN') return 'ADMIN';
    const [rows] = await pool.query('SELECT team_role FROM social_team_members WHERE user_id = ?', [reqUser.id]);
    if (rows.length > 0 && rows[0].team_role) {
      return String(rows[0].team_role).toUpperCase();
    }
    return 'CREATOR';
  }

  static async createSocialNotification(pool, { userId, type, title, message, postId = null, campaignId = null, actorId = null }) {
    if (!userId || userId === actorId) return null;
    const id = 'snotif_' + crypto.randomBytes(5).toString('hex');
    await pool.query(
      `INSERT INTO social_notifications (id, user_id, type, title, message, post_id, campaign_id, actor_id, is_read)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [id, userId, type, title, message, postId, campaignId, actorId]
    );
    return id;
  }

  static async recordApprovalHistory(pool, { postId, actorId, actorName, actorRole, action, fromStatus = null, toStatus = null, comment = null }) {
    const id = 'spah_' + crypto.randomBytes(5).toString('hex');
    await pool.query(
      `INSERT INTO social_post_approval_history (id, post_id, actor_id, actor_name, actor_role, action, from_status, to_status, comment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, postId, actorId, actorName || null, actorRole || 'CREATOR', action, fromStatus, toStatus, comment]
    );
    return id;
  }

  /**
   * GET /api/social/team
   */
  static async listTeamMembers(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const myRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const [uRows] = await pool.query('SELECT id, name, email, role AS system_role FROM users ORDER BY name ASC, email ASC');
      const [stmRows] = await pool.query('SELECT user_id, team_role FROM social_team_members');
      const stmMap = new Map(stmRows.map((s) => [s.user_id, s.team_role]));
      const members = uRows.map((r) => {
        const sys = String(r.system_role || 'USER').toUpperCase();
        const teamRole = stmMap.get(r.id);
        const effectiveRole = (sys === 'ADMIN' || sys === 'SUPER_ADMIN')
          ? 'ADMIN'
          : String(teamRole || 'CREATOR').toUpperCase();
        return {
          id: r.id,
          name: r.name || r.email,
          email: r.email,
          systemRole: sys,
          teamRole: effectiveRole
        };
      });
      return res.status(200).json({ success: true, myRole, members: buildTeamMembersForRole(members, myRole, userId) });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/social/team/:userId
   */
  static async updateTeamMemberRole(req, res) {
    try {
      const actorId = req.user?.id;
      if (!actorId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const actorRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      if (actorRole !== 'ADMIN') {
        return res.status(403).json({ success: false, error: 'Only Admins can manage team roles and permissions.' });
      }
      const targetUserId = req.params.userId;
      const nextRole = String(req.body?.teamRole || '').toUpperCase();
      if (!['CREATOR', 'REVIEWER', 'ADMIN'].includes(nextRole)) {
        return res.status(400).json({ success: false, error: 'teamRole must be CREATOR, REVIEWER, or ADMIN.' });
      }
      const [uRows] = await pool.query('SELECT id, name, email FROM users WHERE id = ?', [targetUserId]);
      if (uRows.length === 0) {
        return res.status(404).json({ success: false, error: 'User not found.' });
      }
      const id = 'stm_' + crypto.randomBytes(5).toString('hex');
      await pool.query(
        `INSERT INTO social_team_members (id, user_id, team_role, assigned_by)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE team_role = VALUES(team_role), assigned_by = VALUES(assigned_by)`,
        [id, targetUserId, nextRole, actorId]
      );
      return res.status(200).json({
        success: true,
        member: {
          id: uRows[0].id,
          name: uRows[0].name || uRows[0].email,
          email: uRows[0].email,
          teamRole: nextRole
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/approvals
   */
  static async listApprovalQueue(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const myRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const statusFilter = req.query?.status ? String(req.query.status).toUpperCase() : null;

      const baseWhere = myRole === 'ADMIN'
        ? '1=1'
        : '(sp.user_id = ? OR sp.assigned_creator_id = ? OR sp.assigned_reviewer_id = ?)';
      const baseParams = myRole === 'ADMIN' ? [] : [userId, userId, userId];

      const [rawPosts] = await pool.query(
        `SELECT sp.*,
                MAX(sc.id) AS campaign_id,
                MAX(sc.name) AS campaign_name
         FROM social_posts sp
         LEFT JOIN social_campaign_posts scp ON scp.post_id = sp.id
         LEFT JOIN social_campaigns sc ON sc.id = scp.campaign_id
         WHERE ${baseWhere}
         GROUP BY sp.id
         ORDER BY COALESCE(sp.submitted_at, sp.created_at) DESC`,
        baseParams
      );
      const userMap = await SocialController.fetchUsersMap(pool);
      const allRows = rawPosts.map((r) => SocialController.enrichPostWithUsers(r, userMap));

      const counts = {
        all: allRows.length,
        DRAFT: allRows.filter((r) => (r.approval_status || 'DRAFT') === 'DRAFT').length,
        PENDING_APPROVAL: allRows.filter((r) => r.approval_status === 'PENDING_APPROVAL').length,
        APPROVED: allRows.filter((r) => r.approval_status === 'APPROVED').length,
        REJECTED: allRows.filter((r) => r.approval_status === 'REJECTED').length,
        CHANGES_REQUESTED: allRows.filter((r) => r.approval_status === 'CHANGES_REQUESTED').length
      };

      const posts = statusFilter && statusFilter !== 'ALL'
        ? allRows.filter((r) => (r.approval_status || 'DRAFT') === statusFilter)
        : allRows;

      return res.status(200).json({ success: true, myRole, counts, posts });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/posts/:id/approval
   */
  static async getPostApprovalDetails(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const myRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const { id } = req.params;

      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found.' });
      }
      const userMap = await SocialController.fetchUsersMap(pool);
      const post = SocialController.enrichPostWithUsers(rows[0], userMap);
      const hasAccess =
        myRole === 'ADMIN' ||
        post.user_id === userId ||
        post.assigned_creator_id === userId ||
        post.assigned_reviewer_id === userId;
      if (!hasAccess) {
        return res.status(403).json({ success: false, error: 'Unauthorized to view this post approval thread.' });
      }

      const [comments] = await pool.query(
        'SELECT * FROM social_post_comments WHERE post_id = ? ORDER BY created_at ASC',
        [id]
      );
      const [history] = await pool.query(
        'SELECT * FROM social_post_approval_history WHERE post_id = ? ORDER BY created_at DESC',
        [id]
      );

      return res.status(200).json({ success: true, myRole, post, comments, history });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/posts/:id/assign
   */
  static async assignPostTeam(req, res) {
    try {
      const actorId = req.user?.id;
      if (!actorId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const actorRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const { id } = req.params;
      const { assignedCreatorId, assignedReviewerId } = req.body || {};

      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found.' });
      }
      const post = rows[0];

      const [campRows] = await pool.query(
        `SELECT sc.user_id FROM social_campaign_posts scp JOIN social_campaigns sc ON sc.id = scp.campaign_id WHERE scp.post_id = ?`,
        [id]
      );
      const isCampaignOwner = campRows.some((c) => c.user_id === actorId);
      const canAssign = actorRole === 'ADMIN' || post.user_id === actorId || isCampaignOwner;
      if (!canAssign) {
        return res.status(403).json({ success: false, error: 'Only Admins, post owners, or campaign owners can assign team members.' });
      }

      const nextCreator = assignedCreatorId !== undefined ? (assignedCreatorId || null) : post.assigned_creator_id;
      const nextReviewer = assignedReviewerId !== undefined ? (assignedReviewerId || null) : post.assigned_reviewer_id;

      await pool.query(
        'UPDATE social_posts SET assigned_creator_id = ?, assigned_reviewer_id = ? WHERE id = ?',
        [nextCreator, nextReviewer, id]
      );

      if (assignedReviewerId && assignedReviewerId !== post.assigned_reviewer_id) {
        await SocialController.recordApprovalHistory(pool, {
          postId: id,
          actorId,
          actorName: req.user.name || req.user.email,
          actorRole,
          action: 'ASSIGNED_REVIEWER',
          fromStatus: post.approval_status,
          toStatus: post.approval_status,
          comment: `Assigned reviewer ${assignedReviewerId}`
        });
        await SocialController.createSocialNotification(pool, {
          userId: assignedReviewerId,
          type: 'TEAM_ASSIGNMENT',
          title: 'Assigned as Post Reviewer',
          message: `You were assigned to review "${post.title}".`,
          postId: id,
          actorId
        });
      }

      if (assignedCreatorId && assignedCreatorId !== post.assigned_creator_id) {
        await SocialController.recordApprovalHistory(pool, {
          postId: id,
          actorId,
          actorName: req.user.name || req.user.email,
          actorRole,
          action: 'ASSIGNED_CREATOR',
          fromStatus: post.approval_status,
          toStatus: post.approval_status,
          comment: `Assigned creator ${assignedCreatorId}`
        });
        await SocialController.createSocialNotification(pool, {
          userId: assignedCreatorId,
          type: 'TEAM_ASSIGNMENT',
          title: 'Assigned to Social Post',
          message: `You were assigned as creator on "${post.title}".`,
          postId: id,
          actorId
        });
      }

      const [updated] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      return res.status(200).json({ success: true, post: updated[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/posts/:id/submit-approval
   */
  static async submitPostForApproval(req, res) {
    try {
      const actorId = req.user?.id;
      if (!actorId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const actorRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const { id } = req.params;
      const { reviewerId, comment } = req.body || {};

      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found.' });
      }
      const post = rows[0];
      const isCreatorOrOwner = post.user_id === actorId || post.assigned_creator_id === actorId;
      if (!isCreatorOrOwner && actorRole !== 'ADMIN') {
        return res.status(403).json({ success: false, error: 'Only the assigned creator, owner, or Admin can submit this post for approval.' });
      }

      const currentStatus = post.approval_status || 'DRAFT';
      if (!['DRAFT', 'CHANGES_REQUESTED', 'REJECTED'].includes(currentStatus)) {
        return res.status(400).json({
          success: false,
          error: `Cannot submit post from status ${currentStatus}.`
        });
      }

      const nextReviewer = reviewerId || post.assigned_reviewer_id || null;
      const isResubmit = currentStatus === 'CHANGES_REQUESTED' || currentStatus === 'REJECTED';
      const actionName = isResubmit ? 'RESUBMITTED' : 'SUBMITTED';

      await pool.query(
        `UPDATE social_posts
         SET approval_status = 'PENDING_APPROVAL',
             assigned_reviewer_id = COALESCE(?, assigned_reviewer_id),
             submitted_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [nextReviewer, id]
      );

      await SocialController.recordApprovalHistory(pool, {
        postId: id,
        actorId,
        actorName: req.user.name || req.user.email,
        actorRole,
        action: actionName,
        fromStatus: currentStatus,
        toStatus: 'PENDING_APPROVAL',
        comment: comment ? String(comment).trim() : null
      });

      if (comment && String(comment).trim()) {
        const cid = 'spc_' + crypto.randomBytes(5).toString('hex');
        await pool.query(
          `INSERT INTO social_post_comments (id, post_id, user_id, user_name, user_role, comment, decision)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [cid, id, actorId, req.user.name || req.user.email, actorRole, String(comment).trim(), actionName]
        );
      }

      if (nextReviewer) {
        await SocialController.createSocialNotification(pool, {
          userId: nextReviewer,
          type: isResubmit ? 'POST_RESUBMITTED' : 'APPROVAL_REQUEST',
          title: isResubmit ? 'Post Resubmitted for Approval' : 'New Content Approval Request',
          message: `${req.user.name || req.user.email} ${isResubmit ? 'resubmitted' : 'submitted'} "${post.title}" for your review.`,
          postId: id,
          actorId
        });
      }

      const [updated] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      return res.status(200).json({ success: true, post: updated[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/posts/:id/review
   */
  static async reviewPost(req, res) {
    try {
      const actorId = req.user?.id;
      if (!actorId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const actorRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const { id } = req.params;
      const decision = String(req.body?.decision || '').toUpperCase();
      const comment = req.body?.comment ? String(req.body.comment).trim() : '';

      if (!['APPROVED', 'REJECTED', 'CHANGES_REQUESTED'].includes(decision)) {
        return res.status(400).json({ success: false, error: 'Decision must be APPROVED, REJECTED, or CHANGES_REQUESTED.' });
      }
      if ((decision === 'REJECTED' || decision === 'CHANGES_REQUESTED') && !comment) {
        return res.status(400).json({ success: false, error: 'A reviewer comment is required when rejecting or requesting changes.' });
      }

      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found.' });
      }
      const post = rows[0];

      if (actorRole !== 'ADMIN') {
        return res.status(403).json({
          success: false,
          error: 'Only ADMIN or SUPER_ADMIN can approve, reject, or request changes.'
        });
      }

      if (post.approval_status !== 'PENDING_APPROVAL') {
        return res.status(400).json({
          success: false,
          error: `Post cannot be reviewed from status ${post.approval_status || 'DRAFT'}. It must be PENDING_APPROVAL.`
        });
      }

      // Strictly update approval_status only; never mark post.status as PUBLISHED
      await pool.query(
        `UPDATE social_posts
         SET approval_status = ?, reviewed_at = CURRENT_TIMESTAMP, reviewed_by = ?
         WHERE id = ?`,
        [decision, actorId, id]
      );

      await SocialController.recordApprovalHistory(pool, {
        postId: id,
        actorId,
        actorName: req.user.name || req.user.email,
        actorRole,
        action: decision,
        fromStatus: 'PENDING_APPROVAL',
        toStatus: decision,
        comment: comment || null
      });

      if (comment) {
        const cid = 'spc_' + crypto.randomBytes(5).toString('hex');
        await pool.query(
          `INSERT INTO social_post_comments (id, post_id, user_id, user_name, user_role, comment, decision)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [cid, id, actorId, req.user.name || req.user.email, actorRole, comment, decision]
        );
      }

      const notifType = decision === 'APPROVED'
        ? 'POST_APPROVED'
        : decision === 'REJECTED'
          ? 'POST_REJECTED'
          : 'CHANGES_REQUESTED';
      const notifTitle = decision === 'APPROVED'
        ? 'Post Approved'
        : decision === 'REJECTED'
          ? 'Post Rejected'
          : 'Changes Requested on Post';
      const notifMsg = `${req.user.name || req.user.email} marked "${post.title}" as ${decision.replace('_', ' ')}${comment ? `: "${comment}"` : '.'}`;

      const targets = new Set([post.user_id, post.assigned_creator_id].filter(Boolean));
      for (const targetUid of targets) {
        await SocialController.createSocialNotification(pool, {
          userId: targetUid,
          type: notifType,
          title: notifTitle,
          message: notifMsg,
          postId: id,
          actorId
        });
      }

      const [updated] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      return res.status(200).json({ success: true, post: updated[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/posts/:id/comments
   */
  static async addPostComment(req, res) {
    try {
      const actorId = req.user?.id;
      if (!actorId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const actorRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const { id } = req.params;
      const comment = req.body?.comment ? String(req.body.comment).trim() : '';
      if (!comment) {
        return res.status(400).json({ success: false, error: 'Comment text is required.' });
      }

      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found.' });
      }
      const post = rows[0];
      const hasAccess =
        actorRole === 'ADMIN' ||
        post.user_id === actorId ||
        post.assigned_creator_id === actorId ||
        post.assigned_reviewer_id === actorId;
      if (!hasAccess) {
        return res.status(403).json({ success: false, error: 'Unauthorized to comment on this post.' });
      }

      const cid = 'spc_' + crypto.randomBytes(5).toString('hex');
      await pool.query(
        `INSERT INTO social_post_comments (id, post_id, user_id, user_name, user_role, comment)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [cid, id, actorId, req.user.name || req.user.email, actorRole, comment]
      );
      await SocialController.recordApprovalHistory(pool, {
        postId: id,
        actorId,
        actorName: req.user.name || req.user.email,
        actorRole,
        action: 'COMMENTED',
        fromStatus: post.approval_status,
        toStatus: post.approval_status,
        comment
      });

      const [cRows] = await pool.query('SELECT * FROM social_post_comments WHERE id = ?', [cid]);
      return res.status(201).json({ success: true, comment: cRows[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/campaigns/:id/assign-reviewer
   */
  static async assignCampaignReviewer(req, res) {
    try {
      const actorId = req.user?.id;
      if (!actorId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const actorRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const { id } = req.params;
      const { reviewerId, applyToPosts = true } = req.body || {};

      const [cRows] = await pool.query('SELECT * FROM social_campaigns WHERE id = ?', [id]);
      if (cRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Campaign not found.' });
      }
      const campaign = cRows[0];
      if (campaign.user_id !== actorId && actorRole !== 'ADMIN') {
        return res.status(403).json({ success: false, error: 'Only the campaign owner or Admin can assign a campaign reviewer.' });
      }

      await pool.query('UPDATE social_campaigns SET assigned_reviewer_id = ? WHERE id = ?', [reviewerId || null, id]);

      if (applyToPosts && reviewerId) {
        await pool.query(
          `UPDATE social_posts sp
           JOIN social_campaign_posts scp ON scp.post_id = sp.id
           SET sp.assigned_reviewer_id = ?
           WHERE scp.campaign_id = ? AND (sp.assigned_reviewer_id IS NULL OR sp.assigned_reviewer_id = '')`,
          [reviewerId, id]
        );
      }

      if (reviewerId) {
        await SocialController.createSocialNotification(pool, {
          userId: reviewerId,
          type: 'TEAM_ASSIGNMENT',
          title: 'Assigned as Campaign Reviewer',
          message: `You were assigned as reviewer for campaign "${campaign.name}".`,
          campaignId: id,
          actorId
        });
      }

      return res.status(200).json({ success: true, campaignId: id, assignedReviewerId: reviewerId || null });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/notifications
   */
  static async listNotifications(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const [rows] = await pool.query(
        'SELECT * FROM social_notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50',
        [userId]
      );
      const unreadCount = rows.filter((r) => !r.is_read).length;
      return res.status(200).json({ success: true, unreadCount, notifications: rows });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PATCH /api/social/notifications/:id/read
   */
  static async markNotificationRead(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const [result] = await pool.query(
        'UPDATE social_notifications SET is_read = 1 WHERE id = ? AND user_id = ?',
        [req.params.id, userId]
      );
      if (result.affectedRows === 0) {
        return res.status(404).json({ success: false, error: 'Notification not found.' });
      }
      return res.status(200).json({ success: true, id: req.params.id });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/notifications/read-all
   */
  static async markAllNotificationsRead(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      await pool.query('UPDATE social_notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0', [userId]);
      return res.status(200).json({ success: true });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  // ==========================================================================
  // SCHEDULING AUTOMATION, TIMEZONE & REMINDER SYSTEM (Task 11)
  // ==========================================================================

  /**
   * GET /api/social/settings/automation
   */
  static async getAutomationSettings(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const [rows] = await pool.query('SELECT * FROM social_user_settings WHERE user_id = ?', [userId]);
      const cfg = rows[0] || {
        user_id: userId,
        timezone: 'UTC',
        reminder_24h_enabled: 1,
        reminder_1h_enabled: 1,
        reminder_due_enabled: 1,
        reminder_overdue_enabled: 1
      };
      return res.status(200).json({
        success: true,
        settings: {
          timezone: normalizeTimeZone(cfg.timezone),
          reminder24hEnabled: Boolean(cfg.reminder_24h_enabled),
          reminder1hEnabled: Boolean(cfg.reminder_1h_enabled),
          reminderDueEnabled: Boolean(cfg.reminder_due_enabled),
          reminderOverdueEnabled: Boolean(cfg.reminder_overdue_enabled)
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * PUT /api/social/settings/automation
   */
  static async updateAutomationSettings(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const {
        timezone = 'UTC',
        reminder24hEnabled = true,
        reminder1hEnabled = true,
        reminderDueEnabled = true,
        reminderOverdueEnabled = true
      } = req.body || {};

      const safeTz = normalizeTimeZone(timezone);
      await pool.query(
        `INSERT INTO social_user_settings
         (user_id, timezone, reminder_24h_enabled, reminder_1h_enabled, reminder_due_enabled, reminder_overdue_enabled)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           timezone = VALUES(timezone),
           reminder_24h_enabled = VALUES(reminder_24h_enabled),
           reminder_1h_enabled = VALUES(reminder_1h_enabled),
           reminder_due_enabled = VALUES(reminder_due_enabled),
           reminder_overdue_enabled = VALUES(reminder_overdue_enabled)`,
        [
          userId,
          safeTz,
          reminder24hEnabled ? 1 : 0,
          reminder1hEnabled ? 1 : 0,
          reminderDueEnabled ? 1 : 0,
          reminderOverdueEnabled ? 1 : 0
        ]
      );

      return res.status(200).json({
        success: true,
        settings: {
          timezone: safeTz,
          reminder24hEnabled: Boolean(reminder24hEnabled),
          reminder1hEnabled: Boolean(reminder1hEnabled),
          reminderDueEnabled: Boolean(reminderDueEnabled),
          reminderOverdueEnabled: Boolean(reminderOverdueEnabled)
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * GET /api/social/automation/overview
   */
  static async getAutomationOverview(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const pool = getPool();
      const myRole = await SocialController.getEffectiveSocialRole(pool, req.user);

      const [cfgRows] = await pool.query('SELECT * FROM social_user_settings WHERE user_id = ?', [userId]);
      const userTz = normalizeTimeZone(cfgRows[0]?.timezone || 'UTC');

      const { platform, campaignId, status, date } = req.query || {};
      const whereScope = myRole === 'ADMIN'
        ? '1=1'
        : '(sp.user_id = ? OR sp.assigned_creator_id = ? OR sp.assigned_reviewer_id = ?)';
      const scopeParams = myRole === 'ADMIN' ? [] : [userId, userId, userId];

      const [rawPosts] = await pool.query(
        `SELECT sp.*,
                MAX(sc.id) AS campaign_id,
                MAX(sc.name) AS campaign_name
         FROM social_posts sp
         LEFT JOIN social_campaign_posts scp ON scp.post_id = sp.id
         LEFT JOIN social_campaigns sc ON sc.id = scp.campaign_id
         WHERE ${whereScope}
         GROUP BY sp.id
         ORDER BY COALESCE(sp.scheduled_at_utc, sp.created_at) ASC`,
        scopeParams
      );

      const [remRows] = await pool.query(
        `SELECT sr.*, sp.title AS post_title, sp.platform AS post_platform
         FROM social_reminders sr
         JOIN social_posts sp ON sp.id = sr.post_id
         WHERE sr.user_id = ?
         ORDER BY sr.created_at DESC
         LIMIT 50`,
        [userId]
      );

      const [lockRows] = await pool.query(
        "SELECT last_run_at, last_result_json FROM social_scheduler_locks WHERE lock_name = 'social_reminder_worker'"
      );

      const userMap = await SocialController.fetchUsersMap(pool);
      const remByPost = new Map();
      for (const r of remRows) {
        if (!remByPost.has(r.post_id)) remByPost.set(r.post_id, []);
        remByPost.get(r.post_id).push(r);
      }

      const now = new Date();
      const nowMs = now.getTime();
      const todayInUserTz = formatDateInTimeZone(now, userTz).dateStr;
      const FIFTEEN_MIN_MS = 15 * 60 * 1000;

      const enriched = rawPosts.map((p) => {
        const withUsers = SocialController.enrichPostWithUsers(p, userMap);
        const utcDate = parseMySqlUtcDate(p.scheduled_at_utc) || toUtcDate(p.scheduled_date, p.scheduled_time || '09:00', p.timezone || 'UTC');
        const localDisplay = utcDate ? formatDateInTimeZone(utcDate, userTz) : { dateStr: p.scheduled_date, timeStr: p.scheduled_time || '09:00' };
        return {
          ...withUsers,
          scheduled_at_utc_iso: utcDate ? utcDate.toISOString() : null,
          display_date: localDisplay.dateStr,
          display_time: localDisplay.timeStr,
          display_timezone: userTz,
          reminders: remByPost.get(p.id) || []
        };
      }).filter((p) => {
        if (platform && platform !== 'ALL') {
          const pltMatch = String(p.platform || '').toLowerCase() === String(platform).toLowerCase() ||
            String(p.platforms_json || '').toLowerCase().includes(String(platform).toLowerCase());
          if (!pltMatch) return false;
        }
        if (campaignId && campaignId !== 'ALL' && p.campaign_id !== campaignId) return false;
        if (status && status !== 'ALL' && String(p.status || '').toUpperCase() !== String(status).toUpperCase()) return false;
        if (date && p.display_date !== date && String(p.scheduled_date || '').slice(0, 10) !== date) return false;
        return true;
      });

      const upcoming = [];
      const dueToday = [];
      const overdue = [];
      const pendingApproval = [];

      for (const p of enriched) {
        const st = String(p.status || '').toUpperCase();
        const ap = String(p.approval_status || 'DRAFT').toUpperCase();
        const utcDate = p.scheduled_at_utc_iso ? new Date(p.scheduled_at_utc_iso) : null;
        const diffMs = utcDate ? utcDate.getTime() - nowMs : 0;

        if (ap === 'PENDING_APPROVAL' && st !== 'CANCELLED') {
          pendingApproval.push(p);
        }
        if (st === 'SCHEDULED' && !p.cancelled_at && utcDate) {
          if (diffMs < -FIFTEEN_MIN_MS) {
            overdue.push(p);
          } else {
            if (p.display_date === todayInUserTz) {
              dueToday.push(p);
            }
            if (diffMs > 0) {
              upcoming.push(p);
            }
          }
        }
      }

      return res.status(200).json({
        success: true,
        timezone: userTz,
        todayInUserTz,
        upcoming,
        dueToday,
        overdue,
        pendingApproval,
        reminderHistory: remRows,
        schedulerStatus: lockRows[0] || null
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/posts/:id/reschedule
   */
  static async reschedulePost(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const { scheduledDate, scheduledTime, timezone } = req.body || {};
      if (!scheduledDate) {
        return res.status(400).json({ success: false, error: 'scheduledDate is required.' });
      }

      const pool = getPool();
      const myRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found.' });
      }
      const post = rows[0];
      if (myRole !== 'ADMIN' && post.user_id !== userId && post.assigned_creator_id !== userId) {
        return res.status(403).json({ success: false, error: 'Unauthorized to reschedule this post.' });
      }

      if (String(post.status || '').toUpperCase() === 'PUBLISHED') {
        return res.status(409).json({ success: false, error: 'A published post cannot be rescheduled.' });
      }
      try {
        const [activeClaims] = await pool.query(
          "SELECT id FROM social_post_publications WHERE post_id = ? AND status = 'PUBLISHING' AND claimed_until > UTC_TIMESTAMP() LIMIT 1",
          [id]
        );
        if (activeClaims.length > 0) {
          return res.status(409).json({ success: false, error: 'Publishing is currently in progress for this post. Wait a moment and try again.' });
        }
      } catch {
        // Publication table may not exist yet before migration 029
      }

      const [cfgRows] = await pool.query('SELECT timezone FROM social_user_settings WHERE user_id = ?', [userId]);
      const resolvedTz = normalizeTimeZone(timezone || post.timezone || cfgRows[0]?.timezone || 'UTC');
      const finalTime = scheduledTime || post.scheduled_time || '09:00';
      const schedCheck = SocialController.validateFutureSchedule(scheduledDate, finalTime, resolvedTz);
      if (!schedCheck.valid) {
        return res.status(400).json({ success: false, error: schedCheck.error });
      }
      const utcDate = schedCheck.utcDate;
      const utcStr = formatUtcForMySQL(utcDate);

      await pool.query(
        "UPDATE social_reminders SET status = 'CANCELLED' WHERE post_id = ? AND status = 'PENDING'",
        [id]
      );

      await pool.query(
        `UPDATE social_posts
         SET scheduled_date = ?, scheduled_time = ?, scheduled_at_utc = ?, timezone = ?, status = 'SCHEDULED', cancelled_at = NULL
         WHERE id = ?`,
        [scheduledDate, finalTime, utcStr, resolvedTz, id]
      );

      try {
        await resetPublicationsAfterEdit({ pool, postId: id, scheduleChanged: true });
      } catch {
        // Non-blocking before migration 029
      }

      const [updated] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      return res.status(200).json({ success: true, post: updated[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/posts/:id/cancel
   */
  static async cancelScheduledPost(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const { id } = req.params;
      const pool = getPool();
      const myRole = await SocialController.getEffectiveSocialRole(pool, req.user);
      const [rows] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Post not found.' });
      }
      const post = rows[0];
      if (myRole !== 'ADMIN' && post.user_id !== userId && post.assigned_creator_id !== userId) {
        return res.status(403).json({ success: false, error: 'Unauthorized to cancel this post.' });
      }
      try {
        const [activeClaims] = await pool.query(
          "SELECT id FROM social_post_publications WHERE post_id = ? AND status = 'PUBLISHING' AND claimed_until > UTC_TIMESTAMP() LIMIT 1",
          [id]
        );
        if (activeClaims.length > 0) {
          return res.status(409).json({ success: false, error: 'Publishing is currently in progress for this post. Wait a moment before cancelling.' });
        }
      } catch {
        // Publication table may not exist yet before migration 029
      }

      await pool.query(
        "UPDATE social_posts SET status = 'CANCELLED', cancelled_at = CURRENT_TIMESTAMP WHERE id = ?",
        [id]
      );
      await pool.query(
        "UPDATE social_reminders SET status = 'CANCELLED' WHERE post_id = ? AND status = 'PENDING'",
        [id]
      );

      const [updated] = await pool.query('SELECT * FROM social_posts WHERE id = ?', [id]);
      return res.status(200).json({ success: true, post: updated[0] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  /**
   * POST /api/social/automation/run-check
   */
  static async triggerAutomationCheck(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.isGuest) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }
      const nowUtcInput = req.body?.nowUtc ? new Date(req.body.nowUtc) : new Date();
      const safeNowUtc = Number.isNaN(nowUtcInput.getTime()) ? new Date() : nowUtcInput;
      const result = await runSchedulerTick({ nowUtc: safeNowUtc, bypassLock: Boolean(req.body?.bypassLock) });
      return res.status(200).json({ success: true, result });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
}

