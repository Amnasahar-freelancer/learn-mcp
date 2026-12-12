# Step 11: Per-User State with Durable Objects

Live `/mcp` URL: https://learn-mcp-step-11.amnasahar-best.workers.dev/mcp

## What was built

- Builds on Step 10 (Better Auth OAuth with sign-in, consent and company
  pages; row-level security; the tenant router; MCP Apps screens; Skills over
  MCP). The first Step 11 build did not, and is kept in `legacy/` for the
  record (see TENANCY.md for why it was replaced).
- `UserState` Durable Object (SQLite-backed), one per signed-in user, named
  `org:<orgId>:user:<userId>` with the step 7 `tenantObjectName` helper, from
  the verified token only. It holds the draft order and the rate-limit count.
- Tools `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`:
  - `add_to_draft` checks the SKU and customer exist before adding.
  - `submit_draft` places the draft with Step 10's `createOrder` in one
    transaction, tagged with the draft's ID (`orders.source_draft_id`, unique
    per company, migration 009), and clears the draft only after the order is
    saved. A retry, or two submits at once, never creates a second order.
  - While a submit runs, the draft is held (60 s): it can't change underneath it.
- Every write tool (all nine) checks the per-user limit first: at most 20
  write calls per user per minute. Over the limit it returns `RATE_LIMITED`
  with `retryAfterSeconds` and `retryAt`, and says retrying sooner won't work.
  If the object can't be reached, writes are refused (fail closed).
- An alarm clears a draft left untouched for 24 hours; a draft changed since
  is kept and the alarm re-armed. With no requests, the object is evicted from
  memory; its storage stays until the alarm (or `clear_draft`) removes it.
- No test-only login anywhere; no `DATABASE_URL`: the Worker reaches Neon
  only through Hyperdrive.

## Deployment (2026-12-12)

- Live version: `bb643bcd-ef6f-4eaf-99db-3cef6a469a40`, 2026-12-12T15:16:49Z
  (code deployed as `055d9eaa`, then the two secrets were set). Never roll
  back to `2845b789` or earlier: those are the old build.
- Neon: branch `step-11` (`br-sparkling-breeze-bi3r3izt`), created from
  `step-10`. Migrations 001 to 009 are applied on `step08_shared` and
  `step10_ent`. The orders that were already there are unchanged (445 and 72).
- Hyperdrive `learn-mcp-step-11-shared` (`a1a0126e`): the `step-11` branch,
  `step08_shared`, as `step08_connector` (no BYPASSRLS), caching disabled.
  With no company set, the connector sees 0 orders.
- D1 `learn-mcp-step-11-auth`: auth migrations `0000` and `0001` applied
  (Better Auth, OAuth and `tenant_registry` tables). Time-travel bookmark
  before the change:
  `00000002-00000002-0000513f-1de791e70402ab773e7597df3a13f0ff`.
- Secrets: a fresh `BETTER_AUTH_SECRET` (random 32 bytes, never shown) and
  `BETTER_AUTH_URL`. There is no `DATABASE_URL`.

## Verification (2026-12-12)

Local:
- `npm run typecheck`: clean. `npm run test:node`: 261 tests pass in 15 files
  (draft flow, idempotent retry, two submits at once, rate limit on every
  write tool, fail closed, alarm clean-up, no backdoor, every tool on both
  tiers, migrations 001 to 009 on a real Postgres).
- `npm run test:workers`: still can't start on this PC. workerd needs the
  Microsoft Visual C++ 2015-2022 Redistributable (x64), and `vcruntime140.dll`
  and `msvcp140.dll` are missing. The same behaviours were checked live (below).

Live, against the deployed Worker, with a real MCP client (two test users,
A and B, each with their own company; A was given the demo sales):
- OAuth: discovery documents and JWKS answer 200. Dynamic client
  registration works. Sign-up, consent, code and token (a JWT whose audience
  is `/mcp` and that carries the company) all work. A wrong PKCE verifier is
  refused (400).
