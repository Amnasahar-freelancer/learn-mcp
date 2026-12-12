-- 015_tasks.sql
-- Migration 15: Durable task registry that maps an MCP-style task handle to a
-- Workflow run. A task outlives any single request, so its state lives here and
-- in the Workflow, never in the Worker's memory. RLS keeps tasks per company.

CREATE TABLE IF NOT EXISTS tasks (
    org_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    workflow_run_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    year INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'working', -- working | input_required | completed | failed | cancelled
    progress TEXT,
    reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, task_id)
);

ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tasks_tenant_isolation ON tasks
    FOR ALL
    TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON tasks TO mcp_connector;
REVOKE TRUNCATE ON tasks FROM mcp_connector;
