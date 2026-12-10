# Zunme AI — Changelog



## 2026-12-03 — AI Lytics for Office: Word Processor (Steps 1–6)

### Completed & Verified (`feature/word-processor-tiptap`)
- **Step 1–3 (Tiptap Core, Ribbon & Page Layout):** Replaced `contentEditable`/`execCommand` in `DocumentCanvas.tsx` with free MIT Tiptap 3.35.1 (`StarterKit`, `Underline`, `Highlight`, `TextStyle`, `Color`, `FontFamily`, `TextAlign`, `Subscript`, `Superscript`, `Table*`, `Image`, `Link`, `PageBreak`, plus custom `FontSize` & `ParagraphLayout`); added Word-style 6-tab ribbon (`File`, `Home`, `Insert`, `Layout`, `Review`, `AI Tools`), expandable `"AI Lytics for Office"` sidebar (`AppShell.tsx`), `/user/office/word-processor` route (`App.tsx`), Page Setup (`A4`/`A3`/`A5`/`Letter`/`Legal`, Portrait/Landscape, margins, ruler), headers/footers/page numbering, Zoom (`50%`–`200%`), Full Screen, and Print Preview.
- **Step 4 (Persistence, Auto-Save, Attachments & My Library):** Reused `library_items` (`contentType: 'OFFICE'`, `officeSubtype: 'WORD_PROCESSOR'`, `version: 1` JSON) and `/api/attachments/*` via `storageService.ts`; implemented `New`, `My Documents`, `Open`, `Save`, `Save As`, `Rename`, `Duplicate`, `Delete`, debounced auto-save, `localStorage` user-scoped recovery, safe logout cleanup, authenticated image hydration, and My Library `"Open in Word Processor"` integration (`LibraryPage.tsx`).
- **Step 5 (Document Import/Export & Security):** Built `documentConverter.ts` using `mammoth`, `docx`, `jszip`, `pdfjs-dist`, `jspdf`, and `dompurify` for DOCX, ODT, PDF (editable text extraction), Markdown, TXT, and HTML import/export with magic-byte checks, pre-decompression ZIP-bomb limits (`20 MB` / `500` entries / `50 MB`), XXE (`DOCTYPE`/`ENTITY`) rejection, path-traversal blocking, and `DOMPurify` XSS sanitization.
- **Step 6 (AI Assistant UI, 409 Conflict Protection & Final Verification):** Added collapsible `WordProcessorAiPanel.tsx` + provider-independent `aiAssistantTypes.ts` (14 actions, disabled/honest until AI Gateway connection); added server-side `409 Conflict` optimistic concurrency in `libraryController.js` (`expectedUpdatedAt` / `forceOverwrite`); verified `tsc && vite build` (`0` errors, `2562` modules), `409` conflict/isolation/regression APIs, Unicode DOCX/ODT round-trips, mobile responsiveness, and `4/4` regression routes (`/user/builders`, `/user/library`, `/user/charts`, `/business/crm`).

## 2026-12-03 — MP-01–MP-05: Video Creation Module (Developer 2)

### Implemented & Verified
- **Self-Hosted Video AI Engine (`ai-video-engine/`):** FastAPI gateway with `X-Internal-Key` fail-closed internal auth, Wan T2V/I2V & optional HunyuanVideo runners, Redis queue worker skeleton, FFmpeg processing pipeline (`process_export` trim/scale/pad/FPS/codec), and Local/MinIO storage backends (`/health`, `/health/gpu`, `/health/models`, `/v1/jobs/*`, `/v1/storage/*`, `/v1/process/export`).
- **Node.js Backend (`ai-jonny-backend/`):** Mounted `/api/videos/*` routes (`videoRoutes.js`, `videoController.js`, `videoUploadMiddleware.js`, `videoService.js`, `videoGatewayClient.js`, `videoStorageService.js`, `videoProjectService.js`, `videoExportQueue.js`); verified T2V/I2V validation & forwarding, magic-byte video upload & `206` Range streaming, optional `projectId` ownership & `video_jobs`/`video_assets` syncing, Project CRUD, Editor validation, FFmpeg/Redis BullMQ export queueing (`503` when unavailable), export download (`401`/`404`/`409`/`200`), and sanitized gateway errors.
- **Database (`pending/010_video_studio_schema.sql`):** Prepared `video_projects`, `video_assets`, `video_jobs`, `video_exports`, and collation-safe idempotent backfill from `library_items` (`VIDEO`); verified on isolated temporary MySQL database while keeping live `ai-jonny` (`51` tables, `001`–`009`) untouched.
- **Frontend (`ai-jonny-frontend/`):** Integrated 4-tab `VideoGenerationStudio.tsx` (T2V, I2V, Upload, Projects), `VideoProjectManager.tsx`, `VideoProjectEditor.tsx`, `VideoPreview.tsx` (with `Exported MP4` badge), `VideoGenerationStatus.tsx`, optional project association across T2V/I2V/Upload forms, and mobile/tablet responsive rules (`VideoStudio.css`).
- **Verification:** `8/8` Python pytest passed; `tsc --noEmit` & `vite build` passed (`0` errors, `1723` modules); `6/6` `videoStudio.test.js` passed; `7/7` `videoProjectExport.test.js` passed against isolated temp MySQL DB (`001`–`010`). **Pending Infrastructure:** GPU CUDA/PyTorch/Diffusers/Wan weights, FFmpeg/FFprobe, Redis, MinIO, live DB backup+approval for `010`, and interactive Chrome DevTools browser run.



