# Step 20: Billing and Distribution

Live `/mcp` URL: not deployed yet (see "Deployment status").

This step was rebuilt on 2026-12-12/13 from the rebuilt step 19. The first step 20 build is kept unchanged in `legacy/`. It trusted Stripe metadata to choose the company, and these billing tests would fail against it.

## The plans (draft: check the numbers against your own bills)

| Plan | Price | Units a month | Why |
| --- | --- | --- | --- |
| free | $0 | 300 | Enough to try every tool; costs fit inside Cloudflare's and Neon's free tiers. |
| pro | $29 | 5,000 | A small team's daily use. Roughly 5,000 Worker requests, about as many Neon transactions, and some Workers AI embeddings cost well under $5 a month on paid plans (Workers Paid is $5 a month for the whole account), so this leaves margin for Stripe's fee and support. |
| business | $99 | 25,000 | Heavier use: imports and yearly reports. |

A unit is one tool call. A sales report or a bulk import costs 20 units (`TOOL_UNITS` in `src/billing.ts`), because it runs a Workflow or many queue batches.

## What was built

- **Migration `014_billing.sql`:** `company_plans`, `checkout_sessions` and `stripe_events`, each under forced row-level security. The connector can UPDATE only the plan and Stripe columns and a checkout's completion time, never `org_id`. There's no SECURITY DEFINER function: step 6's security tests forbid one, so the first design that used one was replaced.
- **A check on every call (`meterTools`):** once `BILLING` is `"enforce"`, every tool reads the company's plan and spends its units in the company's own Durable Object (`org:<orgId>`). That object handles one request at a time, so parallel calls can't go past the limit. At the limit, the tool returns a clear, recoverable error with the upgrade route. `get_my_plan` and `upgrade_plan` are never metered.
- **A confirmation for large calls:** a call that uses 5% or more of the monthly limit (a report or an import on the free plan) asks first, saying how many units it uses. It reuses step 16's sealed confirmation: a form-mode elicitation, or the `confirmation_token` fallback.
- **`get_my_plan`** (read-only, `ui://plan`): the plan, the units used this month, and how many are left. The widget holds no checkout.
- **`upgrade_plan`** (admins only): creates the Stripe Checkout session on the server for the signed-in company, records it against that company, and tags it with the company ID. It opens with a URL-mode elicitation, or returns the link as a fallback. The plan changes only when Stripe's webhook confirms payment.
- **`/stripe/webhook`:** verifies Stripe's signature (with a 5-minute window). The company tag only chooses which company to look in; under that company's row-level security, the session or subscription must be on record, so metadata or a forged tag changes nothing. Each event is processed once, and an event older than the last plan change is ignored.
- **A cancellation stops queued work:** a cancellation records `downgraded_at`. An import or report started before it stops at its next run-time check, with a clear reason.
- **ChatGPT listing setting:** `UPGRADE_LINKS: "off"` keeps the limits but drops the upgrade link and `upgrade_plan`.
- **`DISTRIBUTION.md`:** the submission checklist, privacy and terms drafts, a reviewer test account plan, and what is still missing.

## Verification (2026-12-13, on this machine; nothing deployed)

- `npm run typecheck`: exit 0. Architecture check: passed (7 rules).
- `npx vitest run`: **23 files, 428 / 428 pass.** `test/billing.test.ts` (17 tests) covers:
  - a member can't upgrade
  - A's session can't change B's plan, even with B in the metadata or the tag
  - a session the server never created is ignored
  - the same event twice changes the plan once
  - an older event after a newer one is ignored
  - 20 parallel calls can't pass the limit, and B's usage is separate
  - the ChatGPT setting
  - the higher limit applies once payment is confirmed
  - the large-call confirmation
  - signature checks

  A cancelled plan stopping a queued import is tested in `test/imports.test.ts`. The migration tests include the three new tables in the row-level security and least-privilege checks.
- `npm run build` and both dry-runs: exit 0 (gzip 1,882 KiB). `BILLING` shows as `"enforce"`.
- `npm run test:workers`: not run here (`workerd.exe` needs the Visual C++ Redistributable on this PC).

## Deployment status and what needs your approval

Not deployed. Besides step 18's resources (Neon branch `step-20`, Hyperdrive, D1, KV, queues, secrets), this step needs:
1. A Stripe account in **test mode**, with two products and monthly prices. Put their price IDs in `wrangler.jsonc` vars (`STRIPE_PRICE_PRO`, `STRIPE_PRICE_BUSINESS`).
2. The secrets: `npx wrangler secret put STRIPE_SECRET_KEY` (an `sk_test_...` key) and `STRIPE_WEBHOOK_SECRET`.
3. A webhook endpoint in Stripe at `https://<your worker>/stripe/webhook`, for `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted`.
4. `npm run db:migrate -- --target all` on the step 20 branch (applies `014_billing.sql`).

## Submission items only you can do

- A test-mode purchase: hit the limit, upgrade, then check `get_my_plan` in Claude and ChatGPT. Save the screenshots as `claude.png` and `chatgpt.png`.
- Fill the **TO DO** items in `DISTRIBUTION.md`.
- The three **Reflection** lines below, in your own words.

## Reflection (you write this in your own words)

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:

**Re-checked 2026-12-13** (after step 21 was built; this step's code didn't change): typecheck PASS, architecture check PASS, `npx vitest run` 23 files, 428 / 428 pass, build PASS, both dry-runs exit 0. Nothing deployed.
