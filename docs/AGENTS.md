# AGENTS.md — Instructions for AI Coding Agents

## 1. Mandatory Pre-Implementation Reading

Before editing any code in Zunme AI, read the relevant project documentation:
1. `DEVELOPMENT_RULES.md` — non-negotiable engineering, security, and coordination rules.
2. `PROJECT_ARCHITECTURE.md` — stack, dashboards, auth flow, and external services.
3. `MODULE_CONNECTIVITY.md` — current status of every module and the 7-batch plan.
4. `API_CONTRACT.md` & `DATABASE_SCHEMA.md` — existing endpoints and MySQL tables to reuse.
5. `CHANGELOG.md` — recent completed work and known limitations.

## 2. Standard Execution Workflow

Follow this exact sequence for every task:

1. **Audit** — Inspect the target frontend page(s), `apiClient.ts`, `AppContext.tsx`, `apiRouter.js`, controller, service, and DB table(s). Distinguish source-verified existence from runtime-verified connectivity.
2. **Map** — Verify module-specific API request payloads, response formats, auth initialization (`isAuthLoading`), `requireAuth` / `requireRole`, ownership (`user_id`), and error states before coding.
3. **Implement** — Coordinate before touching shared files (`AppContext.tsx`, `apiClient.ts`, `AppShell.tsx`, `apiRouter.js`). Make minimal, scoped changes on the assigned batch only without adding unnecessary UI, APIs, tables, or features. **Word Processor is separately assigned to another developer and excluded.**
4. **Test** — Run `npx tsc --noEmit`, `npm run build`, and actual browser, API, and database verification for the changed module plus regression checks on Auth, Charts, and CRM.
5. **Document** — Update `MODULE_CONNECTIVITY.md`, `API_CONTRACT.md`, `DATABASE_SCHEMA.md`, and `CHANGELOG.md` to reflect verified changes.

## 3. Strict Guardrails

- Work on **one assigned module or batch at a time**.
- Ensure authentication initialization completes (`isAuthLoading === false`) before protected-route redirects.
- Never remove or redesign existing UI or the 6 one-click demo logins unless explicitly instructed.
- Never modify applied migrations (`001`–`009`) or run new migrations without explicit approval.
- Never commit, push, merge, or deploy without explicit user instruction.
- Never use artificial completion percentages or claim unverified, mocked, or timed-out functionality is complete.
