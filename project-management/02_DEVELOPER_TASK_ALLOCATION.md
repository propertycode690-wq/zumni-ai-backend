# 02 — Developer 1 & Developer 2 Master Task Allocation

**Detailed Reference:** [01_MASTER_PROJECT_AUDIT_REPORT.md](file:///C:/Users/Kiaan%20technology/Desktop/Zunmi-ai-updated/01_MASTER_PROJECT_AUDIT_REPORT.md)  
**Total Remaining Tasks:** 47 (`TASK-001`–`TASK-047`) | **P0:** 9 | **P1:** 22 | **P2:** 14 | **P3:** 2

> **Allocation Strategy:** Work strictly in priority order (**P0 → P1 → P2 → P3**). Within each priority, tackle unblocked **EASY** and **MEDIUM** tasks first while keeping critical security/DB blockers at the front.

---

## PRIORITY 0 — CRITICAL (9 Tasks)

### Developer 1 — P0 (7 Tasks | 6.5d)
1. **`TASK-001` — Restrict CORS Allowlist** *(EASY | 0.5d | Dep: None)*  
   Replace `origin: true` in `app.js` with an explicit allowlist from `config.frontendUrl` / env.
2. **`TASK-002` — Fix Warehouse Public RBAC Bypass** *(EASY | 0.5d | Dep: None)*  
   Ignore `?includeAll=true` on `GET /api/warehouse/templates` unless caller is `ADMIN`/`SUPER_ADMIN`.
3. **`TASK-003` — Fix Vision Attachment IDOR** *(EASY | 0.5d | Dep: None)*  
   Enforce `conversations.user_id = req.user.id` when `VisionController` reads an `attachmentId`.
4. **`TASK-004` — Remove Ads Controller Auth Fallback** *(EASY | 0.5d | Dep: None)*  
   Remove `'usr_creator'` fallback in `AdsController`; return `401` for unauthenticated/guest callers.
5. **`TASK-005` — Harden AI Generate & Chat Endpoints** *(MEDIUM | 1.5d | Dep: None)*  
   Add rate limits, prompt size caps, `AbortController` timeouts, and `temperature`/`maxTokens` forwarding on `/api/ai/generate` & `/messages`.
6. **`TASK-006` — Promote Video & Notifications Migrations** *(MEDIUM | 1.5d | Dep: None)*  
   Promote `pending/010_video_studio_schema.sql` (`018`) and `setupNotifications.js` (`019`) into `src/db/migrations/` so fresh DB deploys succeed.
7. **`TASK-007` — Security Headers, Global Rate Limit & Error Sanitization** *(MEDIUM | 1.5d | Dep: None)*  
   Add `helmet`, global `/api` rate limiter, and sanitize `errorHandler.js` / provider errors.

### Developer 2 — P0 (2 Tasks | 7.5d)
1. **`TASK-026` — Word Processor AI Live Check & UI Polish** *(EASY | 1.5d | Dep: None | **BLOCKED: Live LLM key + Chrome**)*  
   Fix `documentConverter.ts` HTML regex, `Accept` UX, and `apiClient.ts` timeout; verify all 14 actions live once LLM key & Chrome are ready.
2. **`TASK-025` — Build Design Studio & Brand Identity Backend (19 Endpoints)** *(HARD | 6.0d | Dep: `TASK-006` | **Shared: Dev 2 primary, Dev 1 DB review**)*  
   Create `020` migration (`brands`, `brand_assets`, `designs`, `design_assets`), `brandController.js`, `designController.js`, and all 19 missing `/api/brands*` & `/api/designs*` routes.

---

## PRIORITY 1 — HIGH PRIORITY (22 Tasks)

### Developer 1 — P1 (9 Tasks | 30.0d + 1 NI)
1. **`TASK-028` — Fix Image Queue Blocking & BullMQ Boot Listeners** *(MEDIUM | 2.0d | Dep: None | Blocker: Redis for BullMQ)*  
   Make `POST /api/images/generate` async via `imageWorker` + polling, and attach `redisManager.on('ready')` in `imageWorker.js` & `videoExportQueue.js`.
2. **`TASK-017` — Enforce Super Admin Platform Settings** *(MEDIUM | 3.0d | Dep: `TASK-005`)*  
   Enforce `maintenance_mode`, `default_model`, `strict_citation_grounding`, hourly caps, and `session_timeout_minutes` in backend middleware.
3. **`TASK-008` — Dockerfiles, Compose & `.env.example`** *(HARD | 3.0d | Dep: `TASK-006`)*  
   Add backend/frontend `Dockerfile`s, root `docker-compose.yml`, and document all Redis/Video/ComfyUI/Qdrant/`WP_AI` env vars.
4. **`TASK-009` — Database Foreign Keys & Seed Cleanup** *(HARD | 4.0d | Dep: `TASK-006`)*  
   Add FKs/indexes to `006_full_platform_schema.sql` (30 tables), `003`, `004`, and clean dangling `007` seed `user_id`s.
5. **`TASK-010` — Enforce Quotas & Usage Tracking** *(HARD | 3.0d | Dep: `TASK-009`)*  
   Wire `user_quotas` & `usage_records` across AI, search, image, and storage endpoints.
6. **`TASK-011` — Shared Storage & DB Job-State Refactor** *(HARD | 4.0d | Dep: `TASK-006`)*  
   Replace local `.meta.json` sidecars & `uploads/` reliance with MySQL job state + local/S3 storage adapter.
7. **`TASK-013` — Backend Integration Tests & CI E2E** *(HARD | 5.0d | Dep: `TASK-001`–`007` | **Shared: Dev 1 primary, Dev 2 E2E**)*  
   Add `node --test` suites for Social, Ads, Store, Mail, Support, Notifications, Admin, Image, SEO, Vision.
8. **`TASK-027` — Stripe Checkout, Webhooks & Creator Payouts** *(HARD | 6.0d | Dep: `TASK-009` | **BLOCKED: Stripe keys** | **Shared: Dev 1 BE, Dev 2 UI**)*  
   Implement Stripe Checkout & webhooks for Plans, Store orders, and Creator payouts.
9. **`TASK-029` — GPU Infra & Live Image/Video E2E** *(VERY HARD | **NEEDS INVESTIGATION** ~5–8d | Dep: `TASK-006, 011, 028` | **BLOCKED: 10–24GB NVIDIA GPU + weights**)*  
   Deploy ComfyUI & `ai-video-engine` on GPU host and verify live SD1.5, T2V/I2V, and FFmpeg exports.

### Developer 2 — P1 (13 Tasks | 19.5d + 1 NI)
1. **`TASK-014` — Super Admin Role-Change & Plan-Assign UI** *(EASY | 0.5d | Dep: None)*  
   Wire `handleRoleChange` dropdown and `assign-plan` selector in `SuperAdminUsersPage.tsx`.
2. **`TASK-015` — Super Admin Plans `$` Fix, Audit & Create/Delete UI** *(EASY | 0.5d | Dep: None)*  
   Fix `$` currency stripping, add Create/Delete plan UI, and log edits to `settings_audit_logs`.
3. **`TASK-016` — Super Admin Audit Log Details & Pagination** *(EASY | 0.5d | Dep: None)*  
   Preserve `details` JSON, join `users.role`, and add pagination in `adminController.js` & UI.
4. **`TASK-018` — Fix Admin Overview Library Asset Count** *(EASY | 0.5d | Dep: None)*  
   Replace user-scoped `GET /api/library` call in `AdminDashboardPage.tsx` with platform-wide count.
5. **`TASK-038` — Fix CRM Won-Deals, BANT Field & N+1 Projects** *(EASY | 1.0d | Dep: None)*  
   Fix `'CLOSED_WON'` → `'WON'` and `l.role` → `l.jobTitle` in `crmService.js`; remove N+1 `getCrmProjectById` calls.
6. **`TASK-045` — Remove Fake Ads SQL Defaults & ROAS/CPA Fallbacks** *(EASY | 1.0d | Dep: `TASK-004`)*  
   Reset `ad_campaigns` defaults (`48200`/`1840`/`840.50`) to `0` and remove hardcoded `4.2x`/`$2.14` fallbacks.
7. **`TASK-020` — Replace Mock Admin System Integrations  n** *(MEDIUM | 2.0d | Dep: None)*  
   Replace `INITIAL_INTEGRATIONS`, fake toast pings, and local toggles in `AdminIntegrationsPage.tsx` with real API/DB state.
8. **`TASK-021` — Fix Admin SEO Scope & Hardcoded KPI** *(MEDIUM | 2.0d | Dep: None)*  
   Add platform-wide admin SEO endpoint and replace hardcoded `4` KPI in `AdminSEOMarketingPage.tsx`.
9. **`TASK-043` — Wire Social OAuth UI & Tab Sync** *(MEDIUM | 2.0d | Dep: None | Blocker: OAuth keys for live test)*  
   Connect `SocialSchedulerPage.tsx` to `/api/social/oauth/*`, fix `refreshAccounts` hardcoded `MANUALLY ADDED`, and fix tab sync lists.
10. **`TASK-019` — Replace Mock Admin AI Tools Catalog** *(MEDIUM | 1.5d | Dep: `TASK-010`)*  
    Replace `DEFAULT_TOOLS` in `AdminAIToolsPage.tsx` with DB-persisted toggles and real `usage_records` counts.
11. **`TASK-012` — Frontend Vitest + RTL Setup & Core Tests** *(HARD | 4.0d | Dep: None)*  
    Add Vitest + React Testing Library in `zunmi-ai-frontend` covering Auth, Library, WordProcessor, CRM, Social, Ads.
12. **`TASK-039` — Replace Mock CRM Prospect Research (`Alex Morgan`)** *(HARD | 4.0d | Dep: `TASK-038` | Blocker: LLM/Qdrant)*  
    Wire `CrmController.copilotChat` to `CrmAgentService`/`CrmRagService` + LLM grounding; remove fabricated contact output.
13. **`TASK-044` — Social Live External Publishing & Insights** *(VERY HARD | **NEEDS INVESTIGATION** ~12–18d | Dep: `TASK-043` | **BLOCKED: Meta/X/LinkedIn/YT/TikTok app reviews** | **Shared: Dev 2 primary, Dev 1 worker support**)*  
    Build external publishing clients and engagement insights sync across all 6 social platforms.

---

## PRIORITY 2 — MEDIUM PRIORITY (14 Tasks)

### Developer 1 — P2 (4 Tasks | 14.0d + 1 NI)
1. **`TASK-030` — zBox Real SMTP, IMAP & DNS Verification** *(HARD | 6.0d | Dep: `TASK-008` | **BLOCKED: SMTP/IMAP relay & DNS**)*  
   Wire `nodemailer` SMTP, inbound IMAP/webhook sync, and real DNS TXT verification; remove `setTimeout` mocks in `ZBoxPage.tsx`.
2. **`TASK-042` — Business Team & Access RBAC + Org Settings** *(HARD | 3.0d | Dep: `TASK-009`)*  
   Add `business_team_members` & `business_settings` tables/APIs and wire both placeholder tabs in `BusinessWorkspacePage.tsx`.
3. **`TASK-046` — Ads Full DB Persistence + Wizard/Format Wiring** *(HARD | 5.0d | Dep: `TASK-045` | **Shared: Dev 1 BE, Dev 2 UI**)*  
   Persist all campaign, creative (`ad_creatives`), and targeting fields; wire `AdOnboardingWizard` & `AdFormatBuildersPage`.
4. **`TASK-047` — Ads Billing, Bidding, Monetization & Delivery** *(VERY HARD | **NEEDS INVESTIGATION** ~10–15d | Dep: `TASK-027, 046` | **BLOCKED: Stripe + Meta/Google/Amazon Ads APIs** | **Shared: Dev 1 BE, Dev 2 UI**)*  
   Implement Stripe ad wallet/invoices, persistent keyword bidding, creator payouts, and external ad delivery.

### Developer 2 — P2 (10 Tasks | 19.5d)
1. **`TASK-024` — Admin Reports CSV Export & Real Usage Metrics** *(EASY | 1.0d | Dep: None)*  
   Wire `GET /api/admin/reports/export` in UI and replace hardcoded `180ms`/`activeClusters: 4` in `usageController.js`.
2. **`TASK-034` — Replace Mock Public Creator Profile & Marketplace** *(EASY | 1.5d | Dep: None)*  
   Serve approved `creator_profiles`/`creator_submissions` from DB in `PublicCreatorProfilePage` & `CreatorStudioPage`.
3. **`TASK-035` — Coding Studio User Diff Input & SEO Projects** *(EASY | 1.5d | Dep: None)*  
   Replace static `SAMPLE_DIFFS` with user diff input in `CodingDevStudioPage` and wire `/api/seo/projects` in `SEOWorkspacePage`.
4. **`TASK-023` — Admin Support Thread History, Filters & Audit** *(MEDIUM | 1.5d | Dep: None)*  
   Fetch `GET /api/support/tickets/:id` in modal, add filter controls, and validate/audit status updates.
5. **` 
6. **`TASK-032` — Wire Custom Agents Knowledge Uploads to RAG** *(MEDIUM | 2.5d | Dep: None | Blocker: Qdrant/Ollama for live vector search)*  
   Index uploaded knowledge files via `KnowledgeController` and retrieve context in agent playground.
7. **`TASK-041` — Persist B4B Booking, Business Support & CRM Sync** *(MEDIUM | 2.5d | Dep: None)*  
   Persist `B4BAmericaBookingModal`, Business Support ticket form, and CRM Sync modal to MySQL.
8. **`TASK-022` — Admin Creator Badge Verification & Payout Approval** *(MEDIUM | 2.0d | Dep: `TASK-027`)*  
   Add admin endpoints & UI to verify `creator_profiles.is_verified` and approve/reject `creator_payouts`.
9. **`TASK-040` — Fix Business Starter Ad Bridge & Content Calendar** *(MEDIUM | 2.0d | Dep: `TASK-046`)*  
   Replace misleading "live campaign" claim with real `ad_campaigns` draft creation; add calendar edit & Social link.
10. **`TASK-031` — Merchant Zone Product CRUD & Profile Persistence** *(MEDIUM | 3.0d | Dep: `TASK-027` | Blocker: Shopify API if enabled)*  
    Add `/api/merchant/products` CRUD, wire `PATCH /api/merchant/profile`, and replace/scope Shopify stub.

---

## PRIORITY 3 — LOW PRIORITY (2 Tasks)

### Developer 1 — P3 (0 Tasks | 0.0d)
*(None — Dev 1 supports P3 integration/security reviews as needed.)*

### Developer 2 — P3 (2 Tasks | 2.0d + 1 NI)
1. **`TASK-036` — Search Ads, Global JWT Revocation & MVP→zBox Handoff** *(MEDIUM | 2.0d | Dep: `TASK-030, 046`)*  
   Wire `SearchPage` ads to `ad_campaigns`, add server-side JWT revocation for "Sign Out Everywhere", pass content to `/zbox`.
2. **`TASK-037` — Scope/Implement Animation Character Studio** *(VERY HARD | **NEEDS INVESTIGATION** | Dep: `TASK-029` | Blocker: Product decision / animation model)*  
   Connect to real animation/I2V pipeline or remove fake `setInterval` scrubber and relabel as Storyboard Concepting.

---

## Deferred / Postponed Tasks Register

| Task ID | Task Description | Original Priority | Postponed By | Reason | Blocker | Dependency | Revisit Condition | Status |
|---|---|---|---|---|---|---|---|---|
| *(None)* | — | — | — | — | — | — | — | — |

---

## Daily Morning Workflow Protocol

1. **Identify Developer:** Confirm `Developer 1` or `Developer 2` and read their daily work log.
2. **Verify Prior Work:** Confirm tests, DB state, or file diffs for the last completed task before marking it done.
3. **Select Next Eligible Task:** Pick the highest-priority (**P0 → P1 → P2 → P3**) unblocked task owned by that developer whose **Dependencies** are all verified complete, preferring **EASY/MEDIUM** first within that priority.
4. **Never Skip Silently:** If a task is blocked (e.g., missing Stripe/OAuth/GPU), log it in the Deferred Register above before moving to the next eligible task.
5. **Confirm Assignment:** Output **Task ID**, **Exact Scope**, **Dependencies**, and **Expected Verification**.

---

## Developer Workload Totals

| Developer | P0 | P1 | P2 | P3 | Total Tasks | Estimated Effort |
|---|---:|---:|---:|---:|---:|---|
| **Developer 1** | 7 (`6.5d`) | 9 (`30.0d` + 1 NI) | 4 (`14.0d` + 1 NI) | 0 (`0.0d`) | **20** | **`50.5` dev-days + 2 `NEEDS INVESTIGATION` (`~15–23d`)** |
| **Developer 2** | 2 (`7.5d`) | 13 (`19.5d` + 1 NI) | 10 (`19.5d`) | 2 (`2.0d` + 1 NI) | **27** | **`48.5` dev-days + 2 `NEEDS INVESTIGATION` (`~16–26d`)** |
| **Combined** | **9** | **22** | **14** | **2** | **47** | **`99.0` dev-days + 4 `NEEDS INVESTIGATION` (`~31–49d`)** |
