# Step 12: Background Work with Queues

Live `/mcp` URL: https://learn-mcp-step-12.amnasahar-best.workers.dev/mcp

## What was built

- Builds on Step 11 (Better Auth OAuth with sign-in, consent and company
  pages; row-level security; the tenant router; MCP Apps screens; Skills over
  MCP; per-user state in a Durable Object). The first Step 12 build did not,
  and is kept in `legacy/` for the record (see TENANCY.md for why it was
  replaced: a test-only login, no OAuth server, D1 calls that never ran, and
  Step 6's and Step 7's Hyperdrive configs).
- `bulk_import_orders` (admins only, rate-limited like every write tool):
  takes CSV text with the header `customer_email,sku,quantity,order_date` (any
  order and case), at most 1,000 rows and 100,000 characters. It refuses a
  wrong header before recording anything, records the import in the `imports`
  table, records unreadable rows straight away with a reason, splits the valid
  rows into batches of 50 and sends them to `learn-mcp-step-12-order-imports`
  in one `sendBatch` call (all or nothing), each message wrapped in the step 7
  tenant envelope, then returns the import ID. If the queue can't be reached,
  the import is marked failed and the tool says nothing was imported.
- Queue consumer (`queue()` in `src/index.ts`, logic in `src/imports.ts`):
  for each message it validates the message with Zod, re-reads D1 to check
  that the user who started the import is still a member AND still an admin
  of the envelope's company (refuses the import with a reason if not), locks
  the import row and checks it belongs to that company and user, then writes
  each row through `runAsTenant` (the tenant router, RLS set per transaction):
  one order of one product per row, priced from the catalog, numbered
  `IMP-<import>-<row>`. Unknown customers, unknown SKUs and future dates are
  recorded as failed rows with a reason.
- Idempotent: the order number is fixed by import ID and row number and
  inserted with `ON CONFLICT DO NOTHING`; each row's outcome is keyed
  `(org_id, import_id, row_number)`; both are in one transaction per message.
