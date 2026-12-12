// End-to-end check of a SEEDED company, on an isolated database.
//
// Nothing here touches Neon: the database is PGlite (Postgres in memory),
// built from this step's own migrations, and thrown away after the run.
//
//   1. The real seed function (copyDemoSales) copies the demo sales into a
//      test company, "test-co-a", and changes no other company's rows.
//   2. A second test company, "test-co-b", gets small hand-made data that is
//      clearly different (its own customers, products and anomalies).
//   3. Every business question and every compare_designs option is called
//      through the real MCP handler for both companies, and each answer is
//      checked against an independent oracle: the company's raw rows read
//      back and added up in JavaScript, not with the tools' SQL.
//   4. Neither company ever sees a row of the other's.
//
// Set STEP05_REPORT=1 to print the actual answers.
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import type { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type AuthContext } from "../src/index.js";
import { BUSINESS_QUESTIONS, COMPARE_QUESTIONS } from "../src/sales.js";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { migratedDatabase, pgClientFor, pgState } from "./helpers/database.js";

const A: AuthContext = { userId: "test-user-a", orgId: "test-co-a", role: "member" };
const B: AuthContext = { userId: "test-user-b", orgId: "test-co-b", role: "member" };
const env = { DB: {}, DATABASE_URL: "postgresql://isolated:test@pglite.invalid/test" } as any;
const report = (...args: unknown[]) => process.env.STEP05_REPORT && console.log(...args);

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function callTool(auth: AuthContext, name: string, args: Record<string, unknown> = {}) {
  const handler = createMcpHandler(() => createServer(env, auth), { route: "/mcp" });
  const res = await handler(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: META } }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { content: { text: string }[]; structuredContent: any; isError?: boolean } };
  return body.result;
}

// ---------------------------------------------------------------------------
// Test company B: small, distinct, with its own planted anomalies
// ---------------------------------------------------------------------------
const B_SQL = `
  INSERT INTO categories (org_id, category_id, name) VALUES ('test-co-b', 1, 'Garden'), ('test-co-b', 2, 'Kitchen');
  INSERT INTO products (org_id, sku, name, category_id, catalog_price) VALUES
    ('test-co-b', 'HOSE-1', 'Garden Hose', 1, 30.00),
    ('test-co-b', 'POT-9',  'Copper Pot',  2, 80.00),
    ('test-co-b', 'RAKE-2', 'Leaf Rake',   1, 22.00);
  INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
    ('test-co-b', 1, 'Yara Quill',  'yara@b-test.example',  'Riverton'),
    ('test-co-b', 2, 'Omar Vance',  'omar@b-test.example',  'Lakeside');
  INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES
    ('test-co-b', 'B-001', 1, '2025-02-10'),
    ('test-co-b', 'B-002', 1, '2025-08-15'),
    ('test-co-b', 'B-003', 2, '2025-08-20');
  INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price) VALUES
    ('test-co-b', 'B-001', 'HOSE-1', 2, 25.00),
    ('test-co-b', 'B-002', 'HOSE-1', 1, 30.00),
    ('test-co-b', 'B-002', 'POT-9',  1, 80.00),
    ('test-co-b', 'B-003', 'POT-9',  3, 80.00);
  INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city,
                                  sku, product_name, category, unit_price, quantity, line_total) VALUES
    ('test-co-b', 'B-001', '2025-02-10', 'Yara Quil',  'yara@b-test.example', 'Riverton', 'HOSE-1', 'Garden Hose', 'Garden', '25.00', '2', 50.00),
    ('test-co-b', 'B-002', '2025-08-15', 'Yara Quill', 'yara@b-test.example', 'Riverton', 'HOSE-1, POT-9', 'Garden Hose, Copper Pot', 'Garden, Kitchen', '30.00, 80.00', '1, 1', 110.00),
    ('test-co-b', 'B-003', '2025-08-20', 'Omar Vance', 'omar@b-test.example', 'Lakeside', 'POT-9', 'Copper Pot', 'Kitchen', '80.00', '3', 240.00);
`;
const A_MARKERS = /Alice|Bob Diaz|Carol|Widget|Gadget|Springfield|Ogdenville|SO-1\d{3}|Phone Stand/;
const B_MARKERS = /Yara|Omar|Garden Hose|Copper Pot|Leaf Rake|Riverton|Lakeside|B-00\d|HOSE-1|POT-9|RAKE-2/;

