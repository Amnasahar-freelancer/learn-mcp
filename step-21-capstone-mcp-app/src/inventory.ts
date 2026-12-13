// Step 21: Stockroom Inventory. Stock levels, stock movements, suppliers and
// purchase orders for the signed-in company, in Neon under forced row-level
// security (migration 015). Every query runs through forTenant, so the
// company always comes from the verified token; no input names a company.
//
// Roles: "staff" are the company's members, "managers" its admins.
//   * Anyone in the company can look up stock, record a stock movement and
//     draft a purchase order.
//   * Only a manager can approve, receive or cancel a purchase order.
//     Receiving and cancelling are confirmed first (step 16's sealed
//     confirmation), because neither can be undone.
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { asErrorResult, asTextResult, forTenant, ToolError, type Query, type ToolResult } from "./db.js";
import type { Env, TenantContext } from "./env.js";
import { confirmationTokenInput, type Confirmer } from "./security.js";
import { enforceWriteRateLimit } from "./drafts.js";
import { DASHBOARD_URI, PO_CARD_URI, REORDER_FORM_URI, STOCK_TABLE_URI } from "./widgets.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

const sku = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9-]+$/, "A SKU has letters, digits and '-' only.");
const poNumber = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^PO-[0-9A-F]{10}$/, "A purchase order number looks like PO-1A2B3C4D5E.")
  .describe("The purchase order number, e.g. PO-1A2B3C4D5E.");
const shortNote = (max: number) => z.string().trim().max(max).optional();

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const money = (v: unknown) => Math.round(num(v) * 100) / 100;

function managerOnly(auth: TenantContext, tool: string): ToolResult | null {
  if (auth.role === "admin") return null;
  return asErrorResult(`Only a manager (a company admin) can use ${tool}. Ask a manager in your company to do it.`, { error: "forbidden", tool, status: 403 });
}

// ---------------------------------------------------------------------------
// Stock
// ---------------------------------------------------------------------------

export const listStockInput = z.object({
  status: z.enum(["all", "low", "out"]).optional().describe("all (default), low (at or below the reorder point), or out (none on hand)."),
  page_size: z.number().int().min(1).max(50).optional().describe("Products per page, 1 to 50. Defaults to 20."),
  cursor: z.string().max(40).optional().describe("The nextCursor from the previous page, to get the next one."),
});

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  const n = Number(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!Number.isInteger(n) || n < 0 || n > 100_000) throw new ToolError("That cursor is not valid. Call list_stock again without a cursor.", { error: "bad_cursor" });
  return n;
}
const encodeCursor = (offset: number) => Buffer.from(String(offset), "utf8").toString("base64url");

export type StockRow = { sku: string; product: string; on_hand: number; reorder_point: number; reorder_qty: number; supplier: string; unit_cost: number; status: "ok" | "low" | "out" };

function shapeStock(r: Record<string, unknown>): StockRow {
  const onHand = num(r.on_hand);
  const point = num(r.reorder_point);
  return {
    sku: String(r.sku),
    product: String(r.product),
    on_hand: onHand,
    reorder_point: point,
    reorder_qty: num(r.reorder_qty),
    supplier: String(r.supplier),
    unit_cost: money(r.unit_cost),
    status: onHand === 0 ? "out" : onHand <= point ? "low" : "ok",
  };
}

const STOCK_SELECT = `
  SELECT s.sku, p.name AS product, s.on_hand, s.reorder_point, s.reorder_qty, sup.name AS supplier, s.unit_cost
  FROM stock_levels s
  JOIN products p ON p.org_id = s.org_id AND p.sku = s.sku
  JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
  WHERE s.org_id = $1`;

export async function listStock(query: Query, orgId: string, input: z.infer<typeof listStockInput>) {
  const size = input.page_size ?? 20;
  const offset = decodeCursor(input.cursor);
  const filter = input.status === "low" ? " AND s.on_hand <= s.reorder_point" : input.status === "out" ? " AND s.on_hand = 0" : "";
  const rows = await query(`${STOCK_SELECT}${filter} ORDER BY (s.on_hand::numeric / GREATEST(s.reorder_point, 1)), s.sku LIMIT $2 OFFSET $3`, [orgId, size + 1, offset]);
  const items = rows.slice(0, size).map(shapeStock);
  const hasMore = rows.length > size;
  return { items, status: input.status ?? "all", hasMore, nextCursor: hasMore ? encodeCursor(offset + size) : null };
}

