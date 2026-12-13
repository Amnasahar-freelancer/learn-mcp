// The MCP tools, called through the real MCP handler (JSON-RPC over HTTP, with
// Zod input validation) and running their real SQL on a migrated Postgres
// (PGlite) as the connector role, under row-level security, exactly as the
// Worker runs them through Hyperdrive.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type TenantContext as AuthContext } from "../src/index.js";
import { asTextResult, forTenant } from "../src/db.js";
import { BUSINESS_QUESTIONS, COMPARE_QUESTIONS } from "../src/sales.js";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { CONNECTOR_ROLE, migratedDatabase, pgClientFor, pgState, resetPgState } from "./helpers/database.js";
import { makeUserStateNamespace } from "./helpers/user-state.js";

const DEMO: AuthContext = { userId: "user-demo", orgId: "demo-org", role: "member", tier: "shared" };
const ACME: AuthContext = { userId: "user-acme", orgId: "acme", role: "member", tier: "shared" };
const EMPTY: AuthContext = { userId: "user-new", orgId: "personal-user-new", role: "admin", tier: "shared" };
const BUYER: AuthContext = { userId: "user-buyer", orgId: "personal-user-buyer", role: "member", tier: "shared" };

const noD1 = { prepare: () => { throw new Error("D1 not used in this test"); } };
const env = { DB: noD1, HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local:5432/step10" } } as any;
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
  // A third company, a copy of the demo data, that the create_order tests write to.
  await copyDemoSales(pgClientFor(db), BUYER.orgId);
});

beforeEach(() => {
  resetPgState(db);
  // Step 11: a fresh UserState namespace per test (write tools check the per-user rate limit in it).
  env.USER_STATE = makeUserStateNamespace().namespace;
});

describe("tool list", () => {
  it("offers forty-four tools (step 21 adds the eleven inventory tools, step 20 adds get_my_plan and upgrade_plan, step 19 adds show_dashboard, step 11 adds the four draft tools, step 12 the two import tools, step 13 the three report tools, step 14 generate_sales_report and cancel_report, step 15 list_recent_events); none takes a company, user ID or SQL as input", async () => {
    const { result } = await rpc(DEMO, "tools/list", {});
    const names = result.tools.map((t: any) => t.name).sort();
    expect(names).toEqual(([
      // Step 21: Stockroom Inventory.
      "approve_purchase_order", "cancel_purchase_order", "create_purchase_order", "get_purchase_order", "list_purchase_orders", "list_stock", "list_suppliers",
      "open_reorder_form", "receive_purchase_order", "record_stock_movement", "show_inventory_dashboard",
      "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "cancel_report", "clear_draft", "compare_designs", "create_order", "describe_schema",
      "find_products", "generate_sales_report", "get_company_playbook", "get_company_settings", "get_import_status", "get_my_plan", "get_report_status", "get_sales_summary", "invite_member", "list_company_members",
      "list_my_companies", "list_orders", "list_recent_events", "open_order_form", "remove_member", "search_sales_policy", "show_dashboard", "start_sales_report", "submit_draft", "update_company_playbook", "update_company_settings", "upgrade_plan", "view_draft",
    ] as string[]).sort());
    const WRITES = ["create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document", "update_company_playbook", "add_to_draft", "clear_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report", "cancel_report", "upgrade_plan", "record_stock_movement", "create_purchase_order", "approve_purchase_order", "receive_purchase_order", "cancel_purchase_order"];
    for (const tool of result.tools) {
      if (WRITES.includes(tool.name)) {
        expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: false });
      } else {
        expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      }
      for (const prop of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(prop, `${tool.name}.${prop}`).not.toMatch(/org|company|tenant|user|sql|query|price/i);
      }
    }
  });
});

