# Developer 3 – Task 11: Social Media Scheduling Automation & Reminder System Report

**Project:** Zunme AI (`zunme-ai-jonny`)  
**Module:** Social Media Management (`SocialSchedulerPage.tsx`, `socialController.js`, `socialSchedulerService.js`, MySQL)  
**Date:** 2026-12-05

---

## 1. Existing System Audit Findings

- **`ai-jonny-backend/src/index.js`**: Initialized `initializeQueueServices()` (BullMQ/in-memory for AI tasks) and graceful `SIGINT`/`SIGTERM` shutdown, with **no existing background social post scheduler or reminder worker**.
- **`ai-jonny-backend/src/db/pool.js`**: Already configured with `timezone: '+00:00'` for UTC database connections.
- **`social_posts` & `social_notifications`**: Stored `scheduled_date` (`VARCHAR`) and `scheduled_time` (`VARCHAR`) without an indexed `scheduled_at_utc` `DATETIME` column or `timezone` column, and had no `social_reminders` or `social_scheduler_locks` tables.
- **`SocialSchedulerPage.tsx`**: Settings tab had static placeholder text for timezones and lacked an Automation & Reminders monitor.

---

## 2. Files Created & Modified

### Created
- **`ai-jonny-backend/src/db/migrations/016_social_scheduling_automation.sql`**
- **`ai-jonny-backend/src/services/social/socialSchedulerService.js`**
- **`DEVELOPER_3_TASK_11_REPORT.md`**

### Modified
- **`ai-jonny-backend/src/index.js`**: Starts `startSocialScheduler()` on boot and calls `stopSocialScheduler()` during graceful shutdown.
- **`ai-jonny-backend/src/controllers/socialController.js`**: Updated `createPost` and `updatePost` to compute/store `scheduled_at_utc` & `timezone` and cancel stale `PENDING` reminders on reschedule/cancel; added Task 11 endpoints.
- **`ai-jonny-backend/src/routes/apiRouter.js`**: Registered `/social/settings/automation`, `/social/automation/overview`, `/social/automation/run-check`, `/social/posts/:id/reschedule`, and `/social/posts/:id/cancel`.
- **`ai-jonny-frontend/src/services/apiClient.ts`**: Added automation settings, overview, reschedule, cancel, and run-check client methods.
- **`ai-jonny-frontend/src/components/layout/AppShell.tsx`**: Added `Automation & Reminders` (`/social/automation`) sidebar link.
- **`ai-jonny-frontend/src/pages/social/SocialSchedulerPage.tsx`**: Added the **Automation** tab, Reschedule modal, Cancel action, and real **Timezone & Reminder Preferences** form in the **Settings** tab.

---

## 3. Database Migration (`016_social_scheduling_automation.sql`)

- Extended `social_posts` with `scheduled_at_utc DATETIME NULL`, `timezone VARCHAR(64) NOT NULL DEFAULT 'UTC'`, `cancelled_at TIMESTAMP NULL`, and `INDEX idx_social_posts_sched_utc (status, scheduled_at_utc)`. Backfilled `scheduled_at_utc` for existing date-formatted posts.
- Created `social_user_settings` (`user_id`, `timezone`, `reminder_24h_enabled`, `reminder_1h_enabled`, `reminder_due_enabled`, `reminder_overdue_enabled`).
- Created `social_reminders` with `UNIQUE KEY uq_post_reminder_instance (post_id, reminder_type, scheduled_for_utc)` and `ON DELETE CASCADE` FK to `social_posts`.
- Created `social_scheduler_locks` (`lock_name`, `locked_by`, `locked_until`, `last_run_at`, `last_result_json`) for multi-instance distributed locking.
- Applied via `npm run migrate`: `Applied 016_social_scheduling_automation.sql successfully.` (Exit code `0`).

---

## 4. Background Scheduler, Timezone & Reminder Workflow

- **UTC & DST Timezone Handling (`socialSchedulerService.js`)**:
  - `toUtcDate(dateStr, timeStr, timeZone)` uses 2-pass `Intl.DateTimeFormat` resolution to convert local date/time in any valid IANA timezone (e.g., `Asia/Kolkata`, `America/New_York`, `UTC`) into an exact UTC `Date`, handling DST boundaries without shifting existing records.
  - `formatDateInTimeZone(utcDate, timeZone)` converts UTC timestamps back into the user's configured timezone for display and reminder messages.
