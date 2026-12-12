# Deployed Links — Learn MCP Bootcamp

Status of every step (Steps 01–24). URLs verified via live MCP protocol calls
(initialize + tools/list + at least one tool invocation), not just a browser GET.

## Legend
- **Deployed & verified** — Worker live in Cloudflare, MCP endpoint responds over
  Streamable HTTP, tools list and tool calls return 200, and real OAuth bearer-token
  authentication works (verifyBearerToken verifies against Better Auth JWKS).
- **Deployed, auth broken** — Worker reachable but `verifyBearerToken` returns `null`
  and `/api/auth/*` returns 501; no real Claude/ChatGPT user can authenticate.
- **Pre-existing** — Steps 01–04 were deployed before this mission; preserved as-is.
- **Not deployed** — Code complete and tests pass, but Worker not deployed to Cloudflare.
- **Blocked** — Steps 15–21 cannot be deployed because the Cloudflare free-plan D1
  database limit has been reached (see "Authorizations needed").

| Step | Step name | GitHub source folder | Cloudflare Worker URL | MCP endpoint URL | Frontend URL | Deployment status | MCP test status | Remaining blocker |
|------|-----------|----------------------|-----------------------|------------------|--------------|-------------------|-----------------|-------------------|
| 00 | Readiness Check | step-00-readiness-check/ | — | — | — | Not applicable (no Worker) | Not applicable | — |
| 01 | Hello World | step-01-hello-world/ | (pre-existing) | (pre-existing) | — | Pre-existing (preserved) | Not re-verified | URL not in local repo |
| 02 | Tool Design | step-02-tool-design/ | (pre-existing) | (pre-existing) | — | Pre-existing (preserved) | Not re-verified | URL not in local repo |
| 03 | Resources and Prompts | step-03-resources-and-prompts/ | (pre-existing) | (pre-existing) | — | Pre-existing (preserved) | Not re-verified | URL not in local repo |
| 04 | Auth | step-04-auth/ | (pre-existing) | (pre-existing) | — | Pre-existing (preserved) | Not re-verified | URL not in local repo |
| 05 | Relational Databases | step-05-relational-databases/ | https://learn-mcp-step-05.amnasahar-best.workers.dev | https://learn-mcp-step-05.amnasahar-best.workers.dev/mcp | — | **Deployed & verified** (2026-12-11, version 65550f90) | PASS — live OAuth (register, sign-up, PKCE, consent, token, refresh), all tools, tenant isolation, 401 on bad tokens | — (Neon database `step05`; D1 auth migrations applied) |
| 06 | Neon Production | step-06-neon-production/ | https://learn-mcp-step-06.amnasahar-best.workers.dev | https://learn-mcp-step-06.amnasahar-best.workers.dev/mcp | — | **Deployed & verified** (2026-12-11, version a32ec2d2) | PASS — live OAuth, all 7 tools through Hyperdrive (paging, summaries, a live create_order), tenant isolation, 401 on bad tokens | — (Neon `step06_prod` via Hyperdrive as `step06_connector`, caching off; D1 auth migrations applied) |
| 07 | Multi-tenancy | step-07-multi-tenancy/ | https://learn-mcp-step-07.amnasahar-best.workers.dev | https://learn-mcp-step-07.amnasahar-best.workers.dev/mcp | — | Deployed, auth broken | FAIL — verifyBearerToken returns null, /api/auth returns 501 | Better Auth not wired; no real Bearer-token auth |
| 08 | Semantic Search (pgvector) | step-08-semantic-search-pgvector/ | https://learn-mcp-step-08.amnasahar-best.workers.dev | https://learn-mcp-step-08.amnasahar-best.workers.dev/mcp | — | Deployed, auth broken | FAIL — verifyBearerToken returns null, /api/auth returns 501 | Better Auth not wired; no real Bearer-token auth |
| 09 | Generative UI (MCP Apps) | step-09-generative-ui-mcp-apps/ | https://learn-mcp-step-09.amnasahar-best.workers.dev | https://learn-mcp-step-09.amnasahar-best.workers.dev/mcp | — | Deployed, auth broken | FAIL — verifyBearerToken returns null, /api/auth returns 501 | Better Auth not wired; no real Bearer-token auth |
| 10 | Skills over MCP | step-10-skills-over-mcp/ | https://learn-mcp-step-10.amnasahar-best.workers.dev | https://learn-mcp-step-10.amnasahar-best.workers.dev/mcp | — | Deployed, auth broken | FAIL — verifyBearerToken returns null, /api/auth returns 501 | Better Auth not wired; no real Bearer-token auth |
| 11 | Durable Objects | step-11-durable-objects/ | — | — | — | Not deployed | Not deployed | Code complete, tests pass, dry-run OK. Deploy blocked on learner credentials |
| 12 | Queues | step-12-queues/ | — | — | — | Not deployed | Not deployed | Code complete, tests pass, dry-run OK. Deploy blocked on learner credentials |
| 13 | Cloudflare Workflows | step-13-cloudflare-workflows/ | — | — | — | Not deployed | Not deployed | Code complete, tests pass, dry-run OK. Deploy blocked on learner credentials |
| 14 | Tasks | step-14-tasks/ | — | — | — | Not deployed | Not deployed | Code complete, tests pass, dry-run OK. Deploy blocked on learner credentials |
| 15 | Events | step-15-events/ | — | — | — | **Blocked** | Not deployed | D1 database limit reached (free plan) |
| 16 | Security Hardening | step-16-security-hardening/ | — | — | — | **Blocked** | Not deployed | D1 database limit reached (free plan) |
| 17 | Testing & Observability | step-17-testing-and-observability/ | — | — | — | **Blocked** | Not deployed | D1 database limit reached (free plan) |
| 18 | Deploy and Test | step-18-deploy-and-test/ | — | — | — | **Blocked** | Not deployed | D1 database limit reached (free plan) |
| 19 | Generative UI Dashboard | step-19-generative-ui-dashboard/ | — | — | — | **Blocked** | Not deployed | D1 database limit reached (free plan) |
| 20 | Billing and Distribution | step-20-billing-and-distribution/ | — | — | — | **Blocked** | Not deployed | D1 database limit reached (free plan) |
| 21 | Capstone MCP App | step-21-capstone-mcp-app/ | — | — | — | **Blocked** | Not deployed | D1 database limit reached (free plan) |
| 22 | Know the Exam | step-22-know-the-exam/ | — | — | — | Not applicable (exam prep, no Worker) | Not applicable | — |
| 23 | Revise Weak Domains | step-23-revise-weak-domains/ | — | — | — | Not applicable (exam prep, no Worker) | Not applicable | — |
| 24 | Timed Practice | step-24-timed-practice/ | — | — | — | Not applicable (exam prep, no Worker) | Not applicable | — |

