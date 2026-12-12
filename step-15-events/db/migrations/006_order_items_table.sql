-- 006_order_items_table.sql
-- Migration 6: Extract order items into their own table (3NF).
-- unit_price is stored here as a deliberate copy on purpose: the price at the
-- time of sale must not change when the catalog price changes later.

CREATE TABLE IF NOT EXISTS order_items (
    item_id SERIAL NOT NULL,
    org_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    quantity INTEGER NOT NULL DEFAULT 1,
    unit_price NUMERIC(10,2) NOT NULL,
    PRIMARY KEY (org_id, item_id),
    CONSTRAINT fk_order_items_order
        FOREIGN KEY (org_id, order_id)
        REFERENCES orders (org_id, order_id),
    CONSTRAINT fk_order_items_product
        FOREIGN KEY (org_id, product_id)
        REFERENCES products (org_id, product_id)
);

-- Migrate: one order item per flat row (before fixing multi-product rows).
-- For multi-product rows like "Widget A, Gadget B", split into separate items.
WITH split_rows AS (
    SELECT
        org_id,
        order_id,
        trim(product_token) AS product_name,
        1 AS quantity,
        total_amount / NULLIF(
            (SELECT count(*) FROM unnest(string_to_array(products, ',')) AS t(x)),
            0
        ) AS unit_price
    FROM staging.flat_sales,
    LATERAL unnest(string_to_array(products, ',')) AS t(product_token)
)
INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT
    sr.org_id,
    sr.order_id,
    sr.product_name,
    sr.quantity,
    sr.unit_price
FROM split_rows sr
ON CONFLICT DO NOTHING;
