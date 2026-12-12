-- 003_categories_table.sql
-- Migration 3: Extract product categories into their own table.

CREATE TABLE IF NOT EXISTS categories (
    category_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    PRIMARY KEY (org_id, category_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_name ON categories (org_id, name);

-- Migrate: distinct categories from staging.flat_sales products.
-- Product names in the flat table look like "Widget A" where "Widget" is the category.
INSERT INTO categories (category_id, org_id, name)
SELECT DISTINCT
    split_part(products, ' ', 1),
    org_id,
    split_part(products, ' ', 1)
FROM staging.flat_sales
ON CONFLICT (org_id, category_id) DO NOTHING;
