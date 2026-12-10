# 01 — Master Project Audit Report: Zunme AI

**Audit Date:** 2026-12-07  
**Workspace:** `C:\Users\Kiaan technology\Desktop\Zunmi-ai-updated`  
**Audit Type:** Strictly Read-Only Full-Stack Architecture, Database, Security & QA Audit  
**Purpose:** Official project management source of truth for dividing remaining engineering work between two developers.

---

## A. Executive Summary

Zunme AI is a multi-tenant SaaS workspace combining AI chat, content builders, a rich-text Word Processor, flowcharts, brand/design studios, CRM, social scheduling, ad management, e-commerce, and self-hosted GPU video generation.

While the **UI surface area is extensive**, functional, integration, and production readiness lag significantly behind the frontend:

1. **Strongest Foundations:** Authentication/RBAC (`authMiddleware.js`), Saved Library & Word Processor CRUD/Attachments (`libraryController.js`, `attachmentController.js`), Word Processor AI Backend (`wordProcessorAiController.js` / `wordProcessorAiService.js`), EgoLytics BFOV Charts (`chartsAdminController.js`), nErgy CRM core CRUD (`crmController.js` / `crmService.js`), Social Scheduler core (`socialController.js` / `socialSchedulerService.js`), and the Python/Diffusers `ai-video-engine` have real, substantial implementation.
2. **Critical Functional Gaps & Broken Modules:**
   - **Creative Design Studio & Brand Identity (`/user/design/*`)** is **BROKEN**: all `19` frontend endpoints (`/api/designs*`, `/api/brands*`) return Express `404` because no backend routes or controllers exist.
   - **Zunme Ads Platform (`/ads/*`)** is **~15% complete**: only 5 fields of `ad_campaigns` persist to MySQL; creatives, targeting, keyword bidding, billing/wallet, creator payouts, onboarding wizard, and format builders are mock/local-state prototypes.
   - **Admin & Super Admin Governance:** `AdminIntegrationsPage` and `AdminAIToolsPage` (tools catalog) use hardcoded mock arrays; `6 of 7` Super Admin `platform_settings` policies are saved to DB but **never enforced** in the backend.
   - **External Integrations:** Stripe checkout/payouts, real SMTP/IMAP for zBox (`mailController.js` is DB-only), live social publishing & engagement insights, Meta/Google/Amazon Ads, ComfyUI GPU, `ai-video-engine` GPU, and live OpenAI/Grok/Ollama credentials are unconfigured, stubbed, or blocked.
3. **Production Blockers:** Wildcard credentialed CORS (`origin: true, credentials: true` in `app.js:16-39`), unapplied fresh-DB migrations (`pending/010_video_studio_schema.sql`, `notifications` in `setupNotifications.js`), RBAC/IDOR flaws (`warehouseController.js:18`, `visionController.js:22-28`, `adsController.js:11,29`), unauthenticated/unthrottled `POST /api/ai/generate`, and zero frontend test runner.

---

## B. Overall Completion

### Completion Summary
- **Functional Completion (Estimated):** **~48%** (`47.6%` feature-weighted average across `70` unique audited features)
- **Remaining Work:** **~52%** (`47` unique remaining tasks identified)
- **Audited Features:** `70` unique features across 6 dashboards (zero double-counting)

| Status Category | Count (of 70 Features) | Weight Applied |
|---|---:|---:|
| **Complete & Verified** | 1 | 100% |
| **Implemented But Not Verified** | 28 | 75% |
| **Partially Implemented** | 26 | 25%–60% (40% default) |
| **Mock Data / Static / Frontend Only** | 13 | 10%–25% |
| **Broken / Not Implemented** | 2 | 0% |
| **Total Audited Features** | **70** | **47.6% (~48%)** |

- **Actual Runtime/Automated Verification Coverage:** **~12–15%** (Live API + MySQL smoke tests passed on Auth and Word Processor CRUD/Attachments; `16/16` mocked unit tests passed on Word Processor AI Backend; remaining modules are code-audited only).

### Calculation Method
1. Each of the `70` unique user/admin features across the 6 dashboards (with specialist `AppShell` workspaces grouped under Dashboard 3 to prevent double-counting) was scored by functional completeness rather than file count or LOC.
2. `Complete & Verified` (`100%`) requires actual runtime/DB/automated test verification in this environment.
3. `Implemented But Not Verified` (`75%`) applies where real frontend + backend + DB code exists end-to-end but has not been runtime-verified.
4. `Partially Implemented` (`25%`–`60%`) reflects features with real DB CRUD on core parts but missing workflows, mock sub-tabs, or external blockers.
5. `Mock Data / Static / Frontend Only` (`10%`–`25%`) reflects React-only state, hardcoded arrays, or `setTimeout` simulations.
6. `Broken / Not Implemented` (`0%`) reflects `404` endpoints (`Design Studio`) or empty placeholder tabs (`Business Team/Settings`).

---

## C. Six Dashboard Audit

### 1. Super Admin Governance (`/super-admin/*`) — Est. 58%
- **Modules & Pages:** `SuperAdminShell` (`SuperAdminShell.tsx`), Executive Dashboard (`SuperAdminDashboardPage.tsx`), Users (`SuperAdminUsersPage.tsx`), Settings (`SuperAdminSettingsPage.tsx`), Plans (`SuperAdminPlansPage.tsx`), Audit Logs (`SuperAdminAuditLogsPage.tsx`).
- **Backend & DB Connectivity:** Connected to `/api/auth/superadmin-check`, `/api/admin/metrics`, `/api/admin/users`, `/api/admin/settings`, `/api/admin/crm/settings`, `/api/admin/plans`, `/api/admin/audit-logs` (`users`, `platform_settings`, `settings_audit_logs`, `software_integration_audit_logs`, `pricing_plans`, `user_subscriptions`).
- **Mock/Static/Missing:**
  - `SuperAdminUsersPage.tsx:64-75`: `handleRoleChange` is dead code with no UI dropdown; `POST /api/admin/users/:id/assign-plan` has no UI.
  - `SuperAdminSettingsPage.tsx:19-346`: `6 of 7` saved policies (`maintenance_mode`, `default_model`, `strict_citation_grounding`, `chat_hourly_cap`, `search_hourly_cap`, `session_timeout_minutes`) are **never enforced** in backend middleware.
  - `SuperAdminPlansPage.tsx:53,145`: Strips `$` on edit and lacks Create/Delete UI and audit logging (`planController.js:72-97`).
  - `adminController.js:416-425`: Drops `details` JSON, hardcodes `status: 'SUCCESS'`, and guesses `role` from `user_id.includes('superadmin')`.
- **Testing Evidence:** **NOT VERIFIED** at runtime.

