-- 013_order_imports.sql
-- Migration 13: Track background order imports and their per-row outcomes.
-- An import is created by bulk_import_orders and processed asynchronously by the
-- queue consumer. import_rows keyed by (org_id, import_id, row_number) makes a
-- retried message idempotent: the row is written at most once and its outcome is
-- recorded, so re-delivery changes nothing.

CREATE TABLE IF NOT EXISTS imports (
    org_id TEXT NOT NULL,
    import_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | refused | failed
    total_rows INTEGER NOT NULL DEFAULT 0,
    done_rows INTEGER NOT NULL DEFAULT 0,
    failed_rows INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS import_rows (
    org_id TEXT NOT NULL,
    import_id TEXT NOT NULL,
    row_number INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', -- pending | done | failed
    reason TEXT,
    order_id TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, import_id, row_number)
);

-- Row-level security, same pattern as every other business table.
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY imports_tenant_isolation ON imports
    FOR ALL
    TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY import_rows_tenant_isolation ON import_rows
    FOR ALL
    TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector role must not bypass RLS.
GRANT SELECT, INSERT, UPDATE, DELETE ON imports TO mcp_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON import_rows TO mcp_connector;
REVOKE TRUNCATE ON imports FROM mcp_connector;
REVOKE TRUNCATE ON import_rows FROM mcp_connector;
