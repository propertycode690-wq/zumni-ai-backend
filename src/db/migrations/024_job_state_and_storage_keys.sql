-- Migration 024: Job State & Shared Storage Keys (TASK-011 Phase 2)
CREATE TABLE IF NOT EXISTS image_jobs (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  prompt TEXT NOT NULL,
  model VARCHAR(128) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
  input_storage_provider VARCHAR(32) NULL,
  input_storage_key VARCHAR(512) NULL,
  output_storage_provider VARCHAR(32) NULL,
  output_storage_key VARCHAR(512) NULL,
  output_url VARCHAR(512) NULL,
  error_message TEXT NULL,
  retry_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  completed_at TIMESTAMP NULL,
  INDEX idx_image_jobs_user (user_id),
  INDEX idx_image_jobs_status (status),
  INDEX idx_image_jobs_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
