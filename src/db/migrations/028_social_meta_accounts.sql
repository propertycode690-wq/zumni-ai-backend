-- PROPOSED Migration 028: Facebook Pages + Instagram account model (Phase 1)
-- STATUS: NOT APPLIED. Stored outside src/db/migrations on purpose (that folder is auto-run on every backend boot).
-- To apply later (only after explicit approval + backup): copy to zunmi-ai-backend/src/db/migrations/028_social_meta_accounts.sql
-- Portable: plain ALTER (no IF NOT EXISTS) so it runs on MySQL 9.x AND MariaDB 10.4+. Single statement => all-or-nothing.
-- Verified against live SHOW CREATE TABLE social_accounts: id = varchar(64) utf8mb4_unicode_ci; keys: PRIMARY, idx_social_user, fk_social_accounts_user.
-- Existing rows are untouched: every new column is NULLable or has a default (publish_ready = 0).

ALTER TABLE social_accounts
  ADD COLUMN account_type VARCHAR(24) NULL AFTER platform_account_id,
  ADD COLUMN parent_account_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL AFTER account_type,
  ADD COLUMN token_type VARCHAR(24) NULL AFTER refresh_token_encrypted,
  ADD COLUMN token_issued_at DATETIME NULL AFTER token_type,
  ADD COLUMN token_last_refreshed_at DATETIME NULL AFTER token_issued_at,
  ADD COLUMN publish_ready TINYINT(1) NOT NULL DEFAULT 0 AFTER last_error,
  ADD COLUMN readiness_json TEXT NULL AFTER publish_ready,
  ADD COLUMN readiness_checked_at DATETIME NULL AFTER readiness_json,
  ADD COLUMN page_tasks_json TEXT NULL AFTER readiness_checked_at,
  ADD INDEX idx_social_acc_parent (parent_account_id),
  ADD INDEX idx_social_acc_lookup (user_id, platform, platform_account_id),
  ADD CONSTRAINT fk_social_acc_parent FOREIGN KEY (parent_account_id) REFERENCES social_accounts (id) ON DELETE CASCADE;
