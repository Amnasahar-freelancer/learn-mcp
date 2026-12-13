# Step 15 notes: Events

Live `/mcp` URL: NOT DEPLOYED YET (see "Deployment status" below).

This step was rebuilt on 2026-12-12 from the current step 14 (React MCP App widgets, pgvector search, skills, Tasks), because the first step 15 build descended from the old step 14. The first build, with its notes, is kept unchanged in `legacy/`.

## What this step adds

Two events, through the MCP Events extension (`io.modelcontextprotocol/events`), plus a fallback tool:

| Event | When | Payload (`data`) |
|---|---|---|
| `order.created` | `create_order` or `submit_draft` saves a new order | `orderNumber`, `orderDate`, `customerName`, `total`, `itemCount` (never the customer's email) |
| `sales.threshold_reached` | this month's sales reach the company's `salesThreshold` (set with `update_company_settings`; `0`, the default, means off) | `month`, `total`, `threshold`. At most once per company per month |

- `events/list`: both events, their JSON Schemas, and their delivery mode (`poll`).
- `events/poll`: one event name per request. A `null` cursor means "from now"; the result carries the next `cursor`, `hasMore` and `nextPollMs` (30 seconds).
- `list_recent_events` (tool): the same events for clients without the extension. It shows the latest events, or those after a cursor, each with a suggested next step.

## How an event travels (`src/events.ts`)

1. **Outbox.** `create_order` and `submit_draft` write the event to `event_outbox` in the order's own transaction. A rolled-back order leaves no event, and a committed order always has one.
2. **Queue.** After the commit, the tool sends the event IDs, in the tenant envelope, to `learn-mcp-step-15-events`. The tool never waits for a client. If the send fails, the order still succeeds and the event stays unpublished.
3. **Publish.** The `queue()` consumer re-checks the envelope (the company must still exist), then gives each event its place in the company's stream (`published_seq` 1, 2, 3 …) under a per-company advisory lock. Delivery is at least once, and publishing an already-published event changes nothing.
4. **Read.** `events/poll` and `list_recent_events` show only published events, in stream order, so a cursor never skips one.
5. **Self-healing.** `list_recent_events` re-sends any event still unpublished after 60 seconds. The dead-letter queue only logs, because the event is still in the outbox.

**Duplicates.** Every event has a stable `eventId` (`evt-` plus 24 hex characters). A client that sees it twice ignores the copy. A duplicate queue delivery publishes nothing twice, and `dedupe_key` stops two racing orders from sending two threshold events for one month.

## Why poll only, and where subscriptions live (the trade-off)

The Events extension offers poll, push (`events/stream`) and webhook delivery.

- **Poll** suits this stateless Worker. The client keeps its position in an opaque cursor, so the server holds no per-client state, and there is no subscribe step.
- **Push** needs one long-lived request per subscription with heartbeats, which a stateless Worker does not hold.
- **Webhooks** need persisted subscriptions and a signed POST to a URL the server must check itself (https only, no private or local address, no redirects). They are left out on purpose.

The README offered two homes for subscriptions and threshold state: each user's `UserState` Durable Object, or one Durable Object per company. With poll delivery there is nothing to subscribe, so neither is needed:

- **Subscription:** the client's cursor is its subscription.
- **"Last threshold sent":** a unique `(org_id, dedupe_key)` row in Neon, written in the same transaction as the order that crossed it. That is stronger than a Durable Object here: it is transactional with the order, and correct when two members' orders cross the threshold at the same moment.

**The cost:** adding webhooks later would need a subscription store. One Durable Object per company (`org:<orgId>:events`) would be the natural place, with one place to fan out.

## Example flow: from an event to a task or a widget

1. An admin sets a threshold: "Set our monthly sales threshold to 5000" calls `update_company_settings` with `salesThreshold: 5000`.
2. A rep places orders with `create_order` (or the order form widget). Once this month's sales reach 5,000, `sales.threshold_reached` is recorded with the order that crossed it.
3. The next poll (or `list_recent_events`) returns it with the suggested action: offer a sales report.
4. The model offers to start one. `generate_sales_report` runs it as a background **task** (step 14), and its status screen widget shows progress.
5. For `order.created`, the suggested action is `list_orders`, which shows the **orders table widget** with the new order.

## Client support for the Events extension

Check the current status in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) when you test, and record what you see here. If a client does not support Events, the rest of the server still works there, and `list_recent_events` gives the same events.

- claude.ai / Claude Desktop: TO CHECK when testing.
- ChatGPT: TO CHECK when testing.

## Verification (2026-12-12)

- Typecheck (`tsc --noEmit`): PASS.
- Tests (`vitest run`): PASS, 362 of 362. That is step 14's 343 (the guard tests now include the new table and tool) plus 19 in `test/events.test.ts`:
  - the outbox, including a rolled-back order and a failed send;
  - the threshold: once per month, off at 0, not below it;
  - publishing: a duplicate delivery, per-company numbering, malformed and orphaned messages, the DLQ, retry on failure;
  - `events/poll`: null cursor, paging, a bad cursor, bad arguments;
  - tenant isolation: a forged envelope, and another company polling from 0;
  - `list_recent_events`.
- Re-run in this folder (2026-12-12) after `npm ci`: `npm run typecheck` (wrangler types, tsc, tsc -p widgets) exit 0; `vitest run` 19 files, 362 tests pass; `npm run build` and `wrangler deploy --dry-run` exit 0 (all IDs still zero placeholders). Before `npm ci` this folder's `node_modules` was the first build's and the typecheck failed on missing packages; the earlier results above came from step 14's packages (the same lockfile).
- Build (`npm run build`) and dry-run (`wrangler deploy --dry-run`): PASS. The dry-run shows `env.EVENTS (learn-mcp-step-15-events)`.
- Workers-runtime tests (`npm run test:workers`): NOT RUN. `workerd.exe` cannot start on this machine (0xC0000135, a missing DLL).

## Deployment status

Not deployed. Steps 14 to 21 go to a **second free Cloudflare account**, because the first account's Hyperdrive limit (10 of 10) is full. To do when that account is ready (each needs the learner's approval):

- [ ] In the second account: D1 `learn-mcp-step-15-auth` (apply `drizzle/` migrations), KV `learn-mcp-step-15-settings`, queues `learn-mcp-step-15-order-imports`, `-order-imports-dlq`, `-events` and `-events-dlq`, Hyperdrive `learn-mcp-step-15-shared` (caching off). Put their IDs in `wrangler.jsonc` (all are zero placeholders now).
- [ ] Neon: branch `step-15` from `step-14`, then `npm run db:migrate -- --target all` (adds `013_events.sql`, additive).
- [ ] Secrets: `BETTER_AUTH_SECRET` (new) and `BETTER_AUTH_URL` (the new account's workers.dev URL).
- [ ] Deploy, then check `/mcp` returns 401 with `WWW-Authenticate`, sign in from Claude and ChatGPT, and trigger each event (one `create_order`; set a low `salesThreshold`, then one more order).

## Submission items only you can do

- Screenshots `claude.png` and `chatgpt.png`, the project defence video link, and the three **Reflection** lines (what you learned, what was hard and how you got past it, what you will learn next), in your own words.
