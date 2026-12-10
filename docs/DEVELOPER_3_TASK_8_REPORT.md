# Developer 3 – Task 8 Report: Social Media Analytics Dashboard

**Project:** Zunme AI (`zunme-ai-jonny`)  
**Date:** 2026-12-03  
**Database:** MySQL (`127.0.0.1:3307`, database `ai-jonny`)

---

## 1. Files Created and Modified

- **Modified:** `ai-jonny-backend/src/controllers/socialController.js`
  - Added `resolveAnalyticsDateRange()`, `queryAnalyticsDataset()`, `getAnalytics()`, and `exportAnalyticsCsv()`.
- **Modified:** `ai-jonny-backend/src/routes/apiRouter.js`
  - Registered `GET /api/social/analytics` and `GET /api/social/analytics/export` behind `requireAuth`.
- **Modified:** `ai-jonny-frontend/src/services/apiClient.ts`
  - Added `getSocialAnalytics()` and `exportSocialAnalyticsCsv()`.
- **Modified:** `ai-jonny-frontend/src/pages/social/SocialSchedulerPage.tsx`
  - Replaced the basic Analytics tab with the full DB-backed Social Media Analytics Dashboard (overview cards, date/platform filters, CSS/SVG charts, 6-platform breakdown, paginated performance table, CSV export, loading/empty/error states, and manual-account disclaimer).
- **Created:** `DEVELOPER_3_TASK_8_REPORT.md` (this report).

---

## 2. Frontend Implementation

- **Manual Channel Notice Banner:** Clearly displays *"Live platform analytics are unavailable for manually added accounts."* and distinguishes internal Zunme MySQL statistics from external platform telemetry.
- **Date & Platform Filters + CSV Export:** `Last 7 Days`, `Last 30 Days`, `Last 90 Days`, `All Time`, `Custom Range` (`startDate` / `endDate`), Platform selector (`All`, `Instagram`, `Facebook`, `LinkedIn`, `X`, `YouTube`, `TikTok`), Refresh button, and **Export CSV** button.
- **6 Overview KPI Cards:** `Total Posts`, `Draft Posts`, `Scheduled Posts`, `Published Posts`, `Failed Posts`, and `Saved Accounts` (showing `MANUALLY ADDED` vs `OAuth` counts).
- **Charts & Platform Breakdown:**
  - **Posts Over Time** bar chart (`postsOverTime` from MySQL).
  - **Posts by Status** progress-bar breakdown (`DRAFT`, `SCHEDULED`, `PUBLISHED`, `FAILED`).
  - **Platform-Wise Breakdown** cards for all 6 platforms (`Instagram`, `Facebook`, `LinkedIn`, `X`, `YouTube`, `TikTok`) showing total, scheduled, draft, published, failed, and account connection type.
- **Paginated Post Performance Table:** Shows `Post`, `Platform(s)`, `Status`, `Created`, `Scheduled`, `Views`, `Likes`, `Comments`, `Shares`, and `Eng. Rate` (`N/A` when external metrics are unavailable — never fake numbers) with Previous/Next pagination.

---

## 3. Backend APIs Implemented

- **`GET /api/social/analytics`** (`requireAuth`):
  - Validates `range` (`7d | 30d | 90d | custom | all`), `startDate`/`endDate` (`YYYY-MM-DD`, `startDate <= endDate`), `platform`, `page`, and `limit` (`1..100`).
  - Scoped strictly to `WHERE user_id = ?` (`social_posts` & `social_accounts`).
  - Returns `overview`, `byStatus`, `byPlatform`, `postsOverTime`, `liveMetricsStatus`, `pagination`, and `posts`.
- **`GET /api/social/analytics/export`** (`requireAuth`):
  - Uses the same validated filters and user-ownership scoping.
  - Streams RFC-4180 escaped CSV (`text/csv; charset=utf-8`) with `N/A (No API)` for unavailable external telemetry.

---

## 4. Database Changes

- None required for Task 8 (reused existing `social_posts` and `social_accounts` tables).

---

## 5. Metrics Actually Available (From MySQL)

- Total Posts, Draft Posts, Scheduled Posts, Published Posts, Failed Posts.
- Total Saved Accounts, Manually Added Accounts count (`oauth_connected = 0`), OAuth Connected Accounts count (`oauth_connected = 1`).
- Per-platform post counts & status distribution across all 6 platforms (`instagram`, `facebook`, `linkedin`, `twitter`, `youtube`, `tiktok`).
- Posts over time grouped by date.
- Per-post metadata (`id`, `title`, `content`, `platforms`, `status`, `createdDate`, `scheduledDate`, `scheduledTime`).

---

## 6. Metrics Unavailable (No Platform API Connected)

Because channels are manually linked without OAuth/API integration:
- Live **Views / Impressions**, **Likes**, **Comments**, **Shares**, and **Engagement Rate** are unavailable and explicitly reported as `null` / `N/A` (`N/A (No API)` in CSV).
- Top-performing post ranking by live engagement is not fabricated.

---

## 7. Test Results (Verified)

1. **Frontend TypeScript Check (`npx tsc --noEmit` in `ai-jonny-frontend`):**
   - Passed with **0 errors** (`exit code 0`).
2. **Overview & Manual Account Status (`GET /api/social/analytics?range=30d`):**
   - `ANALYTICS_OVERVIEW: true`, `TOTAL: 2`, `DRAFT: 1`, `SCHED: 1`, `MANUAL_ACC: 1`, `OAUTH_ACC: 0`.
   - `liveMetricsStatus`: `available: false`, `"Live platform analytics are unavailable for manually added accounts."`.
   - `PLATFORMS_COUNT: 6`, `IG_TOTAL: 1`.
3. **Platform Filter (`platform=instagram`):**
   - Filtered to `1` matching Instagram post and excluded the LinkedIn-only draft (`HAS_POST1: true`, `NO_POST2: true`).
4. **Invalid Custom Date Range (`startDate > endDate`):**
   - Returned `400` (`"startDate cannot be after endDate."`).
5. **Empty Analytics State & Cross-User Ownership (`ads@zunme.ai`):**
   - Returned `totalPosts: 0` (`OWNERSHIP_ISOLATION_B: true`), completely isolated from `social@zunme.ai`'s records.
6. **Unauthenticated Access:**
   - `GET /api/social/analytics` without JWT returned `401`.
7. **CSV Export (`GET /api/social/analytics/export?range=30d`):**
   - Returned `200`, `Content-Type: text/csv`, valid header `Post ID,Title,Caption,...`, and `N/A (No API)` for unavailable external metrics.

---

## 8. Remaining Issues

- External platform telemetry (Views, Likes, Comments, Shares, Engagement Rate) requires real OAuth-connected accounts and periodic platform insights sync jobs if/when API integration is enabled in the future.
