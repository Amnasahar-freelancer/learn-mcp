-- 014_reports.sql
-- Migration 14: Store year-end sales reports produced by the Workflow.
-- A report is keyed by the Workflow run ID, so a retried step upserts the same
-- row instead of creating a second report. RLS keeps every company's reports
-- private, the same pattern as every other business table.

CREATE TABLE IF NOT EXISTS reports (
    org_id TEXT NOT NULL,
    report_id TEXT NOT NULL, -- the Workflow run ID
    user_id TEXT NOT NULL,
    year INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'running', -- running | awaiting_approval | published | refused | expired | failed
    summary JSONB,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, report_id)
);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY reports_tenant_isolation ON reports
    FOR ALL
    TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON reports TO mcp_connector;
REVOKE TRUNCATE ON reports FROM mcp_connector;
