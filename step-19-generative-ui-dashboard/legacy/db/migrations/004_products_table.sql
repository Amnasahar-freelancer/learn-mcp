-- 004_products_table.sql
-- Migration 4: Extract products into their own table.
-- Each product has a name, category, and catalog price.

CREATE TABLE IF NOT EXISTS products (
    product_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    category_id TEXT NOT NULL,
    catalog_price NUMERIC(10,2) NOT NULL,
    PRIMARY KEY (org_id, product_id),
    CONSTRAINT fk_products_category
        FOREIGN KEY (org_id, category_id)
        REFERENCES categories (org_id, category_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_name ON products (org_id, name);

-- Migrate: distinct products from staging.flat_sales.
-- Product names look like "Widget A", "Gadget B"; catalog price is derived from total_amount.
INSERT INTO products (product_id, org_id, name, category_id, catalog_price)
SELECT DISTINCT
    products,
    org_id,
    products,
    split_part(products, ' ', 1),
    MIN(total_amount)
FROM staging.flat_sales
GROUP BY org_id, products
ON CONFLICT (org_id, product_id) DO NOTHING;
