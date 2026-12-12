# Step 06 notes: Production data tools on Neon (Hyperdrive, writes, row-level security)

Live `/mcp` URL: https://learn-mcp-step-06.amnasahar-best.workers.dev/mcp

> Status: deployed on 2026-12-11 (code version `37a672ca`; active version `a32ec2d2` after the `DATABASE_URL` secret was deleted) and tested live end to end: OAuth sign-in, every tool through Hyperdrive, a live `create_order`, cross-company isolation and auth failures (see "Deployment" at the end).

## What was built

The step 5 sales server, made ready for paying customers. D1 still holds sign-in data only (Better Auth with the `mcp`, `cimd`, `jwt` and `organization` plugins). Business data lives in Neon, reached **only through Cloudflare Hyperdrive**, as a least-privilege **connector role**, with **row-level security forced on every business table**. The Worker holds no database connection string of its own.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_orders` | The company's orders, newest first, filtered by date range, customer (part of a name, or an exact email) and product SKU. One page at a time (10 by default, 50 at most) with an opaque `nextCursor` | read-only |
| `get_sales_summary` | Totals for a period grouped by `month` (a timeline), `product` or `customer` (top by revenue), plus the period's overall orders, units and revenue | read-only |
| `create_order` | Records an order for an existing customer: an email and up to 20 `{sku, quantity}` items. Prices are copied from the catalog inside the database; the order and its lines are saved in one transaction or not at all | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false` |
| `describe_schema` | Tables, columns, keys and links, and how many rows the caller's company has in each | read-only |
| `answer_business_question` | The ten fixed questions from step 5 | read-only |
| `compare_designs` | Flat spreadsheet vs normalized tables, from step 5 | read-only |
| `list_company_members` | Admin-only member list from D1, from step 4 | read-only |

No tool takes a company, a user, a price or SQL as input (a test fails if one does).

## Architecture

```mermaid
flowchart LR
  C["Claude / ChatGPT"] -- "OAuth 2.1 + Bearer token" --> W["Worker learn-mcp-step-06<br/>/mcp (createMcpHandler)"]
  W -- "sign-in data only" --> D1[("D1<br/>learn-mcp-step-06-auth")]
  W -- "forTenant(): one transaction,<br/>set_config('app.tenant_id', $1, true)" --> H["Hyperdrive<br/>pooling ON, query caching OFF"]
  H -- "as step06_connector<br/>(NOBYPASSRLS)" --> P[("Neon step06_prod<br/>FORCE ROW LEVEL SECURITY")]
  S["npm run db:migrate / db:seed<br/>(owner role, .env.owner)"] -.-> P
  S -.-> DV[("Neon step06_dev")]
  L["npm run dev (wrangler dev)"] -. "local connection string (.env)" .-> DV
```

One tool call, step by step:

```mermaid
sequenceDiagram
  participant M as Model
  participant W as Worker
  participant H as Hyperdrive
  participant P as Postgres (step06_prod)
  M->>W: tools/call list_orders {from, cursor}
  W->>W: requireMcpAuth: verify token; resolveTenant: re-check membership in D1
  W->>H: connect (pooled)
  W->>P: BEGIN READ ONLY
  W->>P: SELECT set_config('app.tenant_id', $1, true)  -- $1 = orgId from the token
  W->>P: fixed SELECT ... WHERE o.org_id = $1 ... LIMIT $8
  Note over P: policy USING (org_id = current_setting('app.tenant_id', true))<br/>filters every row a second time
  W->>P: COMMIT  -- the company setting ends with the transaction
  W-->>M: one page + nextCursor
```

## Hyperdrive and pooling

A Worker is short-lived and runs in many places at once, so if each tool call opened its own connection straight to Neon, a burst of calls would mean a burst of TLS and Postgres handshakes (slow) and could use up Neon's connection limit. Hyperdrive keeps a small **pool of warm connections** near the database and hands one to each request. The Worker still writes `new Client({ connectionString: env.HYPERDRIVE.connectionString })`, but that connection goes to Hyperdrive's pool, not to Neon directly. What pooling changes for the code:

