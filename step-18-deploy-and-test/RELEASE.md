# Release checklist

## Before

- [ ] The version is bumped in `package.json` (semver: a removed or renamed tool or field is a **major** change) and `CHANGELOG` lines are written below.
- [ ] A breaking change to a tool's output keeps the old field for at least one release, marked deprecated in the description, and is announced to clients.
- [ ] CI is green on the commit, and the staging job (deploy, smoke test, eval gate) passed.
- [ ] The cross-client test plan (`CROSS-CLIENT-TEST-PLAN.md`) passed on staging in Claude and ChatGPT, including the cross-tenant checks.
- [ ] Any new migration was applied to staging first and is additive (it never drops or rewrites what the current version reads).
- [ ] Note the current production version ID: `npx wrangler deployments list` (top line).

## Release

- [ ] Run the workflow with target `production` and approve it, or `npm run deploy:production`.
- [ ] Gradual rollout, for risky changes: `npx wrangler versions upload`, then `npx wrangler versions deploy <new>@10% <old>@90%`, then 50%, then 100% while the error rate stays flat.
- [ ] `npm run smoke -- <production URL>` passes.

## Watch for an hour (OBSERVABILITY.md)

- [ ] Error rate and duration on the Worker's Metrics page, compared with the hour before.
- [ ] Audit lines with `outcome: "error"` or `"threw"`, grouped by `tool` and `error`.
- [ ] Slow `db.transaction` spans, queue backlog and dead-letter queues, failed Workflow runs.

## Roll back (the fastest safe response to a bad release)

1. `npm run rollback` (`wrangler rollback`) returns production to the previous version at once. To pick one: `npx wrangler rollback <version-id>`.
2. Smoke-test, and check the error rate has fallen.
3. Fix forward through the pipeline (staging first), then release again.

A rollback changes code only. A migration is never rolled back by hand: that's why migrations are additive.

## Practice rollback (record it in NOTES.md)

On **staging**: deploy a version, deploy a second one with a harmless visible change (for example the root description), then `npx wrangler rollback --env staging` and check `GET /` shows the first one again. Write the two version IDs and the time it took in `NOTES.md`.

## Changelog

- 1.0.0 (step 18): first production release: the step 17 server with staging and production environments.
