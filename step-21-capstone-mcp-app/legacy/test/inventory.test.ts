import { describe, expect, it, vi, beforeEach } from "vitest";

const mockQuery = vi.fn();
const mockConnect = vi.fn(async () => undefined);
const mockEnd = vi.fn(async () => undefined);

vi.mock("pg", () => ({
  Client: class {
    query = mockQuery;
    connect = mockConnect;
    end = mockEnd;
  },
}));

import { stockStatus, suggestReorderQty, lineTotal, validatePoLines } from "../src/inventory.js";
import { createServer } from "../src/index.js";

function ctx(role = "admin") {
  return { orgId: "org-1", userId: "user-1", role, tier: "shared" } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockImplementation(async () => ({ rows: [] }));
});

describe("inventory math", () => {
  it("classifies stock", () => {
    expect(stockStatus(0, 5)).toBe("out");
    expect(stockStatus(5, 5)).toBe("low");
    expect(stockStatus(6, 5)).toBe("ok");
  });
  it("suggests a reorder quantity", () => {
    expect(suggestReorderQty(2, 5)).toBe(8);
    expect(suggestReorderQty(10, 5)).toBe(0);
  });
  it("totals a line", () => {
    expect(lineTotal(3, 2.5)).toBe(7.5);
  });
});

describe("validatePoLines", () => {
  it("rejects empty, bad quantity and duplicates", () => {
    expect(validatePoLines([])).toEqual({ ok: false, error: "empty" });
    expect(validatePoLines([{ product_id: "p1", quantity: 0 }])).toEqual({ ok: false, error: "bad_quantity" });
    expect(validatePoLines([{ product_id: "p1", quantity: 1 }, { product_id: "p1", quantity: 2 }])).toEqual({ ok: false, error: "duplicate_product" });
  });
  it("accepts good lines", () => {
    expect(validatePoLines([{ product_id: "p1", quantity: 2 }])).toEqual({ ok: true });
  });
});

describe("inventory tools", () => {
  it("list_products returns status and scopes to the company", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    mockQuery.mockImplementation(async () => ({ rows: [{ product_id: "p1", name: "Widget", catalog_price: "5", on_hand: "2", reorder_point: "5" }] }));
    const res = await (server as any)._registeredTools["list_products"].handler({});
    expect(res.structuredContent.products[0].status).toBe("low");
    expect(res.structuredContent.ui).toBe("ui://stock-table");
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes("current_setting('app.tenant_id', true)"))).toBe(true);
  });

  it("get_stock_level reports not found for another company's product", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    const res = await (server as any)._registeredTools["get_stock_level"].handler({ product_id: "p9" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("not_found");
  });

  it("low_stock_report adds a suggested reorder quantity", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    mockQuery.mockImplementation(async () => ({ rows: [{ product_id: "p1", name: "Widget", on_hand: "1", reorder_point: "5" }] }));
    const res = await (server as any)._registeredTools["low_stock_report"].handler({});
    expect(res.structuredContent.rows[0].suggestedReorder).toBe(9);
  });

  it("inventory_overview returns numeric KPIs", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    mockQuery.mockImplementation(async () => ({ rows: [{ product_count: 3, stock_value: "123.45", low_count: 1, out_count: 0 }] }));
    const res = await (server as any)._registeredTools["inventory_overview"].handler({});
    expect(res.structuredContent.productCount).toBe(3);
    expect(res.structuredContent.stockValue).toBe(123.45);
    expect(res.structuredContent.ui).toBe("ui://inventory-kpi");
  });

  it("a non-admin cannot create a purchase order", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx("member"));
    const res = await (server as any)._registeredTools["create_purchase_order"].handler({ supplier_id: "s1", lines: [{ product_id: "p1", quantity: 1 }] });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("forbidden");
  });

  it("create_purchase_order rejects an unknown supplier", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    mockQuery.mockImplementation(async () => ({ rows: [] }));
    const res = await (server as any)._registeredTools["create_purchase_order"].handler({ supplier_id: "s1", lines: [{ product_id: "p1", quantity: 1 }] });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("supplier_not_found");
  });

  it("create_purchase_order creates a draft with a computed total", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    mockQuery.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes("FROM suppliers")) return { rows: [{}] };
      if (s.includes("FROM products")) return { rows: [{ catalog_price: "10" }] };
      return { rows: [] };
    });
    const res = await (server as any)._registeredTools["create_purchase_order"].handler({ supplier_id: "s1", lines: [{ product_id: "p1", quantity: 2 }] });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent.status).toBe("draft");
    expect(res.structuredContent.lineCount).toBe(1);
    expect(res.structuredContent.total).toBe(20);
  });

  it("adjust_stock refuses a change below zero", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    mockQuery.mockImplementation(async () => ({ rows: [{ on_hand: 5, reorder_point: 2 }] }));
    const res = await (server as any)._registeredTools["adjust_stock"].handler({ product_id: "p1", delta: -10, reason: "shrinkage" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("insufficient_stock");
  });
});
