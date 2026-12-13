// The SQL behind the sales tools. Every statement is a fixed string written and
// reviewed here; the model only ever picks a name from an enum. The company
// always comes from the verified sign-in ($1 = orgId), never from tool input,
// and every join matches on org_id as well as the row's own key.
import type { Query } from "./db.js";

// ---------------------------------------------------------------------------
// Result shaping: Postgres returns NUMERIC and COUNT as strings. Money becomes
// a number rounded to cents and counts become integers, so the structured
// result is easy for a model (or a widget later) to use.
// ---------------------------------------------------------------------------
const MONEY_COLUMNS = new Set([
  "revenue",
  "spend",
  "average_order_value",
  "smallest_order",
  "largest_order",
  "catalog_price",
  "lowest_sale_price",
  "highest_sale_price",
  "total",
  "line_total",
]);
const COUNT_COLUMNS = new Set([
  "orders",
  "units",
  "customers",
  "customers_who_ordered",
  "lines_not_at_catalog_price",
  "lines",
  "quantity",
  "customers_by_name",
  "customers_by_name_and_city",
  "customers_by_email",
]);

export type Row = Record<string, unknown>;

export function shapeRow(row: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (value == null) out[key] = null;
    else if (MONEY_COLUMNS.has(key)) out[key] = Math.round(Number(value) * 100) / 100;
    else if (COUNT_COLUMNS.has(key)) out[key] = Number(value);
    else out[key] = value;
  }
  return out;
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function formatCell(column: string, value: unknown): string {
  if (value == null) return "n/a";
  if (MONEY_COLUMNS.has(column)) return usd.format(Number(value));
  if (Array.isArray(value)) return value.join(" / ");
  return String(value);
}

export function formatRows(rows: Row[]): string {
  return rows.map((r) => `- ${Object.entries(r).map(([k, v]) => `${k}: ${formatCell(k, v)}`).join(", ")}`).join("\n");
}

// ---------------------------------------------------------------------------
// answer_business_question: ten named questions over the normalized tables.
// ---------------------------------------------------------------------------
export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "sales_summary",
  "price_changes",
  "unsold_products",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

type QuestionDef = {
  label: string;
  /** Does $2 hold the row limit? Only the "top N" style questions use it. */
  usesLimit: boolean;
  sql: string;
};

// Revenue is always quantity x the price paid on that line (order_items),
// never the catalog price, so a later price change never rewrites history.
const LINE_REVENUE = "oi.quantity * oi.unit_price";

