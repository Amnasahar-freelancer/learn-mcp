# Deploying Stockroom's server (staging and production)

Two environments, separate resources, so a test never touches real data. The Worker reaches
Neon only through Hyperdrive; only migration scripts use the Neon owner connection string.

## Environments

| | Staging | Production |
| --- | --- | --- |
| Worker | `learn-mcp-step-18-staging` | `learn-mcp-step-18-prod` |
| Config | `wrangler.staging.jsonc` | `wrangler.production.jsonc` |
| D1 / KV / Queues / Workflow | `...-staging-*` | `...-prod-*` |
| Neon | a `staging` branch | a `production` branch |
| Stripe | test mode | test mode until you go live |

Nothing is shared between them: not the auth database, not the KV namespace, not the queue
(one consumer per queue), not the Workflow, not the Neon branch.

## One-time setup per environment

1. **D1**: `npx wrangler d1 create learn-mcp-step-18-staging-auth` (and `-prod`), then put the
   returned `database_id` into the matching config.
2. **KV**: `npx wrangler kv namespace create SETTINGS`, then set `id`.
3. **Neon branch**: create `staging` and `production` branches from your step-5 branch; apply
   `db/migrations/*.sql` to each.
4. **Hyperdrive**: create a config per environment (query caching off) and put each `id` in
   `hyperdrive` (`HYPERDRIVE` shared, `HYPERDRIVE_ENTERPRISE` for dedicated tenants).
5. **Secrets**: `npx wrangler secret put BETTER_AUTH_SECRET --config wrangler.staging.jsonc`
   (repeat for `BETTER_AUTH_URL`, and for production).
6. **Custom domain** (production): add a route in `wrangler.production.jsonc`, e.g.
   `"routes": [{ "pattern": "mcp.yourdomain.com", "custom_domain": true }]`, and let Cloudflare
   issue the certificate. Point `BETTER_AUTH_URL` at it.

## Deploy

```bash
# staging
npx wrangler deploy --config wrangler.staging.jsonc
node scripts/smoke.mjs https://learn-mcp-step-18-staging.<subdomain>.workers.dev/mcp

# production (only after staging is green)
npx wrangler deploy --config wrangler.production.jsonc
node scripts/smoke.mjs https://<your-domain>/mcp
```

## CI/CD

`.github/workflows/step-18-deploy.yml` runs the typecheck, architecture check and tests, then
deploys to **staging** on every push to `main`, and to **production** only on a `v*` tag. It
needs two repository secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Add the
environment secrets (D1/KV IDs etc.) to `wrangler.*.jsonc` before the first run.

## Do not
- Commit `.dev.vars`, connection strings or Stripe keys.
- Reuse one environment's D1/KV/queue/Neon branch for the other.
- Deploy straight to production without a green staging smoke test.
