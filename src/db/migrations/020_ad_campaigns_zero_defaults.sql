-- TASK-045: Reset fake ad_campaigns column defaults to 0 without altering existing rows
ALTER TABLE ad_campaigns
  MODIFY COLUMN impressions INT DEFAULT 0,
  MODIFY COLUMN clicks INT DEFAULT 0,
  MODIFY COLUMN spend DECIMAL(10,2) DEFAULT 0.00;
