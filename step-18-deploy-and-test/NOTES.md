# Step 18: Deploy and Test

Live `/mcp` URL: not deployed yet (see "Deployment status").

This step was rebuilt on 2026-12-12 from the rebuilt step 17. The first step 18 build, built on the old step 14, is kept unchanged in `legacy/`.

## What was built

- **Environments in one `wrangler.jsonc`.** The top level is **production** (`learn-mcp-step-18`, the URL you submit); `env.staging` is **staging** (`learn-mcp-step-18-staging`) with its own D1, KV, Hyperdrive, four queues and Workflow, all named `learn-mcp-step-18-staging-*`. Dev is `npm run dev` with local bindings. Scripts: `deploy:staging`, `deploy:production` (also `deploy`), `rollback`, `smoke`.
- **Queue routing by role** (`src/queue-names.ts`). The `queue()` handler and the two consumers used to compare the queue's exact name, which would have sent staging's event messages to the import consumer. They now route by role (`order-imports`, `events` and their dead-letter queues), and refuse any queue this Worker doesn't own.
- **Smoke test** (`scripts/smoke.mjs`): `/` names the server, `/mcp` without a token gives 401 with `WWW-Authenticate`, and both OAuth metadata documents answer. It changes nothing.
- **Release gate**: `npm run evals` with `EVAL_MIN_PASS=0.9` fails when the choice-only pass rate drops below 90%.
- **CI/CD** (`.github/workflows/step-18-deploy.yml`): every push runs the checks and tests; a push to `main` deploys staging, smoke-tests it and runs the eval gate (when the API key secret is set); production is deployed only by hand, behind the `production` environment's required approval.
- **Docs**: `DEPLOY.md` (environments, one-time setup, custom domain, CI/CD), `RELEASE.md` (versioning, changelog, gradual rollout, the hour of watching, rollback and a practice rollback) and `CROSS-CLIENT-TEST-PLAN.md` (25 checks over every tool, widget, confirmation, role refusal, tenant isolation and injection, in claude.ai, Claude Desktop and ChatGPT).
- **Tests**: `test/step18.test.ts` (5 tests): staging binds everything production does, shares no named resource with it, and every queue name maps to a role; `queueRole` refuses other steps' queues.

## Verification (2026-12-12, on this machine; nothing deployed)

- `npm run typecheck`: exit 0. `bash scripts/check-architecture.sh`: passed (7 rules).
- `npx vitest run`: **22 files, 400 / 400 pass**.
- `npm run build`, `npx wrangler deploy --dry-run --env staging` and `--env=""`: exit 0, 6,923 KiB (1,519 KiB gzipped). Staging lists only `learn-mcp-step-18-staging-*` resources; production lists only `learn-mcp-step-18-*`.
- `npm run test:workers`: **not run here** (`workerd.exe` needs the Microsoft Visual C++ Redistributable x64 on this PC); CI runs it on Linux.

## Deployment status

Not deployed. Follow `DEPLOY.md` once the second Cloudflare account is ready. Each step needs your approval: Neon branches `step-18` and `step-18-staging`, two Hyperdrive configs, two D1 databases, two KV namespaces, eight queues, the secrets per environment, the GitHub secrets and variables for CI, and the `production` environment's required reviewer.

## Submission items only you can do

- Run the cross-client test plan on production in all three clients and save `claude.png` and `chatgpt.png`.
- The practice rollback on staging (RELEASE.md): write the two version IDs and how long it took here.
- The project defence video (this step ends a milestone), and its link here.
- The three **Reflection** lines below, in your own words.

## Reflection (you write this in your own words)

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:

**Re-checked 2026-12-13** (after step 21 was built; this step's code didn't change): typecheck PASS, architecture check PASS, `npx vitest run` 22 files, 400 / 400 pass, build PASS, both dry-runs exit 0. Nothing deployed.