- **Background Worker (`startSocialScheduler` / `runSchedulerTick`)**:
  - Runs automatically 4s after server startup and repeats every `SOCIAL_SCHEDULER_INTERVAL_MS` (default `60000` ms).
  - Uses both an in-process `isTickRunning` overlap guard and a MySQL lease lock in `social_scheduler_locks` so multiple Railway replicas cannot process the same tick simultaneously.
  - Uses `INSERT IGNORE INTO social_reminders` on `(post_id, reminder_type, scheduled_for_utc)` so server restarts or repeated ticks never create duplicate reminders or duplicate `social_notifications`.
  - **Reminder Windows**:
    - `REMINDER_24H`: 1h to 24h before `scheduled_at_utc`.
    - `REMINDER_1H`: 0 to 1h before `scheduled_at_utc`.
    - `DUE_TIME`: 0 to 15m past `scheduled_at_utc` — notifies user for **manual publishing** and **never** marks `social_posts.status` as `PUBLISHED`.
    - `OVERDUE`: >15m past `scheduled_at_utc` while still `SCHEDULED`.
    - `PENDING_APPROVAL`: notifies `assigned_reviewer_id` when a post is pending approval within 24h of schedule or >12h after submission.

---

## 5. API Endpoints

- `GET /api/social/settings/automation` & `PUT /api/social/settings/automation`
- `GET /api/social/automation/overview` (supports `?platform=&campaignId=&status=&date=`)
- `POST /api/social/posts/:id/reschedule`
- `POST /api/social/posts/:id/cancel`
- `POST /api/social/automation/run-check`

---

## 6. Frontend Integration

- Added **Automation** tab in `SocialSchedulerPage.tsx` (`/social/automation`) displaying **Upcoming Scheduled Posts**, **Due Today**, **Overdue Posts**, **Pending Approval**, and **Reminder History** from MySQL, with Platform/Campaign/Status/Date filters, **Details**, **Reschedule**, and **Cancel** actions.
- Added **Configured Timezone** selector and reminder toggles to the **Settings** tab.

---

## 7. Verification & Test Results

1. **Database Migration (`npm run migrate`)**:
   - `Applied 016_social_scheduling_automation.sql successfully.` (Exit code `0`).
2. **Live Backend + MySQL E2E Verification (`node src/index.js`)**:
   - Timezone conversion (`Asia/Kolkata` `14:30` → `UTC`): `TZ_SAVED=Asia/Kolkata`, `UTC_CONVERT=2027-06-15T09:00:00`
   - 24h reminder & duplicate prevention: `REM_24H=1 DUP_24H=0`
   - 1h reminder: `REM_1H=1`
   - Due-time reminder & manual publishing safety (`status` remains `SCHEDULED`): `REM_DUE=1`, `STATUS_STILL_SCHEDULED=SCHEDULED`
   - Overdue detection: `REM_OVERDUE=1`
   - Cross-user reschedule restriction (`ads@zunme.ai` → `social@zunme.ai` post): `CROSS_USER_RESCHED=403`
   - Rescheduling updates UTC & triggers new reminder: `RESCHED_UTC=2027-06-20T09:00:00 NEW_1H=1`
   - Pending approval reminder for assigned reviewer: `PENDING_APPROVAL_REM=1`
   - Cancelled post receives no future reminders: `CANCEL_STATUS=CANCELLED AFTER_CANCEL_CREATED=0`
   - Automation overview & history: `OVERVIEW_HISTORY=6 TZ=Asia/Kolkata`
   - Cleanup: `CLEANUP_DONE=true`
3. **Frontend TypeScript Build (`npx tsc --noEmit` in `ai-jonny-frontend`)**:
   - Verified after final edit (exit code `0` — 0 errors).

---

## 8. Railway Deployment Requirements

- Set `JWT_SECRET` (minimum 32 characters) and `DATABASE_URL` / MySQL connection env vars (`DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`).
- Optional: set `SOCIAL_SCHEDULER_INTERVAL_MS` (default `60000`) to tune polling cadence.
- Multi-replica Railway deployments are supported safely via `social_scheduler_locks` DB lease locking and `UNIQUE KEY uq_post_reminder_instance`.

---

## 9. Remaining Limitations

- Per client requirement (manual channel linking without external OAuth/API), due-time and overdue notifications prompt the user to publish manually; automated external publishing to Instagram/Facebook/LinkedIn/X/YouTube/TikTok is intentionally not implemented.
