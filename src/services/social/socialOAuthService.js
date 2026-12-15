import crypto from 'crypto';
import { getPool } from '../../db/pool.js';
import { encryptToken, decryptToken } from './tokenCrypto.js';
import { META_GRAPH_VERSION } from './metaAccountService.js';

export const SUPPORTED_OAUTH_PLATFORMS = [
  'instagram',
  'facebook',
  'linkedin',
  'twitter',
  'youtube',
  'tiktok'
];

function getBackendBaseUrl() {
  return (process.env.BACKEND_PUBLIC_URL || `http://localhost:${process.env.PORT || 5000}`).replace(/\/$/, '');
}

export function getPlatformOAuthConfig(platform) {
  const key = String(platform || '').toLowerCase();
  const callbackUrl = `${getBackendBaseUrl()}/api/social/oauth/${key}/callback`;

  switch (key) {
    case 'instagram':
      return {
        platform: 'instagram',
        label: 'Instagram',
        clientId: process.env.INSTAGRAM_CLIENT_ID || process.env.META_APP_ID || '',
        clientSecret: process.env.INSTAGRAM_CLIENT_SECRET || process.env.META_APP_SECRET || '',
        requiredEnvVars: ['INSTAGRAM_CLIENT_ID', 'INSTAGRAM_CLIENT_SECRET'],
        authUrl: 'https://www.instagram.com/oauth/authorize',
        tokenUrl: 'https://api.instagram.com/oauth/access_token',
        scopes: ['instagram_business_basic', 'instagram_business_content_publish'],
        scopeSeparator: ',',
        usePkce: false,
        supportsRefresh: true,
        callbackUrl
      };
    case 'facebook':
      return {
        platform: 'facebook',
        label: 'Facebook',
        clientId: process.env.FACEBOOK_CLIENT_ID || process.env.META_APP_ID || '',
        clientSecret: process.env.FACEBOOK_CLIENT_SECRET || process.env.META_APP_SECRET || '',
        requiredEnvVars: ['FACEBOOK_CLIENT_ID', 'FACEBOOK_CLIENT_SECRET'],
        authUrl: `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`,
        tokenUrl: `https://graph.facebook.com/${META_GRAPH_VERSION}/oauth/access_token`,
        scopes: ['public_profile', 'pages_show_list', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_posts'],
        scopeSeparator: ',',
        usePkce: false,
        supportsRefresh: false,
        callbackUrl
      };
    case 'linkedin':
      return {
        platform: 'linkedin',
        label: 'LinkedIn',
        clientId: process.env.LINKEDIN_CLIENT_ID || '',
        clientSecret: process.env.LINKEDIN_CLIENT_SECRET || '',
        requiredEnvVars: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
        authUrl: 'https://www.linkedin.com/oauth/v2/authorization',
        tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
        scopes: ['openid', 'profile', 'w_member_social'],
        scopeSeparator: ' ',
        usePkce: false,
        supportsRefresh: true,
        callbackUrl
      };
    case 'twitter':
      return {
        platform: 'twitter',
        label: 'X (Twitter)',
        clientId: process.env.TWITTER_CLIENT_ID || '',
        clientSecret: process.env.TWITTER_CLIENT_SECRET || '',
        requiredEnvVars: ['TWITTER_CLIENT_ID', 'TWITTER_CLIENT_SECRET'],
        authUrl: 'https://twitter.com/i/oauth2/authorize',
        tokenUrl: 'https://api.twitter.com/2/oauth2/token',
        scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access'],
        scopeSeparator: ' ',
        usePkce: true,
        supportsRefresh: true,
        callbackUrl
      };
    case 'youtube':
      return {
        platform: 'youtube',
        label: 'YouTube',
        clientId: process.env.YOUTUBE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '',
        clientSecret: process.env.YOUTUBE_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || '',
        requiredEnvVars: ['YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET'],
        authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: [
          'https://www.googleapis.com/auth/youtube.readonly',
          'https://www.googleapis.com/auth/youtube.upload'
        ],
        scopeSeparator: ' ',
        usePkce: false,
        supportsRefresh: true,
        callbackUrl
      };
    case 'tiktok':
      return {
        platform: 'tiktok',
        label: 'TikTok',
        clientId: process.env.TIKTOK_CLIENT_KEY || '',
        clientSecret: process.env.TIKTOK_CLIENT_SECRET || '',
        requiredEnvVars: ['TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET'],
        authUrl: 'https://www.tiktok.com/v2/auth/authorize/',
        tokenUrl: 'https://open.tiktokapis.com/v2/oauth/token/',
        scopes: ['user.info.basic', 'video.upload', 'video.publish'],
        scopeSeparator: ',',
        usePkce: true,
        supportsRefresh: true,
        callbackUrl
      };
    default:
      return null;
  }
}

export function isPlatformConfigured(cfg) {
  return Boolean(cfg && cfg.clientId && cfg.clientSecret);
}

function generatePkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export async function createAuthorizationSession({ userId, platform, redirectAfter = '/social/channels' }) {
  const cfg = getPlatformOAuthConfig(platform);
  if (!cfg) {
    throw Object.assign(new Error(`Unsupported social platform: ${platform}`), { statusCode: 400 });
  }
  if (!isPlatformConfigured(cfg)) {
    throw Object.assign(
      new Error(`${cfg.label} OAuth is not configured on the server. Missing environment variables: ${cfg.requiredEnvVars.join(', ')}`),
      { statusCode: 400, code: 'OAUTH_NOT_CONFIGURED', requiredEnvVars: cfg.requiredEnvVars }
    );
  }

  const state = crypto.randomBytes(24).toString('hex');
  const pkce = cfg.usePkce ? generatePkcePair() : { verifier: null, challenge: null };
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

  const pool = getPool();
  await pool.query(
    `INSERT INTO social_oauth_states (state, user_id, platform, code_verifier, redirect_after, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [state, userId, cfg.platform, pkce.verifier, redirectAfter, expiresAt]
  );

  const params = new URLSearchParams();
  if (cfg.platform === 'tiktok') {
    params.set('client_key', cfg.clientId);
  } else {
    params.set('client_id', cfg.clientId);
  }
  params.set('redirect_uri', cfg.callbackUrl);
  params.set('response_type', 'code');
  params.set('scope', cfg.scopes.join(cfg.scopeSeparator));
  params.set('state', state);

  if (cfg.usePkce && pkce.challenge) {
    params.set('code_challenge', pkce.challenge);
    params.set('code_challenge_method', 'S256');
  }
  if (cfg.platform === 'youtube') {
    params.set('access_type', 'offline');
    params.set('prompt', 'consent');
  }

  return {
    authUrl: `${cfg.authUrl}?${params.toString()}`,
    state,
    platform: cfg.platform,
    callbackUrl: cfg.callbackUrl
  };
}

export async function consumeOAuthState(state, platform) {
  if (!state) return null;
  const pool = getPool();
  const [rows] = await pool.query(
    'SELECT * FROM social_oauth_states WHERE state = ? AND platform = ?',
    [state, String(platform || '').toLowerCase()]
  );
  if (rows.length === 0) return null;

  const record = rows[0];
  await pool.query('DELETE FROM social_oauth_states WHERE state = ?', [state]);

  if (new Date(record.expires_at).getTime() < Date.now()) {
    return { expired: true, record };
  }
  return { expired: false, record };
}

export async function exchangeCodeForTokens(cfg, code, codeVerifier) {
  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('code', code);
  body.set('redirect_uri', cfg.callbackUrl);

  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };

  if (cfg.platform === 'twitter') {
    const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
    headers['Authorization'] = `Basic ${basic}`;
    body.set('client_id', cfg.clientId);
    if (codeVerifier) body.set('code_verifier', codeVerifier);
  } else if (cfg.platform === 'tiktok') {
    body.set('client_key', cfg.clientId);
    body.set('client_secret', cfg.clientSecret);
    if (codeVerifier) body.set('code_verifier', codeVerifier);
  } else {
    body.set('client_id', cfg.clientId);
    body.set('client_secret', cfg.clientSecret);
  }

  const response = await fetch(cfg.tokenUrl, { method: 'POST', headers, body: body.toString() });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error(data.error_description || data.error?.message || data.error || `Token exchange failed (${response.status})`);
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresIn: typeof data.expires_in === 'number' ? data.expires_in : null,
    scope: data.scope || cfg.scopes.join(' ')
  };
}

export async function fetchPlatformProfile(cfg, accessToken) {
  switch (cfg.platform) {
    case 'instagram': {
      const res = await fetch(`https://graph.instagram.com/${META_GRAPH_VERSION}/me?fields=user_id,username,name,profile_picture_url&access_token=${encodeURIComponent(accessToken)}`);
      const d = await res.json();
      if (!res.ok || d.error) throw new Error(d.error?.message || 'Failed to fetch Instagram profile');
      return {
        platformAccountId: String(d.user_id || d.id),
        name: d.name || d.username || 'Instagram Account',
        handle: d.username ? `@${d.username.replace(/^@/, '')}` : `@ig_${d.id}`,
        avatarUrl: d.profile_picture_url || null,
        profileUrl: d.username ? `https://instagram.com/${d.username}` : null
      };
    }
    case 'facebook': {
      const res = await fetch(`https://graph.facebook.com/${META_GRAPH_VERSION}/me?fields=id,name,picture{url}&access_token=${encodeURIComponent(accessToken)}`);
      const d = await res.json();
      if (!res.ok || d.error) throw new Error(d.error?.message || 'Failed to fetch Facebook profile');
      return {
        platformAccountId: String(d.id),
        name: d.name || 'Facebook Account',
        handle: d.name || `fb_${d.id}`,
        avatarUrl: d.picture?.data?.url || null,
        profileUrl: `https://facebook.com/${d.id}`
      };
    }
    case 'linkedin': {
      const res = await fetch('https://api.linkedin.com/v2/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const d = await res.json();
      if (!res.ok || d.error) throw new Error(d.message || d.error_description || 'Failed to fetch LinkedIn profile');
      return {
        platformAccountId: String(d.sub),
        name: d.name || `${d.given_name || ''} ${d.family_name || ''}`.trim() || 'LinkedIn Member',
        handle: d.email || d.name || `li_${d.sub}`,
        avatarUrl: d.picture || null,
        profileUrl: null
      };
    }
    case 'twitter': {
      const res = await fetch('https://api.twitter.com/2/users/me?user.fields=profile_image_url,username,name', {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const d = await res.json();
      if (!res.ok || !d.data) throw new Error(d.detail || d.title || 'Failed to fetch X (Twitter) profile');
      return {
        platformAccountId: String(d.data.id),
        name: d.data.name || d.data.username,
        handle: `@${String(d.data.username).replace(/^@/, '')}`,
        avatarUrl: d.data.profile_image_url || null,
        profileUrl: `https://x.com/${d.data.username}`
      };
    }
    case 'youtube': {
      const res = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const d = await res.json();
      if (!res.ok || d.error) throw new Error(d.error?.message || 'Failed to fetch YouTube channel');
      const ch = d.items?.[0];
      if (!ch) throw new Error('No YouTube channel found on the authenticated Google account.');
      return {
        platformAccountId: String(ch.id),
        name: ch.snippet?.title || 'YouTube Channel',
        handle: ch.snippet?.customUrl || ch.snippet?.title || ch.id,
        avatarUrl: ch.snippet?.thumbnails?.default?.url || null,
        profileUrl: `https://youtube.com/channel/${ch.id}`
      };
    }
    case 'tiktok': {
      const res = await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url', {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const d = await res.json();
      const user = d.data?.user;
      if (!res.ok || !user) throw new Error(d.error?.message || 'Failed to fetch TikTok profile');
      return {
        platformAccountId: String(user.open_id),
        name: user.display_name || 'TikTok Account',
        handle: user.display_name || `tt_${user.open_id}`,
        avatarUrl: user.avatar_url || null,
        profileUrl: null
      };
    }
    default:
      throw new Error(`Unsupported platform: ${cfg.platform}`);
  }
}

export async function refreshPlatformAccessToken(accountRow) {
  const cfg = getPlatformOAuthConfig(accountRow.platform);
  if (!cfg || !isPlatformConfigured(cfg)) {
    throw new Error(`${accountRow.platform} OAuth credentials are not configured.`);
  }
  if (!accountRow.refresh_token_encrypted) {
    throw new Error(`No refresh token stored for ${cfg.label}. User must re-authorize.`);
  }

  const refreshToken = decryptToken(accountRow.refresh_token_encrypted);
  const body = new URLSearchParams();
  body.set('grant_type', 'refresh_token');
  body.set('refresh_token', refreshToken);

  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (cfg.platform === 'twitter') {
    headers['Authorization'] = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`;
  } else if (cfg.platform === 'tiktok') {
    body.set('client_key', cfg.clientId);
    body.set('client_secret', cfg.clientSecret);
  } else {
    body.set('client_id', cfg.clientId);
    body.set('client_secret', cfg.clientSecret);
  }

  const res = await fetch(cfg.tokenUrl, { method: 'POST', headers, body: body.toString() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error?.message || data.error || 'Token refresh failed');
  }

  const expiresAt = typeof data.expires_in === 'number'
    ? new Date(Date.now() + data.expires_in * 1000)
    : null;

  const pool = getPool();
  await pool.query(
    `UPDATE social_accounts
     SET access_token_encrypted = ?,
         refresh_token_encrypted = COALESCE(?, refresh_token_encrypted),
         token_expires_at = ?,
         status = 'CONNECTED',
         last_synced_at = NOW(),
         last_error = NULL
     WHERE id = ? AND user_id = ?`,
    [
      encryptToken(data.access_token),
      data.refresh_token ? encryptToken(data.refresh_token) : null,
      expiresAt,
      accountRow.id,
      accountRow.user_id
    ]
  );

  return { expiresAt };
}

export async function revokePlatformToken(accountRow) {
  if (!accountRow.access_token_encrypted) return { revoked: false, reason: 'No token stored' };
  const cfg = getPlatformOAuthConfig(accountRow.platform);
  if (!cfg || !isPlatformConfigured(cfg)) return { revoked: false, reason: 'OAuth not configured' };

  try {
    const token = decryptToken(accountRow.access_token_encrypted);
    if (cfg.platform === 'youtube') {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' });
      return { revoked: true };
    }
    if (cfg.platform === 'twitter') {
      await fetch('https://api.twitter.com/2/oauth2/revoke', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`
        },
        body: new URLSearchParams({ token }).toString()
      });
      return { revoked: true };
    }
    if (cfg.platform === 'facebook') {
      await fetch(`https://graph.facebook.com/${META_GRAPH_VERSION}/me/permissions?access_token=${encodeURIComponent(token)}`, { method: 'DELETE' });
      return { revoked: true };
    }
    if (cfg.platform === 'tiktok') {
      await fetch('https://open.tiktokapis.com/v2/oauth/revoke/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_key: cfg.clientId, client_secret: cfg.clientSecret, token }).toString()
      });
      return { revoked: true };
    }
    return { revoked: false, reason: 'Platform does not expose standard revocation endpoint' };
  } catch (err) {
    return { revoked: false, reason: err.message };
  }
}
