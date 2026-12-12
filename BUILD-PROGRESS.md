# Build Progress (Steps 11–21)

Learner: Amnasahar-freelancer/learn-mcp
Baseline: Steps 1–10 present and step-10 tests pass (16/16) and `tsc --noEmit` is clean.

Note on tooling on this Windows machine:
- `wrangler types` crashes on "Generating runtime types" (write EOF). Project `Env`
  types generate fine and `npx tsc --noEmit` passes, so typecheck = `npx tsc --noEmit`.
- `npm test` (vitest) works.
- Deployment requires the learner's own Cloudflare/Neon/Stripe accounts and secrets.

Status legend: [ ] not started, [~] in progress, [x] code complete + typecheck/tests,
[D] deployed (needs learner credentials).

| Step | Status | Notes |
| ---- | ------ | ----- |
| 11 Durable Objects | [x] | UserState DO, draft tools, rate limit, alarm. 29 tests, tsc clean, wrangler dry-run bundles |
| 12 Queues | [x] | bulk_import_orders + get_import_status, idempotent queue consumer, DLQ consumer, imports schema. 37 tests, tsc clean, wrangler dry-run bundles |
| 13 Workflows | [x] | generate_sales_report Workflow (durable steps, waitForEvent approval, runtime authority re-check), start/get/approve tools, reports schema. 42 tests, tsc clean, wrangler dry-run shows Workflow |
| 14 Tasks | [x] | Task registry mapping a task handle to a Workflow run: start_report_task/get_task/cancel_task (cancel terminates the run), TaskStatus widget, tasks schema. SDK 2.4.0 has Tasks wire types but no runtime `tasks/get`, so these tools are the working surface; NOTES records it. 47 tests, tsc clean, dry-run OK |
| 15 Events | [x] | Durable events table, order.created + sales.threshold_reached emitted in the order transaction, list_recent_events fallback, subscribe/get subscription in KV. 49 tests, tsc clean, dry-run OK. Standard Events wire delivery not in SDK/clients yet (NOTES records it) |
| 16 Security hardening | [x] | SECURITY.md threat model; security.ts sealed HMAC confirmations (expiry, tamper, cross-company), redaction, injection-as-data; remove_member two-call confirmation. 58 tests, tsc clean, dry-run OK |
| 17 Testing & observability | [x] | ARCHITECTURE.md + runnable check (proven: fails on a stray pg import), evals/ with 30 prompts + RESULTS template + `npm run evals`, structured redacted tool logs (traceTool on create_order), OBSERVABILITY.md, CI workflow. 60 tests, tsc clean |
| 18 Deploy & test | [~] | Scaffolding done: separate staging/prod wrangler configs, DEPLOY.md, RELEASE.md+rollback, CROSS-CLIENT-TEST-PLAN.md, scripts/smoke.mjs, CI/CD workflow, .dev.vars.example. 60 tests, tsc, dry-run OK. BLOCKED on learner credentials to actually deploy/screenshot |
| 19 Generative UI dashboard | [x] | `chooseDashboard(intent)` intent→screen, `open_dashboard` tool (monthly sales / recent orders / top customers) tenant-scoped, `ui://sales-dashboard` widget. 65 tests, tsc clean, dry-run OK. Needs deploy + two-intent screenshots |
| 20 Billing & distribution | [~] | billing.ts (plans, atomic per-company limits, Stripe signature verify, idempotent events), `017_billing.sql` (RLS), tools `get_my_plan` + `create_upgrade_link` (admin, URL-mode elicitation), `ui://my-plan` widget, DISTRIBUTION.md. 76 tests, tsc clean; `/stripe/webhook` route wired (signature-verified, route-tested). BLOCKED on Stripe test keys + deploy for live upgrade |
| 21 Capstone | [x] | Stockroom Inventory core: migration 018 (suppliers, stock_levels, stock_movements, purchase_orders, po_lines, RLS/3NF), `inventory.ts` pure logic, tools list_products/get_stock_level/low_stock_report/inventory_overview/list_suppliers/list_purchase_orders/create_purchase_order/adjust_stock (admin-gated, validated, tenant-scoped), stock/PO/KPI widgets, CLIENT.md, NOTES.md. 88 tests, tsc clean, dry-run OK. Deploy/screenshots/video are learner-only |

## Decisions
- Each step copies the previous step's code and deploys as learn-mcp-step-NN.
- Auth in steps 1–10 is a test backdoor (x-test-auth) because real Better Auth runtime
  wiring was not finished. New steps keep that pattern so they stay testable locally.
