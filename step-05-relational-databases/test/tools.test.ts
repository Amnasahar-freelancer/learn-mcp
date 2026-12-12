// The MCP tools, called through the real MCP handler (JSON-RPC over HTTP, with
// Zod input validation) and running their real SQL on a migrated Postgres
// (PGlite). Includes the tenant-isolation checks: two companies with
// different data must never see each other's rows.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type AuthContext } from "../src/index.js";
import { withReadOnlyPg, asTextResult } from "../src/db.js";
import { BUSINESS_QUESTIONS, COMPARE_QUESTIONS } from "../src/sales.js";
import { migratedDatabase, pgState } from "./helpers/database.js";

const DEMO: AuthContext = { userId: "user-demo", orgId: "demo-org", role: "member" };
const ACME: AuthContext = { userId: "user-acme", orgId: "acme", role: "member" };
const EMPTY: AuthContext = { userId: "user-new", orgId: "personal-user-new", role: "admin" };

const noD1 = { prepare: () => { throw new Error("D1 not used in this test"); } };
const env = { DB: noD1, DATABASE_URL: "postgresql://user:secret@db.example.neon.tech/neondb" } as any;

// The 2026-07-28 protocol: every request names its method in a header and
// carries the per-request _meta envelope (no initialize handshake).
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type ToolResult = { content: { type: string; text: string }[]; structuredContent?: any; isError?: boolean };

async function rpc(auth: AuthContext, method: string, params: Record<string, unknown>, testEnv = env) {
  const handler = createMcpHandler(() => createServer(testEnv, auth), { route: "/mcp" });
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  const res = await handler(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    }),
    testEnv,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { result: any; error?: unknown };
}

async function callTool(auth: AuthContext, name: string, args: Record<string, unknown> = {}, testEnv = env): Promise<ToolResult> {
  const body = await rpc(auth, "tools/call", { name, arguments: args }, testEnv);
  return body.result;
}

let db: PGlite;

beforeAll(async () => {
  db = await migratedDatabase();
  // A second company with its own, clearly different, data.
  await db.exec(`
    INSERT INTO categories (org_id, category_id, name) VALUES ('acme', 1, 'Secret Sauce');
    INSERT INTO products (org_id, sku, name, category_id, catalog_price) VALUES ('acme', 'ACME-1', 'Rival Rocket', 1, 999.00);
    INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('acme', 1, 'Zed Rival', 'zed@acme.test', 'Metropolis');
    INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ('acme', 'ACME-0001', 1, '2025-05-05'), ('acme', 'ACME-0002', 1, '2025-06-06');
    INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price) VALUES ('acme', 'ACME-0001', 'ACME-1', 2, 999.00), ('acme', 'ACME-0002', 'ACME-1', 1, 899.00);
    INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, sku, product_name, category, unit_price, quantity, line_total)
      VALUES ('acme', 'ACME-0001', '2025-05-05', 'Zed Rival', 'zed@acme.test', 'Metropolis', 'ACME-1', 'Rival Rocket', 'Secret Sauce', '999.00', '2', 1998.00);
  `);
});

beforeEach(() => {
  pgState.db = db;
  pgState.failConnect = null;
  pgState.clientsOpened = pgState.clientsEnded = pgState.errorListeners = 0;
});

describe("tool list", () => {
  it("offers four read-only tools, none of which takes a company, user or SQL as input", async () => {
    const { result } = await rpc(DEMO, "tools/list", {});
    const names = result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(["answer_business_question", "compare_designs", "describe_schema", "list_company_members"]);
    for (const tool of result.tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      for (const prop of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(prop, `${tool.name}.${prop}`).not.toMatch(/org|company|tenant|user|sql|query/i);
      }
    }
  });
});