- Which errors retry: database and D1 errors (Neon asleep, connection reset,
  D1 unreachable) retry the message (10 s, 20 s, 40 s …); data errors in a row
  never retry, they are recorded as failed rows; a malformed message is
  acknowledged and logged (a retry can't fix it); a refusal is acknowledged.
  Each message is acknowledged on its own, so one bad batch never re-runs the
  others.
- Dead-letter consumer (`learn-mcp-step-12-order-imports-dlq`): marks every
  row of a message that ran out of retries as failed (`retries_exhausted`),
  never overwriting a row already written, so the import still finishes.
- `get_import_status` (read-only): rows done, rows failed with reasons (first
  10 listed, the rest summarised by kind), rows still waiting, and
  `finished`; with no `import_id` it lists your five most recent imports. Only
  the caller's own imports in the caller's company.
- Migration `db/migrations/010_order_imports.sql`: `imports` and `import_rows`,
  forced RLS, connector role may SELECT/INSERT both and UPDATE only
  `imports.status`, `reason`, `updated_at`.
- Wrangler: producer binding `ORDER_IMPORTS`; consumer batch size 5 messages,
  5 s timeout, `max_concurrency` 2 (keeps Neon connections down), 3 retries,
  then the DLQ; the DLQ consumer has 3 retries of its own.

## Verification (2026-12-12)

- `npm run typecheck` (wrangler types, tsc, tsc -p widgets): clean.
- `npm run test:node`: 16 files, 292 tests pass, including `test/imports.test.ts`
  (duplicate delivery, rollback on a mid-batch failure, removal and demotion
  mid-import, forged envelopes, other users' and companies' imports, DLQ) and
  the migration and cross-tenant matrix tests with both new tables.
- `npm run build` and `npx wrangler deploy --dry-run`: bundle OK, bindings
  `ORDER_IMPORTS`, `DB` (learn-mcp-step-12-auth), `SETTINGS`, `HYPERDRIVE` (learn-mcp-step-12-shared), `USER_STATE`, `AI`.
- `npm run test:workers` could not run on this machine: `workerd.exe` exits
  with 0xC0000135 (a missing DLL). Installing the Microsoft Visual C++
  Redistributable (x64) usually fixes it. Step 11's Workers suite fails the
  same way here, and `npm run dev` needs it too. Deploying does not.

## Deployment (2026-12-12)

Done:
- Neon branch `step-12` (`br-jolly-cake-biwdgbjn`, from `step-11`):
  migrations 001 to 010 applied to `step08_shared` and `step10_ent`. The data
  that was already there is unchanged (591 and 72 orders). `.env.owner` (git-ignored)
  points at this branch's direct host `ep-mute-water-bikjbsoj`.
- D1 `learn-mcp-step-12-auth`: auth migrations `0000` and `0001` applied
  (time-travel bookmark before:
  `00000001-00000000-0000513f-2bc14feea163b7cb5266be3915e0d847`).
- Queues `learn-mcp-step-12-order-imports` and `-dlq`: the Worker is their only
  producer and consumer.
- Deployed: version `60d6aee9-62f2-4f80-bd93-7b77a413d555`
  (2026-12-12T19:44:47Z; code `7a0014a5`, then the secrets). This replaced the
  first Step 12 build (`a19702bd`), which used Step 6's and Step 7's Hyperdrive
  configs and had the `x-test-auth` login. Never roll back to it.
- Secrets: old `DATABASE_URL` deleted; fresh `BETTER_AUTH_SECRET` and
  `BETTER_AUTH_URL`.

Checked live (15/15, with a real OAuth test user):
- Discovery documents and JWKS answer 200. Registration, sign-up, consent and
  the token all work, and a wrong PKCE verifier is refused (400).
- `/mcp` without a token: 401 with `WWW-Authenticate`. A forged token and the
  old `x-test-*` login are refused (401).
- 24 tools, including `bulk_import_orders` and `get_import_status`. Companies,
  settings and `view_draft` (the Durable Object) work.
- Every Neon tool (`bulk_import_orders`, `get_import_status`, `list_orders`, ...)
  answers `database_not_configured`, because there is no Hyperdrive binding yet.

## Database and queue imports, live (2026-12-12)

- Hyperdrive slot: with your approval, `learn-mcp-step-07-shared`
  (`17c99093`) was deleted. Live Step 7 does not use it; live Steps 13 and 14
  used it as `HYPERDRIVE_ENTERPRISE`. Its Neon data was not touched.
- `learn-mcp-step-12-shared` (`568e204e`): the `step-12` branch, `step08_shared`,
  as `step08_connector`, caching disabled. Deployed as
  `8a690b4f-2ac9-4f4f-88ff-0a61d0daf262`.
- Live, with OAuth test users A (seeded with the demo sales) and B (empty):
  - All 10 read-only data tools work.
  - `bulk_import_orders` with `samples/orders-with-bad-rows.csv` answered at
    once with an import ID. The queue consumer finished it:
    - 3 of 8 rows imported as `IMP-<id>-<row>` orders.
    - 5 rows failed with reasons: 3 at parse (quantity 0, an impossible date,
      a bad email) and 2 in the consumer (unknown customer, unknown SKU).
  - Isolation:
    - B gets "not found" for A's import and sees none of A's orders.
    - B importing the same file: 0 of 8 written. A's customers and products
      don't exist in B's company.
- Not exercised live: the dead-letter path (no message ran out of retries)
  and removing a user mid-import. Both are covered by `test/imports.test.ts`.
- Still yours: test in Claude and ChatGPT, take `claude.png` and `chatgpt.png`,
  write the Reflection, and tag `step-12-done`.

## Looking ahead: file uploads

With MCP's File Uploads extension, `bulk_import_orders` would stop taking the
CSV as text. It would return an upload target instead: a pre-signed URL for
Cloudflare R2 under an `org:<orgId>:imports:<importId>.csv` key (built with
`tenantKey`), and the client would send the file there directly, so the rows
never pass through the model's context. Then a call, or an R2 event
notification on the queue, would start the import from the stored file: the
consumer reads it in chunks, so the 1,000-row limit could rise a long way. The
envelope, the authority check and the idempotent writes would stay as they
are.

Practice:

## Reflection (in your own words)

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
