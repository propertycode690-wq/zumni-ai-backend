-- Migration 015: Social Media Content Approval & Team Collaboration
-- Extends social_posts and social_campaigns and adds team roles, approval history, comments, and in-app notifications.

ALTER TABLE social_posts
  ADD COLUMN approval_status ENUM('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED') NOT NULL DEFAULT 'DRAFT' AFTER status,
  ADD COLUMN assigned_creator_id VARCHAR(64) NULL AFTER approval_status,
  ADD COLUMN assigned_reviewer_id VARCHAR(64) NULL AFTER assigned_creator_id,
  ADD COLUMN submitted_at TIMESTAMP NULL AFTER assigned_reviewer_id,
  ADD COLUMN reviewed_at TIMESTAMP NULL AFTER submitted_at,
  ADD COLUMN reviewed_by VARCHAR(64) NULL AFTER reviewed_at,
  ADD INDEX idx_social_post_approval (approval_status),
  ADD INDEX idx_social_post_creator (assigned_creator_id),
  ADD INDEX idx_social_post_reviewer (assigned_reviewer_id);

ALTER TABLE social_campaigns
  ADD COLUMN assigned_reviewer_id VARCHAR(64) NULL AFTER status,
  ADD INDEX idx_social_campaigns_reviewer (assigned_reviewer_id);

CREATE TABLE IF NOT EXISTS social_team_members (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  team_role ENUM('CREATOR', 'REVIEWER', 'ADMIN') NOT NULL DEFAULT 'CREATOR',
  assigned_by VARCHAR(64) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_social_team_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_post_approval_history (
  id VARCHAR(64) PRIMARY KEY,
  post_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  actor_name VARCHAR(128) NULL,
  actor_role VARCHAR(32) NOT NULL,
  action VARCHAR(48) NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NULL,
  comment TEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_spah_post (post_id),
  CONSTRAINT fk_spah_post FOREIGN KEY (post_id) REFERENCES social_posts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_post_comments (
  id VARCHAR(64) PRIMARY KEY,
  post_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  user_name VARCHAR(128) NULL,
  user_role VARCHAR(32) NOT NULL,
  comment TEXT NOT NULL,
  decision VARCHAR(32) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_spc_post (post_id),
  CONSTRAINT fk_spc_post FOREIGN KEY (post_id) REFERENCES social_posts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS social_notifications (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  type VARCHAR(48) NOT NULL,
  title VARCHAR(255) NOT NULL,
  message TEXT NOT NULL,
  post_id VARCHAR(64) NULL,
  campaign_id VARCHAR(64) NULL,
  actor_id VARCHAR(64) NULL,
  is_read TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_snotif_user_read (user_id, is_read, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
