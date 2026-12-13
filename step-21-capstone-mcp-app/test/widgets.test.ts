// MCP Apps (step 09), from the server's side: the three ui:// screens are
// listed and served with the MCP Apps MIME type, each is one self-contained
// page that loads nothing from the network and runs, each widget tool points
// at its screen and still answers in text, and the order form's choices are
// the caller's company's own. Tools run through the real MCP handler and
// their real SQL on a migrated Postgres (PGlite) as the connector role, under
// row-level security, exactly as in tools.test.ts.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { PGlite } from "@electric-sql/pglite";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type TenantContext as AuthContext } from "../src/index.js";
import { DASHBOARD_URI, PLAN_URI, PO_CARD_URI, REORDER_FORM_URI, STOCK_TABLE_URI, ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI, TASK_STATUS_URI } from "../src/widgets.js";
import { WIDGET_HTML } from "../src/widgets/html.generated.js";
import { buildWidgetPages, generatedModule, OUTPUT_FILE } from "../scripts/build-widgets.mjs";
import { migratedDatabase, resetPgState } from "./helpers/database.js";
import { withoutNotice } from "./helpers/confirm.js";

const DEMO: AuthContext = { userId: "user-demo", orgId: "demo-org", role: "member", tier: "shared" };
const ACME: AuthContext = { userId: "user-acme", orgId: "acme", role: "member", tier: "shared" };