describe("answer_business_question (demo company)", () => {
  it("answers every one of the ten questions without an error", async () => {
    for (const question of BUSINESS_QUESTIONS) {
      const res = await callTool(DEMO, "answer_business_question", { question });
      expect(res.isError, question).toBeFalsy();
      expect(res.structuredContent.question).toBe(question);
      expect(res.structuredContent.rows.length, question).toBeGreaterThan(0);
    }
  });

  it("sales_summary and monthly_revenue agree with the spreadsheet's total", async () => {
    const summary = (await callTool(DEMO, "answer_business_question", { question: "sales_summary" })).structuredContent.rows[0];
    expect(summary).toEqual({ orders: 72, customers_who_ordered: 8, units: 277, revenue: 10225.05, first_order: "2025-01-03", last_order: "2025-12-24" });
    const months = (await callTool(DEMO, "answer_business_question", { question: "monthly_revenue" })).structuredContent.rows;
    expect(months).toHaveLength(12);
    const sum = months.reduce((s: number, m: any) => s + m.revenue, 0);
    expect(Math.round(sum * 100) / 100).toBe(10225.05);
  });

  it("top_customers matches spend worked out another way (from the flat sheet, by email)", async () => {
    const res = await callTool(DEMO, "answer_business_question", { question: "top_customers", limit: 8 });
    const expected = (
      await db.query<{ name: string; spend: string }>(`
        SELECT c.name, sum(f.line_total)::text AS spend
        FROM staging.flat_sales f JOIN customers c ON c.org_id = f.org_id AND c.email = lower(f.customer_email)
        WHERE f.org_id = 'demo-org' GROUP BY c.name`)
    ).rows;
    expect(res.structuredContent.rows).toHaveLength(8);
    for (const row of res.structuredContent.rows) {
      expect(row.spend, row.customer).toBe(Number(expected.find((e) => e.name === row.customer)!.spend));
    }
    const spends = res.structuredContent.rows.map((r: any) => r.spend);
    expect([...spends].sort((a, b) => b - a)).toEqual(spends);
  });

  it("uses limit only for the top-N questions, defaulting to 5", async () => {
    expect((await callTool(DEMO, "answer_business_question", { question: "top_products" })).structuredContent.rows).toHaveLength(5);
    expect((await callTool(DEMO, "answer_business_question", { question: "top_products", limit: 2 })).structuredContent.rows).toHaveLength(2);
    const months = await callTool(DEMO, "answer_business_question", { question: "monthly_revenue", limit: 2 });
    expect(months.structuredContent.rows).toHaveLength(12);
    expect(months.structuredContent.limit).toBeNull();
  });

  it("shows the copy on purpose, the insert anomaly fix and the one-time customer", async () => {
    const changes = (await callTool(DEMO, "answer_business_question", { question: "price_changes" })).structuredContent.rows;
    expect(changes.map((r: any) => r.sku)).toEqual(["GAD-B", "WID-A"]);
    expect(changes.find((r: any) => r.sku === "WID-A")).toMatchObject({ catalog_price: 13.75, lowest_sale_price: 12.5 });
    const unsold = (await callTool(DEMO, "answer_business_question", { question: "unsold_products" })).structuredContent.rows;
    expect(unsold).toEqual([{ sku: "ACC-02", product: "Phone Stand", category: "Accessories", catalog_price: 14 }]);
    const repeat = (await callTool(DEMO, "answer_business_question", { question: "repeat_customers", limit: 25 })).structuredContent.rows;
    expect(repeat.map((r: any) => r.customer)).not.toContain("Hana Ito");
    expect(repeat).toHaveLength(7);
  });

  it("formats money as money and counts as plain numbers in the text", async () => {
    const res = await callTool(DEMO, "answer_business_question", { question: "sales_summary" });
    expect(res.content[0].text).toContain("revenue: $10,225.05");
    expect(res.content[0].text).toContain("orders: 72,");
    expect(res.content[0].text).not.toContain("$72");
  });
});

