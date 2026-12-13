// The widgets themselves, rendered to HTML with react-dom/server (no browser
// needed): each state a screen can be in, the readers that turn a tool result
// into what the screen shows, the order form's checks, and that text from the
// database is always shown as text, never run as page code (book lesson 20.7).
import * as React from "react";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OrdersTableView, readOrdersPage, type OrderRow } from "../src/OrdersTable.js";
import { SalesChartView, groupLabel, readSummary, type Summary } from "../src/SalesChart.js";
import { MAX_ITEMS, OrderFormView, readFormOptions, readOutcome, validateDraft } from "../src/OrderForm.js";
import { StatusView, count, money, resultText } from "../src/shared.js";
import { DashboardView, readDashboard, type DashboardData } from "../src/Dashboard.js";
import { BarChart, DataTable, KpiRow } from "../src/library.js";
import { StockTableView, readStock } from "../src/StockTable.js";
import { ReorderFormView, orderLines, readGroups } from "../src/ReorderForm.js";
import { PoCardView, readPo } from "../src/PoCard.js";

const html = (node: React.ReactElement) => renderToStaticMarkup(node);
const EVIL = "<img src=x onerror=alert(1)>";

const ORDERS: OrderRow[] = [
  { order_number: "SO-1002", order_date: "2025-06-02", customer: "Alice Chen", customer_email: "alice.chen@example.com", lines: 2, units: 5, total: 1234.5 },
  { order_number: "SO-1001", order_date: "2025-06-01", customer: EVIL, customer_email: "evil@example.com", lines: 1, units: 1, total: 10 },
];

describe("text from the database is shown as text", () => {
  it("the orders table escapes a customer name that is page markup", () => {
    const out = html(<OrdersTableView orders={ORDERS} hasMore={false} />);
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(out).not.toContain("<img");
  });

  it("the sales chart escapes a product name that is page markup", () => {
    const summary: Summary = { groupBy: "product", from: null, to: null, totals: { revenue: 10 }, groups: [{ sku: "X-1", product: EVIL, revenue: 10 }] };
    const out = html(<SalesChartView summary={summary} />);
    expect(out).toContain("&lt;img");
    expect(out).not.toContain("<img");
  });

  it("the order form escapes customer and product names that are page markup", () => {
    const out = html(
      <OrderFormView options={{ customers: [{ name: EVIL, email: "e@x.test" }], products: [{ sku: "P-1", name: EVIL, catalog_price: 5 }] }} />,
    );
    expect(out).toContain("&lt;img");
    expect(out).not.toContain("<img");
  });

  it("no widget source writes HTML from a string", () => {
    const dir = fileURLToPath(new URL("../src/", import.meta.url));
    const files = [...readdirSync(dir).map((f) => dir + f), ...readdirSync(dir + "entries").map((f) => `${dir}entries/${f}`)].filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML\b|outerHTML|insertAdjacentHTML|document\.write/);
    }
  });
});

describe("orders table", () => {
  it("shows one row per order with money and counts formatted", () => {
    const out = html(<OrdersTableView orders={ORDERS} hasMore={false} />);
    expect(out.match(/<tr>/g)).toHaveLength(3); // header + 2 rows
    expect(out).toContain("SO-1002");
    expect(out).toContain("alice.chen@example.com");
    expect(out).toContain("$1,234.50");
    expect(out).toContain("2 orders shown.");
    expect(out).not.toContain("Load more");
  });

  it("offers Load more only when there is another page and a way to fetch it", () => {
    expect(html(<OrdersTableView orders={ORDERS} hasMore onLoadMore={() => {}} />)).toContain("Load more orders");
    expect(html(<OrdersTableView orders={ORDERS} hasMore />)).not.toContain("Load more orders");
    expect(html(<OrdersTableView orders={ORDERS} hasMore loadingMore onLoadMore={() => {}} />)).toMatch(/disabled="">Loading…/);
  });

  it("says so when nothing matches, and shows a load error", () => {
    expect(html(<OrdersTableView orders={[]} hasMore={false} />)).toContain("No orders match these filters.");
    expect(html(<OrdersTableView orders={ORDERS} hasMore={false} loadError="Database busy" />)).toMatch(/role="alert">Database busy/);
  });

  it("reads list_orders' result, and treats anything unexpected as an empty page", () => {
    expect(readOrdersPage({ structuredContent: { orders: ORDERS, hasMore: true, nextCursor: "abc" } })).toEqual({ orders: ORDERS, hasMore: true, nextCursor: "abc" });
    expect(readOrdersPage(null)).toEqual({ orders: [], hasMore: false, nextCursor: null });
    expect(readOrdersPage({ structuredContent: { orders: "nope", hasMore: "yes", nextCursor: 7 } })).toEqual({ orders: [], hasMore: false, nextCursor: null });
  });
});

