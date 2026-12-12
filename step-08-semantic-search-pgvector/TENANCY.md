# Tenancy decision record: Step 08

## Isolation models compared

| Model | Isolation | Cost | Migrations | Noisy neighbours | Compliance |
|-------|-----------|------|------------|------------------|------------|
| Shared tables + row-level security (RLS) | Good, enforced by the database | Lowest | One run for all companies | One company can slow others | Fine for most |
| Schema per company | Stronger | Medium | One run per schema | Medium | Better |
| Database per company | Strongest | Highest | One run per database | None | Best |

## Decision

* **Standard companies: shared tables with forced RLS** in one Neon database (`step08_shared`).
* **Enterprise companies: a dedicated Neon database** (`step08_ent`) behind its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`).
* The choice is hidden behind the **tenant router** (`bindingForTier` in `src/db.ts`). Tools call `forTenant(...)` and never learn the tier.
* The enterprise database ALSO has RLS and `org_id` on every row (defence in depth), so a routing mistake still cannot cross companies.
* **No fallback.** An enterprise company whose dedicated binding is missing gets a `database_not_configured` error; it is never served from the shared database.
* **As deployed in step 08:** `wrangler.jsonc` binds only `HYPERDRIVE` (the shared database). No company is registered as enterprise, so the enterprise path is proven by the tests (two PGlite databases) and, live, fails closed. The search tools check this *before* computing an embedding, so an unconfigured enterprise company costs no Workers AI call.

## One tenant context per request

`resolveTenantContext` (src/tenant.ts) builds `{ orgId, userId, role, tier }`:

| Field | Comes from |
|-------|-----------|
| `orgId`, `userId` | the verified access token (signature, expiry, audience checked by Better Auth's `requireMcpAuth`) |
| `role` | D1 `member` table, re-read on every request (never the token) |
| `tier` | D1 `tenant_registry`; no row means `shared` |

It fails closed (returns null, so 401) on: no membership, unknown role, missing claims, or any D1 error. A removed or demoted member loses access on the next call. No tool takes a company, user ID, tier or SQL as input (a test inspects every tool schema).

## Where tenant context goes

| Touchpoint | How the company is applied |
|-----------|----------------------------|
| Neon (all business tools) | `BEGIN [READ ONLY]`, then `set_config('app.tenant_id', $1, true)` (per transaction, parameterised), then RLS filters every query; connector role has no BYPASSRLS |
| pgvector search (step 08) | passages and product embeddings live in the same tables under the same forced RLS; every search runs inside `forTenant` with `WHERE org_id = $1` as well (defence in depth). The question is sent only as an embedding parameter, never as SQL. Policy documents are versioned: the connector may only `SELECT` and `INSERT` them, so a new version never deletes the old one |
| Workers KV | keys built by `tenantKey()`: `org:<orgId>:settings`, 60 s TTL |
| Durable Objects (step 11+) | names built by `tenantObjectName()`: `org:<orgId>:<kind>:<id>` |
| Queues, Workflows, tasks, events (steps 12 to 16) | carry `TenantEnvelope` `{ orgId, userId, requestId }` built by `makeEnvelope()` and re-checked before any consequential action |
| Logs | never log rows or parameters |

## Company life cycle

* **Create:** the first sign-in creates the personal company `personal-<userId>` (step 4 behaviour). It is shared tier with default settings until the owner registers it otherwise.
* **Tier change:** only the server owner, by writing `tenant_registry` in D1 (no tool can). Moving an existing company between tiers also means moving its rows between databases; that is a deliberate, manual migration and is not automated here.
* **Invite:** `invite_member` records a pending `invitation` row (7 days) and returns a one-time code; only the code's SHA-256 hash is stored (as the row ID). No email is sent. The invitee joins by signing in with the invited email and entering the code on the sign-in page (`POST /api/invitations/accept`: session only, same-origin only, one use, invited email only, invited role, an existing membership is never changed, and every failure gives the same answer). A code is needed because this server does not verify email addresses.
* **Choosing a company:** after sign-in, a user with more than one company picks one on `/select-company` (Better Auth's `postLogin` step). The choice is stored with the consent, so it becomes the token's `org_id` and stays with refresh tokens; membership is re-checked when the token is issued and on every `/mcp` request, and the role always comes from D1 for that company. Continuing without a valid choice returns to the picker: there is no default.
* **Remove:** `remove_member` (by email, own company only, never yourself) deletes the membership; access ends on the next call.
* **Switch company:** there is no such tool. The company is chosen when the user connects.
* **Close a company:** not implemented in this step.

## Migrations across every tenant database

`npm run db:migrate -- --target all` applies `db/migrations` to the shared and the enterprise database, each in its own transaction with a checksum record, under an advisory lock. `--target` has no default.

## Per-company sign-in (SSO)

Optional and not enabled here: Better Auth's `@better-auth/sso` plugin links an identity provider to one organization, so staff who sign in through it land in that company as members.

## Evidence

`test/tenancy.test.ts` (30 tests) uses real engines: D1 is real SQLite (`node:sqlite`) running the real D1 migrations, Neon is two real Postgres databases (PGlite), one per tier, reached through the real MCP handler as the connector role. It covers tier routing, no-fallback, every read tool for three companies (two shared, one enterprise), writes, KV keys and caching, admin-only tools, invite and remove scoping, and fail-closed behaviour. `test/matrix.test.ts` keeps Step 06's data matrix and planted-bug checks, extended in step 08 to both search queries and both policy tables (company B owns a document with the same name and version as A's, so only the company filter keeps it out). `test/search.test.ts` proves, for every question in `evals/retrieval.json`, that neither company's search returns a passage only the other company has.
