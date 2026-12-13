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

## Verification status (2026-12-12)

Checked by Claude Code on the learner's machine. Nothing here was deployed.

- Typecheck (`tsc --noEmit`): PASS.
- Tests (`vitest run`): PASS, 49 of 49. These run in Node with stand-ins, not in the Workers runtime.
- Dry-run build (`wrangler deploy --dry-run`): PASS.
- Live deployment: NOT DEPLOYED. `https://learn-mcp-step-15.amnasahar-best.workers.dev/mcp` returns Cloudflare error 1042 (no Worker).
- OAuth, database, live tools and live tenant isolation: NOT TESTED, because there is no deployment.

### Blockers

1. **Hyperdrive limit.** The Cloudflare account uses 10 of the Free plan's 10 Hyperdrive configs (steps 06 to 12). This step has no config of its own, and `wrangler.jsonc` still has placeholder IDs for D1 and Hyperdrive, so it must not be deployed yet.
2. **Built on the old step 14.** This step's code descends from the old step 14 (now in `step-14-tasks/legacy/`), not the current step 14. It has no React widgets through `@modelcontextprotocol/ext-apps` (its widgets are hand-written HTML strings) and no pgvector search. Rebuilding it from the current step 14 needs the learner's approval, because it replaces this step's code.
3. **Workers runtime unavailable on this machine.** `workerd.exe` exits with 0xC0000135 (a DLL is missing; the Microsoft Visual C++ Redistributable x64 is likely needed), so `wrangler dev` and Workers-runtime tests cannot run here.
