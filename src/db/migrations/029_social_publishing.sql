-- PROPOSED Migration 029: Facebook/Instagram publishing results (Phase 2)
-- STATUS: NOT APPLIED. Stored outside src/db/migrations (that folder auto-runs on every backend boot).
-- PREREQUISITE: 028_social_meta_accounts must be applied first (publishing needs account_type / publish_ready / readiness_json).
-- Portable to MySQL 9.x and MariaDB 10.4+ (no IF NOT EXISTS on ALTER). Statements are split on ';' by src/db/migrate.js.
-- Verified types: social_posts.id and social_accounts.id are varchar(64) utf8mb4_unicode_ci; users.id referenced the same way as 022.
-- Existing rows untouched: new social_posts columns are NULLable.

-- 1) One row per (post, account). The UNIQUE key IS the idempotency guarantee: a post can never have two publications for the same account.
CREATE TABLE IF NOT EXISTS social_post_publications (
  id VARCHAR(64) NOT NULL,
  post_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  user_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  account_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NULL,
  platform VARCHAR(32) NOT NULL,
  account_label VARCHAR(160) NULL,
  status ENUM('PENDING','PUBLISHING','PROCESSING','PUBLISHED','FAILED') NOT NULL DEFAULT 'PENDING',
  external_post_id VARCHAR(128) NULL,
  external_post_url VARCHAR(500) NULL,
  container_id VARCHAR(128) NULL,
  error_code VARCHAR(64) NULL,
  error_message VARCHAR(500) NULL,
  retryable TINYINT(1) NOT NULL DEFAULT 0,
  attempt_count INT NOT NULL DEFAULT 0,
  last_attempt_at DATETIME NULL,
  claimed_until DATETIME NULL,
  next_retry_at DATETIME NULL,
  trigger_source VARCHAR(16) NULL,
  published_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_publication_post_account (post_id, account_id),
  KEY idx_publication_post (post_id),
  KEY idx_publication_user (user_id),
  KEY idx_publication_status (status, claimed_until),
  KEY idx_publication_retry (status, retryable, next_retry_at),
  CONSTRAINT fk_publication_post FOREIGN KEY (post_id) REFERENCES social_posts (id) ON DELETE CASCADE,
  CONSTRAINT fk_publication_account FOREIGN KEY (account_id) REFERENCES social_accounts (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2) Post-level summary (the Social Scheduler UI already reads published_at / publish_error / publish_results_json)
ALTER TABLE social_posts
  ADD COLUMN published_at DATETIME NULL AFTER cancelled_at,
  ADD COLUMN publish_error VARCHAR(500) NULL AFTER published_at,
  ADD COLUMN publish_results_json TEXT NULL AFTER publish_error,
  ADD COLUMN target_accounts_json TEXT NULL AFTER publish_results_json;
-- Phase 3 (auto-publishing) amendments folded in because 029 is still unapplied: next_retry_at, trigger_source, idx_publication_retry, target_accounts_json.
-- Optional (recommended, review first) index to make the due-post scan cheap:  CREATE INDEX idx_posts_due ON social_posts (status, approval_status, scheduled_at_utc);
