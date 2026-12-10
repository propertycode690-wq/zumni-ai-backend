-- Migration 011: Social Posts Media & Attachment Linking
-- Adds attachment_id, media_url, and media_type to social_posts while preserving existing records.

ALTER TABLE social_posts
  ADD COLUMN attachment_id VARCHAR(64) NULL AFTER has_media,
  ADD COLUMN media_url VARCHAR(500) NULL AFTER attachment_id,
  ADD COLUMN media_type VARCHAR(32) NULL AFTER media_url,
  ADD INDEX idx_social_posts_attachment (attachment_id);
