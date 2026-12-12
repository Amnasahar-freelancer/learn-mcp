# Step 05 notes: Relational databases and normal forms with Neon

Live `/mcp` URL: https://learn-mcp-step-05.amnasahar-best.workers.dev/mcp

> Status: deployed on 2026-12-11 (version `65550f90`) and tested live end to end: OAuth sign-in, every tool, tenant isolation and auth failures (see "Deployment" at the end).

## What was built

The step 4 server, now backed by Neon Postgres for business data. D1 still holds sign-in data only (Better Auth with the `mcp`, `cimd`, `jwt` and `organization` plugins, carried over from step 4). The KV notes tools are replaced by four read-only tools over a normalized sales schema:

- `describe_schema`: tables, columns, primary keys, foreign keys, UNIQUE and CHECK constraints, and how many rows the caller's company has in each. No sample rows.
- `answer_business_question`: one of ten named questions (`monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `sales_summary`, `price_changes`, `unsold_products`), each a fixed, parameterized query scoped to the caller's company. An optional `limit` (1 to 25) applies to the top-N questions.
- `compare_designs`: runs `monthly_revenue`, `top_customers`, `customer_count` or `units_by_product` against the flat spreadsheet and the normalized tables, and lists the anomalies in the spreadsheet.
- `list_company_members`: admin-only, from step 4.

The model never sends SQL: questions are enums, the company comes from the verified token (re-checked in D1 on every request), and every query runs inside a `READ ONLY` transaction with a statement timeout.

## The flat spreadsheet (migration 001)

`staging.flat_sales` holds a year (2025) of Stockroom's sales for the demo company (`demo-org`): 108 rows, 72 orders, one row per order line, repeating the customer's name, email and city and the product's SKU, name, category and price on every row. Planted problems:

- **Repeating groups:** some rows pack several products into one cell, e.g. `sku = 'GAD-A, TL-01'`, `quantity = '1, 3'`.
- **Update anomaly (city):** Bob Diaz moved from Shelbyville to Ogdenville in September; his older rows still say Shelbyville.
- **Update anomaly (name):** Carol Lee was typed as `C. Lee` on two orders.
- **Price change:** Widget A and Gadget B rose in price on 1 July, so the same product has two prices.
- **Delete anomaly:** Hana Ito has a single order; deleting that row deletes everything known about her.
- **Insert anomaly:** a product cannot exist in the sheet until someone buys it.

Queries that show them on the flat table:

```sql
-- Update anomaly: one customer, two cities
SELECT customer_email, array_agg(DISTINCT customer_city)
FROM staging.flat_sales GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1;

-- Update anomaly: one customer, two names
SELECT customer_email, array_agg(DISTINCT customer_name)
FROM staging.flat_sales GROUP BY customer_email HAVING count(DISTINCT customer_name) > 1;

-- Delete anomaly: customers who appear on one row only
SELECT customer_email, count(*) FROM staging.flat_sales GROUP BY 1 HAVING count(*) = 1;
```

## 1NF: First normal form (migration 002)

**Rule:** each cell holds one value; no repeating groups.

**What breaks it:** `sku`, `product_name`, `category`, `unit_price` and `quantity` can hold comma-separated lists, so "how many TL-01 did we sell?" can't be a simple `WHERE sku = 'TL-01'`, and quantities can't be added without taking cells apart.

**Fix:** `staging.order_lines`, one row per product per order, with real types (`NUMERIC` price, `INTEGER` quantity) and key `(org_id, order_number, sku)`. The split uses `unnest()` over all five arrays side by side, so the first SKU is paired with the first price and quantity. A `DO` block first checks that every packed row's cells hold the same number of values, and stops the migration if not. 108 flat rows become 114 lines.

## 2NF: Second normal form (migration 003)

**Rule:** with a composite key, every other column depends on the whole key.

**What breaks it** in `order_lines` (key `org_id, order_number, sku`):

- `quantity`, `unit_price` need the whole key. Fine.
- `order_date`, `customer_name`, `customer_email`, `customer_city` depend on `order_number` alone (partial dependency).
- `product_name`, `category` depend on `sku` alone (partial dependency).

**Fix:** `categories` and `products` (keyed by `(org_id, sku)`; catalog price is the price on the product's most recent sale), and `staging.orders_2nf` for the order facts, keyed by `(org_id, order_number)`. A `DO` block checks that all lines of an order agree on its date and customer.

## 3NF: Third normal form (migration 004)

**Rule:** no column depends on another non-key column.

**What breaks it:** in `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, not on the order key (order → customer → city). That transitive dependency is exactly why the sheet shows Bob in two cities and Carol under two names.

**Fix:** `customers` (one row per email; generated `customer_id`, since an email can change) and `orders` pointing to the customer by key, plus `order_items`. Where the sheet disagrees with itself, the rule is written down in the migration: the **most recent city** wins (people move), the **most common spelling** of the name wins (a typo shouldn't replace the real name). Then a product that has never sold (`ACC-02 Phone Stand`) is added: the insert anomaly, fixed.

### The copy kept on purpose

`order_items.unit_price` repeats a price that `products.catalog_price` also holds, but it is a different fact: what this customer paid on this day. It must not change when the catalog price changes. Widget A's catalog price is 13.75, and its first-half order lines keep 12.50 (`answer_business_question` → `price_changes` shows this).

### Keys and constraints

Every table has `org_id` (the company from step 4) as the first column of its primary key, and every foreign key includes `org_id`, so a row can never point at another company's row (a test tries this and the foreign key refuses it). Constraints: `NOT NULL` everywhere; `CHECK (quantity > 0)`, `CHECK (unit_price >= 0)`, `CHECK (catalog_price >= 0)`, non-blank names, lower-case emails containing `@`; `UNIQUE (org_id, email)`, `UNIQUE (org_id, name)` on products and categories.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email UK "unique per company"
        text city
    }
    categories {
        text org_id PK
        bigint category_id PK
        text name UK "unique per company"
    }
    products {
        text org_id PK
        text sku PK
        text name UK "unique per company"
        bigint category_id FK
        numeric catalog_price "today's price"
    }
    orders {
        text org_id PK
        text order_number PK
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        text order_number PK, FK
        text sku PK, FK
        int quantity "CHECK > 0"
        numeric unit_price "price paid (copy on purpose)"
    }
```

Every foreign key is composite and includes `org_id`: `orders (org_id, customer_id) → customers`, `order_items (org_id, order_number) → orders`, `order_items (org_id, sku) → products`, `products (org_id, category_id) → categories`.

## Migrations and seed data

- `npm run db:migrate`: applies `db/migrations/NNN_*.sql` in order, each in its own transaction, recording the file name and a SHA-256 checksum in `public.schema_migrations`. A failed file is rolled back completely; a file edited after it ran stops the run ("add a new numbered migration instead"). An advisory lock stops two runs at once.
- `npm run db:status`: applied and pending migrations.
- `npm run db:seed -- <company-id>`: copies the demo company's sample data (including the flat sheet) into your own company in one transaction; refuses if that company already has data. **Without `--confirm <database-name>` it is only a dry run** (it prints the target and changes nothing), because `.dev.vars` points at the live database. The tools tell a company with no data its own ID and this command.
- The scripts read `DATABASE_URL` from the environment or `.dev.vars` and never print it.
- D1 (sign-in) migrations are in `drizzle/`, applied with `npx wrangler d1 migrations apply learn-mcp-step-05-auth`.

Applied to a fresh Neon database (`step05`, Postgres 17) on 2026-12-11: all four migrations applied cleanly, and a second run applied nothing.

## Tests

`npm test`: 59 tests in three files, run against a **real Postgres** (PGlite, Postgres compiled to WebAssembly, a fresh database per run) rather than a mock, and tools called through the real MCP handler over JSON-RPC:

- `test/migrations.test.ts`: runner order/idempotency/checksum/rollback; `org_id` in every primary and foreign key; NOT NULL, CHECK and UNIQUE constraints; cross-company foreign key refused; 1NF split count; revenue reconciles month by month (flat $10,225.05 = normalized); one city and one name per customer; copy on purpose; seed script.
- `test/tools.test.ts`: all ten questions; totals checked against an independent calculation; limits; input validation (SQL, bad enum, bad limits rejected before any connection); tenant isolation for every question and comparison with two companies of different data; smuggled `orgId` argument ignored; empty company; hostile company ID; compare_designs anomalies; describe_schema; READ ONLY transaction refuses a write; missing `DATABASE_URL`; unreachable Neon (no host leaked, connection closed); admin-only members.
- `test/index.test.ts`: tenant resolution fails closed (no row, D1 error, role from D1 not the token, removal takes effect); personal company; PBKDF2 passwords; CIMD redirect refusal; sign-in/consent pages; 401 challenge and metadata; forged unsigned token refused.

`npm run typecheck`: clean (source and tests).

## Deployment

Deployed 2026-12-11 as `learn-mcp-step-05` (version `65550f90-ad0e-42f2-98bd-56e60e618309`). The `DATABASE_URL` secret points at the Neon `step05` database (the old `neondb` is kept unchanged); the D1 auth migration `0000_lame_jubilee.sql` is applied remotely.

Live checks (scripted, against the deployed Worker):

- OAuth: client registration 201, sign-up 200, authorize → consent → callback with code (state matched), token exchange 200 (access token audience-bound to `/mcp`, with `org_id`), refresh-token grant 200.
- MCP: `initialize` (2025-06-18 client) 200; `server/discover` and `tools/list` (2026-07-28) 200 with the four read-only tools; `resources/*` and `prompts/list` return -32601 because this step offers tools only.
- Every tool: `describe_schema`, all ten business questions, all four comparisons and `list_company_members` returned 200 with correct data (revenue $10,225.05, 72 orders).
- Tenant isolation: a second signed-up user made 14 tool calls and saw none of the first user's company data; passing another company's ID as an argument is ignored.
- Auth failures, all 401: no token, garbage token, token with `org_id` edited, unsigned `alg: none` token, token in the query string.
- Input safety: SQL as a question, an injection string, `limit: 1000` and missing arguments are rejected by validation; a call to a non-existent `run_sql` tool is refused; data unchanged afterwards.

To connect: add a custom connector in Claude (Settings → Connectors) or ChatGPT (developer mode → custom MCP server) with the URL `https://learn-mcp-step-05.amnasahar-best.workers.dev/mcp`, OAuth authentication, no client ID or secret. Sign in or create an account on the page that opens, then allow access. A new account's company starts empty: load the sample data with `npm run db:seed -- <your company id> --confirm step05` (the tools show the ID; the first run without `--confirm` is a dry run).

## Reflection

What I learned: how to model a sales schema from a flat spreadsheet through 1NF, 2NF, and 3NF, with org_id in every key for tenant isolation, and how to expose read-only tools with fixed SQL over Neon from a Cloudflare Worker.

What was hard: getting the pg Client mock constructable in Vitest, and handling TypeScript type mismatches between pg's QueryResult and my local PgClient interface.

What I will learn next: step 6 adds Hyperdrive, paginated and transactional tools, and row-level security on Neon.
