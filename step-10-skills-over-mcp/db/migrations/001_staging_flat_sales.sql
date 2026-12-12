-- 001_staging_flat_sales.sql
-- The starting point: Stockroom's sales history exactly as it arrives, a flat
-- spreadsheet with one row per order line. Every row repeats the customer's
-- name, email and city and the product's name, category and price.
--
-- It is loaded as-is into a separate `staging` schema, owned by the demo
-- company ('demo-org'), so later migrations can normalize it and the
-- compare_designs tool can show what goes wrong with this design.
--
-- Problems planted on purpose (the anomalies this step is about):
--   * Repeating groups: some rows pack several products into one cell, e.g.
--     sku 'GAD-A, TL-01' with quantity '1, 3' (breaks 1NF).
--   * Update anomaly: Bob Diaz moved from Shelbyville to Ogdenville in
--     September, so his older rows still say Shelbyville.
--   * Update anomaly: Carol Lee was typed as 'C. Lee' on some rows.
--   * The catalog price of Widget A and Gadget B rose on 1 July, so the same
--     product has two prices across rows.
--   * Delete anomaly: Hana Ito has a single order; deleting that row would
--     delete everything we know about her.
--
-- Cells that may hold several values are TEXT, because that is what a
-- spreadsheet export gives you.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
    row_id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- spreadsheet row number
    org_id         TEXT NOT NULL,
    order_number   TEXT NOT NULL,
    order_date     DATE NOT NULL,
    customer_name  TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_city  TEXT NOT NULL,
    sku            TEXT NOT NULL,  -- one SKU, or several separated by commas
    product_name   TEXT NOT NULL,
    category       TEXT NOT NULL,
    unit_price     TEXT NOT NULL,
    quantity       TEXT NOT NULL,
    line_total     NUMERIC(12, 2) NOT NULL  -- the row's total, as the spreadsheet computed it
);

CREATE INDEX flat_sales_org_idx ON staging.flat_sales (org_id);

INSERT INTO staging.flat_sales
    (org_id, order_number, order_date, customer_name, customer_email, customer_city,
     sku, product_name, category, unit_price, quantity, line_total)
