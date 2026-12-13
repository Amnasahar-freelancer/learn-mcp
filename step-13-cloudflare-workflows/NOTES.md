# Step 13: Durable Jobs with Cloudflare Workflows

Live `/mcp` URL: https://learn-mcp-step-13.amnasahar-best.workers.dev/mcp

> ⚠️ Until this build is deployed (see "Deployment" below), that URL still
> serves the first Step 13 build, now kept in `legacy/`. It has the test-only
> `x-test-auth` login and connects through Step 6's Hyperdrive config.
> Deploying this build replaces it. Never roll back to it.

## What was built

- Builds on Step 12 (Better Auth OAuth with sign-in, consent and company
  pages; row-level security; the tenant router; MCP Apps screens; Skills over
  MCP; per-user state in a Durable Object; background imports on Queues). The
  first Step 13 build was copied from the replaced first Step 12 build and is
  kept in `legacy/` for the record (see TENANCY.md).
- `SalesReportWorkflow` (`src/reports.ts`), bound as `SALES_REPORTS`, Workflow
  name `learn-mcp-step-13-sales-report`. Its steps, each with 3 retries
  (10 s, 20 s, 40 s) and a 1-minute timeout:

  | Step | What it does | Why a retry is safe |
  |------|--------------|---------------------|
  | `check-starter` | re-reads D1: is the starter still a member? Counts the year's orders, marks the report `running` | a count and a status set to the same value |
  | `read-orders-page-1` … `N` | reads 500 orders after the previous page's last one (keyset), adds them up by month, product and customer | a read, plus a progress counter set with `GREATEST` |
  | `save-report` | merges the pages, looks up names, stores the summary, status `awaiting_approval` | only changes a report that is still `running` |
  | `wait-for-approval` | `step.waitForEvent("report-approval", 7 days)`; the run uses no CPU while it waits | (not a step.do) |
  | `publish-report` | re-reads D1 right before writing: approver still an admin, starter still a member. Publishes, or marks it `refused` with the reason | only changes a report that is `awaiting_approval` |

  A step that runs out of retries marks the report `failed` (naming the step);
  a wait that times out marks it `expired`.
