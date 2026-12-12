-- 007_migration_tracking_and_seed.sql
-- Migration 7: Create migration tracking table and seed demo data.
-- Every later step runs migrations against every tenant database.

CREATE TABLE IF NOT EXISTS _migrations (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Record which migrations have run.
INSERT INTO _migrations (name) VALUES
('001_staging_flat_sales'),
('002_customers_table'),
('003_categories_table'),
('004_products_table'),
('005_orders_table'),
('006_order_items_table')
ON CONFLICT (name) DO NOTHING;

-- Seed data for the demo company so a signed-in user sees it.
-- (A real deployment would seed per-company data through a seed script.)