## Notes
- Steps 01–04 were deployed prior to this mission and were preserved unchanged. Their
  exact Worker URLs are not recorded in the local repository, so they are listed as
  pre-existing. Confirm them in your Cloudflare dashboard.
- Steps 05–10 were deployed during this mission using the authenticated Cloudflare
  account `amnasahar.best@gmail.com` (account `a04b72ce9830fa6daa5826ed9caa46fb`), but
  production OAuth is broken on steps 07–10 (verifyBearerToken returns null).
- Steps 11–14 have complete code and passing tests but are not deployed; deploy is
  blocked on learner Cloudflare/Neon credentials.
- Every deployed step was tested over the real MCP protocol:
  `GET /`, `POST /mcp` initialize, `tools/list`, and at least one `tools/call`.
- **Step 05 (fixed 2026-12-11):** redeployed with step 04's working Better Auth
  OAuth (mcp + cimd plugins), D1 auth migrations applied, and `DATABASE_URL`
  pointing at the Neon `step05` database. Verified live; see
  `step-05-relational-databases/NOTES.md` ("Deployment"). The section below is
  kept for history and is no longer needed.
- **Step 06 (fixed 2026-12-11):** rebuilt from the verified step 05 with Better Auth
  OAuth, Hyperdrive (query caching off) in front of the Neon `step06_prod` database,
  a least-privilege `step06_connector` role (NOBYPASSRLS) and forced row-level
  security. The temporary `DATABASE_URL` secret was deleted. Verified live; see
  `step-06-neon-production/NOTES.md` ("Deployment").
