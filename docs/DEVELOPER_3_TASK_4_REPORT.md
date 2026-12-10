# Developer 3 – Task 4 Report: Real Social Media OAuth Account Integration

**Project:** Zunme AI (`zunme-ai-jonny`)  
**Date:** 2026-12-03  
**Database:** MySQL (`127.0.0.1:3307`, database `ai-jonny`)

---

## 1. Summary of Implementation

Implemented real OAuth 2.0 account integration architecture across all 6 social platforms (**Instagram, Facebook, LinkedIn, X (Twitter), YouTube, TikTok**) without using any fake OAuth, simulated logins, or hardcoded connected accounts:
- **AES-256-GCM Token Encryption:** Access and refresh tokens are encrypted before storage in MySQL and decrypted only on the backend for refresh/revocation (`tokenCrypto.js`). Encrypted tokens are never returned to the frontend.
- **CSRF State + PKCE (S256):** Single-use, 10-minute expiring CSRF state tokens (and PKCE `code_verifier` for X/Twitter and TikTok) are stored in MySQL `social_oauth_states`.
- **Honest Connection State:** Accounts are only marked `CONNECTED` (`oauth_connected = 1`) after a real OAuth callback exchanges an authorization `code` for tokens and retrieves the authenticated platform profile. Missing server credentials return `400 OAUTH_NOT_CONFIGURED` with the exact required environment variable names.
- **Token Expiry, Refresh & Revocation:** Expired tokens automatically surface as `NEEDS_REAUTH` (`is_token_expired: true`); `POST /api/social/accounts/:id/refresh` refreshes tokens where supported; `DELETE /api/social/accounts/:id` attempts platform token revocation and enforces user ownership.

---

## 2. Modified & Added Files

- **Added:** `ai-jonny-backend/src/db/migrations/012_social_oauth_tokens.sql`
  - Extended `social_accounts` with `platform_account_id`, `profile_url`, `access_token_encrypted`, `refresh_token_encrypted`, `token_expires_at`, `scopes`, `last_synced_at`, `last_error`.
  - Created `social_oauth_states` table for CSRF `state`, `user_id`, `platform`, `code_verifier`, `redirect_after`, and `expires_at`.
- **Added:** `ai-jonny-backend/src/services/social/tokenCrypto.js`
  - AES-256-GCM `encryptToken()` and `decryptToken()` using `SOCIAL_TOKEN_ENCRYPTION_KEY` (or `JWT_SECRET` fallback) via SHA-256 key derivation.
- **Added:** `ai-jonny-backend/src/services/social/socialOAuthService.js`
  - Official OAuth 2.0 configuration, PKCE S256 generation, `createAuthorizationSession()`, `consumeOAuthState()`, `exchangeCodeForTokens()`, `fetchPlatformProfile()`, `refreshPlatformAccessToken()`, and `revokePlatformToken()` for all 6 platforms.
- **Modified:** `ai-jonny-backend/src/controllers/socialController.js`
  - Added `getOAuthStatus`, `authorizeOAuth`, `handleOAuthCallback`, `refreshAccountToken`.
  - Updated `listAccounts` (`sanitizeAccountRow` strips encrypted tokens and computes `is_token_expired` / `NEEDS_REAUTH`), `connectAccount` (`NOT_CONFIGURED`, `oauth_connected = 0`), and `disconnectAccount` (ownership check + `revokePlatformToken`).
- **Modified:** `ai-jonny-backend/src/routes/apiRouter.js`
  - Registered public callback `GET /api/social/oauth/:platform/callback` before `authMiddleware`.
  - Registered authenticated routes `GET /api/social/oauth/status`, `GET /api/social/oauth/:platform/authorize`, and `POST /api/social/accounts/:id/refresh`.
- **Modified:** `ai-jonny-backend/.env.example`
  - Documented OAuth environment variables (`BACKEND_PUBLIC_URL`, `SOCIAL_TOKEN_ENCRYPTION_KEY`, and per-platform client IDs/secrets).
- **Modified:** `ai-jonny-frontend/src/services/apiClient.ts`
  - Added `getSocialOAuthStatus()`, `authorizeSocialOAuth(platform)`, and `refreshSocialAccount(id)`.
- **Modified:** `ai-jonny-frontend/src/pages/social/SocialSchedulerPage.tsx`
  - Added real OAuth connect launchers for all 6 platforms, OAuth callback query-param handling (`?oauth=success` / `?oauth=error`), real profile avatar/name/handle display, token refresh button, and honest status badges (`CONNECTED`, `NEEDS_REAUTH`, `NOT_CONFIGURED`).

