# Zunme AI — Project Architecture

**Last Updated:** 2026-12-03  
**Git Branch:** `feature/connectivity-foundation`  
**Security Baseline Commit:** `429385c` (merged `fix/security-hardening` / `048abc8`)

---

## 1. Technology Stack

| Layer | Technologies & Versions |
|---|---|
| **Frontend** | React `18.3.1`, TypeScript `5.5.4`, Vite `5.4.3`, `react-router-dom` `6.26.2`, `@xyflow/react` `13.0.3`, `@dagrejs/dagre` `3.1.4`, `lucide-react` `0.441.0` |
| **Backend** | Node.js (ESM), Express `5.3.0`, `mysql2` `3.24.6`, `dotenv` `18.0.9`, `cors` `2.8.6`, `multer` `2.5.0`, `bullmq` `6.5.3`, `ioredis` `6.0.0`, `@qdrant/js-client-rest` `1.20.0`, `pngjs` `7.0.0`, `jpeg-js` `0.4.4` |
| **Database** | Local MySQL (`ai-jonny` schema, `127.0.0.1:3306`, InnoDB, `51` tables = `50` domain tables + `_migrations`) |
| **AI & External Services** | Ollama (configured via `OLLAMA_BASE_URL` in `.env`; default models `gemma3:4b`, `qwen2.5:3b`), optional Gemini/OpenAI/Grok providers, optional Tavily web search, optional ComfyUI (SD 1.5), optional Qdrant vector store, optional Redis/BullMQ (in-memory concurrency queue fallback) |

---

## 2. Repository Structure

```text
zumni ai jonny/
├── ai-jonny-frontend/
│   ├── src/
│   │   ├── App.tsx                       # Central React Router v6 route table
│   │   ├── context/AppContext.tsx        # Global auth, chat, library, and legacy mock state
│   │   ├── services/
│   │   │   ├── apiClient.ts              # Centralized HTTP/SSE client (53 methods)
│   │   │   ├── aiService.ts              # Unified AI completion/chat wrapper
│   │   │   └── storageService.ts         # Library/Chart/Office asset persistence wrapper
│   │   ├── components/
│   │   │   ├── auth/ProtectedRoute.tsx   # Role-checked route wrapper (calls /auth/*-check)
│   │   │   ├── layout/                   # AppShell, AdminShell, SuperAdminShell
│   │   │   ├── common/                   # NotificationBell (currently static), icons
│   │   │   ├── modals/                   # DashboardLoginModal, CsvImportModal, etc.
│   │   │   └── studio/                   # DocumentCanvas (Separately Assigned / Excluded), ImageStudio, etc.
│   │   └── pages/                        # User, Business/CRM, Charts, Admin, Super Admin, Public
│   └── package.json
├── ai-jonny-backend/
│   ├── src/
│   │   ├── index.js                      # Startup bootstrap (JWT_SECRET check, migrations, server)
│   │   ├── app.js                        # Express app, CORS, JSON parser, /api router, errorHandler
│   │   ├── config/index.js               # Environment configuration loader
│   │   ├── db/
│   │   │   ├── pool.js                   # MySQL connection pool
│   │   │   ├── migrate.js                # Sequential SQL migration runner
│   │   │   └── migrations/               # 001_*.sql through 009_users_role_column.sql
│   │   ├── middleware/                   # authMiddleware, uploadMiddleware, observability, errorHandler
│   │   ├── routes/apiRouter.js           # 182 REST/SSE endpoints
│   │   ├── controllers/                  # 32 domain & governance controllers
│   │   ├── services/                     # Business logic, AI providers, queues, search, CRM
│   │   ├── ai/                           # crm-agent, crm-live, knowledge-management, memory, orchestrator, rag, software-integration
│   │   └── tests/                        # Node test suites & verification scripts
│   └── package.json
└── .gitignore                            # Excludes .env, scratch/, backups, dumps, build artifacts
```

---

## 3. Dashboards & Role Architecture

