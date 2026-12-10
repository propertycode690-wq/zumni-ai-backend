-- Migration 010: Social Scheduler Persistence Fields
-- Safely extends social_posts and social_accounts without modifying existing records.

ALTER TABLE social_posts
  ADD COLUMN scheduled_time VARCHAR(16) NOT NULL DEFAULT '09:00' AFTER scheduled_date,
  ADD COLUMN platforms_json TEXT NULL AFTER platform,
  ADD COLUMN has_media TINYINT(1) NOT NULL DEFAULT 0 AFTER format;

ALTER TABLE social_accounts
  ADD COLUMN account_name VARCHAR(128) NULL AFTER platform,
  ADD COLUMN oauth_connected TINYINT(1) NOT NULL DEFAULT 0 AFTER status;
