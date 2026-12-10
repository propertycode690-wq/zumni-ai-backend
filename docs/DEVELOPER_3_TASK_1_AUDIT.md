# Developer 3 – Task 1: Existing Social Media Dashboard Audit

**Project:** Zunme AI (`zunme-ai-jonny`)  
**Audit Date:** 2026-12-03  
**Scope:** Read-only inspection of Frontend, Backend, and MySQL Database (`ai-jonny`) across all 9 Social Media Management & Campaign areas.

---

## Executive Summary

After the latest `main` branch connectivity update (`apiClient.ts` integration), **Ad Campaigns (`ZunmeAdsPage.tsx`)** is wired to MySQL via `/api/ads/campaigns`, while **Social Media Management (`SocialSchedulerPage.tsx`)** is only **partially wired**:
- **Reads & Deletes work against MySQL:** `GET /api/social/posts`, `GET /api/social/accounts`, and `DELETE /api/social/posts/:id` are called by the frontend.
- **Creates, Edits & Channel Connections are broken/unwired in the UI:** `handleCreatePost` (both create & edit), `handleAddChannel`, `handleToggleAccount`, `handleModalConnect`, and `handleModalDisconnect` only update local React `useState` and **never call `apiClient.createSocialPost`, `apiClient.updateSocialPost`, `apiClient.connectSocialAccount`, or `apiClient.disconnectSocialAccount`**, even though those methods exist in `apiClient.ts`.
- **External Platform Integrations (Instagram, Facebook, LinkedIn):** Zero real OAuth 2.0 flows, zero token storage, and zero external social API publishing/analytics exist. **Facebook** is absent from the platform list entirely.

---

## 1. Social Media Dashboard

- **Status:** **Partially Working**
- **Frontend:**
  - Routes `/social`, `/social/dashboard`, and `/social/:section` (`calendar`, `queue`, `channels`/`accounts`, `analytics`, `settings`, `support`) are configured in `ai-jonny-frontend/src/App.tsx` (lines 257–261).
  - Dedicated sidebar navigation (`Schedule Post`, `Calendar & Scheduler`, `Publishing Queue`, `Connected Channels`, `Settings`, `Help & Support`) is implemented in `ai-jonny-frontend/src/components/layout/AppShell.tsx` (lines 575–675).
  - Main workspace UI lives in `ai-jonny-frontend/src/pages/social/SocialSchedulerPage.tsx` (1,701 lines).
- **Backend:**
  - `SocialController` (`ai-jonny-backend/src/controllers/socialController.js`) and routes in `ai-jonny-backend/src/routes/apiRouter.js` (lines 250–257).
- **Database:**
  - `social_accounts` (`0` rows) and `social_posts` (`3` rows).
- **Integration Problems / Missing:**
  - `SocialSchedulerPage.tsx` only hydrates `posts` and `accounts` on mount; mutations for creating/editing posts and connecting/disconnecting channels do not persist to the backend.
  - The `analytics` tab exists in `SocialSchedulerPage.tsx` (lines 700–704, 1185–1272) but is not linked in the `AppShell.tsx` social sidebar menu.

---

## 2. Instagram Integration

- **Status:** **Partially Working** *(UI Placeholder Only)* / **Missing** *(Real Integration)*
- **Frontend:**
  - `'instagram'` is included in `SocialPlatform` (`SocialSchedulerPage.tsx` line 42) and `PlatformConnectionModal.tsx` (scopes listed as `['instagram_basic', 'instagram_content_publish', 'pages_read_engagement']` at line 189).
  - Clicking Connect/Disconnect only triggers a `600ms` `setTimeout` in `PlatformConnectionModal.tsx` (lines 61–74) and updates local React state.
- **Backend & Database:**
  - `POST /api/social/accounts/connect` (`socialController.js` lines 23–40) only inserts `{ id, user_id, platform, account_handle, avatar_url, status }` into `social_accounts`.
  - No Meta/Instagram Graph API OAuth flow, no `access_token` / `refresh_token` / `token_expires_at` columns in `social_accounts`, and `0` rows stored in `social_accounts`.

---

## 3. Facebook Integration

- **Status:** **Missing**
- **Frontend:**
  - `SocialPlatform` in `SocialSchedulerPage.tsx` (line 42) is `'twitter' | 'linkedin' | 'instagram' | 'youtube' | 'tiktok'` — **Facebook is completely missing** from types, channel creation modal, filters, and analytics breakdown.
- **Backend & Database:**
  - No Facebook Graph API OAuth, Pages selection, or publishing service exists in `ai-jonny-backend`.

---

## 4. LinkedIn Integration

- **Status:** **Partially Working** *(UI Placeholder Only)* / **Missing** *(Real Integration)*
- **Frontend:**
  - `'linkedin'` is included in `SocialPlatform` (`SocialSchedulerPage.tsx` line 42) and `PlatformConnectionModal.tsx` (scopes listed as `['w_member_social', 'r_liteprofile', 'r_emailaddress']` at line 188).
  - Connect/Disconnect only updates local state via `setTimeout`.
