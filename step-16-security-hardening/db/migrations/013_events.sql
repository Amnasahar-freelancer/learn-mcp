-- 013_events.sql (step 15)
-- Business events for the MCP Events extension (io.modelcontextprotocol/events):
-- order.created and sales.threshold_reached.
--
-- The transactional outbox pattern: the tool that changes data (create_order,
-- submit_draft) writes its event here IN THE SAME TRANSACTION as the change.
--   * a rolled-back order leaves no event behind;
--   * a committed order always has its event, even if sending it to the
--     queue fails afterwards (list_recent_events re-sends stale ones).
--
-- Publishing: the queue consumer gives each event its place in the company's
-- stream (published_seq, 1, 2, 3 ... per company) and the time it was published.
-- events/poll and list_recent_events only ever show published events, in
-- published_seq order, so a client's cursor never skips one. The consumer
-- takes a per-company advisory lock first, so two publishers never interleave.
--
-- Duplicates: event_id is stable, so a client that sees it twice ignores the
-- copy. A second delivery of the same queue message changes nothing, because
-- only rows with published_seq IS NULL are published. dedupe_key makes
-- sales.threshold_reached fire at most once per company per month, even when
-- two orders cross the threshold at the same moment.
--
-- Additive only: one new table. Existing tables and rows are not changed.
-- Same forced row-level security as every other business table.

CREATE TABLE IF NOT EXISTS event_outbox (
    org_id        TEXT        NOT NULL,
    -- Insertion order within the outbox (not shown to clients).
    seq           BIGINT      GENERATED ALWAYS AS IDENTITY,
    event_id      TEXT        NOT NULL CHECK (event_id ~ '^evt-[0-9a-f]{24}$'),
    name          TEXT        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
    data          JSONB       NOT NULL,
    dedupe_key    TEXT        CHECK (dedupe_key IS NULL OR length(dedupe_key) <= 120),
    -- The tenant envelope of the request that caused the event.
    user_id       TEXT        NOT NULL CHECK (btrim(user_id) <> '' AND length(user_id) <= 200),
    request_id    TEXT        NOT NULL CHECK (btrim(request_id) <> '' AND length(request_id) <= 100),
    occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_seq BIGINT      CHECK (published_seq IS NULL OR published_seq >= 1),
    published_at  TIMESTAMPTZ,
    PRIMARY KEY (org_id, event_id),
    UNIQUE (org_id, dedupe_key),
    UNIQUE (org_id, published_seq),
    CHECK ((published_seq IS NULL) = (published_at IS NULL))
);

CREATE INDEX IF NOT EXISTS event_outbox_unpublished_idx ON event_outbox (org_id, seq) WHERE published_seq IS NULL;

DO $$
BEGIN
    EXECUTE 'ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY';
    EXECUTE 'ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY';
    IF NOT EXISTS (SELECT 1 FROM pg_policies
                   WHERE schemaname = 'public' AND tablename = 'event_outbox' AND policyname = 'tenant_isolation') THEN
        EXECUTE 'CREATE POLICY tenant_isolation ON public.event_outbox FOR ALL TO PUBLIC
                     USING (org_id = current_setting(''app.tenant_id'', true))
                     WITH CHECK (org_id = current_setting(''app.tenant_id'', true))';
    END IF;
END $$;

-- Least privilege for the connector role: read and record events, and set
-- only the two publishing columns. An event is never edited or removed.
GRANT SELECT, INSERT ON public.event_outbox TO step08_connector;
GRANT UPDATE (published_seq, published_at) ON public.event_outbox TO step08_connector;
REVOKE TRUNCATE ON public.event_outbox FROM PUBLIC, step08_connector, CURRENT_USER;
