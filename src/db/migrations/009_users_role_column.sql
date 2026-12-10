-- Migration 009: Authoritative User Role Column
-- Adds users.role ENUM('USER', 'ADMIN', 'SUPER_ADMIN') and safely backfills verified privileged accounts.

ALTER TABLE users
  ADD COLUMN role ENUM('USER', 'ADMIN', 'SUPER_ADMIN') NOT NULL DEFAULT 'USER' AFTER plan_badge;

UPDATE users
SET role = 'SUPER_ADMIN'
WHERE plan_badge = 'Super Admin' OR email = 'superadmin@zunme.ai';

UPDATE users
SET role = 'ADMIN'
WHERE (plan_badge = 'Admin' OR email = 'admin@zunme.ai')
  AND role = 'USER';
