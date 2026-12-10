-- Migration 013: Manual Social Channel Linking Fields
-- Adds optional description column to social_accounts while preserving all existing records.

ALTER TABLE social_accounts
  ADD COLUMN description VARCHAR(500) NULL AFTER profile_url;