- Tools:
  - `start_sales_report` (any member, rate-limited): records the report in
    Neon, starts the run with the tenant envelope as its params, and answers
    at once with the report ID (also the run's instance ID).
  - `get_report_status` (read-only): the step, pages read, the summary once
    ready, and why it stopped. Members see their own reports, admins the
    company's. If Neon says "running" but the run errored, it says `failed`.
  - `approve_report` (admins only): finds the report in Neon as the caller's
    company, then sends the approval event to its run.
- Migration `db/migrations/011_sales_reports.sql`: `sales_reports`, forced
  RLS; the connector role may SELECT/INSERT it and UPDATE only the progress
  and outcome columns.

## Verification (2026-12-12)

- `npm run typecheck` (wrangler types, tsc, tsc -p widgets): clean.
- `npm run test:node`: 17 files, 320 tests pass. `test/reports.test.ts`
  (28 tests) runs the real Workflow class on a stand-in runtime that keeps
  step results, retries, replays and holds events. It covers:
  - paging, and totals matching the tables;
  - replay after a restart (no page read twice), and a retried step;
  - a step out of retries, and a run that errored before Neon could be told;
  - approval, demotion and removal between approval and publish, a forged
    event, and expiry;
  - another company's admin getting "not found" without the Workflow being
    asked.
- Planted bugs: skipping the approver re-check, or the starter check, each
  turns the suite red.
- `npm run build` and `npx wrangler deploy --dry-run`: bundle OK, bindings
  `SALES_REPORTS` (Workflow), `ORDER_IMPORTS` (queue), `USER_STATE`, `DB`
  (learn-mcp-step-13-auth), `SETTINGS`, `AI`. No `HYPERDRIVE` binding yet
  (see "Deployment"): every Neon tool fails closed with
  `database_not_configured` until this step has its own config.
- `npm run test:workers` (the Durable Object in workerd) was not run on this
  machine; Step 12 records why (`workerd.exe` needs the Visual C++
  Redistributable).

### Re-run locally (2026-12-12, nothing deployed or changed in Cloudflare or Neon)

- Fixed two copy-over leftovers: the sign-in, consent and company pages were
  titled "learn-mcp step 11" (now `learn-mcp-step-13`, from `SERVER_NAME` in
  `src/auth.ts`), and TENANCY.md named Step 12's queue as this step's.
- `npm run typecheck`: clean (exit 0).
- `npx vitest run` (node suite): 17 files, **320 / 320 tests pass**
  (reports 28, tools 41, imports 31, tenancy 31, search 28, migrations 25,
  index 21, widgets render 20, companies 19, skills 18, draft flow 14,
  widgets 13, matrix 11, user-state core 10, seed guard 5, naming 3,
  no-backdoor 2).
- Planted bug, checked again: with the approver re-check in `publishReport`
  disabled, "authority at run time: an approver demoted between approval and
  publish does not publish the report" fails (1 failed, 27 passed); the file
  was restored byte for byte afterwards.
- `npm run build`: skills and three widgets built; the generated files are
  byte-identical to the ones already here.
- `npx wrangler deploy --dry-run`: exit 0, 6,246 KiB (1,327 KiB gzipped,
  under the free plan's 3 MiB). Bindings as above; there is no `HYPERDRIVE`
  binding (the block in `wrangler.jsonc` is commented out), so a real deploy
  can't reach any database yet.
- Re-checked later the same day: `npm run typecheck`, `npm run build` and
  `npx wrangler deploy --dry-run` all exit 0 (same size and bindings).
  `vitest.workers.config.ts` now uses the same compatibility date as
  `wrangler.jsonc` (2026-12-12). A git-ignored `.dev.vars` with a fresh
  local-only `BETTER_AUTH_SECRET` and `EMBEDDER=test` is in place for
  `npm run dev`.
- `npx vitest run -c vitest.workers.config.ts`: **could not run**. The pool
  fails to start (`write EOF`); run directly, `workerd.exe` says
  `api-ms-win-crt-environment-l1-1-0.dll` is missing. Install the Microsoft
  Visual C++ Redistributable 2015-2022 (x64) on this PC, then re-run it.
  `npm run dev` (and so the MCP Inspector against local `/mcp`) needs the
  same fix.

## Deployment

Ready: D1 `learn-mcp-step-13-auth` (`199ed354`, empty) and KV
`learn-mcp-step-13-settings` (`3c13e69a`) exist and are in `wrangler.jsonc`.

Also there (checked 2026-12-12): queues `learn-mcp-step-13-order-imports`
and `-dlq`, and the Workflow `learn-mcp-step-13-sales-report` (registered by
the old build). The live Worker is still the old build, version `38bfed4f`
(2026-12-10): `/mcp` answers 401 with `WWW-Authenticate`, and its discovery
documents answer 200.

Prepared (2026-12-12, nothing applied):
- Neon branch `step-13` (`br-weathered-bonus-bi56u9ub`, from `step-12`,
  compute `ep-green-hill-biig2aas`). Step 12's branch is unchanged.
- `.env.owner` (git-ignored) here points at that branch's direct host.
- `npm run db:status -- --target all`: `step08_shared` and `step10_ent` have
  001 to 010 applied; only `011_sales_reports.sql` is pending on both.
- Baseline before 011 (to prove it leaves the data alone): `step08_shared`
  666 orders, 1,049 order lines, 75 customers, 2 imports; `step10_ent` 72
  orders, 114 lines, 8 customers. `step08_connector` has no BYPASSRLS.
- **Applied with approval (2026-12-12):** `011_sales_reports.sql` on the
  `step-13` branch only (`step08_shared` and `step10_ent` on
  `ep-green-hill-biig2aas`). `db:status`: 001 to 011 applied, nothing
  pending. Before/after snapshot of every table: all 13 existing tables
  have identical row counts in both databases (only `schema_migrations`
  went 10 -> 11, its tracking row); new `sales_reports` (0 rows, RLS enabled
  and forced); policies 13 -> 14 (only `sales_reports:tenant_isolation`
  added, none removed; no RLS setting changed on an existing table).
  `step08_connector` on `sales_reports`: SELECT and INSERT, plus UPDATE on
  the 10 progress and outcome columns only.
- D1 `learn-mcp-step-13-auth`: `0000_lame_jubilee.sql` and
  `0001_tenant_registry.sql` pending (`wrangler d1 migrations list --remote`).

Blocked: the account has 10 Hyperdrive configs (Steps 06 to 12, checked
2026-12-12). Cloudflare's limits page gives Workers Free 10 per account
(Paid: 100). No existing config may be deleted or repointed, and the budget
is zero, so the free ways forward are, in order:

- **A. Ask Cloudflare for a higher limit (free, fully within the bootcamp's
  rules, keeps this URL).** The Hyperdrive limits page has a "Request a limit
  increase" form (https://forms.gle/eX6pXvit1wBv77Yw5). It does not promise
  increases for free accounts, so wait for an answer.
- **B. A second, bootcamp-only free Cloudflare account for Step 13 onward
  (free, fully within the rules, new `*.workers.dev` URL).** It gets its own
  D1, KV, queues, Workflow and Hyperdrive configs (room for Steps 13 to 21).
  Steps 00 to 12 stay where they are. Check Cloudflare's terms first.
- **C. Not recommended:** a `DATABASE_URL` secret for the connector role
  instead of Hyperdrive. It works and costs nothing, but it breaks the rule
  that the Worker reaches Neon only through Hyperdrive and holds no
  connection string (Step 6 used it only as a temporary bridge).

Once a slot exists (A) or the new account is logged in (B):

1. (Done: `011_sales_reports.sql` is applied on the `step-13` branch.)
2. `npx wrangler hyperdrive create learn-mcp-step-13-shared ...` (caching
   disabled, the `step-13` branch host above), put its id in
   `wrangler.jsonc` in place of the zeros, then
   `npm run db:configure-hyperdrive -- --target shared` (a new connector
   password on the `step-13` branch only: Neon roles are per branch).
3. `npx wrangler d1 migrations apply learn-mcp-step-13-auth --remote`.
4. `npx wrangler secret put BETTER_AUTH_SECRET` (fresh) and
   `BETTER_AUTH_URL` (`https://learn-mcp-step-13.amnasahar-best.workers.dev`).
5. `npm run deploy`.

## Try it in Claude and ChatGPT

1. "Prepare the 2025 year-end sales report." (`start_sales_report`)
2. "Is my report ready?" until it says it's waiting for approval
   (`get_report_status`).
3. As an admin: "Show me the report, then approve it." (`approve_report`),
   then "Is it published?"

Watch the runs in the Cloudflare dashboard: **Workers & Pages** → **Workflows**
→ `learn-mcp-step-13-sales-report`, where each run shows its steps, attempts
and the wait for the approval event.

## Reflection (in your own words)

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
