# Step 17: Testing and Observability

Live `/mcp` URL: TODO_AFTER_DEPLOY

## What was built
- **Tests:** the unit and integration suites from steps 11-16 plus the cross-tenant isolation
  suite, all in the Workers runtime.
- **`ARCHITECTURE.md`** and **`scripts/check-architecture.mjs`** (+ `.sh` wrapper): a runnable
  check that fails if the database driver is imported outside the database layer. Verified — a
  deliberate `import { Client } from "pg"` in a new `src/` file printed:
  ```
  Architecture check failed: the database driver is imported outside the database layer.
  Only src/db.ts and src/index.ts may import pg or ./db.js. See ARCHITECTURE.md.
    _bad_boundary.ts:1: import { Client } from "pg";
  ```
  and exited 1; removing it made the check pass. `npm run check:architecture` runs it.
- **`evals/`:** `prompts.json` with 30 prompts and their expected tools and widgets, `run.mjs`
  (`npm run evals`, validates the set and dry-runs), and `RESULTS.md` for first-pass and final
  results per client.
- **Structured logging and tracing:** `src/observability.ts` writes one redacted JSON line per
  tool call (`buildToolLog`, `logToolCall`, `traceTool`); `create_order` is wired with
  `traceTool` as the reference for wrapping the rest.
- **`OBSERVABILITY.md`:** where to look (logs, problems, traces) and a triage checklist.
- **CI:** `.github/workflows/step-17-ci.yml` at the repo root runs the typecheck, the
  architecture check and the tests (including cross-tenant isolation) on every push and PR.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 60 tests pass.
- `npm run check:architecture`: passes; proven to fail on a deliberate driver import.
- `npm run evals`: "Eval set OK: 30 prompts." then dry run.

## Still needs the learner
- Deploy, then run the 30 evals in claude.ai/Claude Desktop and ChatGPT and fill `RESULTS.md`
  (or do the full manual pass if you have no API credits and say so here).
- Capture the passing CI run, the eval results and a tool-call trace as `claude.png` /
  `chatgpt.png`.
- Tag `step-17-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
