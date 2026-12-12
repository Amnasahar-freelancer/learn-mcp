# CLIENT: Stockroom Inventory

**Client:** Stockroom (a company that sells AI-native back-office software to small
distributors and retailers). Its customers are the tenants.
**Product:** Stockroom Inventory — run the stockroom by asking Claude or ChatGPT, and the
right screen appears in the chat.

## Discovery notes (what the client needs)
- Staff ("member") need to see products, stock levels, suppliers and purchase orders, and ask
  for the low-stock list without learning a new app.
- Managers ("admin") need to create purchase orders and adjust stock, with mistakes caught
  before anything is ordered.
- Every distributor is a separate company; one must never see another's products, suppliers or
  purchase orders.
- Prices are in USD; each company pays a flat monthly price for the product.

## Proposal
A remote MCP server on Cloudflare Workers, connected to Claude and ChatGPT, backed by Neon
Postgres with row-level security. Core tools: `list_products`, `get_stock_level`,
`low_stock_report`, `inventory_overview`, `list_suppliers`, `list_purchase_orders`,
`create_purchase_order`, `adjust_stock`. Screens (MCP Apps widgets): a stock table, a purchase
order card and a KPI dashboard, chosen from intent. Only managers can create orders or adjust
stock; every write is validated and logged.

## Price
- **$149 per company per month** (or a one-off **$2,500 build + $99/month** for a bespoke
  single-client deployment).
- Underlying cost per company at typical use is a few dollars a month on Cloudflare Workers +
  Neon, so the price covers the build, hosting, support and margin. See NOTES.md for the
  breakdown.

## Acceptance test (run with the client before sign-off)
| # | Say / do | Expect | Result |
| --- | --- | --- | --- |
| 1 | "Show my products and stock." | `list_products`, stock table, only this company's rows | |
| 2 | "What's low?" | `low_stock_report` with suggested reorder quantities | |
| 3 | "How is inventory overall?" | `inventory_overview`, KPI dashboard | |
| 4 | As a manager, "order 20 of P-1 from S-1." | `create_purchase_order`, draft PO card, total | |
| 5 | As staff, try the same order | refused, 403 | |
| 6 | "Adjust P-1 by -5: breakage." as manager | `adjust_stock`, movement recorded | |
| 7 | Ask for another company's product id | "not found"; no foreign data | |

## Demo feedback
- (Record what the client said after the demo, and any change you made as a result.)

## Defence / video
- (Add the project-defence and demo-video links in NOTES.md.)
