# Tenancy decision record: Step 11

Step 11 keeps Step 10's tenancy (sign-in, row-level security, the tenant
router, skills) and adds per-user state in a Durable Object: a draft order
built over several messages and an exact per-user write rate limit. This
record says how that state stays inside one user of one company.

The first Step 11 build (kept in `legacy/`) did not build on Step 10. It had a
test-only login in production code (a request carrying the auth secret in an
`x-test-auth` header could choose any user, company and role), no OAuth
server, and SQL for a different schema. This build replaces it with Step 10's
audited modules and keeps that build's Durable Object work.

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
* **Both bindings must point at the Neon `step-11` branch** (a child of `step-10`) as the connector role `step08_connector` (no BYPASSRLS, not superuser), with query caching **disabled**. Until those two Step 11 configs are created (see NOTES.md), `wrangler.jsonc` still names the old ones, marked "TO REPLACE".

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

## Data access points and tenant context

| Store | Key or scope | Tenant from |
|-------|--------------|-------------|
| Neon (shared or enterprise) | every row has `org_id`; forced RLS on `app.tenant_id` | the verified token, through `forTenant`/`runAsTenant` |
| D1 | `member`, `organization`, `tenant_registry` rows by `organization_id`/`org_id` | the verified token |
| Workers KV | `org:<orgId>:settings` (`tenantKey`) | the verified token |
| Durable Objects | `org:<orgId>:user:<userId>` (`tenantObjectName`) | the verified token |

## Migrations

* Neon: `db/migrations/001` to `008` are Step 10's, inherited by the `step-11` branch. `009_draft_idempotency.sql` is new and additive (a nullable column, a format check and a partial unique index); it must run on **both** databases: `npm run db:status -- --target all`, then `npm run db:migrate -- --target all`.
* D1: `drizzle/0000` and `0001` (Better Auth tables and `tenant_registry`) for `learn-mcp-step-11-auth`, which was empty when checked.
* Durable Objects: the `v1` migration (`new_sqlite_classes: ["UserState"]`) is unchanged from the first build, so existing objects keep their storage. Drafts stored in the old format are upgraded when read.