- **Backend & Database:**
  - No LinkedIn OAuth 2.0 callback, token storage, or UGC/Posts API integration exists. `social_accounts` has `0` rows.

---

## 5. Social Media Post Management

- **Status:** **Partially Working** / **Broken** *(Create & Edit not persisted)*
- **Working:**
  - Fetching saved posts (`GET /api/social/posts` via `apiClient.getSocialPosts()`) on page load (`SocialSchedulerPage.tsx` lines 477–491).
  - Deleting posts (`DELETE /api/social/posts/:id` via `apiClient.deleteSocialPost(id)` at lines 524–530).
- **Broken:**
  - `handleCreatePost` (`SocialSchedulerPage.tsx` lines 370–418) handles both new post creation and editing (`editingPostId`), **but never calls `apiClient.createSocialPost()` or `apiClient.updateSocialPost()`**. New/edited posts disappear on page refresh.
  - `handlePublishNow` (lines 516–521) calls `apiClient.updateSocialPost(id, { status: 'SCHEDULED' })` and displays a warning that external social OAuth publishing is not configured.
- **Missing:**
  - **Real image/video upload in Composer:** Lines 1449–1462 only render a boolean checkbox (`Attach High-Res Visual / Creative Asset`), not a file picker wired to `POST /api/attachments/upload` (`attachmentController.js`).
  - **Draft management:** `'DRAFT'` is in the TypeScript union (`line 52`), but `handleCreatePost` hardcodes `'SCHEDULED'` (line 404) with no "Save as Draft" button.
  - **Live platform post preview:** `previewPlatform` state is declared (`line 155`), but there is no visual multi-platform post preview card.
  - **AI Copy Enhancement:** `handleAiRepurpose` uses a fake `setTimeout` appending a hardcoded string instead of calling `POST /api/ai/generate`.
  - **Database schema mismatch:** `social_posts.platform` is a single `varchar(64)` column (whereas the UI allows selecting multiple platforms `platforms: SocialPlatform[]`), and there is no `media_url` / `attachment_id` column.

---

## 6. Content Calendar

- **Status:** **Partially Working**
- **Working:**
  - Monthly calendar grid with Previous / Next / Today navigation (`SocialSchedulerPage.tsx` lines 132–148, 562+) hydrated from `posts` state.
  - Backend endpoint `GET /api/social/calendar` exists (`socialController.js` lines 148–160).
- **Missing:**
  - **Daily** and **Weekly** calendar views (only monthly view is implemented).
  - Drag-and-drop rescheduling.
  - Frontend does not call `GET /api/social/calendar` (it derives events from `getSocialPosts()`).
- **Broken / Needs Fixing:**
  - Calendar defaults to hardcoded `new Date(2026, 9, 16)` (October 2026) rather than the current date.
  - `social_posts.scheduled_date` is `varchar(64)` with no separate `scheduled_time` or `DATETIME` column; `SocialSchedulerPage.tsx` line 485 hardcodes `scheduledTime: '09:00'` when loading DB posts.

---

## 7. Post Scheduling

- **Status:** **Partially Working** / **Missing** *(Automated Execution)*
- **Working:**
  - Composer UI provides `type="date"` and `type="time"` inputs (`SocialSchedulerPage.tsx` lines 1465–1490).
- **Missing:**
  - No background scheduler/cron/BullMQ job (`ai-jonny-backend/src/services/queue/`) polls `social_posts` to auto-publish posts when `scheduled_date` + time is reached.
  - `scheduledTime` is not persisted to `social_posts` in MySQL.

---

## 8. Campaign Management

- **Status:** **Partially Working** *(Ad Campaigns wired to DB; Social Post Campaigns missing)*
- **Working:**
  - `ZunmeAdsPage.tsx` (`ai-jonny-frontend/src/pages/ads/ZunmeAdsPage.tsx`) is wired to `/api/ads/campaigns` via `apiClient`:
    - `getAdCampaigns()` (line 416)
    - `createAdCampaign()` (line 482)
    - `updateAdCampaign(id, { status })` (line 455)
    - `deleteAdCampaign(id)` (line 466)
  - Backend `AdsController` (`ai-jonny-backend/src/controllers/adsController.js`) implements `listCampaigns`, `createCampaign`, `getCampaign`, `updateCampaign`, `deleteCampaign` with user ownership checks.
  - MySQL tables `ad_campaigns` (`1` row) and `ad_creatives` (`0` rows) exist.
- **Missing / Broken:**
  - No campaign edit form/modal in `ZunmeAdsPage.tsx` for updating campaign name, budget, or dates (only status toggle `ACTIVE`/`PAUSED` is wired).
  - No backend CRUD endpoints for `ad_creatives` (0 rows in DB).
  - No link (`campaign_id`) between `social_posts` and `ad_campaigns` for organizing social media posts into campaigns.

---

## 9. Social Media Analytics

