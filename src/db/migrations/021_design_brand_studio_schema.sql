-- TASK-025: Design Studio & Brand Identity Schema
-- Forward-only migration creating brands, brand_assets, designs, and design_assets

CREATE TABLE IF NOT EXISTS brands (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  brand_name VARCHAR(160) NOT NULL,
  tagline VARCHAR(255) DEFAULT '',
  industry VARCHAR(120) DEFAULT '',
  target_audience TEXT NULL,
  voice_tone VARCHAR(120) DEFAULT '',
  primary_color VARCHAR(32) DEFAULT '#6E56CF',
  secondary_color VARCHAR(32) DEFAULT '#111625',
  accent_color VARCHAR(32) DEFAULT '#38BDF8',
  heading_font VARCHAR(120) DEFAULT 'Inter',
  body_font VARCHAR(120) DEFAULT 'Inter',
  logo_url TEXT NULL,
  guidelines_text LONGTEXT NULL,
  metadata LONGTEXT NULL,
  status VARCHAR(32) DEFAULT 'ACTIVE',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_brands_user (user_id),
  INDEX idx_brands_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS brand_assets (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  brand_id VARCHAR(64) NULL,
  title VARCHAR(255) NOT NULL,
  category VARCHAR(64) NOT NULL,
  asset_url TEXT NULL,
  mime_type VARCHAR(120) NULL,
  file_size INT DEFAULT 0,
  spec_json LONGTEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_brand_assets_user (user_id),
  INDEX idx_brand_assets_brand (brand_id),
  INDEX idx_brand_assets_cat (category),
  CONSTRAINT fk_brand_assets_brand FOREIGN KEY (brand_id) REFERENCES brands(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS designs (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  brand_id VARCHAR(64) NULL,
  brand_name VARCHAR(160) NULL,
  template_id VARCHAR(64) NULL,
  template_name VARCHAR(160) NULL,
  title VARCHAR(255) NOT NULL,
  category VARCHAR(64) DEFAULT 'social',
  width INT NOT NULL DEFAULT 1080,
  height INT NOT NULL DEFAULT 1080,
  aspect_label VARCHAR(64) DEFAULT '1:1',
  thumbnail_url TEXT NULL,
  document_json LONGTEXT NOT NULL,
  tags_json LONGTEXT NULL,
  status VARCHAR(32) DEFAULT 'ACTIVE',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_designs_user (user_id),
  INDEX idx_designs_brand (brand_id),
  INDEX idx_designs_cat (category),
  INDEX idx_designs_updated (updated_at),
  CONSTRAINT fk_designs_brand FOREIGN KEY (brand_id) REFERENCES brands(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS design_assets (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  design_id VARCHAR(64) NULL,
  title VARCHAR(255) NOT NULL,
  asset_url TEXT NOT NULL,
  mime_type VARCHAR(120) NULL,
  file_size INT DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_design_assets_user (user_id),
  INDEX idx_design_assets_design (design_id),
  CONSTRAINT fk_design_assets_design FOREIGN KEY (design_id) REFERENCES designs(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
