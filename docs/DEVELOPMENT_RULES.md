# Zunme AI — Development Rules

These rules apply to all engineers and AI coding agents working on Zunme AI.

1. **Preserve Existing UI & Working Functionality:**
   - Do not redesign layouts, colors, navigation, or existing working flows unless explicitly requested.
   - Preserve all 6 one-click demo logins, guest session isolation, EgoLytics BFOV Charts, and CRM nErgy.
   - **Word Processor (`DocumentCanvas.tsx`) is separately assigned to another developer and excluded from our connectivity implementation.**
2. **Reuse Existing Infrastructure First (No Unnecessary Additions):**
   - Always check `apiRouter.js`, `src/controllers/`, `src/services/`, and `DATABASE_SCHEMA.md` before creating anything new.
   - Never create unnecessary UI, duplicate endpoints, duplicate database tables, or unrequested features.
3. **Centralized API Client & Payload Verification:**
   - All frontend HTTP/SSE calls must go through `ai-jonny-frontend/src/services/apiClient.ts` (or `aiService.ts` / `storageService.ts`).
   - Verify exact module-specific API request payloads and response formats against controllers before writing frontend integration code.
4. **No Dummy Business Data or Fake Success:**
   - Replace `AppContext` `INITIAL_*` mock arrays and `setTimeout` simulations with real API calls and explicit loading, empty, and error states. Never fake success on API errors.
5. **Legitimate Client-Side `localStorage`:**
   - Preserve `localStorage` for legitimate client state (JWT session in `apiClient.ts`, editor preferences/draft recovery in Charts, `SearchSettingsPage` preferences). Never store authoritative business records only in `localStorage`.
6. **Authentication Initialization, RBAC & Ownership:**
   - Protected routes and shells (`AppShell.tsx`, `ProtectedRoute.tsx`) must wait for authentication initialization (`isAuthLoading === false`) before redirecting to `/login`.
   - Never trust client-supplied `userId`, `role`, or `X-User-Id`. Always derive identity from `req.user.id` and `users.role` in MySQL.
   - Use `requireAuth` for private routes, `requireRole(...)` for Admin/Super Admin routes, `WHERE user_id = ?`, and parameterized SQL (`?`).
7. **Database & Migration Discipline:**
   - Never modify already-applied migrations (`001`–`009`).
   - Always obtain explicit user approval and take a local database backup before creating or running a new migration.
8. **Coordinate Shared Files:**
   - Coordinate with frontend developers before modifying shared files (`AppContext.tsx`, `apiClient.ts`, `apiRouter.js`, `AppShell.tsx`, `AdminShell.tsx`, `SuperAdminShell.tsx`). Keep edits minimal and scoped to the active batch.
9. **Actual Verification & Honest Reporting:**
   - Every batch must pass `npx tsc --noEmit`, `npm run build`, and actual browser, API, and MySQL verification plus Auth/Charts/CRM regression checks.
   - Distinguish source-verified functionality from runtime-verified functionality. Backend endpoint or DB table existence alone does not prove connectivity.
   - Never use artificial completion percentages or claim unverified/timed-out functionality is complete.