### 2. Admin Operations Hub (`/admin/*`) — Est. 52%
- **Modules & Pages:** `AdminShell` (`AdminShell.tsx`), Operations Overview (`AdminDashboardPage.tsx`), User Management (`AdminUserManagementPage.tsx`), AI Tools (`AdminAIToolsPage.tsx`), AI Warehouse Moderation (`AdminAIWarehousePage.tsx`), Creator Management (`AdminCreatorManagementPage.tsx`), SEO & Marketing (`AdminSEOMarketingPage.tsx`), Reports (`AdminReportsPage.tsx`), Support Moderation (`AdminSupportModerationPage.tsx`), Integrations (`AdminIntegrationsPage.tsx`).
- **Backend & DB Connectivity:** Overview, Users, Charts Governance, Warehouse, Creator Submissions, Reports, and Support Tickets connect to real MySQL tables.
- **Mock/Static/Missing:**
  - `AdminAIToolsPage.tsx:38-93`: `DEFAULT_TOOLS` catalog is **100% mock/local state**.
  - `AdminIntegrationsPage.tsx:23-242`: All 5 integration cards (`INITIAL_INTEGRATIONS`), non-CRM "Ping Health" toasts (`L68`), and Connect/Disconnect toggles are **mock/frontend-only** (only CRM nErgy card hits `/api/crm/status` & `/api/admin/crm/stats`).
  - `AdminDashboardPage.tsx:30`: Calls user-scoped `GET /api/library` for "Total Platform Content Assets".
  - `AdminSEOMarketingPage.tsx:77-80`: Calls user-scoped `GET /api/seo/keywords` (`seoController.js:15-21`) and hardcodes KPI `4`.
  - `AdminCreatorManagementPage.tsx`: Lacks creator badge verification (`is_verified`) and payout approval flow.
  - `AdminSupportModerationPage.tsx`: Never fetches `GET /api/support/tickets/:id` reply thread; no filter UI.
  - `warehouseController.js:18`: Public `GET /api/warehouse/templates?includeAll=true` bypasses moderation filter.
- **Testing Evidence:** **NOT VERIFIED** at runtime.

### 3. User AI Workspace & Specialist Studios (`/user/*`, `/warehouse`, `/creator`, `/seo`, `/store`, `/merchant-zone`, `/zbox`) — Est. 54%
- **Core Workspace:** `UserHomePage`, `ChatPage` (SSE), `SearchPage`, `UserContentBuildersPage`, `LibraryPage`, `UserHistoryPage`, `UserUsagePlanPage`, `SettingsPage`, `UserHelpSupportPage`, `DocumentEditorPage` (Word Processor), `DataSpreadsheetsPage`, `CustomAgentsPage`, `CodingDevStudioPage`, `MultiModalStudioPage` (Image/Video/Scripts/Animation), `Charts*` (5 pages), `Design*` & `BrandIdentityPage` (4 pages), `MVPPlatformsWorkspacePage`.
- **Specialist Workspaces:** `AIWarehousePage`, `CreatorStudioPage` + `PublicCreatorProfilePage`, `SEOWorkspacePage`, `ZunmeStorePage`, `MerchantZonePage`, `ZBoxPage`.
- **Verified Complete:** Word Processor CRUD & Attachments (`POST/GET/PATCH/DELETE /api/library`, `POST/GET /api/attachments/*`) verified live against MySQL. Word Processor AI backend (`GET /api/office/ai/status`, `POST /api/office/ai/assist`) verified via `16/16` unit tests + live `401/200/503` checks (live LLM & browser UI apply **NOT VERIFIED**).
- **Broken / Mock / Missing:**
  - `pages/design/*`: **BROKEN** — `19` `/api/designs*` and `/api/brands*` endpoints (`apiClient.ts:2450-2649`) do not exist (`404`).
  - `AnimationCharacterStudio`: **MOCK DATA / FRONTEND ONLY** (`setInterval` emoji scrubber).
  - `PublicCreatorProfilePage.tsx`: **100% MOCK DATA / FRONTEND ONLY**; `CreatorStudioPage.tsx` marketplace & hire arrays are mock.
  - `CustomAgentsPage.tsx:254-259`: Knowledge file upload stores filename string only (no RAG indexing).
  - `CodingDevStudioPage.tsx:50-121`: Tab 1 (`SAMPLE_DIFFS`) is static mock data.
  - `AIWarehousePage.tsx`: Collections, batch mutations, and `1.2 GB` quota are local React state only.
  - `MerchantZonePage.tsx:175-250`: Product CRUD is local state only; CSV feed & Shopify sync are stub toasts.
  - `ZunmeStorePage.tsx` & `UserUsagePlanPage.tsx`: No Stripe Checkout UI (`confirm-payment` never called).
  - `ZBoxPage.tsx` & `mailController.js:96-134`: SMTP never dispatches email (DB-only stub); plan/domain flows are `setTimeout` mocks.
  - `ImageStudio` & `VideoGenerationStudio`: Blocked on ComfyUI GPU, `ai-video-engine` GPU, Redis, and unapplied `pending/010_video_studio_schema.sql`.
- **Testing Evidence:** Word Processor CRUD/Attachments live-verified; Word Processor AI `16/16` unit-tested; Charts & API covered in backend/E2E scripts (not executed in this session). All other modules **NOT VERIFIED**.

### 4. Business & CRM Hub (`/business/*`) — Est. 42%
- **Modules:** `BusinessWorkspacePage.tsx` (9 tabs: Overview, Brand Profile, Projects, Content Calendar, Marketing & Starter Ad Bridge, nErgy CRM Deep Sync, Team & Access, Settings, Help & Support) + `B4BAmericaBookingModal.tsx`.
- **Backend & DB Connectivity:** Brand Profiles (`library_items`), Projects & Tasks (`crm_projects`, `crm_tasks`), Contacts/Deals/Partners/Activities/CSV (`crmController.js`, `crmService.js`, `008_crm_nergy_schema.sql`).
- **Mock/Static/Bugs:**
  - `crmService.js:1477-1478`: `getAdminStats()` queries `stage = 'CLOSED_WON'` instead of ENUM `'WON'` (won deals always `0`).
  - `crmService.js:1704-1760`: `PROSPECT_RESEARCH` fabricates mock `Alex Morgan` contact; `L1613` reads `l.role` instead of `l.jobTitle`; `CrmAgentService`/`CrmRagService` unwired from UI.
  - `BusinessWorkspacePage.tsx:326-354`: Starter Ad Bridge saves AI copy to Library only, yet claims *"Campaign live in Zunme Ads sandbox! Bidding is active."*
  - `B4BAmericaBookingModal.tsx:50-63`, CRM Sync modal (`L3939-3956`), and Help & Support ticket form (`L3773-3808`) are **FRONTEND ONLY**; Team & Access and Settings tabs (`L3610-3638`) are **STATIC DATA**.
- **Testing Evidence:** `crm*.test.js` exists in backend (not run here); frontend CRM UI **NOT VERIFIED**.

### 5. Social & Content Scheduler (`/social/*`) — Est. 56%
- **Modules:** `SocialSchedulerPage.tsx` (8 tabs: Calendar/Queue/Composer, Connected Channels, Campaigns, Approvals & Team, Automation & Reminders, Analytics, Settings, Help & Support).
- **Backend & DB Connectivity:** Full MySQL persistence (`social_posts`, `social_campaigns`, `social_campaign_posts`, `social_team_members`, `social_post_approval_history`, `social_post_comments`, `social_notifications`, `social_reminders`, `social_user_settings`), `socialAiService.js` (rate-limited AI generator), `socialSchedulerService.js` (60s MySQL-leased reminder worker), `socialOAuthService.js` (6-platform OAuth 2.0 + AES-256-GCM).
- **Mock/Static/Missing:**
  - **No live external publishing** (`handlePublishNow` at `L1644-1650` keeps `SCHEDULED`).
  - **No live engagement metrics** (`views`/`likes`/`shares` return `null`, `socialController.js:803-808, 903`).
  - Frontend Connected Channels (`L2764-2923`) never calls `/api/social/oauth/*`; `refreshAccounts` (`L1629-1630`) hardcodes `MANUALLY ADDED`.
  - `L1149, L1161` omit `campaigns`, `approvals`, `automation` from tab sync arrays; Support tab (`L4092-4122`) is static.
