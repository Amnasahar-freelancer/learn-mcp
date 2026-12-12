# Step 11: Per-User State with Durable Objects

Live `/mcp` URL: https://learn-mcp-step-11.amnasahar-best.workers.dev/mcp

## What was built
- `UserState` Durable Object (SQLite-backed), one per signed-in user, named
  `org:<orgId>:user:<userId>` from the verified tenant context (never tool input).
- Holds a draft order and an exact per-user rate-limit counter.
- Tools: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`.
- `submit_draft` writes the order to Neon through the existing order insert and
  clears the draft only after the save succeeds.
- Every business write tool checks the rate limit first (20 writes/user/minute)
  and returns a recoverable `RATE_LIMITED` error with a retry time.
- An alarm clears a draft left untouched for 24 hours.

## Verification done

- `npx tsc --noEmit` clean.
- `npm test`: 29 tests pass (tenant module, cross-tenant isolation, rate-limit logic, draft merge, draft flow, per-company object isolation).
- `npx wrangler deploy --dry-run`: bundles and shows the `USER_STATE` binding.
- wrangler.jsonc has real resource IDs (D1, KV, Hyperdrive, Durable Objects `USER_STATE`).

## Still needs the learner

- Create the step-11 Cloudflare resources (D1, KV, Hyperdrive, Neon branch) — wrangler.jsonc already references them.
- Apply migrations to the step-11 Neon branch.
- Set `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `DATABASE_URL` as Wrangler secrets.
- `npm run deploy`, then connect Claude and ChatGPT to the live `/mcp`.
- Screenshots `claude.png` and `chatgpt.png` showing a draft order built over several messages and submitted, plus the rate-limit error.
- Fill in the live URL above, add the tag `step-11-done`, push in GitHub Desktop.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
