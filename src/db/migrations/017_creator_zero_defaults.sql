-- Migration 017: Reset creator_profiles default financial columns to 0.00 / 0
-- Fixes schema-level demo defaults (4260.00 / 850.00 / 1420) without altering existing rows.

ALTER TABLE creator_profiles
  MODIFY COLUMN is_verified TINYINT(1) DEFAULT 0,
  MODIFY COLUMN total_earnings DECIMAL(10,2) DEFAULT 0.00,
  MODIFY COLUMN pending_balance DECIMAL(10,2) DEFAULT 0.00,
  MODIFY COLUMN followers_count INT DEFAULT 0;
