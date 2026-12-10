# Developer 3 – Task 10: Social Media Content Approval & Team Collaboration Report

**Project:** Zunme AI (`zunme-ai-jonny`)  
**Module:** Social Media Management (`SocialSchedulerPage.tsx`, `socialController.js`, MySQL)  
**Date:** 2026-12-04

---

## 1. Existing System Audit Summary

- **Users & Roles**: `users` table (`001_initial_schema.sql` + `009_users_role_column.sql`) stores `role ENUM('USER', 'ADMIN', 'SUPER_ADMIN')`. `authMiddleware.js` attaches `req.user` (`{ id, email, name, role, isGuest }`).
- **Social Posts & Campaigns**: `social_posts` and `social_campaigns` / `social_campaign_posts` already exist in MySQL with `user_id` ownership isolation.
- **Notifications**: No general notifications table existed in `ai-jonny-backend`, so a dedicated `social_notifications` table was added without duplicating user or campaign systems.
- **Publishing Restrictions**: Channels are manually linked (`MANUALLY ADDED`) with no external publishing APIs; therefore `approval_status` is strictly separated from `social_posts.status`, and approving a post never marks it as `PUBLISHED`.

---

## 2. Database Migration

Created and applied:
- **`ai-jonny-backend/src/db/migrations/015_social_approval_collaboration.sql`**
  - Extended `social_posts` with `approval_status ENUM('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED') NOT NULL DEFAULT 'DRAFT'`, `assigned_creator_id`, `assigned_reviewer_id`, `submitted_at`, `reviewed_at`, `reviewed_by`.
  - Extended `social_campaigns` with `assigned_reviewer_id`.
  - Created `social_team_members` (`user_id` UNIQUE, `team_role ENUM('CREATOR', 'REVIEWER', 'ADMIN')`, `assigned_by`).
  - Created `social_post_approval_history` (`post_id` FK `ON DELETE CASCADE`, `actor_id`, `actor_name`, `actor_role`, `action`, `from_status`, `to_status`, `comment`, `created_at`).
  - Created `social_post_comments` (`post_id` FK `ON DELETE CASCADE`, `user_id`, `user_name`, `user_role`, `comment`, `decision`, `created_at`).
  - Created `social_notifications` (`user_id`, `type`, `title`, `message`, `post_id`, `campaign_id`, `actor_id`, `is_read`, `created_at`).
  - Verified via `npm run migrate`: `Applied 015_social_approval_collaboration.sql successfully.` (Exit code `0`).

---

## 3. Backend APIs & Role Permissions

Implemented in **`ai-jonny-backend/src/controllers/socialController.js`** and registered in **`ai-jonny-backend/src/routes/apiRouter.js`** (all protected by `requireAuth`):

- `GET /api/social/team` — Lists Zunme users with their effective social role (`ADMIN` for system `ADMIN`/`SUPER_ADMIN`, or `social_team_members.team_role` defaulting to `CREATOR`).
- `PATCH /api/social/team/:userId` — Admin-only (`403` for non-admins) endpoint to assign `CREATOR`, `REVIEWER`, or `ADMIN` team roles.
- `GET /api/social/approvals` — Returns Approval Queue filtered by `?status=PENDING_APPROVAL|APPROVED|REJECTED|CHANGES_REQUESTED|DRAFT` plus DB-backed counts. Scoped to user's owned/assigned posts (`ADMIN` sees all).
- `GET /api/social/posts/:id/approval` — Returns post details, comments, and complete approval history (`403` for unauthorized users).
- `POST /api/social/posts/:id/assign` — Assigns `assignedCreatorId` / `assignedReviewerId` (allowed for post owner, campaign owner, or `ADMIN`), records history, and creates `TEAM_ASSIGNMENT` notifications.
- `POST /api/social/posts/:id/submit-approval` — Transitions `DRAFT`, `CHANGES_REQUESTED`, or `REJECTED` → `PENDING_APPROVAL`, records `SUBMITTED` / `RESUBMITTED` history, and notifies the assigned reviewer (`APPROVAL_REQUEST` / `POST_RESUBMITTED`).
- `POST /api/social/posts/:id/review` — Enforces Reviewer/Admin permissions (prevents self-approval by Creators with `403`, requires `PENDING_APPROVAL` status, requires comment on `REJECTED` / `CHANGES_REQUESTED`), transitions `approval_status`, preserves `social_posts.status` (never auto-publishes), records history & comment, and notifies creator/owner (`POST_APPROVED`, `POST_REJECTED`, `CHANGES_REQUESTED`).
- `POST /api/social/posts/:id/comments` — Saves persistent comments with `user_id`, `user_name`, `user_role`, and timestamp.
- `POST /api/social/campaigns/:id/assign-reviewer` — Allows campaign owners/Admins to assign a campaign reviewer and optionally propagate to unassigned campaign posts.
- `GET /api/social/notifications`, `PATCH /api/social/notifications/:id/read`, `POST /api/social/notifications/read-all` — In-app notification feed scoped to `req.user.id`.

