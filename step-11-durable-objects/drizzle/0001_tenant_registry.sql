-- Step 08 on: one row per company that is NOT on the default plan, plus its
-- per-company settings. A company with no row is a shared-tier company with
-- default settings, so a missing row can never route anyone to another
-- company's database. Only the server owner changes `tier`
-- (npx wrangler d1 execute ... --remote); no tool does.
CREATE TABLE IF NOT EXISTS tenant_registry (
  org_id TEXT PRIMARY KEY NOT NULL,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  currency TEXT NOT NULL DEFAULT 'USD',
  fiscal_year_start INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold REAL NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at INTEGER NOT NULL DEFAULT (cast(unixepoch('subsecond') * 1000 as integer))
);
