# Zunme AI — API Contract (`/api`)

**Total Mounted Routes in `ai-jonny-backend/src/routes/apiRouter.js`:** `184`  
**Base URL:** `/api` (Frontend `VITE_API_URL` defaults to `http://localhost:5000/api`)

---

## 1. Authentication & Security Headers

- **User Auth:** `Authorization: Bearer <HS256_JWT>` (invalid/expired tokens return `401 Unauthorized`).
- **Guest Sessions:** Omitting `Authorization` assigns a server-signed `guest_<24-hex>` session via `zunme_guest_sid` `HttpOnly` cookie and `X-Guest-Session` header (`X-User-Id` is ignored).
- **External Integrations:** `x-software-id` + integration key/token (`SoftwareIdentityAuth`).

---

## 2. Existing Endpoints by Domain & Auth Policy

### 2.1 Public Endpoints (No Auth Required)
| Method & Path | Controller | Frontend Consumer | Notes |
|---|---|---|---|
| `GET /api/health` | `HealthController.check` | None / Ops | DB, upload dir, AI provider availability, queue metrics |
| `GET /api/models` | `ModelController.listModels` | `aiService.getAvailableModels` | Available AI models |
| `GET /api/images/health` | `ImageController.health` | `apiClient` (`ImageStudio`) | ComfyUI health status |
| `GET /api/videos/health` | `VideoController.health` | `apiClient` (`VideoGenerationStudio`) | FastAPI gateway, GPU/CUDA, Redis, FFmpeg/FFprobe, upload limits |
| `GET /api/images/file/:filename` *(Moved to §2.3 `requireAuth`)* | — | — | — |
| `GET /api/charts/status` | `ChartsAdminController.getStatus` | `AppShell`, `Charts*` | `{ success, enabled, module }` |
| `GET /api/crm/status` | `CrmController.getStatus` | `AppShell`, `BusinessWorkspacePage`, `AdminIntegrationsPage`, `SuperAdminSettingsPage` | `{ success, enabled, module }` |
| `POST /api/auth/register` | `AuthController.register` | `RegisterPage` → `AppContext` | Always sets `role='USER'`; returns `{ user, token }` |
| `POST /api/auth/login` | `AuthController.login` | `LoginPage` → `AppContext` | Email/password login; returns `{ user, token }` |
| `POST /api/auth/persona-login` | `AuthController.personaLogin` | `LoginPage`, `DashboardLoginModal` | **Dev/Demo only** (`403` when `NODE_ENV=production` or `ENABLE_DEMO_PERSONA_LOGIN!=true`) |
| `GET /api/plans` | `PlanController.listPlans` | None | Public pricing plans catalog |
| `GET /api/store/products`, `/store/categories` | `StoreController` | `apiClient` (`ZunmeStorePage`) | Public store catalog |
| `GET /api/warehouse/categories`, `/warehouse/templates`, `/warehouse/templates/:id` | `WarehouseController` | `apiClient` (`AIWarehousePage`) | Public AI warehouse catalog |

### 2.2 Guest-Allowed Endpoints (Isolated `guest_*` Session or JWT)
| Method & Path | Controller | Frontend Consumer | DB Tables |
|---|---|---|---|
| `GET /api/auth/me` | `AuthController.me` | `AppContext`, `ProtectedRoute` | `users` |
| `GET/POST /api/conversations`, `GET/PATCH/PUT/DELETE /api/conversations/:id`, `DELETE /api/conversations/:id/messages` | `ConversationController` | `AppContext` (`ChatPage`, `UserHistoryPage`) | `conversations`, `messages` |
| `GET/POST /api/conversations/:conversationId/messages`, `POST .../regenerate` | `MessageController` | `AppContext` (`ChatPage`, SSE stream) | `conversations`, `messages`, `attachments` |
| `GET /api/search` | `SearchController.search` | `AppContext` (`SearchPage`) | `conversations`, `messages`, `search_history` |
| `POST /api/ai/generate` | `AiGenerateController.generate` | `aiService` (`UserContentBuildersPage`, `ChartsAiGeneratorPage`) | `platform_settings` (module gates) |
| `POST /api/feedback` | `FeedbackController.submit` | None | `feedback` |
| `GET /api/library` | `LibraryController.listItems` | `AppContext` (`LibraryPage`, `Charts*`) | `library_items` (returns `[]` for guests) |