describe("sales chart", () => {
  const byMonth: Summary = {
    groupBy: "month",
    from: "2025-01-01",
    to: null,
    totals: { orders: 3, units: 9, revenue: 300 },
    groups: [
      { month: "2025-01", revenue: 200 },
      { month: "2025-02", revenue: 100 },
    ],
  };

  it("draws one bar per group, the largest at full width, with totals", () => {
    const out = html(<SalesChartView summary={byMonth} />);
    expect(out).toContain("Sales by month");
    expect(out).toContain("Revenue for 2025-01-01 to today.");
    expect(out).toContain("$300.00");
    expect(out).toContain('style="width:100.0%"');
    expect(out).toContain('style="width:50.0%"');
    expect(out).toContain("2025-02");
  });

  it("offers regrouping with the current group pressed, only when it can call back", () => {
    const out = html(<SalesChartView summary={byMonth} onRegroup={() => {}} />);
    expect(out).toMatch(/aria-pressed="true"[^>]*>Month/);
    expect(out).toMatch(/aria-pressed="false"[^>]*>Product/);
    expect(html(<SalesChartView summary={byMonth} />)).not.toContain("aria-pressed");
  });

  it("labels products with their SKU and customers by name", () => {
    expect(groupLabel("product", { product: "Widget A", sku: "WID-A" })).toBe("Widget A (WID-A)");
    expect(groupLabel("customer", { customer: "Alice Chen" })).toBe("Alice Chen");
    expect(groupLabel("month", { month: "2025-03" })).toBe("2025-03");
  });

  it("reads get_sales_summary's result, with safe defaults", () => {
    expect(readSummary({ structuredContent: { groupBy: "customer", groups: [], totals: { revenue: 1 } } }).groupBy).toBe("customer");
    expect(readSummary(null)).toEqual({ groupBy: "month", from: null, to: null, totals: {}, groups: [] });
    expect(html(<SalesChartView summary={readSummary(null)} />)).toContain("No sales in this period.");
  });
});