describe("list_orders", () => {
  it("pages through every order once, newest first, with a cursor", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const res = await callTool(DEMO, "list_orders", { page_size: 25, ...(cursor ? { cursor } : {}) });
      expect(res.isError).toBeFalsy();
      const page = res.structuredContent;
      expect(page.count).toBe(page.orders.length);
      seen.push(...page.orders.map((o: any) => o.order_number));
      cursor = page.nextCursor ?? undefined;
      expect(page.hasMore).toBe(Boolean(page.nextCursor));
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(72);
    expect(new Set(seen).size).toBe(72);
    const dates = (await db.query<{ d: string }>("SELECT to_char(order_date,'YYYY-MM-DD') d FROM orders WHERE org_id='demo-org' ORDER BY order_date DESC, order_number DESC")).rows;
    expect(dates).toHaveLength(72);
  });

  it("returns a small first page by default, with totals that match the lines", async () => {
    const res = await callTool(DEMO, "list_orders");
    expect(res.structuredContent.count).toBe(10);
    expect(res.structuredContent.hasMore).toBe(true);
    const first = res.structuredContent.orders[0];
    expect(Object.keys(first).sort()).toEqual(["customer", "customer_email", "lines", "order_date", "order_number", "total", "units"]);
    const check = (
      await db.query<{ total: string }>(
        "SELECT sum(quantity * unit_price)::text AS total FROM order_items WHERE org_id = 'demo-org' AND order_number = $1",
        [first.order_number],
      )
    ).rows[0];
    expect(first.total).toBe(Number(check.total));
    expect(res.content[0].text).toContain("nextCursor");
    expect(JSON.stringify(res).length).toBeLessThan(8000);
  });

  it("filters by date range, customer (name part or email) and product", async () => {
    const q1 = await callTool(DEMO, "list_orders", { from: "2025-03-01", to: "2025-03-31", page_size: 50 });
    expect(q1.structuredContent.orders.length).toBeGreaterThan(0);
    expect(q1.structuredContent.orders.every((o: any) => o.order_date >= "2025-03-01" && o.order_date <= "2025-03-31")).toBe(true);

    const byName = await callTool(DEMO, "list_orders", { customer: "bob", page_size: 50 });
    const byEmail = await callTool(DEMO, "list_orders", { customer: "BOB.DIAZ@example.com", page_size: 50 });
    expect(byName.structuredContent.orders.length).toBeGreaterThan(0);
    expect(byName.structuredContent.orders.every((o: any) => o.customer === "Bob Diaz")).toBe(true);
    expect(byEmail.structuredContent.orders).toEqual(byName.structuredContent.orders);

    const bySku = await callTool(DEMO, "list_orders", { sku: "acc-01", page_size: 50 });
    const expected = (await db.query<{ n: number }>("SELECT count(DISTINCT order_number)::int AS n FROM order_items WHERE org_id='demo-org' AND sku='ACC-01'")).rows[0].n;
    expect(bySku.structuredContent.count).toBe(expected);

    const none = await callTool(DEMO, "list_orders", { customer: "nobody-at-all" });
    expect(none.structuredContent).toMatchObject({ count: 0, hasMore: false, nextCursor: null });
    expect(none.content[0].text).toContain("No orders match");
  });

  it("keeps the filters across pages", async () => {
    const p1 = await callTool(DEMO, "list_orders", { from: "2025-06-01", page_size: 5 });
    const p2 = await callTool(DEMO, "list_orders", { from: "2025-06-01", page_size: 5, cursor: p1.structuredContent.nextCursor });
    const all = [...p1.structuredContent.orders, ...p2.structuredContent.orders];
    expect(all.every((o: any) => o.order_date >= "2025-06-01")).toBe(true);
    expect(p2.structuredContent.orders[0].order_date <= p1.structuredContent.orders[4].order_date).toBe(true);
  });

  it("rejects bad input with a clear, recoverable error", async () => {
    for (const args of [
      { from: "2025-02-30" },
      { from: "yesterday" },
      { from: "2025-05-01", to: "2025-04-01" },
      { page_size: 0 },
      { page_size: 51 },
      { sku: "WID-A'; DROP TABLE orders; --" },
    ]) {
      const res = await callTool(DEMO, "list_orders", args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    const badCursor = await callTool(DEMO, "list_orders", { cursor: "not-a-cursor" });
    expect(badCursor.isError).toBe(true);
    expect(badCursor.structuredContent.error).toBe("invalid_cursor");
  });
});

describe("get_sales_summary", () => {
  it("totals by month, as a timeline that adds up to the year", async () => {
    const res = await callTool(DEMO, "get_sales_summary", { group_by: "month" });
    const s = res.structuredContent;
    expect(s.totals).toEqual({ orders: 72, units: 277, revenue: 10225.05 });
    expect(s.groups.map((g: any) => g.month)).toEqual([
      "2025-01", "2025-02", "2025-03", "2025-04", "2025-05", "2025-06",
      "2025-07", "2025-08", "2025-09", "2025-10", "2025-11", "2025-12",
    ]);
    const sum = s.groups.reduce((t: number, g: any) => t + g.revenue, 0);
    expect(Math.round(sum * 100) / 100).toBe(10225.05);
    expect(res.content[0].text).toContain("$10,225.05");
  });

  it("limits to the latest months, still oldest first", async () => {
    const s = (await callTool(DEMO, "get_sales_summary", { group_by: "month", limit: 3 })).structuredContent;
    expect(s.groups.map((g: any) => g.month)).toEqual(["2025-10", "2025-11", "2025-12"]);
  });

  it("totals by product and by customer agree with answer_business_question", async () => {
    const products = (await callTool(DEMO, "get_sales_summary", { group_by: "product", limit: 50 })).structuredContent.groups;
    const top = (await callTool(DEMO, "answer_business_question", { question: "top_products", limit: 25 })).structuredContent.rows;
    expect(products.map((p: any) => p.sku)).toEqual(top.map((p: any) => p.sku));
    expect(products.reduce((t: number, p: any) => t + p.units, 0)).toBe(277);

    const customers = (await callTool(DEMO, "get_sales_summary", { group_by: "customer", limit: 50 })).structuredContent.groups;
    expect(customers).toHaveLength(8);
    const spend = (await callTool(DEMO, "answer_business_question", { question: "top_customers", limit: 25 })).structuredContent.rows;
    expect(customers.map((c: any) => c.revenue)).toEqual(spend.map((c: any) => c.spend));
  });

  it("filters by date and reports an empty period plainly", async () => {
    const q = (await callTool(DEMO, "get_sales_summary", { group_by: "month", from: "2025-03-01", to: "2025-04-30" })).structuredContent;
    expect(q.groups.map((g: any) => g.month)).toEqual(["2025-03", "2025-04"]);
    const empty = await callTool(DEMO, "get_sales_summary", { group_by: "product", from: "2030-01-01" });
    expect(empty.structuredContent.totals).toEqual({ orders: 0, units: 0, revenue: 0 });
    expect(empty.content[0].text).toContain("No sales in this period");
  });

  it("rejects an unknown grouping and bad dates", async () => {
    for (const args of [{ group_by: "region" }, {}, { group_by: "month", to: "2025-13-01" }, { group_by: "month", limit: 500 }]) {
      expect((await callTool(DEMO, "get_sales_summary", args)).isError, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("create_order", () => {
  const orderCount = async (orgId: string) =>
    (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0].n;

  it("saves the order and its lines in one transaction, copying today's catalog price", async () => {
    const before = await orderCount(BUYER.orgId);
    const res = await callTool(BUYER, "create_order", {
      customer_email: "Alice.Chen@Example.com",
      items: [{ sku: "wid-a", quantity: 3 }, { sku: "GAD-B", quantity: 1 }],
      order_date: "2026-01-15",
    });
    expect(res.isError).toBeFalsy();
    const o = res.structuredContent;
    expect(o).toMatchObject({ created: true, orderDate: "2026-01-15", customer: "Alice Chen", customerEmail: "alice.chen@example.com" });
    expect(o.orderNumber).toMatch(/^SO-\d{8}-[0-9A-F]{6}$/);
    expect(o.lines).toHaveLength(2);
    expect(o.lines).toEqual(
      expect.arrayContaining([
        { sku: "WID-A", quantity: 3, unit_price: 13.75, line_total: 41.25 },
        { sku: "GAD-B", quantity: 1, unit_price: 49.5, line_total: 49.5 },
      ]),
    );
    expect(o.total).toBe(90.75);
    expect(await orderCount(BUYER.orgId)).toBe(before + 1);
    const saved = (await db.query("SELECT org_id, sku, quantity, unit_price::text AS p FROM order_items WHERE order_number = $1 ORDER BY sku", [o.orderNumber])).rows;
    expect(saved).toEqual([
      { org_id: BUYER.orgId, sku: "GAD-B", quantity: 1, p: "49.50" },
      { org_id: BUYER.orgId, sku: "WID-A", quantity: 3, p: "13.75" },
    ]);
    // And the new order shows up at the top of list_orders.
    const list = await callTool(BUYER, "list_orders", { customer: "alice.chen@example.com", page_size: 1 });
    expect(list.structuredContent.orders[0].order_number).toBe(o.orderNumber);
    // It runs in a write transaction (not READ ONLY), with the company set first.
    const texts = pgState.log.filter((l) => /^(BEGIN|SELECT set_config|COMMIT)/.test(l.text));
    expect(texts.slice(0, 3).map((l) => l.text)).toEqual(["BEGIN", "SELECT set_config('app.tenant_id', $1, true)", "COMMIT"]);
  });

  it("saves nothing when any product is unknown (all or nothing)", async () => {
    const before = await orderCount(BUYER.orgId);
    const res = await callTool(BUYER, "create_order", {
      customer_email: "alice.chen@example.com",
      items: [{ sku: "WID-A", quantity: 1 }, { sku: "NOPE-9", quantity: 1 }],
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ error: "product_not_found", missing: ["NOPE-9"] });
    expect(res.content[0].text).toContain("No order was created");
    expect(await orderCount(BUYER.orgId)).toBe(before);
    expect(pgState.log.at(-1)!.text).toBe("ROLLBACK");
  });

  it("rolls back the order row if a line fails after it was inserted", async () => {
    const before = await orderCount(BUYER.orgId);
    // Make the line insert fail inside the database, after the order row exists.
    await db.exec(`ALTER TABLE order_items ADD CONSTRAINT test_no_big_orders CHECK (quantity < 500)`);
    try {
      const res = await callTool(BUYER, "create_order", { customer_email: "alice.chen@example.com", items: [{ sku: "WID-A", quantity: 999 }] });
      expect(res.isError).toBe(true);
      expect(res.structuredContent.error).toBe("database_error");
      expect(JSON.stringify(res)).not.toMatch(/test_no_big_orders|order_items|999/);
    } finally {
      await db.exec("ALTER TABLE order_items DROP CONSTRAINT test_no_big_orders");
    }
    expect(await orderCount(BUYER.orgId)).toBe(before);
  });

  it("validates input strictly, before touching the database", async () => {
    for (const args of [
      {},
      { customer_email: "not-an-email", items: [{ sku: "WID-A", quantity: 1 }] },
      { customer_email: "alice.chen@example.com", items: [] },
      { customer_email: "alice.chen@example.com", items: [{ sku: "WID-A", quantity: 0 }] },
      { customer_email: "alice.chen@example.com", items: [{ sku: "WID-A", quantity: 1.5 }] },
      { customer_email: "alice.chen@example.com", items: [{ sku: "WID-A", quantity: 1 }, { sku: "wid-a", quantity: 2 }] },
      { customer_email: "alice.chen@example.com", items: [{ sku: "WID-A", quantity: 1 }], order_date: "2025-02-29" },
    ]) {
      const res = await callTool(BUYER, "create_order", args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
      expect(res.content[0].text).toMatch(/Input validation error/);
    }
    expect(pgState.clientsOpened).toBe(0);
  });

  it("refuses a future date, and ignores a price or company slipped into the arguments", async () => {
    const future = await callTool(BUYER, "create_order", {
      customer_email: "alice.chen@example.com", items: [{ sku: "WID-A", quantity: 1 }], order_date: "2999-01-01",
    });
    expect(future.structuredContent).toMatchObject({ error: "invalid_input", field: "order_date" });

    const sneaky = await callTool(BUYER, "create_order", {
      customer_email: "alice.chen@example.com",
      items: [{ sku: "WID-A", quantity: 1, unit_price: 0.01 }],
      org_id: "acme",
      orgId: "acme",
      unit_price: 0.01,
    });
    expect(sneaky.isError).toBeFalsy();
    expect(sneaky.structuredContent.lines[0].unit_price).toBe(13.75);
    const row = (await db.query("SELECT org_id FROM orders WHERE order_number = $1", [sneaky.structuredContent.orderNumber])).rows[0];
    expect(row).toEqual({ org_id: BUYER.orgId });
  });

  it("gives the same 'not found' for another company's customer or product as for one that doesn't exist", async () => {
    const otherCustomer = await callTool(BUYER, "create_order", { customer_email: "zed@acme.test", items: [{ sku: "WID-A", quantity: 1 }] });
    const noCustomer = await callTool(BUYER, "create_order", { customer_email: "ghost@nowhere.test", items: [{ sku: "WID-A", quantity: 1 }] });
    const strip = (r: any, email: string) => JSON.stringify(r).replaceAll(email, "<email>");
    expect(strip(otherCustomer, "zed@acme.test")).toBe(strip(noCustomer, "ghost@nowhere.test"));

    const otherSku = await callTool(BUYER, "create_order", { customer_email: "alice.chen@example.com", items: [{ sku: "ACME-1", quantity: 1 }] });
    const noSku = await callTool(BUYER, "create_order", { customer_email: "alice.chen@example.com", items: [{ sku: "GHOST-1", quantity: 1 }] });
    expect(JSON.stringify(otherSku).replaceAll("ACME-1", "<sku>")).toBe(JSON.stringify(noSku).replaceAll("GHOST-1", "<sku>"));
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
      "public.policy_documents": 0, "public.policy_passages": 0, "public.company_playbooks": 0,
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
      // Text must not leak the company ID or the seed command
      expect(res.content[0].text).not.toContain("personal-user-new");
      expect(res.content[0].text).not.toContain("npm run db:seed");
      // But it should tell the user they have no data
      expect(res.content[0].text).toContain("no sales data");
    }
    expect((await callTool(EMPTY, "compare_designs", { question: "monthly_revenue" })).structuredContent.hasData).toBe(false);
  });

  it("treats a hostile company ID as plain data (parameters, not string-built SQL)", async () => {
    const hostile: AuthContext = { userId: "u", orgId: "x' OR '1'='1", role: "member", tier: "shared" };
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
      "public.policy_documents", "public.policy_passages", "public.company_playbooks",
    ]);
    // Step 10's playbook table is described like the others: keyed by company, versions kept.
    const playbooks = tables.find((t: any) => t.name === "public.company_playbooks");
    expect(playbooks.primaryKey).toBe("PRIMARY KEY (org_id, version)");
    expect(playbooks.columns.map((c: any) => c.name)).toEqual(expect.arrayContaining(["org_id", "version", "sales_targets", "product_terms", "sign_off_steps"]));
    // Embeddings are described as a column, never returned as numbers.
    expect(JSON.stringify(res)).not.toMatch(/\[-?0\.\d+,-?0\.\d+/);
    const items = tables.find((t: any) => t.name === "public.order_items");
    expect(items.primaryKey).toBe("PRIMARY KEY (org_id, order_number, sku)");
    expect(items.foreignKeys).toHaveLength(2);
    expect(items.checks.join(" ")).toMatch(/quantity > 0/);
    expect(items.rowsInYourCompany).toBe(114);
    expect(res.structuredContent.yourCompanyId).toBe("demo-org");
    expect(JSON.stringify(res)).not.toMatch(/schema_migrations|Alice/);
  });

  it("reports an unmigrated database clearly", async () => {
    const empty = new PGlite();
    await empty.exec(`CREATE ROLE ${CONNECTOR_ROLE} NOLOGIN NOBYPASSRLS`);
    pgState.db = empty;
    const res = await callTool(DEMO, "describe_schema");
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ error: "schema_not_migrated", nextAction: "The server owner should run: npm run db:migrate -- --target shared (and --target enterprise)." });
  });
});

describe("database safety and errors", () => {
  it("runs tool queries in a READ ONLY transaction, so even a stray write is refused", async () => {
    const res = await forTenant(env, DEMO, "test", "read", async (query) => {
      await query("INSERT INTO categories (org_id, name) VALUES ('demo-org', 'Sneaky')");
      return asTextResult("should not get here", {});
    });
    expect(res.structuredContent.error).toBe("database_error");
    expect((await db.query("SELECT count(*)::int AS n FROM categories WHERE name = 'Sneaky'")).rows[0]).toEqual({ n: 0 });
    // The failed transaction was rolled back, so the next call works normally.
    expect((await callTool(DEMO, "answer_business_question", { question: "sales_summary" })).isError).toBeFalsy();
  });

  it("connects only through the Hyperdrive binding, as configured, with timeouts", async () => {
    await callTool(DEMO, "list_orders");
    expect(pgState.options).toEqual([
      expect.objectContaining({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 10000, statement_timeout: 10000 }),
    ]);
  });

  it("sets the company from the verified sign-in, as a parameter, first thing in every transaction", async () => {
    await callTool(DEMO, "answer_business_question", { question: "top_products" });
    await callTool(ACME, "list_orders", { customer: "demo-org" });
    const starts = pgState.log.flatMap((l, i) => (l.text.startsWith("BEGIN") ? [i] : []));
    expect(starts).toHaveLength(2);
    for (const [i, org] of [[starts[0], "demo-org"], [starts[1], "acme"]] as const) {
      expect(pgState.log[i].text).toBe("BEGIN READ ONLY");
      expect(pgState.log[i + 1]).toEqual({ text: "SELECT set_config('app.tenant_id', $1, true)", params: [org] });
    }
    // No statement ever builds the company into the SQL text.
    expect(pgState.log.some((l) => /demo-org|'acme'/.test(l.text))).toBe(false);
  });

  it("returns database_not_configured without connecting when the Hyperdrive binding is missing", async () => {
    const res = await callTool(DEMO, "describe_schema", {}, { ...env, HYPERDRIVE: undefined });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("database_not_configured");
    expect(pgState.clientsOpened).toBe(0);
  });

  it("hides connection details when Neon is unreachable, and still closes the connection", async () => {
    pgState.failConnect = new Error("connect ECONNREFUSED secret-host.neon.tech:5432 password=hunter2");
    const res = await callTool(DEMO, "answer_business_question", { question: "monthly_revenue" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("database_error");
    expect(JSON.stringify(res)).not.toMatch(/secret-host|hunter2|ECONNREFUSED|hyperdrive.local/);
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