const noD1 = { prepare: () => { throw new Error("D1 not used in this test"); } };
const env = { DB: noD1, HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local:5432/step10" } } as any;
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const SCREENS = [
  { uri: ORDERS_TABLE_URI, tool: "list_orders", page: "orders-table" },
  { uri: SALES_CHART_URI, tool: "get_sales_summary", page: "sales-chart" },
  { uri: ORDER_FORM_URI, tool: "open_order_form", page: "order-form" },
  // Step 14: the report status screen (also shown by start_sales_report and generate_sales_report).
  { uri: TASK_STATUS_URI, tool: "get_report_status", page: "task-status" },
  // Step 19: the intent-driven dashboard.
  { uri: DASHBOARD_URI, tool: "show_dashboard", page: "dashboard" },
  // Step 20: plan and usage.
  { uri: PLAN_URI, tool: "get_my_plan", page: "plan" },
  // Step 21: Stockroom Inventory.
  { uri: STOCK_TABLE_URI, tool: "list_stock", page: "stock-table" },
  { uri: REORDER_FORM_URI, tool: "open_reorder_form", page: "reorder-form" },
  { uri: PO_CARD_URI, tool: "get_purchase_order", page: "po-card" },
] as const;

async function rpc(auth: AuthContext, method: string, params: Record<string, unknown>) {
  const handler = createMcpHandler(() => createServer(env, auth), { route: "/mcp" });
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  // The 2026-07-28 HTTP transport repeats the tool name or resource URI in Mcp-Name.
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  if (typeof params.uri === "string") headers["mcp-name"] = params.uri;
  const res = await handler(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(res.status, `${method}: ${res.status === 200 ? "" : await res.clone().text()}`).toBe(200);
  const body = (await res.json()) as { result: any; error?: unknown };
  expect(body.error, `${method} error`).toBeUndefined();
  return body.result;
}

const callTool = (auth: AuthContext, name: string, args: Record<string, unknown> = {}) => rpc(auth, "tools/call", { name, arguments: args });

let db: PGlite;

beforeAll(async () => {
  db = await migratedDatabase();
  // A second company, with a customer whose name is page markup.
  await db.exec(`
    INSERT INTO categories (org_id, category_id, name) VALUES ('acme', 1, 'Secret Sauce');
    INSERT INTO products (org_id, sku, name, category_id, catalog_price) VALUES ('acme', 'ACME-1', 'Rival Rocket', 1, 999.00);
    INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('acme', 1, '<img src=x onerror=alert(1)> Zed', 'zed@acme.test', 'Metropolis');
    INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ('acme', 'ACME-0001', 1, '2025-05-05');
    INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price) VALUES ('acme', 'ACME-0001', 'ACME-1', 2, 999.00);
  `);
});

beforeEach(() => resetPgState(db));

describe("ui:// resources", () => {
  it("lists the nine screens with the MCP Apps MIME type", async () => {
    const { resources } = await rpc(DEMO, "resources/list", {});
    for (const { uri } of SCREENS) {
      const r = resources.find((x: any) => x.uri === uri);
      expect(r, uri).toBeDefined();
      expect(r.mimeType, uri).toBe(RESOURCE_MIME_TYPE);
      expect(RESOURCE_MIME_TYPE).toBe("text/html;profile=mcp-app");
    }
  });

  it("serves each screen as one self-contained page that loads nothing from the network", async () => {
    for (const { uri, page } of SCREENS) {
      const { contents } = await rpc(DEMO, "resources/read", { uri });
      expect(contents, uri).toHaveLength(1);
      const [c] = contents;
      expect(c.uri).toBe(uri);
      expect(c.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(c.text).toBe(WIDGET_HTML[page]);
      expect(c.text.startsWith("<!DOCTYPE html>")).toBe(true);
      expect(c.text).toContain('<div id="root"></div>');
      // The bundle cannot close its own <script> early or open an HTML comment
      // (the build escapes both), so the page has exactly one script element.
      const open = c.text.indexOf("<script>");
      const close = c.text.indexOf("</script>");
      expect(open).toBeGreaterThan(0);
      expect(close).toBe(c.text.lastIndexOf("</script>"));
      const script = c.text.slice(open + "<script>".length, close);
      expect(script).not.toMatch(/<!--/);
      // Outside that one inline script: no external scripts, stylesheets, fonts or frames.
      const markup = c.text.slice(0, open + "<script>".length) + c.text.slice(close);
      expect(markup.match(/<script\b/g)).toHaveLength(1);
      expect(markup).not.toMatch(/\bsrc=|<link\b|@import|<iframe\b|https?:\/\//i);
      // Big, but far under what a host or the Worker allows.
      expect(c.text.length).toBeLessThan(900_000);
    }
  });

  it("serves the same pages to every company: the pages hold no data", async () => {
    for (const { uri } of SCREENS) {
      const a = await rpc(DEMO, "resources/read", { uri });
      const b = await rpc(ACME, "resources/read", { uri });
      expect(a.contents[0].text).toBe(b.contents[0].text);
      expect(a.contents[0].text).not.toMatch(/demo-org|Alice Chen|zed@acme/);
    }
  });

  it("each page's script runs without throwing (the bundle is complete)", () => {
    for (const { page } of SCREENS) {
      const html = WIDGET_HTML[page];
      const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
      const asked: string[] = [];
      const sandbox: Record<string, unknown> = {
        console,
        setTimeout,
        clearTimeout,
        queueMicrotask,
        TextEncoder,
        TextDecoder,
        URL,
        navigator: { userAgent: "vitest" },
        // No #root: the widget does not mount, but every module in the
        // bundle (React, the MCP Apps client, zod) still initialises.
        document: { getElementById: (id: string) => (asked.push(id), null) },
      };
      sandbox.window = sandbox;
      sandbox.self = sandbox;
      expect(() => vm.runInNewContext(script, sandbox, { timeout: 5000 }), page).not.toThrow();
      expect(asked, page).toEqual(["root"]);
    }
  });

  it("src/widgets/html.generated.ts is up to date with widgets/src", async () => {
    const fresh = generatedModule(await buildWidgetPages());
    expect(readFileSync(OUTPUT_FILE, "utf8") === fresh, "run `npm run build:widgets`").toBe(true);
  }, 120_000);
});

describe("tools point at their screens", () => {
  it("list_orders, get_sales_summary, open_order_form and the report tools name their ui:// resource; no other tool has a screen", async () => {
    const { tools } = await rpc(DEMO, "tools/list", {});
    const { resources } = await rpc(DEMO, "resources/list", {});
    const uris = new Set(resources.map((r: any) => r.uri));
    for (const { uri, tool } of SCREENS) {
      const t = tools.find((x: any) => x.name === tool);
      expect(t, tool).toBeDefined();
      expect(t._meta?.ui?.resourceUri, tool).toBe(uri);
      // The older flat key, which ext-apps also sets for hosts that read it.
      expect(t._meta?.["ui/resourceUri"], tool).toBe(uri);
      expect(uris.has(uri), `${tool} points at a listed resource`).toBe(true);
    }
    const withScreens = tools.filter((t: any) => t._meta?.ui?.resourceUri).map((t: any) => t.name).sort();
    expect(withScreens).toEqual(["approve_purchase_order", "create_purchase_order", "generate_sales_report", "get_my_plan", "get_purchase_order", "get_report_status", "get_sales_summary", "list_orders", "list_stock", "open_order_form", "open_reorder_form", "show_dashboard", "show_inventory_dashboard", "start_sales_report"]);
    for (const name of ["generate_sales_report", "start_sales_report"]) {
      expect(tools.find((t: any) => t.name === name)._meta.ui.resourceUri, name).toBe(TASK_STATUS_URI);
    }
  });

  it("each description tells the model which screen it shows and when to use the other tools", async () => {
    const { tools } = await rpc(DEMO, "tools/list", {});
    const desc = (name: string) => tools.find((t: any) => t.name === name).description as string;
    expect(desc("list_orders")).toMatch(/orders table/);
    expect(desc("list_orders")).toMatch(/get_sales_summary/);
    expect(desc("get_sales_summary")).toMatch(/bar chart/);
    expect(desc("get_sales_summary")).toMatch(/list_orders/);
    expect(desc("open_order_form")).toMatch(/order form/);
    expect(desc("open_order_form")).toMatch(/create_order/);
    expect(desc("create_order")).toMatch(/open_order_form/);
  });

  it("open_order_form is read-only and takes no input", async () => {
    const { tools } = await rpc(DEMO, "tools/list", {});
    const t = tools.find((x: any) => x.name === "open_order_form");
    expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(Object.keys(t.inputSchema.properties ?? {})).toEqual([]);
  });
});

describe("every screen has a text answer behind it (book lesson 20.9)", () => {
  it("list_orders returns text and the rows the orders table reads", async () => {
    const res = await callTool(DEMO, "list_orders", { page_size: 3 });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].type).toBe("text");
    // Step 16: customer names are other people's text, so the result starts with the untrusted-data notice.
    expect(res.content[0].text).toMatch(/^\[The result below contains text/);
    expect(withoutNotice(res.content[0].text)).toMatch(/^Orders \(3 on this page/);
    const sc = res.structuredContent;
    expect(sc.orders).toHaveLength(3);
    expect(Object.keys(sc.orders[0]).sort()).toEqual(["customer", "customer_email", "lines", "order_date", "order_number", "total", "units"]);
    expect(sc.hasMore).toBe(true);
    expect(typeof sc.nextCursor).toBe("string");
  });

  it("get_sales_summary returns text and the groups the chart reads", async () => {
    const res = await callTool(DEMO, "get_sales_summary", { group_by: "product", limit: 3 });
    expect(res.isError).toBeFalsy();
    expect(withoutNotice(res.content[0].text)).toMatch(/^Sales by product/);
    const sc = res.structuredContent;
    expect(sc.groupBy).toBe("product");
    expect(sc.groups).toHaveLength(3);
    expect(sc.groups[0]).toMatchObject({ sku: expect.any(String), product: expect.any(String), revenue: expect.any(Number) });
    expect(sc.totals).toMatchObject({ orders: expect.any(Number), units: expect.any(Number), revenue: expect.any(Number) });
  });

  it("open_order_form returns text and the choices the form offers, and creates nothing", async () => {
    const before = await db.query("SELECT count(*)::int AS n FROM orders");
    const res = await callTool(DEMO, "open_order_form");
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toMatch(/order form is ready/);
    expect(res.content[0].text).toMatch(/nothing has been created yet/);
    const sc = res.structuredContent;
    expect(sc.customers.length).toBeGreaterThan(0);
    expect(sc.products.length).toBeGreaterThan(0);
    expect(Object.keys(sc.customers[0]).sort()).toEqual(["email", "name"]);
    expect(sc.products[0]).toMatchObject({ sku: expect.any(String), name: expect.any(String), catalog_price: expect.any(Number) });
    expect(await db.query("SELECT count(*)::int AS n FROM orders")).toEqual(before);
  });
});

describe("tenant isolation behind the screens", () => {
  it("the order form offers only the caller's own customers and products", async () => {
    const demo = JSON.stringify((await callTool(DEMO, "open_order_form")).structuredContent);
    expect(demo).toContain("Alice Chen");
    expect(demo).not.toMatch(/zed@acme|Rival Rocket|ACME-1/);

    const acme = (await callTool(ACME, "open_order_form")).structuredContent;
    expect(acme.customers).toEqual([{ name: "<img src=x onerror=alert(1)> Zed", email: "zed@acme.test" }]);
    expect(acme.products).toEqual([{ sku: "ACME-1", name: "Rival Rocket", catalog_price: 999 }]);
  });

  it("what a widget asks for again (Load more, regroup) is answered from the caller's company only", async () => {
    const first = (await callTool(DEMO, "list_orders", { page_size: 2 })).structuredContent;
    const next = (await callTool(ACME, "list_orders", { page_size: 2, cursor: first.nextCursor })).structuredContent;
    expect(JSON.stringify(next)).not.toContain("Alice Chen");
    const regrouped = JSON.stringify((await callTool(ACME, "get_sales_summary", { group_by: "customer" })).structuredContent);
    expect(regrouped).not.toContain("Alice Chen");
    expect(regrouped).toContain("zed@acme.test");
  });
});

// Step 19: the intent-driven dashboard.
describe("show_dashboard", () => {
  it("composes the panels the model asked for, once each and in order, with the KPI row", async () => {
    const res = await callTool(DEMO, "show_dashboard", { panels: ["top_products", "revenue_by_month", "top_products", "recent_orders"] });
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent;
    expect(sc.panels.map((p: any) => p.id)).toEqual(["top_products", "revenue_by_month", "recent_orders"]);
    expect(sc.kpis.map((k: any) => k.label)).toEqual(["Revenue", "Orders", "Units"]);
    expect(sc.kpis[0].value).toBeGreaterThan(0);
    const products = sc.panels[0];
    expect(products.kind).toBe("bars");
    expect(products.rows.length).toBeGreaterThan(0);
    expect(products.rows.length).toBeLessThanOrEqual(8);
    expect(products.rows[0]).toMatchObject({ label: expect.any(String), value: expect.any(Number) });
    const recent = sc.panels[2];
    expect(recent).toMatchObject({ kind: "table", columns: ["Order", "Date", "Customer", "Total"] });
    expect(recent.rows.length).toBeLessThanOrEqual(5);
    expect(withoutNotice(res.content[0].text)).toMatch(/^Sales dashboard \(All time\): Revenue /);
  });

  it("every panel kind builds from real SQL under row-level security", async () => {
    const all = ["revenue_by_month", "top_products", "top_customers", "revenue_by_category"];
    const rest = ["revenue_by_city", "repeat_customers", "recent_orders"];
    for (const panels of [all, rest]) {
      const res = await callTool(DEMO, "show_dashboard", { panels });
      expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
      expect(res.structuredContent.panels.map((p: any) => p.id)).toEqual(panels);
    }
  });

  it("applies the date range to the KPI row and the time-bound panels", async () => {
    const whole = (await callTool(DEMO, "show_dashboard", { panels: ["revenue_by_month"] })).structuredContent;
    const none = (await callTool(DEMO, "show_dashboard", { panels: ["revenue_by_month"], from: "1990-01-01", to: "1990-12-31" })).structuredContent;
    expect(whole.kpis[1].value).toBeGreaterThan(0);
    expect(none.kpis[1].value).toBe(0);
    expect(none.panels[0].rows).toEqual([]);
    expect(none.period).toBe("1990-01-01 to 1990-12-31");
  });

  it("refuses more than four panels, an unknown panel, a backwards range, and any company input", async () => {
    for (const args of [
      { panels: ["top_products", "top_customers", "revenue_by_month", "revenue_by_city", "recent_orders"] },
      { panels: ["everything"] },
      { panels: [] },
      { panels: ["top_products"], from: "2025-02-01", to: "2025-01-01" },
    ]) {
      const res = await callTool(DEMO, "show_dashboard", args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    const { tools } = await rpc(DEMO, "tools/list", {});
    const t = tools.find((x: any) => x.name === "show_dashboard");
    expect(Object.keys(t.inputSchema.properties).sort()).toEqual(["from", "panels", "to"]);
    expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(t.description).toMatch(/get_sales_summary/);
  });

  it("tenant isolation: each company's dashboard holds only its own data", async () => {
    const panels = ["top_products", "top_customers", "revenue_by_city", "recent_orders"];
    const demo = JSON.stringify((await callTool(DEMO, "show_dashboard", { panels })).structuredContent);
    const acme = JSON.stringify((await callTool(ACME, "show_dashboard", { panels })).structuredContent);
    expect(demo).toContain("Alice Chen");
    expect(demo).not.toMatch(/Rival Rocket|ACME-1|Metropolis|<img/);
    expect(acme).toContain("Rival Rocket");
    expect(acme).not.toMatch(/Alice Chen/);
  });
});
