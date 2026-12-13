-- 016_events.sql
-- Migration 16: Durable business events (order.created, sales.threshold_reached).
-- Events are stored so a client that supports the Events extension can receive
-- them, and so list_recent_events can serve clients that do not. Each event has
-- an ID so a client that receives it twice can ignore the copy. RLS keeps events
-- per company.

CREATE TABLE IF NOT EXISTS events (
    org_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    type TEXT NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS events_org_created_idx ON events (org_id, created_at DESC);

ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;
CREATE POLICY events_tenant_isolation ON events
    FOR ALL
    TO PUBLIC
    USING (org_id = current_setting('app.tenant_id', true))
    WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON events TO mcp_connector;
REVOKE TRUNCATE ON events FROM mcp_connector;
