# Zunme AI — Developer Task Checklist
**Date:** 15 December 2026  
**Purpose:** Simple manual tracker. Developers can tick tasks and update status.

## Developer 1 — Backend, Payments, CRM & Communication

| Done | Task ID | Work to complete | Depends on / Notes | Status |
|---|---|---|---|---|
| ☐ | TASK-036A | Implement “Sign Out Everywhere” so revoked JWT sessions stop working. | — | Not Started |
| ☐ | TASK-027 | Complete Stripe Checkout, webhook verification, plan/order activation and creator payouts. | Stripe credentials; agree API contract before Dev 2 uses billing. | Not Started |
| ☐ | TASK-022 | Add creator verification badge controls and payout approve/reject actions for Admin. | Coordinate payout flow with TASK-027. | Not Started |
| ☐ | TASK-031 | Complete Merchant product CRUD and save merchant profile/catalog data. | Confirm whether any payout-related part actually needs TASK-027. | Not Started |
| ☐ | TASK-039 | Replace fake CRM prospect research data with real LLM/RAG results. | LLM provider credentials. | Not Started |
| ☐ | TASK-030 | Implement real zBox email sending/receiving and DNS checks; remove mock timer flows. | SMTP/IMAP service and domain DNS access. | Not Started |
| ☐ | TASK-044 | After Social FB/IG sign-off, add LinkedIn, X, YouTube, TikTok publishing and real insights. | Must wait for REM-01 and REM-02 sign-off; platform API access. | Blocked |

**Developer 1 — completion:** ____ / 7 tasks

---

## Developer 2 — Ads, Infrastructure, QA & Studio UI

| Done | Task ID | Work to complete | Depends on / Notes | Status |
|---|---|---|---|---|
| ☐ | REM-04 | Remove/archive duplicate `pending/010` migration file and align backend CI with `master`. | Confirm safe handling before deleting the duplicate. | Not Started |
| ☐ | REM-03 | Set up frontend Vitest and Playwright; run existing frontend and E2E tests. | — | Not Started |
| ☐ | TASK-008 | Add Dockerfiles and Docker Compose for the project services. | Use `.env.example`; never commit secrets. | Not Started |
| ☐ | TASK-043 | Fix Social frontend tab syncing and OAuth UI edge cases. | Keep changes limited to frontend scope; avoid Claude's backend adapter files. | Not Started |
| ☐ | TASK-046 | Complete Ads campaign/creative persistence and connect all wizard fields to the API/database. | If schema changes are needed, request them from Dev 1 (single schema owner). | Not Started |
| ☐ | TASK-040 | Connect Business Starter Ad Bridge to real campaign drafts and sync Content Calendar with Social posts. | TASK-046. | Not Started |
| ☐ | TASK-047 | Implement Ads wallet/billing, bidding, monetization and ad delivery. | TASK-027 billing contract and TASK-046 persistence. | Not Started |
| ☐ | TASK-029 | Verify real image/video generation end-to-end using GPU, ComfyUI and Redis. | GPU server, model weights and TASK-008 infrastructure. | Blocked |
| ☐ | TASK-037 | Wire Animation Character Studio to real generation, or remove fake controls and clearly mark it experimental. | Product decision / TASK-029. | Not Started |
| ☐ | TASK-036B | Connect Search sponsored cards to real Ads data and pass content into zBox. | TASK-046 and TASK-030. | Not Started |
| ☐ | REM-05 | Add Admin SEO create, edit and delete actions. | Confirm the required backend API exists; do not leave UI-only actions. | Not Started |

**Developer 2 — completion:** ____ / 11 tasks

---

## Social Scheduler — Do Not Reassign Yet

These tasks are currently with Claude (implementation) and Kilo (independent audit). Keep them out of Developer 1/2 workload until both reports are reviewed.

| Done | Task ID | Work | Current owner / gate | Status |
|---|---|---|---|---|
| ☐ | REM-02 | Finish reusable FB/IG platform adapter and resolve P1-2, P1-8, P2-11, P2-13. | Claude implements; Kilo audits independently. | In Progress — Provisional |
| ☐ | REM-01 | Test migrations 028/029 on disposable MySQL and complete live FB/IG verification. | Start only after REM-02 review and explicit approval; Meta credentials and HTTPS required. | In Progress — Provisional |

**Important:** Do not assign REM-01 or REM-02 to either developer again while Claude/Kilo work is active.

---

## Simple Working Rules

1. Update the **Status** column: `Not Started`, `In Progress`, `Blocked`, or `Done`.
2. Tick **Done** only after the task is tested and reviewed—not just after coding.
3. Do not work on a dependency before its prerequisite is complete.
4. Developer 1 is the single owner for database schema and migrations. Developer 2 must request schema changes from Developer 1.
5. Do not let both developers edit the same file at the same time. Agree file ownership before starting.
6. Do not run production migrations, destructive database commands, deployments, or credential changes without explicit approval.
7. Antigravity coordinates Git operations and reviews the final changes.

## Overall Manual Progress

- Developer 1: ____ / 7 completed
- Developer 2: ____ / 11 completed
- Social provisional: ____ / 2 completed
- Total: ____ / 20 completed

**Planning estimate:** 43.5 developer-days total (18 developer-assigned tasks = 38.5 days; 2 provisional Social tasks = 5 days). Estimates are planning guidance, not guaranteed delivery dates.
