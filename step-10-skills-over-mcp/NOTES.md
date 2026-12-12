Live `/mcp` URL: https://learn-mcp-step-10.amnasahar-best.workers.dev/mcp

# Step 10 notes: Skills over MCP

> **Status (2026-12-12):** deployed (version `3e25bf33-48ac-4e50-88f1-de84f69b4067`,
> which adds `company_playbooks` to `describe_schema`; before it `f35643df…` and `677b21eb…`). Evidence:
>
> * 44 of 44 live database isolation checks (first deploy);
> * 26 of 26 live end-to-end checks through real OAuth and `/mcp` on `f35643df…`;
> * live functional QA of all 18 tools, both skills and the three screens: see "Live functional QA" below;
> * 234 tests in 12 files; `typecheck`, `build:skills -- --check` and `build:widgets -- --check` clean;
> * Neon `step-10` re-checked: 001 to 008 on both databases, forced RLS on all 8 business tables, connector without BYPASSRLS.
>
> See TENANCY.md, "Evidence".
>
> **Not complete yet:**
>
> * testing in Claude and ChatGPT (checklist below);
> * the `claude.png` and `chatgpt.png` screenshots;
> * the project defence video;
> * the practice answers and the reflection;
> * the commit and the `step-10-done` tag.

## How this step was rebuilt

The first Step 10 build sat on the broken first Step 09 build:

* a production `x-test-auth` header skipped sign-in;
* Better Auth had no OAuth server plugin;
* the playbook lived in a `tenants` table that does not exist;
* skills were offered only through a `list_company_skills` tool, not the Skills over MCP extension.

Its deployed Worker could not sign anyone in: `/api/auth/ok` returned 501, and the sign-in page and the protected-resource metadata returned 404.

So, as the README's first prompt asks, the server was copied again from the
working Step 09 code ("Copying a step" in AGENTS.md) and the skills were added
on top. **Nothing was deleted:** the 26 replaced files are in `legacy/` with
checksums (`legacy/MANIFEST.sha256`). Steps 08 and 09 were only read.

## What was built

The Step 09 server (16 tools, three MCP Apps screens) plus Skills over MCP,
served with the SDK's own extension, `SkillsExtension` from
`@modelcontextprotocol/server/ext/skills` (SDK 2.4.0).

| Skill | What it is |
|-------|-----------|
| `monthly-sales-review` (shared) | `skills/monthly-sales-review/SKILL.md`, version `1.0.0` in its frontmatter. Guides the model through one month's review: pick the dates, read the company playbook, pull `get_sales_summary` by month, product and customer (and `list_orders` for detail), let the chart and table screens show the numbers, then write a review of under 200 words with recommendations and the company's sign-off steps. Read-only; it holds no company's data. |
| `company-playbook` (per company) | Built on every request from the caller's latest row in the new `company_playbooks` table (migration 008): sales targets, product terms and sign-off steps. The server's own frontmatter and instructions come first; the company's text appears only as quoted data. |

| New tool | What it does |
|----------|--------------|
| `update_company_playbook` | Admin-only (members get 403). Sets any of the three fields within tight limits (500 and 1,000 characters, at most 8 one-line steps); each save is a new version and earlier ones are kept. |
| `get_company_playbook` | Read-only. The same playbook data for clients that don't support skills. |

**What the extension does for us:**

* the `skills/list` and `skills/get` handlers;
* reading skill files through `resources/read`, and listing them in `resources/list`;
* SHA-256 file digests;
* the `mcp-name` routing header;
* advertising `io.modelcontextprotocol/skills` in `server/discover`.

**What we still decide** (`src/skills.ts`):

