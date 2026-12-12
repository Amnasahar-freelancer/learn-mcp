# Step 21: Capstone — Stockroom Inventory

Live `/mcp` URL: TODO_AFTER_DEPLOY

## Architecture
- **Remote MCP server** on Cloudflare Workers, Streamable HTTP at `/mcp`, `createMcpHandler`
  (SDK v2), created per request from the verified tenant context.
- **Data:** Neon Postgres through Hyperdrive; business tables carry `org_id` and row-level
  security is enabled and forced (`current_setting('app.tenant_id', true)`). New in this step
  (`db/migrations/018_inventory.sql`): `suppliers`, `stock_levels`, `stock_movements`,
  `purchase_orders`, `purchase_order_lines`, all tenant-scoped and normalized to 3NF (products
  already exist from step 4).
- **Boundaries:** tools never import the driver; they call `tenantRouter`/`forTenant` (see
  `ARCHITECTURE.md`, enforced by `scripts/check-architecture.mjs`).
- **Auth/roles:** the company and role come from the verified token, re-checked per request.
  Managers are `admin`; staff are `member`. Writes (`create_purchase_order`, `adjust_stock`)
  are admin-only and rate-limited.
- **Screens:** `ui://stock-table`, `ui://purchase-order`, `ui://inventory-kpi`, plus the carried
  dashboard, orders and plan widgets. The model chooses the screen from intent.

## Core tools
| Tool | Read/Write | Notes |
| --- | --- | --- |
| `list_products` | read | products + stock + status, cursor paginated, name search |
| `get_stock_level` | read | one product; status and suggested reorder |
| `low_stock_report` | read | on_hand <= reorder_point, with suggested reorder |
| `inventory_overview` | read | product count, stock value, low and out counts (KPI widget) |
| `list_suppliers` | read | contact and terms |
| `list_purchase_orders` | read | supplier, status, line count, total |
| `create_purchase_order` | write | admin-only; validates supplier/products/quantities; draft, no stock change |
| `adjust_stock` | write | admin-only; records a movement; refuses negative stock |

Inventory logic lives in `src/inventory.ts` (`stockStatus`, `suggestReorderQty`, `lineTotal`,
`validatePoLines`), unit-tested.

## Extras chosen (and why)
- **Screens in the chat (Core)** — stock table, PO card, KPI dashboard.
- **Billing/price (Core)** — carried from step 20: plans, usage, and the price below.
- **Security (Core)** and **proven/observable (Core)** and **production (Core)** — carried from
  steps 16–18 (threat model, tests, evals, CI, staging/production configs).
- Extras specifically for this product: **Events** (`stock.low`, `po.approved`,
  `delivery.received` via the carried events table/tools) and **per-user drafts/rate limits**
  (carried Durable Object). Each is justified by the client's need to know when stock runs low
  and to prepare orders over several messages.

## Evaluation results
- Automated: `npm run evals` validates the 30-prompt set (dry run without API keys).
- Manual: run the acceptance test in CLIENT.md in Claude and ChatGPT; fill the table and save
  `claude.png` / `chatgpt.png` (three different intent-driven screens).

## Setup steps
1. `npm install`.
2. Create/refresh the Neon branch, apply `db/migrations/*.sql` (through `018_inventory.sql`).
3. Set `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, Hyperdrive IDs, and (optional) Stripe links.
4. `npm run dev`; test with the MCP Inspector, then deploy with `wrangler deploy`.
5. Connect in Claude and ChatGPT and run the acceptance test.

## Demo script (up to 3 minutes)
1. "Show my products." → stock table.
2. "What's low?" → low-stock list with reorder suggestions.
3. "How is inventory overall?" → KPI dashboard.
4. As a manager: "Order 20 of P-1 from S-1." → draft PO card with total.
5. As staff, try the same → refused.
6. "Adjust P-1 by -5: breakage." → stock movement, new level.
7. Ask for another company's product → not found.

## Price
$149 per company per month (or $2,500 build + $99/month bespoke). Costs at typical use
(Cloudflare Workers paid plan, Neon, Hyperdrive, D1/KV/Queues/Workflows) are a few dollars per
company per month; the price covers the build, hosting, support and margin.

## Which service I would sell first
I would sell **a done-for-you "inventory assistant" setup**: connect a distributor's existing
product and supplier data to this MCP server, tune reorder points with them, and train their
staff to run stock checks from Claude. I would sell it first to small distributors already using
Claude or ChatGPT (10–50 staff), priced per company per month with a one-off setup fee, because
they feel stockouts immediately and need no new app to adopt it.

## Still needs the learner
- Deploy with your Cloudflare/Neon accounts; run the acceptance test in both clients; save
  `claude.png` / `chatgpt.png`.
- Record the project defence (up to 10 minutes) and the demo video (up to 3 minutes); links above.
- Do the required reading and personalize the "which service" paragraph.
- Tag `step-21-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