describe("order form", () => {
  const options = {
    customers: [{ name: "Alice Chen", email: "alice.chen@example.com" }],
    products: [{ sku: "WID-A", name: "Widget A", catalog_price: 12.5 }],
  };

  it("offers the company's customers and products, with prices", () => {
    const out = html(<OrderFormView options={options} onSubmit={async () => ({ ok: false, message: "" })} />);
    expect(out).toContain('value="alice.chen@example.com"');
    expect(out).toContain('value="WID-A"');
    expect(out).toContain("$12.50");
    expect(out).toMatch(/<button type="submit"[^>]*>Create order/);
  });

  it("cannot be submitted without a way to call create_order", () => {
    expect(html(<OrderFormView options={options} />)).toMatch(/<button type="submit" disabled="">/);
  });

  it("says why no order can be created when the company has no customers or products", () => {
    expect(html(<OrderFormView options={{ customers: [], products: options.products }} />)).toContain("no customers yet");
    expect(html(<OrderFormView options={{ customers: options.customers, products: [] }} />)).toContain("no products yet");
  });

  it("checks the draft the same way the server does", () => {
    const ok = { customer_email: "a@x.test", items: [{ sku: "WID-A", quantity: 2 }] };
    expect(validateDraft(ok)).toBeNull();
    expect(validateDraft({ ...ok, customer_email: "" })).toMatch(/customer/);
    expect(validateDraft({ ...ok, items: [] })).toMatch(/at least one/);
    expect(validateDraft({ ...ok, items: [{ sku: "", quantity: 1 }] })).toMatch(/Choose a product/);
    expect(validateDraft({ ...ok, items: [{ sku: "A", quantity: 1 }, { sku: "A", quantity: 2 }] })).toMatch(/only once/);
    expect(validateDraft({ ...ok, items: [{ sku: "A", quantity: 0 }] })).toMatch(/1 to 1000/);
    expect(validateDraft({ ...ok, items: [{ sku: "A", quantity: 1.5 }] })).toMatch(/whole numbers/);
    expect(validateDraft({ ...ok, items: Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({ sku: `S${i}`, quantity: 1 })) })).toMatch(/at most 20/);
  });

  it("reads create_order's answer: the new order, or the server's error", () => {
    expect(readOutcome({ structuredContent: { orderNumber: "SO-9", customer: "Alice Chen", total: 25 } })).toEqual({
      ok: true,
      orderNumber: "SO-9",
      message: "Created order SO-9 for Alice Chen, total $25.00.",
    });
    expect(readOutcome({ isError: true, content: [{ type: "text", text: "These SKUs are not in your catalog: X." }] })).toEqual({
      ok: false,
      message: "These SKUs are not in your catalog: X.",
    });
  });

  it("reads open_order_form's result, with safe defaults", () => {
    expect(readFormOptions({ structuredContent: options })).toEqual(options);
    expect(readFormOptions(null)).toEqual({ customers: [], products: [] });
  });
});

describe("shared states", () => {
  it("shows loading, connection errors, tool errors and 'no sales data yet'", () => {
    expect(html(<StatusView title="Orders" result={null} />)).toContain("Loading…");
    expect(html(<StatusView title="Orders" result={null} connectError={new Error("no host")} />)).toContain("Could not connect to the chat app: no host");
    expect(html(<StatusView title="Orders" result={{ isError: true, content: [{ type: "text", text: "Database busy" }] }} />)).toContain("Database busy");
    expect(html(<StatusView title="Orders" result={{ structuredContent: { hasData: false }, content: [{ type: "text", text: "No sales data yet." }] }} />)).toContain(
      "No sales data yet.",
    );
    expect(StatusView({ title: "Orders", result: { structuredContent: { orders: [] } } })).toBeNull();
  });

  it("formats money and counts, and never shows NaN", () => {
    expect(money(1234.5)).toBe("$1,234.50");
    expect(money("x")).toBe("–");
    expect(count(12345)).toBe("12,345");
    expect(count(undefined)).toBe("–");
    expect(resultText({ content: [{ type: "image" }, { type: "text", text: "hi" }] })).toBe("hi");
    expect(resultText(null)).toBe("");
  });
});

