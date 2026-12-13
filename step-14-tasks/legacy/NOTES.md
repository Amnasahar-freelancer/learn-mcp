# Step 14: Long-Running Work with Tasks

Live `/mcp` URL: https://learn-mcp-step-14.amnasahar-best.workers.dev/mcp

## Client / SDK support note
`@modelcontextprotocol/server@2.4.0` ships the Tasks **wire types and schemas**
(`TaskSchema`, `CreateTaskResultSchema`, `GetTaskRequestSchema`, `CancelTaskRequestSchema`, …)
but **not** a runtime handler for `tasks/get`, `tasks/result`, `tasks/list` or `tasks/cancel`
(the package comment says the task methods "have no SDK runtime"). Client support is also still
rolling out (see the client support matrix). So this step exposes the same lifecycle through
plain tools, which work in every client, while keeping the step 13 tools as the fallback.

## What was built
- A durable task registry in Neon (`tasks` table) that maps a task handle to a Cloudflare
  Workflow run, so any copy of the stateless Worker can answer for a task.
- `start_report_task`: starts the Workflow, records a task row, returns the task handle at once.
- `get_task`: maps the Workflow status to the task lifecycle (working, input_required,
  completed, failed, cancelled), returns the current step, and the report summary once
  completed. A task from another company is not found (RLS + explicit `org_id` filter).
- `cancel_task`: terminates the Workflow run behind the task and marks it cancelled, so no
  report is published later. A task from another company is not found.
- `TaskStatus` widget (`ui://task-status`) that shows progress then the finished report.
- Migration `015_tasks.sql` with RLS.
- Step 13 tools (`start_sales_report`, `get_report_status`, `approve_report`) kept as the fallback.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 47 tests pass, including the status mapping, another company's task being
  refused by `get_task` and `cancel_task`, and cancelling terminating the Workflow run.
- `npx wrangler deploy --dry-run`: bundles and shows the Workflow, DO and queue.
- wrangler.jsonc has real resource IDs (D1, KV, Hyperdrive, Queues, Durable Objects `USER_STATE`, Workflows `SALES_REPORT_WORKFLOW`).

## Still needs the learner
- Create the step-14 Cloudflare/Neon resources — wrangler.jsonc already references them.
- Apply migrations (005, 013, 014, 015) to the step-14 Neon branch.
- Set `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `DATABASE_URL` as Wrangler secrets.
- Deploy, start a task, watch it, cancel one, and retrieve a finished report in Claude and
  ChatGPT. Record the Tasks client-support status you see in NOTES.md.
- Add screenshots, tag `step-14-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
