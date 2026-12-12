# Step 07 notes: multi-tenant MCP server

Live `/mcp` URL: https://learn-mcp-step-07.amnasahar-best.workers.dev/mcp

**Status: deployed and verified live** (Worker version `db7b1986-06e2-459c-9eac-a5eaa52c2b11`, 2026-12-11). Two known gaps are listed under "Open issues".

## What was built

Step 06's sales server (Hyperdrive, RLS, paginated tools, transactional `create_order`) made multi-tenant:

* **Tenant module** (`src/tenant.ts`): one `{ orgId, userId, role, tier }` per request from the verified token plus D1; `tenantKey`, `tenantObjectName`, `TenantEnvelope`; settings (D1 truth, KV cache), companies and members.
* **Tenant router** (`src/db.ts`): shared tier through `HYPERDRIVE`; enterprise through `HYPERDRIVE_ENTERPRISE`, which is deliberately not bound yet (Option A), so an enterprise company fails closed with `database_not_configured` and is never served from the shared database. No fallback between them.
* **Twelve tools**: the seven from step 06, plus `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` (the last three admin-only).
* **D1 migration** `drizzle/0001_tenant_registry.sql` (tier and settings per company).
* **Scripts** run across every tenant database: `db:migrate -- --target all|shared|enterprise`, `db:status`, `db:seed` (dry run unless `--confirm <database>`), `db:configure-hyperdrive` (connector role, caching off, both configs).
* `TENANCY.md`: the decision record.

## Problems found in the original Step 07 and fixed

1. A **test-auth backdoor**: any request with `x-test-auth` equal to the BETTER_AUTH_SECRET could pick its own user, company and role. Removed.
2. Auth was fake: tokens were verified against a JWKS URL but Better Auth ran without the mcp/cimd plugins and with no D1 tables applied, so sign-in answered 501. Replaced with step 06's working Better Auth wiring (mcp, cimd, jwt, organization plugins; `requireMcpAuth`).
3. Tenant and member lookups used Postgres `$1` placeholders and a `tenants` table that does not exist in D1; membership checks silently failed.
4. The role was hard-coded to `member` after verification, so admin tools could never work; settings, invite and remove built queries but never executed them (`.bind()` with no `.run()`), and invite inserted into `member` with Postgres `now()`.
5. `create_order`, `list_orders` and the rest queried by ID only and wrote `org_id` from SQL, took a `customer_id` as input, and used a UUID order ID; keyset pagination split on `|` text. All replaced with step 06's tested tools.
6. Hyperdrive configs log in as `neondb_owner` (BYPASSRLS) with caching ON, which breaks the tenant rules.
7. The migrations did not match step 06's schema, had a role (`mcp_connector`) with UPDATE/DELETE, and the tests mocked everything (16 tests, none ran a real query).
8. `remove_member` and friends took a user ID as tool input (a rule break): now by email, own company only.

## Files changed (all inside step-07-multi-tenancy)

New or rewritten: `src/index.ts`, `src/auth.ts`, `src/db.ts`, `src/tenant.ts`, `src/env.ts`, `src/sales.ts`, `src/orders.ts`, `db/migrations/001-006`, `drizzle/0000, 0001`, `auth-schema.ts`, `scripts/*`, `wrangler.jsonc`, `worker-configuration.d.ts` (generated), `package.json` (+lock), `tsconfig.json`, `vitest.config.ts`, `.dev.vars.example`, `env.owner.example`, `TENANCY.md`, `NOTES.md`, `test/*` (including `test/no-backdoor.test.ts`). `neon init` added `neon.ts`, `.neon`, `.gitignore` and the git-ignored `.env.local`.

## Production setup (each step approved separately)

1. Neon project `crimson-grass-13423163`: new database `step07_shared`, migrations 001-006, role `step07_connector` (LOGIN, no BYPASSRLS, SELECT plus INSERT on orders and order_items only). Live RLS proof as the connector: 0 rows with no company, 72 for `demo-org`; TRUNCATE, CREATE, UPDATE, DELETE and disabling RLS refused.
2. Rotated `BETTER_AUTH_SECRET` (closed the old backdoor before redeploying) and set `BETTER_AUTH_URL`.
3. D1 `learn-mcp-step-07-auth`: migrations 0000 and 0001.
4. Hyperdrive `3d808cca…` repurposed (it was Step 07-only): now `learn-mcp-step-07`, `step07_shared` as `step07_connector`, caching off. `17c99093…` (also bound by steps 12-14) is no longer used by Step 07 and was not changed.
5. `wrangler.jsonc` binds only DB, SETTINGS and HYPERDRIVE (`3d808cca…`); deployed.

## Tests

`npm test`: 8 files, 151 tests (migrations 25, tools 41, data matrix 11, index 21, seed guard 5, tenancy 30, no-backdoor 2, companies 16), stable over five consecutive runs. `npm run typecheck` clean. `wrangler deploy --dry-run` bundles with only the three bindings. Mutation checks (enterprise falls back to shared, tiers swapped, remove_member unscoped, tier default flipped, a test header reintroduced) each turn the suite red. An earlier intermittent failure (a `beforeAll` building PGlite databases passing vitest's 10 s hook timeout under load) is fixed with `hookTimeout: 60_000`. The new company tests were checked by planting bugs (ignore the invited email, accept "continue" without a choice, skip the membership re-check, drop the Origin check, ignore the chosen company); each turns the suite red.

Live (2026-12-11): OAuth with PKCE and consent for fresh users, tokens audience-bound to `/mcp` with `org_id`; all 12 tools called with real data; two companies seeded and isolated (orders, settings, customers, members); an enterprise company fails closed on every database tool and has 0 rows in the shared database; forged, tampered and `x-test-auth` requests get 401; spoofed company headers and an extra `org_id` argument are ignored.

## Open issues

1. **Invitations: fixed in code, not yet deployed.** `invite_member` now returns a one-time code (only its SHA-256 hash is stored). The invitee signs in with the invited email and enters the code on the sign-in page; `POST /api/invitations/accept` is session-only and same-origin, single-use, and never changes an existing role. A code is needed because emails are not verified (which is also why Better Auth's own accept route refuses).
2. **Choosing a company: fixed in code, not yet deployed.** A user with several companies picks one on `/select-company` (Better Auth `postLogin`); the choice is stored with the consent and becomes the token's `org_id`, membership is re-checked at token issue and on every request, and the role comes from D1 for that company.
3. Delete the stale `DATABASE_URL` Worker secret (old project; the new code never reads it).
4. `.env.owner` still points at the old project's empty `step07_shared`; repoint it to `crimson-grass` before running `db:migrate` or `db:seed`.
5. Claude and ChatGPT screenshots (`claude.png`, `chatgpt.png`).

## Reflection

What I learned: how to design multi-tenancy from the ground up — one tenant context per request from the verified token, tenant-scoped keys and names everywhere, a tenant router that hides the isolation model from tool code, and cross-tenant tests that prove isolation by trying every attack vector.

What was hard: getting the D1 mock right in tests for the tenant resolution (two sequential calls: tenants table, then member table), and making sure no tool schema leaks org_id or orgId as an input field.

What I will learn next: step 8 adds semantic search with pgvector — embeddings on Workers AI, tenant-scoped search that cites or abstains.
