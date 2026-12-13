# Tenancy decision record: Step 16

Step 13 keeps Step 12's tenancy (sign-in, row-level security, the tenant
router, skills, per-user state in a Durable Object, background imports on
Queues) and adds durable year-end sales reports on Cloudflare Workflows. This
record says how a Workflow run stays inside the company of the user who
started it, and how the right to publish is checked when it matters.

The first Step 13 build (kept in `legacy/`) was copied from the first Step 12
build, which had been replaced. It had the same problems: a test-only login in
production code (an `x-test-auth` header carrying the auth secret could
choose any user, company and role), no OAuth server, and Hyperdrive IDs that
belonged to Step 6 and Step 7. This build is Step 12's audited code plus the
Workflow.

## Isolation models compared

| Model | Isolation | Cost | Migrations | Noisy neighbours | Compliance |
|-------|-----------|------|------------|------------------|------------|
| Shared tables + row-level security (RLS) | Good, enforced by the database | Lowest | One run for all companies | One company can slow others | Fine for most |
| Schema per company | Stronger | Medium | One run per schema | Medium | Better |
| Database per company | Strongest | Highest | One run per database | None | Best |

## Decision (unchanged from Step 10)

* **Standard companies: shared tables with forced RLS** in one Neon database, behind `HYPERDRIVE`.
* **Enterprise companies: a dedicated Neon database**, behind `HYPERDRIVE_ENTERPRISE`. It also has RLS and `org_id` on every row.
* The **tenant router** (`bindingForTier` in `src/db.ts`) hides the choice. **No fallback**: no `DATABASE_URL`, no other connection string. A missing binding is an error, never the shared database.
* **Both bindings must point at the Neon `step-21` branch** (a child of `step-20`) as the connector role `step08_connector` (no BYPASSRLS, not superuser), with query caching **disabled**. Until the Step 20 config is created (see NOTES.md), `wrangler.jsonc` holds a placeholder HYPERDRIVE id marked "TO REPLACE" (all zeros), so a deploy fails instead of reaching another step's database.

## One tenant context per request

`resolveTenantContext` (`src/tenant.ts`) builds `{ orgId, userId, role, tier }`:

| Field | Comes from |
|-------|-----------|
| `orgId`, `userId` | the verified access token (signature, expiry, audience checked by Better Auth's `requireMcpAuth`) |
| `role` | D1 `member` table, re-read on every request (never the token) |
| `tier` | D1 `tenant_registry`; no row means `shared` |

It fails closed (401) on: no membership, an unknown role, missing claims, or any D1 error. **There is no test-only login.** `test/no-backdoor.test.ts` scans `src/` for test headers and secret-as-credential checks, and sends `x-test-*` headers with the real secret to `/mcp`, expecting 401 and no database connection.

## Durable Objects and tenancy (step 11)

| Rule | How it is enforced | Checked by |
|------|--------------------|-----------|
| One object per user per company | The name is `tenantObjectName(ctx, "user", ctx.userId)`, i.e. `org:<orgId>:user:<userId>` (`src/user-state-client.ts`) | `test/user-state-naming.test.ts`; `test/draft-flow.test.ts` ("same user ID in two companies"); `test/workers/user-state.test.ts` |
| The name never comes from tool input | `userStateClient(env, auth)` takes only the verified context; no draft tool has a company, user or object field | `test/draft-flow.test.ts` (schema check), `test/tools.test.ts` and `test/tenancy.test.ts` (every tool's properties) |
| The object only speaks its protocol | Commands are checked with a Zod discriminated union; anything else is a 400. The object is reachable only through the `USER_STATE` binding, never from the internet | `test/workers/user-state.test.ts` |
| Drafts become orders in the caller's company only | `submit_draft` calls Step 10's `createOrder` inside `forTenant(..., "write")`: the caller's database, `app.tenant_id` set for that transaction, RLS on every row | `test/draft-flow.test.ts` |
| A draft becomes at most one order | The draft's `draftId` is stored in `orders.source_draft_id`, unique per company (migration 009); a second insert does nothing and the existing order is returned | `test/draft-flow.test.ts` (retry after a failed clear; two submits at once) |
| Rate-limit counts are per user, exact | The count lives in the user's own object, which handles calls in turn | `test/workers/user-state.test.ts` (25 truly simultaneous calls: exactly 20 allowed), `test/draft-flow.test.ts` |
| Writes fail closed | With no `USER_STATE` binding, or if the object can't be reached, every write tool returns `rate_limit_unavailable` and touches nothing | `test/draft-flow.test.ts` |

What is **not** in a Durable Object: orders, customers and products (business records, queried across users under RLS, stay in Neon), and company settings (KV cache in front of D1).

## Queues and tenancy (step 12)

| Rule | How it is enforced | Checked by |
|------|--------------------|-----------|
| Every message carries the tenant envelope | `bulk_import_orders` wraps each batch in `makeEnvelope(auth, requestId)` (`orgId`, `userId`, `requestId`) built from the verified token. The CSV has no company column: an unknown column such as `company` is refused | `test/imports.test.ts` ("records the import, queues the valid rows with the envelope from the token"; "refuses a wrong header") |
| The consumer writes only into the envelope's company | Every write runs through `runAsTenant` with the envelope's company, on that company's own database (tier from D1's `tenant_registry`), with `app.tenant_id` set for the transaction and forced RLS on `imports`, `import_rows`, `orders` and `order_items` | `test/imports.test.ts` ("each company's orders land in that company only"), `test/matrix.test.ts` (both new tables in the table matrix) |
| An import can't write into another company | The consumer locks the import row by `(org_id, import_id)` under RLS and checks its `user_id` equals the envelope's. A message naming another company, or another user, finds nothing and writes nothing | `test/imports.test.ts` ("a message whose envelope names another company writes nothing", "a message naming another user") |
| Authority at run time | Before each message's writes, the consumer re-reads D1: is the envelope's user still a member, and still an admin (only admins import)? If not, the import is marked `refused` with a reason and the rest of its rows are never written. A D1 outage retries the message instead of refusing it | `test/imports.test.ts` ("a user removed mid-import", "a user demoted mid-import", "retries (does not refuse) when D1 can't be read") |
| At-least-once delivery creates no duplicates | A row's order number is `IMP-<import>-<row>`, inserted with `ON CONFLICT DO NOTHING`, and its outcome is keyed `(org_id, import_id, row_number)`; the order and its outcome share one transaction | `test/imports.test.ts` ("the same batch delivered twice (or at once) creates each order once"; "rolls a batch back and retries it") |
| Only your own imports are visible | `get_import_status` filters on the token's company AND user; anyone else's import is "not found" | `test/imports.test.ts` ("get_import_status shows only your own imports") |
| Least privilege | The connector role may `SELECT`/`INSERT` both tables and `UPDATE` only `imports.status`, `reason`, `updated_at`; no `DELETE` or `TRUNCATE` | `test/migrations.test.ts` |
| Queues are never shared with another step | The queue names carry the step number (`learn-mcp-step-12-order-imports` and `-dlq`); the consumer ignores (retries) a batch from any other queue | `test/imports.test.ts` ("leaves messages from an unexpected queue for retry") |

## Workflows and tenancy (step 13)

| Rule | How it is enforced | Checked by |
|------|--------------------|-----------|
| Every run carries the tenant envelope | `start_sales_report` starts the run with params `{ v, kind, envelope, reportId, year }` and nothing else; the envelope is `makeEnvelope(auth, requestId)` from the verified token. The run checks its params again with Zod and does nothing if they are malformed | `test/reports.test.ts` ("starts one run whose params are only the tenant envelope ..."; "does nothing for a run with malformed params") |
| Every step queries only the envelope's company | Each step opens its own `runAsTenant` transaction for the envelope's company, on that company's own database (tier from D1), with `app.tenant_id` set for the transaction and forced RLS on `sales_reports`, `orders`, `order_items`, `products` and `customers`. Every statement also filters on `org_id = $1` | `test/reports.test.ts` ("a report reads only its own company's orders"; "every statement on a business table filters on org_id = $1"), `test/matrix.test.ts` (the new table in the table matrix) |
| Status and approval refuse another company's runs | Both tools find the report in Neon first, as the caller's company. Another company's report is "not found", and the Workflow binding is never called for it | `test/reports.test.ts` ("another company's admin gets 'not found' ... and the Workflow is never asked") |
| Members see their own reports; admins see the company's | `get_report_status` filters on the token's user unless the caller is an admin (admins approve reports) | `test/reports.test.ts` ("members see only their own reports") |
| Only admins approve | `approve_report` refuses a member (403) before anything is sent | `test/reports.test.ts` ("only admins approve") |
| Authority at run time | The `publish-report` step re-reads D1 right before it writes: the approver must still be an admin of the run's company and the starter still a member. If not, the report is marked `refused` with the reason and is not published. The check is inside the same step as the write, so a retry checks again. A D1 outage throws, so the step is retried instead of the report being refused | `test/reports.test.ts` ("an approver demoted between approval and publish"; "a starter removed between approval and publish"; "an approval event for another company is refused") |
| The starter is checked before any work | The `check-starter` step refuses (and reads nothing) if the starter has left the company | `test/reports.test.ts` ("stops before reading anything when the starter has left") |
| Retries and replays create nothing twice | Read steps set progress to the same value; `save-report` and `publish-report` only change a report in the status they expect (`running`, `awaiting_approval`). A finished step is not run again after a restart | `test/reports.test.ts` ("retries a failed step", "after a restart, replays finished steps", "publishing twice changes nothing") |
| Least privilege | The connector role may `SELECT`/`INSERT` `sales_reports` and `UPDATE` only its progress and outcome columns; never its company, owner, year or ID; no `DELETE` or `TRUNCATE` | `test/migrations.test.ts` |
| A Workflow is never shared with another step | Its name carries the step number (`learn-mcp-step-13-sales-report`) | `test/reports.test.ts` ("uses the Workflow name with this step's number") |

The dead-letter consumer writes only failure records (`retries_exhausted`), never business data, so it needs no authority check, but it still runs as the envelope's company under RLS and only for that user's import.

## Data access points and tenant context

| Store | Key or scope | Tenant from |
|-------|--------------|-------------|
| Neon (shared or enterprise) | every row has `org_id`; forced RLS on `app.tenant_id` | the verified token, through `forTenant`/`runAsTenant` |
| D1 | `member`, `organization`, `tenant_registry` rows by `organization_id`/`org_id` | the verified token |
| Workers KV | `org:<orgId>:settings` (`tenantKey`) | the verified token |
| Durable Objects | `org:<orgId>:user:<userId>` (`tenantObjectName`) | the verified token |
| Queue messages | the tenant envelope `{ orgId, userId, requestId }` on every message | the verified token of the call that started the import; re-checked in D1 before each batch is written |
| Workflow runs | the tenant envelope in the run's params; the run's ID is the report ID, found in Neon under RLS first | the verified token of the call that started the report; re-checked in D1 before work starts and right before publishing |

## Migrations

* Neon: `db/migrations/001` to `010` are Step 12's, inherited by the `step-13` branch (created from `step-12`). `011_sales_reports.sql` is new and additive (one new table, its RLS policy and grants; no existing table changes); it must run on **every** tenant database: `npm run db:status -- --target all`, then `npm run db:migrate -- --target all`. The old build's migrations (a different schema) are in `legacy/db/` and must never be applied.
* D1: `drizzle/0000` and `0001` (Better Auth tables and `tenant_registry`) for `learn-mcp-step-13-auth`, which exists but had no tables when checked.
* Workflows: the class name `SalesReportWorkflow` and the Workflow name are part of each run's identity: never rename them while runs are waiting for approval.
* Durable Objects: the `v1` migration (`new_sqlite_classes: ["UserState"]`) is unchanged from Step 11.

## Events and tenancy (step 15)

* **An event belongs to one company.** `event_outbox` has `org_id` on every row, with forced row-level security like every business table. The event is written in the order's own transaction, as the order's company.
* **The envelope travels with it.** Each queue message carries the tenant envelope (`orgId`, `userId`, `requestId`) from the verified token. The consumer re-checks that the company still exists before publishing, and publishes as that company only, so a message naming another company's event IDs changes nothing (row-level security hides those rows).
* **Reading is scoped by the token, never the input.** `events/poll` and `list_recent_events` take no company, user or ID. A cursor is only a position in the caller's own company's stream: a cursor from elsewhere shows nothing of another company.
* **Numbering is per company.** `published_seq` counts 1, 2, 3 within each company, so a cursor reveals nothing about other companies' activity.
* **Payloads carry no personal data.** `order.created` has the customer's name, never their email.
* **Tests:** `test/events.test.ts`, "tenant isolation".
* **Migration:** `db/migrations/013_events.sql` (added in step 15) is additive (one new table, its policy and grants; no existing table or row changes). The `step-21` branch inherits it from `step-20`; check with `npm run db:status -- --target all` that nothing is pending on **every** tenant database, and run `npm run db:migrate -- --target all` if something is.

## Step 20: billing

* **Migration:** `db/migrations/014_billing.sql` is additive: three new tables (`company_plans`, `checkout_sessions`, `stripe_events`), each with `org_id`, forced row-level security and the usual `tenant_isolation` policy. The connector gets INSERT and SELECT, and UPDATE only on a plan's plan and Stripe columns and a checkout's completion time, never on `org_id`. Apply it on the `step-21` branch with `npm run db:migrate -- --target all`.
* **Usage** is counted per company in the Durable Object named `org:<orgId>`, from the verified company ID only.
* **The webhook** has no signed-in user. It uses the company tag the server put on the Checkout session only to choose which company to look in, sets the tenant, and acts only if that company has the session or subscription on record.

## Step 21: Stockroom Inventory

- **New tables** (`db/migrations/015_inventory.sql`): `suppliers`, `stock_levels`, `stock_movements`, `purchase_orders` and `purchase_order_lines`. Each has `org_id` in its key, row-level security enabled and forced with the `tenant_isolation` policy, and grants to the connector role that are only what the tools need (no DELETE, no TRUNCATE; UPDATE only on `stock_levels(on_hand, updated_at)` and on the purchase order's status and approval columns).
- **One tenant context.** `src/inventory.ts` runs every query through `forTenant`, so the company comes only from the verified token. No inventory tool takes a company or user as input (tested).
- **Demo data.** The migration seeds two suppliers and a stock level for every `demo-org` product. It seeds no other company.
- **Where it runs.** The capstone gets its own Neon project, or a branch `step-21`, and its own D1, KV, queues and Hyperdrive config, never step 20's. Every ID in `wrangler.jsonc` is a placeholder until you create them.
