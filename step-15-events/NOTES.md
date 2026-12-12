# Step 15: Events

Live `/mcp` URL: TODO_AFTER_DEPLOY

## Client / SDK support note
Events (`io.modelcontextprotocol/events`) is a Beta extension, and as of November 2026 the
client support matrix lists no Events support in Claude and webhook-only support in ChatGPT.
`@modelcontextprotocol/server@2.4.0` also has no runtime Events handler. So this step stores
events durably and serves them through `list_recent_events`, which works everywhere, while the
stored feed is ready for a client that adopts the extension.

## What was built
- Durable `events` table (migration `016_events.sql`) with RLS, so events survive redeploys and
  any copy of the stateless Worker can serve them.
- `order.created` and `sales.threshold_reached` are written **in the same transaction** as the
  order in `create_order`, so a committed order always has its event and a rollback has neither.
  The threshold event fires once per month when the month total first reaches the threshold.
- `list_recent_events`: newest events for the company, optional type filter and limit (the
  fallback for clients without Events support).
- `subscribe_events` / `get_event_subscription`: a per-company delivery preference.
- Payloads stay minimal (order ID, customer ID, total; month, total, threshold) and never carry
  full personal data. Each event has an ID so a repeated delivery can be ignored.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 49 tests pass, including reading the company's events and the subscribe/read-back
  round trip, and the no-`org_id`-input cross-tenant check covers the new tools.
- `npx wrangler deploy --dry-run`: bundles and shows the Workflow, DO and queue.

## Still needs the learner
- Create the step-15 Cloudflare/Neon resources, replace `REPLACE_WITH_STEP_15_*`, apply
  migrations (005, 013, 014, 015, 016).
- Deploy, create an order, then call `list_recent_events` in Claude and ChatGPT. Record the
  Events client-support status you see in this file.
- Add screenshots, tag `step-15-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
