-- Step 20: plans and per-company monthly usage, enforced with row-level security.

CREATE TABLE IF NOT EXISTS org_plans (
  org_id TEXT PRIMARY KEY,
  plan TEXT NOT NULL DEFAULT 'free',
  stripe_customer_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT org_plans_plan_check CHECK (plan IN ('free', 'pro', 'business'))
);

CREATE TABLE IF NOT EXISTS org_usage (
  org_id TEXT NOT NULL,
  period TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, period)
);

-- Idempotency ledger for Stripe webhooks (no tenant scoping: keyed by event id).
CREATE TABLE IF NOT EXISTS stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE org_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS org_plans_tenant ON org_plans;
CREATE POLICY org_plans_tenant ON org_plans
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS org_usage_tenant ON org_usage;
CREATE POLICY org_usage_tenant ON org_usage
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
