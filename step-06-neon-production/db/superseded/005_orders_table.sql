-- 005_orders_table.sql
-- Migration 5: Extract orders into their own table (2NF).
-- An order is one event: who ordered, on what date. Its line items live in
-- order_items (migration 6). Kept separate so order-level facts are stored once.

CREATE TABLE IF NOT EXISTS orders (
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    customer_id TEXT NOT NULL,
    order_date DATE NOT NULL,
    PRIMARY KEY (org_id, order_id),
    CONSTRAINT fk_orders_customer
        FOREIGN KEY (org_id, customer_id)
        REFERENCES customers (org_id, customer_id)
);

-- Migrate: one order per distinct order_id from the staging flat table.
-- customer_id in customers is the customer name (see migration 2).
INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT
    org_id,
    order_id,
    customer_name,
    order_date
FROM staging.flat_sales
ON CONFLICT (org_id, order_id) DO NOTHING;
