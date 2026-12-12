# Tenancy decision record: Step 09

Step 09 keeps Step 08's tenancy unchanged and adds the MCP Apps screens. This
record says how each screen stays inside the signed-in company.

## Isolation models compared

| Model | Isolation | Cost | Migrations | Noisy neighbours | Compliance |
|-------|-----------|------|------------|------------------|------------|
| Shared tables + row-level security (RLS) | Good, enforced by the database | Lowest | One run for all companies | One company can slow others | Fine for most |
| Schema per company | Stronger | Medium | One run per schema | Medium | Better |
| Database per company | Strongest | Highest | One run per database | None | Best |

## Decision

* **Standard companies: shared tables with forced RLS** in one Neon database, behind the `HYPERDRIVE` binding.
* **Enterprise companies: a dedicated Neon database** behind its own Hyperdrive config, the `HYPERDRIVE_ENTERPRISE` binding.
* The choice is hidden behind the **tenant router** (`bindingForTier` in `src/db.ts`). Tools call `forTenant(...)` and never learn the tier.
* The enterprise database ALSO has RLS and `org_id` on every row (defence in depth), so a routing mistake still cannot cross companies.
* **No fallback.** An enterprise company whose dedicated binding is missing gets a `database_not_configured` error; it is never served from the shared database.
* **Unlike Step 08, `wrangler.jsonc` binds both** `HYPERDRIVE` (`learn-mcp-step-09-shared`) and `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-09-enterprise`). Both connect to the Neon `step-09` branch (a child of Step 08's branch, its own endpoint) as the connector role `step08_connector` (no BYPASSRLS) with query caching **disabled**: shared to `step08_shared`, enterprise to `step09_ent`. Set with `npm run db:configure-hyperdrive` on 2026-12-12; before that both connected as `neondb_owner` with caching on, and the server was not deployed against them.

## One tenant context per request

`resolveTenantContext` (`src/tenant.ts`) builds `{ orgId, userId, role, tier }`:

| Field | Comes from |
|-------|-----------|
| `orgId`, `userId` | the verified access token (signature, expiry, audience checked by Better Auth's `requireMcpAuth`) |
| `role` | D1 `member` table, re-read on every request (never the token) |
| `tier` | D1 `tenant_registry`; no row means `shared` |

It fails closed (returns null, so 401) on: no membership, unknown role, missing claims, or any D1 error. A removed or demoted member loses access on the next call. No tool takes a company, user ID, tier or SQL as input (a test inspects every tool schema). There is no test-only login: the first Step 09 build's `x-test-auth` header is gone, and `test/no-backdoor.test.ts` checks the source and the front door for anything like it.

## Where tenant context goes

| Touchpoint | How the company is applied |
|-----------|----------------------------|
| Neon (all business tools) | `BEGIN [READ ONLY]`, then `set_config('app.tenant_id', $1, true)` (per transaction, parameterised), then RLS filters every query, and every query also says `WHERE org_id = $1`; the connector role has no BYPASSRLS |
| `open_order_form` (step 09) | a read-only `forTenant` transaction like every other tool: the form's customers and products are the caller's company's own, filtered by both `org_id = $1` and RLS |
| MCP Apps screens (step 09) | the three `ui://` pages are static and the same for every company: they hold no data. A page gets data only from its tool's result, or by calling a tool through the host (`callServerTool`), which sends the user's own token, so each call is re-checked exactly like a call from the model |
| pgvector search (step 08) | passages and product embeddings live in the same tables under the same forced RLS; every search runs inside `forTenant` with `WHERE org_id = $1` as well |
| Workers KV | keys built by `tenantKey()`: `org:<orgId>:settings`, 60 s TTL |
| Durable Objects (step 11+) | names built by `tenantObjectName()`: `org:<orgId>:<kind>:<id>` |
| Queues, Workflows, tasks, events (steps 12 to 16) | carry `TenantEnvelope` `{ orgId, userId, requestId }` built by `makeEnvelope()` and re-checked before any consequential action |
| Logs | never log rows or parameters |

### What a screen can and cannot do

* **Load more** (orders table) sends `list_orders` the same filters and a cursor. The cursor only says where the last page ended (a date and an order number); the company still comes from the token, so a cursor from another company's page returns the caller's own orders.
* **Regroup** (sales chart) sends `get_sales_summary` a grouping and the same dates; nothing in it names a company.
* **Create order** (order form) sends `create_order` a customer email and SKUs. The server looks both up in the caller's company only, copies prices from the catalog, and saves the whole order in one transaction or nothing. Another company's customer or SKU gets the same "not found" as one that does not exist.
* Customer and product names are rendered as text, so a name containing page markup cannot run in the page.

## Company life cycle

* **Create:** the first sign-in creates the personal company `personal-<userId>`. It is shared tier with default settings until the owner registers it otherwise.
* **Tier change:** only the server owner, by writing `tenant_registry` in D1 (no tool can). Moving an existing company between tiers also means moving its rows between databases; that is a deliberate, manual migration and is not automated here.
* **Invite:** `invite_member` records a pending `invitation` row (7 days) and returns a one-time code; only the code's SHA-256 hash is stored. No email is sent. The invitee joins by signing in with the invited email and entering the code on the sign-in page. A code is needed because this server does not verify email addresses.
* **Choosing a company:** after sign-in, a user with more than one company picks one on `/select-company`. The choice becomes the token's `org_id`; membership is re-checked when the token is issued and on every `/mcp` request. There is no default.
* **Remove:** `remove_member` (by email, own company only, never yourself) deletes the membership; access ends on the next call, including calls a screen makes.
* **Switch company:** there is no such tool. The company is chosen when the user connects.
* **Close a company:** not implemented in this step.

## Migrations across every tenant database

`npm run db:migrate -- --target all` applies `db/migrations` (001 to 007, Step 08's set) to the shared and the enterprise database, each file in its own transaction with a checksum record (a file changed after it ran stops the run), under an advisory lock so two runs wait for each other. `--target` has no default, and `npm run db:status -- --target all` shows what is applied without changing anything. Step 09 adds no Neon migration. The D1 sign-in database takes `drizzle/0000` and `drizzle/0001` (the tenant registry) through `wrangler d1 migrations apply`. Both are applied for Step 09 (2026-12-12): D1 has `0000` and `0001`; on the Neon `step-09` branch, `step08_shared` has 001 to 007 (inherited from Step 08's branch) and `step09_ent` had all seven applied by `npm run db:migrate -- --target enterprise`.

## Per-company sign-in (SSO)

Optional and not enabled here: Better Auth's `@better-auth/sso` plugin links an identity provider to one organization, so staff who sign in through it land in that company as members.

## Evidence

**Live, on the deployed databases (2026-12-12).** A check script connected to both Step 09 databases exactly as the Worker does (as `step08_connector`) and passed all 34 checks (19 shared, 15 enterprise): no BYPASSRLS or superuser; RLS enabled and forced with USING and WITH CHECK on `app.tenant_id` on all 10 business tables; no company set means 0 rows in every table and every INSERT refused; as each of the four companies with data (demo-org and three personal companies), 0 rows of any other company in any table; inserting another company's row refused; INSERT refused in a READ ONLY transaction; UPDATE, DELETE, TRUNCATE, disabling RLS, dropping a policy, CREATE TABLE and reading `schema_migrations` all refused; `set_config(..., true)` gone after the transaction. The connector cannot read `staging.order_lines` or `staging.orders_2nf` at all.

**Tests.** All 215 tests pass (`npm test`). The tenancy ones:

* `test/tenancy.test.ts` (30 tests): real engines. D1 is real SQLite (`node:sqlite`) with the real D1 migrations; Neon is two real Postgres databases (PGlite), one per tier, reached through the real MCP handler as the connector role. Tier routing, no fallback, every read tool for three companies (two shared, one enterprise), now including `open_order_form`, writes, KV keys and caching, admin-only tools, invite and remove scoping, and fail-closed behaviour; the tool-schema check now covers 16 tools.
* `test/matrix.test.ts` (11 tests): Step 06's data matrix and planted bugs, now including the order form's query (`orderFormOptions`) run as one company against another's rows.
* `test/widgets.test.ts` (13 tests): the screens hold no company data and are identical for every company; the order form offers only the caller's customers and products; Load more and regroup, called as another company, return only that company's rows.
* `widgets/test/render.test.tsx` (20 tests): a customer or product name containing `<img src=x onerror=alert(1)>` is shown escaped in all three screens.
* `test/search.test.ts` (28 tests): neither company's search returns a passage only the other company has.