Also updated `SocialController.updatePost` to block creator edits while `approval_status === 'PENDING_APPROVAL'` (`400`) and reset `APPROVED` → `DRAFT` if content/title/media/platforms are modified, and updated `fetchUsersMap` / `enrichPostWithUsers` to avoid cross-table MySQL collation mismatches (`utf8mb4_unicode_ci` vs `utf8mb4_general_ci`).

---

## 4. Frontend Implementation

- **`ai-jonny-frontend/src/services/apiClient.ts`**: Added `getSocialTeam`, `updateSocialTeamMemberRole`, `getSocialApprovals`, `getSocialPostApprovalDetails`, `assignSocialPostTeam`, `submitSocialPostForApproval`, `reviewSocialPost`, `addSocialPostComment`, `assignSocialCampaignReviewer`, `getSocialNotifications`, `markSocialNotificationRead`, `markAllSocialNotificationsRead`.
- **`ai-jonny-frontend/src/components/layout/AppShell.tsx`**: Added `Approvals & Team` (`/social/approvals`) sidebar link under Social navigation.
- **`ai-jonny-frontend/src/pages/social/SocialSchedulerPage.tsx`**:
  - Added **Approvals & Team** tab (`/social/approvals`) with status filter pills (`All`, `Pending Approval`, `Approved`, `Changes Requested`, `Rejected`, `Draft`), DB-backed counts, loading/empty/error states, and **Team Roles & Permissions** management table.
  - Added **Content Approval & Collaboration Modal** with post summary, Creator/Reviewer assignment selectors, Submit/Resubmit button, Reviewer decision controls (`Approve`, `Request Changes`, `Reject`), persistent Comments thread, and complete Approval History timeline.
  - Added **Notifications Bell & Dropdown** in the Social header with unread count badge, click-to-open post approval thread, and Mark All Read.
  - Integrated approval badges & **Approval** quick-action into **Campaign Detail** (plus Campaign Reviewer selector and Pending/Approved counts) and **Publishing Queue** cards.

---

## 5. Verification & Test Results

1. **Database Migration (`npm run migrate`)**:
   - `Applied 015_social_approval_collaboration.sql successfully.` (Exit code `0`).
2. **Frontend TypeScript Build (`npx tsc --noEmit` in `ai-jonny-frontend`)**:
   - Passed with **0 errors** (Exit code `0`).
3. **Live Backend + MySQL E2E Verification (`node src/index.js` on port `5000`)**:
   - Team Role Permission Guard (`CREATOR` → `403`, `ADMIN` sets `REVIEWER` → `200`): `TEAM_ROLE_GUARD=403 ADMIN_SET_REVIEWER=REVIEWER`
   - Campaign Reviewer Assignment: `CAMP_REVIEWER_ASSIGNED=true`
   - Post Submission (`DRAFT` → `PENDING_APPROVAL`): `SUBMIT_STATUS=PENDING_APPROVAL`
   - Self-Approval Blocked (`403`) & Edit While Pending Blocked (`400`): `SELF_APPROVE=403 EDIT_PENDING=400`
   - Cross-User Unauthorized Access Blocked (`403`): `CROSS_USER_APPROVAL_GET=403`
   - Changes Requested (`CHANGES_REQUESTED`) & Creator Resubmission (`PENDING_APPROVAL`): `CHANGES_REQ_STATUS=CHANGES_REQUESTED`, `RESUBMIT_1=PENDING_APPROVAL`
   - Rejection (`REJECTED`), Resubmission, & Approval (`APPROVED`) without auto-publishing: `REJECT=REJECTED`, `APPROVE=APPROVED`, `POST_STATUS_NOT_PUBLISHED=SCHEDULED`
   - Comments, Approval History, Queue Filtering, Campaign Approved Count, & Notifications: `COMMENTS=7`, `HISTORY=7`, `QUEUE_APPROVED_HAS_POST=true`, `CAMP_APPROVED_COUNT=1`, `CREATOR_NOTIFS=3`, `REVIEWER_NOTIFS=3`
   - Cleanup completed cleanly: `CLEANUP_DONE=true`.

---

## 6. Remaining Limitations

- External social platform publishing and live analytics remain intentionally disabled per the client's manual channel-linking requirement (`Approval` confirms content readiness only and does not publish to external networks).
