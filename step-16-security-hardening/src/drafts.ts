// Step 11: per-user state in the UserState Durable Object.
//
//   * The write rate limit: at most RATE_LIMIT write-tool calls per user per
//     minute, counted exactly in the user's object. Every write tool calls
//     enforceWriteRateLimit first; if the object can't be reached, the write
//     is refused (fail closed), never let through.
//   * The draft-order tools: add_to_draft, view_draft, clear_draft and
//     submit_draft build an order over several messages. The draft lives in
//     the object; submit_draft writes it to Neon with the same createOrder
//     logic as create_order, tagged with the draft's ID so a retry can never
//     place it twice, and clears the draft only after the order is saved.
//
// The object is chosen from the verified tenant context only; no tool here
// takes a company, user or object name as input.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { asErrorResult, asTextResult, forTenant, type ToolResult } from "./db.js";
import type { Env, TenantContext } from "./env.js";
import { createOrder, createOrderInput, skuSchema } from "./orders.js";
import { enqueueEvents, eventEnvelope, recordOrderEvents, salesThresholdFor } from "./events.js";
import { formatCell } from "./sales.js";
import { userStateClient } from "./user-state-client.js";
import { confirmationTokenInput, type Confirmer } from "./security.js";
import { MAX_DRAFT_LINES, MAX_ITEM_QUANTITY, RATE_LIMIT, RATE_WINDOW_MS, type Draft } from "./user-state-core.js";
import { safeError } from "./redact.js";

/**
 * Check (and count) one write against the caller's per-user limit. Returns
 * null when the write may go ahead, or the error result to return instead.
 */
export async function enforceWriteRateLimit(env: Env, auth: TenantContext, tool: string): Promise<ToolResult | null> {
  let decision;
  try {
    decision = await userStateClient(env, auth).checkRateLimit();
  } catch (error) {
    console.error(`${tool}: rate limit check failed:`, safeError(error));
    return asErrorResult("The write rate limit can't be checked right now, so nothing was changed. Try again in a moment.", {
      error: "rate_limit_unavailable",
      tool,
      nextAction: "Wait a few seconds, then retry once. If it keeps failing, the server owner should check the USER_STATE Durable Object binding.",
    });
  }
  if (decision.allowed) return null;
  const retryAfterSeconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
  const retryAt = new Date(Date.now() + decision.retryAfterMs).toISOString();
  return asErrorResult(
    `Rate limit reached: at most ${RATE_LIMIT} write calls per user per minute. Nothing was changed. ` +
      `Try again in ${retryAfterSeconds} seconds (after ${retryAt}); retrying sooner will be refused the same way.`,
    {
      error: "RATE_LIMITED",
      tool,
      limit: RATE_LIMIT,
      windowSeconds: RATE_WINDOW_MS / 1000,
      retryAfterSeconds,
      retryAt,
      nextAction: `Wait ${retryAfterSeconds} seconds, then retry this call once. Tell the user the limit was reached.`,
    },
  );
}

/** Wrap a write tool's handler so the rate limit is checked before anything else runs. */
export function withWriteLimit<A, R = ToolResult>(env: Env, auth: TenantContext, tool: string, handler: (args: A, ctx?: unknown) => Promise<R>) {
  return async (args: A, ctx?: unknown): Promise<ToolResult | R> => (await enforceWriteRateLimit(env, auth, tool)) ?? (await handler(args, ctx));
}

function formatDraft(draft: Draft | null | undefined): string {
  if (!draft || draft.items.length === 0) {
    return draft?.customer_email ? `Customer: ${draft.customer_email}. The draft has no products yet.` : "Your draft order is empty.";
  }
  const lines = draft.items.map((i) => `- ${i.sku} x ${i.quantity}`).join("\n");
  const customer = draft.customer_email ? `Customer: ${draft.customer_email}` : "Customer: (not set yet: give customer_email to add_to_draft)";
  return `${customer}\n${lines}`;
}

/** The parts of a draft the model needs, without internal lock details. */
function draftView(draft: Draft | null | undefined) {
  if (!draft) return { exists: false, customerEmail: null, items: [], itemCount: 0, readyToSubmit: false };
  return {
    exists: true,
    draftId: draft.draftId,
    customerEmail: draft.customer_email,
    items: draft.items,
    itemCount: draft.items.length,
    readyToSubmit: !!draft.customer_email && draft.items.length > 0,
    lastChanged: new Date(draft.updatedAt).toISOString(),
    expiresAt: new Date(draft.updatedAt + 24 * 60 * 60 * 1000).toISOString(),
  };
}

