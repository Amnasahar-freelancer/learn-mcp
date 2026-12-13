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

## Verification status (2026-12-12)

Checked by Claude Code on the learner's machine. Nothing here was deployed.

- Typecheck (`tsc --noEmit`): PASS.
- Tests (`vitest run`): PASS, 60 of 60. These run in Node with stand-ins, not in the Workers runtime.
- Dry-run build (`wrangler deploy --dry-run`): PASS.
- Live deployment: NOT DEPLOYED. `https://learn-mcp-step-17.amnasahar-best.workers.dev/mcp` returns Cloudflare error 1042 (no Worker).
- OAuth, database, live tools and live tenant isolation: NOT TESTED, because there is no deployment.

### Blockers

1. **Hyperdrive limit.** The Cloudflare account uses 10 of the Free plan's 10 Hyperdrive configs (steps 06 to 12). This step has no config of its own, and `wrangler.jsonc` still has placeholder IDs for D1 and Hyperdrive, so it must not be deployed yet.
2. **Built on the old step 14.** This step's code descends from the old step 14 (now in `step-14-tasks/legacy/`), not the current step 14. It has no React widgets through `@modelcontextprotocol/ext-apps` (its widgets are hand-written HTML strings) and no pgvector search. Rebuilding it from the current step 14 needs the learner's approval, because it replaces this step's code.
3. **Workers runtime unavailable on this machine.** `workerd.exe` exits with 0xC0000135 (a DLL is missing; the Microsoft Visual C++ Redistributable x64 is likely needed), so `wrangler dev` and Workers-runtime tests cannot run here.
