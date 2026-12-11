-- Migration 027: External CRM Sync Foundation (TASK-041 Phase 2B.1)
CREATE TABLE IF NOT EXISTS crm_sync_connections (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  organization_id VARCHAR(64) NULL,
  provider VARCHAR(64) NOT NULL,
  name VARCHAR(160) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
  encrypted_credentials TEXT NOT NULL,
  config_json JSON NULL,
  last_sync_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_crm_sync_conn_user_provider_name (user_id, provider, name),
  INDEX idx_crm_sync_conn_user (user_id),
  INDEX idx_crm_sync_conn_org (organization_id),
  INDEX idx_crm_sync_conn_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS crm_sync_mappings (
  id VARCHAR(64) PRIMARY KEY,
  connection_id VARCHAR(64) NOT NULL,
  entity_type VARCHAR(32) NOT NULL,
  internal_field VARCHAR(128) NOT NULL,
  external_field VARCHAR(128) NOT NULL,
  is_required TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_crm_sync_map_conn_entity_internal (connection_id, entity_type, internal_field),
  INDEX idx_crm_sync_map_conn (connection_id),
  CONSTRAINT fk_crm_sync_map_conn FOREIGN KEY (connection_id) REFERENCES crm_sync_connections(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS crm_sync_logs (
  id VARCHAR(64) PRIMARY KEY,
  connection_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  organization_id VARCHAR(64) NULL,
  entity_type VARCHAR(32) NOT NULL,
  internal_record_id VARCHAR(64) NOT NULL,
  external_record_id VARCHAR(128) NULL,
  direction VARCHAR(16) NOT NULL DEFAULT 'OUTBOUND',
  status VARCHAR(32) NOT NULL,
  error_message TEXT NULL,
  idempotency_key VARCHAR(128) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_crm_sync_log_idem (connection_id, idempotency_key),
  INDEX idx_crm_sync_log_conn (connection_id),
  INDEX idx_crm_sync_log_user (user_id),
  INDEX idx_crm_sync_log_org (organization_id),
  INDEX idx_crm_sync_log_status (status),
  CONSTRAINT fk_crm_sync_log_conn FOREIGN KEY (connection_id) REFERENCES crm_sync_connections(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
