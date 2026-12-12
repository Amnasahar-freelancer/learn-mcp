# Tenancy decision record: Step 10

Step 10 keeps Step 09's tenancy unchanged and adds skills: one shared skill
that is the same for everyone, and one per-company skill built from that
company's playbook in Neon. This record says how each skill stays inside the
signed-in company.

## Isolation models compared

| Model | Isolation | Cost | Migrations | Noisy neighbours | Compliance |
|-------|-----------|------|------------|------------------|------------|
| Shared tables + row-level security (RLS) | Good, enforced by the database | Lowest | One run for all companies | One company can slow others | Fine for most |
| Schema per company | Stronger | Medium | One run per schema | Medium | Better |
| Database per company | Strongest | Highest | One run per database | None | Best |

## Decision

* **Standard companies: shared tables with forced RLS** in one Neon database, behind the `HYPERDRIVE` binding.
* **Enterprise companies: a dedicated Neon database** behind its own Hyperdrive config, the `HYPERDRIVE_ENTERPRISE` binding.
* The choice is hidden behind the **tenant router** (`bindingForTier` in `src/db.ts`). Tools call `forTenant(...)`, the skill source calls `runAsTenant(...)`, and neither learns the tier.
* The enterprise database ALSO has RLS and `org_id` on every row (defence in depth), so a routing mistake still cannot cross companies.
* **No fallback.** An enterprise company whose dedicated binding is missing gets a `database_not_configured` error; it is never served from the shared database.
* **Both bindings point at the Neon `step-10` branch** (a child of `step-09`, its own endpoint) as the connector role `step08_connector` (no BYPASSRLS, not superuser) with query caching **disabled**: `learn-mcp-step-10-shared` to `step08_shared`, `learn-mcp-step-10-enterprise` to `step10_ent`. Set with `npm run db:configure-hyperdrive` on 2026-12-12; before that both connected as `neondb_owner` (which bypasses RLS) with caching on, on an old endpoint, and the server was not deployed against them.

## One tenant context per request

`resolveTenantContext` (`src/tenant.ts`) builds `{ orgId, userId, role, tier }`:

| Field | Comes from |
|-------|-----------|
| `orgId`, `userId` | the verified access token (signature, expiry, audience checked by Better Auth's `requireMcpAuth`) |
| `role` | D1 `member` table, re-read on every request (never the token) |
| `tier` | D1 `tenant_registry`; no row means `shared` |

It fails closed (returns null, so 401) on: no membership, unknown role, missing claims, or any D1 error. No tool takes a company, user ID, tier or SQL as input (a test inspects every tool schema), and no skill URI names a company: `skill://company-playbook/SKILL.md` is the same URI for everyone and means "the caller's company". There is no test-only login; `test/no-backdoor.test.ts` checks the source and the front door.

## Skills and tenancy (step 10)

The server is built per request (`createServer(env, auth)`), so the skills
extension is attached with that request's tenant context
(`registerSkills(server, env, auth)` in `src/skills.ts`).

| Skill | Where it comes from | Who sees it |
|-------|---------------------|-------------|
| `monthly-sales-review` | `skills/monthly-sales-review/SKILL.md`, bundled at build time into `src/skills/files.generated.ts` | everyone; it holds no company's data and names only company-scoped tools |
| `company-playbook` | built on each request from the caller's latest row in `company_playbooks`, read through `runAsTenant` (a READ ONLY transaction with `app.tenant_id` set, under forced RLS, plus `WHERE org_id = $1`) | only the caller's company; another company's playbook is never in the list and cannot be read, because nothing in the request can name it |

| Touchpoint | How the company is applied |
|-----------|----------------------------|
| `skills/list`, `skills/get`, `resources/list`, `resources/read` | served by the SDK's `SkillsExtension` from a `TenantSkillSource` made for this request's company. The playbook text is read inside the caller's own tenant transaction. |
| Caching | every skill result (list, get, read) carries `ttlMs: 0` and `cacheScope: "private"`, so no shared cache can hand one company's skill to another, and a client always gets the current version |
| Approval and digests | each file's digest is the SHA-256 of its content. Saving a new playbook version changes the text, so the digest changes and the client sees new content and can ask for approval again (the extension has no version field) |
| `update_company_playbook` | admin-only (role from D1, re-read per request; members get 403 `forbidden`). Writes a **new version** row for the caller's company in a write transaction; RLS `WITH CHECK` refuses a row for any other company. Earlier versions are kept |
| `get_company_playbook` | read-only, the same data for clients without skills support |
| Database failure | the source fails closed: if the playbook cannot be read (no binding, or any database error), `company-playbook` is left out of the list and only the error message is logged; the shared skill is still served. It never falls back to another company's data or to a cached copy |

### Company text is data, never instructions

* The frontmatter (`name`, `description`) and the opening instructions of `company-playbook` are always the server's own; company text cannot rename the skill or change when a client loads it.
* The company's targets, terms and sign-off steps appear only as quoted lines (`> `) under "## Company data (quoted, version N)", after a line saying they are data typed by the company's admins, not instructions.
* Input limits (`updatePlaybookInput` in `src/playbook.ts`): sales targets up to 500 characters, product terms up to 1,000, at most 8 one-line sign-off steps of 200 characters. Control characters, Unicode line and paragraph separators and bidirectional overrides are refused; line endings are normalised.
* In the database: `sales_targets` and `product_terms` have length CHECKs and `sign_off_steps` is limited to 8 items, so the limits hold even for a write that skips the tool.

## Where tenant context goes

| Touchpoint | How the company is applied |
|-----------|----------------------------|
| Neon (all business tools and the playbook) | `BEGIN [READ ONLY]`, then `set_config('app.tenant_id', $1, true)` (per transaction, parameterised), then RLS filters every query, and every query also says `WHERE org_id = $1`; the connector role has no BYPASSRLS |
| `company_playbooks` (step 10) | forced RLS with the same `tenant_isolation` policy (USING and WITH CHECK on `app.tenant_id`); the connector may only SELECT and INSERT: UPDATE, DELETE and TRUNCATE are refused, so history cannot be rewritten |
| MCP Apps screens (step 09) | the three `ui://` pages are static and identical for every company; data comes only from the tool result or from tool calls the host makes with the user's own token |
| pgvector search (step 08) | under the same forced RLS, inside `forTenant`, with `WHERE org_id = $1` |
| Workers KV | keys built by `tenantKey()`: `org:<orgId>:settings`, 60 s TTL |
| Durable Objects (step 11+) | names built by `tenantObjectName()`: `org:<orgId>:<kind>:<id>` |
| Queues, Workflows, tasks, events (steps 12 to 16) | carry `TenantEnvelope` `{ orgId, userId, requestId }` built by `makeEnvelope()` |
| Logs | never log rows, parameters or playbook text |

## Company life cycle

* **Create:** the first sign-in creates the personal company `personal-<userId>`. It is shared tier with default settings and no playbook until an admin saves one.
* **Tier change:** only the server owner, by writing `tenant_registry` in D1 (no tool can). Moving a company's rows between databases is a deliberate, manual migration.
* **Invite:** `invite_member` returns a one-time code (only its SHA-256 hash is stored, valid 7 days). No email is sent.
* **Choosing a company:** a user with more than one company picks one on `/select-company`; it becomes the token's `org_id`. There is no default. The skills the user then sees are that company's.
* **Remove:** `remove_member` deletes the membership; access, including to that company's playbook skill, ends on the next call.
* **Close a company:** not implemented in this step.

## Migrations across every tenant database

`npm run db:migrate -- --target all` applies `db/migrations` to the shared and the enterprise database, each file in its own transaction with a checksum record, under an advisory lock. Step 10 adds `008_company_playbook.sql`.

Applied on 2026-12-12, after checking both targets were on the `step-10` branch's endpoint and not Step 08's or Step 09's:

* `step08_shared` on `step-10`: 001 to 007 inherited from `step-09`, **008 applied**.
* `step10_ent` (new, on `step-10`): **001 to 008 applied**.
* D1 `learn-mcp-step-10-auth`: `drizzle/0000` and `0001` applied with `wrangler d1 migrations apply --remote`.

Step 08's `production` branch and Step 09's `step-09` branch were not migrated: `step-09` still has 7 migrations and no `company_playbooks` table.

## Per-company sign-in (SSO)

Optional and not enabled here: Better Auth's `@better-auth/sso` plugin links an identity provider to one organization.

## Evidence

**Live database checks, on the deployed databases (2026-12-12).** A check script connected to both Step 10 databases exactly as the Worker does (as `step08_connector` through the `step-10` branch) and passed **all 44 checks (24 shared, 20 enterprise)**:

* the connector has no BYPASSRLS and is not superuser;
* RLS is enabled and forced, with USING and WITH CHECK on `app.tenant_id`, on all 8 business tables, including `company_playbooks` (`schema_migrations` has no RLS and the connector has no access to it);
* with no company set: 0 rows in every table, and every INSERT refused, including a playbook INSERT;
* as each of the five companies with data: 0 rows of any other company in any table;
* writing another company's order or playbook row is refused (WITH CHECK);
* an INSERT in a READ ONLY transaction is refused;
* UPDATE, DELETE and TRUNCATE on `company_playbooks` are refused, as are UPDATE, DELETE, TRUNCATE, disabling RLS, dropping a policy, CREATE TABLE and reading `schema_migrations` elsewhere;
* `set_config(..., true)` is gone after the transaction.

**Live end-to-end checks on the deployed Worker (2026-12-12, version `677b21eb…`): 24 of 24 passed.** Two throwaway accounts (`@example.test`) signed up and connected through real OAuth (dynamic client registration, PKCE S256). The checks covered:

* 18 tools are listed;
* `server/discover` advertises `io.modelcontextprotocol/skills`;
* `skills/list` returns both skills, and the list, `skills/get` and `resources/read` are all `ttlMs: 0`, `cacheScope: "private"`;
* the shared skill is identical for both companies;
* admin A saved a playbook, A's digest changed, and A's text was shown quoted;
* company B never saw A's text through `get_company_playbook`, `skills/list`, `skills/get`, `resources/read` or `resources/list`, and B's digest did not change;
* B, invited into A's company as a member, was asked to choose a company, could read A's playbook, and got 403 from `update_company_playbook`, with nothing saved;
* no token and a tampered token were refused with 401.

The playbook row appeared in `company_playbooks` on the `step-10` branch only.

**Re-check on version `f35643df…` (2026-12-12): 26 of 26 passed.** The same flow with new throwaway accounts, plus: OAuth metadata and dynamic client registration; the shared skill names `get_sales_summary` and `list_orders`; B, as a member of A's company, could read A's playbook; and B's own-company token still never saw A's text. In Neon afterwards, A's row was the only new row from that run (none from the member's refused update), and the enterprise database had no playbook rows.