describe("input validation", () => {
  it("rejects SQL, unknown questions and out-of-range limits before touching the database", async () => {
    for (const args of [
      { question: "SELECT * FROM customers" },
      { question: "monthly_revenue; DROP TABLE orders" },
      { question: "top_products", limit: 0 },
      { question: "top_products", limit: 26 },
      { question: "top_products", limit: 2.5 },
      {},
    ]) {
      const res = await callTool(DEMO, "answer_business_question", args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
      expect(res.content[0].text).toMatch(/Input validation error/);
    }
    expect(pgState.clientsOpened).toBe(0);
    expect((await callTool(DEMO, "compare_designs", { question: "top_products" })).isError).toBe(true);
  });
});

describe("tenant isolation", () => {
  const demoMarkers = /Alice|Bob Diaz|Widget|Gadget|SO-1|Springfield/;
  const acmeMarkers = /Zed|Rival|ACME|Metropolis|Secret Sauce/;

  it("never shows one company's rows to another, for every question", async () => {
    for (const question of BUSINESS_QUESTIONS) {
      const demo = JSON.stringify(await callTool(DEMO, "answer_business_question", { question, limit: 25 }));
      const acme = JSON.stringify(await callTool(ACME, "answer_business_question", { question, limit: 25 }));
      expect(demo, `demo ${question}`).not.toMatch(acmeMarkers);
      expect(acme, `acme ${question}`).not.toMatch(demoMarkers);
    }
    for (const question of COMPARE_QUESTIONS) {
      const demo = JSON.stringify(await callTool(DEMO, "compare_designs", { question }));
      const acme = JSON.stringify(await callTool(ACME, "compare_designs", { question }));
      expect(demo, `demo compare ${question}`).not.toMatch(acmeMarkers);
      expect(acme, `acme compare ${question}`).not.toMatch(demoMarkers);
    }
  });

  it("gives the second company its own correct answers", async () => {
    const summary = (await callTool(ACME, "answer_business_question", { question: "sales_summary" })).structuredContent.rows[0];
    expect(summary).toMatchObject({ orders: 2, customers_who_ordered: 1, units: 3, revenue: 2897 });
    const schema = await callTool(ACME, "describe_schema");
    const counts = Object.fromEntries(schema.structuredContent.tables.map((t: any) => [t.name, t.rowsInYourCompany]));
    expect(counts).toEqual({
      "public.customers": 1, "public.categories": 1, "public.products": 1,
      "public.orders": 2, "public.order_items": 2, "staging.flat_sales": 1,
    });
  });

  it("ignores a company ID smuggled into the arguments", async () => {
    const res = await callTool(DEMO, "answer_business_question", { question: "sales_summary", orgId: "acme", org_id: "acme" });
    expect(res.structuredContent.rows[0].orders).toBe(72);
  });

  it("tells a company with no data how to load it, instead of erroring or leaking", async () => {
    for (const question of BUSINESS_QUESTIONS) {
      const res = await callTool(EMPTY, "answer_business_question", { question });
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({ hasData: false, yourCompanyId: "personal-user-new" });
      expect(res.content[0].text).toContain("npm run db:seed -- personal-user-new");
    }
    expect((await callTool(EMPTY, "compare_designs", { question: "monthly_revenue" })).structuredContent.hasData).toBe(false);
  });

  it("treats a hostile company ID as plain data (parameters, not string-built SQL)", async () => {
    const hostile: AuthContext = { userId: "u", orgId: "x' OR '1'='1", role: "member" };
    const res = await callTool(hostile, "answer_business_question", { question: "sales_summary" });
    expect(res.structuredContent.hasData).toBe(false);
  });
});

describe("compare_designs", () => {
  it("shows the flat and normalized answers and the planted anomalies", async () => {
    const revenue = await callTool(DEMO, "compare_designs", { question: "monthly_revenue" });
    expect(revenue.structuredContent.sameAnswer).toBe(true);

    const customers = await callTool(DEMO, "compare_designs", { question: "top_customers" });
    expect(customers.structuredContent.sameAnswer).toBe(false);
    expect(customers.structuredContent.flatRows.map((r: any) => r.customer)).toContain("C. Lee");
    expect(customers.structuredContent.normalizedRows.map((r: any) => r.customer)).not.toContain("C. Lee");

    const count = await callTool(DEMO, "compare_designs", { question: "customer_count" });
    expect(count.structuredContent.flatRows[0]).toEqual({ customers_by_name: 9, customers_by_name_and_city: 10, customers_by_email: 8 });
    expect(count.structuredContent.normalizedRows[0].customers).toBe(8);

    const units = await callTool(DEMO, "compare_designs", { question: "units_by_product" });
    const packed = units.structuredContent.flatRows.filter((r: any) => r.product.includes(","));
    expect(packed.length).toBeGreaterThan(0);
    expect(packed.every((r: any) => r.units === null)).toBe(true);

    const a = revenue.structuredContent.anomalies;
    expect(a.customersInSeveralCities).toEqual([{ email: "bob.diaz@example.com", cities: ["Ogdenville", "Shelbyville"] }]);
    expect(a.customersWithSeveralNames).toEqual([{ email: "carol.lee@example.com", names: ["C. Lee", "Carol Lee"] }]);
    expect(a.productsWithSeveralPrices.map((p: any) => p.sku)).toEqual(["GAD-B", "WID-A"]);
    expect(a.rowsWithSeveralProductsInOneCell.count).toBeGreaterThan(0);
    expect(revenue.content[0].text).toContain("bob.diaz@example.com appears in several cities (Ogdenville / Shelbyville)");
  });
});

describe("describe_schema", () => {
  it("describes the tables, keys and links without sample rows", async () => {
    const res = await callTool(DEMO, "describe_schema");
    expect(res.isError).toBeFalsy();
    const tables = res.structuredContent.tables;
    expect(tables.map((t: any) => t.name)).toEqual([
      "public.customers", "public.categories", "public.products", "public.orders", "public.order_items", "staging.flat_sales",
    ]);
    const items = tables.find((t: any) => t.name === "public.order_items");
    expect(items.primaryKey).toBe("PRIMARY KEY (org_id, order_number, sku)");
    expect(items.foreignKeys).toHaveLength(2);
    expect(items.checks.join(" ")).toMatch(/quantity > 0/);
    expect(items.rowsInYourCompany).toBe(114);
    expect(res.structuredContent.yourCompanyId).toBe("demo-org");
    expect(JSON.stringify(res)).not.toMatch(/schema_migrations|Alice/);
    // Text output includes column details for text-only clients.
    expect(res.content[0].text).toMatch(/columns:/);
    expect(res.content[0].text).toMatch(/org_id/);
    expect(res.content[0].text).toMatch(/order_number/);
    expect(res.content[0].text).toMatch(/sku/);
  });

  it("reports an unmigrated database clearly", async () => {
    pgState.db = new PGlite();
    const res = await callTool(DEMO, "describe_schema");
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ error: "schema_not_migrated", nextAction: "The server owner should run: npm run db:migrate" });
  });
});