* which skills each caller may see (a `TenantSkillSource` made per request for the caller's company);
* the cache scope: every result is `cacheScope: "private"` with `ttlMs: 0`, because the list and the playbook depend on the caller.

**Approval:** a skill's digest is the hash of its text. Saving a playbook changes the text, so the digest changes and the client can ask the user to approve the new content.

## Refining tools vs. skills (README prompt 6)

All 18 tool descriptions were reviewed together with both skills.

1. **The review procedure stays in the skill.** "Pick the month, read the
   playbook, call `get_sales_summary` three ways, use `list_orders` only for
   detail, let the screens show the numbers, write under 200 words, end with
   the sign-off steps" spans five tools, so it lives only in
   `monthly-sales-review`. None of it was in a tool description, so nothing
   had to be removed from one.
2. **Moved into the tool descriptions: the currency rule.** "Money is in the
   company's currency" was only in the skill. It holds on every call to
   `get_sales_summary` and `list_orders`, and a client that doesn't load the
   skill would not see it. Both descriptions now say amounts are in the
   company's currency and that `get_company_settings` gives it.
3. **Kept in the tool descriptions: rules that must hold on every call.**
   * limits: page sizes, 500 and 1,000 characters, 8 steps, 50 rules;
   * read-only and admin-only (403);
   * "confirm the new text with the admin before saving" (`update_company_playbook`);
   * "call once per order" (`create_order`);
   * "answer only from the passages; if abstained, never guess" (`search_sales_policy`).
4. **Kept in the tool descriptions: one-line routing hints.** For example,
   "for totals use `get_sales_summary` instead". They decide which single
   tool to call, not a procedure, and every client sees them.
5. **A fallback for clients without skills.** `get_company_playbook` says the
   same data is in the `company-playbook` skill and to use the tool where
   skills aren't supported. The shared skill says the reverse.

## Client support (checked 2026-12-12)

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix):

| Client | Skills over MCP (`io.modelcontextprotocol/skills`) |
|--------|----------------------------------------------------|
| ChatGPT | **Partial** ("Import skills from the MCP server") |
| Claude (claude.ai, Desktop, Code) | not marked as supported (blank cell) |

The matrix is community-maintained and has no date. Where a client doesn't
load skills, the rest of the server still works: all 18 tools and the three
screens. `get_company_playbook` gives the playbook as a tool, and the skill
files are also listed in `resources/list`, so they can be read as resources
or checked in the MCP Inspector. _Record what each client actually does in
the checklist below._

## Production resources

