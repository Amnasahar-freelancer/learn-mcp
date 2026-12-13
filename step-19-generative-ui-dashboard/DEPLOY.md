# Deploying step 18: dev, staging and production

| Environment | How it runs | Worker | D1 | Neon branch | Settings KV | Queues and Workflow |
| --- | --- | --- | --- | --- | --- | --- |
| dev | `npm run dev` on your machine (local D1, KV and queues; Hyperdrive's local connection string from the git-ignored `.env`) | local | local | `step-18` via `.env` | local | local |
| staging | `npm run deploy:staging` (`wrangler deploy --env staging`) | `learn-mcp-step-19-staging` | `learn-mcp-step-19-staging-auth` | `step-18-staging` (child of `step-18`) | `learn-mcp-step-19-staging-settings` | `learn-mcp-step-19-staging-*` |
| production | `npm run deploy:production` (top level of `wrangler.jsonc`) | `learn-mcp-step-19` (the URL you submit) | `learn-mcp-step-19-auth` | `step-18` | `learn-mcp-step-19-settings` | `learn-mcp-step-19-*` |

No resource is shared between staging and production (`test/step18.test.ts` checks the config), so a staging test can never touch a production company's data or settings.

## One-time setup (each item needs your approval: it creates cloud resources)

For **each** environment (production first, then staging with `--env staging` and the `-staging-` names):

1. Neon: create the branch (`step-18` from `step-17`; `step-18-staging` from `step-18`), point the git-ignored `.env.owner` at it, then `npm run db:status -- --target all` (nothing should be pending).
2. `npx wrangler hyperdrive create learn-mcp-step-19[-staging]-shared --connection-string "<connector role URL>" --caching-disabled`, put the ID in `wrangler.jsonc`, then `npm run db:configure-hyperdrive -- --target shared`.
3. `npx wrangler d1 create learn-mcp-step-19[-staging]-auth`, put the ID in `wrangler.jsonc`, then `npx wrangler d1 migrations apply learn-mcp-step-19[-staging]-auth --remote [--env staging]`.
4. `npx wrangler kv namespace create learn-mcp-step-19[-staging]-settings`, and the four queues (`npx wrangler queues create learn-mcp-step-19[-staging]-order-imports`, `-order-imports-dlq`, `-events`, `-events-dlq`).
5. Secrets, never in a file: `npx wrangler secret put BETTER_AUTH_SECRET [--env staging]`, then `BETTER_AUTH_URL` (that environment's own URL) and `CONFIRMATION_KEY`. Use different values in each environment.
6. Deploy, then `npm run smoke -- <url>`.

## Custom domain (production)

In the Cloudflare dashboard: Workers & Pages → `learn-mcp-step-19` → Settings → Domains & Routes → Add → Custom domain (a domain you own on Cloudflare). Then set `BETTER_AUTH_URL` to `https://<your domain>` and redeploy. **Tokens are bound to the old URL's audience**, so every client must reconnect after the switch (Claude: remove and add the connector; ChatGPT: reconnect the app). Keep the `workers.dev` URL working until they have.

## CI/CD (`.github/workflows/step-18-deploy.yml`)

- Every push runs the type-check, the architecture check, all tests (including the cross-tenant suite) and both dry-runs.
- A push to `main` deploys **staging**, smoke-tests it and, when `ANTHROPIC_API_KEY` is set, runs the evals against staging with `EVAL_MIN_PASS=0.9`: a lower pass rate fails the job.
- **Production** is deployed only by hand (Actions → step-18 deploy → Run workflow → `production`), and the `production` GitHub environment requires your approval. Promote only a commit whose staging job is green.
