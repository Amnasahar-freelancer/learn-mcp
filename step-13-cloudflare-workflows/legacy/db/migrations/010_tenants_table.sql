-- 010_tenants_table.sql
-- Migration 10: Tenants table with tier (shared | enterprise) and optional
-- dedicated database reference. Every company that signs up gets a row here.
-- Shared-tier companies use the shared database with row-level security.
-- Enterprise companies get their own Neon database behind their own Hyperdrive.

CREATE TABLE IF NOT EXISTS tenants (
    org_id TEXT PRIMARY KEY,
    tier TEXT NOT NULL DEFAULT 'shared',
    name TEXT NOT NULL,
    database_name TEXT,
    hyperdrive_binding TEXT DEFAULT 'HYPERDRIVE',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Seed the demo company as shared tier.
INSERT INTO tenants (org_id, tier, name) VALUES ('demo-org', 'shared', 'Demo Company')
ON CONFLICT (org_id) DO NOTHING;

-- Enterprise company for testing dedicated database routing.
INSERT INTO tenants (org_id, tier, name, database_name, hyperdrive_binding) VALUES ('ent-org', 'enterprise', 'Enterprise Retailer', 'enterprise_retailer_db', 'HYPERDRIVE_ENTERPRISE')
ON CONFLICT (org_id) DO NOTHING;
