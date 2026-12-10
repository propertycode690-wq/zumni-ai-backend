-- Migration 012: Real Social Media OAuth Token Storage & CSRF State Table
-- Preserves all existing social_accounts records while adding encrypted token & profile columns.

ALTER TABLE social_accounts
  ADD COLUMN platform_account_id VARCHAR(128) NULL AFTER platform,
  ADD COLUMN profile_url VARCHAR(500) NULL AFTER avatar_url,
  ADD COLUMN access_token_encrypted TEXT NULL AFTER oauth_connected,
  ADD COLUMN refresh_token_encrypted TEXT NULL AFTER access_token_encrypted,
  ADD COLUMN token_expires_at DATETIME NULL AFTER refresh_token_encrypted,
  ADD COLUMN scopes TEXT NULL AFTER token_expires_at,
  ADD COLUMN last_synced_at DATETIME NULL AFTER connected_at,
  ADD COLUMN last_error VARCHAR(500) NULL AFTER last_synced_at;

CREATE TABLE IF NOT EXISTS social_oauth_states (
  state VARCHAR(128) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  platform VARCHAR(32) NOT NULL,
  code_verifier VARCHAR(128) NULL,
  redirect_after VARCHAR(500) NULL,
  expires_at DATETIME NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_oauth_state_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