| Resource | Value (2026-12-12) |
|----------|-------------------|
| Worker | `learn-mcp-step-10`, version `3e25bf33…` (before it `f35643df…` and `677b21eb…`) (`npm run deploy`, which builds the skills and the widgets first). Before: `9cc662cf…` (2026-12-09), the broken build |
| D1 | `learn-mcp-step-10-auth` (`ca383b8f…`): `drizzle/0000` and `0001` applied. Before: empty |
| Neon | project `crimson-grass-13423163`, **branch `step-10`** (`br-floral-bar-biblnbs5`, endpoint `ep-late-scene…`), parent `step-09` (`ep-blue-paper…`), whose parent is Step 08's `production` (`ep-shy-brook…`). `step08_shared`: 001 to 007 inherited, 008 applied. `step10_ent` (new): 001 to 008 applied |
| Connector role | `step08_connector` on the `step-10` branch: LOGIN, no BYPASSRLS, not superuser, new password (the `step-09` and `production` branches keep their own) |
| Hyperdrive | `learn-mcp-step-10-shared` (`2bb3f26d…`) → `step08_shared` and `learn-mcp-step-10-enterprise` (`06951a3f…`) → `step10_ent`, both as `step08_connector`, caching **disabled**. Before: both `neondb_owner` on an old endpoint, caching on |
| KV | `SETTINGS` (`0575e112…`, `learn-mcp-step-10-settings`) |
| Secrets | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`. **To do by hand:** delete the old `DATABASE_URL` secret (`npx wrangler secret delete DATABASE_URL`); no code reads it, and from Step 7 the Worker should hold no connection string |
| Workers AI | `AI` binding |
| Local only (git-ignored) | `.env.owner` (owner connection strings for the `step-10` branch) and `.env` (connector strings for `wrangler dev`) |

**Live test data.** The end-to-end check created two throwaway accounts in
Step 10's D1 only, `ann-19deacbf@example.test` and `bob-19deacbf@example.test`,
with an invitation and one playbook row for Ann's personal company on the
`step-10` branch. The re-check on `f35643df…` added two more pairs (tags
`3877f2e1` and `d0057190`, `@example.test`) and three playbook rows, each in
its own throwaway personal company. No real company's data was touched.

## Live functional QA (automated, 2026-12-12)

Run against the deployed Worker through real OAuth, with throwaway accounts
only (tag `qa6063bb`, `@example.test`). No real company was used.

| Account | Company | Data |
|---------|---------|------|
| Quinn (`admin-qa6063bb@example.test`) | `personal-Nlz4i…` | demo sales (9 products, 8 customers, 72 orders, 114 lines), 3 policies (company-a), playbook v1 |
| Olive (`outsider-qa6063bb@example.test`) | `personal-B2Bp1…` | the same demo sales, 1 policy (company-b discounts), her own playbook v1 |
| Mo (`member-qa6063bb@example.test`) | `personal-4wv7i…` (empty) | invited into Quinn's company as a member, then removed |

**Results.** 74 of 76 checks passed on `f35643df…`. On `3e25bf33…`, both
failures were rechecked and 4 of 4 checks passed:

* Auth: OAuth metadata, client registration, PKCE, refresh, 401s, wrong password, invitation CSRF.
* All 18 tools: sales figures equal to independent SQL (total 10,225.05, 12 months, TL-01 top product, Alice Chen top customer), filters, validation, admin-only refusals for a member, and member removal.
* Both skills: `monthly-sales-review` equals the repo file and its SHA-256; the company playbook is quoted data whose digest changes on save; all results are private, with no caching.
* Screens: the widgets' own parse and validate code was run on live results (chart regroup, Load more through all 72 orders, form dropdowns, 8 invalid drafts).
* Isolation: settings, policies, playbooks, orders and cursors stay inside each company.

**Fixed:** `describe_schema` did not list Step 10's `company_playbooks` table.

**Not a bug:** for "Can a customer return an opened item?", the
opened-items rule (returns line 2) is cited at rank 2. The unopened-items
rule (line 1) ranks first because the wording is close.

**Seeding note:** the owner password in `.env.owner` is out of date, so
`npm run db:seed` failed. The demo rows were copied with the same INSERT
statements through the Neon console connection instead. Product embeddings
were reused from identical demo descriptions; the vectors were identical
across three companies.

## Testing in Claude and ChatGPT

**Your own account starts fresh here.** Step 10 has its own sign-in database,
so you sign up again on the Step 10 sign-in page. Your new personal company
starts with no orders and no playbook. Before the review prompts, add a few
orders with the order form, or ask Claude Code to load sample data into your
new company.

Connect the server (sign up on the sign-in page the first time):

* **claude.ai:** Settings, Connectors, Add custom connector. Use the URL at
  the top of this file.
* **Claude Desktop:** the same connector, through your claude.ai account.
* **ChatGPT:** Settings, Apps & Connectors, Advanced, Developer mode. Then
  Create, with the same URL and OAuth.

Use **two companies**: your personal company, and a second account (another
email) with its own personal company. Or invite the second account into your
company as a member and choose it on the company picker.

| Prompt | Should use |
|--------|-----------|
| "Do a monthly sales review for last month." | `monthly-sales-review`, then `get_company_playbook` or the `company-playbook` skill, `get_sales_summary` (the chart) |
| "How did we do in November compared with October?" | `monthly-sales-review` |
| "What are our sales targets and sign-off steps?" | `company-playbook` or `get_company_playbook` |
| (as admin) "Set our sales target to 25,000 USD a month and add a sign-off step: manager approves." | `update_company_playbook`, after confirming the text with you |
| (as a member) the same | refused: admin only |

**How to tell a skill was used:**

* the client shows the skill being loaded, or the reply follows its order (headline, against target, drivers, recommendations, sign-off checklist);
* the sign-off steps you saved appear at the end;
* where skills aren't loaded, you'll see `get_company_playbook` called instead.

**Approval:** a client that supports skills may ask you to approve
`company-playbook` before loading it, and again after you change the playbook,
because its digest changes.

**MCP Inspector**, where a client doesn't support skills: run
`npx @modelcontextprotocol/inspector`, connect to the URL with OAuth, and open
**Resources**. You'll see `skill://monthly-sales-review/SKILL.md` and
`skill://company-playbook/SKILL.md`. Read the second as each company: each
should see only its own text.

