-- Migration 025: Business Team & Access RBAC + Organization Settings (TASK-042)
CREATE TABLE IF NOT EXISTS organizations (
  id VARCHAR(64) PRIMARY KEY,
  owner_user_id VARCHAR(64) NOT NULL,
  name VARCHAR(160) NOT NULL,
  logo_url VARCHAR(512) NULL,
  contact_email VARCHAR(160) NULL,
  contact_phone VARCHAR(64) NULL,
  address TEXT NULL,
  website VARCHAR(255) NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  date_format VARCHAR(32) NOT NULL DEFAULT 'YYYY-MM-DD',
  locale VARCHAR(32) NOT NULL DEFAULT 'en-US',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_org_owner (owner_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS organization_members (
  id VARCHAR(64) PRIMARY KEY,
  organization_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NULL,
  email VARCHAR(160) NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'VIEWER',
  status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  invited_by VARCHAR(64) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_org_member_email (organization_id, email),
  INDEX idx_org_members_org (organization_id),
  INDEX idx_org_members_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
