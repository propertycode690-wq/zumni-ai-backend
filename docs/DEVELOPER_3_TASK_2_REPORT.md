# Developer 3 – Task 2 Report: Social Media Dashboard Backend Integration

**Project:** Zunme AI (`zunme-ai-jonny`)  
**Date:** 2026-12-03  
**Database:** MySQL (`127.0.0.1:3307`, database `ai-jonny`)

---

## 1. Summary of Changes

Fixed the frontend-to-backend integration in `SocialSchedulerPage.tsx`, extended `SocialController` and `apiClient.ts` for full persistence, applied a safe additive database migration preserving all existing records, removed fake/hardcoded dashboard and analytics numbers, and ensured channel records honestly reflect `PENDING_OAUTH` (`oauth_connected = 0`) until real OAuth is implemented.

---

## 2. Modified & Added Files

- **Added:** `ai-jonny-backend/src/db/migrations/010_social_scheduler_fields.sql`
  - Added `scheduled_time VARCHAR(16) NOT NULL DEFAULT '09:00'`, `platforms_json TEXT NULL`, and `has_media TINYINT(1) NOT NULL DEFAULT 0` to `social_posts`.
  - Added `account_name VARCHAR(128) NULL` and `oauth_connected TINYINT(1) NOT NULL DEFAULT 0` to `social_accounts`.
  - Preserved all existing rows (`3` existing `social_posts` rows untouched).
- **Modified:** `ai-jonny-backend/src/controllers/socialController.js`
  - `connectAccount`: Validates `platform` & `accountHandle`, stores `account_name`, sets `status = 'PENDING_OAUTH'` and `oauth_connected = 0`, and returns the full persisted row.
  - `createPost`: Persists `platform`, `platforms_json`, `title`, `content`, `format`, `has_media`, `scheduled_date`, `scheduled_time`, and `status`, returning the full persisted row.
  - `updatePost`: Supports updating `platform`, `platforms_json`, `title`, `content`, `format`, `has_media`, `status`, `scheduled_date`, and `scheduled_time`, returning the updated row.
  - `disconnectAccount`, `deletePost`: Consistent `req.user?.id || 'usr_creator'` ownership filtering.
- **Modified:** `ai-jonny-frontend/src/services/apiClient.ts`
  - Extended `connectSocialAccount`, `createSocialPost`, and `updateSocialPost` signatures to pass `accountName`, `platforms`, `scheduledTime`, and `hasMedia`.
- **Modified:** `ai-jonny-frontend/src/pages/social/SocialSchedulerPage.tsx`
  - Wired `handleCreatePost` (both create and edit flows) to `apiClient.createSocialPost()` and `apiClient.updateSocialPost()`, refreshing from MySQL via `refreshPosts()` and showing success/error toasts.
  - Wired `handleAddChannel` to `apiClient.connectSocialAccount()` and `handleModalDisconnect` to `apiClient.disconnectSocialAccount()`, refreshing from MySQL via `refreshAccounts()`.
  - Updated `handleModalConnect` to honestly report that external OAuth is not configured yet instead of faking a live OAuth connection.
  - Replaced hardcoded Queue Statistics (`28 Broadcasts`, `Tomorrow 09:00 AM`, `X & LinkedIn synchronized`, `96% Score`) and hardcoded Analytics tab metrics (`482,500`, `5.4%`, `14,280`, `+3,190`, `Oct 2026 Cycle`) with real MySQL-derived counts (`Scheduled`, `Published`, `Drafts`, `Saved Channels`, and per-platform post distribution).

---

## 3. APIs Verified

- `POST /api/auth/persona-login` (authenticated as `social@zunme.ai` / `usr_social`)
- `GET /api/social/posts`
- `POST /api/social/posts`
- `PATCH /api/social/posts/:id`
- `DELETE /api/social/posts/:id`
- `GET /api/social/accounts`
- `POST /api/social/accounts/connect`
- `DELETE /api/social/accounts/:id`

---

## 4. Test Results (Verified Against Live Backend & MySQL)

1. **Database Migration (`npm run migrate`):**
   - `010_social_scheduler_fields.sql` applied cleanly (`exit code 0`).
2. **Frontend TypeScript Check (`npx tsc --noEmit` in `ai-jonny-frontend`):**
   - Passed with zero errors (`exit code 0`).
3. **End-to-End API + MySQL Persistence Test:**
   - **Create Post:** `POST /api/social/posts` created `post_53b69788` (`title: "Task 2 Verify Post"`, `scheduled_time: "14:30"`, `has_media: 1`).
   - **Edit Post:** `PATCH /api/social/posts/post_53b69788` updated `title` to `"Task 2 Edited Post"` and `scheduled_time` to `"16:45"`.
   - **Refresh Persistence:** `GET /api/social/posts` returned `post_53b69788` with the updated title `"Task 2 Edited Post"`.
   - **Delete Post:** `DELETE /api/social/posts/post_53b69788` returned `success: true`.
   - **Account Save & Honest OAuth Flag:** `POST /api/social/accounts/connect` created `soc_fcc01c80` with `status: "PENDING_OAUTH"` and `oauth_connected: 0`.
   - **Account Disconnect:** `DELETE /api/social/accounts/soc_fcc01c80` returned `success: true`.