- [ ] Connect: claude.ai or Claude Desktop, and ChatGPT; OAuth sign-in and the company choice work in each.
- [ ] Shared skill: the monthly review follows the skill (or record that the client doesn't load skills).
- [ ] Playbook: each company sees only its own playbook; an admin can update it; a member is refused.
- [ ] Approval: record whether the client asked to approve a skill, and whether it asked again after an update.
- [ ] Screens: the chart and the orders table still render during a review.
- [ ] Differences between clients: _to record_.

## Tests

`npm test`: **234 tests in 12 files, all passing.** `npm run typecheck`
(`wrangler types`, `tsc`, `tsc -p widgets`) is clean.
`npm run build:skills -- --check` and `npm run build:widgets -- --check` show
the generated files are up to date.

| File | Tests | What it covers |
|------|-------|----------------|
| `test/skills.test.ts` (new) | 18 | discovery; both skills listed; private caching on every result; resources/list; unknown skill; the shared skill identical for every company, uses only company-scoped read tools; playbook isolation through skills/list, skills/get, resources/read and the tool; digests per company and on change; versions kept; partial updates; company text quoted under the server's frontmatter; member refused (nothing stored); limits and control characters; no company input; enterprise without a binding; READ ONLY transaction with the company set |
| `test/tools.test.ts` | 41 | every tool through the real MCP handler (now 18 tools; the playbook update is a write); `describe_schema` now includes `company_playbooks` |
| `test/tenancy.test.ts` | 31 | the cross-tenant suite on real SQLite and two real Postgres tiers, plus playbook isolation across both tiers |
| `test/migrations.test.ts` | 25 | the Neon migrations including 008, RLS and the connector role; UPDATE, DELETE and TRUNCATE on `company_playbooks` refused |
| `test/widgets.test.ts` | 13 | the MCP Apps screens (Step 09) |
| `widgets/test/render.test.tsx` | 20 | each screen rendered; markup in names escaped |
| `test/matrix.test.ts` | 11 | the data matrix and planted bugs |
| `test/search.test.ts` | 28 | search by meaning (Step 08) |
| `test/index.test.ts` | 21 | routing, sign-in and the tenant check |
| `test/companies.test.ts` | 19 | invitation codes and the company choice in the OAuth flow |
| `test/seed-guard.test.ts` | 5 | seeding needs an exact `--confirm` |
| `test/no-backdoor.test.ts` | 2 | no `x-test-auth`-style login |

## Files

- New:
  - `skills/monthly-sales-review/SKILL.md`;
  - `scripts/build-skills.mjs`, which writes `src/skills/files.generated.ts` (generated; commit it);
  - `src/skills.ts`, `src/playbook.ts`;
  - `db/migrations/008_company_playbook.sql`;
  - `test/skills.test.ts`.
- Changed from Step 09:
  - `src/index.ts`: the two playbook tools, the skills attached, the currency rule;
  - `src/db.ts`: `runAsTenant`, so the skill source and the tools share one tenant transaction;
  - `package.json`: `build:skills`, and `build` before `deploy`;
  - tests: tool count and the playbook checks.
- From Step 09, renamed to step 10: `src/`, `widgets/`, `auth-schema.ts`, `drizzle/`, `db/migrations/` 001 to 007, `scripts/`, `policies/`, `evals/`, `test/`, config files.
- Kept for the record: `legacy/` (not run, not type-checked, excluded from the tests).

## Screenshots

- `claude.png`, `chatgpt.png`: _pending_. They should show the monthly-sales-review skill and a company playbook in use, or a note on client support.

## Project defence

- Video link: _pending_ (up to five minutes; see SUBMITTING.md).

## Practice questions

Practice:

## Reflection

What I learned:
What was hard and how I got past it:
What I will learn next on my own:
