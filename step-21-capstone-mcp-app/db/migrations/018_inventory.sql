-- Step 21: Stockroom Inventory. Products already exist (004). This adds suppliers,
-- stock levels, stock movements and purchase orders, normalized to 3NF, all tenant-scoped.

CREATE TABLE IF NOT EXISTS suppliers (
  org_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  name TEXT NOT NULL,
  contact_email TEXT,
  terms_days INTEGER NOT NULL DEFAULT 30,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id),
  CONSTRAINT suppliers_terms_check CHECK (terms_days >= 0)
);

CREATE TABLE IF NOT EXISTS stock_levels (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  on_hand INTEGER NOT NULL DEFAULT 0,
  reorder_point INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  CONSTRAINT stock_levels_on_hand_check CHECK (on_hand >= 0),
  CONSTRAINT stock_levels_reorder_check CHECK (reorder_point >= 0),
  CONSTRAINT fk_stock_levels_product FOREIGN KEY (org_id, product_id)
    REFERENCES products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS stock_movements (
  org_id TEXT NOT NULL,
  movement_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  CONSTRAINT fk_stock_movements_product FOREIGN KEY (org_id, product_id)
    REFERENCES products (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS purchase_orders (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  notes TEXT,
  expected_at DATE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, po_id),
  CONSTRAINT purchase_orders_status_check CHECK (status IN ('draft', 'approved', 'sent', 'received', 'cancelled')),
  CONSTRAINT fk_purchase_orders_supplier FOREIGN KEY (org_id, supplier_id)
    REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_cost NUMERIC(10,2) NOT NULL,
  PRIMARY KEY (org_id, po_id, line_no),
  CONSTRAINT po_lines_quantity_check CHECK (quantity > 0),
  CONSTRAINT fk_po_lines_po FOREIGN KEY (org_id, po_id)
    REFERENCES purchase_orders (org_id, po_id),
  CONSTRAINT fk_po_lines_product FOREIGN KEY (org_id, product_id)
    REFERENCES products (org_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_stock_levels_low ON stock_levels (org_id, on_hand, reorder_point);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_supplier ON purchase_orders (org_id, supplier_id);

ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS suppliers_tenant ON suppliers;
CREATE POLICY suppliers_tenant ON suppliers
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE stock_levels ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_levels FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stock_levels_tenant ON stock_levels;
CREATE POLICY stock_levels_tenant ON stock_levels
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stock_movements_tenant ON stock_movements;
CREATE POLICY stock_movements_tenant ON stock_movements
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS purchase_orders_tenant ON purchase_orders;
CREATE POLICY purchase_orders_tenant ON purchase_orders
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE purchase_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_lines FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS purchase_order_lines_tenant ON purchase_order_lines;
CREATE POLICY purchase_order_lines_tenant ON purchase_order_lines
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
