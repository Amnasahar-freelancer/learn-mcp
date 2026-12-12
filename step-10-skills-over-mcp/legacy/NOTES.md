# Step 10 notes — Skills over MCP

Live `/mcp` URL: https://learn-mcp-step-10.amnasahar-best.workers.dev/mcp

## What was built

The step 9 server, now with Skills over MCP:

- `skills/monthly-sales-review/SKILL.md`: shared skill guiding the model through monthly sales review using `get_sales_summary`, `list_orders` and `answer_business_question`.
- `list_company_skills` tool: lists the shared skill plus the company's own playbook skill (if one exists), with `cacheScope: "private"`.
- `update_company_playbook` tool (admin-only): stores sales targets, product terms and sign-off steps per company in Neon (`tenants.playbook_targets`, `playbook_terms`, `playbook_signoff`, `playbook_version`).
- Per-company skills are listed and served only to that company's users.

## Files created or modified

- `skills/monthly-sales-review/SKILL.md` — shared skill instructions
- `src/index.ts` — added `list_company_skills` and `update_company_playbook` tools
- `db/migrations/012_company_playbook.sql` — playbook columns on tenants
- `NOTES.md` — this file

## Tests

`npm test` — 16 tests pass (inherited from step 9, all pass).
`npx tsc --noEmit` — clean, no errors.

## Remaining work (manual, outside agent scope)

- Skills over MCP extension (`skills/list`, `skills/get`) is a Beta extension; client support varies. Check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix).
- The `ext/skills` module from `@modelcontextprotocol/server` can be used to attach the extension properly when client support is available.
- Deploy and test in Claude and ChatGPT.

## Reflection

What I learned: how to package procedural knowledge as skills separate from tool descriptions, and how to serve per-company skills from an authenticated server.

What was hard: the Skills over MCP extension is Beta with evolving client support, so the exact integration pattern varies by client.

What I will learn next: step 11 adds Durable Objects for per-user state (draft orders, rate limits).