- **Nothing may outlive the transaction.** The next request can get the same server connection, so the company is set with `set_config(..., true)` (local to the transaction), never `SET` or `set_config(..., false)`. A test plants the session-wide version and fails.
- **Query caching is off** (`--caching-disabled`, confirmed with `wrangler hyperdrive get`: `"disabled": true`). Hyperdrive's cache keys a `SELECT` on its text and parameters. Our results also depend on `app.tenant_id`, which is set in a different statement that the cache never sees. Two companies asking the same summary send the same text, so a cache could hand company B the rows it cached for company A (book lesson 19.9). Every query also carries `$1 = org_id`, but caching stays off so safety never rests on that.
- Hyperdrive connects to Neon's **direct** host (not `-pooler`), because it does the pooling itself.

**How to confirm requests go through Hyperdrive:** the Worker has no `DATABASE_URL` secret any more (`wrangler secret list` shows only `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`), so Hyperdrive is its only way to reach Postgres. On Neon, `SELECT usename, count(*) FROM pg_stat_activity WHERE datname = 'step06_prod' GROUP BY 1` shows Hyperdrive's pooled connections as `step06_connector`; after a live call it showed 5. The Cloudflare dashboard (Hyperdrive, `learn-mcp-step-06`, Metrics) shows the queries too.

## Branches and roles

**Environments.** The plan is one Neon branch per step. Without a Neon API key the branch could not be created from here, so step 6 uses **two new databases on the project's branch**, giving the same separation for this step: `step06_dev` (local work, trying migrations first) and `step06_prod` (behind Hyperdrive). They were created fresh and migrated from `db/migrations/`, which rebuilds step 5's schema and demo data exactly. Step 5's `step05` database, the old `neondb` and the earlier `step06` database were not touched. To move to real branches later: create `step-06` from `step-05` in the Neon console, create `dev` from it, point `.env.owner` at them and run `npm run db:migrate`, then `npm run db:configure-hyperdrive`.

**Two roles.**

| Role | Used by | Can | Cannot |
| --- | --- | --- | --- |
| `neondb_owner` (owner) | `db:migrate`, `db:seed`, `db:configure-hyperdrive`, from the git-ignored `.env.owner` | own the tables, run migrations | (on Neon it has BYPASSRLS, so the scripts also filter by `org_id` themselves) |
| `step06_connector` (connector) | the Worker, through Hyperdrive only | `SELECT` the six business tables; `INSERT` into `orders` and `order_items` | create or alter anything, `UPDATE`, `DELETE`, `TRUNCATE`, skip RLS (`NOBYPASSRLS`) |

The connector role is created **in a SQL migration** (`006_connector_role.sql`), not in the Neon console: a role made in the console or API joins `neon_superuser` and gets `BYPASSRLS`, which skips every policy. Checked on Neon: `rolbypassrls = false`, not a member of `neon_superuser`, and `TRUNCATE`, `CREATE TABLE`, `UPDATE` and `ALTER TABLE ... DISABLE ROW LEVEL SECURITY` are all refused. The migration has no password; `npm run db:configure-hyperdrive` generates one, sets it with `ALTER ROLE`, and hands it only to Hyperdrive and to the git-ignored `.env` (the local connection string for `wrangler dev`). It is never printed or committed. Run it again to rotate the password.

## Row-level security (migration 005)

Every table with an `org_id` column (`customers`, `categories`, `products`, `orders`, `order_items`, `staging.flat_sales`, `staging.order_lines`, `staging.orders_2nf`) gets:

```sql
ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <t> FORCE ROW LEVEL SECURITY;      -- applies to the owner too
CREATE POLICY tenant_isolation ON <t> FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))   -- which rows a query may see, update or delete
  WITH CHECK (org_id = current_setting('app.tenant_id', true));  -- which rows it may write
```

- **For all roles**, not only the connector, so a future role can't be left unprotected by accident.
- **Fails closed:** with no company set, `current_setting('app.tenant_id', true)` is NULL (or `''` after an earlier transaction), which equals no `org_id`, so the query sees no rows and can write none.
- **FORCE and the scripts:** FORCE applies the policies to the tables' owner too, so the seed script sets the company per transaction exactly like the Worker (`asTenant` in `scripts/lib/seed.mjs`): it reads the demo rows as `demo-org`, then writes them as the target company. A test runs the seed as an owner-like role without BYPASSRLS. Neon's `neondb_owner` does have BYPASSRLS, so the script's queries also filter on `org_id`.

