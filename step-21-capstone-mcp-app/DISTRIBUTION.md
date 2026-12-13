# Distribution: directory submission pack (draft)

Fill the gaps marked **TO DO** before submitting. Check each item against the live docs on the day you submit, because the directories' rules change: Claude's connector directory submission and review criteria, the `build-mcp-app` skill's directory checklist (`.claude/skills/build-mcp-app`), and OpenAI's plugin submission guidelines.

## Checklist

| Item | Status |
| --- | --- |
| Remote server over Streamable HTTP at a stable HTTPS URL (`/mcp`) on a custom domain | TO DO: custom domain (step 18 DEPLOY.md) |
| OAuth sign-in with protected resource metadata; tokens checked for this server's audience | Done (steps 4 and 16) |
| Every tool has a clear name, a description written for the model, a tight Zod input schema and correct annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint` on `upgrade_plan`) | Done (`test/tools.test.ts`) |
| Destructive actions confirmed first (elicitation, or the two-call fallback) | Done (step 16) |
| Widgets: self-contained `ui://` pages, no network loads, host theme followed, a text answer behind every screen | Done (`test/widgets.test.ts`) |
| No checkout, card form or payment link inside a widget; payment only on Stripe's page | Done (`ui://plan` has none; `test/billing.test.ts`) |
| Results that carry other people's text are marked as untrusted data | Done (step 16) |
| Privacy policy URL | TO DO: publish the draft below |
| Terms of service URL | TO DO: publish the draft below |
| Support contact (an email address that's read) | TO DO |
| Logo (square, light and dark) and a short and long description | TO DO |
| Screenshots: the dashboard, the orders table, the order form, the plan widget, in Claude and ChatGPT | TO DO (after deploy) |
| Reviewer test account with sample data and a written test plan | TO DO: see "Test account for reviewers" |
| Cross-client test plan passed on production | TO DO (`CROSS-CLIENT-TEST-PLAN.md`) |

## The ChatGPT listing setting

A listed ChatGPT plugin may not show plans, promote upgrades or link to checkout (OpenAI's guidelines, section 5.1). Deploy the listing with `UPGRADE_LINKS` set to `"off"` (in `wrangler.jsonc` vars, or a separate environment for the listing). The limits still hold, but `upgrade_plan` refuses and the limit message drops the upgrade suggestion (`test/billing.test.ts` checks both). Companies upgrade from their account page instead.

## Privacy policy (draft: have it reviewed before you publish it)

- **What we store:** your company's sales data (customers, products, orders), the policies and playbook you add, your sign-in account (name, email), your company membership and role, your plan and usage counts, and Stripe's customer and subscription IDs. We never see or store card details; Stripe handles payment.
- **Where:** Cloudflare (the server, sign-in data in D1, settings in KV, per-user state in Durable Objects) and Neon Postgres (business data), in the regions you choose when you deploy.
- **Who can see it:** only members of your company, each with their role's rights. Every company's data is kept apart by row-level security, tested on every change.
- **Logs:** each tool call is logged with the user, company, tool, time and outcome, never its arguments or results. Logs are kept for Cloudflare's retention period.
- **AI apps:** what a tool returns is shown to the AI app you connected (Claude or ChatGPT) under that app's own privacy terms.
- **Deletion:** a company admin can ask for the company's data to be deleted at **TO DO: support email**.

## Terms of service (draft)

The service is provided as is, for managing your own company's sales data. Plans renew monthly until cancelled; a cancellation takes effect at the end of the paid period and any work already queued stops at its next check. Usage limits reset on the 1st of each month (UTC). **TO DO:** governing law, liability, and your business details.

## Test account for reviewers

1. Create a company `reviewer-demo` and copy the demo data into it: `npm run db:seed -- reviewer-demo --target shared` (a dry run), then again with `--confirm <database>`.
2. Create two users in it: an admin (`reviewer-admin@…`) and a member (`reviewer-member@…`), with passwords sent to the reviewers through the submission form only.
3. Give it the `pro` plan so reviewers don't hit the free limit (a test-mode checkout, or an admin update of `company_plans` on the staging branch).
4. Reviewer script: the 20 prompts in `evals/dashboard-prompts.json` and the 25 checks in `CROSS-CLIENT-TEST-PLAN.md`.

## What's still missing before you can submit

The custom domain, the published privacy policy and terms, a support email, the logo and descriptions, screenshots from production, the reviewer accounts, and a passing cross-client run on production.