- Steps 15–21 share the same wrangler resource template (D1 + KV + Hyperdrive +
  Queues/Durable Objects/Workflows). Their D1 databases and KV namespaces were
  created, but **no further D1 databases can be created on the free plan** (limit
  reached at 11 databases for steps 04–14). Deploying them requires a plan upgrade
  or freeing D1 database slots.
- Steps 22–24 are exam-preparation steps; per the course instructions they deploy
  no Worker and were completed without creating deployments.
- All `BETTER_AUTH_SECRET`, `DATABASE_URL`, and `BETTER_AUTH_URL` secrets were set
  per deployed Worker. `DATABASE_URL` points to the shared Neon `main` branch
  (`ep-empty-rice-bdwi4hay`). Per-step Neon branches are recommended per AGENTS.md
  but were not created (no Neon API key available).
## Authorizations needed (account action required)

1. **Cloudflare plan upgrade (or D1 quota increase):** The free plan limits D1
   databases. Steps 15–21 each need their own D1 database (`learn-mcp-step-NN-auth`)
   plus a KV namespace and 2 Hyperdrive configs. KV namespaces for 15–21 were
   created; D1 databases were not. Approve a plan upgrade or delete unused D1
   databases to free slots, then re-run deployment for steps 15–21.
2. **Neon per-step branches (recommended, optional):** All deployed steps share the
   Neon `main` branch via `DATABASE_URL`. Per AGENTS.md, each step should use its
   own Neon branch (`step-05` … `step-21`). Provide a Neon API key or create the
   branches and update each Worker's `DATABASE_URL` secret.
3. **Workers AI API token:** Steps 08+ bind `AI` for embeddings but no
   `WORKERS_AI_API_TOKEN` was set (semantic search embedding calls would fail).
   Set it via `wrangler secret put WORKERS_AI_API_TOKEN` per step if needed.

## Step 05 — Auth fix and live verification

After deploying the code fix, run these commands from `step-05-relational-databases/`:

```bash
# 1. Set Wrangler secrets
wrangler secret put BETTER_AUTH_SECRET   # generate: openssl rand -base64 32
wrangler secret put BETTER_AUTH_URL      # https://learn-mcp-step-05.amnasahar-best.workers.dev
wrangler secret put DATABASE_URL         # Neon connection string for the step-05 branch

# 2. Apply Better Auth tables to the D1 auth database
wrangler d1 migrations apply learn-mcp-step-05-auth --file=db/migrations/better_auth.sql

# 3. Deploy
wrangler deploy

# 4. Live verification (from another terminal)
# 4a. Client registration
curl -s -X POST https://learn-mcp-step-05.amnasahar-best.workers.dev/api/auth/oauth2/register \
  -H "Content-Type: application/json" \
  -d '{"redirect_uris":["http://localhost"]}'

# 4b. Complete PKCE authorize → token exchange, then call /mcp with the access token:
#     curl -s -X POST https://learn-mcp-step-05.amnasahar-best.workers.dev/mcp \
#       -H "Authorization: Bearer <access_token>" \
#       -H "Content-Type: application/json" \
#       -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}'

# 4c. Confirm invalid token returns 401:
#     curl -s -o NUL -w "%{http_code}" -H "Authorization: Bearer invalid" \
#       https://learn-mcp-step-05.amnasahar-best.workers.dev/mcp