- **Testing Evidence:** Zero dedicated Social tests in `zunmi-ai-backend/src/tests/` (**NOT VERIFIED**).

### 6. Zunme Ads Platform (`/ads/*`) — Est. 15%
- **Modules:** `ZunmeAdsPage.tsx` (7 tabs), `AdOnboardingWizard.tsx` (`/ads/onboarding`), `AdFormatBuildersPage.tsx` (`/ads/formats`).
- **Backend & DB Connectivity:** `adsController.js` (118 lines) persists only **5 fields** (`name`, `objective`, `budget_amount`, `budget_type`, `start_date`) to `ad_campaigns`.
- **Mock/Static/Bugs:**
  - All creatives, targeting, keywords, bids, URLs dropped on save; `ad_creatives` has no write API.
  - `006_full_platform_schema.sql:257-259` sets fake non-zero SQL defaults (`48200` impressions, `1840` clicks, `840.50` spend); `ZunmeAdsPage.tsx:584-586` defaults ROAS to `4.2x` & CPA to `$2.14`.
  - `adsController.js:11,29` falls back to `'usr_creator'` if unauthenticated.
  - Keyword Bidding, Ad Placements, Creator Monetization, Billing/Wallet/Invoices (`$680.00`), Settings, Support, Onboarding Wizard (`"Finalize & Launch (Demo)"`), and Format Builders (`"Saved to session (Demo)"`) are **100% mock/static/frontend-only** with zero ad network or Stripe integration.
- **Testing Evidence:** Zero Ads tests (**NOT VERIFIED**).

---

## D. Shared Architecture Audit

| Layer | Current State & Key Findings |
|---|---|
| **Frontend** | React 18 + Vite 5.4 (`zunmi-ai-frontend`). `apiClient.ts` (2,655L) centralizes Bearer JWT calls (`VITE_API_URL \|\| http://localhost:5000/api`), lacks client-side fetch timeouts. Only 1 test file (`wordProcessorAiPhase3.test.mjs`), no Vitest/Jest runner. |
| **Backend** | Express 5.3 ESM (`zunmi-ai-backend`, 34 controllers, `apiRouter.js` 360L). Global `express.json({ limit: '10mb' })`. **Wildcard credentialed CORS (`app.js:16-39`)**, no `helmet`, no global rate limiter. |
| **Database** | MariaDB `10.4.32` (`zunmen-ai-db`), `59` tables across `001`–`017`. `006_full_platform_schema.sql` has `30` tables with **0 FKs**; `user_quotas` is orphaned; `pending/010_video_studio_schema.sql` & `notifications` (`setupNotifications.js`) are **not run by `migrate.js`**. |
| **Auth & RBAC** | JWT + live DB suspension check (`authMiddleware.js:97-129`); fail-closed `JWT_SECRET` check (`src/index.js:10-12`); `ENABLE_DEMO_PERSONA_LOGIN` gated to non-production (`authController.js:109-119`). **Bugs:** `warehouseController.js:18` `?includeAll=true` bypass, `visionController.js:22-28` attachment IDOR, `adsController.js:11,29` `'usr_creator'` fallback, `POST /api/ai/generate` guest-allowed with 10MB limit. |
| **AI Providers** | `AiProviderInterface` + `getAiProvider`/`resolveAiProvider` (`OllamaProvider`, `OpenAiProvider`, `GrokProvider`, `GeminiProvider`, `MockTestProvider`). `WordProcessorAiService` hardened (rate limit, `AbortController`, delimiting, XSS sanitization); `AiGenerateController` lacks rate limit/timeout/output checks and ignores `temperature`/`maxTokens`. |
| **Video & Image** | `ai-video-engine` is real PyTorch/Diffusers (`WanVideoRunner`, `HunyuanVideoRunner`), FFmpeg, and Redis FIFO worker requiring 10–24 GB VRAM GPU. `imageController.js:64-73` calls ComfyUI synchronously (up to 3 min) bypassing BullMQ. |
| **Queues & Storage** | `AI_QUEUE_ENABLED=false` by default; `imageWorker.js:40-46` & `videoExportQueue.js:281-285` fail to subscribe to `redisManager.on('ready')` at boot. Local disk `uploads/` + `.meta.json` sidecars prevent multi-instance scaling. |
| **External Integrations** | OpenAI/Grok/Gemini keys unset; remote Ollama timed out on `/api/health`; Social OAuth 2.0 (6 platforms) backend-built but unwired & lacks app keys/publishing; Stripe, SMTP/IMAP, Shopify, and Ad Networks unimplemented. |

---

## E. Complete Remaining Task Inventory

*All `47` unique remaining tasks (zero duplicates across dashboards). Tasks requiring external/hardware discovery before accurate estimation are marked `NEEDS INVESTIGATION`.*

| Task ID | Dashboard / Module | Task Description | Priority | Complexity | Est. Dev-Days | Dependencies | Blockers | Current Status | Acceptance Criteria | Evidence / File Refs |
|---|---|---|---|---|---:|---|---|---|---|---|
| **TASK-001** | Shared / Security | Restrict CORS `origin` to `config.frontendUrl` / explicit allowlist instead of `origin: true` | **P0** | **EASY** | 0.5 | None | None | BROKEN (Security) | Cross-origin requests from unlisted origins rejected; allowed frontend + integration origins work with credentials | `zunmi-ai-backend/src/app.js:15-41` |
| **TASK-002** | Shared / Warehouse | Fix `listTemplates` RBAC bypass (`?includeAll=true` on public route) | **P0** | **EASY** | 0.5 | None | None | BROKEN (RBAC) | Non-ADMIN/non-SUPER_ADMIN callers only receive `moderation_status = 'APPROVED'` regardless of query params | `warehouseController.js:12-20` |
| **TASK-003** | Shared / Vision | Fix attachment IDOR in `VisionController.analyzeImage` by enforcing `user_id` ownership | **P0** | **EASY** | 0.5 | None | None | BROKEN (IDOR) | Querying `attachmentId` owned by another user returns `403`/`404` | `visionController.js:22-28` |
| **TASK-004** | Ads / Security | Remove `'usr_creator'` fallback in `AdsController.listCampaigns` & `createCampaign`; enforce `requireAuth` | **P0** | **EASY** | 0.5 | None | None | BROKEN (Auth) | Unauthenticated/guest requests to `/api/ads/*` return `401` | `adsController.js:11,29`; `apiRouter.js:257-261` |
| **TASK-005** | Shared / AI Gateway | Protect `POST /api/ai/generate` & `POST /api/conversations/:id/messages` with rate limits, prompt size caps, timeouts, and auth/guest quota policy | **P0** | **MEDIUM** | 1.5 | None | None | PARTIALLY IMPLEMENTED | Requests exceeding rate/size limits return `429`/`413`; `temperature`/`maxTokens` forwarded cleanly | `apiRouter.js:109,143`; `aiGenerateController.js:10-103` |
| **TASK-006** | Shared / Database | Promote `pending/010_video_studio_schema.sql` (as `018`) and `setupNotifications.js` (as `019`) into `src/db/migrations/` | **P0** | **MEDIUM** | 1.5 | None | None | NOT IMPLEMENTED | Fresh DB boot via `npm run migrate` creates `notifications`, `video_projects`, `video_assets`, `video_jobs`, `video_exports` cleanly | `migrate.js:44-46`; `setupNotifications.js:14`; `pending/010_video_studio_schema.sql` |
| **TASK-007** | Shared / Security | Add `helmet`, global Express rate limiter, and sanitize `errorHandler.js` / provider error messages (no internal URLs/stack leaks) | **P0** | **MEDIUM** | 1.5 | None | None | NOT IMPLEMENTED | Security headers present; upstream provider errors never leak internal URLs/secrets in production | `app.js:43-65`; `errorHandler.js:23-28`; `ollamaProvider.js:418` |
| **TASK-025** | User / Design & Brand | Build complete Creative Design Studio & Brand Identity backend (`brands`, `brand_assets`, `designs`, `design_assets` tables, controllers, routes, upload & AI endpoints) | **P0** | **HARD** | 6.0 | TASK-006 | LLM key for AI copy/suggestions | **BROKEN** (19x 404) | All 19 `apiClient.ts` `/brands*` & `/designs*` endpoints persist to MySQL with ownership checks & pass tests | `apiClient.ts:2450-2649`; `apiRouter.js:1-360` |
| **TASK-026** | User / Word Processor AI | Configure live LLM key, verify all 14 Word Processor AI actions in Chrome, fix `documentConverter.ts` HTML regex & `Accept` UX, add `apiClient.ts` fetch timeout | **P0** | **EASY** | 1.5 | None | Live OpenAI key or reachable Ollama + Chrome DevTools | IMPLEMENTED NOT VERIFIED | All 14 actions succeed live in browser UI, apply cleanly, and undo with `Ctrl+Z` | `WordProcessorAiPanel.tsx`; `documentConverter.ts:84`; `apiClient.ts:336-356` |
| **TASK-008** | Shared / DevOps | Create `Dockerfile`s for backend & frontend, root `docker-compose.yml`, and complete `.env.example` (Redis, Video, ComfyUI, Qdrant, WP_AI) | **P1** | **HARD** | 3.0 | TASK-006 | None | NOT IMPLEMENTED | Full stack builds and boots in containers with documented env vars | `zunmi-ai-backend/.env.example`; `ai-video-engine/Dockerfile` |
| **TASK-009** | Shared / Database | Add FK constraints & cleanup migration for `006_full_platform_schema.sql` (30 tables), `003`, `004`, and fix `007_seed_platform_data.sql` dangling `user_id`s | **P1** | **HARD** | 4.0 | TASK-006 | None | PARTIALLY IMPLEMENTED | Relational integrity enforced via FKs without breaking existing seed/app queries | `006_full_platform_schema.sql`; `007_seed_platform_data.sql` |
| **TASK-010** | Shared / Quotas | Wire `user_quotas` & `usage_records` enforcement across AI, search, image, and storage endpoints | **P1** | **HARD** | 3.0 | TASK-009 | None | BACKEND ONLY (Orphan `user_quotas`) | Plan limits enforced consistently; `usage_records` populated on every metered action | `006_full_platform_schema.sql:82-106`; `usageController.js` |
| **TASK-011** | Shared / Storage | Migrate local `.meta.json` video/image job sidecars & `uploads/` to MySQL + S3/MinIO shared storage adapter | **P1** | **HARD** | 4.0 | TASK-006 | MinIO/S3 bucket for multi-node | PARTIALLY IMPLEMENTED | Multi-instance backend serves uploads/jobs without local disk affinity | `videoService.js:452-490`; `imageController.js:77-83` |
| **TASK-012** | Shared / Frontend QA | Set up Vitest + React Testing Library in `zunmi-ai-frontend` and add core component/hook/service tests | **P1** | **HARD** | 4.0 | None | None | NOT IMPLEMENTED | `npm test` runs in `zunmi-ai-frontend` covering Auth, Library, WordProcessor, CRM, Social, Ads | `zunmi-ai-frontend/package.json:6-10` |
| **TASK-013** | Shared / Backend QA | Add automated tests for untested backend domains (Social, Ads, Store, Mail, Support, Notifications, Admin, Image, SEO, Vision) + CI E2E | **P1** | **HARD** | 5.0 | TASK-001..007 | None | PARTIALLY IMPLEMENTED | All major controllers covered by `node --test` and E2E specs | `zunmi-ai-backend/src/tests/` |
| **TASK-014** | Super Admin / Users | Wire `handleRoleChange` dropdown in `SuperAdminUsersPage.tsx` and add `assign-plan` UI | **P1** | **EASY** | 0.5 | None | None | PARTIALLY IMPLEMENTED | Super Admin can change user roles & assign plans from UI | `SuperAdminUsersPage.tsx:64-75`; `planController.js:157-207` |
| **TASK-015** | Super Admin / Plans | Fix `SuperAdminPlansPage.tsx` `$` currency stripping bug, add Create/Delete plan UI, and log plan changes to audit table | **P1** | **EASY** | 0.5 | None | None | PARTIALLY IMPLEMENTED | Plan CRUD works end-to-end with clean currency formatting and audit trail | `SuperAdminPlansPage.tsx:53,145`; `planController.js:50-111` |
| **TASK-016** | Super Admin / Audit | Fix `adminController.js:416-425` audit log `details`, `role`, `status` mapping + add pagination | **P1** | **EASY** | 0.5 | None | None | PARTIALLY IMPLEMENTED | Audit inspect modal displays real `details` JSON, DB role, and paginated history | `adminController.js:394-447`; `SuperAdminAuditLogsPage.tsx` |
| **TASK-017** | Super Admin / Settings | Enforce persisted `platform_settings` (`maintenance_mode`, `default_model`, `strict_citation_grounding`, `chat_hourly_cap`, `search_hourly_cap`, `session_timeout_minutes`) in backend | **P1** | **MEDIUM** | 3.0 | TASK-005 | Redis recommended for distributed caps | PARTIALLY IMPLEMENTED | Toggling any Super Admin policy changes actual backend runtime behavior | `SuperAdminSettingsPage.tsx:19-346`; `settingsController.js` |
| **TASK-018** | Admin / Overview | Fix `AdminDashboardPage.tsx:30` to use platform-wide asset count instead of user-scoped `GET /api/library` | **P1** | **EASY** | 0.5 | None | None | PARTIALLY IMPLEMENTED | Overview displays true platform-wide asset count matching DB | `AdminDashboardPage.tsx:30,131-135` |
| **TASK-019** | Admin / AI Tools | Replace mock `DEFAULT_TOOLS` in `AdminAIToolsPage.tsx` with DB-backed tool governance & real usage counts | **P1** | **MEDIUM** | 1.5 | TASK-010 | None | MOCK DATA / FRONTEND ONLY | Tools catalog & toggles persist in MySQL and reflect real invocation counts | `AdminAIToolsPage.tsx:38-93,171-182` |
| **TASK-020** | Admin / Integrations | Replace mock `INITIAL_INTEGRATIONS`, fake pings & local toggles in `AdminIntegrationsPage.tsx` with real `software_integrations` & live health checks | **P1** | **MEDIUM** | 2.0 | None | None | MOCK DATA / PARTIALLY IMPLEMENTED | All integration cards reflect live backend config/health and persist state | `AdminIntegrationsPage.tsx:23-242`; `AppContext.tsx:643-689` |
| **TASK-021** | Admin / SEO | Add platform-wide admin SEO endpoint & remove hardcoded `4` KPI in `AdminSEOMarketingPage.tsx` | **P1** | **MEDIUM** | 2.0 | None | None | PARTIALLY IMPLEMENTED | Admin sees all users' SEO projects/keywords & real DB metrics | `AdminSEOMarketingPage.tsx:77-80`; `seoController.js:15-21` |
| **TASK-027** | User / Payments | Integrate Stripe Checkout + webhooks for Plans (`UserUsagePlanPage`), Store (`ZunmeStorePage`), and Creator Payouts (`CreatorStudioPage`) | **P1** | **HARD** | 6.0 | TASK-009 | Stripe account & `STRIPE_SECRET_KEY` | PARTIALLY IMPLEMENTED / BLOCKED | Real checkout, webhook order/subscription activation, and creator payout disbursement | `UserUsagePlanPage.tsx:92-97`; `storeController.js:115-137`; `creatorController.js` |
| **TASK-028** | User / Image Queue | Wire `imageController.js:64-73` to BullMQ `imageWorker` (async job + status polling) and fix `redisManager.on('ready')` in `imageWorker.js` & `videoExportQueue.js` | **P1** | **MEDIUM** | 2.0 | None | Redis | PARTIALLY IMPLEMENTED | Image generation returns job ID immediately without blocking HTTP for 3 min | `imageController.js:64-73`; `queue/index.js:21-34` |
| **TASK-029** | User / Video & Image GPU | Provision NVIDIA GPU (10–24 GB VRAM), ComfyUI, Redis & `ai-video-engine`; run live E2E Image & Video generation | **P1** | **VERY HARD** | **NEEDS INVESTIGATION** (~5–8d) | TASK-006, TASK-011, TASK-028 | GPU hardware + model weights | BLOCKED BY EXTERNAL DEPENDENCY | Real SD1.5 image & Wan2.1/Hunyuan video generation + FFmpeg export verified live | `ai-video-engine/app/runners/wan_runner.py`; `comfyUIService.js` |
| **TASK-038** | Business / CRM Fixes | Fix `crmService.js:1477-1478` (`'CLOSED_WON'` → `'WON'`), `L1613` (`l.role` → `l.jobTitle`), and N+1 `getCrmProjectById` in `BusinessWorkspacePage.tsx:456-466` | **P1** | **EASY** | 1.0 | None | None | BROKEN (Logic Bug) | Admin CRM stats show accurate won deals; BANT authority & projects load cleanly | `crmService.js:1477-1478,1613`; `BusinessWorkspacePage.tsx:456-466` |
| **TASK-039** | Business / CRM AI | Replace mock `PROSPECT_RESEARCH` (`Alex Morgan`) in `crmService.js:1704-1760` with real LLM/RAG (`CrmAgentService`/`CrmRagService`) | **P1** | **HARD** | 4.0 | TASK-038 | LLM provider + optional Qdrant | MOCK DATA | Copilot uses real CRM data + LLM/RAG with zero fabricated contacts | `crmService.js:1704-1760`; `crmController.js:797-818` |
| **TASK-043** | Social / OAuth UI | Wire `SocialSchedulerPage.tsx` Connected Channels UI to `/api/social/oauth/*`, fix `refreshAccounts` hardcoded `MANUALLY ADDED`, and fix tab sync whitelists (`L1149,L1161`) | **P1** | **MEDIUM** | 2.0 | None | Platform OAuth keys for live test | PARTIALLY IMPLEMENTED | OAuth connect/refresh/disconnect flows work from UI when keys configured | `SocialSchedulerPage.tsx:1149-1161,1629-1630,2764-2923` |
| **TASK-044** | Social / Live Publishing | Implement live external publishing clients & engagement insights sync for Meta (IG/FB), X/Twitter, LinkedIn, YouTube, TikTok | **P1** | **VERY HARD** | **NEEDS INVESTIGATION** (~12–18d) | TASK-043 | Approved OAuth apps & API tiers (2–6 wks) | NOT IMPLEMENTED / BLOCKED | Scheduled/Publish-Now posts publish externally and sync real views/likes/shares | `SocialSchedulerPage.tsx:1644-1650`; `socialController.js:803-903` |
| **TASK-045** | Ads / Integrity Fixes | Remove fake SQL defaults (`48200`/`1840`/`840.50`) in `ad_campaigns` (`006_full_platform_schema.sql:257-259`) and hardcoded `4.2x` ROAS / `$2.14` CPA fallbacks | **P1** | **EASY** | 1.0 | TASK-004 | None | MOCK DATA (Fake Defaults) | New campaigns start at `0` impressions/clicks/spend and `0` ROAS/CPA until real data | `006_full_platform_schema.sql:257-259`; `ZunmeAdsPage.tsx:584-586` |
| **TASK-022** | Admin / Creators | Implement creator badge verification (`creator_profiles.is_verified`) and admin payout approval workflow | **P2** | **MEDIUM** | 2.0 | TASK-027 | Stripe Connect for real payouts | PARTIALLY IMPLEMENTED | Admins can verify/unverify creators and approve/reject payout requests | `AdminCreatorManagementPage.tsx:117`; `creatorController.js` |
| **TASK-023** | Admin / Support | Wire `GET /api/support/tickets/:id` reply thread, search/status/category filters, and ticket update validation/audit | **P2** | **MEDIUM** | 1.5 | None | None | PARTIALLY IMPLEMENTED | Admins view full ticket threads, filter tickets, and updates are validated & audited | `AdminSupportModerationPage.tsx:228-276`; `supportController.js:134-185` |
| **TASK-024** | Admin / Reports | Wire `GET /api/admin/reports/export` in UI and replace hardcoded `180ms` / `activeClusters: 4` in `usageController.js:102-103` | **P2** | **EASY** | 1.0 | None | None | BACKEND ONLY / MOCK | Export uses real server CSV; admin usage reports real measured metrics | `AdminReportsPage.tsx:59-71`; `usageController.js:102-103` |
| **TASK-030** | User / zBox Mail | Implement real SMTP (`nodemailer`), IMAP/webhook inbound sync, and DNS TXT verification; remove `setTimeout` mock flows in `ZBoxPage.tsx` | **P2** | **HARD** | 6.0 | TASK-008 | SMTP/IMAP relay & domain DNS | PARTIALLY IMPLEMENTED / BLOCKED | Outbound emails genuinely deliver via SMTP; inbound mail & DNS verification work | `mailController.js:96-134`; `ZBoxPage.tsx:213-476` |
| **TASK-031** | User / Merchant Zone | Build `/api/merchant/products` CRUD, wire `PATCH /api/merchant/profile`, and evaluate/implement Shopify sync | **P2** | **MEDIUM** | 3.0 | TASK-027 | Shopify OAuth/API if enabled | PARTIALLY IMPLEMENTED | Merchant products & profile persist in MySQL; stub toasts removed or implemented | `MerchantZonePage.tsx:175-250`; `merchantController.js` |
| **TASK-032** | User / Custom Agents | Wire `CustomAgentsPage.tsx` knowledge file uploads to `KnowledgeController`/Qdrant RAG and real tool capabilities | **P2** | **MEDIUM** | 2.5 | None | Qdrant + Ollama embeddings | PARTIALLY IMPLEMENTED | Uploaded knowledge docs are indexed and retrieved in agent responses | `CustomAgentsPage.tsx:254-259`; `knowledgeController.js` |
| **TASK-033** | User / AI Warehouse | Wire `AIWarehousePage.tsx` collections, batch mutations, and real storage quota to `/api/warehouse/*` | **P2** | **MEDIUM** | 2.0 | TASK-002 | None | PARTIALLY IMPLEMENTED | Warehouse collections/edits persist in MySQL; quota reflects real user usage | `AIWarehousePage.tsx:265-272,344-349`; `apiRouter.js:219-223` |
| **TASK-034** | User / Creator Public | Replace mock `PublicCreatorProfilePage.tsx` & `CreatorStudioPage.tsx` marketplace/hire arrays with real DB endpoints | **P2** | **EASY** | 1.5 | None | None | MOCK DATA / FRONTEND ONLY | Public creator profiles and marketplace directory load real approved DB records | `PublicCreatorProfilePage.tsx:39-132`; `CreatorStudioPage.tsx:92-412` |
| **TASK-035** | User / Coding & SEO | Replace static `SAMPLE_DIFFS` in `CodingDevStudioPage.tsx` with user diff/Git input; wire `/api/seo/projects` & secondary tabs in `SEOWorkspacePage.tsx` | **P2** | **EASY** | 1.5 | None | None | PARTIALLY IMPLEMENTED | Users can paste/upload real diffs for review; SEO projects persist in MySQL | `CodingDevStudioPage.tsx:50-121`; `SEOWorkspacePage.tsx:172-226` |
| **TASK-040** | Business / Bridge & Cal | Replace misleading Starter Ad Bridge "live campaign" claim with real `ad_campaigns` bridge or honest draft flow; link Content Calendar to `social_posts` | **P2** | **MEDIUM** | 2.0 | TASK-046 | None | MOCK DATA / PARTIALLY IMPLEMENTED | Starter Ad Bridge creates real campaign drafts; calendar events sync cleanly | `BusinessWorkspacePage.tsx:326-354,1010-1037` |
| **TASK-041** | Business / Forms & Sync | Persist `B4BAmericaBookingModal.tsx`, Help & Support ticket form, and CRM Sync Settings modal to backend/MySQL | **P2** | **MEDIUM** | 2.5 | None | None | FRONTEND ONLY | Booking requests, support tickets, and sync settings save in MySQL | `B4BAmericaBookingModal.tsx:50-63`; `BusinessWorkspacePage.tsx:3773-3808,3939-3956` |
| **TASK-042** | Business / Team & Settings | Implement Team & Access RBAC and Organization Settings tabs in `BusinessWorkspacePage.tsx` | **P2** | **HARD** | 3.0 | TASK-009 | None | NOT IMPLEMENTED / STATIC | Workspace owners can invite team members with roles and save org defaults in MySQL | `BusinessWorkspacePage.tsx:3610-3638` |
| **TASK-046** | Ads / Campaign & Creative | Expand `ad_campaigns` + `ad_creatives` APIs to persist all campaign fields (creatives, targeting, keywords, URLs) and wire `AdOnboardingWizard` & `AdFormatBuilders` | **P2** | **HARD** | 5.0 | TASK-045 | None | PARTIALLY IMPLEMENTED | All campaign & creative fields persist across reload; onboarding & format builders save to DB | `adsController.js:30-41`; `ZunmeAdsPage.tsx`; `AdOnboardingWizard.tsx` |
| **TASK-047** | Ads / Billing & Delivery | Implement Ads Billing/Wallet/Invoicing (Stripe), Keyword Bidding persistence, Creator Monetization payouts, and Ad Delivery / External Ad APIs | **P2** | **VERY HARD** | **NEEDS INVESTIGATION** (~10–15d) | TASK-027, TASK-046 | Stripe + Meta/Google/Amazon Ads APIs | MOCK DATA / FRONTEND ONLY | Real wallet top-ups, invoices, bidding persistence, and live/external ad delivery | `ZunmeAdsPage.tsx:219-413,2483-3005` |
| **TASK-036** | User / Secondary Polish | Wire `SearchPage.tsx` sponsored ads to `ad_campaigns`, add server-side JWT revocation for "Sign Out Everywhere", pass content in "Send to zBox" | **P3** | **MEDIUM** | 2.0 | TASK-030, TASK-046 | None | PARTIALLY IMPLEMENTED | No static ad mocks in Search; global sign-out invalidates JWTs; zBox pre-fills brief | `SearchPage.tsx:214-250`; `SettingsPage.tsx:215-223`; `MVPPlatformsWorkspacePage.tsx:912-915` |
| **TASK-037** | User / Animation Studio | Scope `AnimationCharacterStudio`: integrate real 2D/3D/video animation pipeline OR remove fake scrubber & mark experimental | **P3** | **VERY HARD** | **NEEDS INVESTIGATION** | TASK-029 | External 3D/animation model or product decision | MOCK DATA / FRONTEND ONLY | Either real server-rendered animation output or honest non-mocked UX | `AnimationCharacterStudio.tsx:36-154` |

---

## F. Easy and Medium Task List (Early Parallelizable Wins)

All **31** `EASY` (`14`) and `MEDIUM` (`17`) tasks — most can be started immediately in parallel without waiting for external APIs or GPUs (respecting P0 security/DB fixes first):

### EASY Tasks (`14` tasks — `11.5` dev-days total)
1. **TASK-001** (P0, 0.5d): Lock CORS allowlist in `app.js`
2. **TASK-002** (P0, 0.5d): Fix `warehouseController.js:18` `?includeAll=true` RBAC bypass
3. **TASK-003** (P0, 0.5d): Fix `visionController.js:22-28` attachment IDOR
4. **TASK-004** (P0, 0.5d): Remove `adsController.js:11,29` `'usr_creator'` fallback
5. **TASK-026** (P0, 1.5d): Word Processor AI live LLM verification & UI/timeout polish
6. **TASK-014** (P1, 0.5d): Wire `SuperAdminUsersPage` role-change dropdown + `assign-plan` UI
7. **TASK-015** (P1, 0.5d): Fix `SuperAdminPlansPage` `$` bug + Create/Delete UI + audit log
8. **TASK-016** (P1, 0.5d): Fix `adminController.js:416-425` audit log `details`/`role`/`status`
9. **TASK-018** (P1, 0.5d): Fix `AdminDashboardPage` platform library asset count
10. **TASK-038** (P1, 1.0d): Fix `crmService.js` `'CLOSED_WON'` → `'WON'`, `jobTitle`, & N+1 projects
11. **TASK-045** (P1, 1.0d): Remove fake `ad_campaigns` SQL defaults & `4.2x` ROAS / `$2.14` CPA fallbacks
12. **TASK-024** (P2, 1.0d): Wire `/api/admin/reports/export` & fix `usageController.js` mock metrics
13. **TASK-034** (P2, 1.5d): Replace mock `PublicCreatorProfilePage` & Creator Marketplace arrays
14. **TASK-035** (P2, 1.5d): Replace static `SAMPLE_DIFFS` in Coding Studio & wire `/api/seo/projects`

