-- 005_orders_table.sql
-- Migration 5: Extract orders into their own table.
-- An order belongs to one customer and one org.

CREATE TABLE IF NOT EXISTS orders (
    order_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    customer_id TEXT NOT NULL,
    order_date DATE NOT NULL,
    PRIMARY KEY (org_id, order_id),
    CONSTRAINT fk_orders_customer
        FOREIGN KEY (org_id, customer_id)
        REFERENCES customers (org_id, customer_id)
);

-- Migrate: distinct orders from staging.flat_sales.
INSERT INTO orders (order_id, org_id, customer_id, order_date)
SELECT DISTINCT
    order_id,
    org_id,
    customer_name,
    order_date
FROM staging.flat_sales
ON CONFLICT (org_id, order_id) DO NOTHING;
