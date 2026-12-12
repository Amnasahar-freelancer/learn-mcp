Live `/mcp` URL: https://learn-mcp-step-09.amnasahar-best.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

> **Status (2026-12-12):** deployed (version `36062085-c667-4862-8fbb-26a9ea06e4c9`)
> after the production setup below and 34 of 34 live tenant-isolation checks
> passed (see TENANCY.md, "Evidence"). 215 tests pass, both type checks are
> clean. Checked live: the home page, sign-in page and Better Auth API answer;
> OAuth discovery (protected resource and authorization server metadata, PKCE
> S256, client ID metadata documents) works; `/mcp` refuses a missing or forged
> token and the old `x-test-auth` header with 401 and points to the metadata.
> **Not complete yet:** testing in Claude and ChatGPT (checklist below), the
> `claude.png` and `chatgpt.png` screenshots, the practice answers and the
> reflection, the commit and the `step-09-done` tag.

## How this step was rebuilt

An audit of the first Step 09 build found that its widgets never rendered and
that sign-in could not work:

- tools pointed at their screens through a made-up `structuredContent.ui`
  field, the resources used plain `text/html`, and the resource handlers always
  served placeholder text; `@modelcontextprotocol/ext-apps` was not used;
- the hand-written `widgets/dist/*.html` used invented globals, fetched `/mcp`
  without a token, and put database text into `innerHTML` (an XSS hole);
- Better Auth had no OAuth server plugin, a production `x-test-auth` header
  skipped sign-in, two D1 writes never ran (`.bind()` without `.run()`), and
  the tenant lookup read a `tenants` table that D1 does not have.

So the server was rebased on the Step 08 code, as the README's first prompt
asks ("Copying a step" in AGENTS.md), and the widgets were rebuilt on the
standard MCP Apps API. **Nothing was deleted:** every replaced file is in
`legacy/` with checksums (`legacy/MANIFEST.sha256`, 23 files;
`legacy/widgets/MANIFEST.sha256`, 7 files). Step 08 was only read.

## What was built

The Step 08 server (16 tools; the 15 from step 8 plus `open_order_form`) now
shows three fixed screens in the chat. The model picks the screen by picking
the tool; each tool fills its screen with the signed-in company's data.

| Tool | Screen (`ui://`) | What the user sees and can do |
|------|------------------|-------------------------------|
| `list_orders` | `ui://orders-table` | A table of orders, newest first (order, date, customer and email, units, total). **Load more** calls `list_orders` again through the host with the same filters and the `nextCursor`. |
| `get_sales_summary` | `ui://sales-chart` | Revenue, orders and units for the period, and one bar per month, product or customer. **Month / Product / Customer** buttons call `get_sales_summary` again with the same dates, to regroup without asking the model. |
| `open_order_form` (new, read-only) | `ui://order-form` | A form with the company's customers and products (at most 50 of each, with catalog prices). **Create order** calls `create_order` through the host, shows the new order number or the server's error, and tells the model with `updateModelContext`. The form then locks until "Start another order", so one click can never create an order twice. |

`create_order` itself has no screen: when the user has given every detail, the
model calls it directly.

### How a tool gets its screen (book lesson 20.3)

- **Server (`src/widgets.ts`, `src/index.ts`):** `registerAppResource` serves
  each page with the MIME type `text/html;profile=mcp-app`
  (`RESOURCE_MIME_TYPE`); `registerAppTool` gives each widget tool
  `_meta.ui.resourceUri` (ext-apps also sets the older flat `ui/resourceUri`
  key). Only the standard `@modelcontextprotocol/ext-apps` API is used,
  nothing Claude- or ChatGPT-specific.
- **Page (`widgets/src/`):** React components. `useApp` from
  `@modelcontextprotocol/ext-apps/react` connects to the host; the tool input
  and result arrive through `ontoolinput` and `ontoolresult` (set before
  `connect()`, so the first result is never missed); `callServerTool` calls a
  tool back; `useHostStyles` applies the host's theme (`data-theme`) and
  standard style variables, with light and dark fallbacks in `styles.css`.
  `autoResize` keeps the frame as tall as its content.
