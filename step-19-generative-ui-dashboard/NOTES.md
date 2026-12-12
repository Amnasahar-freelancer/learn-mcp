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