// Step 19: the dashboard and its widget library.
describe("dashboard", () => {
  const DATA: DashboardData = {
    title: "Sales dashboard",
    period: "All time",
    kpis: [{ label: "Revenue", value: 1234.5, format: "money" }, { label: "Orders", value: 7, format: "count" }],
    panels: [
      { id: "top_products", kind: "bars", title: "Top products", subtitle: "All time", rows: [{ label: EVIL, value: 10 }, { label: "Widget", value: 5 }] },
      { id: "recent_orders", kind: "table", title: "Recent orders", subtitle: "Newest first", columns: ["Order", "Date", "Customer", "Total"], rows: [["SO-1", "2025-01-01", EVIL, 12.5]] },
    ],
  };

  it("lays out the KPI row and one card per panel, in order", () => {
    const out = html(<DashboardView data={DATA} />);
    expect(out).toContain("$1,234.50");
    expect(out.indexOf("Top products")).toBeLessThan(out.indexOf("Recent orders"));
    expect(out.match(/<section class="card"/g)).toHaveLength(2);
    expect(out).toContain("$12.50");
  });

  it("shows names from the database as text in bars and tables", () => {
    const out = html(<DashboardView data={DATA} />);
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(out).not.toContain("<img");
  });

  it("the library parts render alone, with empty states", () => {
    expect(html(<BarChart rows={[]} label="x" />)).toContain("No sales in this period.");
    expect(html(<DataTable columns={["A"]} rows={[]} />)).toContain("Nothing to show yet.");
    expect(html(<KpiRow kpis={[{ label: "Units", value: 1200, format: "count" }]} />)).toContain("1,200");
    const bars = html(<BarChart rows={[{ label: "a", value: 10 }, { label: "b", value: 5 }]} label="x" />);
    expect(bars).toContain("width:100.0%");
    expect(bars).toContain("width:50.0%");
  });

  it("readDashboard drops malformed panels and falls back to a title", () => {
    const d = readDashboard({ structuredContent: { kpis: [{ nope: 1 }], panels: [{ kind: "pie", rows: [] }, DATA.panels[0]] } });
    expect(d.title).toBe("Sales dashboard");
    expect(d.kpis).toEqual([]);
    expect(d.panels).toHaveLength(1);
    expect(readDashboard(null).panels).toEqual([]);
  });
});

// Step 21: Stockroom Inventory's screens.
describe("inventory screens", () => {
  const ITEM = { sku: "GAD-A", product: EVIL, on_hand: 0, reorder_point: 20, supplier: EVIL, unit_cost: 24, status: "out" };

  it("the stock table shows names as text, status badges and Load more", () => {
    const out = html(<StockTableView page={{ items: [ITEM], hasMore: true, nextCursor: "x" }} onMore={() => {}} />);
    expect(out).toContain("&lt;img");
    expect(out).not.toContain("<img");
    expect(out).toContain("Out");
    expect(out).toContain("Load more");
    expect(readStock(null).items).toEqual([]);
  });

  it("the reorder form groups by supplier, totals the lines, and sends only quantities above zero", () => {
    const group = { supplier_id: 1, supplier: EVIL, lead_time_days: 5, lines: [{ sku: "GAD-A", product: EVIL, on_hand: 0, reorder_point: 20, quantity: 50, unit_cost: 2 }, { sku: "GAD-B", product: "B", on_hand: 1, reorder_point: 20, quantity: 10, unit_cost: 1 }] };
    const out = html(<ReorderFormView groups={[group]} onSubmit={() => {}} />);
    expect(out).toContain("$110.00");
    expect(out).not.toContain("<img");
    expect(orderLines(group, { "GAD-B": 0 })).toEqual([{ sku: "GAD-A", quantity: 50 }]);
    expect(orderLines(group, { "GAD-A": 0, "GAD-B": 0 })).toBeNull();
    expect(html(<ReorderFormView groups={[]} />)).toContain("no reorder needed");
    expect(readGroups({ structuredContent: { groups: [{ nope: 1 }] } })).toEqual([]);
  });

  it("the PO card shows lines, the total, and Approve only for a draft", () => {
    const po = readPo({ structuredContent: { po_number: "PO-0123456789", status: "draft", supplier: EVIL, notes: EVIL, lines: [{ sku: "GAD-A", product: "Gadget", quantity: 2, unit_cost: 3, line_total: 6 }], total: 6 } })!;
    const draft = html(<PoCardView po={po} onApprove={() => {}} />);
    expect(draft).toContain("Approve");
    expect(draft).toContain("$6.00");
    expect(draft).not.toContain("<img");
    expect(html(<PoCardView po={{ ...po, status: "approved" }} onApprove={() => {}} />)).not.toContain("Approve");
    expect(readPo({ structuredContent: {} })).toBeNull();
  });
});