- **Build (`scripts/build-widgets.mjs`, `npm run build:widgets`):** esbuild
  (already a dependency) bundles each `widgets/src/entries/*.tsx` with React and
  the MCP Apps client into **one inline `<script>`**, inlines the CSS, and writes
  the three pages as strings into `src/widgets/html.generated.ts`, which the
  Worker imports. The sandbox's content security policy blocks scripts from a
  CDN, so nothing is fetched at run time and the resources declare no CSP
  domains. `npm run deploy` builds first; `npm run build:widgets -- --check`
  reports a stale file without writing it, and a test fails if it is stale.
- **Size:** about 623 KB per page (React-DOM about 205 KB, zod 189 KB, the MCP
  client 160 KB); the generated module is 1.9 MB, 536 KB gzipped. The build
  drops zod's 62 unused error-message locales (about 255 KB per page), keeping
  English; a test runs each bundle to prove it still initialises.

### A text answer behind every screen (book lesson 20.9)

Every widget tool still returns a short text answer and `structuredContent`.
A host without MCP Apps ignores `_meta.ui` and shows the text, so the server
works the same way there. The pages read `structuredContent`, never parse the
text.

### Safety

- **Untrusted text is shown as text (book lesson 20.7).** Customer and product
  names come from the database, so React renders them as text; no widget turns
  a string into markup, and a test scans the widget source for
  `innerHTML`-style APIs. Tests render an `<img src=x onerror=alert(1)>` name in
  all three widgets and check it comes out escaped.
- **Tenant isolation.** The pages are the same for every company and hold no
  data. A page gets data only from its tool's result, or by calling a tool
  through the host, which sends the user's own token: every call is checked
  again by `requireMcpAuth`, the D1 membership lookup, `forTenant` (company set
  per transaction) and row-level security. No tool takes a company or user ID.
  See TENANCY.md.
- **Payload size.** Results stay small: at most 50 orders per page, 50 groups,
  or 50 customers and 50 products for the form.

### Fixed screens, not open ones (book lesson 20.10)

The model chooses one of three fixed screens and fills it with data; it never
writes page code. Screens composed from approved parts come in step 19; open
screens, where the model writes the HTML, are out of scope because they are
hard to keep safe.

## Letting the model choose the screen

Each widget tool's description says what the user asks for, which screen it
shows, and which tool to use instead. Prompts that should each produce a
different screen:

| Prompt | Expected tool and screen |
|--------|--------------------------|
| "Show me last month's orders." / "What has Alice Chen ordered?" | `list_orders`: orders table |
| "How are sales going this year?" / "Which products sell best?" | `get_sales_summary`: sales chart |
| "I want to enter a new order." / "Open the order form." | `open_order_form`: order form |
| "Order 3 of WID-A for alice.chen@example.com." | `create_order` directly: no screen, text answer |

These are expectations from the descriptions; they have not yet been tried in
a client.

## Production resources