### MEDIUM Tasks (`17` tasks — `34.0` dev-days total)
1. **TASK-005** (P0, 1.5d): Secure `POST /api/ai/generate` & `/messages` (rate limits, size caps, timeouts)
2. **TASK-006** (P0, 1.5d): Promote `pending/010_video_studio_schema.sql` & `notifications` migrations
3. **TASK-007** (P0, 1.5d): Add `helmet`, global rate limiter, sanitized `errorHandler.js`
4. **TASK-017** (P1, 3.0d): Enforce 6 `platform_settings` governance policies in backend
5. **TASK-019** (P1, 1.5d): Replace mock `DEFAULT_TOOLS` in `AdminAIToolsPage` with DB records
6. **TASK-020** (P1, 2.0d): Replace mock `INITIAL_INTEGRATIONS` & fake pings in `AdminIntegrationsPage`
7. **TASK-021** (P1, 2.0d): Add admin-wide SEO endpoint & remove hardcoded `4` KPI
8. **TASK-028** (P1, 2.0d): Wire `imageController.js` to BullMQ & fix `redisManager.on('ready')`
9. **TASK-043** (P1, 2.0d): Wire Social OAuth UI & fix `refreshAccounts` + tab sync whitelists
10. **TASK-022** (P2, 2.0d): Creator badge verification & payout approval in Admin
11. **TASK-023** (P2, 1.5d): Support ticket thread history, filter UI, & audit in Admin
12. **TASK-031** (P2, 3.0d): Merchant Zone `/api/merchant/products` CRUD & profile persistence
13. **TASK-032** (P2, 2.5d): Wire Custom Agents knowledge file uploads to Qdrant RAG
14. **TASK-033** (P2, 2.0d): Wire AI Warehouse collections, mutations, and real storage quota
15. **TASK-040** (P2, 2.0d): Fix Business Starter Ad Bridge & link Content Calendar to Social
16. **TASK-041** (P2, 2.5d): Persist B4B Booking Modal, Business Support Form, & CRM Sync Modal
17. **TASK-036** (P3, 2.0d): Search ads wiring, server-side JWT revocation, MVP→zBox handoff

