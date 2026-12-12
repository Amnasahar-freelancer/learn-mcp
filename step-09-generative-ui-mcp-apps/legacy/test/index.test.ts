import { describe, expect, it, vi, beforeEach } from "vitest";
import { resolveTenant, tenantKey, tenantObjectName, makeEnvelope, type TenantContext } from "../src/tenant.js";

// Top-level mocks (vi.mock is hoisted; mockQuery must be defined at top level too)
const mockQuery = vi.fn();
const mockConnect = vi.fn();
const mockEnd = vi.fn().mockResolvedValue(undefined);

vi.mock("pg", () => ({
  Client: class {
    query = mockQuery;
    connect = mockConnect;
    end = mockEnd;
  },
}));

// Mock D1 database
const mockPrepare = vi.fn();
const mockDb = {
  prepare: mockPrepare,
} as any;

const baseAuth = {
  userId: "user-1",
  orgId: "org-1",
  role: "member" as const,
  email: "a@example.com",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Tenant module", () => {
  it("resolves tenant context from auth + D1 tier lookup", async () => {
    mockPrepare.mockImplementationOnce(() => ({
      bind: () => ({ first: async () => ({ tier: "shared" }) }),
    }));
    mockPrepare.mockImplementationOnce(() => ({
      bind: () => ({ first: async () => ({ role: "member" }) }),
    }));

    const ctx = await resolveTenant(baseAuth, mockDb);
    expect(ctx).toBeDefined();
    expect(ctx?.orgId).toBe("org-1");
    expect(ctx?.tier).toBe("shared");
    expect(ctx?.role).toBe("member");
  });

  it("fails closed when tenant not found", async () => {
    mockPrepare.mockImplementation(() => ({
      bind: () => ({ first: async () => null }),
    }));
    const ctx = await resolveTenant(baseAuth, mockDb);
    expect(ctx).toBeNull();
  });

  it("builds tenant-scoped KV keys", () => {
    const ctx: TenantContext = { orgId: "org-42", userId: "user-1", role: "member", tier: "shared" };
    expect(tenantKey(ctx, "settings")).toBe("org:org-42:settings");
    expect(tenantKey(ctx, "config", "theme")).toBe("org:org-42:config:theme");
  });

  it("builds Durable Object names", () => {
    const ctx: TenantContext = { orgId: "org-42", userId: "user-1", role: "member", tier: "shared" };
    expect(tenantObjectName(ctx, "draft", "order-1")).toBe("org:org-42:draft:order-1");
  });

  it("creates tenant envelope", () => {
    const ctx: TenantContext = { orgId: "org-42", userId: "user-1", role: "member", tier: "shared" };
    const env = makeEnvelope(ctx, "req-123");
    expect(env.orgId).toBe("org-42");
    expect(env.userId).toBe("user-1");
    expect(env.requestId).toBe("req-123");
  });
});