- `/mcp` without a token: 401 with `WWW-Authenticate` pointing at the
  resource metadata. A forged token (B's signature, A's company) is refused
  (401). The old `x-test-*` login is refused (401).
- `tools/list`: 22 tools. All 22 were called and work: the reads; the writes
  (settings, invite then join with a one-time code then remove, playbook,
  policy document then `search_sales_policy` citing it, `create_order`); and
  the draft tools.
- Durable Object:
  - The draft lasts across calls, and a repeated SKU merges into one line.
  - `clear_draft` empties it, and an unknown SKU is refused.
  - Two `submit_draft` calls at the same moment place exactly one order;
    the other is told the submit is in progress.
- Rate limit: A's writes are refused once 20 are used in a minute, with
  `RATE_LIMITED`, a retry time and "retrying sooner will be refused". B is
  still allowed (the limit is per user), reads are not limited, and the window
  ends when it says it will.
- Isolation: B sees none of A's orders, sales, draft, products or policies,
  and can't add A's product to a draft.

## Limitations

- **No enterprise database binding.** The Cloudflare account is at its limit
  of 10 Hyperdrive configs (API error 2019), and Step 6 to Step 10 use the
  other 9. The ID this step had was Step 6's config, so it was removed rather
  than shared. An enterprise company gets `database_not_configured`, never
  the shared database. No company here is enterprise.
  - Fix: free a slot or raise the limit, then create
    `learn-mcp-step-11-enterprise` for the `step-11` branch's `step10_ent`
    database, add the binding to wrangler.jsonc, run
    `npm run db:configure-hyperdrive`, then deploy.
- Product embeddings: on 2026-12-12 the 9 products of test company A
  (`personal-Bzc0…`) were embedded with `npm run embed -- <company> --target
  shared --products --confirm step08_shared`. Same model as the Worker
  (`@cf/baai/bge-m3`), 1024 numbers each. The run used the existing Wrangler
  login for that one command; no token was stored. No other company changed.
  - Live `find_products` searches:
    - screws and spare parts: WID-A (0.757)
    - portable speaker: GAD-A (0.688)
    - phone charging cables: ACC-01 (0.710)
    - barcode scanning: GAD-B (0.734)
    - cooler for medicine: GAD-C (0.801)
    - "bananas" and "Paris holiday": no match (correct)
    - B searching for screws: no match (isolation)
  - The search abstains below 0.575 on purpose. "Keep vaccines cold during
    transport" scored under it and found nothing, though closer wording finds
    GAD-C.
  - `demo-org` still has no product embeddings, and other new companies get
    none until someone runs the embed command for them.
- The draft's 24-hour alarm was not waited for live. It is covered by the
  node tests (and the workerd tests, once they can run).
- The test accounts (`step11-e2e-*@example.com`) and test company A's data
  are on the `step-11` branch.
- The `neondb_owner` password for the `step-11` branch appeared in a tool
  result while this step was being set up. Reset it in the Neon console and
  update `.env.owner`.

## Still to do (you)

- Connect the server in Claude and ChatGPT (prompts below), take the
  screenshots `claude.png` and `chatgpt.png`, and write the Reflection.
- Commit, tag `step-11-done` and push in GitHub Desktop.

## Try it in Claude and ChatGPT

1. "Start an order for alice.chen@example.com and add 3 WID-A." (add_to_draft)
2. In a new message: "Add 2 more WID-A and 1 WID-B." (add_to_draft, twice)
3. "Show me my draft." (view_draft) Then: "Place it." (submit_draft)
4. Rate limit: "Add 1 WID-A to my draft 25 times, one call at a time, and
   tell me exactly what the last calls returned." Some clients run "parallel"
   calls one after another while the minute passes, so ask for more calls than
   the limit; the unit test proves it with truly simultaneous calls.

The Durable Object in the dashboard: Workers & Pages, `learn-mcp-step-11`,
Bindings (or the Durable Objects tab), `UserState`: objects, storage and alarms.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
