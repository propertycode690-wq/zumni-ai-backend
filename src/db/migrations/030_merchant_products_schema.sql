-- 030_merchant_products_schema.sql
-- Merchant Zone persistent product catalog scoped per merchant_profiles / user_id
-- Numbered 030 to reserve 028 & 029 for Social Publishing migrations (REM-01).

CREATE TABLE IF NOT EXISTS merchant_products (
  id VARCHAR(64) PRIMARY KEY,
  merchant_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  sku VARCHAR(64) NOT NULL,
  title VARCHAR(255) NOT NULL,
  category VARCHAR(64) NOT NULL DEFAULT 'AI Content',
  price DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  inventory INT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE_ORGANIC',
  views INT NOT NULL DEFAULT 0,
  sales INT NOT NULL DEFAULT 0,
  image_url TEXT NULL,
  description TEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_merchant_products_merchant (merchant_id),
  INDEX idx_merchant_products_user (user_id),
  INDEX idx_merchant_products_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
