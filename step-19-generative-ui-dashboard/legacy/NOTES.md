# Step 19: Generative UI Dashboard

Live `/mcp` URL: TODO_AFTER_DEPLOY

## What was built
- **Intent decides the screen.** `chooseDashboard(intent)` (exported, unit-tested) maps the
  user's words to one of three screens: `customers`, `orders`, or `sales` (fallback). This is
  the generative-UI decision — the model passes intent, the server picks the interface.
- **`open_dashboard` tool:** tenant-scoped through `forTenant`; runs the right query for the
  chosen screen (top customers by revenue, most recent orders, or monthly sales) and returns
  the rows plus `ui: ui://sales-dashboard`.
- **`ui://sales-dashboard` widget:** a self-contained HTML dashboard that renders the rows the
  tool returns (`window.__DASHBOARD_DATA__`) as cards, with a title that follows the screen.
- Every dashboard query filters on `current_setting('app.tenant_id', true)`, so a user only
  ever sees their company's data; `open_dashboard` is in the cross-tenant "no id input" suite.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 65 tests pass (chooseDashboard mapping + tenant scoping of `open_dashboard`).
- `npx wrangler deploy --dry-run`: bundles.

## Still needs the learner
- Deploy, then ask two different intents (e.g. "top customers" and "sales by month") and confirm
  two different dashboard widgets in Claude and ChatGPT; save `claude.png` / `chatgpt.png`.
- Note: the widget reads `window.__DASHBOARD_DATA__`; wire it to the host's tool-result channel
  if your client passes results differently, and confirm rendering in both clients.
- Tag `step-19-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:

## Verification status (2026-12-12)

Checked by Claude Code on the learner's machine. Nothing here was deployed.

- Typecheck (`tsc --noEmit`): PASS.
- Tests (`vitest run`): PASS, 65 of 65. These run in Node with stand-ins, not in the Workers runtime.
- Dry-run build (`wrangler deploy --dry-run`): PASS.
- Live deployment: NOT DEPLOYED. `https://learn-mcp-step-19.amnasahar-best.workers.dev/mcp` returns Cloudflare error 1042 (no Worker).
- OAuth, database, live tools and live tenant isolation: NOT TESTED, because there is no deployment.

### Blockers

1. **Hyperdrive limit.** The Cloudflare account uses 10 of the Free plan's 10 Hyperdrive configs (steps 06 to 12). This step has no config of its own, and `wrangler.jsonc` still has placeholder IDs for D1 and Hyperdrive, so it must not be deployed yet.
2. **Built on the old step 14.** This step's code descends from the old step 14 (now in `step-14-tasks/legacy/`), not the current step 14. It has no React widgets through `@modelcontextprotocol/ext-apps` (its widgets are hand-written HTML strings) and no pgvector search. Rebuilding it from the current step 14 needs the learner's approval, because it replaces this step's code.
3. **Workers runtime unavailable on this machine.** `workerd.exe` exits with 0xC0000135 (a DLL is missing; the Microsoft Visual C++ Redistributable x64 is likely needed), so `wrangler dev` and Workers-runtime tests cannot run here.