- **Status:** **Missing** *(Static Hardcoded UI Only)*
- **Frontend:**
  - `SocialSchedulerPage.tsx` lines 1185–1272 display hardcoded static metrics (`482,500` Total Impressions, `5.4%` Engagement Rate, `14,280` Link Clicks, `+3,190` Follower Growth, `Oct 2026 Cycle`, `X (Twitter) 44%`, `LinkedIn Company 32%`, `Instagram Creator 18%`, `YouTube Video Shorts 6%`).
- **Backend & Database:**
  - No `/api/social/analytics` endpoint or social metrics/telemetry table exists.

---

## Inventory: Existing Files, APIs & Database Tables

### Existing Files
- **Frontend:**
  - `ai-jonny-frontend/src/pages/social/SocialSchedulerPage.tsx`
  - `ai-jonny-frontend/src/pages/social/SocialSchedulerPage.css`
  - `ai-jonny-frontend/src/components/modals/PlatformConnectionModal.tsx`
  - `ai-jonny-frontend/src/components/layout/AppShell.tsx`
  - `ai-jonny-frontend/src/pages/ads/ZunmeAdsPage.tsx`
  - `ai-jonny-frontend/src/pages/ads/AdFormatBuildersPage.tsx`
  - `ai-jonny-frontend/src/pages/ads/AdOnboardingWizard.tsx`
  - `ai-jonny-frontend/src/services/apiClient.ts`
  - `ai-jonny-frontend/src/App.tsx`
- **Backend:**
  - `ai-jonny-backend/src/routes/apiRouter.js`
  - `ai-jonny-backend/src/controllers/socialController.js`
  - `ai-jonny-backend/src/controllers/adsController.js`
  - `ai-jonny-backend/src/controllers/attachmentController.js`
  - `ai-jonny-backend/src/controllers/aiGenerateController.js`

### Existing API Endpoints (`ai-jonny-backend/src/routes/apiRouter.js`)
- `GET /api/social/accounts`
- `POST /api/social/accounts/connect`
- `DELETE /api/social/accounts/:id`
- `GET /api/social/posts`
- `POST /api/social/posts`
- `PATCH /api/social/posts/:id`
- `DELETE /api/social/posts/:id`
- `GET /api/social/calendar`
- `GET /api/ads/campaigns`
- `POST /api/ads/campaigns`
- `GET /api/ads/campaigns/:id`
- `PATCH /api/ads/campaigns/:id`
- `DELETE /api/ads/campaigns/:id`

### Existing Database Tables (`ai-jonny` MySQL)
- `social_accounts` (`0` rows): `id`, `user_id`, `platform`, `account_handle`, `avatar_url`, `status`, `connected_at`
- `social_posts` (`3` rows): `id`, `user_id`, `platform`, `title`, `content`, `format`, `scheduled_date`, `status`, `created_at`
- `ad_campaigns` (`1` row): `id`, `user_id`, `name`, `objective`, `status`, `budget_amount`, `budget_type`, `start_date`, `end_date`, `impressions`, `clicks`, `spend`, `created_at`
- `ad_creatives` (`0` rows): `id`, `campaign_id`, `headline`, `body_text`, `format`, `media_url`, `destination_url`, `created_at`

---

## Recommended Development Priorities

1. **Priority 1 — Fix Frontend-to-Backend Persistence (`SocialSchedulerPage.tsx` + `socialController.js`):**
   - Wire `handleCreatePost` (create & edit) to `apiClient.createSocialPost()` / `apiClient.updateSocialPost()`.
   - Wire `handleAddChannel`, `handleToggleAccount`, `handleModalConnect`, and `handleModalDisconnect` to `apiClient.connectSocialAccount()` / `apiClient.disconnectSocialAccount()`.
   - Extend `social_posts` schema to store `scheduled_time`, `media_url` / `attachment_id`, `campaign_id`, and multi-platform support.
2. **Priority 2 — Post Composer Completeness & Calendar Views:**
   - Replace the media checkbox with real file upload (`/api/attachments/upload`) and asset picker.
   - Add Draft saving, live multi-platform Post Preview, and wire `AI Enhance Copy` to `POST /api/ai/generate`.
   - Add **Daily** and **Weekly** calendar views and default the calendar to the current date.
3. **Priority 3 — Platform Integrations (Instagram, Facebook, LinkedIn):**
   - Add **Facebook** to `SocialPlatform` and UI.
   - Implement OAuth 2.0 flows, encrypted token storage in `social_accounts`, and platform publishing services (Meta Graph API + LinkedIn API).
4. **Priority 4 — Automated Scheduling Worker & Real Analytics:**
   - Add a background scheduler worker to auto-publish due `SCHEDULED` posts.
   - Replace hardcoded analytics in `SocialSchedulerPage.tsx` with a real `/api/social/analytics` endpoint backed by synced platform metrics.
5. **Priority 5 — Campaign Management Enhancements:**
   - Add campaign editing UI in `ZunmeAdsPage.tsx`, `ad_creatives` CRUD endpoints, and optional `campaign_id` grouping on `social_posts`.
