-- Migration 019: Notifications Table Schema
-- Promoted from src/db/setupNotifications.js so fresh DB deployments
-- automatically create the notifications table via migrate.js.

CREATE TABLE IF NOT EXISTS notifications (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) DEFAULT NULL,
  role VARCHAR(32) DEFAULT 'ALL',
  title VARCHAR(255) NOT NULL,
  message TEXT NOT NULL,
  category VARCHAR(64) DEFAULT 'General',
  priority ENUM('high', 'normal', 'low') DEFAULT 'normal',
  icon_type VARCHAR(32) DEFAULT 'bell',
  is_read BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_user_id (user_id),
  INDEX idx_role (role),
  INDEX idx_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