// ---------------------------------------------------------------------------
// The oracle: raw rows, added up in JavaScript (integer cents)
// ---------------------------------------------------------------------------
type Raw = Awaited<ReturnType<typeof readRaw>>;
const cents = (v: unknown) => Math.round(Number(v) * 100);
const money = (c: number) => c / 100;

async function readRaw(db: PGlite, orgId: string) {
  const q = async (sql: string) => (await db.query<any>(sql, [orgId])).rows;
  return {
    categories: await q("SELECT category_id, name FROM categories WHERE org_id = $1"),
    products: await q("SELECT sku, name, category_id, catalog_price FROM products WHERE org_id = $1"),
    customers: await q("SELECT customer_id, name, email, city FROM customers WHERE org_id = $1"),
    orders: await q("SELECT order_number, customer_id, to_char(order_date, 'YYYY-MM-DD') AS d FROM orders WHERE org_id = $1"),
    items: await q("SELECT order_number, sku, quantity, unit_price FROM order_items WHERE org_id = $1"),
    flat: await q(
      "SELECT order_number, to_char(order_date, 'YYYY-MM-DD') AS d, customer_name, customer_email, customer_city, sku, product_name, unit_price, quantity, line_total FROM staging.flat_sales WHERE org_id = $1",
    ),
  };
}

function oracle(r: Raw, limit = 25) {
  const order = new Map(r.orders.map((o) => [o.order_number, o]));
  const product = new Map(r.products.map((p) => [p.sku, p]));
  const customer = new Map(r.customers.map((c) => [String(c.customer_id), c]));
  const category = new Map(r.categories.map((c) => [String(c.category_id), c]));
  const lineCents = (i: any) => i.quantity * cents(i.unit_price);
  const group = <T>(rows: any[], key: (x: any) => string, init: () => T, add: (acc: T, x: any) => void) => {
    const m = new Map<string, T>();
    for (const x of rows) {
      const k = key(x);
      if (!m.has(k)) m.set(k, init());
      add(m.get(k)!, x);
    }
    return m;
  };
  const byCustomer = group(r.items, (i) => String(order.get(i.order_number).customer_id), () => ({ orders: new Set<string>(), c: 0 }), (a, i) => {
    a.orders.add(i.order_number);
    a.c += lineCents(i);
  });
  const orderTotals = [...group(r.items, (i) => i.order_number, () => ({ c: 0 }), (a, i) => (a.c += lineCents(i))).values()].map((a) => a.c);
  const ordersPerCustomer = group(r.orders, (o) => String(o.customer_id), () => ({ n: 0, first: "9999", last: "0000" }), (a, o) => {
    a.n++;
    if (o.d < a.first) a.first = o.d;
    if (o.d > a.last) a.last = o.d;
  });
  const dates = r.orders.map((o) => o.d).sort();
  const totalCents = r.items.reduce((s, i) => s + lineCents(i), 0);

  return {
    monthly_revenue: [...group(r.items, (i) => order.get(i.order_number).d.slice(0, 7), () => ({ o: new Set<string>(), c: 0 }), (a, i) => {
      a.o.add(i.order_number);
      a.c += lineCents(i);
    })]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([month, a]) => ({ month, orders: a.o.size, revenue: money(a.c) })),
    top_products: [...group(r.items, (i) => i.sku, () => ({ u: 0, c: 0 }), (a, i) => {
      a.u += i.quantity;
      a.c += lineCents(i);
    })]
      .sort(([sa, a], [sb, b]) => b.c - a.c || (sa < sb ? -1 : 1))
      .slice(0, limit)
      .map(([sku, a]) => ({ sku, product: product.get(sku).name, units: a.u, revenue: money(a.c) })),
    top_customers: [...byCustomer]
      .sort(([ia, a], [ib, b]) => b.c - a.c || Number(ia) - Number(ib))
      .slice(0, limit)
      .map(([id, a]) => ({ customer: customer.get(id).name, city: customer.get(id).city, orders: a.orders.size, spend: money(a.c) })),
    revenue_by_category: [...group(r.items, (i) => String(product.get(i.sku).category_id), () => ({ u: 0, c: 0 }), (a, i) => {
      a.u += i.quantity;
      a.c += lineCents(i);
    })]
      .map(([id, a]) => ({ category: category.get(id).name, units: a.u, revenue: money(a.c) }))
      .sort((x, y) => y.revenue - x.revenue || (x.category < y.category ? -1 : 1)),
    revenue_by_city: [...group(r.items, (i) => customer.get(String(order.get(i.order_number).customer_id)).city, () => ({ cu: new Set<string>(), o: new Set<string>(), c: 0 }), (a, i) => {
      a.cu.add(String(order.get(i.order_number).customer_id));
      a.o.add(i.order_number);
      a.c += lineCents(i);
    })]
      .map(([city, a]) => ({ city, customers: a.cu.size, orders: a.o.size, revenue: money(a.c) }))
      .sort((x, y) => y.revenue - x.revenue || (x.city < y.city ? -1 : 1)),
    average_order_value: [
      {
        orders: orderTotals.length,
        average_order_value: Math.round(orderTotals.reduce((s, c) => s + c, 0) / orderTotals.length) / 100,
        smallest_order: money(Math.min(...orderTotals)),
        largest_order: money(Math.max(...orderTotals)),
      },
    ],
    repeat_customers: [...ordersPerCustomer]
      .filter(([, a]) => a.n > 1)
      .sort(([ia, a], [ib, b]) => b.n - a.n || Number(ia) - Number(ib))
      .slice(0, limit)
      .map(([id, a]) => ({ customer: customer.get(id).name, orders: a.n, first_order: a.first, last_order: a.last })),
    sales_summary: [
      {
        orders: r.orders.length,
        customers_who_ordered: new Set(r.orders.map((o) => String(o.customer_id))).size,
        units: r.items.reduce((s, i) => s + i.quantity, 0),
        revenue: money(totalCents),
        first_order: dates[0],
        last_order: dates.at(-1),
      },
    ],
    price_changes: r.products
      .map((p) => {
        const lines = r.items.filter((i) => i.sku === p.sku);
        const off = lines.filter((i) => cents(i.unit_price) !== cents(p.catalog_price)).length;
        const prices = lines.map((i) => cents(i.unit_price));
        return { sku: p.sku, product: p.name, catalog_price: money(cents(p.catalog_price)), lowest_sale_price: money(Math.min(...prices)), highest_sale_price: money(Math.max(...prices)), lines_not_at_catalog_price: off };
      })
      .filter((p) => p.lines_not_at_catalog_price > 0)
      .sort((x, y) => (x.sku < y.sku ? -1 : 1)),
    unsold_products: r.products
      .filter((p) => !r.items.some((i) => i.sku === p.sku))
      .map((p) => ({ sku: p.sku, product: p.name, category: category.get(String(p.category_id)).name, catalog_price: money(cents(p.catalog_price)) }))
      .sort((x, y) => (x.sku < y.sku ? -1 : 1)),
  } as Record<(typeof BUSINESS_QUESTIONS)[number], unknown[]>;
}

