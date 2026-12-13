-- Step 21: Stockroom Inventory. Products already exist (migration 003). This
-- adds suppliers, stock levels, stock movements and purchase orders, in 3NF,
-- every table keyed by company and under forced row-level security.
--
--   suppliers             who a company buys from (lead time, terms).
--   stock_levels          one row per stocked product: on hand, when to
--                         reorder, how many to order, from whom, at what cost.
--   stock_movements       every change to on hand, with its reason (the
--                         history; on_hand is kept in step with it in one
--                         transaction).
--   purchase_orders       draft -> approved -> received (or cancelled).
--   purchase_order_lines  the products on an order, at the cost when ordered.
-- Additive: no existing table or row changes. The demo company gets sample
-- suppliers and stock, so later companies can copy them (npm run db:seed).

CREATE TABLE IF NOT EXISTS suppliers (
    org_id         TEXT    NOT NULL,
    supplier_id    BIGINT  NOT NULL CHECK (supplier_id > 0),
    name           TEXT    NOT NULL CHECK (btrim(name) <> '' AND length(name) <= 200),
    email          TEXT    CHECK (email IS NULL OR (length(email) <= 254 AND email LIKE '%_@_%')),
    lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
    terms          TEXT    CHECK (terms IS NULL OR length(terms) <= 500),
    PRIMARY KEY (org_id, supplier_id),
    UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS stock_levels (
    org_id        TEXT           NOT NULL,
    sku           TEXT           NOT NULL,
    on_hand       INTEGER        NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
    reorder_point INTEGER        NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
    reorder_qty   INTEGER        NOT NULL DEFAULT 1 CHECK (reorder_qty BETWEEN 1 AND 100000),
    supplier_id   BIGINT         NOT NULL,
    unit_cost     NUMERIC(10, 2) NOT NULL CHECK (unit_cost >= 0),
    updated_at    TIMESTAMPTZ    NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, sku),
    FOREIGN KEY (org_id, sku) REFERENCES products (org_id, sku),
    FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS stock_movements (
    org_id      TEXT        NOT NULL,
    movement_id BIGINT      GENERATED ALWAYS AS IDENTITY,
    sku         TEXT        NOT NULL,
    delta       INTEGER     NOT NULL CHECK (delta <> 0 AND delta BETWEEN -100000 AND 100000),
    reason      TEXT        NOT NULL CHECK (reason IN ('received', 'sold', 'count_adjustment', 'damaged', 'returned', 'po_received')),
    note        TEXT        CHECK (note IS NULL OR length(note) <= 200),
    po_number   TEXT,
    user_id     TEXT        NOT NULL CHECK (btrim(user_id) <> '' AND length(user_id) <= 200),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, movement_id),
    FOREIGN KEY (org_id, sku) REFERENCES stock_levels (org_id, sku)
);
CREATE INDEX IF NOT EXISTS stock_movements_recent_idx ON stock_movements (org_id, sku, created_at DESC);

CREATE TABLE IF NOT EXISTS purchase_orders (
    org_id       TEXT        NOT NULL,
    po_number    TEXT        NOT NULL CHECK (po_number ~ '^PO-[0-9A-F]{10}$'),
    supplier_id  BIGINT      NOT NULL,
    status       TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'received', 'cancelled')),
    notes        TEXT        CHECK (notes IS NULL OR length(notes) <= 500),
    created_by   TEXT        NOT NULL CHECK (btrim(created_by) <> '' AND length(created_by) <= 200),
    approved_by  TEXT        CHECK (approved_by IS NULL OR length(approved_by) <= 200),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_at  TIMESTAMPTZ,
    received_at  TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    PRIMARY KEY (org_id, po_number),
    FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX IF NOT EXISTS purchase_orders_open_idx ON purchase_orders (org_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
    org_id    TEXT           NOT NULL,
    po_number TEXT           NOT NULL,
    sku       TEXT           NOT NULL,
    quantity  INTEGER        NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
    unit_cost NUMERIC(10, 2) NOT NULL CHECK (unit_cost >= 0),
    PRIMARY KEY (org_id, po_number, sku),
    FOREIGN KEY (org_id, po_number) REFERENCES purchase_orders (org_id, po_number),
    FOREIGN KEY (org_id, sku) REFERENCES stock_levels (org_id, sku)
);

DO $$
DECLARE t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['suppliers', 'stock_levels', 'stock_movements', 'purchase_orders', 'purchase_order_lines'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = 'tenant_isolation') THEN
            EXECUTE format('CREATE POLICY tenant_isolation ON public.%I FOR ALL TO PUBLIC
                                USING (org_id = current_setting(''app.tenant_id'', true))
                                WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
        END IF;
    END LOOP;
END $$;

-- Least privilege: suppliers are read-only to the tools; stock changes only
-- its count; an order changes only its status and who and when.
GRANT SELECT ON public.suppliers TO step08_connector;
GRANT SELECT ON public.stock_levels TO step08_connector;
GRANT UPDATE (on_hand, updated_at) ON public.stock_levels TO step08_connector;
GRANT SELECT, INSERT ON public.stock_movements TO step08_connector;
GRANT SELECT, INSERT ON public.purchase_orders TO step08_connector;
GRANT UPDATE (status, approved_by, approved_at, received_at, cancelled_at) ON public.purchase_orders TO step08_connector;
GRANT SELECT, INSERT ON public.purchase_order_lines TO step08_connector;
REVOKE TRUNCATE ON public.suppliers, public.stock_levels, public.stock_movements, public.purchase_orders, public.purchase_order_lines
    FROM PUBLIC, step08_connector, CURRENT_USER;

-- Sample data for the demo company: two suppliers, and stock for every one of
-- its products (some deliberately at or below the reorder point).
INSERT INTO suppliers (org_id, supplier_id, name, email, lead_time_days, terms) VALUES
    ('demo-org', 1, 'Northwind Components', 'orders@northwind.example', 5, 'Net 30. Free delivery over $500.'),
    ('demo-org', 2, 'Harbor Tools Ltd', 'sales@harbortools.example', 10, 'Net 45. Returns within 14 days, unopened.')
ON CONFLICT DO NOTHING;

INSERT INTO stock_levels (org_id, sku, on_hand, reorder_point, reorder_qty, supplier_id, unit_cost)
SELECT p.org_id, p.sku,
       (abs(hashtext(p.sku)) % 60),
       20,
       50,
       CASE WHEN c.name = 'Tools' THEN 2 ELSE 1 END,
       round(p.catalog_price * 0.6, 2)
FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = 'demo-org'
ON CONFLICT DO NOTHING;
