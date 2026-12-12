-- 012_company_playbook.sql
-- Migration 12: Add company playbook settings to tenants.
-- The playbook holds per-company targets, terms and sign-off steps used to
-- build each company's company-playbook skill. Stored as plain data, never as
-- model instructions.

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS playbook_targets TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS playbook_terms TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS playbook_signoff TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS playbook_version INTEGER NOT NULL DEFAULT 0;
