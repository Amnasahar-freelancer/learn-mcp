// SQL behind list_orders, get_sales_summary and create_order. Like sales.ts,
// every statement is fixed text; tool input only ever arrives as parameters.
// Every query filters on org_id = $1 (the company from the verified token) as
// well as running under row-level security: two guards, checked by two
// different tests (see NOTES.md, "Which check catches which bug").
import { z } from "zod";
import { ToolError, type Query } from "./db.js";
import { shapeRow, type Row } from "./sales.js";

// ---------------------------------------------------------------------------
// Shared input schemas
// ---------------------------------------------------------------------------
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export const dateSchema = z
  .string()
  .regex(ISO_DATE, "Use the format YYYY-MM-DD.")
  .refine(isRealDate, "Not a real calendar date.");

export const skuSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9-]{1,32}$/, "A SKU is 1 to 32 letters, digits or dashes, e.g. WID-A.");

// ---------------------------------------------------------------------------
// list_orders: filters + keyset (cursor) pagination
// ---------------------------------------------------------------------------
export const listOrdersInput = z
  .object({
    from: dateSchema.optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
    to: dateSchema.optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
    customer: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe("Only this customer's orders: part of their name (case-insensitive) or their exact email."),
    sku: skuSchema.optional().describe("Only orders that include this product SKU, e.g. WID-A."),
    page_size: z.number().int().min(1).max(50).optional().describe("Orders per page, 1 to 50. Defaults to 10."),
    cursor: z
      .string()
      .max(200)
      .optional()
      .describe("The nextCursor from the previous page, to get the next page. Leave out for the first page."),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "from must be on or before to.", path: ["from"] });

export type ListOrdersInput = z.infer<typeof listOrdersInput>;

type Cursor = { d: string; n: string };

/** The cursor is opaque to the model: the last row's (date, order number). */
export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeCursor(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<Cursor>;
    if (typeof c.d === "string" && ISO_DATE.test(c.d) && isRealDate(c.d) && typeof c.n === "string" && c.n.length > 0 && c.n.length <= 64) {
      return { d: c.d, n: c.n };
    }
  } catch {
    /* fall through */
  }
  throw new ToolError("That cursor is not valid. Use the nextCursor from the previous page, or leave it out to start again.", {
    error: "invalid_cursor",
  });
}

const LIST_ORDERS_SQL = `
  SELECT o.order_number,
         to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
         c.name  AS customer,
         c.email AS customer_email,
         count(*)                         AS lines,
         sum(oi.quantity)                 AS units,
         sum(oi.quantity * oi.unit_price) AS total
  FROM orders AS o
  JOIN customers AS c    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR strpos(lower(c.name), lower($4::text)) > 0 OR c.email = lower($4::text))
    AND ($5::text IS NULL OR EXISTS (
          SELECT 1 FROM order_items AS f
          WHERE f.org_id = o.org_id AND f.order_number = o.order_number AND f.sku = $5::text))
    -- Keyset pagination: everything strictly after the previous page's last row.
    AND ($6::date IS NULL OR (o.order_date, o.order_number) < ($6::date, $7::text))
  GROUP BY o.org_id, o.order_number, o.order_date, c.name, c.email
  ORDER BY o.order_date DESC, o.order_number DESC
  LIMIT $8`;

export async function listOrders(query: Query, orgId: string, input: ListOrdersInput) {
  const pageSize = input.page_size ?? 10;
  const cursor = input.cursor ? decodeCursor(input.cursor) : null;
  // Ask for one extra row: if it comes back, there is another page.
  const rows = (
    await query(LIST_ORDERS_SQL, [
      orgId,
      input.from ?? null,
      input.to ?? null,
      input.customer ?? null,
      input.sku ?? null,
      cursor?.d ?? null,
      cursor?.n ?? null,
      pageSize + 1,
    ])
  ).map(shapeRow);
  const hasMore = rows.length > pageSize;
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  return {
    orders: page,
    count: page.length,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor({ d: String(last.order_date), n: String(last.order_number) }) : null,
  };
}

// ---------------------------------------------------------------------------
// get_sales_summary: totals grouped by month, product or customer
// ---------------------------------------------------------------------------
export const salesSummaryInput = z
  .object({
    group_by: z.enum(["month", "product", "customer"]).describe("How to group the totals."),
    from: dateSchema.optional().describe("Only sales on or after this date (YYYY-MM-DD)."),
    to: dateSchema.optional().describe("Only sales on or before this date (YYYY-MM-DD)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Most groups to return: the latest months, or the top products or customers by revenue. Defaults to 12."),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "from must be on or before to.", path: ["from"] });

export type SalesSummaryInput = z.infer<typeof salesSummaryInput>;

const SUMMARY_FROM = `
  FROM orders AS o
  JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)`;