**`forTenant` (src/tenant.ts)** is the only code that talks to Neon. It connects through Hyperdrive, runs `BEGIN READ ONLY` (read tools) or `BEGIN` (`create_order`), calls `set_config('app.tenant_id', $1, true)` with the company from the verified token **as a parameter**, runs the tool's queries, then commits or rolls back. Every tool uses it, and no tool opens a connection or sets the company itself. A test checks that the first statement after every `BEGIN` is that `set_config`, with the caller's company as its parameter, and that no statement ever has a company in its text.

### The gaps row-level security does not cover (lesson 19.10)

| Gap | What closes it here |
| --- | --- |
| Keys across companies | `org_id` is in every primary and foreign key (step 5), so a row can't point at another company's row |
| "Not found" that tells too much | `create_order` gives the same error for another company's customer or SKU as for one that doesn't exist (tested byte for byte, locally and live) |
| Roles that skip RLS | the connector is `NOBYPASSRLS`, non-superuser; a test and the live check read `rolbypassrls` |
| `SECURITY DEFINER` functions, plain views, materialized views | none exist that the connector can reach; a test queries `pg_proc` and `pg_class` and fails if one appears |
| `TRUNCATE` (RLS doesn't apply to it) | revoked from the connector, `PUBLIC` and the owner on every business table; a test reads the ACLs |
| Caches | Hyperdrive query caching disabled |
| Logs and errors | `forTenant` logs only the error message and Postgres code, never rows or parameters; tools return a generic `database_error` without host, table, constraint or company (tested with a fake host and password in the error) |

## The write tool: create_order

1. Zod checks the input before any connection opens: a valid email; 1 to 20 items; an uppercase SKU pattern; whole quantities 1 to 1000; no repeated SKU; a real calendar date that isn't in the future. Unknown fields such as `unit_price` or `org_id` are ignored.
2. In one `forTenant(..., "write")` transaction: look up the customer by email and the SKUs (both `WHERE org_id = $1`, and RLS on top), raise a clear `customer_not_found` / `product_not_found` (with the missing SKUs and a `nextAction`), insert the order, then insert the lines with `INSERT ... SELECT ... p.catalog_price`. The price is copied from the catalog inside the database at the moment of sale: step 5's "copy on purpose".
3. Any failure rolls back the whole order. A test forces the line insert to fail after the order row exists and shows no order is left behind.

The order number is `SO-YYYYMMDD-XXXXXX` (6 random hex digits).

## List and summary tools

- **Keyset (cursor) pagination:** pages are ordered by `(order_date DESC, order_number DESC)` and the cursor is the last row's pair, base64url-encoded. The next page asks for rows strictly after it, so a new order arriving between pages never shifts or repeats rows (unlike `OFFSET`). The query fetches one extra row to know whether there is a next page. A broken or hand-made cursor gives `invalid_cursor`, or just an empty page: its values are parameters, never SQL.
- **Context budget:** a page is 10 orders by default and 50 at most, one line per order (no line items); a test keeps the default page under 8 KB of JSON. Summaries return 12 groups by default and 50 at most, plus one totals row.
- `get_sales_summary` reuses the same joins as `answer_business_question`; a test checks that by-product and by-customer totals agree with `top_products` and `top_customers`.

## Proving it: the data matrix and the query check (lesson 19.12)

`test/matrix.test.ts` acts as company A against **every tool query** (31 entries: every list, summary, question, comparison, schema count and the `create_order` lookups) and **every business table** (read B's rows, insert a row for B, update and delete B's rows), and expects to find nothing of company B's and to see all of A's own rows. A third part calls every tool through the real MCP handler as B.

Then the planted bugs:

| Planted bug | Data matrix | Query check |
| --- | --- | --- |
| 1. A policy whose `WITH CHECK` is `true` (on `orders`) | **Caught**: "orders: wrote a row for another company" | n/a |
| (A policy with no `WITH CHECK` at all) | Passes, correctly: PostgreSQL then checks new rows with `USING` | n/a |
| 2. A query run outside `forTenant` (no transaction, no company) | **Caught**: A's own rows vanish ("list_orders: own rows missing", ...) because RLS fails closed; nothing of B's leaks | n/a |
| 3. `list_orders` without `org_id` in its `WHERE` | **Not caught**: RLS still hides B's rows, so every answer looks right | **Caught**, twice: (a) the same tool queries run as a `BYPASSRLS` role on the test database show B's orders; (b) a scan of every statement the tools send finds a business statement without `org_id = $1` |

**Which check catches which bug.** The data matrix tests the *database's* guard (policies, `WITH CHECK`, roles) and whether the company was set at all. It cannot see a missing `WHERE org_id` because RLS covers for it. The query check tests the *code's* guard: with RLS taken out of the way (a role that bypasses it), only the query's own filter keeps B out. You need both, because each guard is the backup for the other. Bug 3 is harmless today only because RLS is there, and the first time someone connects as a `BYPASSRLS` role it becomes a leak.

## Migrations and scripts

```
db/migrations/
  001_staging_flat_sales.sql     step 5: the flat spreadsheet
  002_first_normal_form.sql      step 5: 1NF
  003_second_normal_form.sql     step 5: 2NF
  004_third_normal_form.sql      step 5: 3NF
  005_row_level_security.sql     ENABLE + FORCE + tenant_isolation on all 8 tables with org_id
  006_connector_role.sql         step06_connector: NOBYPASSRLS, least privilege, no TRUNCATE for anyone
```

```bash
cp env.owner.example .env.owner          # owner connection strings (git-ignored)
npm run db:migrate                        # development database
npm run db:migrate -- --target prod       # production database
npm run db:status -- --target prod
npm run db:configure-hyperdrive           # connector password -> Hyperdrive (caching off) + .env for wrangler dev
npm run db:seed -- <company-id> --target prod                          # DRY RUN: shows the target, changes nothing
npm run db:seed -- <company-id> --target prod --confirm step06_prod    # really copies (exact database name required)
```

The runner applies each file once, in order, in its own transaction, records a checksum and refuses to run if an applied file was edited. The step 6 version of the older migration files (001 to 009) and the old `src/db.ts` and test are kept in `db/superseded/` for reference only; nothing reads them, so delete them when you have reviewed this step.

## Tests

`npm test`: **98 tests, all passing** (Vitest, Node environment, real Postgres through PGlite, run as the connector role):

- `test/migrations.test.ts` (25): runner, normalized schema and data, RLS enabled and forced with the exact policies, fail-closed, transaction-local company, connector role attributes and exact grants, no schema change, `TRUNCATE`, `UPDATE` or `DELETE`, no `SECURITY DEFINER` function or unsafe view, and the seed script (including as an owner without BYPASSRLS).
- `test/tools.test.ts` (41): every tool through the real MCP handler; pagination, filters, summaries, `create_order` (transaction, price copy, rollback, validation, identical not-found), company isolation, `forTenant` statement order, Hyperdrive-only connection, error hiding.
- `test/matrix.test.ts` (11): the data matrix, the three planted bugs and the query check.
- `test/index.test.ts` (21): sign-in, tokens and HTTP routes, from step 4 and 5.

`npm run typecheck` (`wrangler types` and `tsc`): clean.

**Mutation check.** These changes were each made by hand, the suite run, then reverted. Every one turned tests red:

| Change | Failing tests |
| --- | --- |
| `forTenant` without `set_config` | 27 |
| `set_config(..., false)` (session-wide) | 2 |
| read tools not `READ ONLY` | 1 |
| `org_id` filter removed from one `answer_business_question` query | 2 |
| connector role with `BYPASSRLS` and `UPDATE` | 10 |

`wrangler dev` could not be run on this PC: workerd stops at start-up with Windows error 0xC0000135, a missing DLL, usually fixed by installing the Microsoft Visual C++ Redistributable (x64). The step was tested with the tests above and then live.

## Deployment

Deployed 2026-12-11 as `learn-mcp-step-06`, version `37a672ca-5935-4afe-a8f6-0c68c8950a8f`. Deleting the `DATABASE_URL` secret afterwards made version `a32ec2d2-0561-41ec-9ce0-8f5bcf860fb7` (same code), which serves 100% of traffic; the live checks were run again on it and all passed.

- **Resources (all this step's own):** D1 `learn-mcp-step-06-auth` (auth migration applied, 18 tables); Hyperdrive `learn-mcp-step-06` pointed at `step06_prod` as `step06_connector` with caching disabled; Neon `step06_prod` and `step06_dev` (migrations 001 to 006 applied, nothing pending).
- **Secrets:** a fresh `BETTER_AUTH_SECRET`; `BETTER_AUTH_URL`; the temporary `DATABASE_URL` (an owner connection string) **deleted**, so the Worker reaches Neon only through Hyperdrive.

**Live results** (real HTTP against the deployed Worker, two new test users):

| Check | Result |
| --- | --- |
| `/`, `/sign-in`, `/consent`, discovery metadata | 200; `/nope` 404 |
| `POST /mcp` with no token | 401 with `WWW-Authenticate` naming the protected-resource metadata |
| OAuth: register, sign-up, authorize, consent, token | 201, 200, consent page, callback with code and matching state, token with `aud` = `/mcp` and `org_id` |
| `initialize` (legacy), `server/discover`, `tools/list` | 200; 7 tools, `create_order` the only one not read-only |
| `list_orders` paging | 3 pages of 25/25/22 = 72 orders, all unique; date, customer and SKU filters; bad cursor and impossible date refused |
| `get_sales_summary` | month, product and customer, totals 72 orders, 277 units, $10,225.05; date filter |
| `create_order` | created `SO-20261211-832E49` (WID-A x3 at $13.75, GAD-B x1 at $49.50 = $90.75), at the top of `list_orders` straight away; unknown SKU, unknown customer, future date and quantity 0 refused; a smuggled `unit_price` ignored |
| `describe_schema`, 10 business questions, 4 comparisons, `list_company_members` | all 200 with data |
| SQL in a question, a `run_sql` tool | refused / "Tool run_sql not found" |
| Second company (user B), 24 calls over every tool, including smuggled `org_id` | 0 rows of A's; `create_order` with A's customer identical to a made-up customer |
| No token, garbage token, `org_id` edited, `alg: none`, token in the query string | all 401 |
| Hyperdrive | `pg_stat_activity` on `step06_prod`: 5 connections as `step06_connector`; the orders created live are in user A's company only |

(`compare_designs monthly_revenue` now reports *different* answers for user A. That is correct: the two new orders were recorded in the normalized tables, and the flat spreadsheet is a frozen copy of 2025.)

### Try it in Claude and ChatGPT

Connect `https://learn-mcp-step-06.amnasahar-best.workers.dev/mcp` as a custom connector (claude.ai: Settings, Connectors, Add custom connector; ChatGPT: Settings, Apps and connectors, developer mode, Create). Sign up on the sign-in page, then load the sample data into your new company. The first tool call tells you its ID. Then run `npm run db:seed -- <your-company-id> --target prod --confirm step06_prod` (without `--confirm` it is only a dry run) and try:

- "Show me my most recent orders." Then: "Next page." (pages with `nextCursor`)
- "List Bob Diaz's orders from the second half of 2025."
- "Which orders included ACC-01?"
- "Give me monthly sales for 2025." / "Who were my top 3 customers?" / "Which products sold best between March and June?"
- "Record an order for alice.chen@example.com: 2 of WID-A and 1 of TL-01." Then: "Show me that order in my latest orders."
- "Create an order for zed@acme.test." (should say no such customer)

Screenshots `claude.png` and `chatgpt.png` still have to be taken by you.

## Reflection

What I learned: how to use Hyperdrive for Neon connection pooling, implement cursor pagination, and enforce row-level security in PostgreSQL from Cloudflare Workers.
What was hard: managing transactions with `BEGIN`/`COMMIT`/`ROLLBACK` in the `forTenant` helper.
What I will learn next: multi-tenancy with shared and dedicated database tiers.
