# Step 21: Capstone: Stockroom Inventory

Live `/mcp` URL: _To do after deploying_ (the Worker will be `learn-mcp-step-21`).
Project defence video: _To do_ · Demo video (up to 3 minutes): _To do_

> The earlier version of this file, and of all this step's code, is kept unchanged in `legacy/`.

## What I built

Stockroom Inventory runs on the step 20 server, which was rebuilt on steps 13 to 16. Staff of a small distributor run their stockroom by asking Claude or ChatGPT, and the right screen appears in the chat.

- **Tenants and roles.** Each customer company is a tenant. The company, user and role come from the verified token, and the role is re-read from D1 on every request. **Staff** are company members. **Managers** are company admins.
- **Data** (`db/migrations/015_inventory.sql`, Neon, row-level security forced on every table): `suppliers`, `stock_levels` (one row per product: on hand, reorder point, reorder quantity, supplier, unit cost), `stock_movements` (the history of every change), and `purchase_orders` with `purchase_order_lines`. Products are the existing `products` table. The connector role can't delete or truncate anything; it can update only the stock count and an order's status columns.
- **Code:** `src/inventory.ts` (the tools; every query through `forTenant`), three new widgets in `widgets/src/` (`StockTable.tsx`, `ReorderForm.tsx`, `PoCard.tsx`), and the skill `skills/weekly-reorder-review/SKILL.md`.

### The tools