const SUMMARY_SQL: Record<SalesSummaryInput["group_by"], string> = {
  // The latest N months, returned oldest first so they read as a timeline.
  month: `
    SELECT * FROM (
      SELECT to_char(o.order_date, 'YYYY-MM')  AS month,
             count(DISTINCT o.order_number)    AS orders,
             sum(oi.quantity)                  AS units,
             sum(oi.quantity * oi.unit_price)  AS revenue
      ${SUMMARY_FROM}
      GROUP BY 1
      ORDER BY 1 DESC
      LIMIT $4
    ) AS latest ORDER BY month`,
  product: `
    SELECT p.sku, p.name AS product,
           count(DISTINCT o.order_number)   AS orders,
           sum(oi.quantity)                 AS units,
           sum(oi.quantity * oi.unit_price) AS revenue
    ${SUMMARY_FROM.replace(
      "WHERE o.org_id = $1",
      "JOIN products AS p ON p.org_id = oi.org_id AND p.sku = oi.sku\n  WHERE o.org_id = $1",
    )}
    GROUP BY p.sku, p.name
    ORDER BY revenue DESC, p.sku
    LIMIT $4`,
  customer: `
    SELECT c.name AS customer, c.email AS customer_email,
           count(DISTINCT o.order_number)   AS orders,
           sum(oi.quantity)                 AS units,
           sum(oi.quantity * oi.unit_price) AS revenue
    ${SUMMARY_FROM.replace(
      "WHERE o.org_id = $1",
      "JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id\n  WHERE o.org_id = $1",
    )}
    GROUP BY c.customer_id, c.name, c.email
    ORDER BY revenue DESC, c.customer_id
    LIMIT $4`,
};

const SUMMARY_TOTALS_SQL = `
  SELECT count(DISTINCT o.order_number)   AS orders,
         coalesce(sum(oi.quantity), 0)    AS units,
         coalesce(sum(oi.quantity * oi.unit_price), 0) AS revenue
  ${SUMMARY_FROM}`;

export async function salesSummary(query: Query, orgId: string, input: SalesSummaryInput) {
  const limit = input.limit ?? 12;
  const params = [orgId, input.from ?? null, input.to ?? null];
  const groups = (await query(SUMMARY_SQL[input.group_by], [...params, limit])).map(shapeRow);
  const totals = shapeRow((await query(SUMMARY_TOTALS_SQL, params))[0] ?? {});
  return { groupBy: input.group_by, from: input.from ?? null, to: input.to ?? null, totals, groups, limit };
}

// ---------------------------------------------------------------------------
// create_order: validated, one transaction, price copied from the catalog
// ---------------------------------------------------------------------------
export const createOrderInput = z.object({
  customer_email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email("customer_email must be an email address."))
    .describe("The email of an existing customer of your company (see list_orders or get_sales_summary by customer)."),
  items: z
    .array(
      z.object({
        sku: skuSchema.describe("Product SKU from your catalog, e.g. WID-A."),
        quantity: z.number().int().min(1).max(1000).describe("How many, 1 to 1000."),
      }),
    )
    .min(1, "An order needs at least one item.")
    .max(20, "An order can have at most 20 different products.")
    .refine((items) => new Set(items.map((i) => i.sku)).size === items.length, "Each SKU may appear only once; combine the quantities.")
    .describe("The products and quantities. Prices come from the catalog; they cannot be set here."),
  order_date: dateSchema
    .optional()
    .describe("The order date (YYYY-MM-DD). Defaults to today. Cannot be in the future."),
});

export type CreateOrderInput = z.infer<typeof createOrderInput>;

/** A readable, unique-enough order number: SO-20261211-4F9A2C. */
function newOrderNumber(): string {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = crypto.getRandomValues(new Uint8Array(3)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "");
  return `SO-${day}-${suffix.toUpperCase()}`;
}

/**
 * Runs inside forTenant's "write" transaction, so the order and all its lines
 * are saved together or not at all. Missing customers and products give the
 * same "not found" whether the row doesn't exist or belongs to another
 * company: row-level security hides the other company's rows, and the
 * message never says which.
 */
