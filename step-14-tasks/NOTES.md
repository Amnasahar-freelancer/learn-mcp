# Step 14 notes

The earlier notes for this step are in `legacy/NOTES.md` (moved there in an earlier session, together with the old step 14 code).

## Verification status (2026-12-12)

Checked by Claude Code on the learner's machine.

- Typecheck (`tsc --noEmit`): PASS.
- Tests (`vitest run`): PASS, 343 of 343.
  - Fixed: `test/tasks.test.ts`, "continues when the starter confirms through tasks/update, and covers both years", used to time out. It was a test-harness bug, not a server bug. After the size answer the real Workflow moves on to wait for approval, but the test awaited `deliverAndFinish`, which waits for the run to end. A new `deliverAndPause` helper in `test/helpers/workflow.ts` returns when the run waits again or finishes.
- Workers-runtime tests (`vitest.workers.config.ts`): NOT RUN. `workerd.exe` exits with 0xC0000135 (a DLL is missing; the Microsoft Visual C++ Redistributable x64 is likely needed), so neither these tests nor `wrangler dev` can run on this machine.
- Build (`npm run build`) and dry-run (`wrangler deploy --dry-run`): PASS (6,890 KiB, 1,509 KiB gzipped).

## Live deployment: do not trust it yet

`https://learn-mcp-step-14.amnasahar-best.workers.dev/mcp` is live, version `b9090e3c-edec-4799-bcd0-0c23f057de5c` (deployed 2026-12-10). Without a sign-in it returns 401, and its OAuth discovery documents return 200.

That deployment is the **old** step 14 code, not this folder, and its bindings are wrong:

- `HYPERDRIVE` is bound to `learn-mcp-step-06` (`a6b1e594…`), which points at step 06's own database (`step06_prod`). The config is disabled, so the database is probably unreachable. If it were re-enabled, step 14 would read and write step 06's data.
- `HYPERDRIVE_ENTERPRISE` is bound to `17c99093…`, a config that no longer exists (step 07's, deleted earlier).

So: OAuth discovery PASS; sign-in, database, tools and tenant isolation NOT TESTED live.

## Blockers

1. **Hyperdrive limit.** The account uses 10 of the Free plan's 10 Hyperdrive configs (steps 06 to 12). `wrangler.jsonc` keeps the all-zeros placeholder for `HYPERDRIVE`, so this code must not be deployed until the step has its own config.
2. **Neon branch.** No `step-14` branch exists yet in project `crimson-grass-13423163` (branches: production, step-09 to step-13).