---

## 3. Platform Developer Requirements & Environment Variables

To activate live OAuth redirects in production/staging, configure the following in `ai-jonny-backend/.env` and register the matching callback URL (`${BACKEND_PUBLIC_URL}/api/social/oauth/<platform>/callback`):

| Platform | Required Env Vars | Scopes Requested | Developer App / Approval Notes |
|---|---|---|---|
| **Instagram** | `INSTAGRAM_CLIENT_ID`, `INSTAGRAM_CLIENT_SECRET` (or `META_APP_ID` / `META_APP_SECRET`) | `instagram_business_basic`, `instagram_business_content_publish` | Requires Meta Developer App + Instagram Business/Creator account + Meta App Review for live publishing. |
| **Facebook** | `FACEBOOK_CLIENT_ID`, `FACEBOOK_CLIENT_SECRET` (or `META_APP_ID` / `META_APP_SECRET`) | `public_profile`, `pages_show_list`, `pages_read_engagement`, `pages_manage_posts` | Requires Meta Developer App + App Review for Page posting permissions beyond app admins/testers. |
| **LinkedIn** | `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | `openid`, `profile`, `w_member_social` | Requires LinkedIn Developer App with "Sign In with LinkedIn using OpenID Connect" & "Share on LinkedIn" products enabled. |
| **X (Twitter)** | `TWITTER_CLIENT_ID`, `TWITTER_CLIENT_SECRET` | `tweet.read`, `tweet.write`, `users.read`, `offline.access` | Uses OAuth 2.0 with PKCE (`S256`). Requires X Developer Portal OAuth 2.0 Confidential Client setup. |
| **YouTube** | `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET` (or `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`) | `youtube.readonly`, `youtube.upload` | Requires Google Cloud OAuth 2.0 Client + YouTube Data API v3 enabled + Google verification for public `youtube.upload`. |
| **TikTok** | `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | `user.info.basic`, `video.upload`, `video.publish` | Uses TikTok Login Kit v2 with PKCE (`S256`). Requires TikTok Developer App approval for Content Posting API. |

---

## 4. Test Results (Verified)

1. **Frontend TypeScript Check (`npx tsc --noEmit` in `ai-jonny-frontend`):**
   - Passed with **0 errors** (`exit code 0`).
2. **Database Migration (`012_social_oauth_tokens.sql`):**
   - Applied cleanly (`exit code 0`), preserving existing records.
3. **Token Encryption (`tokenCrypto.js`):**
   - `CRYPTO_ROUNDTRIP: true`, `HAS_COLON_PARTS: true` (AES-256-GCM `iv:authTag:ciphertext`).
4. **OAuth Status & Missing Credentials:**
   - `GET /api/social/oauth/status` returned all 6 platforms (`instagram,facebook,linkedin,twitter,youtube,tiktok`) with `configured: false`.
   - `GET /api/social/oauth/instagram/authorize` returned `400` (`OAUTH_NOT_CONFIGURED`).
5. **PKCE + CSRF State Authorization URL Generation:**
   - Verified `createAuthorizationSession({ userId: 'usr_social', platform: 'twitter' })` generated `https://twitter.com/i/oauth2/authorize?...&code_challenge_method=S256` (`PKCE_AUTH_URL: true`).
6. **OAuth Cancellation, Invalid State, Expired State:**
   - Cancellation (`error=access_denied`): `302` → `/social/channels?oauth=error&platform=facebook&reason=User%20cancelled`.
   - Invalid CSRF state: `302` → `/social/channels?oauth=error&platform=linkedin&reason=Invalid%20OAuth%20state%20(CSRF%20validation%20failed).`.
   - Expired state: `302` → `/social/channels?oauth=error&platform=youtube&reason=OAuth%20state%20expired.%20Please%20try%20connecting%20again.`.
7. **Expired Token Detection, Ownership Isolation, Refresh Failure & Disconnect:**
   - Expired token row (`usr_social`) returned `status: NEEDS_REAUTH`, `is_token_expired: true`, and `access_token_encrypted` omitted (`TOKEN_HIDDEN: true`).
   - Cross-user delete attempt from `usr_ads` blocked with `404` (`OWNERSHIP_BLOCK_B: 404`).
   - Refresh without refresh token returned `400` (`REFRESH_NO_TOKEN: 400`).
   - Owner disconnect (`DELETE /api/social/accounts/:id` as `usr_social`) returned `200` (`success: true`).