export const movementInput = z.object({
  sku,
  quantity_change: z
    .number()
    .int()
    .min(-100_000)
    .max(100_000)
    .refine((n) => n !== 0, "The change can't be zero.")
    .describe("How many units came in (positive) or went out (negative)."),
  reason: z.enum(["received", "sold", "count_adjustment", "damaged", "returned"]).describe("Why stock changed."),
  note: shortNote(200).describe("Optional short note, e.g. 'shelf count, aisle 3'."),
});

export async function recordMovement(query: Query, auth: TenantContext, input: z.infer<typeof movementInput>) {
  const [row] = await query<{ on_hand: number }>("SELECT on_hand FROM stock_levels WHERE org_id = $1 AND sku = $2 FOR UPDATE", [auth.orgId, input.sku]);
  if (!row) throw new ToolError(`No stocked product has SKU ${input.sku}. Call list_stock to see the SKUs.`, { error: "unknown_sku", sku: input.sku });
  const next = num(row.on_hand) + input.quantity_change;
  if (next < 0) {
    throw new ToolError(`Only ${row.on_hand} of ${input.sku} are on hand, so ${-input.quantity_change} can't go out. Nothing was changed.`, {
      error: "not_enough_stock",
      sku: input.sku,
      onHand: num(row.on_hand),
    });
  }
  await query("UPDATE stock_levels SET on_hand = $3, updated_at = now() WHERE org_id = $1 AND sku = $2", [auth.orgId, input.sku, next]);
  await query("INSERT INTO stock_movements (org_id, sku, delta, reason, note, user_id) VALUES ($1, $2, $3, $4, $5, $6)", [
    auth.orgId,
    input.sku,
    input.quantity_change,
    input.reason,
    input.note || null,
    auth.userId,
  ]);
  return { sku: input.sku, change: input.quantity_change, reason: input.reason, onHand: next };
}

// ---------------------------------------------------------------------------
// Suppliers and the reorder form
// ---------------------------------------------------------------------------

export async function listSuppliers(query: Query, orgId: string) {
  const rows = await query(
    `SELECT sup.supplier_id, sup.name, sup.email, sup.lead_time_days, sup.terms,
            count(s.sku)::int AS products, count(s.sku) FILTER (WHERE s.on_hand <= s.reorder_point)::int AS low
     FROM suppliers sup LEFT JOIN stock_levels s ON s.org_id = sup.org_id AND s.supplier_id = sup.supplier_id
     WHERE sup.org_id = $1 GROUP BY sup.org_id, sup.supplier_id ORDER BY sup.name LIMIT 100`,
    [orgId],
  );
  return rows.map((r) => ({
    supplier_id: num(r.supplier_id),
    name: String(r.name),
    email: r.email == null ? null : String(r.email),
    lead_time_days: num(r.lead_time_days),
    terms: r.terms == null ? null : String(r.terms),
    products: num(r.products),
    low: num(r.low),
  }));
}

export type ReorderGroup = { supplier_id: number; supplier: string; lead_time_days: number; lines: { sku: string; product: string; on_hand: number; reorder_point: number; quantity: number; unit_cost: number }[] };

