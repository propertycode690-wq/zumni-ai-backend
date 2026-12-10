-- Migration 010: Dedicated Video Creation Studio Schema (MP-04)
-- Tables: video_projects, video_assets, video_jobs, video_exports
-- Non-destructive & idempotent: preserves existing library_items and usage_records.
-- Note: Uses utf8mb4_unicode_ci to match users.id collation for foreign keys.

-- 1. Video Projects
CREATE TABLE IF NOT EXISTS video_projects (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  title VARCHAR(200) NOT NULL,
  description TEXT NULL,
  status ENUM('DRAFT', 'ACTIVE', 'PROCESSING', 'READY', 'FAILED', 'ARCHIVED') NOT NULL DEFAULT 'DRAFT',
  active_asset_id VARCHAR(64) NULL,
  edit_config_json LONGTEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_vp_user_updated (user_id, updated_at DESC),
  INDEX idx_vp_status (status),
  INDEX idx_vp_active_asset (active_asset_id),
  CONSTRAINT fk_vp_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Video Assets (Uploaded, Generated, Source Images, Thumbnails, Exported Videos)
CREATE TABLE IF NOT EXISTS video_assets (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(64) NULL,
  library_item_id VARCHAR(64) NULL,
  asset_role ENUM('source_image', 'uploaded_video', 'generated_video', 'exported_video', 'thumbnail') NOT NULL,
  title VARCHAR(255) NOT NULL,
  storage_provider ENUM('local', 'minio') NOT NULL DEFAULT 'local',
  storage_key VARCHAR(500) NOT NULL,
  original_name VARCHAR(255) NULL,
  mime_type VARCHAR(120) NOT NULL,
  file_size BIGINT NOT NULL DEFAULT 0,
  width INT NULL,
  height INT NULL,
  fps DECIMAL(6,2) NULL,
  duration_seconds DECIMAL(10,3) NULL,
  codec VARCHAR(64) NULL,
  metadata_source ENUM('ffprobe', 'engine', 'magic-bytes', 'none') NOT NULL DEFAULT 'none',
  metadata_json LONGTEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_va_user_created (user_id, created_at DESC),
  INDEX idx_va_project_created (project_id, created_at DESC),
  INDEX idx_va_library_item (library_item_id),
  INDEX idx_va_role (asset_role),
  CONSTRAINT fk_va_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_va_project FOREIGN KEY (project_id) REFERENCES video_projects(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Video Generation Jobs (T2V / I2V)
CREATE TABLE IF NOT EXISTS video_jobs (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(64) NULL,
  job_type ENUM('t2v', 'i2v') NOT NULL,
  model_name VARCHAR(128) NOT NULL,
  prompt TEXT NOT NULL,
  negative_prompt TEXT NULL,
  params_json LONGTEXT NULL,
  source_asset_id VARCHAR(64) NULL,
  output_asset_id VARCHAR(64) NULL,
  gateway_job_id VARCHAR(128) NULL,
  status ENUM('queued', 'processing', 'completed', 'failed', 'cancelled') NOT NULL DEFAULT 'queued',
  progress INT NOT NULL DEFAULT 0,
  status_message VARCHAR(255) NULL,
  error_message TEXT NULL,
  started_at TIMESTAMP NULL,
  completed_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_vj_user_created (user_id, created_at DESC),
  INDEX idx_vj_project (project_id),
  INDEX idx_vj_status (status),
  CONSTRAINT fk_vj_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_vj_project FOREIGN KEY (project_id) REFERENCES video_projects(id) ON DELETE CASCADE,
  CONSTRAINT fk_vj_source_asset FOREIGN KEY (source_asset_id) REFERENCES video_assets(id) ON DELETE SET NULL,
  CONSTRAINT fk_vj_output_asset FOREIGN KEY (output_asset_id) REFERENCES video_assets(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Video Exports (FFmpeg Processing & Download Tracking)
CREATE TABLE IF NOT EXISTS video_exports (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  project_id VARCHAR(64) NOT NULL,
  source_asset_id VARCHAR(64) NULL,
  output_asset_id VARCHAR(64) NULL,
  queue_job_id VARCHAR(128) NULL,
  trim_start_sec DECIMAL(10,3) NOT NULL DEFAULT 0.000,
  trim_end_sec DECIMAL(10,3) NULL,
  resolution VARCHAR(16) NOT NULL DEFAULT '480p',
  aspect_ratio VARCHAR(16) NOT NULL DEFAULT '16:9',
  fps INT NOT NULL DEFAULT 24,
  output_format VARCHAR(16) NOT NULL DEFAULT 'mp4',
  status ENUM('pending', 'processing', 'completed', 'failed', 'cancelled') NOT NULL DEFAULT 'pending',
  progress INT NOT NULL DEFAULT 0,
  error_message TEXT NULL,
  download_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  completed_at TIMESTAMP NULL,
  INDEX idx_ve_user_created (user_id, created_at DESC),
  INDEX idx_ve_project_created (project_id, created_at DESC),
  INDEX idx_ve_status (status),
  CONSTRAINT fk_ve_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_ve_project FOREIGN KEY (project_id) REFERENCES video_projects(id) ON DELETE CASCADE,
  CONSTRAINT fk_ve_source_asset FOREIGN KEY (source_asset_id) REFERENCES video_assets(id) ON DELETE SET NULL,
  CONSTRAINT fk_ve_output_asset FOREIGN KEY (output_asset_id) REFERENCES video_assets(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Idempotent Backfill of Existing MP-03 VIDEO Library Items into video_assets
INSERT IGNORE INTO video_assets (
  id,
  user_id,
  project_id,
  library_item_id,
  asset_role,
  title,
  storage_provider,
  storage_key,
  original_name,
  mime_type,
  file_size,
  width,
  height,
  fps,
  duration_seconds,
  codec,
  metadata_source,
  metadata_json,
  created_at
)
SELECT
  CONVERT(li.id USING utf8mb4) COLLATE utf8mb4_unicode_ci,
  CONVERT(li.user_id USING utf8mb4) COLLATE utf8mb4_unicode_ci,
  NULL,
  CONVERT(li.id USING utf8mb4) COLLATE utf8mb4_unicode_ci,
  CASE
    WHEN JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.kind')) = 'generated' THEN 'generated_video'
    ELSE 'uploaded_video'
  END,
  CONVERT(li.title USING utf8mb4) COLLATE utf8mb4_unicode_ci,
  'local',
  CONVERT(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.filename')), li.id) USING utf8mb4) COLLATE utf8mb4_unicode_ci,
  CONVERT(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.filename')) USING utf8mb4) COLLATE utf8mb4_unicode_ci,
  CONVERT(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.mimeType')), 'video/mp4') USING utf8mb4) COLLATE utf8mb4_unicode_ci,
  COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.sizeBytes')) AS UNSIGNED), 0),
  CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.width')), 'null') AS UNSIGNED),
  CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.height')), 'null') AS UNSIGNED),
  CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.fps')), 'null') AS DECIMAL(6,2)),
  CAST(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.durationSeconds')), 'null') AS DECIMAL(10,3)),
  CONVERT(JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.codec')) USING utf8mb4) COLLATE utf8mb4_unicode_ci,
  CASE
    WHEN JSON_EXTRACT(li.source_metadata, '$.width') IS NOT NULL AND JSON_UNQUOTE(JSON_EXTRACT(li.source_metadata, '$.width')) != 'null' THEN 'ffprobe'
    ELSE 'magic-bytes'
  END,
  li.source_metadata,
  li.created_at
FROM library_items li
INNER JOIN users u ON u.id = CONVERT(li.user_id USING utf8mb4) COLLATE utf8mb4_unicode_ci
WHERE li.content_type = 'VIDEO';