| Resource | Value (2026-12-12) |
|----------|-------------------|
| Worker | `learn-mcp-step-09`, version `36062085…` (`npm run deploy`). Before: `577a52a1…` (2026-12-09), the broken build |
| D1 | `learn-mcp-step-09-auth` (`a6dcd65a…`): `drizzle/0000` and `0001` applied. Before: empty |
| Neon | project `crimson-grass-13423163`, branch `step-09` (`br-jolly-bird-bi8udoyu`, endpoint `ep-blue-paper…`), parent `production` = Step 08's branch (`ep-shy-brook…`). `step08_shared` (001–007, inherited) and `step09_ent` (001–007 applied), pgvector |
| Connector role | `step08_connector` on the `step-09` branch: LOGIN, no BYPASSRLS, not superuser, new password (Step 08's branch keeps its own) |
| Hyperdrive | `learn-mcp-step-09-shared` (`91f18408…`) → `step08_shared` and `learn-mcp-step-09-enterprise` (`196325c3…`) → `step09_ent`, both as `step08_connector`, caching **disabled**. Before: both `neondb_owner` on an old endpoint, caching on |
| KV | `SETTINGS` (`19ca07ac…`) |
| Secrets | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`; the old `DATABASE_URL` is unused and can be deleted |
| Workers AI | `AI` binding |
| Local only (git-ignored) | `.env.owner` (owner connection strings for the `step-09` branch) and `.env` (connector strings for `wrangler dev`) |

The connector role keeps its Step 08 name, `step08_connector`: it is created
by migration 006, and the migration runner refuses a file edited after it ran.

## Testing checklist for Claude and ChatGPT

The server is deployed and checked from the command line (see Status); the client tests below are not done yet. Record results and differences here.

- [ ] Connect: claude.ai (custom connector), Claude Desktop, ChatGPT (custom MCP server); OAuth sign-in and the company choice work in each.
- [ ] Rendering: each of the three prompts above shows its screen; no blank frame (if blank, check the frame's own console for CSP errors).
- [ ] Theming: light and dark both readable; follows the host when it switches.
- [ ] Callbacks: Load more appends the next page; regrouping redraws the chart; the form creates exactly one order and the model then knows its number.
- [ ] Errors: a database error and "no sales data yet" show a message, not a blank screen; an unknown SKU from the form shows the server's error and saves nothing.
- [ ] Isolation: two companies, each sees only its own rows on every screen.
- [ ] Fallback: a client without MCP Apps (or the MCP Inspector) shows the text answers.
- [ ] Differences between clients: _to record_.

## Tests

`npm test`: **215 tests in 11 files, all passing.** `npm run typecheck`
(`wrangler types`, `tsc`, `tsc -p widgets`) is clean.

| File | Tests | What it covers |
|------|-------|----------------|
| `test/widgets.test.ts` (new) | 13 | the three `ui://` resources are listed and read with the MCP Apps MIME type; each page is one self-contained script with no external loads and runs without throwing; pages are the same for every company; the generated file is up to date; each widget tool points at a listed resource and no other tool has one; descriptions name their screen; text answers behind every screen; `open_order_form` creates nothing and offers only the caller's company's choices; Load more and regroup stay in the caller's company |
| `widgets/test/render.test.tsx` (new) | 20 | each screen rendered with `react-dom/server`: rows, bars, form options, loading, error and empty states; markup in names is escaped; no widget source writes HTML from a string; the form's checks match the server's; result readers tolerate bad input |
| `test/tools.test.ts` | 41 | every tool through the real MCP handler and real SQL (now 16 tools) |
| `test/tenancy.test.ts` | 30 | the cross-tenant suite on real SQLite and two real Postgres tiers (now including `open_order_form`) |
| `test/matrix.test.ts` | 11 | the data matrix and planted bugs (now including the order form's query) |
| `test/search.test.ts` | 28 | search by meaning (Step 08) |
| `test/migrations.test.ts` | 25 | the Neon migrations, RLS and the connector role |
| `test/index.test.ts` | 21 | routing, sign-in and the tenant check |
| `test/companies.test.ts` | 19 | invitation codes and the company choice in the OAuth flow |
| `test/seed-guard.test.ts` | 5 | seeding needs an exact `--confirm` |
| `test/no-backdoor.test.ts` | 2 | no `x-test-auth`-style login, in the source or at the front door |

Search thresholds (`src/search-config.ts`) are Step 08's measured ones: 0.55
for policies and 0.575 for products with bge-m3.

## Files

- New: `widgets/src/` (three widgets, `shared.tsx`, `styles.css`, `entries/`),
  `widgets/tsconfig.json`, `widgets/test/render.test.tsx`,
  `scripts/build-widgets.mjs`, `src/widgets.ts`,
  `src/widgets/html.generated.ts` (generated; commit it), `test/widgets.test.ts`.
- From Step 08 (renamed to step 09): `src/`, `auth-schema.ts`, `drizzle/`,
  `db/migrations/`, `scripts/`, `policies/`, `evals/`, `test/`, config files.
- Kept for the record: `legacy/` (not run, not type-checked, excluded from the
  tests).

## Screenshots

- `claude.png`, `chatgpt.png`: _pending_, a widget rendering in each client.

## Practice questions

Practice:

## Reflection

What I learned:
What was hard and how I got past it:
What I will learn next on my own:
