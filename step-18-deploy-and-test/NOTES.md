# Step 18: Deploy and Test

Live `/mcp` URL: TODO_AFTER_DEPLOY

## What was built
- **Two environments, separate resources:** `wrangler.staging.jsonc` and
  `wrangler.production.jsonc`, with distinct Worker, D1, KV, Queue and Workflow names. No data
  or settings are shared between staging and production (see DEPLOY.md).
- **`DEPLOY.md`:** one-time setup per environment (D1, KV, Neon branch, Hyperdrive, secrets,
  custom domain) and the deploy commands.
- **`RELEASE.md`:** the release checklist plus exact rollback steps (`wrangler deployments
  list` / `wrangler rollback`, Neon point-in-time restore).
- **`CROSS-CLIENT-TEST-PLAN.md`:** 12 steps to run in both Claude and ChatGPT, plus isolation
  checks.
- **`scripts/smoke.mjs`:** post-deploy check that `/mcp` answers `tools/list` and has the
  expected tools. `npm run smoke <url>`.
- **CI/CD:** `.github/workflows/step-18-deploy.yml` tests, then deploys staging on `main` and
  production on a `v*` tag. Needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
- **`.dev.vars.example`** with placeholders and no secrets.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 60 tests pass.
- `npm run check:architecture`: passes.
- `npx wrangler deploy --dry-run`: bundles and shows the Workflow and Durable Object.

## Blocked on the learner (not done by the code agent)
- Replace `REPLACE_WITH_STEP_18_*`, create the real D1/KV/Neon/Hyperdrive resources, and add
  `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID`.
- Actually deploy staging and production and run `scripts/smoke.mjs`.
- Run the cross-client plan in Claude and ChatGPT; commit `claude.png` / `chatgpt.png`.
- Record the project defence and put its link here.
- Tag `step-18-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