---

## G. Hard and Very Hard Task List

### HARD Tasks (`12` tasks — `53.0` dev-days total)
- **TASK-025** (P0, 6.0d): Complete Creative Design Studio & Brand Identity backend (19 endpoints + 4 tables)
- **TASK-008** (P1, 3.0d): Backend/Frontend Dockerfiles, root Compose, complete `.env.example`
- **TASK-009** (P1, 4.0d): FK constraints & cleanup migration across `006`, `003`, `004`, `007`
- **TASK-010** (P1, 3.0d): `user_quotas` & `usage_records` enforcement across all AI/media endpoints
- **TASK-011** (P1, 4.0d): Shared S3/MinIO + DB job-state refactor (replace local `.meta.json` sidecars)
- **TASK-012** (P1, 4.0d): Frontend Vitest + React Testing Library setup & component tests
- **TASK-013** (P1, 5.0d): Backend integration tests for untested domains + CI E2E
- **TASK-027** (P1, 6.0d): Stripe Checkout + webhooks (Plans, Store, Creator Payouts)
- **TASK-039** (P1, 4.0d): CRM Copilot real LLM/RAG (`CrmAgentService`/`CrmRagService`), replacing mock `Alex Morgan`
- **TASK-030** (P2, 6.0d): zBox real SMTP (`nodemailer`), IMAP/webhook inbound sync, DNS verification
- **TASK-042** (P2, 3.0d): Business Team & Access RBAC + Organization Settings
- **TASK-046** (P2, 5.0d): Ads Campaign & Creative full DB persistence + Onboarding/Format Builders wiring

### VERY HARD Tasks (`4` tasks — all `NEEDS INVESTIGATION`)
- **TASK-029** (P1, `NEEDS INVESTIGATION` ~5–8d): NVIDIA GPU (10–24 GB VRAM) + ComfyUI + `ai-video-engine` production deployment & live E2E
- **TASK-044** (P1, `NEEDS INVESTIGATION` ~12–18d): Live external Social Publishing & Insights across 6 platforms (Meta, X, LinkedIn, YouTube, TikTok)
- **TASK-047** (P2, `NEEDS INVESTIGATION` ~10–15d): Zunme Ads Billing/Wallet, Keyword Bidding, Creator Monetization, & Ad Delivery / External Ad Networks
- **TASK-037** (P3, `NEEDS INVESTIGATION`): Animation Studio real 2D/3D/video pipeline vs. product descope

---

## H. Dependency Map

```
[TASK-001..004, TASK-007] (P0 Security/RBAC/CORS) ──▶ Safe Production Exposure
[TASK-005] (AI Gateway Rate/Size/Timeout) ─────────▶ [TASK-017] (Super Admin Caps Enforcement)
[TASK-006] (Migrations 018 & 019) ─────────────────┬─▶ [TASK-008] (Docker/Fresh Deploy)
                                                   ├─▶ [TASK-009] (FK Integrity) ──▶ [TASK-010] (Quotas) & [TASK-042] (Team RBAC)
                                                   ├─▶ [TASK-011] (Shared Storage) ─▶ [TASK-029] (GPU Video/Image)
                                                   └─▶ [TASK-025] (Design/Brand Backend)
[TASK-028] (BullMQ Image/Export Fix) ──────────────▶ [TASK-029] (GPU Video/Image)
[TASK-009] (FK Integrity) ─────────────────────────▶ [TASK-027] (Stripe) ─┬─▶ [TASK-022] (Admin Payout Approval)
                                                                          ├─▶ [TASK-031] (Merchant Products)
                                                                          └─▶ [TASK-047] (Ads Billing/Payouts)
[TASK-038] (CRM WON/jobTitle Fixes) ───────────────▶ [TASK-039] (CRM Copilot LLM/RAG)
[TASK-043] (Social OAuth UI) ──────────────────────▶ [TASK-044] (Social Live Publishing & Insights)
[TASK-004] + [TASK-045] (Ads Auth/Defaults) ───────▶ [TASK-046] (Ads Persistence) ─┬─▶ [TASK-040] (Starter Ad Bridge)
                                                                                   └─▶ [TASK-047] (Ads Delivery/Billing)
[TASK-030] (zBox SMTP) + [TASK-046] (Ads) ─────────▶ [TASK-036] (Search Ads / zBox Handoff)
[TASK-001..007] ───────────────────────────────────▶ [TASK-012] & [TASK-013] (Full QA & E2E)
```

---

## I. Risk and Blocker Register

