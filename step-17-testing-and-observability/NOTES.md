# Step 17: Testing and Observability

Live `/mcp` URL: not deployed yet (see "Deployment status").

This step was rebuilt on 2026-12-12 from the rebuilt step 16 (React MCP App widgets, pgvector search, skills, Tasks, Events and the step 16 security work). The first step 17 build, built on the old step 14, is kept unchanged in `legacy/`.

## What was built

- **Observability** (`src/observability.ts`): one `requestId` per `/mcp` request (Cloudflare's `cf-ray`), carried by AsyncLocalStorage into every log line. Named spans log one JSON line each around the Neon transaction (`db.transaction` in `runAsTenant`), queue sends (`queue.send` for imports and events) and Workflow starts (`workflow.create`). Step 16's audit line for every tool call now carries the `requestId`. `wrangler.jsonc` turns on Workers Logs (with invocation logs) and traces. Where to look is in `OBSERVABILITY.md`.
- **Architecture** (`ARCHITECTURE.md`, `scripts/check-architecture.sh` → `.mjs`): seven rules a search can check (driver and `set_config` only in `src/db.ts`, no tenant IDs in tool input, Durable Object names only through the tenant helper, settings KV only in `src/tenant.ts`, secrets read in few places, widgets never import server code), and two that tests or review cover. A missing folder makes the check exit 2, never pass. **The rules are proposals from today's code: decide each one yourself.**
- **Evals** (`evals/`): 30 prompts from a manager and staff, each with the expected tool, key arguments and widget, plus `npm run evals`. The run validates the set for free; with your staging URL, a token and Claude API credentials it also runs a choice-only eval and a read-only MCP-connector run (model `claude-opus-5-5`, low effort, with the server-side refusal fallback on) and writes `evals/results-<date>.md`. `evals/RESULTS.md` is the table for your manual pass.
- **Tests**: `test/step17.test.ts` (13 tests) covers spans, request-ID isolation under concurrency, redaction, the architecture check (it passes on this code, fails on a planted driver import, tells a tool input from a queue envelope, and fails when a folder is missing) and the eval set (every expected tool and widget really exists on this server).
- **CI** (`.github/workflows/step-17-ci.yml`): on every push it runs `npm ci`, `npm run typecheck`, the architecture check, `npm test` (the node suite with the cross-tenant tests, then the Durable Object in workerd) and the build with a deploy dry-run.

## Verification (2026-12-12, on this machine; nothing deployed)

- `npm run typecheck`: exit 0.
- `npx vitest run` (node suite): **21 files, 395 / 395 pass** (step 16's 383, minus nothing, plus `test/step17.test.ts`).
- `bash scripts/check-architecture.sh`: "Architecture check passed: 7 rules, no boundary crossed."
- The deliberate driver import (added to `src/orders.ts`, then removed) printed:

  ```
  Architecture check FAILED: 1 violation(s). See ARCHITECTURE.md.
    R1 driver-in-db-only: src/orders.ts:1: import { Client } from "pg";
      (Only src/db.ts imports the Postgres driver; tools reach Neon through runAsTenant/forTenant.)
  ```

- `npm run evals`: "Eval set OK: 30 prompts (20 read-only)", then a dry run (no credentials set).
- `npm run build` and `npx wrangler deploy --dry-run`: exit 0, 6,923 KiB (1,519 KiB gzipped). Bindings: `USER_STATE`, `SALES_REPORTS`, `SETTINGS` (zeros), `ORDER_IMPORTS` and `EVENTS` (`learn-mcp-step-17-*`), `DB` (`learn-mcp-step-17-auth`), `HYPERDRIVE` (zeros), `AI`.
- `npm run test:workers`: **not run here**: `workerd.exe` can't start on this PC until the Microsoft Visual C++ Redistributable (x64) is installed. CI runs it on Linux.

## Deployment status

Not deployed. When the second Cloudflare account is ready (each item needs your approval):

- [ ] Create D1 `learn-mcp-step-17-auth` (apply `drizzle/`), KV `learn-mcp-step-17-settings`, the four queues (`learn-mcp-step-17-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq`) and Hyperdrive `learn-mcp-step-17-shared` (caching off). Put their IDs in `wrangler.jsonc` in place of the zeros.
- [ ] Neon: branch `step-17` from `step-16` (no new migration in this step).
- [ ] Secrets: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `CONFIRMATION_KEY`.
- [ ] Deploy, make a few tool calls from Claude and ChatGPT, then look at the logs, a trace and the metrics (OBSERVABILITY.md).
- [ ] Run `npm run evals` against **staging** (costs a little), or do the full manual pass in both clients, and fill in `evals/RESULTS.md`.

## Submission items only you can do

- Review and decide each rule in `ARCHITECTURE.md`.
- Screenshots `claude.png` and `chatgpt.png`: passing CI, your eval results, and a trace of a tool call.
- The three **Reflection** lines below, in your own words.

## Reflection (you write this in your own words)

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
