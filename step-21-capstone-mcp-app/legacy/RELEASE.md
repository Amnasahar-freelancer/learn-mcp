# Release checklist and rollback

Do this for every production release. Stop at the first failure.

## Before
- [ ] `npm ci` and `npm test` green locally; cross-tenant suite included.
- [ ] `node scripts/check-architecture.mjs` passes.
- [ ] Deployed to staging and `node scripts/smoke.mjs <staging-url>` passes.
- [ ] Cross-tenant suite run against staging (`CROSS_TENANT_URL=...`).
- [ ] Neon migrations applied to the production branch and reviewed (no destructive SQL).
- [ ] A current production D1/Neon backup or branch exists.
- [ ] `CHANGELOG` note written: what changed and how to undo it.

## Deploy
- [ ] `npx wrangler deploy --config wrangler.production.jsonc`.
- [ ] `node scripts/smoke.mjs https://<your-domain>/mcp`.
- [ ] A tool call works in claude.ai/Claude Desktop and in ChatGPT.

## After
- [ ] Watch Worker logs and Workflow/Queue dashboards for 15 minutes (`event:"tool_call"`).
- [ ] Confirm one read and one write for a real company.
- [ ] If anything is wrong, roll back (below) and record why in NOTES.md.

## Rollback
1. **Code:** redeploy the previous version. Cloudflare keeps versions:
   `npx wrangler deployments list --config wrangler.production.jsonc`, then
   `npx wrangler rollback <deployment-id> --config wrangler.production.jsonc`.
2. **Data:** if a migration caused it, restore the Neon branch/point-in-time and re-run the
   earlier schema. Never "fix forward" on production data without a backup.
3. **Secrets:** revert the secret and redeploy.
4. Announce, then write the incident and the fix in NOTES.md.
