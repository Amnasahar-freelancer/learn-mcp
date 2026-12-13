-- 002_customers_table.sql
-- Migration 2: Extract customers into their own table (1NF / 2NF).
-- Each customer lives in one place; orders point to it by key.

CREATE TABLE IF NOT EXISTS customers (
    customer_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    city TEXT NOT NULL,
    PRIMARY KEY (org_id, customer_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_email ON customers (org_id, email);

-- Migrate: distinct customers from staging.flat_sales into customers.
INSERT INTO customers (customer_id, org_id, name, email, city)
SELECT DISTINCT
    customer_name,
    org_id,
    customer_name,
    customer_email,
    customer_city
FROM staging.flat_sales
ON CONFLICT (org_id, customer_id) DO NOTHING;
