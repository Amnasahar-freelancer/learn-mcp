# Observability: where to look when something breaks

Every line below is structured JSON in **Workers Logs** (Cloudflare dashboard → Workers & Pages → `learn-mcp-step-19` → **Logs**). `wrangler.jsonc` turns on logs (with invocation logs) and **traces**. Nothing logged contains arguments, rows, tokens, connection strings or emails: errors go through `safeError` (`src/redact.ts`).

## The three kinds of line

| Line | Written by | Fields | Filter |
| --- | --- | --- | --- |
| Audit (one per tool call) | `instrumentTools` in `src/security.ts` | `audit`, `requestId`, `orgId`, `userId`, `tool`, `outcome` (`ok`, `error`, `input_required`, `confirmation_required`, `threw`), `error` code, `ms` | `audit = 1` |
| Span (one per hand-off) | `span()` in `src/observability.ts` | `span` (`db.transaction`, `queue.send`, `workflow.create`), `requestId`, `ms`, `ok`, `error`, and safe attributes (`tier`, `access`, `queue`, `messages`, `orgId`) | `span` exists |
| Error | `console.error(..., safeError(e))` | the message, secrets removed | level = error |

All lines from one `/mcp` request share one `requestId` (Cloudflare's `cf-ray` when present), so filter on it to see a whole call: its audit line, its Neon transaction and any queue send or Workflow start.

## Traces

With `observability.traces` on, Cloudflare records each request as a trace, with automatic spans for every binding call: Hyperdrive (Neon), D1, KV, the Durable Object, Queues and Workflows. Open **Observability → Traces**, find the request (by time or `cf-ray`), and read the span tree to see which hand-off was slow or failed. The named span lines above add the business meaning (which tier, read or write, which queue) that the automatic spans don't have.

## Triage checklist

1. **No audit line for the call?** The request never reached a tool: check the `/mcp` URL, the token (401) and the sign-in.
2. **`outcome: "error"`?** Read its `error` code (`database_not_configured`, `forbidden`, `rate_limited`, …); the tool's text says what to do next.
3. **A slow call?** Compare the audit line's `ms` with its `db.transaction` spans: most time in Neon means a query or Hyperdrive; little means the Worker or the client.
4. **Wrong or missing data?** Check `orgId` on the audit line against the company the user chose when connecting. Row-level security means a wrong `orgId` shows *no* rows, never another company's.
5. **Background work stuck?** It isn't in the request: check **Queues** (`learn-mcp-step-19-order-imports`, `-events` and their `-dlq`), and **Workflows → `learn-mcp-step-19-sales-report`** for the run's steps, retries and the wait for approval.
6. **A confirmation keeps failing?** Audit lines with `outcome: "confirmation_required"` followed by `error: "confirmation_refused"` mean the token expired, changed or was for another user (SECURITY.md).

## Metrics

**Workers & Pages → learn-mcp-step-19 → Metrics** shows requests, errors, CPU time and duration; **Queues** shows backlog and retries; **Workflows** shows runs by status.
