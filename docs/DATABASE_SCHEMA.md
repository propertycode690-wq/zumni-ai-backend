# Zunme AI — Database Schema (`ai-jonny`)

**Database Engine:** MySQL (`InnoDB`, `utf8mb4`)  
**Schema Name:** `ai-jonny`  
**Total Tables:** `51` (`50` domain tables + `_migrations`)

---

## 1. Applied Migration History (`_migrations`)

| ID | Migration File | Applied Timestamp (UTC) | Scope |
|---:|---|---|---|
| 1 | `001_initial_schema.sql` | `2026-10-29T11:59:53Z` | `users`, `conversations`, `messages`, `attachments`, `search_history`, `user_memories`, `feedback` |
| 2 | `002_advanced_memory_schema.sql` | `2026-11-02T18:00:40Z` | Advanced memory column/index updates |
| 3 | `003_knowledge_management_schema.sql` | `2026-11-02T18:39:22Z` | `knowledge_documents`, `knowledge_versions`, `knowledge_evaluations`, `knowledge_audit_logs` |
| 4 | `004_software_integration_schema.sql` | `2026-11-02T19:02:45Z` | `software_integrations`, `software_conversations`, `software_integration_audit_logs` |
| 5 | `005_user_auth.sql` | `2026-11-05T11:38:30Z` | User auth columns (`password_hash`, etc.) |
| 6 | `006_full_platform_schema.sql` | `2026-11-05T15:04:23Z` | Full platform tables (settings, library, plans, usage, warehouse, creator, support, SEO, ads, social, store, merchant, mail) |
| 7 | `007_seed_platform_data.sql` | `2026-11-05T15:04:23Z` | Seeded plans, categories, products, settings, personas |
| 8 | `008_crm_nergy_schema.sql` | `2026-11-26T11:41:02Z` | `crm_contacts`, `crm_deals`, `crm_activities`, `crm_projects`, `crm_tasks` |
| 9 | `009_users_role_column.sql` | `2026-12-03T12:07:52Z` | `users.role ENUM('USER','ADMIN','SUPER_ADMIN')` + privileged account backfill |

---

## 2. Table Inventory & Connectivity Status

### 2.1 Actively Connected End-to-End (Frontend → Backend → MySQL) — `12` Tables

| Table | Cols | Ownership / Tenant Key | Purpose & Notes |
|---|---:|---|---|
| `users` | 8 | `id` (PK) | Accounts, `password_hash`, `plan_badge`, authoritative `role` (`USER`/`ADMIN`/`SUPER_ADMIN`). Includes temporary `guest_*` rows (`plan_badge='Guest'`). |
| `conversations` | 6 | `user_id` → `users(id)` | AI Chat conversations (authenticated users & isolated `guest_*` sessions). |
| `messages` | 8 | `conversation_id` → `conversations(id)` | Chat turns (`user`, `assistant`, `system`), model & status metadata. |
| `attachments` | 9 | `conversation_id`, `message_id` | Uploaded chat files (`storage_path`, `mime_type`, `file_size`). |
| `library_items` | 11 | `user_id` | Saved Library items & EgoLytics BFOV Charts (`content_type = 'CHART'`, `'OFFICE'`, `'TEXT'`, etc.). |
| `platform_settings` | 6 | Global (`setting_key` UNI) | Feature flags (`charts_module_enabled`, `crm_module_enabled`) & global settings. |
| `settings_audit_logs` | 8 | `actor`, `role` | Admin/Super Admin settings change audit records. |
| `crm_contacts` | 18 | `user_id` → `users(id)`, `tenant_id` | CRM Leads, Customers, Partners (`type`), Vendors, BANT scores. |
| `crm_deals` | 13 | `user_id` → `users(id)`, `contact_id` → `crm_contacts(id)` | Sales pipeline deals (8 stages `NEW_LEAD`..`WON`/`LOST`, probability). |
| `crm_activities` | 9 | `user_id`, `contact_id`, `deal_id` | Calls, emails, meetings, notes, automated `STAGE_CHANGE` logs. |
| `crm_projects` | 12 | `user_id`, `deal_id` → `crm_deals(id)` | Delivery projects (including converted won deals). |
| `crm_tasks` | 11 | `user_id` → `users(id)`, `project_id` | Project tasks (`LOW`..`URGENT`, status, due dates). *Note: `project_id` has no DB FK; cleaned up in `crmService.js`.* |

