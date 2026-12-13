-- 011_sales_reports.sql (step 13)
-- Year-end sales reports produced by the generate_sales_report Workflow.
--
--   * One row per Workflow run. report_id IS the Workflow instance ID, so a
--     report and its run are found by the same name.
--   * start_sales_report writes the row (status 'queued') before the run
--     starts, so every run always finds its own report and every status
--     check is answered from Neon first: a run of another company is hidden
--     by row-level security before the Workflow is ever asked about it.
--   * The Workflow's steps move it on: running (with the step and how many
--     pages of orders are read), awaiting_approval (with the summary), then
--     published, refused (someone lost the right), expired (nobody approved
--     in time) or failed (a step ran out of retries).
--
-- Idempotent steps: every UPDATE the Workflow makes sets the same values when
-- a step runs twice, and the final ones are guarded by the current status
-- (WHERE status = 'awaiting_approval'), so a retried publish changes nothing.
--
-- Additive only: one new table. Existing tables and rows are not changed.

CREATE TABLE IF NOT EXISTS sales_reports (
    org_id        TEXT        NOT NULL,
    report_id     TEXT        NOT NULL CHECK (report_id ~ '^rpt-[0-9a-f]{12}$'),
    user_id       TEXT        NOT NULL CHECK (btrim(user_id) <> '' AND length(user_id) <= 200),
    year          INTEGER     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
    status        TEXT        NOT NULL DEFAULT 'queued'
                              CHECK (status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
    current_step  TEXT        CHECK (current_step IS NULL OR length(current_step) <= 100),
    pages_done    INTEGER     NOT NULL DEFAULT 0 CHECK (pages_done >= 0),
    pages_total   INTEGER     CHECK (pages_total IS NULL OR pages_total >= 0),
    summary       JSONB,
    approved_by   TEXT        CHECK (approved_by IS NULL OR length(approved_by) <= 200),
    approved_at   TIMESTAMPTZ,
    published_at  TIMESTAMPTZ,
    reason        TEXT        CHECK (reason IS NULL OR length(reason) <= 500),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, report_id),
    -- A published report always says who approved it and when.
    CHECK (status <> 'published' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND published_at IS NOT NULL AND summary IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS sales_reports_recent_idx ON sales_reports (org_id, created_at DESC);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE schemaname = 'public' AND tablename = 'sales_reports' AND policyname = 'tenant_isolation') THEN
        CREATE POLICY tenant_isolation ON public.sales_reports FOR ALL TO PUBLIC
            USING (org_id = current_setting('app.tenant_id', true))
            WITH CHECK (org_id = current_setting('app.tenant_id', true));
    END IF;
END $$;

-- Least privilege for the connector role (the Worker and its Workflow,
-- through Hyperdrive): read, create, and change only the progress and
-- outcome columns. Never the company, the owner, the year or the report ID;
-- no DELETE and no TRUNCATE.
GRANT SELECT, INSERT ON public.sales_reports TO step08_connector;
GRANT UPDATE (status, current_step, pages_done, pages_total, summary, approved_by, approved_at, published_at, reason, updated_at)
    ON public.sales_reports TO step08_connector;
REVOKE TRUNCATE ON public.sales_reports FROM PUBLIC, step08_connector, CURRENT_USER;
