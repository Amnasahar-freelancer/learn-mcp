# Tenancy decision record: Step 12

Step 12 keeps Step 11's tenancy (sign-in, row-level security, the tenant
router, skills, per-user state in a Durable Object) and adds background bulk
order imports on Cloudflare Queues. This record says how a queued import stays
inside the company, and the authority, of the user who started it.

The first Step 12 build (kept in `legacy/`) did not build on Step 11. Like the
first Step 11 build, it had a test-only login in production code (an
`x-test-auth` header carrying the auth secret could choose any user, company
and role), no OAuth server (its discovery metadata pointed at routes that
returned 404), D1 statements that were prepared but never run, and Hyperdrive
IDs that belonged to Step 6 and Step 7. This build is Step 11's audited code
plus the queue work.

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
* **Both bindings must point at the Neon `step-12` branch** (a child of `step-11`) as the connector role `step08_connector` (no BYPASSRLS, not superuser), with query caching **disabled**. Until the Step 12 configs are created (see NOTES.md), `wrangler.jsonc` holds a placeholder HYPERDRIVE id marked "TO REPLACE" (all zeros), so a deploy fails instead of reaching another step's database.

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

The dead-letter consumer writes only failure records (`retries_exhausted`), never business data, so it needs no authority check, but it still runs as the envelope's company under RLS and only for that user's import.

## Data access points and tenant context

| Store | Key or scope | Tenant from |
|-------|--------------|-------------|
| Neon (shared or enterprise) | every row has `org_id`; forced RLS on `app.tenant_id` | the verified token, through `forTenant`/`runAsTenant` |
| D1 | `member`, `organization`, `tenant_registry` rows by `organization_id`/`org_id` | the verified token |
| Workers KV | `org:<orgId>:settings` (`tenantKey`) | the verified token |
| Durable Objects | `org:<orgId>:user:<userId>` (`tenantObjectName`) | the verified token |
| Queue messages | the tenant envelope `{ orgId, userId, requestId }` on every message | the verified token of the call that started the import; re-checked in D1 before each batch is written |

## Migrations

* Neon: `db/migrations/001` to `009` are Step 11's, inherited by the `step-12` branch (created from `step-11`). `010_order_imports.sql` is new and additive (two new tables, their RLS policies and grants; no existing table changes); it must run on **both** databases: `npm run db:status -- --target all`, then `npm run db:migrate -- --target all`. The old build's migrations (a different schema) are in `legacy/db/` and must never be applied.
* D1: `drizzle/0000` and `0001` (Better Auth tables and `tenant_registry`) for `learn-mcp-step-12-auth`, which exists but had no tables when checked.
* Durable Objects: the `v1` migration (`new_sqlite_classes: ["UserState"]`) is unchanged from Step 11.