### 2.2 Backend-Implemented Only (Unused by Frontend UI) — `37` Tables

| Domain | Tables (Col Count) | Ownership Key |
|---|---|---|
| **Library Folders** | `library_folders` (5) | `user_id` |
| **Search & Memory** | `search_history` (5, FK `user_id`), `user_memories` (14, FK `user_id`), `feedback` (5, FK `message_id`) | `user_id` / `message_id` |
| **Notifications** | `notifications` (10) | `user_id` |
| **Plans & Usage** | `pricing_plans` (11), `user_subscriptions` (7), `usage_records` (6) | `user_id` |
| **AI Warehouse** | `warehouse_categories` (5), `warehouse_templates` (16), `user_template_deployments` (7) | `creator_id` / `user_id` |
| **Creator Studio** | `creator_profiles` (10), `creator_submissions` (9), `creator_payouts` (7) | `user_id` |
| **Support** | `support_tickets` (11), `support_messages` (6) | `user_id` |
| **SEO, Ads & Social** | `seo_projects` (6), `seo_keywords` (10), `ad_campaigns` (13), `ad_creatives` (8), `social_accounts` (7), `social_posts` (9) | `user_id` |
| **Store & Merchant** | `store_categories` (4), `store_products` (12), `store_orders` (7), `merchant_profiles` (6), `merchant_transactions` (8) | `user_id` |
| **zBox Webmail** | `email_accounts` (6), `email_folders` (5), `email_messages` (11) | `user_id` / `account_id` |
| **Knowledge & RAG** | `knowledge_documents` (15), `knowledge_versions` (11), `knowledge_evaluations` (11), `knowledge_audit_logs` (6) | `software_id` |
| **Software Integrations** | `software_integrations` (17), `software_conversations` (7), `software_integration_audit_logs` (8) | `software_id` / `user_id` |

### 2.3 Unused in Backend Source — `1` Table

- `user_quotas` (10 cols) — created in `006_full_platform_schema.sql`, currently unreferenced in `ai-jonny-backend/src/`.

---

## 3. Foreign Keys & Integrity Notes

- **Verified Foreign Keys (`16` constraints):**
  - `attachments.conversation_id` → `conversations.id`, `attachments.message_id` → `messages.id`
  - `conversations.user_id` → `users.id`
  - `messages.conversation_id` → `conversations.id`
  - `feedback.message_id` → `messages.id`
  - `search_history.user_id` → `users.id`
  - `user_memories.user_id` → `users.id`
  - `crm_contacts.user_id` → `users.id`
  - `crm_deals.user_id` → `users.id`, `crm_deals.contact_id` → `crm_contacts.id`
  - `crm_activities.user_id` → `users.id`, `crm_activities.contact_id` → `crm_contacts.id`, `crm_activities.deal_id` → `crm_deals.id`
  - `crm_projects.user_id` → `users.id`, `crm_projects.deal_id` → `crm_deals.id`
  - `crm_tasks.user_id` → `users.id`
- **Gaps / Missing Schema Support:**
  1. **User Profile / Settings persistence:** `users` table lacks dedicated user preference/profile bio fields if `SettingsPage` is wired beyond `name`.
  2. **Business Workspace non-CRM tabs:** No tables exist for `brandProfile` or `calendarEvents` (currently in-memory in `AppContext.tsx`).
  3. **Data & Spreadsheets / Coding Studio / Custom Agents:** No dedicated persistence tables exist beyond `library_items`.
  4. **Guest Record Growth:** Ephemeral `guest_<hex>` rows in `users` (`plan_badge='Guest'`) accumulate across unauthenticated API calls without a scheduled TTL cleanup job.
  5. **Role Migration Backfill Safety (`009_users_role_column.sql`):** Verified only `usr_admin` (`ADMIN`) and `usr_superadmin` (`SUPER_ADMIN`) received privileged roles; future environments must audit `plan_badge`/email before running backfill.
  6. **Staged Video Studio Migration (`pending/010_video_studio_schema.sql`, Not Applied to `ai-jonny`):** Defines `video_projects`, `video_assets`, `video_jobs`, and `video_exports` plus idempotent backfill from `library_items` (`VIDEO`), verified on an isolated temporary MySQL schema (`ai_jonny_mp04_test`). Kept in `ai-jonny-backend/src/db/migrations/pending/` awaiting explicit backup & approval before running against `ai-jonny`.