describe("database safety and errors", () => {
  it("runs tool queries in a READ ONLY transaction, so even a stray write is refused", async () => {
    const res = await withReadOnlyPg(env, "test", async (query) => {
      await query("INSERT INTO categories (org_id, name) VALUES ('demo-org', 'Sneaky')");
      return asTextResult("should not get here", {});
    });
    expect(res.structuredContent.error).toBe("database_error");
    expect((await db.query("SELECT count(*)::int AS n FROM categories WHERE name = 'Sneaky'")).rows[0]).toEqual({ n: 0 });
    // The failed transaction was rolled back, so the next call works normally.
    expect((await callTool(DEMO, "answer_business_question", { question: "sales_summary" })).isError).toBeFalsy();
  });

  it("returns database_not_configured without connecting when DATABASE_URL is missing", async () => {
    const res = await callTool(DEMO, "describe_schema", {}, { ...env, DATABASE_URL: undefined });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("database_not_configured");
    expect(pgState.clientsOpened).toBe(0);
  });

  it("hides connection details when Neon is unreachable, and still closes the connection", async () => {
    pgState.failConnect = new Error("connect ECONNREFUSED secret-host.neon.tech:5432 password=hunter2");
    const res = await callTool(DEMO, "answer_business_question", { question: "monthly_revenue" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("database_error");
    expect(JSON.stringify(res)).not.toMatch(/secret-host|hunter2|ECONNREFUSED/);
    expect(pgState.clientsEnded).toBe(pgState.clientsOpened);
  });

  it("opens one connection per call, attaches an error listener and always closes it", async () => {
    await callTool(DEMO, "answer_business_question", { question: "top_products" });
    await callTool(DEMO, "compare_designs", { question: "monthly_revenue" });
    expect(pgState.clientsOpened).toBe(2);
    expect(pgState.errorListeners).toBe(2);
    expect(pgState.clientsEnded).toBe(2);
  });
});

describe("list_company_members", () => {
  const d1With = (first: () => unknown) => ({
    prepare: () => ({ bind: () => ({ all: async () => ({ results: first() }) }) }),
  });

  it("is forbidden (403) for members", async () => {
    const res = await callTool(DEMO, "list_company_members");
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toEqual({ error: "forbidden", status: 403 });
  });

  it("lists members for an admin", async () => {
    const res = await callTool({ ...DEMO, role: "admin" }, "list_company_members", {}, {
      ...env,
      DB: d1With(() => [{ userId: "u1", role: "admin", email: "a@x.test", name: "A" }, { userId: "u2", role: "member" }]),
    });
    expect(res.structuredContent.count).toBe(2);
    expect(res.structuredContent.members[1]).toEqual({ userId: "u2", role: "member", email: null, name: null });
    // Text output includes member names and roles for text-only clients.
    expect(res.content[0].text).toContain("A");
    expect(res.content[0].text).toContain("u2");
    expect(res.content[0].text).toContain("admin");
    expect(res.content[0].text).toContain("member");
    expect(res.content[0].text).toContain("a@x.test");
  });

  it("returns a clean error, without the internal message, when D1 fails", async () => {
    const res = await callTool({ ...DEMO, role: "admin" }, "list_company_members", {}, {
      ...env,
      DB: d1With(() => { throw new Error("D1_ERROR: internal table detail"); }),
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("member_lookup_failed");
    expect(JSON.stringify(res)).not.toContain("internal table detail");
  });
});