VALUES
('demo-org', 'SO-1001', '2025-01-03', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-B', 'Gadget B', 'Gadgets', '45.00', '4', 180.00),
('demo-org', 'SO-1002', '2025-01-06', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'GAD-A, TL-01', 'Gadget A, Tool Kit', 'Gadgets, Tools', '40.00, 89.00', '1, 3', 307.00),
('demo-org', 'SO-1003', '2025-01-12', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '3', 29.97),
('demo-org', 'SO-1003', '2025-01-12', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-B', 'Widget B', 'Widgets', '18.00', '4', 72.00),
('demo-org', 'SO-1004', '2025-01-14', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-A', 'Widget A', 'Widgets', '12.50', '2', 25.00),
('demo-org', 'SO-1005', '2025-01-19', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'GAD-B', 'Gadget B', 'Gadgets', '45.00', '3', 135.00),
('demo-org', 'SO-1005', '2025-01-19', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '3', 120.00),
('demo-org', 'SO-1006', '2025-01-24', 'C. Lee', 'carol.lee@example.com', 'Capital City', 'TL-01', 'Tool Kit', 'Tools', '89.00', '4', 356.00),
('demo-org', 'SO-1007', '2025-02-02', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'GAD-B', 'Gadget B', 'Gadgets', '45.00', '3', 135.00),
('demo-org', 'SO-1007', '2025-02-02', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '3', 29.97),
('demo-org', 'SO-1008', '2025-02-05', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '1', 55.00),
('demo-org', 'SO-1009', '2025-02-09', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '4', 160.00),
('demo-org', 'SO-1010', '2025-02-16', 'Evan Malik', 'evan.malik@example.com', 'North Haverbrook', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '4', 220.00),
('demo-org', 'SO-1011', '2025-02-19', 'Bob Diaz', 'bob.diaz@example.com', 'Shelbyville', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '4', 39.96),
('demo-org', 'SO-1012', '2025-02-22', 'Bob Diaz', 'bob.diaz@example.com', 'Shelbyville', 'WID-C', 'Widget C', 'Widgets', '24.00', '1', 24.00),
('demo-org', 'SO-1012', '2025-02-22', 'Bob Diaz', 'bob.diaz@example.com', 'Shelbyville', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '4', 220.00),
('demo-org', 'SO-1013', '2025-03-02', 'C. Lee', 'carol.lee@example.com', 'Capital City', 'TL-01', 'Tool Kit', 'Tools', '89.00', '1', 89.00),
('demo-org', 'SO-1013', '2025-03-02', 'C. Lee', 'carol.lee@example.com', 'Capital City', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '1', 9.99),
('demo-org', 'SO-1013', '2025-03-02', 'C. Lee', 'carol.lee@example.com', 'Capital City', 'WID-C', 'Widget C', 'Widgets', '24.00', '1', 24.00),
('demo-org', 'SO-1014', '2025-03-07', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-A, GAD-B', 'Widget A, Gadget B', 'Widgets, Gadgets', '12.50, 45.00', '1, 2', 102.50),
('demo-org', 'SO-1015', '2025-03-11', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '2', 19.98),
('demo-org', 'SO-1016', '2025-03-15', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'GAD-B', 'Gadget B', 'Gadgets', '45.00', '3', 135.00),
('demo-org', 'SO-1016', '2025-03-15', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'WID-C', 'Widget C', 'Widgets', '24.00', '2', 48.00),
('demo-org', 'SO-1017', '2025-03-19', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '1', 9.99),
('demo-org', 'SO-1017', '2025-03-19', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-A', 'Widget A', 'Widgets', '12.50', '2', 25.00),
('demo-org', 'SO-1018', '2025-03-24', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'TL-01', 'Tool Kit', 'Tools', '89.00', '4', 356.00),
('demo-org', 'SO-1019', '2025-04-03', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '3', 29.97),
('demo-org', 'SO-1019', '2025-04-03', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'WID-C', 'Widget C', 'Widgets', '24.00', '3', 72.00),
('demo-org', 'SO-1019', '2025-04-03', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '1', 40.00),
('demo-org', 'SO-1020', '2025-04-07', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '2', 110.00),
('demo-org', 'SO-1021', '2025-04-10', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '2', 110.00),
('demo-org', 'SO-1022', '2025-04-13', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'GAD-B', 'Gadget B', 'Gadgets', '45.00', '4', 180.00),
('demo-org', 'SO-1023', '2025-04-17', 'Evan Malik', 'evan.malik@example.com', 'North Haverbrook', 'WID-B', 'Widget B', 'Widgets', '18.00', '2', 36.00),
('demo-org', 'SO-1023', '2025-04-17', 'Evan Malik', 'evan.malik@example.com', 'North Haverbrook', 'WID-A', 'Widget A', 'Widgets', '12.50', '4', 50.00),
('demo-org', 'SO-1024', '2025-04-21', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'WID-B', 'Widget B', 'Widgets', '18.00', '2', 36.00),
('demo-org', 'SO-1024', '2025-04-21', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'WID-A', 'Widget A', 'Widgets', '12.50', '4', 50.00),
('demo-org', 'SO-1025', '2025-05-01', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '3', 29.97),
('demo-org', 'SO-1025', '2025-05-01', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '2', 80.00),
('demo-org', 'SO-1026', '2025-05-07', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '3', 29.97),
('demo-org', 'SO-1027', '2025-05-12', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-A', 'Widget A', 'Widgets', '12.50', '1', 12.50),
('demo-org', 'SO-1028', '2025-05-14', 'Evan Malik', 'evan.malik@example.com', 'North Haverbrook', 'WID-B', 'Widget B', 'Widgets', '18.00', '1', 18.00),
('demo-org', 'SO-1028', '2025-05-14', 'Evan Malik', 'evan.malik@example.com', 'North Haverbrook', 'GAD-B', 'Gadget B', 'Gadgets', '45.00', '1', 45.00),
('demo-org', 'SO-1029', '2025-05-17', 'Dana Park', 'dana.park@example.com', 'Springfield', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '2', 80.00),
('demo-org', 'SO-1029', '2025-05-17', 'Dana Park', 'dana.park@example.com', 'Springfield', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '2', 19.98),
('demo-org', 'SO-1030', '2025-05-21', 'Bob Diaz', 'bob.diaz@example.com', 'Shelbyville', 'GAD-B', 'Gadget B', 'Gadgets', '45.00', '1', 45.00),
('demo-org', 'SO-1031', '2025-06-02', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'WID-C', 'Widget C', 'Widgets', '24.00', '1', 24.00),
('demo-org', 'SO-1032', '2025-06-07', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '4', 39.96),
('demo-org', 'SO-1033', '2025-06-11', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '1', 9.99),
('demo-org', 'SO-1033', '2025-06-11', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'WID-C', 'Widget C', 'Widgets', '24.00', '4', 96.00),
('demo-org', 'SO-1034', '2025-06-14', 'Hana Ito', 'hana.ito@example.com', 'Ogdenville', 'WID-B', 'Widget B', 'Widgets', '18.00', '1', 18.00),
('demo-org', 'SO-1035', '2025-06-19', 'Bob Diaz', 'bob.diaz@example.com', 'Shelbyville', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '2', 19.98),
('demo-org', 'SO-1035', '2025-06-19', 'Bob Diaz', 'bob.diaz@example.com', 'Shelbyville', 'WID-A', 'Widget A', 'Widgets', '12.50', '2', 25.00),
('demo-org', 'SO-1035', '2025-06-19', 'Bob Diaz', 'bob.diaz@example.com', 'Shelbyville', 'WID-B', 'Widget B', 'Widgets', '18.00', '1', 18.00),
('demo-org', 'SO-1036', '2025-06-23', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'TL-01', 'Tool Kit', 'Tools', '89.00', '4', 356.00),
('demo-org', 'SO-1037', '2025-07-04', 'Bob Diaz', 'bob.diaz@example.com', 'Shelbyville', 'TL-01', 'Tool Kit', 'Tools', '89.00', '4', 356.00),
('demo-org', 'SO-1038', '2025-07-05', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'WID-A', 'Widget A', 'Widgets', '13.75', '4', 55.00),
('demo-org', 'SO-1039', '2025-07-12', 'Evan Malik', 'evan.malik@example.com', 'North Haverbrook', 'WID-C', 'Widget C', 'Widgets', '24.00', '4', 96.00),
('demo-org', 'SO-1040', '2025-07-15', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '2', 80.00),
('demo-org', 'SO-1041', '2025-07-19', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '4', 39.96),
('demo-org', 'SO-1042', '2025-07-23', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-A', 'Widget A', 'Widgets', '13.75', '1', 13.75),
('demo-org', 'SO-1043', '2025-08-03', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-C', 'Widget C', 'Widgets', '24.00', '3', 72.00),
('demo-org', 'SO-1044', '2025-08-08', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'TL-01', 'Tool Kit', 'Tools', '89.00', '3', 267.00),
('demo-org', 'SO-1045', '2025-08-12', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '3', 165.00),
('demo-org', 'SO-1046', '2025-08-13', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'WID-C, ACC-01', 'Widget C, Cable Set', 'Widgets, Accessories', '24.00, 9.99', '3, 1', 81.99),
('demo-org', 'SO-1047', '2025-08-17', 'Dana Park', 'dana.park@example.com', 'Springfield', 'TL-01', 'Tool Kit', 'Tools', '89.00', '4', 356.00),
('demo-org', 'SO-1048', '2025-08-22', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-B', 'Widget B', 'Widgets', '18.00', '4', 72.00),
('demo-org', 'SO-1048', '2025-08-22', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '3', 148.50),
('demo-org', 'SO-1049', '2025-09-01', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '2', 19.98),
('demo-org', 'SO-1050', '2025-09-08', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '2', 110.00),
('demo-org', 'SO-1051', '2025-09-09', 'Bob Diaz', 'bob.diaz@example.com', 'Ogdenville', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '1', 49.50),
('demo-org', 'SO-1051', '2025-09-09', 'Bob Diaz', 'bob.diaz@example.com', 'Ogdenville', 'TL-01', 'Tool Kit', 'Tools', '89.00', '2', 178.00),
('demo-org', 'SO-1052', '2025-09-14', 'Evan Malik', 'evan.malik@example.com', 'North Haverbrook', 'WID-C', 'Widget C', 'Widgets', '24.00', '4', 96.00),
('demo-org', 'SO-1052', '2025-09-14', 'Evan Malik', 'evan.malik@example.com', 'North Haverbrook', 'WID-B', 'Widget B', 'Widgets', '18.00', '1', 18.00),
('demo-org', 'SO-1053', '2025-09-19', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '1', 40.00),
('demo-org', 'SO-1053', '2025-09-19', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-C', 'Widget C', 'Widgets', '24.00', '2', 48.00),
('demo-org', 'SO-1053', '2025-09-19', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '4', 198.00),
('demo-org', 'SO-1054', '2025-09-21', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-B, WID-A, WID-C', 'Gadget B, Widget A, Widget C', 'Gadgets, Widgets, Widgets', '49.50, 13.75, 24.00', '1, 2, 1', 101.00),
('demo-org', 'SO-1055', '2025-10-02', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '1', 49.50),
('demo-org', 'SO-1055', '2025-10-02', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-A', 'Widget A', 'Widgets', '13.75', '2', 27.50),
('demo-org', 'SO-1055', '2025-10-02', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-B', 'Widget B', 'Widgets', '18.00', '2', 36.00),
('demo-org', 'SO-1056', '2025-10-07', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '2', 80.00),
('demo-org', 'SO-1057', '2025-10-09', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '3', 120.00),
('demo-org', 'SO-1057', '2025-10-09', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'WID-A', 'Widget A', 'Widgets', '13.75', '4', 55.00),
('demo-org', 'SO-1058', '2025-10-14', 'Bob Diaz', 'bob.diaz@example.com', 'Ogdenville', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '3', 120.00),
('demo-org', 'SO-1059', '2025-10-19', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '2', 110.00),
('demo-org', 'SO-1059', '2025-10-19', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '4', 160.00),
('demo-org', 'SO-1059', '2025-10-19', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'TL-01', 'Tool Kit', 'Tools', '89.00', '3', 267.00),
('demo-org', 'SO-1060', '2025-10-24', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '2', 110.00),
('demo-org', 'SO-1060', '2025-10-24', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'WID-C', 'Widget C', 'Widgets', '24.00', '2', 48.00),
('demo-org', 'SO-1061', '2025-11-02', 'Bob Diaz', 'bob.diaz@example.com', 'Ogdenville', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '2', 99.00),
('demo-org', 'SO-1062', '2025-11-06', 'Farah Khan', 'farah.khan@example.com', 'Capital City', 'ACC-01, GAD-A', 'Cable Set, Gadget A', 'Accessories, Gadgets', '9.99, 40.00', '1, 1', 49.99),
('demo-org', 'SO-1063', '2025-11-10', 'Bob Diaz', 'bob.diaz@example.com', 'Ogdenville', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '3', 148.50),
('demo-org', 'SO-1064', '2025-11-15', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '1', 9.99),
('demo-org', 'SO-1064', '2025-11-15', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '4', 220.00),
('demo-org', 'SO-1064', '2025-11-15', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'WID-B', 'Widget B', 'Widgets', '18.00', '4', 72.00),
('demo-org', 'SO-1065', '2025-11-17', 'Alice Chen', 'alice.chen@example.com', 'Springfield', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '2', 99.00),
('demo-org', 'SO-1066', '2025-11-22', 'Dana Park', 'dana.park@example.com', 'Springfield', 'TL-01', 'Tool Kit', 'Tools', '89.00', '1', 89.00),
('demo-org', 'SO-1067', '2025-12-04', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '2', 110.00),
('demo-org', 'SO-1067', '2025-12-04', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'WID-A', 'Widget A', 'Widgets', '13.75', '1', 13.75),
('demo-org', 'SO-1068', '2025-12-07', 'Gus Ortega', 'gus.ortega@example.com', 'Shelbyville', 'WID-B', 'Widget B', 'Widgets', '18.00', '4', 72.00),
('demo-org', 'SO-1069', '2025-12-10', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'WID-A', 'Widget A', 'Widgets', '13.75', '2', 27.50),
('demo-org', 'SO-1069', '2025-12-10', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '2', 19.98),
('demo-org', 'SO-1069', '2025-12-10', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '4', 198.00),
('demo-org', 'SO-1070', '2025-12-13', 'Carol Lee', 'carol.lee@example.com', 'Capital City', 'WID-C', 'Widget C', 'Widgets', '24.00', '1', 24.00),
('demo-org', 'SO-1071', '2025-12-18', 'Dana Park', 'dana.park@example.com', 'Springfield', 'GAD-B', 'Gadget B', 'Gadgets', '49.50', '4', 198.00),
('demo-org', 'SO-1072', '2025-12-24', 'Dana Park', 'dana.park@example.com', 'Springfield', 'GAD-C', 'Gadget C', 'Gadgets', '55.00', '4', 220.00),
('demo-org', 'SO-1072', '2025-12-24', 'Dana Park', 'dana.park@example.com', 'Springfield', 'GAD-A', 'Gadget A', 'Gadgets', '40.00', '2', 80.00),
('demo-org', 'SO-1072', '2025-12-24', 'Dana Park', 'dana.park@example.com', 'Springfield', 'ACC-01', 'Cable Set', 'Accessories', '9.99', '2', 19.98);
