-- 005_orders_table.sql
-- Migration 5: Orders header table (3NF), one row per order.
-- NOTE: this file was missing from the earlier steps' migration folder even
-- though 007 lists it as applied. It is included here, idempotently, so a fresh
-- database can be built end to end. Every order belongs to one company (org_id).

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

CREATE INDEX IF NOT EXISTS idx_orders_org_date ON orders (org_id, order_date);
