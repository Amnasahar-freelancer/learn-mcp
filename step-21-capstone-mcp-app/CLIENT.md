# CLIENT: Stockroom Inventory

> ✍️ **You fill in the parts marked _To do_** after a real interview and demo, with a small business or a classmate playing one. Nothing here is invented: the discovery notes, the demo feedback and the acceptance results stay empty until you have them. The proposal and the price below are drafts for you to adjust.

**Client:** _To do: the business's name, what it sells, and how many staff use the stockroom._
**Product:** Stockroom Inventory. The client's staff run the stockroom by asking Claude or ChatGPT, and the right screen appears in the chat.

## Discovery notes (30-minute interview)

_To do._ Questions to ask:

1. How do you track stock today (spreadsheet, paper, an app)? Who updates it, and when?
2. How do you find out something is running low? What did the last stockout cost you?
3. Who places orders with suppliers, and who has to approve them?
4. How many suppliers do you have, and how long do their deliveries take?
5. Which of your staff already use Claude or ChatGPT?

## Proposal (one page)

**Problem.** _To do: the client's own words from the interview._

**Scope: what you get.**

- Stock levels, lowest first, with a status (in stock, low or out), as an interactive table in the chat.
- Stock changes recorded by staff (received, sold, damaged, returned, a shelf count), with history kept. Stock can never go below zero.
- A reorder form: every low product grouped by supplier, with suggested quantities. Submitting it drafts one purchase order per supplier.
- Purchase orders: staff draft them; only managers approve, receive (which adds the stock) or cancel them, and receiving and cancelling are confirmed first.
- A stock dashboard: stock value, units on hand, low items and open orders.
- A weekly reorder-review skill that checks low stock, proposes orders and explains them.
- Each company's data is kept apart from every other company's.
- Plans with monthly usage limits, and an upgrade through Stripe checkout (test mode until launch).

**Out of scope.** Sending orders to suppliers by email or EDI, supplier invoices and payments, barcode scanning, multiple warehouses, and accounting exports. Each of these can be quoted separately.

**Works in:** claude.ai, Claude Desktop and ChatGPT.

## Price

| Plan | Monthly price | Monthly usage (tool calls; reports and imports count 20) |
| --- | --- | --- |
| Free | $0 | 300 |
| Pro | $29 | 5,000 |
| Business | $99 | 25,000 |

**The costs behind it.** These are estimates; check them against the current pricing pages before quoting.

- **Cloudflare Workers Paid:** $5 a month for the whole product, shared by all client companies. It covers the Worker, Durable Objects, Queues, Workflows, KV and D1 at this size.
- **Neon:** a paid plan once the free plan's limits are reached, shared by all shared-tier companies. A dedicated database for one enterprise company is priced separately.
- **Stripe:** a fee on each card payment (see stripe.com/pricing).
- **Support and changes:** _To do: your hours a month and your rate._

A small distributor with 5 to 10 staff making about 100 calls a working day uses roughly 2,000 to 3,000 units a month, which fits Pro.

## Live demo notes

_To do: the date, who attended, what you showed (use the demo script in NOTES.md), what the client said, and any change you made as a result._

## Acceptance tests (in the client's words)

Rewrite each test in the client's own words after the interview, then mark it **Passed** or **Failed** after the client tries the app in Claude or ChatGPT.

| # | The client says | It works if | Result |
| --- | --- | --- | --- |
| 1 | "Show me what's running low." | A stock table with only our products, lowest first | _Not run_ |
| 2 | "Get the restock ready." | A reorder form grouped by supplier; submitting it creates a draft order | _Not run_ |
| 3 | "We found three broken ones on the shelf." | Stock goes down by three and the change is recorded; it can't go below zero | _Not run_ |
| 4 | As a staff member: "Approve that order." | Refused: only a manager can approve | _Not run_ |
| 5 | As a manager: "The delivery for that order arrived." | It asks me to confirm, then adds the stock once | _Not run_ |
