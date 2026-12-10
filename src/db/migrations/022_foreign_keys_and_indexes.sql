-- Migration 022: Forward-safe Foreign Keys & Indexes for 003, 004, and 006 tables
-- Compatible with MariaDB 10.4+ (IF NOT EXISTS guards prevent duplicate constraint/index errors)

-- Ensure demo seed users exist before adding FKs on existing installations
INSERT IGNORE INTO users (id, name, email) VALUES
('usr_creator', 'Alex Johnson', 'alex.creator@zunme.ai'),
('usr_2', 'Sarah Connor', 'sarah.c@cyberdyne.org'),
('usr_3', 'Marcus Vance', 'marcus@soloventure.io');

-- 003: Knowledge Management indexes
CREATE INDEX IF NOT EXISTS idx_knowledge_docs_software ON knowledge_documents(software_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_versions_software ON knowledge_versions(software_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_evals_software ON knowledge_evaluations(software_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_audit_software ON knowledge_audit_logs(software_id);

-- 004: Software Integration indexes
CREATE INDEX IF NOT EXISTS idx_software_conv_integration ON software_conversations(software_id);
CREATE INDEX IF NOT EXISTS idx_software_audit_integration ON software_integration_audit_logs(software_id);

-- 006: Align collation with users(id) (utf8mb4_unicode_ci) before adding Foreign Keys
ALTER TABLE library_folders CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE library_items CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE pricing_plans CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE user_subscriptions CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE user_quotas CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE usage_records CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE warehouse_templates CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE user_template_deployments CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE creator_profiles CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE creator_submissions CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE creator_payouts CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE support_tickets CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE support_messages CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE seo_projects CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE seo_keywords CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE ad_campaigns CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE ad_creatives CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE social_accounts CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE social_posts CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE store_categories CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE store_products CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE store_orders CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE merchant_profiles CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE merchant_transactions CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE email_accounts CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE email_folders CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
ALTER TABLE email_messages CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 006: Full Platform Schema Foreign Keys
ALTER TABLE library_folders
  ADD CONSTRAINT fk_library_folders_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE library_items
  ADD CONSTRAINT fk_library_items_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_library_items_folder FOREIGN KEY IF NOT EXISTS (folder_id) REFERENCES library_folders(id) ON DELETE SET NULL;

ALTER TABLE user_subscriptions
  ADD CONSTRAINT fk_user_subs_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_user_subs_plan FOREIGN KEY IF NOT EXISTS (plan_id) REFERENCES pricing_plans(id) ON DELETE RESTRICT;

ALTER TABLE user_quotas
  ADD CONSTRAINT fk_user_quotas_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE usage_records
  ADD CONSTRAINT fk_usage_records_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE user_template_deployments
  ADD CONSTRAINT fk_template_deploy_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_template_deploy_tpl FOREIGN KEY IF NOT EXISTS (template_id) REFERENCES warehouse_templates(id) ON DELETE CASCADE;

ALTER TABLE creator_profiles
  ADD CONSTRAINT fk_creator_profiles_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE creator_submissions
  ADD CONSTRAINT fk_creator_subs_user FOREIGN KEY IF NOT EXISTS (creator_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE creator_payouts
  ADD CONSTRAINT fk_creator_payouts_user FOREIGN KEY IF NOT EXISTS (creator_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE support_tickets
  ADD CONSTRAINT fk_support_tickets_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

DELETE FROM support_messages WHERE ticket_id NOT IN (SELECT id FROM support_tickets);

ALTER TABLE support_messages
  ADD CONSTRAINT fk_support_messages_ticket FOREIGN KEY IF NOT EXISTS (ticket_id) REFERENCES support_tickets(id) ON DELETE CASCADE;

ALTER TABLE seo_projects
  ADD CONSTRAINT fk_seo_projects_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE seo_keywords
  ADD CONSTRAINT fk_seo_keywords_project FOREIGN KEY IF NOT EXISTS (project_id) REFERENCES seo_projects(id) ON DELETE SET NULL;

ALTER TABLE ad_campaigns
  ADD CONSTRAINT fk_ad_campaigns_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE ad_creatives
  ADD CONSTRAINT fk_ad_creatives_campaign FOREIGN KEY IF NOT EXISTS (campaign_id) REFERENCES ad_campaigns(id) ON DELETE CASCADE;

ALTER TABLE social_accounts
  ADD CONSTRAINT fk_social_accounts_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE social_posts
  ADD CONSTRAINT fk_social_posts_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE store_products
  ADD CONSTRAINT fk_store_products_category FOREIGN KEY IF NOT EXISTS (category_id) REFERENCES store_categories(id) ON DELETE RESTRICT;

ALTER TABLE store_orders
  ADD CONSTRAINT fk_store_orders_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE merchant_profiles
  ADD CONSTRAINT fk_merchant_profiles_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE merchant_transactions
  ADD CONSTRAINT fk_merchant_tx_profile FOREIGN KEY IF NOT EXISTS (merchant_id) REFERENCES merchant_profiles(id) ON DELETE CASCADE;

ALTER TABLE email_accounts
  ADD CONSTRAINT fk_email_accounts_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE email_folders
  ADD CONSTRAINT fk_email_folders_account FOREIGN KEY IF NOT EXISTS (account_id) REFERENCES email_accounts(id) ON DELETE CASCADE;

ALTER TABLE email_messages
  ADD CONSTRAINT fk_email_messages_folder FOREIGN KEY IF NOT EXISTS (folder_id) REFERENCES email_folders(id) ON DELETE CASCADE,
  ADD CONSTRAINT fk_email_messages_user FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;