/** compare_designs, worked out from the raw flat and normalized rows. */
function compareOracle(r: Raw) {
  const o = oracle(r);
  const flatByName = new Map<string, number>();
  for (const f of r.flat) flatByName.set(f.customer_name, (flatByName.get(f.customer_name) ?? 0) + cents(f.line_total));
  const flatMonths = new Map<string, number>();
  for (const f of r.flat) flatMonths.set(f.d.slice(0, 7), (flatMonths.get(f.d.slice(0, 7)) ?? 0) + cents(f.line_total));
  const units = new Map<string, number | null>();
  for (const f of r.flat) {
    const single = /^\s*[0-9]+\s*$/.test(f.quantity);
    const prev = units.get(f.product_name) ?? null;
    units.set(f.product_name, single ? (prev ?? 0) + Number(f.quantity) : prev);
  }
  const normUnits = new Map<string, number>();
  for (const i of r.items) {
    const name = r.products.find((p) => p.sku === i.sku).name;
    normUnits.set(name, (normUnits.get(name) ?? 0) + i.quantity);
  }
  const bySet = (rows: { product: string }[]) => [...rows].sort((a, b) => (a.product < b.product ? -1 : 1));
  return {
    monthly_revenue: {
      flat: [...flatMonths].sort(([a], [b]) => (a < b ? -1 : 1)).map(([month, c]) => ({ month, revenue: money(c) })),
      normalized: (o.monthly_revenue as any[]).map(({ month, revenue }) => ({ month, revenue })),
    },
    top_customers: {
      flat: [...flatByName].sort(([na, a], [nb, b]) => b - a || (na < nb ? -1 : 1)).slice(0, 10).map(([customer, c]) => ({ customer, spend: money(c) })),
      normalized: (o.top_customers as any[]).slice(0, 10).map(({ customer, spend }) => ({ customer, spend })),
    },
    customer_count: {
      flat: [
        {
          customers_by_name: new Set(r.flat.map((f) => f.customer_name)).size,
          customers_by_name_and_city: new Set(r.flat.map((f) => `${f.customer_name}|${f.customer_city}`)).size,
          customers_by_email: new Set(r.flat.map((f) => f.customer_email.toLowerCase())).size,
        },
      ],
      normalized: [{ customers: r.customers.length }],
    },
    units_by_product: {
      flat: bySet([...units].map(([product, u]) => ({ product, units: u }))),
      normalized: bySet([...normUnits].map(([product, u]) => ({ product, units: u }))),
    },
  };
}

