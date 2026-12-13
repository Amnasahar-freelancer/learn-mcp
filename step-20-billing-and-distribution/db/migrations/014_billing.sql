-- Step 20: plans and Stripe billing, per company, under forced row-level security.
--
--   company_plans      one row per company that has ever paid: its plan, its
--                      Stripe subscription, and when the plan last changed
--                      (the Stripe event's own time, so an older event that
--                      arrives late can't undo a newer one). No row = free.
--   checkout_sessions  every Checkout session the server created, recorded
--                      against the signed-in company BEFORE the user pays. The
--                      webhook finds the company here, never from metadata.
--   stripe_events      each Stripe event processed once (its ID is the key).
--
-- The webhook arrives with no signed-in user, and nothing in it is trusted
-- until it is checked against these tables. When the server creates a
-- Checkout session it tags it (client_reference_id, and the subscription's
-- metadata) with the company. The webhook uses that tag only to choose which
-- company to look in: it sets the tenant with the usual helper (src/db.ts),
-- and goes ahead only if THAT company has the session (or subscription) on
-- record under row-level security. A wrong or forged tag finds no row and
-- changes nothing. No SECURITY DEFINER function, no bypass. Additive: no existing table or row changes.

CREATE TABLE IF NOT EXISTS company_plans (
    org_id                 TEXT        PRIMARY KEY CHECK (btrim(org_id) <> '' AND length(org_id) <= 200),
    plan                   TEXT        NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'business')),
    stripe_customer_id     TEXT        CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
    stripe_subscription_id TEXT        UNIQUE CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
    plan_event_at          TIMESTAMPTZ,
    -- When the plan last went DOWN (a cancellation): queued work started
    -- before it stops at its next run-time check.
    downgraded_at          TIMESTAMPTZ,
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS checkout_sessions (
    org_id       TEXT        NOT NULL CHECK (btrim(org_id) <> '' AND length(org_id) <= 200),
    session_id   TEXT        PRIMARY KEY CHECK (session_id ~ '^cs_(test|live)_[A-Za-z0-9]{1,250}$'),
    plan         TEXT        NOT NULL CHECK (plan IN ('pro', 'business')),
    created_by   TEXT        NOT NULL CHECK (btrim(created_by) <> '' AND length(created_by) <= 200),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS checkout_sessions_org_idx ON checkout_sessions (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS stripe_events (
    org_id        TEXT        NOT NULL CHECK (btrim(org_id) <> '' AND length(org_id) <= 200),
    event_id      TEXT        PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,250}$'),
    type          TEXT        NOT NULL CHECK (length(type) <= 100),
    event_created TIMESTAMPTZ NOT NULL,
    outcome       TEXT        NOT NULL CHECK (outcome IN ('applied', 'stale', 'ignored')),
    received_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
DECLARE t TEXT;
BEGIN
    FOREACH t IN ARRAY ARRAY['company_plans', 'checkout_sessions', 'stripe_events'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
        IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t AND policyname = 'tenant_isolation') THEN
            EXECUTE format('CREATE POLICY tenant_isolation ON public.%I FOR ALL TO PUBLIC
                                USING (org_id = current_setting(''app.tenant_id'', true))
                                WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
        END IF;
    END LOOP;
END $$;

GRANT SELECT, INSERT ON public.company_plans TO step08_connector;
-- Never its company: only the plan and the Stripe references it tracks.
GRANT UPDATE (plan, stripe_customer_id, stripe_subscription_id, plan_event_at, downgraded_at, updated_at) ON public.company_plans TO step08_connector;
GRANT SELECT, INSERT ON public.checkout_sessions TO step08_connector;
GRANT UPDATE (completed_at) ON public.checkout_sessions TO step08_connector;
GRANT SELECT, INSERT ON public.stripe_events TO step08_connector;
REVOKE TRUNCATE ON public.company_plans, public.checkout_sessions, public.stripe_events FROM PUBLIC, step08_connector, CURRENT_USER;
