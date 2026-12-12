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

import { createServer, chooseDashboard } from "../src/index.js";

function ctx() {
  return { orgId: "org-1", userId: "user-1", role: "admin", tier: "shared" } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockImplementation(async () => ({ rows: [] }));
});

describe("chooseDashboard (intent to screen)", () => {
  it("maps customer intent to the customers dashboard", () => {
    expect(chooseDashboard("Show my top customers")).toBe("customers");
    expect(chooseDashboard("which clients spend the most")).toBe("customers");
  });
  it("maps order intent to the orders dashboard", () => {
    expect(chooseDashboard("show recent orders")).toBe("orders");
    expect(chooseDashboard("my latest purchases")).toBe("orders");
  });
  it("falls back to the sales dashboard", () => {
    expect(chooseDashboard("how are sales trending by month")).toBe("sales");
    expect(chooseDashboard("give me an overview")).toBe("sales");
  });
});

describe("open_dashboard", () => {
  it("returns the chosen dashboard widget and this company's rows", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["open_dashboard"];
    mockQuery.mockImplementation(async () => ({ rows: [{ customer_name: "Acme", total: 500 }] }));

    const res = await tool.handler({ intent: "top customers" });

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent.dashboard).toBe("customers");
    expect(res.structuredContent.ui).toBe("ui://sales-dashboard");
    expect(res.structuredContent.orgId).toBe("org-1");
    expect(res.structuredContent.rows[0].total).toBe(500);
  });

  it("scopes the query to the caller's company", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["open_dashboard"];
    await tool.handler({ intent: "recent orders" });
    const sqls = mockQuery.mock.calls.map((c) => String(c[0]));
    const select = sqls.find((s) => s.includes("FROM orders")) || "";
    expect(select).toContain("current_setting('app.tenant_id', true)");
  });
});
