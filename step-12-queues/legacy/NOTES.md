# Step 12: Background Work with Queues

Live `/mcp` URL: https://learn-mcp-step-12.amnasahar-best.workers.dev/mcp

## What was built
- `bulk_import_orders`: validates CSV header (`customer_id,product_id,quantity,order_date`)
  and size, creates an `imports` row for the company, records unreadable rows with a
  reason, splits valid rows into batches of 50 and sends them to the queue with the
  tenant envelope, then returns an import ID immediately.
- Queue consumer: re-checks the user's membership on every message, reads the company
  from the envelope (never the file), validates each row, writes orders idempotently
  using a deterministic order ID (`imp-<importId>-<rowNumber>`) and records per-row
  failures. Data errors are recorded (no retry); transient DB errors throw so the batch
  retries, then lands in the dead-letter queue.
- Dead-letter consumer: marks any rows still pending as failed with a reason so the
  import finishes instead of waiting forever.
- `get_import_status`: rows done, rows failed with reasons, and whether the import is done.
- Migrations: `005_orders_table.sql` (a missing table from the earlier steps) and
  `013_order_imports.sql` (imports + import_rows with RLS and connector grants).
- Wrangler: `learn-mcp-step-12-order-imports` queue plus a `-dlq`, batch size 50,
  max_retries 3.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 37 tests pass, including CSV parsing, batching, deterministic order IDs,
  idempotent re-delivery (order inserted once), and a removed user's batch being refused.
- `npx wrangler deploy --dry-run`: bundles and shows the queue, DO and other bindings.
- wrangler.jsonc has real resource IDs (D1, KV, Hyperdrive, Queues `ORDER_IMPORTS_QUEUE` + DLQ, Durable Objects `USER_STATE`).

## Still needs the learner
- Create the queues: `npx wrangler queues create learn-mcp-step-12-order-imports` and
  `npx wrangler queues create learn-mcp-step-12-order-imports-dlq`.
- Create the step-12 Cloudflare/Neon resources — wrangler.jsonc already references them.
- Apply migrations (005, 013) to the step-12 Neon branch.
- Set `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `DATABASE_URL` as Wrangler secrets.
- Deploy, test in Claude and ChatGPT, add screenshots, tag `step-12-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