### 2.3 Strictly Authenticated User Endpoints (`requireAuth` → `401` for Guests)
| Domain | Endpoints | Frontend Consumer | DB Tables |
|---|---|---|---|
| **Auth Profile & Password** | `PATCH /api/auth/profile`, `POST /api/auth/change-password` | `apiClient` (`SettingsPage`, `AppContext`) | `users` |
| **Attachments** | `POST /attachments/upload`, `GET /attachments/:id/file`, `DELETE /attachments/:id` | `apiClient` (`ChatPage`) | `attachments`, `conversations` |
| **Library** | `GET/POST /library/folders`, `GET/POST/PATCH/DELETE /library/:id` | `apiClient` / `AppContext` / `storageService` (`Charts*`, `LibraryPage`) | `library_items`, `library_folders` |
| **CRM nErgy** | `GET /crm/metrics`, CRUD `/crm/contacts` (+ `bulk-import`), `/crm/deals` (+ `/:id/stage`, `/:id/convert-to-project`), `/crm/activities`, `/crm/projects`, `/crm/tasks`, `POST /crm/ai/copilot` | `BusinessWorkspacePage` (`25` `apiClient` calls) | `crm_contacts`, `crm_deals`, `crm_activities`, `crm_projects`, `crm_tasks`, `platform_settings` |
| **Notifications** | `GET/POST /notifications`, `PATCH /:id/read`, `POST /mark-all-read`, `DELETE /:id`, `DELETE /clear-all` | `apiClient` (`NotificationBell`) | `notifications` |
| **Search History & Memory** | `GET/DELETE /search/history*`, `GET/POST/DELETE /memory*` | **None** | `search_history`, `user_memories` |
| **SEO / Ads / Social** | `/seo/keywords*`, `/seo/projects*`, `POST /seo/crawl` (SSRF-hardened), `/ads/campaigns*`, `/social/accounts*`, `/social/posts*`, `/social/calendar` | `apiClient` (`SEOWorkspacePage`, `ZunmeAdsPage`, `SocialSchedulerPage`) | `seo_*`, `ad_*`, `social_*` |
| **Store / Merchant / Mail** | `POST/GET /store/orders*`, `GET/PATCH /merchant/*`, `GET/POST /mail/*` | `apiClient` (`ZunmeStorePage`, `MerchantZonePage`, `ZBoxPage`) | `store_orders`, `merchant_*`, `email_*` |
| **Creator / Support / Usage / Subs** | `/creator/*`, `/support/tickets*` (owner or Admin/SuperAdmin), `/usage/me`, `/usage/my`, `/usage/history`, `/subscriptions/me` | `apiClient` (`CreatorStudioPage`, `UserUsagePlanPage`, `UserHelpSupportPage`) | `creator_*`, `support_*`, `usage_records`, `user_subscriptions` |
| **Warehouse Writes** | `POST/PATCH /warehouse/templates*`, `POST /warehouse/templates/:id/deploy`, `GET /warehouse/deployments` | `apiClient` (`AIWarehousePage`) | `warehouse_templates`, `user_template_deployments` |
| **AI Gateway / Vision / Images / Knowledge / Integration Mgmt** | `/gateway/*`, `POST /ai/image/analyze`, `POST /images/generate`, `GET /images/file/:filename` (`requireAuth` + owner check), `/knowledge/*`, `/integration/list`, `/integration/:softwareId*` | `apiClient` (`ImageStudio`), `AiGenerate` | `library_items` (`IMAGE`), `knowledge_*`, `software_*` |
| **Video Creation Studio (MP-03/04/05)** | `/videos/assets*`, `/videos/generate/text`, `/videos/generate/image`, `/videos/upload`, `/videos/jobs/:jobId*`, `/videos/assets/:assetId/stream` (JWT or `?st=` HMAC), `/videos/projects*`, `/videos/projects/:projectId/assets*`, `/videos/projects/:projectId/exports`, `/videos/exports/:exportId*` (`download`, `cancel`) | `apiClient` (`VideoGenerationStudio`, `VideoProjectManager`, `VideoProjectEditor`, `VideoPreview`) | `library_items` (`VIDEO`), `usage_records`; staged `010` (`video_projects`, `video_assets`, `video_jobs`, `video_exports`) |

### 2.4 Admin & Super Admin Endpoints (`requireRole`)
| Method & Path | Required Role | Frontend Consumer |
|---|---|---|
| `GET /api/auth/admin-check` | `ADMIN`, `SUPER_ADMIN` | `ProtectedRoute` |
| `GET /api/auth/superadmin-check` | `SUPER_ADMIN` | `ProtectedRoute` |
| `GET /api/health/benchmark`, `/admin/metrics`, `/admin/users`, `PATCH /api/admin/users/:id`, `GET /admin/audit-logs`, `/admin/usage`, `/admin/reports/*`, `/admin/creator/*`, `/admin/support/*`, `/admin/plans`, `POST /admin/users/:id/assign-plan`, `/admin/settings`, `/admin/settings/:key` | `ADMIN`, `SUPER_ADMIN` (with `SUPER_ADMIN` required in `updateUserStatus` for role edits) | `apiClient` (`AdminDashboardPage`, `AdminUserManagementPage`, `AdminSupportModerationPage`, `AdminReportsPage`, `AdminCreatorManagementPage`, `SuperAdminDashboardPage`, `SuperAdminUsersPage`, `SuperAdminAuditLogsPage`) |
| `GET /admin/charts/stats`, `GET/PATCH /admin/charts/settings` | `ADMIN`, `SUPER_ADMIN` | `AdminAIToolsPage` |
| `GET /admin/crm/stats`, `GET/PATCH /admin/crm/settings` | `ADMIN`, `SUPER_ADMIN` | `AdminIntegrationsPage`, `SuperAdminSettingsPage` |
| `PATCH /admin/settings`, `POST/PATCH/DELETE /admin/plans*` | `SUPER_ADMIN` | `apiClient` (`SuperAdminSettingsPage`, `SuperAdminPlansPage`) |

### 2.5 External Integration Endpoints (`SoftwareIdentityAuth`)
- `POST /api/integration/chat`, `GET /api/integration/:softwareId/conversations` — authenticated via `x-software-id` & integration key/token.

---

## 3. Proposed Missing APIs (Not Yet Implemented)

1. `POST /api/auth/forgot-password` — currently `ForgotPasswordPage.tsx` has no backend endpoint or email reset infrastructure.
2. Dedicated Business Brand Profile & Content Calendar endpoints (`/api/business/brand-profile`, `/api/business/calendar`) if moved out of `AppContext` mock state.
3. Dedicated Spreadsheets endpoints (or reuse `library_items`). *(Note: Word Processor / `DocumentCanvas` is separately assigned to another developer and excluded from our connectivity scope.)*
