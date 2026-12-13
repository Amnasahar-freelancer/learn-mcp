-- 001_staging_flat_sales.sql
-- Migration 1: Create the staging.flat_sales table with messy spreadsheet data.
-- One row per order line, repeating customer and product details on every row.
-- Some rows intentionally break 1NF (multiple products in one cell).

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
    row_id SERIAL PRIMARY KEY,
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    order_date DATE NOT NULL,
    customer_name TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_city TEXT NOT NULL,
    products TEXT NOT NULL,
    total_amount NUMERIC(10,2) NOT NULL
);

-- Sample messy data: one row per order line, customer + product details repeated.
-- Row 4 has multiple products in one cell (violates 1NF).
-- Rows 1-2 show the same customer in two cities (update anomaly).
INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, products, total_amount) VALUES
('demo-org', 'ORD-1001', '2025-01-15', 'Alice Chen', 'alice@example.com', 'Springfield', 'Widget A', 25.00),
('demo-org', 'ORD-1002', '2025-01-16', 'Bob Diaz', 'bob@example.com', 'Shelbyville', 'Gadget B', 45.00),
('demo-org', 'ORD-1003', '2025-01-17', 'Alice Chen', 'alice@example.com', 'Springfield', 'Widget C', 60.00),
('demo-org', 'ORD-1004', '2025-01-18', 'Carol Lee', 'carol@example.com', 'Capital City', 'Widget A, Gadget B', 70.00),
('demo-org', 'ORD-1005', '2025-02-01', 'Bob Diaz', 'bob@example.com', 'Shelbyville', 'Gadget C', 55.00),
('demo-org', 'ORD-1006', '2025-02-05', 'Alice Chen', 'alice@example.com', 'Springfield', 'Widget A', 25.00),
('demo-org', 'ORD-1007', '2025-02-10', 'Dana Park', 'dana@example.com', 'Springfield', 'Widget C', 60.00),
('demo-org', 'ORD-1008', '2025-02-12', 'Bob Diaz', 'bob@example.com', 'Shelbyville', 'Widget B', 35.00),
('demo-org', 'ORD-1009', '2025-03-01', 'Carol Lee', 'carol@example.com', 'Capital City', 'Gadget A', 40.00),
('demo-org', 'ORD-1010', '2025-03-05', 'Dana Park', 'dana@example.com', 'Springfield', 'Widget A, Gadget C', 80.00);
