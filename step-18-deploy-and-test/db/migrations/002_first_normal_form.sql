-- 002_first_normal_form.sql
-- First normal form (1NF): every cell holds one value, and there are no
-- repeating groups.
--
-- What breaks it in staging.flat_sales: a row such as
--   sku 'GAD-A, TL-01' | quantity '1, 3' | unit_price '40.00, 89.00'
-- packs two order lines into one row. You cannot ask "how many TL-01 did we
-- sell?" with a simple WHERE sku = 'TL-01', and you cannot add up quantities
-- without first taking the cells apart.
--
-- The fix: staging.order_lines, one row per product per order, with real
-- types (NUMERIC price, INTEGER quantity). Its key is (org_id, order_number,
-- sku). It is still in staging because it still repeats customer and product
-- facts on every line; 2NF and 3NF remove those next.

-- Check before moving data: in every packed row, each multi-value cell must
-- hold the same number of values, or the split below would pair the wrong
-- price with the wrong product. Stop the migration if any row disagrees.
DO $$
DECLARE
    bad_rows INTEGER;
BEGIN
    SELECT count(*) INTO bad_rows
    FROM staging.flat_sales
    WHERE cardinality(string_to_array(sku, ',')) <> cardinality(string_to_array(product_name, ','))
       OR cardinality(string_to_array(sku, ',')) <> cardinality(string_to_array(category, ','))
       OR cardinality(string_to_array(sku, ',')) <> cardinality(string_to_array(unit_price, ','))
       OR cardinality(string_to_array(sku, ',')) <> cardinality(string_to_array(quantity, ','));
    IF bad_rows > 0 THEN
        RAISE EXCEPTION '% flat_sales rows have multi-value cells of different lengths', bad_rows;
    END IF;
END $$;

CREATE TABLE staging.order_lines (
    org_id         TEXT NOT NULL,
    order_number   TEXT NOT NULL,
    sku            TEXT NOT NULL,
    order_date     DATE NOT NULL,
    customer_name  TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_city  TEXT NOT NULL,
    product_name   TEXT NOT NULL,
    category       TEXT NOT NULL,
    unit_price     NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
    quantity       INTEGER NOT NULL CHECK (quantity > 0),
    source_row_id  INTEGER NOT NULL,  -- which spreadsheet row this line came from
    PRIMARY KEY (org_id, order_number, sku)
);

-- unnest() with several arrays walks them side by side, so the first SKU is
-- paired with the first name, price and quantity, the second with the second,
-- and so on. Values are trimmed, and emails lower-cased so one person is one
-- email.
INSERT INTO staging.order_lines
    (org_id, order_number, sku, order_date, customer_name, customer_email, customer_city,
     product_name, category, unit_price, quantity, source_row_id)
SELECT
    f.org_id,
    f.order_number,
    trim(item.sku),
    f.order_date,
    trim(f.customer_name),
    lower(trim(f.customer_email)),
    trim(f.customer_city),
    trim(item.product_name),
    trim(item.category),
    trim(item.unit_price)::NUMERIC(10, 2),
    trim(item.quantity)::INTEGER,
    f.row_id
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
    string_to_array(f.sku, ','),
    string_to_array(f.product_name, ','),
    string_to_array(f.category, ','),
    string_to_array(f.unit_price, ','),
    string_to_array(f.quantity, ',')
) AS item(sku, product_name, category, unit_price, quantity);