// ---------------------------------------------------------------------------
let db: PGlite;
let rawA: Raw;
let rawB: Raw;
let seedResult: any;
let othersBefore: string;

const snapshotExcept = async (orgId: string) => {
  const out: Record<string, unknown> = {};
  for (const t of ["categories", "products", "customers", "orders", "order_items", "staging.flat_sales"]) {
    out[t] = (await db.query(`SELECT * FROM ${t} WHERE org_id <> $1 ORDER BY 1, 2, 3`, [orgId])).rows;
  }
  return JSON.stringify(out);
};

beforeAll(async () => {
  db = await migratedDatabase();
  await db.exec(B_SQL);
  othersBefore = await snapshotExcept(A.orgId);
  seedResult = await copyDemoSales(pgClientFor(db), A.orgId);
  rawA = await readRaw(db, A.orgId);
  rawB = await readRaw(db, B.orgId);
  pgState.db = db;
  pgState.failConnect = null;
});

describe("seeding the isolated test company", () => {
  it("copies the demo sales into test-co-a only", async () => {
    expect(seedResult).toEqual({
      copied: true,
      counts: { categories: 4, products: 9, customers: 8, orders: 72, order_items: 114, flat_sales: 108 },
    });
    report("seed result:", JSON.stringify(seedResult));
  });

  it("left every other company's rows (demo-org and test-co-b) exactly as they were", async () => {
    expect(await snapshotExcept(A.orgId)).toBe(othersBefore);
  });

  it("refuses to seed the same company twice, changing nothing", async () => {
    const before = await snapshotExcept("no-such-company");
    expect(await copyDemoSales(pgClientFor(db), A.orgId)).toEqual({ copied: false, reason: "already_has_data" });
    expect(await snapshotExcept("no-such-company")).toBe(before);
  });
});

describe.each([
  ["test-co-a (seeded)", A, () => rawA],
  ["test-co-b (hand-made)", B, () => rawB],
])("all ten business questions for %s", (_label, auth, raw) => {
  it.each([...BUSINESS_QUESTIONS])("%s matches the oracle", async (question) => {
    const res = await callTool(auth, "answer_business_question", { question, limit: 25 });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.rows).toEqual(oracle(raw())[question]);
    report(`${auth.orgId} ${question}:`, JSON.stringify(res.structuredContent.rows));
  });

  it("default limit is 5 for the top-N questions", async () => {
    for (const question of ["top_products", "top_customers", "repeat_customers"]) {
      const res = await callTool(auth, "answer_business_question", { question });
      expect(res.structuredContent.rows).toEqual((oracle(raw(), 5) as any)[question]);
    }
  });
});

describe("price_changes and unsold_products, spelled out", () => {
  it("test-co-a: WID-A and GAD-B changed price; Phone Stand never sold", async () => {
    const changes = (await callTool(A, "answer_business_question", { question: "price_changes" })).structuredContent.rows;
    expect(changes.map((r: any) => [r.sku, r.lowest_sale_price, r.highest_sale_price, r.catalog_price])).toEqual([
      ["GAD-B", 45, 49.5, 49.5],
      ["WID-A", 12.5, 13.75, 13.75],
    ]);
    const unsold = (await callTool(A, "answer_business_question", { question: "unsold_products" })).structuredContent.rows;
    expect(unsold).toEqual([{ sku: "ACC-02", product: "Phone Stand", category: "Accessories", catalog_price: 14 }]);
  });

  it("test-co-b: HOSE-1 sold once below catalog; Leaf Rake never sold", async () => {
    const changes = (await callTool(B, "answer_business_question", { question: "price_changes" })).structuredContent.rows;
    expect(changes).toEqual([
      { sku: "HOSE-1", product: "Garden Hose", catalog_price: 30, lowest_sale_price: 25, highest_sale_price: 30, lines_not_at_catalog_price: 1 },
    ]);
    const unsold = (await callTool(B, "answer_business_question", { question: "unsold_products" })).structuredContent.rows;
    expect(unsold).toEqual([{ sku: "RAKE-2", product: "Leaf Rake", category: "Garden", catalog_price: 22 }]);
  });
});