describe("MCP Apps widgets", () => {
  function setQueryResults(results: Record<string, { rows: unknown[]; rowCount?: number }>) {
    mockQuery.mockImplementation(async (_text: string, _params?: unknown[]) => {
      const lower = _text.toLowerCase();
      if (lower.includes("information_schema.tables")) {
        return { rows: [{ table_name: "customers" }] };
      }
      if (lower.includes("information_schema.columns")) {
        return { rows: [{ column_name: "order_id", data_type: "text", is_nullable: "NO", column_default: null }] };
      }
      if (lower.includes("information_schema.key_column_usage")) {
        return { rows: [{ column_name: "order_id" }] };
      }
      if (lower.includes("begin") || lower.includes("commit") || lower.includes("rollback") || lower.includes("set_config")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    });
  }

  const env = {
    DB: {
      prepare: () => {
        throw new Error("no d1 in unit test");
      },
    } as any,
    BETTER_AUTH_SECRET: "test-secret",
    DATABASE_URL: "postgresql://user:pass@localhost/db",
    HYPERDRIVE: { connectionString: "postgresql://user:pass@localhost/db" },
  } as any;

  function makeAuth(orgId: string = "org-1", role: "admin" | "member" = "member") {
    return { userId: "user-1", orgId, role, email: "a@example.com" };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    setQueryResults({});
  });

  it("ui://orders-table resource returns HTML", async () => {
    const { createServer } = await import("../src/index.js");
    const server = createServer(env, makeAuth("org-1", "member"));
    const resources = (server as any)._registeredResources;
    // Resource may be keyed by name or URI
    const ordersTable = resources["orders-table"] ?? resources["ui://orders-table"];
    expect(ordersTable).toBeDefined();
    const result = await ordersTable.handler();
    expect(result.contents[0].mimeType).toBe("text/html");
    expect(result.contents[0].text).toContain("Orders Table Widget");
  });

  it("ui://sales-chart resource returns HTML", async () => {
    const { createServer } = await import("../src/index.js");
    const server = createServer(env, makeAuth("org-1", "member"));
    const resources = (server as any)._registeredResources;
    const salesChart = resources["sales-chart"] ?? resources["ui://sales-chart"];
    expect(salesChart).toBeDefined();
    const result = await salesChart.handler();
    expect(result.contents[0].mimeType).toBe("text/html");
    expect(result.contents[0].text).toContain("Sales Chart Widget");
  });

  it("ui://order-form resource returns HTML", async () => {
    const { createServer } = await import("../src/index.js");
    const server = createServer(env, makeAuth("org-1", "member"));
    const resources = (server as any)._registeredResources;
    const orderForm = resources["order-form"] ?? resources["ui://order-form"];
    expect(orderForm).toBeDefined();
    const result = await orderForm.handler();
    expect(result.contents[0].mimeType).toBe("text/html");
    expect(result.contents[0].text).toContain("Order Form Widget");
  });

  it("list_orders tool carries ui://orders-table pointer", async () => {
    const { createServer } = await import("../src/index.js");
    mockQuery.mockImplementation(async (_text: string) => {
      const lower = _text.toLowerCase();
      if (lower.includes("select o.order_id")) {
        return { rows: [{ order_id: "ORD-001", order_date: "2025-01-15", customer_name: "Alice Chen", total: "150.00" }] };
      }
      return { rows: [] };
    });

    const server = createServer(env, makeAuth("org-1", "member"));
    const tool = (server as any)._registeredTools["list_orders"];
    const res = await tool.handler({});

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.ui).toBe("ui://orders-table");
  });

  it("get_sales_summary tool carries ui://sales-chart pointer", async () => {
    const { createServer } = await import("../src/index.js");
    mockQuery.mockImplementation(async (_text: string) => {
      if (_text.toLowerCase().includes("sum(oi.quantity * oi.unit_price)")) {
        return { rows: [{ period: "2025-01", total: "150.00" }] };
      }
      return { rows: [] };
    });

    const server = createServer(env, makeAuth("org-1", "member"));
    const tool = (server as any)._registeredTools["get_sales_summary"];
    const res = await tool.handler({ by: "month" });

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.ui).toBe("ui://sales-chart");
  });

  it("create_order tool carries ui://order-form pointer", async () => {
    const { createServer } = await import("../src/index.js");
    mockQuery.mockImplementation(async (_text: string) => {
      const lower = _text.toLowerCase();
      if (lower.includes("select 1 from customers where customer_id = $1")) {
        return { rows: [{ 1: 1 }] };
      }
      if (lower.includes("insert into orders")) {
        return { rows: [], rowCount: 1 };
      }
      if (lower.includes("select catalog_price from products")) {
        return { rows: [{ catalog_price: "25.00" }] };
      }
      if (lower.includes("insert into order_items")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    });

    const server = createServer(env, makeAuth("org-1", "member"));
    const tool = (server as any)._registeredTools["create_order"];
    const res = await tool.handler({ customer_id: "cust-1", items: [{ product_id: "prod-1", quantity: 2 }] });

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.ui).toBe("ui://order-form");
  });
});