| Tool | Who | Annotations | Screen |
| --- | --- | --- | --- |
| `list_stock` | everyone | read-only | `ui://stock-table` (lowest first, status, "Load more") |
| `show_inventory_dashboard` | everyone | read-only | `ui://dashboard` (step 19's dashboard, reused) |
| `open_reorder_form` | everyone | read-only | `ui://reorder-form` (low items by supplier; submitting drafts an order) |
| `list_suppliers` | everyone | read-only | text |
| `list_purchase_orders` | everyone | read-only | text |
| `get_purchase_order` | everyone | read-only | `ui://po-card` |
| `record_stock_movement` | everyone | write | text; stock can't go below zero |
| `create_purchase_order` | everyone | write (a new draft each call) | `ui://po-card`; costs from the company's records |
| `approve_purchase_order` | managers | write, idempotent | `ui://po-card` |
| `receive_purchase_order` | managers | write, idempotent, **confirmed** | text; adds every line to stock, once |
| `cancel_purchase_order` | managers | **destructive**, idempotent, **confirmed** | text |

Every inventory call is audited, metered against the company's plan, and the write tools share the per-user write rate limit. Results that carry other people's text (supplier terms, order notes) start with the untrusted-data notice.

### Architecture

```mermaid
flowchart LR
  C["Claude / ChatGPT"] -- "OAuth token, Streamable HTTP" --> W["Worker learn-mcp-step-21<br/>/mcp (createMcpHandler)"]
  W -- "membership and role, every request" --> D1[("D1: sign-in")]
  W -- "forTenant: set_config app.tenant_id" --> H["Hyperdrive (caching off)"] --> N[("Neon: inventory + sales<br/>RLS forced")]
  W -- "org:orgId:user:userId" --> DO["Durable Object UserState<br/>rate limits, drafts"]
  W -- "org:orgId" --> DOC["Durable Object (company)<br/>monthly usage"]
  W -- "ui:// resources" --> UI["Widgets: stock table, reorder form,<br/>PO card, dashboard, plan"]
  S["Stripe (test mode)"] -- "signed webhook" --> W
```

## Extras: what I chose and why

The capstone core (sign-in, tenants, Neon with row-level security, screens chosen from intent, security, tests, production deploys and a price) is all in place. I chose two extras:

| Extra | The client's need | Why something simpler isn't enough | What it costs to run |
| --- | --- | --- | --- |
| **Know-how** (Skills over MCP, step 10): the `weekly-reorder-review` skill, plus each company's own playbook | Managers want the same weekly check every time: what's low, what's already on order, what to order and why, following their own reorder rules | A prompt or a long tool description can't carry a multi-step procedure and per-company rules. The skill is versioned and served only through this server, and the playbook only to its own company | Nothing extra: two small files served by the same Worker. **Fallback** for clients without the skills extension: the files are also listed as resources, and `get_company_playbook` is a plain tool |
| **Self-serve plans and billing** (step 20) | Stockroom sells this product to many small companies, so each one must be able to start free and upgrade without a sales call | Invoicing by hand doesn't scale to many small customers, and without limits checked on every call one company could run up the shared costs | Stripe's fee on each payment (none in test mode). The usage counter is a Durable Object per company, inside the Workers Paid plan |

**Extras I left out** (the sales server's code for these is still in the Worker; see the decision below):

- **Reference data and starter prompts:** the skill covers the weekly check, so prompts would repeat it.
- **Company sign-in (SSO):** no client company has asked to use its own identity provider yet.
- **Enterprise tier:** every early customer is a small company that fits the shared tables.
- **Search by meaning:** the product doesn't answer questions from documents.
- **Fast, slightly stale data (KV):** stock must be exact, so it is always read from Neon.
- **Consistent per-user state (drafts):** the reorder form builds a whole order in one step, so no draft is needed over several messages.
- **Background work (Queues):** stock counts are entered a few lines at a time; no bulk CSV import is needed yet.
- **Multi-step job with waiting (Workflows):** approval is a single manager action; nothing has to wait for a delivery confirmation yet.
- **Long-running work (Tasks):** every inventory answer is quick; there is no month-end valuation report yet.
- **Events:** the dashboard and the weekly skill show low stock; no client has asked for alerts.
- **Directory listing:** Stockroom sells directly to its customers for now. (`DISTRIBUTION.md` from step 20 is kept for later.)

> ⚠️ **A decision for you.** The capstone README (prompt 3) says to remove the sales-specific code. I kept it, because removing it means deleting files, which you asked me not to do. So the Worker still has the 33 sales tools and their extras (queues, Workflows, tasks, events, search). Before you submit, decide whether to remove them, which makes the product match the "simplest design" the capstone grades, or to keep them and say why here.

## Evaluation

- `evals/inventory-prompts.json`: 25 realistic prompts from staff and managers, each with the expected tool, arguments and screen. Validate them with `EVAL_SET=inventory npm run evals` (free, no model call).
- Live run: set `MCP_URL` (your staging `/mcp`) and `MCP_ACCESS_TOKEN`, plus `ANTHROPIC_API_KEY`, then run `EVAL_SET=inventory npm run evals`. **This calls the Claude API and costs money**, so run it only when you choose to.
- Manual run in claude.ai, Claude Desktop and ChatGPT: _To do._ Record each prompt's result here.

| Client | Prompts passed (of 25) | Notes |
| --- | --- | --- |
| claude.ai | _To do_ | |
| Claude Desktop | _To do_ | |
| ChatGPT | _To do_ | |

## Setup for a new client

1. Create the resources (you approve each one): a new Neon project, or a branch `step-21` from `step-20`; a D1 database `learn-mcp-step-21-auth`; a KV namespace; the queues; and a Hyperdrive config with caching off. Put every ID into `wrangler.jsonc`, replacing the zeros.
2. `npm ci`, then `npm run db:migrate -- --target all` (applies `001` to `015_inventory.sql`), and `npx wrangler d1 migrations apply learn-mcp-step-21-auth --remote`.
3. Secrets with `wrangler secret put`: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `CONFIRMATION_KEY`, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` (Stripe **test mode**). Set the Stripe test price IDs in `wrangler.jsonc`.
4. Load the client's suppliers and stock. The migration seeds only `demo-org`, and `npm run db:seed` copies the demo sales data but **not** suppliers or stock. (I proposed adding that to the seed script, but that change was declined, so add a new company's suppliers and stock by hand for now.)
5. `npm run deploy:staging`, then `npm run smoke`. After that, `npm run deploy:production` (CI does this by manual dispatch).
6. Connect in Claude and ChatGPT, sign in, and run the acceptance tests in `CLIENT.md`.

## Known limits and fallbacks

- **One warehouse per company.** Stock is one number per product.
- **Orders aren't sent to suppliers.** Approving marks an order approved; sending it is up to the manager.
- **The dashboard shows the 8 lowest items and the 5 newest open orders.** `list_stock` has the full list.
- **Clients without elicitation** get the two-call confirmation (a `confirmation_token`) for receiving and cancelling.
- **Clients without MCP Apps** get the same answer as text.
- **Clients without the skills extension** read the skill as a resource.
- **The Workers-runtime tests can't run on this PC** until the Microsoft Visual C++ Redistributable (x64) is installed. The Node suite runs everything else.

## Demo script (3 minutes)

1. As staff: "What's running low?" → the stock table, lowest first.
2. "Get the restock ready." → the reorder form; submit one supplier → a draft purchase-order card.
3. "Approve it." → refused: staff can't approve.
4. As a manager: "Approve PO-…" → approved. "The delivery for PO-… arrived." → asks to confirm → stock goes up, once.
5. "We found 3 broken GAD-A." → recorded; then try to take out more than is on hand → refused, nothing changed.
6. "How's our stock?" → the stock dashboard.
7. As a user of another company: "Show PO-…" → not found.

## Price

The step 20 plans: **Free** ($0, 300 units a month), **Pro** ($29, 5,000 units) and **Business** ($99, 25,000 units). A small distributor with 5 to 10 staff uses about 2,000 to 3,000 units a month, which fits Pro. The costs behind it are in `CLIENT.md`: Workers Paid at $5 a month for the whole product, a shared Neon plan, and Stripe's fee per payment. Even a few paying companies cover them. A bespoke build for one client would be invoiced instead.

## Which service I would sell first

I would sell **a done-for-you "inventory assistant" setup**: connect a distributor's existing product and supplier data to this MCP server, tune reorder points with them, and train their staff to run stock checks from Claude. I would sell it first to small distributors already using Claude or ChatGPT (10–50 staff), priced per company per month with a one-off setup fee, because they feel stockouts immediately and need no new app to adopt it.

## Verification (2026-12-13, on this PC, nothing deployed)

- Typecheck (server and widgets): **PASS**.
- Architecture check: **PASS** (7 rules, no boundary crossed).
- `npx vitest run`: **24 files, 445 / 445 pass**. These include the new `test/inventory.test.ts` (13 tests: stock, movements, the order flow and its roles and confirmations, the dashboard, the write limit, **tenant isolation** and injection), the inventory widget render tests, the 25 inventory eval prompts, and the updated migration, tool, widget, skill and security tests.
- `npm run build`: **PASS**.
- `npx wrangler deploy --dry-run` for production and staging: exit 0, 10,105 KiB (**2,421 KiB gzipped**, under the free plan's 3 MiB).
- Eval sets: general 30, dashboard 20, inventory 25 prompts: all valid (validation only; no model was called).
- **Not run here:** the Workers-runtime suite (`npm run test:workers`), because `workerd` can't start on this PC without the Microsoft Visual C++ Redistributable (x64). Nothing has been deployed, and no cloud resource or migration was created or applied.

## Practice questions

Practice: _To do (your answers on one line, before opening the answers)._

## Still needs you

- Create the cloud resources, apply the migrations, set the secrets and deploy (each one only when you approve it).
- Run the acceptance tests with a client and fill in `CLIENT.md`; save `claude.png` and `chatgpt.png`.
- Record the project defence and the demo video; add the links at the top.
- Decide about the kept sales code (above).
- Commit in GitHub Desktop and tag `step-21-done`.

## Reflection (you write this in your own words)

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
