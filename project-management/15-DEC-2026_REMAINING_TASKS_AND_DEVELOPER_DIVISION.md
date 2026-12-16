# Zunme AI — Active Task Allocation (Updated 2026-12-16)

**How to Start Work:** Tell Antigravity your role and task ID (e.g., `"I am Developer 3, start TASK-031"` or `"I am Developer 2, start TASK-039"`). Antigravity will verify file ownership, check Git status, and guide execution.

---

## Common Safety Rules (Mandatory for All Developers)
1. **Audit Before Changes:** Inspect the relevant files and existing behavior before editing.
2. **Preserve Existing Git Work:** Never reset, discard, or overwrite uncommitted changes; Antigravity manages all Git operations.
3. **Zero File Overlap:** Never edit a file assigned to another developer or active task.
4. **Protect Database & `.env`:** Never expose `.env` secrets, modify `.env` without approval, or run unapproved migrations/destructive DB queries.
5. **Test Existing Functionality:** Run targeted regression tests after changes and verify existing flows still work.

## Required Task Completion Report Format
At the end of every task, submit this short report (used for independent GPT verification):
- **Changed Files:** Exact list of modified/added files.
- **Tests / Evidence:** Exact commands run and pass/fail results.
- **Pending Issues:** Any remaining bugs, mocks, or external blockers.
- **Final Status:** `DONE` / `PARTIAL` / `BLOCKED`.

---

## 1. Vishal — Social Scheduler Owner *(Separate Track)*
*Owns `zunmi-ai-backend/src/services/social/*`, `socialController.js`, `socialPublishController.js`, and `SocialSchedulerPage.tsx`.*

### `REM-02` — Social Adapter Refactor & Audit Fixes *(Active / Provisional)*
- **Objective:** Finish the reusable Facebook/Instagram adapter architecture and resolve remaining audit race/reminder fixes (`P1-2`, `P1-8`, `P2-11`, `P2-13`).
- **Required Work:** Complete `facebookAdapter.js`, `instagramAdapter.js`, and `platformAdapterRegistry.js`, close any remaining concurrency/reminder gaps, and address Kilo's audit findings.
- **Expected Result:** Clean, modular adapter engine ready for Phase 4 and future platforms, with all unit tests passing.

### `REM-01` — Social Phase 4: DB Migrations & Live FB/IG Verification
- **Objective:** Verify and launch Facebook Page and Instagram Business/Creator publishing against real MariaDB and live Meta APIs.
- **Required Work:** Test migrations `028` and `029` on a disposable MySQL DB, apply them after User approval, configure Meta `.env` keys + HTTPS `BACKEND_PUBLIC_URL`, and test manual + scheduled publishing live.
- **Expected Result:** Live Facebook and Instagram OAuth, media fetch, manual Publish Now, and auto-publishing work reliably in staging.

### `TASK-043` — Social OAuth UI & Tab Sync Polish
- **Objective:** Ensure all Social Scheduler tabs and OAuth connection states stay synchronized in the frontend UI.
- **Required Work:** Fix tab-sync whitelists (`campaigns`, `approvals`, `automation`) and OAuth redirect/popup state updates in `SocialSchedulerPage.tsx`.
- **Expected Result:** Switching tabs or reconnecting Meta accounts updates UI state cleanly without manual page reloads.

### `TASK-044` — Multi-Platform Publishing (LinkedIn, X, YouTube, TikTok) & Insights
- **Objective:** Expand the Social Publishing Engine beyond Facebook/Instagram and sync live post engagement metrics.
- **Required Work:** Add platform adapters for LinkedIn, X/Twitter, YouTube, and TikTok using `platformAdapterRegistry.js` and wire live views/likes/shares sync (depends on `REM-01` & `REM-02` sign-off).
- **Expected Result:** Users can publish to all 6 platforms and view real engagement metrics in Analytics.

---

## 2. Developer 3 — Independent Modules Owner *(60% Workload | 5 Tasks, ~5.5d)*
*Owns `merchantController.js`, `MerchantZonePage.tsx`, `creatorController.js`, `AdminCreatorManagementPage.tsx`, `AnimationCharacterStudio.tsx`, `zunmi-ai-frontend/package.json`, `e2e/`, `AdminSEOMarketingPage.tsx`, and `seoController.js`.*

### `TASK-031` — Merchant Zone Product CRUD & Profile Persistence
- **Objective:** Replace local-only React state in Merchant Zone with real database persistence.
- **Required Work:** Add `/api/merchant/products` CRUD in `merchantController.js`, wire `PATCH /api/merchant/profile`, and connect `MerchantZonePage.tsx` (excluding live Shopify/Stripe payouts).
- **Expected Result:** Merchant products and profile updates save to MariaDB and persist across page reloads.

### `TASK-022` — Creator Badge Verification & Payout Approval *(Excludes Actual Stripe Payouts)*
- **Objective:** Enable Admins to verify creator profiles and approve/reject payout requests in the database.
- **Required Work:** Add Admin endpoints in `creatorController.js` and UI controls in `AdminCreatorManagementPage.tsx` to toggle `is_verified` and update payout request statuses (`APPROVED`/`REJECTED` only; no live Stripe transfer).
- **Expected Result:** Admins can verify creators and manage payout approval records cleanly in MariaDB.

### `TASK-037` — Animation Character Studio Wiring / Descope
- **Objective:** Remove fake animation behavior in `AnimationCharacterStudio.tsx` by either wiring real generation or marking it honestly experimental.
- **Required Work:** Connect preset generation to existing `/api/images/generate` or `/api/videos` endpoints, or replace the fake `setInterval` scrubber with an honest preview/experimental state.
- **Expected Result:** No misleading fake video/animation playback in the studio UI.

### `REM-03` — Frontend Vitest & Playwright Setup
- **Objective:** Make the existing frontend and E2E test suites runnable locally and in CI.
- **Required Work:** Install missing `vitest`, `@testing-library/*`, and `playwright` devDependencies in `zunmi-ai-frontend` and `e2e`, and run the existing 19 FE tests and 6 E2E specs.
- **Expected Result:** `npm test` in `zunmi-ai-frontend` and `npx tsc --noEmit` run cleanly without missing-module errors.

### `REM-05` — Admin SEO Write Actions UI
- **Objective:** Allow Admins to create, edit, and delete SEO keywords/projects directly from the Admin panel.
- **Required Work:** Wire write controls in `AdminSEOMarketingPage.tsx` to existing `/api/seo/keywords` and `/api/seo/projects` endpoints (or admin-scoped equivalents in `seoController.js`).
- **Expected Result:** Admin SEO page supports full management instead of read-only viewing.

---

## 3. Developer 2 — Core Platform & Integration Owner *(40% Workload + Integration | 3 Tasks, ~3.5d)*
*Owns `crmService.js`, `crmController.js`, `authMiddleware.js`, `authController.js`, `SettingsPage.tsx`, `pending/010_video_studio_schema.sql`, `.github/workflows/backend-ci.yml`, and cross-module integration.*

### `TASK-039` — CRM Prospect Research (Real LLM/RAG)
- **Objective:** Replace the hardcoded `Alex Morgan` mock prospect data in CRM Copilot with real AI/RAG intelligence.
- **Required Work:** Update `crmService.js` (`PROSPECT_RESEARCH`) and `crmController.js` to query real CRM records and the configured LLM/RAG pipeline.
- **Expected Result:** CRM Copilot returns real, data-backed prospect insights with zero fabricated contacts.

### `TASK-036A` — Global JWT Revocation ("Sign Out Everywhere")
- **Objective:** Make the "Sign Out Everywhere" button genuinely invalidate all active user sessions on the backend.
- **Required Work:** Add a user token-version or revocation timestamp check in `authMiddleware.js` and `authController.js`, and wire `SettingsPage.tsx`.
- **Expected Result:** Clicking "Sign Out Everywhere" immediately rejects all previously issued JWTs with `401`.

### `REM-04` — Remove Duplicate `pending/010` & Align CI Branch
- **Objective:** Clean up obsolete migration files and ensure backend CI runs on the actual default branch.
- **Required Work:** Archive/remove duplicate `zunmi-ai-backend/src/db/migrations/pending/010_video_studio_schema.sql` (superseded by `018`) and update `.github/workflows/backend-ci.yml` to trigger on `master`.
- **Expected Result:** Clean migrations directory and automated CI running on `master`.

---

## Deferred Backlog (Out of Active Scope)
`TASK-008` (Docker/Compose), `TASK-027` (Stripe Checkout/Webhooks/Payouts), `TASK-029` (GPU Image/Video E2E), `TASK-030` (zBox SMTP/IMAP/DNS), `TASK-036B` (Search Ads/zBox Handoff), `TASK-040` (Business Ad Bridge), `TASK-046` (Ads Persistence/Wizard), `TASK-047` (Ads Billing/Bidding/Delivery).