export async function createOrder(query: Query, orgId: string, input: CreateOrderInput, options: { sourceDraftId?: string } = {}) {
  const sourceDraftId = options.sourceDraftId ?? null;
  // Step 11: a draft becomes at most one order. If this draft was already
  // placed (a retried submit_draft, or one whose draft clear failed), return
  // that order instead of creating a second one.
  if (sourceDraftId) {
    const placed = await orderForDraft(query, orgId, sourceDraftId);
    if (placed) return placed;
  }

  const today = new Date().toISOString().slice(0, 10);
  const orderDate = input.order_date ?? today;
  if (orderDate > today) {
    throw new ToolError("order_date cannot be in the future.", { error: "invalid_input", field: "order_date" });
  }

  const customers = await query<{ customer_id: string; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND email = $2",
    [orgId, input.customer_email],
  );
  if (customers.length === 0) {
    throw new ToolError(`No customer with the email ${input.customer_email} in your company. Check the email, or pick an existing customer.`, {
      error: "customer_not_found",
      nextAction: "Call get_sales_summary with group_by customer to see your customers' emails.",
    });
  }
  const customer = customers[0];

  const skus = input.items.map((i) => i.sku);
  const found = await query<{ sku: string }>("SELECT sku FROM products WHERE org_id = $1 AND sku = ANY($2::text[])", [orgId, skus]);
  const missing = skus.filter((s) => !found.some((f) => f.sku === s));
  if (missing.length > 0) {
    throw new ToolError(`These SKUs are not in your catalog: ${missing.join(", ")}. No order was created.`, {
      error: "product_not_found",
      missing,
      nextAction: "Call get_sales_summary with group_by product to see your products' SKUs.",
    });
  }

  const orderNumber = newOrderNumber();
  if (sourceDraftId) {
    // The unique index on (org_id, source_draft_id) makes a racing second
    // submit of the same draft wait for the first, then insert nothing.
    const inserted = await query(
      `INSERT INTO orders (org_id, order_number, customer_id, order_date, source_draft_id) VALUES ($1, $2, $3, $4::date, $5)
       ON CONFLICT (org_id, source_draft_id) WHERE source_draft_id IS NOT NULL DO NOTHING
       RETURNING order_number`,
      [orgId, orderNumber, customer.customer_id, orderDate, sourceDraftId],
    );
    if (inserted.length === 0) {
      const placed = await orderForDraft(query, orgId, sourceDraftId);
      if (placed) return placed;
      throw new ToolError("This draft is being placed by another request. Call view_draft in a moment to check.", {
        error: "submit_in_progress",
      });
    }
  } else {
    await query("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, $2, $3, $4::date)", [
      orgId,
      orderNumber,
      customer.customer_id,
      orderDate,
    ]);
  }
  // The price is copied from the catalog inside the database, at the moment
  // of sale: the "copy on purpose" from step 5. The model cannot set it.
  const lines = (
    await query(
      `INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price)
       SELECT $1, $2, p.sku, item.quantity, p.catalog_price
       FROM unnest($3::text[], $4::int[]) AS item(sku, quantity)
       JOIN products AS p ON p.org_id = $1 AND p.sku = item.sku
       RETURNING sku, quantity, unit_price, quantity * unit_price AS line_total`,
      [orgId, orderNumber, skus, input.items.map((i) => i.quantity)],
    )
  ).map((r) => {
    const row = shapeRow(r);
    return { ...row, unit_price: Number(r.unit_price), line_total: Math.round(Number(r.line_total) * 100) / 100 } as Row;
  });

  const total = Math.round(lines.reduce((s, l) => s + Number(l.line_total), 0) * 100) / 100;
  return { orderNumber, orderDate, customer: customer.name, customerEmail: input.customer_email, lines, total, alreadyPlaced: false };
}

/** The order a draft already became (step 11), with its lines, or null. */
async function orderForDraft(query: Query, orgId: string, sourceDraftId: string) {
  const orders = await query<{ order_number: string; order_date: unknown; customer: string; email: string }>(
    `SELECT o.order_number, o.order_date::text AS order_date, c.name AS customer, c.email
     FROM orders AS o JOIN customers AS c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.source_draft_id = $2`,
    [orgId, sourceDraftId],
  );
  if (orders.length === 0) return null;
  const o = orders[0];
  const lines = (
    await query(
      `SELECT sku, quantity, unit_price, quantity * unit_price AS line_total
       FROM order_items WHERE org_id = $1 AND order_number = $2 ORDER BY sku`,
      [orgId, o.order_number],
    )
  ).map((r) => {
    const row = shapeRow(r);
    return { ...row, unit_price: Number(r.unit_price), line_total: Math.round(Number(r.line_total) * 100) / 100 } as Row;
  });
  const total = Math.round(lines.reduce((s, l) => s + Number(l.line_total), 0) * 100) / 100;
  return {
    orderNumber: o.order_number,
    orderDate: String(o.order_date),
    customer: o.customer,
    customerEmail: o.email,
    lines,
    total,
    alreadyPlaced: true,
  };
}

// ---------------------------------------------------------------------------
// open_order_form (step 09): the choices the order form offers
// ---------------------------------------------------------------------------
/** The form lists at most this many customers and products, to keep the result small. */
export const FORM_OPTION_LIMIT = 50;

/**
 * The company's own customers and catalog, for the order form's pickers.
 * Read-only; the form sends the user's choice to create_order, which checks
 * every customer and SKU again.
 */
export async function orderFormOptions(query: Query, orgId: string) {
  const customers = await query<{ name: string; email: string }>(
    "SELECT name, email FROM customers WHERE org_id = $1 ORDER BY name, email LIMIT $2",
    [orgId, FORM_OPTION_LIMIT + 1],
  );
  const products = (
    await query("SELECT sku, name, catalog_price FROM products WHERE org_id = $1 ORDER BY name, sku LIMIT $2", [orgId, FORM_OPTION_LIMIT + 1])
  ).map(shapeRow);
  return {
    customers: customers.slice(0, FORM_OPTION_LIMIT),
    products: products.slice(0, FORM_OPTION_LIMIT),
    moreCustomers: customers.length > FORM_OPTION_LIMIT,
    moreProducts: products.length > FORM_OPTION_LIMIT,
  };
}
