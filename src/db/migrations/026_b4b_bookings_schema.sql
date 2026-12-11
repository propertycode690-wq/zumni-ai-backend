-- Migration 026: B4B America Bookings Persistence (TASK-041 Phase 2A)
CREATE TABLE IF NOT EXISTS b4b_bookings (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  organization_id VARCHAR(64) NULL,
  brand_name VARCHAR(160) NOT NULL DEFAULT 'B4B America',
  topic VARCHAR(255) NOT NULL,
  preferred_date VARCHAR(32) NOT NULL,
  preferred_time VARCHAR(32) NOT NULL,
  format VARCHAR(16) NOT NULL DEFAULT 'VIDEO',
  team_size VARCHAR(64) NOT NULL DEFAULT '1-5 members',
  contact_name VARCHAR(160) NOT NULL,
  contact_email VARCHAR(255) NOT NULL,
  contact_phone VARCHAR(64) NULL,
  notes TEXT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'CONFIRMED',
  idempotency_key VARCHAR(128) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_b4b_bookings_idempotency (user_id, idempotency_key),
  INDEX idx_b4b_bookings_user (user_id),
  INDEX idx_b4b_bookings_org (organization_id),
  INDEX idx_b4b_bookings_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