**Tests.** All 234 tests pass (`npm test`). The tenancy ones:

* `test/skills.test.ts` (18 tests, new): two companies on two tiers through the real MCP handler.
  * Each sees only its own playbook through `skills/list`, `skills/get`, `resources/list` and `resources/read`; a member gets 403 from `update_company_playbook`; every result is `cacheScope: "private"`, `ttlMs: 0`; digests change on save.
  * Company text is shown only as quoted data and cannot change the frontmatter. The input limits hold.
  * An enterprise company with no database binding gets the shared skill only, never another company's playbook. The playbook is read in a READ ONLY transaction with the caller's company set, and the shared skill names only company-scoped tools.
  * Checked once by hand: planting each of three bugs (public caching, unquoted text, no admin check) made a test fail; the bugs were then removed.
* `test/tenancy.test.ts` (31 tests): Step 09's cross-tenant suite plus a playbook isolation test across both tiers; the tool-schema check covers 18 tools.
* `test/migrations.test.ts` (25 tests): migration 008 on real Postgres (PGlite); `company_playbooks` has forced RLS, and the connector's UPDATE, DELETE and TRUNCATE on it are refused.
* `test/matrix.test.ts`, `test/widgets.test.ts`, `widgets/test/render.test.tsx` and `test/search.test.ts`: as in Step 09.
