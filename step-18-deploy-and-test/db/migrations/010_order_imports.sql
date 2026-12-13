-- 010_order_imports.sql (step 12)
-- Background bulk imports through Cloudflare Queues.
--
--   * imports: one row per bulk_import_orders call, for the company and the
--     user who started it. get_import_status reads it back by import ID.
--   * import_rows: one row per CSV row once it has an outcome: 'done' (the
--     order it became) or 'failed' (and why). Rows still on the queue have no
--     row here yet, so "pending" is total_rows minus the rows recorded.
--
-- Idempotent consumer: the key (org_id, import_id, row_number) means a CSV
-- row can be recorded once only, and the order an imported row becomes has a
-- number made from the import ID and the row number (IMP-<id>-<row>), so a
-- message the queue delivers twice inserts nothing the second time. The order
-- and its import_rows row are written in the same transaction.
--
-- Additive only: two new tables. Existing tables and rows are not changed.
-- Same forced row-level security as every other business table, so an import
-- can only ever be read or written as its own company.

CREATE TABLE IF NOT EXISTS imports (
    org_id      TEXT        NOT NULL,
    import_id   TEXT        NOT NULL CHECK (import_id ~ '^imp-[0-9a-f]{12}$'),
    user_id     TEXT        NOT NULL CHECK (btrim(user_id) <> '' AND length(user_id) <= 200),
    filename    TEXT        CHECK (filename IS NULL OR length(filename) <= 200),
    total_rows  INTEGER     NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
    status      TEXT        NOT NULL DEFAULT 'queued'
                            CHECK (status IN ('queued', 'running', 'finished', 'refused', 'failed')),
    reason      TEXT        CHECK (reason IS NULL OR length(reason) <= 500),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, import_id)
);

CREATE INDEX IF NOT EXISTS imports_user_recent_idx ON imports (org_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS import_rows (
    org_id       TEXT        NOT NULL,
    import_id    TEXT        NOT NULL,
    row_number   INTEGER     NOT NULL CHECK (row_number >= 2),
    status       TEXT        NOT NULL CHECK (status IN ('done', 'failed')),
    order_number TEXT,
    reason       TEXT        CHECK (reason IS NULL OR length(reason) <= 300),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, import_id, row_number),
    FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
    CHECK ((status = 'done' AND order_number IS NOT NULL AND reason IS NULL)
        OR (status = 'failed' AND order_number IS NULL AND reason IS NOT NULL))
);

DO $$
DECLARE
    t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['public.imports', 'public.import_rows'] LOOP
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
        IF NOT EXISTS (SELECT 1 FROM pg_policies
                       WHERE schemaname = 'public' AND tablename = split_part(t, '.', 2)
                         AND policyname = 'tenant_isolation') THEN
            EXECUTE format(
                'CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
                     USING (org_id = current_setting(''app.tenant_id'', true))
                     WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
                t);
        END IF;
    END LOOP;
END $$;

-- Least privilege for the connector role (the Worker, through Hyperdrive):
--   imports:     read, create, and change only the status columns;
--   import_rows: read and create; an outcome is never changed or removed.
-- No DELETE and no TRUNCATE on either table.
GRANT SELECT, INSERT ON public.imports, public.import_rows TO step08_connector;
GRANT UPDATE (status, reason, updated_at) ON public.imports TO step08_connector;
REVOKE TRUNCATE ON public.imports, public.import_rows FROM PUBLIC, step08_connector, CURRENT_USER;
