# Step 20: Billing and Distribution

Live `/mcp` URL: TODO_AFTER_DEPLOY

## What was built
- **Plans (Neon, per company):** `src/billing.ts` defines free/pro/business and their monthly
  tool-call limits; `db/migrations/017_billing.sql` adds `org_plans`, `org_usage` and a
  `stripe_events` idempotency ledger, with row-level security on the first two.
- **Atomic limit:** `consumeUsage` uses one `INSERT ... ON CONFLICT ... WHERE used + n <= limit`
  so concurrent calls cannot both take the last slot.
- **`get_my_plan` tool + `ui://my-plan` widget:** returns the company's plan, this month's limit,
  used and remaining, and an upgrade link.
- **`create_upgrade_link` tool:** admin-only; returns a Stripe Checkout link as a URL-mode
  elicitation (opens outside the chat) or the link fallback. Never charges by itself.
- **Stripe webhook:** `verifyStripeSignature` (HMAC-SHA256 over `t.payload`, replay window) and
  `handleStripeEvent` (idempotent by event id; a completed checkout moves the company to the paid
  plan from the session metadata). The `/stripe/webhook` route is wired into the fetch handler:
  it rejects a bad signature (400), then applies the event. A route test signs an event and
  checks both the accepted and rejected paths.
- **`DISTRIBUTION.md`:** plans table, Stripe setup, the webhook route snippet, and the Claude and
  ChatGPT directory/submission checklists.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 76 tests pass — limit boundary, period key, signature accept/tamper/old, duplicate
  event ignored, checkout applies the plan, atomic usage ok/refused, non-admin upgrade refused,
  admin gets a URL-mode elicitation, and the `/stripe/webhook` route accepts a signed event and
  rejects a bad signature.
- Usage and plans are per company (RLS + `org_id` in every key), and `get_my_plan` /
  `create_upgrade_link` are in the cross-tenant suite.

## Still needs the learner (billing cannot be fully finished without your Stripe test account)
- Create two test-mode Payment Links and set `STRIPE_PAYMENT_LINK_PRO`/`..._BUSINESS`, plus
  `STRIPE_WEBHOOK_SECRET` (the `/stripe/webhook` route is already wired).
- Apply `017_billing.sql`, deploy, and prove a test-mode upgrade changes the plan.
- Show a usage limit being reached and `get_my_plan` after upgrade; save `claude.png` /
  `chatgpt.png`.
- Tag `step-20-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:

## Verification status (2026-12-12)

Checked by Claude Code on the learner's machine. Nothing here was deployed.

- Typecheck (`tsc --noEmit`): PASS.
- Tests (`vitest run`): PASS, 76 of 76. These run in Node with stand-ins, not in the Workers runtime.
- Dry-run build (`wrangler deploy --dry-run`): PASS.
- Live deployment: NOT DEPLOYED. `https://learn-mcp-step-20.amnasahar-best.workers.dev/mcp` returns Cloudflare error 1042 (no Worker).
- OAuth, database, live tools and live tenant isolation: NOT TESTED, because there is no deployment.

### Blockers

1. **Hyperdrive limit.** The Cloudflare account uses 10 of the Free plan's 10 Hyperdrive configs (steps 06 to 12). This step has no config of its own, and `wrangler.jsonc` still has placeholder IDs for D1 and Hyperdrive, so it must not be deployed yet.
2. **Built on the old step 14.** This step's code descends from the old step 14 (now in `step-14-tasks/legacy/`), not the current step 14. It has no React widgets through `@modelcontextprotocol/ext-apps` (its widgets are hand-written HTML strings) and no pgvector search. Rebuilding it from the current step 14 needs the learner's approval, because it replaces this step's code.
3. **Workers runtime unavailable on this machine.** `workerd.exe` exits with 0xC0000135 (a DLL is missing; the Microsoft Visual C++ Redistributable x64 is likely needed), so `wrangler dev` and Workers-runtime tests cannot run here.