---

## 2026-12-03 — Batch 7: Final Project Integration, Security & Connectivity Closure

### Completed & Verified
- **Remaining Mock Data Cleanup (`ZunmeAdsPage.tsx`, `SocialSchedulerPage.tsx`, `MerchantZonePage.tsx`):** Removed hardcoded `camp-1..camp-5` fallback campaigns in Ads, `post-1..post-5` and `acc-*` fallback arrays + `setTimeout` caption mock in Social Scheduler (wired `handleAiRepurpose` to `aiService.generateCompletion`), and `INITIAL_MERCHANT_PRODUCTS` + `setTimeout` Shopify/CSV feed simulations in Merchant Zone (hydrated from `/api/store/products`, honest unconfigured notices).
- **Financial & Payout Hardening (`storeController.js`, `creatorController.js`):** Hardened `StoreController.confirmPayment` to require and live-verify a Stripe `PaymentIntent` (`pi_*`, `status === 'succeeded'`, full `amount_received`, `currency === 'usd'`) even when `STRIPE_SECRET_KEY` is configured; hardened `CreatorController.requestPayout` to require `req.user.id` and enforce `pending_balance - pending/approved payouts` before creating payout requests, and removed `'4260.00'`/`'850.00'` fallbacks in `getEarnings`.
- **Verification:** `tsc && vite build` passed (`0` errors); `5/5` Batch 7 consolidated API/DB/Security suites passed (Registration/6 Personas, 2-Guest `404` isolation, Multi-Brand + `404` isolation, Store pricing/quantity/payment gate + Creator payout gate + RBAC + Support E2E, CRM/Charts/Platform regression) plus live infra probe (`db.connected: true`, `ollamaAvailable: false`, `comfyuiAvailable: false`, `queueMode: in-memory`, `stripeConfigured: false`); headless Chrome smoke passed `9/9` routes (`5/5` Super Admin + `/user/usage` + `/user/support` + `/user/charts` + `/business/crm`) with `0` console/HTTP errors.
- **Security Note:** Previously removed `shpat_` token remains in Git history (`4aade33`) — credential rotation is recommended if it was ever live. `guest_*` TTL cleanup and migration `009` production role-backfill review remain documented for production hardening.

---

## 2026-12-03 — Batch 6: Administration & Governance Connectivity

### Completed & Verified
- **Backend Metrics, Collation & Ownership Hardening (`adminController.js`, `supportController.js`):** Replaced fabricated `estimatedMRR` fallback (`Math.max(..., 1420)`) with real active `user_subscriptions` + `pricing_plans` `SUM(p.price)`; replaced `Math.random()` in `getUsers` with real `library_items` counts using a collation-safe separate query (fixing `500` `Illegal mix of collations`); removed hardcoded `baselineLogs` from `getAuditLogs`; added ticket ownership enforcement (`404` cross-user) in `supportController.getTicket` and `addMessage`.
- **API Client (`apiClient.ts`):** Added 22 Batch 6 Admin, Super Admin, Support, Usage, and Subscription methods.
- **Admin Dashboard (`9` pages):** Connected `AdminDashboardPage`, `AdminUserManagementPage`, `AdminSupportModerationPage` (removed `DEFAULT_TICKETS`), `AdminReportsPage` (removed `TELEMETRY_FEATURES`), `AdminCreatorManagementPage`, `AdminAIWarehousePage`, and `AdminSEOMarketingPage` to `/api/admin/*`, `/api/warehouse/*`, and `/api/seo/*`, alongside existing `AdminAIToolsPage` and `AdminIntegrationsPage`.
- **Super Admin Hub (`5` pages):** Connected `SuperAdminDashboardPage` (removed `+ 1420` / `+ 1380` offsets and `setTimeout` diagnostics), `SuperAdminUsersPage`, `SuperAdminPlansPage`, `SuperAdminAuditLogsPage`, and `SuperAdminSettingsPage` (`platform_settings` + `settings_audit_logs`).
- **User Usage & Support (`UserUsagePlanPage.tsx`, `UserHelpSupportPage.tsx`):** Connected `/api/usage/me`, `/api/subscriptions/me`, and `/api/support/tickets`; replaced hardcoded `14 / Unlimited` and fake billing redirect toast with real usage and honest unconfigured Stripe notice.
- **Verification:** `tsc && vite build` passed (`0` errors); `7/7` Batch 6 API/RBAC/DB/Regression suites passed (`USER` `403`, `ADMIN` escalation `403`, `SUPER_ADMIN` settings persistence + audit log, Support E2E + `404` isolation, CRM/Charts/Ads/Store/SEO); headless Chrome verified `9/9` Admin routes with `0` console/HTTP errors. *(Super Admin & User Usage/Support browser UI smoke deferred to Batch 7.)*

---

## 2026-12-03 — Batch 5: Platform Connectivity

### Completed & Verified
- **Ads & Social Ownership Hardening (`adsController.js`, `socialController.js`):** Added `AND user_id = ?` (`404` on unauthorized access) to `getCampaign`, `updateCampaign`, `deleteCampaign`, `disconnectAccount`, `updatePost`, and `deletePost`.
- **Store Server-Side Pricing & Payment Gate (`storeController.js`, `ZunmeStorePage.tsx`):** Replaced client-supplied `totalAmount` with authoritative MySQL `store_products` price lookups; gated `confirmPayment` behind `STRIPE_SECRET_KEY` (`503` when unconfigured); connected Store catalog & order placement.
- **Zunme Ads (`ZunmeAdsPage.tsx`):** Connected campaign list, create, status toggle, and delete to `/api/ads/campaigns`.
- **Social Scheduler (`SocialSchedulerPage.tsx`):** Connected posts & accounts to `/api/social/*`; replaced fake live broadcast & metrics with honest unconfigured OAuth notice.
- **Merchant Zone (`MerchantZonePage.tsx`):** Connected `/api/merchant/profile` and `/api/merchant/transactions`; removed hardcoded Shopify token (`shpat_*`).
- **zBox Mail (`ZBoxPage.tsx`):** Connected `/api/mail/accounts`, `/api/mail/inbox`, and `/api/mail/send` (`503` SMTP unconfigured saves to Drafts honestly).
- **External Integrations (`/api/integration/*`):** Verified auth gating (`401`/`400`) and `/api/integration/list`.
- **Verification:** `tsc && vite build` passed (`0` errors); `11/11` Batch 5 API/DB checks passed; `7/7` headless browser checks passed.

---

## 2026-12-03 — Batch 4: Business Workspace Connectivity

### Completed & Verified
- **Branding (`BusinessWorkspacePage.tsx`):** Implemented multi-brand CRUD and switching persisted in MySQL `library_items` (`contentType: 'BRAND'`), including brand name, tagline, voice, audience, values, mission, colors, typography fonts, logo URL, and AI mission draft (`/api/ai/generate`).
- **Business Dashboard & Calendar (`BusinessWorkspacePage.tsx`):** Replaced mock `Overview` counts with live CRM projects/metrics (`getCrmMetrics`) and persisted calendar counts; replaced in-memory `calendarEvents` with MySQL `library_items` (`contentType: 'CALENDAR_EVENT'`) CRUD.
- **Marketing Content (`BusinessWorkspacePage.tsx`):** Replaced `setTimeout(900)` fake ad deployment with `aiService.generateCompletion` + `saveToLibrary` (`contentType: 'MARKETING'`).
- **AI Warehouse (`AIWarehousePage.tsx`, `apiClient.ts`):** Connected to `GET/POST /api/warehouse/templates`, `POST .../deploy`, and `GET /api/warehouse/deployments` (`warehouse_templates`, `user_template_deployments`).
- **Creator Studio (`CreatorStudioPage.tsx`, `apiClient.ts`):** Connected to `/api/creator/profile`, `/api/creator/submissions`, `/api/creator/earnings`, `/api/creator/payouts`, and `saveToLibrary`.
- **SEO Workspace (`SEOWorkspacePage.tsx`, `seoController.js`, `apiClient.ts`):** Enforced per-user ownership on `seo_keywords` via `seo_projects.user_id`; connected `/api/seo/keywords`, `/api/seo/projects`, SSRF-hardened `POST /api/seo/crawl`, and `/api/ai/generate`.
- **Verification:** `tsc && vite build` passed (`0` errors); `11/11` Batch 4 API/DB checks passed; `9/9` headless browser checks passed.

---

## 2026-12-03 — Combined Batch 1–3 Integration Audit & Security Fixes

### Security & Defect Fixes Applied
- **Folder Ownership (`libraryController.js`):** Enforced `library_folders` ownership (`WHERE id = ? AND user_id = ?`) on both `POST /api/library` and `PATCH /api/library/:id` (`404` on cross-user `folderId`).
- **Plain-Text Library Update Fix (`libraryController.js`):** Scoped chart JSON validation in `PATCH /api/library/:id` strictly to `content_type === 'CHART'` so plain `TEXT` items update cleanly.
- **Generated Image Sidecar Ownership (`imageController.js`, `libraryController.js`):** Wrote server-only `.meta.json` sidecars on `POST /api/images/generate`, checked `.meta.json` first in `serveFile` (falling back to exact `JSON_EXTRACT` without `LIKE` wildcards), and stripped client-supplied `filename`/`promptId` on `POST`/`PATCH /api/library` for `IMAGE` items.
- **Image Object URL Cleanup (`ImageStudio.tsx`):** Added `URL.revokeObjectURL` cleanup on unmount.
- **Saved Spreadsheets Reopen (`DataSpreadsheetsPage.tsx`):** Added a `Saved Spreadsheets` selector strip to reload persisted `SPREADSHEET` CSVs from `library_items`.
- **Combined Verification:** `tsc && vite build` passed (`0` errors); `10/10` security/ownership/CRM/Charts audit checks passed; leftover test DB records cleaned (`0` remaining).

---

## 2026-12-03 — Batch 3: AI Creation Tools Connectivity

### Completed & Verified
- **Custom AI Agents (`CustomAgentsPage.tsx`):** Persisted custom agents in MySQL `library_items` (`contentType: 'AGENT'`) with delete support; replaced `setTimeout` playground mock with `aiService.generateCompletion` (`/api/ai/generate`) and honest unavailable errors.
- **Coding Studio (`CodingDevStudioPage.tsx`):** Replaced `setTimeout` Codex & Debugger mocks with `aiService.generateCompletion`; wired tab-aware Save to Library (`library_items`) with no backend code execution.
- **MVP Builder (`MVPPlatformsWorkspacePage.tsx`):** Replaced `setTimeout` preset-copy mock across all 8 platforms with `aiService.generateCompletion` and real `saveToLibrary` persistence.
- **Multi-Modal Studio & Image Security (`apiRouter.js`, `imageController.js`, `apiClient.ts`, `ImageStudio.tsx`, `VideoScriptStudio.tsx`, `AnimationCharacterStudio.tsx`):** Protected `GET /api/images/file/:filename` with `requireAuth` + `library_items` (`IMAGE`) ownership check (`404` cross-user); wired `ImageStudio` to `/images/health`, `/images/generate`, and authenticated blob fetch; wired `VideoScriptStudio` and `AnimationCharacterStudio` to `aiService.generateCompletion` and honest rendering/Store notices.
- **Data & Spreadsheets (`DataSpreadsheetsPage.tsx`, `SpreadsheetStudio.tsx`):** Implemented real CSV parsing in `SpreadsheetStudio`, deterministic data cleaning in `DataSpreadsheetsPage`, `Save Dataset` (`contentType: 'SPREADSHEET'`), and real `aiService.generateCompletion` analysis.
- **Verification:** `tsc && vite build` passed (`0` errors); `14/14` Batch 3 API/DB checks passed (including `/api/images/file/:filename` `401` unauth, `200` owner, `404` cross-user); `9/9` headless browser checks passed across Custom Agents persistence, Coding Studio, all 8 MVP tabs, Multi-Modal tabs, Spreadsheets cleaning, and Batch 1/2 regressions.

---

## 2026-12-03 — Batch 2: Core AI Workspace Connectivity

### Completed & Verified
- **AI Chat & Conversation History (`AppContext.tsx`, `apiClient.ts`, `UserHistoryPage.tsx`):** Removed dummy `INITIAL_CONVERSATIONS` / `INITIAL_MESSAGES` seed data for guests and sign-out; added `apiClient.renameConversation` (`PATCH /api/conversations/:id`) and wired `UserHistoryPage` rename/delete/search persistence across reload.
- **AI Search (`apiClient.ts`, `types/index.ts`, `AppContext.tsx`, `SearchPage.tsx`):** Replaced `setTimeout` mock search and fabricated citations with `GET /api/search`; added `getSearchHistory`, `deleteSearchHistoryItem`, and `clearSearchHistory` client methods; rendered real workspace conversation/message matches, error states, and honest empty-sources notice when Tavily is unconfigured.
- **AI Content Builders (`AppContext.tsx`, `UserContentBuildersPage.tsx`):** Replaced `setTimeout` + `generateSimulatedStudioCopy` with `aiService.generateCompletion` (`POST /api/ai/generate`); added `Regenerate`, `Export (.md)`, and error state alongside `Copy`, `Save` (to Batch 1 MySQL Library), and `Canvas`.
- **AI Memory, AI Gateway & Knowledge Base Audit/Verification:** Verified `/api/memory` CRUD + cross-user isolation (`user_memories`) and `AdvancedMemoryService` integration in `MessageController`; verified `/api/models` and `/api/gateway/*` (`products`, `tools`, `queue/status`); verified `/api/knowledge/*` (`softwares`, `documents` CRUD).
- **Verification:** `tsc && vite build` passed (`0` errors); `27/27` Batch 2 API/DB checks passed; headless browser checks passed for guest dummy-history removal, `UserHistoryPage` rename/reload/delete, `SearchPage` real API rendering without fake citations, `UserContentBuildersPage` render, and Batch 1 CRM/Library regressions.
- **External Service Blockers:** Remote Ollama (`OLLAMA_BASE_URL`) timed out / unreachable locally (`available: false`), Tavily web search is unconfigured, and Redis/Qdrant are disabled/not running locally.

---

## 2026-12-03 — Batch 1: Foundation Connectivity Implementation

### Completed & Verified
- **Auth Loading Race (`AppShell.tsx`):** Added `isAuthLoading` guard before protected-route redirects; verified direct full-page load and refresh of `/business/crm` while authenticated.
- **Forgot Password Audit (`ForgotPasswordPage.tsx`):** Replaced fake `setTimeout` inbox-success simulation with an honest unavailable notice (blocked on missing `/api/auth/forgot-password` and SMTP infrastructure).
- **User Profile & Password (`authService.js`, `authController.js`, `apiRouter.js`, `apiClient.ts`, `AppContext.tsx`, `SettingsPage.tsx`):** Added `PATCH /api/auth/profile` (`users.name`) and `POST /api/auth/change-password` (`users.password_hash`); wired `SettingsPage` forms with reload persistence.
- **Notifications (`NotificationBell.tsx`, `apiClient.ts`):** Removed hardcoded notification arrays; wired `/api/notifications/*` (`notifications` table) with unread count, mark read, mark all read, delete, clear all, loading, empty, error, and guest states.
- **Library & Folders (`LibraryPage.tsx`, `AppContext.tsx`, `apiClient.ts`, `libraryController.js`):** Removed `INITIAL_LIBRARY_ITEMS` mock fallback; wired `library_items` and `library_folders` (`list`, `create`, `update`/rename/move, `delete`), search/sort/folder filters, `folderId: null` unfiling, `affectedRows` fix, and `CHART`/`OFFICE` deletion warning.
- **Attachments (`apiClient.ts`, Backend):** Added `fetchAttachmentBlob` helper; verified upload, owner download, `404` cross-user isolation, and delete.
- **Verification:** `tsc && vite build` passed (`0` errors); `21/21` Batch 1 API/DB checks passed; headless browser verification passed across all 6 one-click demo logins + reload, `/business/crm` direct URL + refresh, `SettingsPage` persistence, `NotificationBell` real API state, `LibraryPage` CRUD/search/`CHART` warning, `ForgotPasswordPage` notice, and `/user/charts` smoke check.

---

## 2026-12-03 — Security Hardening Baseline (`429385c` / `048abc8`) & Master Connectivity Documentation

### Completed & Verified
- **Git Security Baseline (`048abc8`, merged via `429385c` into `feature/connectivity-foundation`):**
  - **SEC-01 (JWT Security):** Removed hardcoded JWT secret fallback; added `JWT_SECRET` in `.env` + startup validation; enforced `HS256`/`JWT` header, `crypto.timingSafeEqual`, claim/exp checks, and `401` on invalid Bearer tokens.
  - **SEC-02 (Demo Auth Gating):** Gated `POST /api/auth/persona-login` behind `NODE_ENV !== 'production'` and `ENABLE_DEMO_PERSONA_LOGIN === 'true'`; enforced server-controlled `personaMap` + DB role match; preserved all 6 one-click dashboard logins (`LoginPage.tsx` UI untouched).
  - **SEC-03 (Guest Session Isolation):** Removed `X-User-Id` trust; issued HMAC-signed `guest_<24-hex>` sessions (`zunme_guest_sid` cookie + `X-Guest-Session` header).
  - **SEC-04 & SEC-05 (Private APIs & Admin RBAC):** Enforced `requireAuth` across private workspace routes, added ownership check on `PATCH /api/warehouse/templates/:id`, protected `GET /api/admin/metrics`, `GET /api/admin/settings/:key`, `GET /api/admin/plans`, and `GET /api/health/benchmark`, and restricted role/Super Admin edits to `SUPER_ADMIN`.
  - **SEC-06 (SSRF Protection):** Hardened `POST /api/seo/crawl` with HTTP/HTTPS-only check, credential rejection, IPv4/IPv6 private/loopback/metadata blocking, DNS `all: true` validation, pinned-IP outbound requests, manual redirect limits (`<= 3`), `6500ms` timeout, and `2 MB` body cap.
  - **SEC-07 (Authoritative DB Roles):** Applied migration `009_users_role_column.sql` (`users.role ENUM('USER','ADMIN','SUPER_ADMIN')`) with safe backfill for `usr_admin` and `usr_superadmin`; enforced `Suspended` (`403`) and `role='USER'` on registration.
  - **SEC-08 & SEC-09 (Env & Repo Hygiene):** Removed hardcoded `159.198.65.194` Ollama IP from active backend source; preserved `OLLAMA_BASE_URL` in `.env`; updated `.gitignore`; **untracked all `20` obsolete `ai-jonny-backend/backup_step*_checkpoint/` files from Git (`NONE_TRACKED`)**.
- **Documentation:** Created and corrected `PROJECT_ARCHITECTURE.md`, `DATABASE_SCHEMA.md`, `API_CONTRACT.md`, `MODULE_CONNECTIVITY.md`, `DEVELOPMENT_RULES.md`, `AGENTS.md`, and `CHANGELOG.md`.

### Prior Completed Modules (Preserved, Baseline `971f61f`)
- **EgoLytics BFOV Charts (Phases 1–7):** Visual editor, templates, PNG/SVG/PDF/JSON exports, MySQL `library_items` (`CHART`) CRUD, Admin controls (`AdminAIToolsPage`).
- **CRM nErgy (Steps 1–5):** Contacts, Partners, 8-stage Deals Pipeline, Communication History, Projects & Tasks, Bestie AI Copilot, Admin telemetry (`AdminIntegrationsPage`), Super Admin module toggle (`SuperAdminSettingsPage`).

### Excluded / Separately Assigned
- **Word Processor (`DocumentCanvas.tsx`):** Separately assigned to another developer and excluded from our connectivity implementation.

### Pending Work & Unresolved Security / Reliability Limitations
- **Batches 2–7:** Planned in `MODULE_CONNECTIVITY.md` (existing backend controllers/tables alone do not indicate runtime frontend connectivity).
- **Unresolved Limitations:**
  1. **Remote Demo Environment Isolation:** Remote passwordless demo hosting is **not approved** until demo data and privileged demo accounts are isolated from real customer data.
  2. **Role Migration Backfill Safety:** `009_users_role_column.sql` safely backfilled only `usr_admin` and `usr_superadmin`; any future environment must audit `users.plan_badge`/emails before applying.
  3. **Generated Image Access:** `/api/images/file/:filename` is now protected by `requireAuth` and `library_items` (`IMAGE`) ownership verification (resolved in Batch 3).
  4. **Guest Record Growth:** Ephemeral `guest_<hex>` rows in `users` (`plan_badge='Guest'`) accumulate without a scheduled TTL cleanup job.
  5. **Forgot Password Email Recovery:** `/forgot-password` has no backend endpoint or SMTP email reset infrastructure (`BLOCKED`).
  6. **External AI Availability:** `reliabilityAndSecurity.test.js` Flow 5 timed out (`35.5s`) when remote Ollama/RAG was unreachable; live Ollama/Tavily/ComfyUI inference remains unverified locally.