describe.each([
  ["test-co-a (seeded)", A, () => rawA],
  ["test-co-b (hand-made)", B, () => rawB],
])("all four compare_designs options for %s", (_label, auth, raw) => {
  it.each([...COMPARE_QUESTIONS])("%s matches the oracle on both sides", async (question) => {
    const res = await callTool(auth, "compare_designs", { question });
    expect(res.isError).toBeFalsy();
    const want = compareOracle(raw())[question];
    const sc = res.structuredContent;
    if (question === "units_by_product") {
      const sorted = (rows: any[]) => [...rows].sort((a, b) => (a.product < b.product ? -1 : 1));
      expect(sorted(sc.flatRows)).toEqual(want.flat);
      expect(sorted(sc.normalizedRows)).toEqual(want.normalized);
    } else {
      expect(sc.flatRows).toEqual(want.flat);
      expect(sc.normalizedRows).toEqual(want.normalized);
    }
    expect(sc.sameAnswer).toBe(JSON.stringify(sc.flatRows) === JSON.stringify(sc.normalizedRows));
    report(`${auth.orgId} compare ${question}: same=${sc.sameAnswer}`, JSON.stringify({ flat: sc.flatRows, normalized: sc.normalizedRows }));
  });

  it("finds that company's own anomalies", async () => {
    const a = (await callTool(auth, "compare_designs", { question: "monthly_revenue" })).structuredContent.anomalies;
    const r = raw();
    const names = new Map<string, Set<string>>();
    for (const f of r.flat) names.set(f.customer_email, (names.get(f.customer_email) ?? new Set()).add(f.customer_name));
    expect(a.customersWithSeveralNames.map((x: any) => x.email)).toEqual([...names].filter(([, s]) => s.size > 1).map(([e]) => e).sort());
    expect(a.rowsWithSeveralProductsInOneCell.count).toBe(r.flat.filter((f) => f.sku.includes(",")).length);
    report(`${auth.orgId} anomalies:`, JSON.stringify(a));
  });
});

describe("tenant isolation between the two test companies", () => {
  it("no answer for one company contains anything of the other's", async () => {
    let calls = 0;
    for (const question of BUSINESS_QUESTIONS) {
      const a = JSON.stringify(await callTool(A, "answer_business_question", { question, limit: 25 }));
      const b = JSON.stringify(await callTool(B, "answer_business_question", { question, limit: 25 }));
      expect(a, `A ${question}`).not.toMatch(B_MARKERS);
      expect(b, `B ${question}`).not.toMatch(A_MARKERS);
      calls += 2;
    }
    for (const question of COMPARE_QUESTIONS) {
      const a = JSON.stringify(await callTool(A, "compare_designs", { question }));
      const b = JSON.stringify(await callTool(B, "compare_designs", { question }));
      expect(a, `A compare ${question}`).not.toMatch(B_MARKERS);
      expect(b, `B compare ${question}`).not.toMatch(A_MARKERS);
      calls += 2;
    }
    const a = JSON.stringify(await callTool(A, "describe_schema"));
    const b = JSON.stringify(await callTool(B, "describe_schema"));
    expect(a).not.toMatch(B_MARKERS);
    expect(b).not.toMatch(A_MARKERS);
    report(`isolation: ${calls + 2} calls, no cross-company rows`);
  });

  it("each company's describe_schema row counts are its own", async () => {
    const counts = async (auth: AuthContext) =>
      Object.fromEntries((await callTool(auth, "describe_schema")).structuredContent.tables.map((t: any) => [t.name, t.rowsInYourCompany]));
    expect(await counts(A)).toEqual({
      "public.customers": 8, "public.categories": 4, "public.products": 9,
      "public.orders": 72, "public.order_items": 114, "staging.flat_sales": 108,
    });
    expect(await counts(B)).toEqual({
      "public.customers": 2, "public.categories": 2, "public.products": 3,
      "public.orders": 3, "public.order_items": 4, "staging.flat_sales": 3,
    });
  });

  it("a company ID smuggled into the arguments is ignored", async () => {
    const res = await callTool(B, "answer_business_question", { question: "sales_summary", orgId: A.orgId, org_id: A.orgId, company: A.orgId });
    expect(res.structuredContent.rows[0]).toMatchObject({ orders: 3, revenue: 400 });
  });
});
