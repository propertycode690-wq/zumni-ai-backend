-- Migration 016: Social Media Scheduling Automation & Reminder System
-- Adds UTC scheduling timestamps, user timezone settings, idempotent reminder tracking, and DB-backed scheduler locks.

ALTER TABLE social_posts
  ADD COLUMN scheduled_at_utc DATETIME NULL AFTER scheduled_time,
  ADD COLUMN timezone VARCHAR(64) NOT NULL DEFAULT 'UTC' AFTER scheduled_at_utc,
  ADD COLUMN cancelled_at TIMESTAMP NULL AFTER timezone,
  ADD INDEX idx_social_posts_sched_utc (status, scheduled_at_utc);

UPDATE social_posts
SET scheduled_at_utc = STR_TO_DATE(
  CONCAT(LEFT(scheduled_date, 10), ' ', COALESCE(NULLIF(scheduled_time, ''), '09:00'), ':00'),
  '%Y-%m-%d %H:%i:%s'
)
WHERE scheduled_at_utc IS NULL
  AND scheduled_date REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}';

CREATE TABLE IF NOT EXISTS social_user_settings (
  user_id VARCHAR(64) PRIMARY KEY,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  reminder_24h_enabled TINYINT(1) NOT NULL DEFAULT 1,
  reminder_1h_enabled TINYINT(1) NOT NULL DEFAULT 1,
  reminder_due_enabled TINYINT(1) NOT NULL DEFAULT 1,
  reminder_overdue_enabled TINYINT(1) NOT NULL DEFAULT 1,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_reminders (
  id VARCHAR(64) PRIMARY KEY,
  post_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  reminder_type ENUM('REMINDER_24H', 'REMINDER_1H', 'DUE_TIME', 'OVERDUE', 'PENDING_APPROVAL') NOT NULL,
  scheduled_for_utc DATETIME NOT NULL,
  status ENUM('PENDING', 'SENT', 'CANCELLED', 'SKIPPED') NOT NULL DEFAULT 'SENT',
  notification_id VARCHAR(64) NULL,
  message TEXT NOT NULL,
  sent_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_post_reminder_instance (post_id, reminder_type, scheduled_for_utc),
  INDEX idx_sr_user_created (user_id, created_at),
  CONSTRAINT fk_sr_post FOREIGN KEY (post_id) REFERENCES social_posts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_scheduler_locks (
  lock_name VARCHAR(64) PRIMARY KEY,
  locked_by VARCHAR(128) NOT NULL,
  locked_until DATETIME NOT NULL,
  last_run_at DATETIME NULL,
  last_result_json TEXT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
