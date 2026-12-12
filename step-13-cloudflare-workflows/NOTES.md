# Step 13: Durable Jobs with Cloudflare Workflows

Live `/mcp` URL: https://learn-mcp-step-13.amnasahar-best.workers.dev/mcp

## What was built
- `SalesReportWorkflow` (exported from the Worker entry, bound as `SALES_REPORT_WORKFLOW`):
  - `load-orders`: reads a year of orders from Neon in aggregate queries (by month, product,
    customer) through the tenant router and RLS. If the starter is no longer a member, the
    step returns a refused result instead of querying.
  - `save-report`: upserts the report keyed by the Workflow run ID, so a retried step
    writes the same row instead of a duplicate.
  - `await-approval`: `step.waitForEvent` waits up to 7 days for an `approval` event, using
    no CPU while paused.
  - `publish-report`: before publishing it re-checks, in the database, that the approver is
    still an admin and the run's starter is still a member; otherwise the run ends `refused`
    with a reason. A timeout ends it `expired`.
- Tools: `start_sales_report` (starts a run, returns its ID at once), `get_report_status`
  (status, current step, and the summary once published; another company's run is not found)
  and `approve_report` (admin only; sends the approval event; another company's run is not
  found).
- Migration `014_reports.sql`: `reports` table keyed by `(org_id, report_id)` with RLS.
- Wrangler: `workflows` binding `learn-mcp-step-13-sales-report`.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 42 tests pass, including the run carrying the tenant envelope, another
  company's run not being revealed by status or approval, and approval refused for a
  non-admin.
- `npx wrangler deploy --dry-run`: bundles and shows the Workflow, DO, queue and other bindings.
- wrangler.jsonc has real resource IDs (D1, KV, Hyperdrive, Queues, Durable Objects `USER_STATE`, Workflows `SALES_REPORT_WORKFLOW`).

## Still needs the learner
- Create the step-13 Cloudflare/Neon resources — wrangler.jsonc already references them.
- Apply migrations (005, 013, 014) to the step-13 Neon branch.
- Set `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `DATABASE_URL` as Wrangler secrets.
- Deploy, start a report in Claude and ChatGPT, watch it in the Cloudflare dashboard under
  Workflows, check status until it waits for approval, then approve as an admin.
- Add screenshots, tag `step-13-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
