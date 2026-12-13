# Step 19: Generative UI: An Intent-Driven Sales Dashboard

Live `/mcp` URL: not deployed yet (see "Deployment status").

This step was rebuilt on 2026-12-12 from the rebuilt step 18. The first step 19 build, which passed data through `window.__DASHBOARD_DATA__` (not a standard MCP Apps API), is kept unchanged in `legacy/`.

## What was built

- **`show_dashboard`** (read-only, `ui://dashboard`): the model reads the user's intent and composes one screen from approved parts. It picks 1 to 4 panels from a fixed list (`revenue_by_month`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `repeat_customers`, `recent_orders`) and an optional date range. The server fills each panel with this company's data in a read-only transaction (`src/dashboard.ts`) and sends only what the screen draws: at most 8 rows per panel and 5 recent orders, never every order. The text answer carries the totals and the top rows, for clients without screens and for the model, which doesn't see the screen.
- **Widget library** (`widgets/src/library.tsx`): `KpiCard`, `KpiRow`, `Card`, `BarChart` and `DataTable`, with plain props and the host's theme variables. The dashboard (`widgets/src/Dashboard.tsx`) only lays them out. Everything is rendered as text by React.
- **Ten example intents** mapped to panels: the first ten prompts of `evals/dashboard-prompts.json` (for example "where do our sales come from?" → `revenue_by_category` + `revenue_by_city`; "board meeting overview" → `revenue_by_month` + `top_products` + `top_customers`).
- **Skill**: `monthly-sales-review` 1.1.0 opens the review with `show_dashboard` for the month.
- **Evaluation**: 20 realistic prompts with the expected tool and widget (`evals/dashboard-prompts.json`; `EVAL_SET=dashboard npm run evals`). An expected panel list passes when the model chose at least those panels.

## Verification (2026-12-12, on this machine; nothing deployed)

- `npm run typecheck`: exit 0. Architecture check: passed (7 rules).
- `npx vitest run`: **22 files, 410 / 410 pass**. New tests: panels composed once each and in order; every panel kind from real SQL under row-level security; the date range; refusals (more than 4 panels, unknown panel, backwards range, no company input); **tenant isolation** (each company's dashboard holds only its own data); render tests (markup in names shown as text, empty states, malformed results dropped); the dashboard eval set.
- `npm run build` and both dry-runs: exit 0.
- `npm run test:workers`: not run here (`workerd.exe` needs the Visual C++ Redistributable on this PC).

## Where generative UI worked well, and where a fixed UI would be better (draft: check it in your own runs)

- **Worked well:** broad questions ("how are we doing?", "where do sales come from?") where the useful views differ by question; one screen replaces three or four tool calls and charts.
- **Fixed UI is better:** repeated, exact jobs such as entering an order (the order form) or paging through orders (the orders table), where users expect the same screen every time. That's why those stay fixed screens.
- **Risk:** the model may pick too many panels for a simple question. The description says to use `get_sales_summary` for a single ranking, and the eval set checks it.

## Deployment status

Not deployed: needs the same approvals as step 18 (Neon branch `step-19`, Hyperdrive, D1, KV, queues, secrets), then the manual eval pass in Claude and ChatGPT.

## Submission items only you can do

- Screenshots `claude.png` and `chatgpt.png` showing two different intents producing two different dashboards.
- Run the 20 dashboard prompts in Claude and ChatGPT, and record the results in `evals/RESULTS.md`.
- The three **Reflection** lines below, in your own words.

## Reflection (you write this in your own words)

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:

**Re-checked 2026-12-13** (after step 21 was built; this step's code didn't change): typecheck PASS, architecture check PASS, `npx vitest run` 22 files, 410 / 410 pass, build PASS, both dry-runs exit 0. Nothing deployed.