| Dashboard | Shell / Route Prefix | Frontend Guard | Authoritative Role |
|---|---|---|---|
| **Public & Auth** | `/`, `/login`, `/register`, `/store`, `/advertising`, `/business/solutions`, `/studio`, `/library` | Public | Guest / Any |
| **User Workspace** | `/user/*`, `/business/*`, `/warehouse`, `/creator`, `/seo`, `/ads`, `/social`, `/merchant-zone`, `/zbox` | `AppShell` (`isPublicRoute` allows guest viewing; `/business/crm` redirects unauthenticated users to `/login`) | `USER` (or Guest for `/user/chat`, `/user/search`, etc.) |
| **Admin Operations Hub** | `/admin/*` (9 sidebar views) | `ProtectedRoute(['ADMIN', 'SUPER_ADMIN'])` + `AdminShell` | `ADMIN` or `SUPER_ADMIN` |
| **Super Admin Executive Hub** | `/super-admin/*` (5 sidebar views) | `ProtectedRoute(['SUPER_ADMIN'])` + `SuperAdminShell` | `SUPER_ADMIN` |

---

## 4. Authentication & Session Flow

1. **JWT Authentication:** `POST /api/auth/login` and `POST /api/auth/register` (plus dev/demo-gated `POST /api/auth/persona-login`) issue HMAC-SHA256 JWTs signed with `JWT_SECRET` (`HS256`).
2. **Authoritative Database Roles:** `authMiddleware` verifies the JWT signature (`crypto.timingSafeEqual`), checks expiration and required claims, queries `users.role` and `users.plan_badge` in MySQL (blocking `Suspended` accounts with `403`), and attaches `req.user` (`isGuest: false`).
3. **Invalid Bearer Tokens:** Malformed, expired, or forged `Authorization: Bearer ...` headers immediately return `401 Unauthorized` and never downgrade to guest mode.
4. **Isolated Guest Sessions:** Unauthenticated requests without an `Authorization` header ignore any client `X-User-Id` header and receive an isolated, HMAC-signed `guest_<24-hex>` session (`zunme_guest_sid` `HttpOnly` cookie + `X-Guest-Session` header).
5. **External Software Integration Auth:** `POST /api/integration/chat` and `GET /api/integration/:softwareId/conversations` use `SoftwareIdentityAuth.authenticateIntegration` (`x-software-id` + integration key/token).

---

## 5. Application Data Flow & Current Split

- **Connected Pattern (Chat, Library, EgoLytics BFOV Charts, CRM nErgy, Auth, Admin CRM/Charts controls):**
  `Page/Component` → `apiClient.ts` (`Authorization: Bearer <token>`) → `apiRouter.js` (`authMiddleware` + `requireAuth`/`requireRole`) → `Controller` → `Service` → `MySQL (ai-jonny)` → JSON/SSE response → React state.
- **Legacy Disconnected Pattern (Remaining User, Specialist, Admin, Super Admin pages):**
  `Page` → `useApp()` (`AppContext.tsx`) → in-memory `INITIAL_*` seed arrays / `setTimeout` simulations (state resets on page reload even where backend controllers and MySQL tables already exist).

---

## 6. External Service Dependencies

| Service | Usage | Current Local Availability / Config Status |
|---|---|---|
| **MySQL (`ai-jonny`)** | Primary persistence (`51` tables) | **Available** (`127.0.0.1:3306`) |
| **Ollama** | Chat, AI Generate, Vision, Embeddings | Configured via `OLLAMA_BASE_URL` in `.env` (not verified live in read-only audit) |
| **Tavily Search** | Live web search grounding | Disabled (`TAVILY_SEARCH_ENABLED` unset, no key) |
| **Gemini / OpenAI / Grok** | Optional multi-provider routing | Unconfigured (API keys empty in `.env`) |
| **ComfyUI (SD 1.5)** | Image generation (`/api/images/generate`) | Optional local service (`127.0.0.1:8188`), not running locally |
| **Redis / BullMQ** | Distributed AI/image job queues | Disabled (`AI_QUEUE_ENABLED=false`; in-memory queue fallback active) |
| **Qdrant** | Vector search for CRM RAG | Optional (`127.0.0.1:6333`), local JSON cache fallback present |