| Risk / Blocker | Severity | Affected Modules | Impact & Mitigation |
|---|---|---|---|
| **Wildcard Credentialed CORS & RBAC/IDOR Bugs** | **CRITICAL (P0)** | Backend-wide, Warehouse, Vision, Ads, `/ai/generate` | Arbitrary cross-origin credentialed calls, private attachment leakage, moderation bypass. Fix in Week 1 (`TASK-001`–`005`). |
| **Unapplied Fresh-DB Migrations & Missing FKs** | **CRITICAL (P0)** | Video Studio, Notifications, 30 tables in `006` | Fresh DB deploys fail on `/notifications` & `/videos/projects*`. Fix via `TASK-006` & `TASK-009`. |
| **19 Missing Design/Brand Endpoints (404)** | **HIGH (P0)** | Creative Design Studio, Brand Identity | Entire `/user/design/*` suite fails on save/load/AI. Implement `TASK-025`. |
| **External LLM Keys & Remote Ollama Timeout** | **HIGH (P0/P1)** | Word Processor AI, Chat, Builders, CRM, Social AI, Charts AI | `/api/health` showed remote Ollama timed out; `OPENAI_API_KEY` unset. Provision valid provider keys (`TASK-026`). |
| **Social Platform OAuth App Reviews & API Tiers** | **HIGH (P1)** | Social Scheduler (Dashboard 5) | Meta, X, LinkedIn, TikTok, YouTube require app verification (2–6 weeks lead time) & paid API tiers (e.g., X). |
| **Stripe / Stripe Connect Onboarding** | **HIGH (P1)** | Plans, Store, Creator Payouts, Merchant, Ads Billing | Self-serve checkout & creator payouts blocked until Stripe keys + webhooks configured (`TASK-027`). |
| **NVIDIA GPU (10–24 GB VRAM) & Shared S3/MinIO** | **HIGH (P1/P2)** | `ai-video-engine`, ComfyUI Image Studio | No local GPU/ComfyUI/Redis active; local `.meta.json` blocks multi-instance deploy (`TASK-011`, `029`). |
| **SMTP Relay, Inbound IMAP & DNS Setup** | **MEDIUM (P2)** | zBox Webmail | `mailController.js` cannot send real emails without `nodemailer` + SES/Postmark + DNS (`TASK-030`). |
| **Misleading Mock/Demo UI Copy** | **MEDIUM (P1/P2)** | Business Starter Ad Bridge, Ads Billing/Wizard, CRM `Alex Morgan` | Users/testers see fake "live campaign" or fabricated prospect data; must fix or clearly label (`TASK-039`, `040`, `045`). |

---

## J. Estimated Remaining Effort

*Distinguishing total **developer-days** (effort) from **calendar-days** (elapsed time with 2 developers, accounting for sequential dependencies, code reviews, integration debugging, and QA — never naively dividing effort by 2).*

### 1. Effort Breakdown (`47` Tasks)
- **EASY (`14` tasks):** `11.5` developer-days
- **MEDIUM (`17` tasks):** `34.0` developer-days
- **HARD (`12` tasks):** `53.0` developer-days
- **Estimated Subtotal (`43` tasks):** **`98.5` developer-days**
- **VERY HARD / `NEEDS INVESTIGATION` (`4` tasks):** **`~31–49` developer-days** (`TASK-029` ~5–8d, `TASK-044` ~12–18d, `TASK-047` ~10–15d, `TASK-037` ~4–8d or descope)
- **Grand Total (Full Enterprise Scope, all `47` tasks):** **`~129.5 – 147.5` developer-days**

### 2. Calendar Timeline with 2 Developers (1 Senior Full-Stack/Backend + 1 Mid/Senior Full-Stack)
- **MVP Production Launch (P0 + core P1, ~45–52 dev-days):**
  - *Includes:* `TASK-001`–`007`, `025`, `026`, `008`–`010`, `014`–`021`, `038`, `039`, `043`, `045`, `027`, core `012`/`013`. *(Defers live Social publishing, full Ads network/delivery, zBox IMAP, GPU Video/Animation.)*
  - *Calendar Time (2 Devs):* **~32–40 calendar working days (~6.5–8 weeks)** including sequential DB/security gates and integration QA.
- **Full SaaS Platform (Estimated `43` tasks + GPU/Social investigation, ~98.5–125 dev-days):**
  - *Calendar Time (2 Devs):* **~65–85 calendar working days (~13–17 weeks)** (excluding external 2–6 week Meta/TikTok/X app review wait times).
- **Complete Enterprise Suite (All `47` tasks, ~130–148 dev-days):**
  - *Calendar Time (2 Devs):* **~85–105 calendar working days (~17–21 weeks)**, gated by GPU provisioning and third-party ad/social approvals.

---

## K. Testing and Production Readiness

### What Has Actually Been Tested
1. **Live API + MySQL Smoke Test (Passed):** Auth (`POST /api/auth/persona-login`, `GET /api/auth/me`), Word Processor Document CRUD (`POST/GET/PATCH/DELETE /api/library`), PNG Attachment Upload/Download & Cascade Cleanup (`POST/GET /api/attachments/*`).
2. **Word Processor AI Backend (`wordProcessorAi.test.js`):** **`16/16` tests passing** against mocked OpenAI/Ollama servers + live `401`/`200`/`503` checks on `http://localhost:5000`.

### What Remains Unverified
- **Browser UI E2E:** Blocked in this environment due to unavailable Chrome `DevToolsActivePort` (no interactive browser clicks verified for any of the 6 dashboards or Word Processor refresh/AI apply).
- **Existing Test Suites (Not Executed Here):** `16` other backend `*.test.js` files, `5` `*.mjs` integration scripts, `1` frontend `wordProcessorAiPhase3.test.mjs`, `6` `e2e/*.spec.mjs` specs, and `ai-video-engine/tests/test_video_engine.py`.
- **Completely Untested Backend Domains (Zero Dedicated Tests):** Social Scheduler & OAuth, Ads Manager, Store & Checkout, zBox Mail, Support Tickets, Notifications, Admin Reports/Settings/Plans/Usage/Warehouse, Image Generation (ComfyUI), SEO & Crawler, and Vision.
- **Frontend Component/Hook Testing:** **0% automated runner coverage** (no Vitest/Jest in `zunmi-ai-frontend/package.json`).
- **Production Readiness Verdict:** **NOT PRODUCTION READY** until `TASK-001` through `TASK-013`, `TASK-025`, and `TASK-026` are completed and regression-tested.

---

## L. Previous Audit Comparison

Compared against the earlier Phase 1 audit (`phase1_zunme_ai_complete_audit.md` in conversation artifacts):

1. **Overall Completion Percentage Unchanged (~48% / `47.6%`):** Both audits evaluate the exact same `70` unique features across the 6 dashboards (`Super Admin 58%`, `Admin 52%`, `User Workspace & Studios 54%`, `Business & CRM 42%`, `Social 56%`, `Zunme Ads 15%`), with `~12–15%` verification coverage.
2. **Granular Task Decomposition Added:** The earlier audit grouped remaining work into `12` high-level workstreams (~115–145 dev-days conservative). This Master Report decomposes every gap into **`47` unique, non-overlapping, developer-assignable tasks (`TASK-001`–`TASK-047`)** with explicit Priority (`P0`–`P3`), Complexity (`EASY`–`VERY HARD`), dependencies, and acceptance criteria (`98.5` estimated dev-days + `4` `NEEDS INVESTIGATION` tasks totaling `~31–49` dev-days).
3. **Additional Code-Verified Nuances Confirmed:**
   - Verified exact line references for `app.js:15-41` (CORS), `migrate.js:44-46`, `warehouseController.js:18`, `visionController.js:22-28`, `adsController.js:11,29`, `mailController.js:96-134`, and `apiClient.ts:2450-2649`.
   - Explicitly separated `2-developer` calendar timelines (~6.5–8 weeks MVP, ~13–17 weeks Full SaaS, ~17–21 weeks Enterprise) from raw developer-day effort.
   - Marked the `4` external/GPU-dependent `VERY HARD` tasks (`TASK-029`, `TASK-037`, `TASK-044`, `TASK-047`) as `NEEDS INVESTIGATION` per strict estimation rules rather than treating rough bounds as fixed commitments.
