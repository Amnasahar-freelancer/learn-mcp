# Observability: where to look when something breaks

Three signals, cheapest first.

## 1. Structured logs (every tool call)
`src/observability.ts` emits one JSON line per tool call (`buildToolLog`, `logToolCall`,
`traceTool`). Each record has `event: "tool_call"`, the tool name, the company and user,
`ok`, `durationMs`, and any `error` — all passed through `redact`, so tokens and connection
strings never appear.

- Local: `npm run dev`, then watch the terminal while you call a tool in the MCP Inspector.
- Deployed: Cloudflare dashboard → your Worker → **Logs** (or Logpush) and filter on
  `event:"tool_call"`. To find one tenant, filter `orgId:"org_..."`.

`create_order` is wired with `traceTool` as the reference. Wrap the remaining tools the same
way as you extend the server.

## 2. Problems and exceptions
- Cloudflare dashboard → Worker → **Logs** shows uncaught errors and `console.error`.
- Queue failures land in the dead-letter queue (`ORDER_IMPORTS_DLQ`); the DLQ handler logs a
  clear reason. Check consumer errors under **Queues**.
- Workflow runs: dashboard → **Workflows** → the run timeline shows each step, retries and
  where it stopped (including `await-approval` waiting on an event).

## 3. Traces
The Worker sends OpenTelemetry to Cloudflare's observability as configured by Wrangler. Use
the **Traces** view to see a request's span tree: the `/mcp` call, the tool, the Neon query
through Hyperdrive, and any Queue/Workflow hand-off. A slow step is visible without guessing.

## A quick triage checklist
1. Is the tool call in the logs (`event:"tool_call"`)? If not, the request never reached the
   handler — check auth and the `/mcp` URL.
2. Was `ok:false`? Read `error` (it is already redacted).
3. Tenant data missing? Check `orgId` in the record against the token.
4. Background work stuck? Check the Queue/DLQ and the Workflow run, not the request.
