# Distribution: plans, directory listing and submission materials

## Plans (stored in Neon, per company)

| Plan | Price | Monthly tool calls |
| --- | --- | --- |
| free | $0 | 100 |
| pro | $29 | 1,000 |
| business | $99 | 10,000 |

Plans live in `org_plans`, usage in `org_usage` (reset by `period` = `YYYY-MM`). Both are
tenant-scoped with row-level security. The limit is consumed atomically in
`consumeUsage` (`INSERT ... ON CONFLICT ... WHERE used + n <= limit`), so concurrent calls cannot
both take the last slot.

## Stripe (test mode)
1. Create two **Payment Links** (pro, business) in test mode; put them in the Worker secrets
   `STRIPE_PAYMENT_LINK_PRO` and `STRIPE_PAYMENT_LINK_BUSINESS`.
2. Set a webhook endpoint to `https://<your-domain>/stripe/webhook` for
   `checkout.session.completed`; put the signing secret in `STRIPE_WEBHOOK_SECRET`.
3. On Checkout, carry `metadata.org_id` and `metadata.plan` so the completed session moves the
   right company to the right plan. The webhook verifies the signature, then calls
   `handleStripeEvent`, which ignores duplicate event ids.
4. Cancellation: on `customer.subscription.deleted`, set the company back to `free`.

**The `/stripe/webhook` route is already wired in `src/index.ts` (before `/mcp`). Its shape:**
```ts
if (new URL(request.url).pathname === "/stripe/webhook" && request.method === "POST") {
  const payload = await request.text();
  const sig = request.headers.get("stripe-signature") ?? "";
  const ok = await verifyStripeSignature(payload, sig, env.STRIPE_WEBHOOK_SECRET ?? "");
  if (!ok) return new Response("bad signature", { status: 400 });
  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try { await handleStripeEvent(client, JSON.parse(payload)); }
  finally { await client.end().catch(() => {}); }
  return new Response("ok");
}
```

## Claude directory listing checklist
- [ ] Remote server on HTTPS with a stable `/mcp` URL and a custom domain.
- [ ] OAuth sign-in; the tool list has clear names, descriptions and annotations.
- [ ] A short listing description and 3-5 example prompts.
- [ ] Logo, category, support URL and privacy policy URL.
- [ ] Test-mode upgrade and `get_my_plan` verified in Claude.
- [ ] Submit through the Claude integrations/connectors form (don't actually submit until ready).

## ChatGPT (Plugins / custom MCP server) checklist
- [ ] Add the server as a custom MCP server with the same `/mcp` URL and OAuth.
- [ ] Confirm the tools and the `get_my_plan` widget render.
- [ ] A short description and example prompts for the ChatGPT UI.
- [ ] Privacy policy and support contact.

## Submission materials
- Name: Stockroom Sales Assistant
- One line: "Run your small distributorship's sales from chat: orders, reports and insights."
- Example prompts: "Show my top customers", "Start the 2025 sales report", "What's my plan?".
- Pricing: free / $29 pro / $99 business per company per month.
- Screenshots: `claude.png`, `chatgpt.png` (usage limit reached; `get_my_plan` after a test upgrade).
