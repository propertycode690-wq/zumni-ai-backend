# Developer 3 – Task 7 Report: Advanced Social Media Content Calendar

**Project:** Zunme AI (`zunme-ai-jonny`)  
**Date:** 2026-12-03  
**Database:** MySQL (`127.0.0.1:3307`, database `ai-jonny`)

---

## 1. Existing Calendar Audit Findings

Before Task 7 implementation, inspecting `SocialSchedulerPage.tsx`, `SocialSchedulerPage.css`, and `socialController.js` revealed:
1. **Hardcoded Initial Date:** `currentCalendarDate` defaulted to `new Date(2026, 9, 16)` and `isToday` was hardcoded to `'2026-10-16'`.
2. **Missing Views:** Only Monthly view existed; Weekly and Daily views were not implemented.
3. **Missing Filters & Search:** Platform filter omitted `facebook` and `tiktok`; there was no status filter (`DRAFT`, `SCHEDULED`, `PUBLISHED`, `FAILED`) and no title/caption search.
4. **No Drag-and-Drop or Post Detail View:** Clicking a calendar post opened the Composer directly without a detail/reschedule modal.
5. **Backend Partial Update Bug in `socialController.js`:** `updatePost` overwrote `has_media`, `attachment_id`, `media_url`, and `media_type` with `0`/`NULL` when omitted in partial `PATCH` requests (such as drag-and-drop date rescheduling).

---

## 2. Features Implemented

- **Three Calendar Views + Switcher (`Month | Week | Day`):**
  - **Monthly View:** Complete month grid with prev/next/Today navigation, platform dots, time, status styling, media icon, and `+N more` jump to Day view.
  - **Weekly View:** 7-day responsive grid (`Sun–Sat`) showing all posts per day sorted by `scheduledTime`, platform badges, status badges, media indicator, and `+` quick-create per day.
  - **Daily View:** Single-day agenda view showing full post cards (time, status, platforms, caption preview, media indicator, Edit & Delete actions) plus empty-state and `"Create Post for YYYY-MM-DD"`.
- **Drag-and-Drop Rescheduling:**
  - Eligible posts (`DRAFT`, `SCHEDULED`, `FAILED`) can be dragged onto any date cell in Month or Week view.
  - `PUBLISHED` posts are non-draggable (`draggable={false}`) and blocked from rescheduling.
  - Optimistic UI update calls `apiClient.updateSocialPost(id, { scheduledDate })` and refreshes from MySQL; on failure, restores `previousPosts` and displays an error toast.
- **Create Post from Calendar:** Clicking any date or `+` button opens the existing Composer pre-filled with that `scheduledDate` (preserving AI generator, media upload, and Draft/Schedule actions).
- **Post Detail & Quick Reschedule Modal:** Clicking any calendar post opens a detail modal showing status, platforms, attached image/video preview, full caption/hashtags, inline Date/Time Quick Reschedule form, **Delete Post** (with confirmation modal), and **Open in Composer**.
- **Filters & Search:** Channel filter (`All`, `Instagram`, `Facebook`, `LinkedIn`, `X`, `YouTube`, `TikTok`), Status filter (`All`, `Drafts`, `Scheduled`, `Published`, `Failed`), and real-time title/caption search.
- **Loading & Empty States:** `isLoadingPosts` indicator while fetching from MySQL and clean empty states in Week/Day views.

---

## 3. Frontend Files Modified

- `ai-jonny-frontend/src/pages/social/SocialSchedulerPage.tsx`
- `ai-jonny-frontend/src/pages/social/SocialSchedulerPage.css`

---

## 4. Backend Files Modified

- `ai-jonny-backend/src/controllers/socialController.js`
  - Fixed `updatePost` so partial `PATCH` updates (like `{ scheduledDate }` or `{ scheduledDate, scheduledTime }`) preserve `has_media`, `attachment_id`, `media_url`, `media_type`, `platforms_json`, and `status`.
  - Allowed `'FAILED'` alongside `'DRAFT'` and `'SCHEDULED'` in `updatePost` status normalization.
  - Enhanced `getCalendar` to select `content`, `platforms_json`, `scheduled_time`, `has_media`, `attachment_id`, `media_url`, and `media_type` ordered by `scheduled_date ASC, scheduled_time ASC`.

---

## 5. APIs Reused

- `GET /api/social/posts`
- `POST /api/social/posts`
- `PATCH /api/social/posts/:id`
- `DELETE /api/social/posts/:id`
- `GET /api/social/calendar`
- `GET /api/attachments/:id/file` (for attached media preview in Post Detail Modal)

---

## 6. Database Changes

- None required for Task 7 (reused `social_posts` table and columns from Migrations 010 & 011, preserving all existing records).

---

## 7. Monthly, Weekly & Daily View Test Results

- **Frontend TypeScript Check (`npx tsc --noEmit` in `ai-jonny-frontend`):** Passed with **0 errors** (`exit code 0`).
- **Real MySQL Hydration:** Verified `GET /api/social/posts` and `GET /api/social/calendar` return persisted posts (`scheduled_date`, `scheduled_time`, `platforms_json`, `status`, `has_media`, `media_url`).
- **Draft & Scheduled Visibility:** Created a `DRAFT` post (`status: DRAFT`, `2026-12-15 11:00`) and `SCHEDULED` post (`2026-12-31 23:55`) and verified both appear in MySQL and calendar responses.

---

## 8. Drag-and-Drop Test Results

- **Boundary Reschedule (`PATCH /api/social/posts/:id` with `{ scheduledDate: '2027-01-01' }`):**
  - Status: `200 OK`
  - Updated date: `2027-01-01`, preserved time: `23:55`
  - `MEDIA_PRESERVED: true` (`has_media === 1`, `media_url === '/api/images/file/sample.png'`)
  - `PLATFORMS_PRESERVED: ["instagram","facebook","linkedin"]`
- **Calendar Persistence:** `GET /api/social/calendar` returned `date: 2027-01-01`, `scheduled_time: 23:55`.

---

## 9. Date/Time & Timezone Verification

- Replaced hardcoded `2026-10-16` and `.toISOString().split('T')[0]` UTC date formatting with local `formatLocalDateStr(new Date())` (`YYYY-MM-DD` using `getFullYear()`, `getMonth()`, `getDate()`), preventing midnight UTC date-shift bugs (e.g. in `+05:30` local timezone).
- Verified month-boundary & year-boundary date (`2026-12-31 23:55` → `2027-01-01 23:55`) stored and retrieved without date shifting.

---

## 10. Security & Ownership Test Results

- **Cross-User Isolation (`social@zunme.ai` vs `ads@zunme.ai`):**
  - `PATCH /api/social/posts/:id` from `ads@zunme.ai` on `social@zunme.ai`'s post → **`404`**.
  - `DELETE /api/social/posts/:id` from `ads@zunme.ai` on `social@zunme.ai`'s post → **`404`**.
- **Owner Cleanup:** `DELETE /api/social/posts/:id` from `social@zunme.ai` → **`200`**.

---

## 11. Remaining Bugs or Limitations

- Automated background publishing of `SCHEDULED` posts at their due `scheduled_date` + `scheduled_time` is not yet implemented (requires an active scheduler worker + live OAuth credentials).
- In `SocialSchedulerPage.tsx`, calendar grid uses `filteredPosts` from `GET /api/social/posts`; `GET /api/social/calendar` is verified on the backend and available for lightweight calendar-only consumers.