export const QUESTION_DEFS: Record<BusinessQuestion, QuestionDef> = {
  monthly_revenue: {
    label: "Revenue by month",
    usesLimit: false,
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(DISTINCT o.order_number)   AS orders,
             sum(${LINE_REVENUE})             AS revenue
      FROM orders AS o
      JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
      WHERE o.org_id = $1
      GROUP BY 1
      ORDER BY 1`,
  },
  top_products: {
    label: "Top products by revenue",
    usesLimit: true,
    sql: `
      SELECT p.sku, p.name AS product,
             sum(oi.quantity)      AS units,
             sum(${LINE_REVENUE})  AS revenue
      FROM order_items AS oi
      JOIN products AS p ON p.org_id = oi.org_id AND p.sku = oi.sku
      WHERE oi.org_id = $1
      GROUP BY p.sku, p.name
      ORDER BY revenue DESC, p.sku
      LIMIT $2`,
  },
  top_customers: {
    label: "Top customers by spend",
    usesLimit: true,
    sql: `
      SELECT c.name AS customer, c.city,
             count(DISTINCT o.order_number) AS orders,
             sum(${LINE_REVENUE})           AS spend
      FROM customers AS c
      JOIN orders AS o       ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
      WHERE c.org_id = $1
      GROUP BY c.customer_id, c.name, c.city
      ORDER BY spend DESC, c.customer_id
      LIMIT $2`,
  },
  revenue_by_category: {
    label: "Revenue by product category",
    usesLimit: false,
    sql: `
      SELECT cat.name AS category,
             sum(oi.quantity)     AS units,
             sum(${LINE_REVENUE}) AS revenue
      FROM order_items AS oi
      JOIN products AS p     ON p.org_id = oi.org_id AND p.sku = oi.sku
      JOIN categories AS cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE oi.org_id = $1
      GROUP BY cat.category_id, cat.name
      ORDER BY revenue DESC, cat.name`,
  },
  revenue_by_city: {
    label: "Revenue by customer city",
    usesLimit: false,
    sql: `
      SELECT c.city,
             count(DISTINCT c.customer_id)  AS customers,
             count(DISTINCT o.order_number) AS orders,
             sum(${LINE_REVENUE})           AS revenue
      FROM customers AS c
      JOIN orders AS o       ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
      WHERE c.org_id = $1
      GROUP BY c.city
      ORDER BY revenue DESC, c.city`,
  },
  average_order_value: {
    label: "Average order value",
    usesLimit: false,
    // HAVING keeps a company with no orders from getting a row of nulls.
    sql: `
      SELECT count(*)         AS orders,
             avg(order_total) AS average_order_value,
             min(order_total) AS smallest_order,
             max(order_total) AS largest_order
      FROM (
        SELECT o.order_number, sum(${LINE_REVENUE}) AS order_total
        FROM orders AS o
        JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
        WHERE o.org_id = $1
        GROUP BY o.order_number
      ) AS per_order
      HAVING count(*) > 0`,
  },
  repeat_customers: {
    label: "Customers with more than one order",
    usesLimit: true,
    sql: `
      SELECT c.name AS customer,
             count(*) AS orders,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
      FROM customers AS c
      JOIN orders AS o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      WHERE c.org_id = $1
      GROUP BY c.customer_id, c.name
      HAVING count(*) > 1
      ORDER BY orders DESC, c.customer_id
      LIMIT $2`,
  },
  sales_summary: {
    label: "Sales summary",
    usesLimit: false,
    sql: `
      SELECT count(DISTINCT o.order_number) AS orders,
             count(DISTINCT o.customer_id)  AS customers_who_ordered,
             sum(oi.quantity)               AS units,
             sum(${LINE_REVENUE})           AS revenue,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_order,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_order
      FROM orders AS o
      JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
      WHERE o.org_id = $1
      HAVING count(*) > 0`,
  },
  price_changes: {
    label: "Products sold at a price other than today's catalog price",
    usesLimit: false,
    sql: `
      SELECT p.sku, p.name AS product, p.catalog_price,
             min(oi.unit_price) AS lowest_sale_price,
             max(oi.unit_price) AS highest_sale_price,
             count(*) FILTER (WHERE oi.unit_price <> p.catalog_price) AS lines_not_at_catalog_price
      FROM products AS p
      JOIN order_items AS oi ON oi.org_id = p.org_id AND oi.sku = p.sku
      WHERE p.org_id = $1
      GROUP BY p.sku, p.name, p.catalog_price
      HAVING count(*) FILTER (WHERE oi.unit_price <> p.catalog_price) > 0
      ORDER BY p.sku`,
  },
  unsold_products: {
    label: "Products that have never sold",
    usesLimit: false,
    sql: `
      SELECT p.sku, p.name AS product, cat.name AS category, p.catalog_price
      FROM products AS p
      JOIN categories AS cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE p.org_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM order_items AS oi WHERE oi.org_id = p.org_id AND oi.sku = p.sku
        )
      ORDER BY p.sku`,
  },
};

/** Does this company have any sales data at all? (to tell "none" from "not loaded yet") */
export async function companyHasSalesData(query: Query, orgId: string): Promise<boolean> {
  const rows = await query<{ has_data: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM products WHERE org_id = $1)
         OR EXISTS (SELECT 1 FROM orders WHERE org_id = $1) AS has_data`,
    [orgId],
  );
  return rows[0]?.has_data === true;
}

export async function runBusinessQuestion(query: Query, orgId: string, question: BusinessQuestion, limit: number) {
  const def = QUESTION_DEFS[question];
  const params = def.usesLimit ? [orgId, limit] : [orgId];
  const rows = (await query(def.sql, params)).map(shapeRow);
  return { label: def.label, rows, limitApplied: def.usesLimit ? limit : null };
}

// ---------------------------------------------------------------------------
// compare_designs: the same question against the flat spreadsheet and the
// normalized tables, plus the anomalies the flat design contains.
// ---------------------------------------------------------------------------
export const COMPARE_QUESTIONS = ["monthly_revenue", "top_customers", "customer_count", "units_by_product"] as const;
export type CompareQuestion = (typeof COMPARE_QUESTIONS)[number];

type CompareDef = { flatSql: string; normalizedSql: string; lesson: string };

export const COMPARE_DEFS: Record<CompareQuestion, CompareDef> = {
  monthly_revenue: {
    flatSql: `
      SELECT to_char(order_date, 'YYYY-MM') AS month, sum(line_total) AS revenue
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY 1 ORDER BY 1`,
    normalizedSql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month, sum(${LINE_REVENUE}) AS revenue
      FROM orders AS o
      JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
      WHERE o.org_id = $1
      GROUP BY 1 ORDER BY 1`,
    lesson:
      "Totals agree because the spreadsheet stored a line total on every row and normalizing moved every line. Revenue is a fact about order lines, so both designs can add it up; the flat design fails on facts about customers and products (see the other questions).",
  },
  top_customers: {
    // Grouping by the name column is what a spreadsheet pivot table does.
    flatSql: `
      SELECT customer_name AS customer, sum(line_total) AS spend
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY customer_name
      ORDER BY spend DESC, customer_name
      LIMIT 10`,
    normalizedSql: `
      SELECT c.name AS customer, sum(${LINE_REVENUE}) AS spend
      FROM customers AS c
      JOIN orders AS o       ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
      WHERE c.org_id = $1
      GROUP BY c.customer_id, c.name
      ORDER BY spend DESC, c.customer_id
      LIMIT 10`,
    lesson:
      "In the flat sheet a customer whose name was typed two ways is split into two 'customers', each with part of the spend. In the normalized design the customer is one row, identified by key, so their spend is added up once.",
  },
  customer_count: {
    flatSql: `
      SELECT count(DISTINCT customer_name)                   AS customers_by_name,
             count(DISTINCT (customer_name, customer_city))  AS customers_by_name_and_city,
             count(DISTINCT lower(customer_email))           AS customers_by_email
      FROM staging.flat_sales
      WHERE org_id = $1`,
    normalizedSql: `SELECT count(*) AS customers FROM customers WHERE org_id = $1`,
    lesson:
      "The flat sheet gives a different customer count depending on which repeated column you trust, because the same person's details differ between rows. The normalized design has exactly one row per customer.",
  },
  units_by_product: {
    // The obvious flat query: it can only read quantity cells that hold one
    // number, so packed rows ('1, 3') land under a combined 'product' name.
    flatSql: `
      SELECT product_name AS product,
             sum(CASE WHEN quantity ~ '^\\s*[0-9]+\\s*$' THEN quantity::INTEGER END) AS units
      FROM staging.flat_sales
      WHERE org_id = $1
      GROUP BY product_name
      ORDER BY product_name`,
    normalizedSql: `
      SELECT p.name AS product, sum(oi.quantity) AS units
      FROM order_items AS oi
      JOIN products AS p ON p.org_id = oi.org_id AND p.sku = oi.sku
      WHERE oi.org_id = $1
      GROUP BY p.sku, p.name
      ORDER BY p.name`,
    lesson:
      "Rows that pack several products into one cell break 1NF: a simple query cannot count their units, so they show up as made-up 'products' with no units, and the real products are under-counted. One row per product per order fixes it.",
  },
};

/** The anomalies in this company's flat spreadsheet rows. Small, capped lists. */
export async function findFlatAnomalies(query: Query, orgId: string) {
  const severalCities = await query(
    `SELECT lower(customer_email) AS email,
            array_agg(DISTINCT customer_city ORDER BY customer_city) AS cities
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY lower(customer_email)
     HAVING count(DISTINCT customer_city) > 1
     ORDER BY 1 LIMIT 10`,
    [orgId],
  );
  const severalNames = await query(
    `SELECT lower(customer_email) AS email,
            array_agg(DISTINCT customer_name ORDER BY customer_name) AS names
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY lower(customer_email)
     HAVING count(DISTINCT customer_name) > 1
     ORDER BY 1 LIMIT 10`,
    [orgId],
  );
  // Only single-product rows: a packed price cell can't be compared directly.
  const severalPrices = await query(
    `SELECT sku, array_agg(DISTINCT unit_price ORDER BY unit_price) AS prices
     FROM staging.flat_sales
     WHERE org_id = $1 AND sku NOT LIKE '%,%'
     GROUP BY sku
     HAVING count(DISTINCT unit_price) > 1
     ORDER BY sku LIMIT 10`,
    [orgId],
  );
  const packed = await query<{ rows: string | number; examples: string[] | null }>(
    `SELECT count(*) AS rows,
            (array_agg(order_number || ': ' || sku ORDER BY row_id))[1:3] AS examples
     FROM staging.flat_sales
     WHERE org_id = $1 AND sku LIKE '%,%'`,
    [orgId],
  );
  return {
    customersInSeveralCities: severalCities,
    customersWithSeveralNames: severalNames,
    productsWithSeveralPrices: severalPrices,
    rowsWithSeveralProductsInOneCell: {
      count: Number(packed[0]?.rows ?? 0),
      examples: packed[0]?.examples ?? [],
    },
  };
}

export async function flatRowCount(query: Query, orgId: string): Promise<number> {
  const rows = await query<{ n: string | number }>("SELECT count(*) AS n FROM staging.flat_sales WHERE org_id = $1", [orgId]);
  return Number(rows[0]?.n ?? 0);
}

// ---------------------------------------------------------------------------
// describe_schema: columns, keys and links of the sales tables. No sample
// rows, so the result stays small as the schema grows.
// ---------------------------------------------------------------------------
export const SCHEMA_TABLES: { name: string; purpose: string }[] = [
  { name: "public.customers", purpose: "One row per customer. Orders point here by key, so a customer's name and city are stored once." },
  { name: "public.categories", purpose: "One row per product category." },
  {
    name: "public.products",
    purpose: "One row per product (keyed by SKU), with today's catalog price, a plain-language description and its embedding (1,024 numbers) for find_products.",
  },
  { name: "public.orders", purpose: "One row per order: who bought and when. Points to customers." },
  {
    name: "public.order_items",
    purpose:
      "One row per product per order. unit_price is the price paid at the time of sale, a copy of the catalog price kept on purpose so history does not change when prices do.",
  },
  {
    name: "staging.flat_sales",
    purpose: "The original flat spreadsheet, kept unnormalized so compare_designs can show its anomalies. Not used for answers.",
  },
  {
    name: "public.policy_documents",
    purpose: "One row per version of each sales policy document (discounts, returns, credit terms). A new version never overwrites an old one; search reads only the latest.",
  },
  {
    name: "public.policy_passages",
    purpose: "One row per numbered rule (line) of a policy document version, with its embedding, so search_sales_policy can find it by meaning and cite document and line.",
  },
  {
    name: "public.company_playbooks",
    purpose:
      "One row per version of the company's playbook (sales targets, product terms, sign-off steps), saved by update_company_playbook. A new version never overwrites an old one; the company-playbook skill and get_company_playbook read only the latest.",
  },
];

// Fixed per-table row counts for the caller's company. Table names are part
// of the SQL text, never taken from input.
const ROW_COUNTS_SQL = `
  SELECT 'public.customers' AS table_name, count(*) AS n FROM customers WHERE org_id = $1
  UNION ALL SELECT 'public.categories', count(*) FROM categories WHERE org_id = $1
  UNION ALL SELECT 'public.products', count(*) FROM products WHERE org_id = $1
  UNION ALL SELECT 'public.orders', count(*) FROM orders WHERE org_id = $1
  UNION ALL SELECT 'public.order_items', count(*) FROM order_items WHERE org_id = $1
  UNION ALL SELECT 'staging.flat_sales', count(*) FROM staging.flat_sales WHERE org_id = $1
  UNION ALL SELECT 'public.policy_documents', count(*) FROM policy_documents WHERE org_id = $1
  UNION ALL SELECT 'public.policy_passages', count(*) FROM policy_passages WHERE org_id = $1
  UNION ALL SELECT 'public.company_playbooks', count(*) FROM company_playbooks WHERE org_id = $1`;

const CONSTRAINT_KINDS: Record<string, "primaryKey" | "foreignKeys" | "unique" | "checks"> = {
  p: "primaryKey",
  f: "foreignKeys",
  u: "unique",
  c: "checks",
};

export type TableDescription = {
  name: string;
  purpose: string;
  columns: { name: string; type: string; nullable: boolean }[];
  primaryKey: string | null;
  foreignKeys: string[];
  unique: string[];
  checks: string[];
  rowsInYourCompany: number;
};

export async function describeSchema(query: Query, orgId: string) {
  const names = SCHEMA_TABLES.map((t) => t.name);
  const columns = await query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_schema || '.' || table_name AS table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema || '.' || table_name = ANY($1::text[])
     ORDER BY table_schema, table_name, ordinal_position`,
    [names],
  );
  const present = new Set(columns.map((c) => c.table_name));
  const missing = names.filter((n) => !present.has(n));
  if (missing.length > 0) return { missing, tables: [] as TableDescription[] };

  const constraints = await query<{ table_name: string; kind: string; definition: string }>(
    `SELECT n.nspname || '.' || c.relname AS table_name, con.contype::text AS kind, pg_get_constraintdef(con.oid) AS definition
     FROM pg_constraint AS con
     JOIN pg_class AS c     ON c.oid = con.conrelid
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname || '.' || c.relname = ANY($1::text[])
     ORDER BY 1, con.contype, con.conname`,
    [names],
  );
  // CHECK constraints Postgres makes for NOT NULL are shown as nullable: false
  // on the column instead.
  const counts = await query<{ table_name: string; n: string | number }>(ROW_COUNTS_SQL, [orgId]);

  const tables: TableDescription[] = SCHEMA_TABLES.map(({ name, purpose }) => {
    const t: TableDescription = {
      name,
      purpose,
      columns: columns
        .filter((c) => c.table_name === name)
        .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
      primaryKey: null,
      foreignKeys: [],
      unique: [],
      checks: [],
      rowsInYourCompany: Number(counts.find((c) => c.table_name === name)?.n ?? 0),
    };
    for (const con of constraints.filter((c) => c.table_name === name)) {
      const kind = CONSTRAINT_KINDS[con.kind];
      if (kind === "primaryKey") t.primaryKey = con.definition;
      else if (kind) t[kind].push(con.definition);
    }
    return t;
  });
  return { missing, tables };
}