export async function reorderSuggestions(query: Query, orgId: string): Promise<ReorderGroup[]> {
  const rows = await query(
    `SELECT s.supplier_id, sup.name AS supplier, sup.lead_time_days, s.sku, p.name AS product, s.on_hand, s.reorder_point, s.reorder_qty, s.unit_cost
     FROM stock_levels s
     JOIN products p ON p.org_id = s.org_id AND p.sku = s.sku
     JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
     WHERE s.org_id = $1 AND s.on_hand <= s.reorder_point
     ORDER BY sup.name, s.sku LIMIT 200`,
    [orgId],
  );
  const groups = new Map<number, ReorderGroup>();
  for (const r of rows) {
    const id = num(r.supplier_id);
    if (!groups.has(id)) groups.set(id, { supplier_id: id, supplier: String(r.supplier), lead_time_days: num(r.lead_time_days), lines: [] });
    groups.get(id)!.lines.push({
      sku: String(r.sku),
      product: String(r.product),
      on_hand: num(r.on_hand),
      reorder_point: num(r.reorder_point),
      quantity: num(r.reorder_qty),
      unit_cost: money(r.unit_cost),
    });
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------

export const createPoInput = z.object({
  supplier_id: z.number().int().min(1).describe("The supplier to order from (supplier_id from list_suppliers or open_reorder_form)."),
  lines: z
    .array(z.object({ sku, quantity: z.number().int().min(1).max(100_000).describe("Units to order.") }))
    .min(1)
    .max(50)
    .describe("The products and quantities. Each SKU once; each must be stocked from this supplier."),
  notes: shortNote(500).describe("Optional notes for the supplier or the approver."),
});

export type PurchaseOrder = {
  po_number: string;
  status: string;
  supplier: string;
  supplier_id: number;
  notes: string | null;
  created_at: string;
  approved_at: string | null;
  received_at: string | null;
  lines: { sku: string; product: string; quantity: number; unit_cost: number; line_total: number }[];
  total: number;
};

const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());

export async function readPurchaseOrder(query: Query, orgId: string, number: string): Promise<PurchaseOrder | null> {
  const [po] = await query(
    `SELECT po.po_number, po.status, po.supplier_id, sup.name AS supplier, po.notes, po.created_at, po.approved_at, po.received_at
     FROM purchase_orders po JOIN suppliers sup ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
     WHERE po.org_id = $1 AND po.po_number = $2`,
    [orgId, number],
  );
  if (!po) return null;
  const lines = (
    await query(
      `SELECT l.sku, p.name AS product, l.quantity, l.unit_cost FROM purchase_order_lines l
       JOIN products p ON p.org_id = l.org_id AND p.sku = l.sku
       WHERE l.org_id = $1 AND l.po_number = $2 ORDER BY l.sku`,
      [orgId, number],
    )
  ).map((l) => ({ sku: String(l.sku), product: String(l.product), quantity: num(l.quantity), unit_cost: money(l.unit_cost), line_total: money(num(l.quantity) * num(l.unit_cost)) }));
  return {
    po_number: String(po.po_number),
    status: String(po.status),
    supplier: String(po.supplier),
    supplier_id: num(po.supplier_id),
    notes: po.notes == null ? null : String(po.notes),
    created_at: iso(po.created_at)!,
    approved_at: iso(po.approved_at),
    received_at: iso(po.received_at),
    lines,
    total: money(lines.reduce((s, l) => s + l.line_total, 0)),
  };
}

function newPoNumber(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return `PO-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

export async function createPurchaseOrder(query: Query, auth: TenantContext, input: z.infer<typeof createPoInput>): Promise<PurchaseOrder> {
  const skus = input.lines.map((l) => l.sku);
  if (new Set(skus).size !== skus.length) throw new ToolError("Each SKU may appear once on an order; add the quantities together.", { error: "duplicate_sku" });
  const [supplier] = await query("SELECT 1 FROM suppliers WHERE org_id = $1 AND supplier_id = $2", [auth.orgId, input.supplier_id]);
  if (!supplier) throw new ToolError(`There is no supplier ${input.supplier_id} in your company. Call list_suppliers to see them.`, { error: "unknown_supplier" });
  const stocked = await query<{ sku: string; unit_cost: string; supplier_id: string }>(
    "SELECT sku, unit_cost, supplier_id FROM stock_levels WHERE org_id = $1 AND sku = ANY($2::text[])",
    [auth.orgId, skus],
  );
  const bySku = new Map(stocked.map((s) => [s.sku, s]));
  const missing = skus.filter((s) => !bySku.has(s));
  if (missing.length) throw new ToolError(`These SKUs aren't stocked in your company: ${missing.join(", ")}. Nothing was created.`, { error: "unknown_sku", skus: missing });
  const otherSupplier = skus.filter((s) => num(bySku.get(s)!.supplier_id) !== input.supplier_id);
  if (otherSupplier.length) {
    throw new ToolError(`These SKUs come from another supplier: ${otherSupplier.join(", ")}. Make one order per supplier. Nothing was created.`, { error: "wrong_supplier", skus: otherSupplier });
  }
  const number = newPoNumber();
  await query("INSERT INTO purchase_orders (org_id, po_number, supplier_id, notes, created_by) VALUES ($1, $2, $3, $4, $5)", [
    auth.orgId,
    number,
    input.supplier_id,
    input.notes || null,
    auth.userId,
  ]);
  for (const line of input.lines) {
    await query("INSERT INTO purchase_order_lines (org_id, po_number, sku, quantity, unit_cost) VALUES ($1, $2, $3, $4, $5)", [
      auth.orgId,
      number,
      line.sku,
      line.quantity,
      bySku.get(line.sku)!.unit_cost,
    ]);
  }
  return (await readPurchaseOrder(query, auth.orgId, number))!;
}

async function lockPo(query: Query, orgId: string, number: string) {
  const [po] = await query<{ status: string }>("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_number = $2 FOR UPDATE", [orgId, number]);
  if (!po) throw new ToolError(`There is no purchase order ${number} in your company. Call list_purchase_orders to see them.`, { error: "not_found", po_number: number });
  return po.status;
}

export async function approvePo(query: Query, auth: TenantContext, number: string) {
  const status = await lockPo(query, auth.orgId, number);
  if (status === "approved") return readPurchaseOrder(query, auth.orgId, number); // already done: same answer
  if (status !== "draft") throw new ToolError(`${number} is ${status}, so it can't be approved.`, { error: "wrong_status", status });
  await query("UPDATE purchase_orders SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND po_number = $2", [auth.orgId, number, auth.userId]);
  return readPurchaseOrder(query, auth.orgId, number);
}

export async function receivePo(query: Query, auth: TenantContext, number: string) {
  const status = await lockPo(query, auth.orgId, number);
  if (status === "received") return readPurchaseOrder(query, auth.orgId, number); // received once only
  if (status !== "approved") throw new ToolError(`${number} is ${status}; only an approved order can be received.`, { error: "wrong_status", status });
  const lines = await query<{ sku: string; quantity: number }>("SELECT sku, quantity FROM purchase_order_lines WHERE org_id = $1 AND po_number = $2", [auth.orgId, number]);
  for (const l of lines) {
    await query("UPDATE stock_levels SET on_hand = on_hand + $3, updated_at = now() WHERE org_id = $1 AND sku = $2", [auth.orgId, l.sku, l.quantity]);
    await query("INSERT INTO stock_movements (org_id, sku, delta, reason, po_number, user_id) VALUES ($1, $2, $3, 'po_received', $4, $5)", [
      auth.orgId,
      l.sku,
      l.quantity,
      number,
      auth.userId,
    ]);
  }
  await query("UPDATE purchase_orders SET status = 'received', received_at = now() WHERE org_id = $1 AND po_number = $2", [auth.orgId, number]);
  return readPurchaseOrder(query, auth.orgId, number);
}

export async function cancelPo(query: Query, auth: TenantContext, number: string) {
  const status = await lockPo(query, auth.orgId, number);
  if (status === "cancelled") return readPurchaseOrder(query, auth.orgId, number);
  if (status === "received") throw new ToolError(`${number} was already received, so it can't be cancelled.`, { error: "wrong_status", status });
  await query("UPDATE purchase_orders SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND po_number = $2", [auth.orgId, number]);
  return readPurchaseOrder(query, auth.orgId, number);
}

export async function listPurchaseOrders(query: Query, orgId: string, status: string | undefined) {
  const rows = await query(
    `SELECT po.po_number, po.status, sup.name AS supplier, po.created_at,
            coalesce(sum(l.quantity * l.unit_cost), 0) AS total
     FROM purchase_orders po
     JOIN suppliers sup ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
     LEFT JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_number = po.po_number
     WHERE po.org_id = $1 AND ($2::text IS NULL OR po.status = $2)
     GROUP BY po.po_number, po.status, sup.name, po.created_at
     ORDER BY po.created_at DESC LIMIT 25`,
    [orgId, status ?? null],
  );
  return rows.map((r) => ({ po_number: String(r.po_number), status: String(r.status), supplier: String(r.supplier), created_at: iso(r.created_at), total: money(r.total) }));
}

// ---------------------------------------------------------------------------
// The KPI dashboard (reuses step 19's ui://dashboard and its library)
// ---------------------------------------------------------------------------

export async function inventoryDashboard(query: Query, orgId: string) {
  const [k] = await query(
    `SELECT count(*)::int AS products, coalesce(sum(on_hand), 0)::int AS units, coalesce(sum(on_hand * unit_cost), 0) AS value,
            count(*) FILTER (WHERE on_hand <= reorder_point)::int AS low
     FROM stock_levels WHERE org_id = $1`,
    [orgId],
  );
  const [open] = await query<{ n: number }>("SELECT count(*)::int AS n FROM purchase_orders WHERE org_id = $1 AND status IN ('draft', 'approved')", [orgId]);
  const bySupplier = await query(
    `SELECT sup.name AS supplier, coalesce(sum(s.on_hand * s.unit_cost), 0) AS value, count(s.sku)::int AS products
     FROM suppliers sup LEFT JOIN stock_levels s ON s.org_id = sup.org_id AND s.supplier_id = sup.supplier_id
     WHERE sup.org_id = $1 GROUP BY sup.name ORDER BY value DESC LIMIT 8`,
    [orgId],
  );
  const low = (await listStock(query, orgId, { status: "low", page_size: 8 })).items;
  const pos = (await listPurchaseOrders(query, orgId, undefined)).filter((p) => p.status === "draft" || p.status === "approved").slice(0, 5);
  return {
    // For the text answer only (the widget reads kpis and panels).
    lowSkus: low.map((s) => s.sku),
    openOrders: pos.map((p) => p.po_number),
    title: "Stock dashboard",
    period: "Now",
    kpis: [
      { label: "Stock value", value: money(k?.value), format: "money" as const },
      { label: "Units on hand", value: num(k?.units), format: "count" as const },
      { label: "Low or out", value: num(k?.low), format: "count" as const },
      { label: "Open orders", value: num(open?.n), format: "count" as const },
    ],
    panels: [
      {
        id: "value_by_supplier",
        kind: "bars" as const,
        title: "Stock value by supplier",
        subtitle: "At cost",
        rows: bySupplier.map((r) => ({ label: String(r.supplier), value: money(r.value), detail: `${num(r.products)} products` })),
      },
      {
        id: "low_stock",
        kind: "table" as const,
        title: "Low stock",
        subtitle: "At or below the reorder point",
        columns: ["SKU", "Product", "On hand", "Reorder at"],
        rows: low.map((s) => [s.sku, s.product, s.on_hand, s.reorder_point]),
      },
      {
        id: "open_orders",
        kind: "table" as const,
        title: "Open purchase orders",
        subtitle: "Draft or approved",
        columns: ["Order", "Supplier", "Status", "Total"],
        rows: pos.map((p) => [p.po_number, p.supplier, p.status, p.total]),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

function poText(po: PurchaseOrder, lead: string): string {
  const lines = po.lines.map((l) => `- ${l.sku} ${l.product}: ${l.quantity} x ${l.unit_cost.toFixed(2)} = ${l.line_total.toFixed(2)}`).join("\n");
  return `${lead}\n${po.po_number} to ${po.supplier}, status ${po.status}, total ${po.total.toFixed(2)}.\n${lines}${po.notes ? `\nNotes: ${po.notes}` : ""}`;
}

export function registerInventory(server: McpServer, env: Env, auth: TenantContext, confirmer: Confirmer): void {
  registerAppTool(
    server,
    "list_stock",
    {
      description:
        "Use this when the user asks what is in stock, what is running low or out, or for the stock of a product (\"what's low?\", \"show me stock levels\"). " +
        "Shows an interactive stock table: SKU, product, on hand, reorder point, supplier and status (ok, low, out), lowest stock first, a page at a time. " +
        "For an overview with totals use show_inventory_dashboard; to order more use open_reorder_form. Read-only.",
      inputSchema: listStockInput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async (input) =>
      forTenant(env, auth, "list_stock", "read", async (query) => {
        const page = await listStock(query, auth.orgId, input);
        const text = page.items.length
          ? `Stock (${page.items.length} products${page.hasMore ? ", more with nextCursor" : ""}):\n` +
            page.items.map((s) => `- ${s.sku} ${s.product}: ${s.on_hand} on hand (reorder at ${s.reorder_point}), ${s.status}, from ${s.supplier}`).join("\n")
          : "No products match.";
        return asTextResult(text, page);
      }),
  );

  server.registerTool(
    "record_stock_movement",
    {
      description:
        "Use this when stock changes outside a purchase order: goods received without an order, items sold or damaged, a returned item, or a shelf count that differs (\"we found 3 broken GAD-A\", \"count says 12 WID-A\"). " +
        "Give the SKU, the change (positive in, negative out) and the reason. Stock can't go below zero. Each call records one more change, so call it once per change.",
      inputSchema: movementInput,
      annotations: WRITE,
    },
    async (input) =>
      (await enforceWriteRateLimit(env, auth, "record_stock_movement")) ??
      forTenant(env, auth, "record_stock_movement", "write", async (query) => {
        const m = await recordMovement(query, auth, input);
        return asTextResult(`Recorded: ${m.change > 0 ? "+" : ""}${m.change} ${m.sku} (${m.reason}). On hand is now ${m.onHand}.`, m);
      }),
  );

  server.registerTool(
    "list_suppliers",
    {
      description:
        "Use this when the user asks about suppliers: who supplies what, lead times, payment or return terms (\"who do we buy tools from?\", \"what are Harbor's terms?\"). " +
        "Returns each supplier's ID, name, email, lead time, terms, how many products it supplies and how many are low. Read-only.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      forTenant(env, auth, "list_suppliers", "read", async (query) => {
        const suppliers = await listSuppliers(query, auth.orgId);
        const text = suppliers.length
          ? suppliers.map((s) => `- ${s.supplier_id}. ${s.name}: lead time ${s.lead_time_days} days, ${s.products} products (${s.low} low)${s.terms ? `. Terms: ${s.terms}` : ""}`).join("\n")
          : "Your company has no suppliers yet.";
        return asTextResult(text, { suppliers });
      }),
  );

  registerAppTool(
    server,
    "open_reorder_form",
    {
      description:
        "Use this when the user wants to reorder or restock (\"what should we reorder?\", \"restock the low items\"). " +
        "Shows an interactive reorder form with every low or out-of-stock product, grouped by supplier, with a suggested quantity and cost; " +
        "the user adjusts it and submits one purchase order per supplier (the form calls create_purchase_order). Creates nothing itself. Read-only.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async () =>
      forTenant(env, auth, "open_reorder_form", "read", async (query) => {
        const groups = await reorderSuggestions(query, auth.orgId);
        const text = groups.length
          ? `Reorder suggestions (nothing ordered yet):\n` +
            groups.map((g) => `- ${g.supplier} (supplier ${g.supplier_id}, ${g.lead_time_days} days): ` + g.lines.map((l) => `${l.quantity} x ${l.sku}`).join(", ")).join("\n")
          : "Nothing is low: no reorder needed.";
        return asTextResult(text, { groups });
      }),
  );

  registerAppTool(
    server,
    "create_purchase_order",
    {
      description:
        "Use this to draft a purchase order to one supplier when the user has said what to order (or submits the reorder form). " +
        "Costs come from the company's stock records. The order starts as a draft; a manager approves it with approve_purchase_order. Each call creates a NEW order.",
      inputSchema: createPoInput,
      annotations: WRITE,
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (input) =>
      (await enforceWriteRateLimit(env, auth, "create_purchase_order")) ??
      forTenant(env, auth, "create_purchase_order", "write", async (query) => {
        const po = await createPurchaseOrder(query, auth, input);
        return asTextResult(poText(po, "Draft purchase order created. A manager must approve it before it is sent."), po);
      }),
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      description: "Use this when the user asks about one purchase order by number (\"show PO-1A2B3C4D5E\"). Shows the purchase-order card: supplier, status, lines and total. Read-only.",
      inputSchema: z.object({ po_number: poNumber }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ po_number }) =>
      forTenant(env, auth, "get_purchase_order", "read", async (query) => {
        const po = await readPurchaseOrder(query, auth.orgId, po_number);
        if (!po) return asErrorResult(`There is no purchase order ${po_number} in your company.`, { error: "not_found", po_number });
        return asTextResult(poText(po, "Purchase order:"), po);
      }),
  );

  server.registerTool(
    "list_purchase_orders",
    {
      description: "Use this when the user asks which purchase orders are open, waiting for approval, received or cancelled. Returns the 25 newest, optionally of one status. Read-only.",
      inputSchema: z.object({ status: z.enum(["draft", "approved", "received", "cancelled"]).optional().describe("Only orders with this status.") }),
      annotations: READ_ONLY,
    },
    async ({ status }) =>
      forTenant(env, auth, "list_purchase_orders", "read", async (query) => {
        const orders = await listPurchaseOrders(query, auth.orgId, status);
        const text = orders.length ? orders.map((o) => `- ${o.po_number} to ${o.supplier}: ${o.status}, ${o.total.toFixed(2)}`).join("\n") : "No purchase orders match.";
        return asTextResult(text, { orders });
      }),
  );

  registerAppTool(
    server,
    "approve_purchase_order",
    {
      description: "Use this only when a manager approves a draft purchase order. Managers (company admins) only. Approving again changes nothing.",
      inputSchema: z.object({ po_number: poNumber }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ po_number }) =>
      managerOnly(auth, "approve_purchase_order") ??
      (await enforceWriteRateLimit(env, auth, "approve_purchase_order")) ??
      forTenant(env, auth, "approve_purchase_order", "write", async (query) => {
        const po = (await approvePo(query, auth, po_number))!;
        return asTextResult(poText(po, "Approved. Send it to the supplier; when the goods arrive, a manager records them with receive_purchase_order."), po);
      }),
  );

  server.registerTool(
    "receive_purchase_order",
    {
      description:
        "Use this when the goods on an approved purchase order have arrived: it adds every line to stock and marks the order received, in one step that can't be undone. " +
        "Managers only. The user confirms first. Receiving the same order again changes nothing.",
      inputSchema: z.object({ po_number: poNumber, confirmation_token: confirmationTokenInput }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const refused = managerOnly(auth, "receive_purchase_order");
      if (refused) return refused;
      const ask = await confirmer.check(ctx, "receive_purchase_order", args, {
        summary: `Receive ${args.po_number}: add every line to stock and mark it received.`,
        word: "RECEIVE",
      });
      if (ask) return ask;
      const limited = await enforceWriteRateLimit(env, auth, "receive_purchase_order");
      if (limited) return limited;
      return forTenant(env, auth, "receive_purchase_order", "write", async (query) => {
        const po = (await receivePo(query, auth, args.po_number))!;
        return asTextResult(poText(po, "Received: stock updated."), po);
      });
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      description: "Use this only when a manager cancels a draft or approved purchase order. It can't be undone; a received order can't be cancelled. Managers only. The user confirms first.",
      inputSchema: z.object({ po_number: poNumber, confirmation_token: confirmationTokenInput }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const refused = managerOnly(auth, "cancel_purchase_order");
      if (refused) return refused;
      const ask = await confirmer.check(ctx, "cancel_purchase_order", args, { summary: `Cancel purchase order ${args.po_number}.`, word: "CANCEL" });
      if (ask) return ask;
      const limited = await enforceWriteRateLimit(env, auth, "cancel_purchase_order");
      if (limited) return limited;
      return forTenant(env, auth, "cancel_purchase_order", "write", async (query) => {
        const po = (await cancelPo(query, auth, args.po_number))!;
        return asTextResult(poText(po, "Cancelled."), po);
      });
    },
  );

  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      description:
        "Use this when the user wants an overview of the stockroom (\"how's our stock?\", \"stock dashboard\", \"what needs attention?\"): " +
        "stock value, units on hand, low items and open orders, then value by supplier, the low-stock list and open purchase orders. " +
        "For the full stock list use list_stock. Read-only.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: DASHBOARD_URI } },
    },
    async () =>
      forTenant(env, auth, "show_inventory_dashboard", "read", async (query) => {
        const d = await inventoryDashboard(query, auth.orgId);
        const text =
          `Stock dashboard: ` +
          d.kpis.map((k) => `${k.label} ${k.format === "money" ? k.value.toFixed(2) : k.value}`).join(", ") +
          `.\nLow: ${d.lowSkus.join(", ") || "none"}. Open orders: ${d.openOrders.join(", ") || "none"}.`;
        return asTextResult(text, d);
      }),
  );
}