function inProgress(tool: string, retryAfterMs: number | undefined): ToolResult {
  const seconds = Math.max(1, Math.ceil((retryAfterMs ?? 0) / 1000));
  return asErrorResult(`The draft is being submitted right now, so it can't change. Call view_draft in ${seconds} seconds to see whether the order was placed.`, {
    error: "submit_in_progress",
    tool,
    retryAfterSeconds: seconds,
    nextAction: "Wait, then call view_draft; do not submit again until it finishes.",
  });
}

const addToDraftInput = z.object({
  sku: skuSchema.describe("Product SKU from your company's catalog, e.g. WID-A."),
  quantity: z.number().int().min(1).max(MAX_ITEM_QUANTITY).describe(`How many to add, 1 to ${MAX_ITEM_QUANTITY}. Added to any quantity already in the draft for this SKU.`),
  customer_email: createOrderInput.shape.customer_email
    .optional()
    .describe("The email of an existing customer of your company. Give it once; it sets (or changes) the draft's customer."),
});

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function registerDraftTools(server: McpServer, env: Env, auth: TenantContext, confirmer: Confirmer) {
  server.registerTool(
    "add_to_draft",
    {
      description:
        "Use this when the user is building an order over several messages (\"start an order for alice@example.com\", \"add 3 WID-A\", \"and 2 more\"). " +
        "Adds a product to the signed-in user's draft order, which is kept between messages; the quantity adds to any already there for that SKU. " +
        `Give customer_email once to set the customer. Checks the SKU and customer exist in the company's catalog. At most ${MAX_DRAFT_LINES} products. ` +
        "Nothing is ordered until submit_draft. For an order the user has fully described in one message, use create_order instead.",
      inputSchema: addToDraftInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withWriteLimit(env, auth, "add_to_draft", async ({ sku, quantity, customer_email }: z.infer<typeof addToDraftInput>) => {
      // Check the catalog first, so a wrong SKU or customer is caught now, not at submit.
      const checked = await forTenant(env, auth, "add_to_draft", "read", async (query) => {
        const products = await query<{ name: string; catalog_price: unknown }>(
          "SELECT name, catalog_price FROM products WHERE org_id = $1 AND sku = $2",
          [auth.orgId, sku],
        );
        if (products.length === 0) {
          return asErrorResult(`${sku} is not in your catalog, so it was not added. The draft is unchanged.`, {
            error: "product_not_found",
            sku,
            nextAction: "Call find_products or get_sales_summary with group_by product to find the right SKU.",
          });
        }
        if (customer_email) {
          const customers = await query("SELECT 1 FROM customers WHERE org_id = $1 AND email = $2", [auth.orgId, customer_email]);
          if (customers.length === 0) {
            return asErrorResult(`No customer with the email ${customer_email} in your company, so nothing was added. The draft is unchanged.`, {
              error: "customer_not_found",
              nextAction: "Call get_sales_summary with group_by customer to see your customers' emails.",
            });
          }
        }
        return asTextResult("ok", { product: products[0].name, price: Number(products[0].catalog_price) });
      });
      if (checked.isError) return checked;

      const reply = await userStateClient(env, auth).addItem({ sku, quantity }, customer_email);
      if (reply.error === "submit_in_progress") return inProgress("add_to_draft", reply.retryAfterMs);
      if (reply.error === "too_many_lines") {
        return asErrorResult(`The draft already has ${MAX_DRAFT_LINES} different products, the most one order can hold. ${sku} was not added.`, {
          error: "too_many_lines",
          draft: draftView(reply.draft),
          nextAction: "Submit this draft with submit_draft, then start a new one for the rest.",
        });
      }
      if (reply.error === "quantity_too_large") {
        return asErrorResult(`That would make more than ${MAX_ITEM_QUANTITY} of ${sku} in one order, so it was not added.`, {
          error: "quantity_too_large",
          draft: draftView(reply.draft),
          nextAction: `Keep the total for ${sku} at ${MAX_ITEM_QUANTITY} or less.`,
        });
      }
      const view = draftView(reply.draft);
      const next = view.readyToSubmit ? "Call submit_draft when the user confirms." : "Set the customer with customer_email before submitting.";
      return asTextResult(`Added ${quantity} x ${sku} (${checked.structuredContent.product}) to your draft order. Nothing is ordered yet.\n${formatDraft(reply.draft)}\n${next}`, {
        added: { sku, quantity, product: checked.structuredContent.product },
        draft: view,
      });
    }),
  );

  server.registerTool(
    "view_draft",
    {
      description:
        "Use this to show the signed-in user's current draft order (customer and products) before they submit it, or to check whether a submit finished. " +
        "The draft is kept per user between messages and is cleared after 24 hours without changes. Read-only.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const draft = await userStateClient(env, auth).getDraft();
        return asTextResult(formatDraft(draft), { draft: draftView(draft) });
      } catch (error) {
        console.error("view_draft failed:", safeError(error));
        return asErrorResult("The draft can't be read right now. Try again in a moment.", { error: "draft_unavailable", tool: "view_draft" });
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      description:
        "Use this only when the user asks to throw away their draft order and start over. Deletes the draft; it places no order and cannot be undone.",
      inputSchema: z.object({ confirmation_token: confirmationTokenInput }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    withWriteLimit(env, auth, "clear_draft", async (args: { confirmation_token?: string }, ctx) => {
      // Step 16: deleting the draft cannot be undone, so the user confirms first.
      const ask = await confirmer.check(ctx, "clear_draft", args, { summary: "Throw away your draft order. No order is placed.", word: "CLEAR" });
      if (ask) return ask;
      const reply = await userStateClient(env, auth).clearDraft();
      if (reply.error === "submit_in_progress") return inProgress("clear_draft", reply.retryAfterMs);
      return asTextResult("Your draft order has been cleared. No order was placed.", { cleared: true });
    }),
  );

  server.registerTool(
    "submit_draft",
    {
      description:
        "Use this when the user confirms they want to place their draft order. Places the draft as one real order for the company (prices from the current catalog, " +
        "saved in one transaction), then clears the draft. Needs a customer and at least one product. A draft becomes at most one order: " +
        "if this is called again for the same draft (for example after a timeout), it returns the order already placed instead of creating another. " +
        "If the order can't be saved, the draft is kept so the user can fix it and try again.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    withWriteLimit(env, auth, "submit_draft", async () => {
      const client = userStateClient(env, auth);
      const held = await client.beginSubmit();
      if (held.error === "submit_in_progress") return inProgress("submit_draft", held.retryAfterMs);
      const draft = held.draft;
      if (held.error === "draft_incomplete" || !draft || !draft.customer_email || draft.items.length === 0) {
        return asErrorResult(
          "The draft needs a customer and at least one product before it can be submitted. Use add_to_draft (with customer_email for the customer), then submit again.",
          { error: "draft_incomplete", draft: draftView(draft), nextAction: "Call add_to_draft with the missing details." },
        );
      }

      // Step 15: a newly placed order records its events in the same
      // transaction. A draft that was already placed records none again.
      const envelope = eventEnvelope(auth);
      const threshold = await salesThresholdFor(env, auth);
      let eventIds: string[] = [];
      const placed = await forTenant(env, auth, "submit_draft", "write", async (query) => {
        const order = await createOrder(
          query,
          auth.orgId,
          { customer_email: draft.customer_email!, items: draft.items },
          { sourceDraftId: draft.draftId },
        );
        if (!order.alreadyPlaced) eventIds = await recordOrderEvents(query, envelope, order, threshold);
        return asTextResult("ok", { ...order });
      });
      if (!placed.isError) await enqueueEvents(env, envelope, eventIds);

      if (placed.isError) {
        // Nothing was saved: release the draft so the user can fix and retry.
        await client.abortSubmit(draft.draftId).catch(() => {});
        return asErrorResult(`${placed.content[0]?.text ?? "The order could not be placed."} Your draft is unchanged.`, {
          ...placed.structuredContent,
          draftKept: true,
          draft: draftView(draft),
        });
      }

      // The order is saved. Clear the draft; if that fails, the next submit
      // returns this same order (the draft ID is stored with it).
      const cleared = (await client.finishSubmit(draft.draftId).catch(() => ({ cleared: false }))).cleared === true;
      const order = placed.structuredContent as {
        orderNumber: string;
        orderDate: string;
        customer: string;
        lines: { sku: string; quantity: number; unit_price: number; line_total: number }[];
        total: number;
        alreadyPlaced: boolean;
      };
      const lines = order.lines
        .map((l) => `- ${l.sku} x ${l.quantity} at ${formatCell("revenue", l.unit_price)} = ${formatCell("revenue", l.line_total)}`)
        .join("\n");
      const head = order.alreadyPlaced
        ? `This draft was already placed as order ${order.orderNumber}; no second order was created.`
        : `Placed order ${order.orderNumber} on ${order.orderDate} for ${order.customer}:`;
      const tail = cleared
        ? "Your draft has been cleared."
        : "The order is saved, but the draft could not be cleared yet. Submitting it again returns this same order; it will not order twice.";
      return asTextResult(`${head}\n${lines}\nTotal: ${formatCell("revenue", order.total)}\n${tail}`, {
        created: !order.alreadyPlaced,
        ...order,
        draftId: draft.draftId,
        draftCleared: cleared,
      });
    }),
  );
}
