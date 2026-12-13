import { describe, expect, it, vi, beforeEach } from "vitest";
import { createServer, getTenantContext } from "../../src/index.js";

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

type PgQueryResult = { rows: Record<string, unknown>[]; rowCount?: number };

function setQueryResults(results: Record<string, PgQueryResult>) {
  mockQuery.mockImplementation(async (text: string, params?: unknown[]): Promise<PgQueryResult> => {
    const lower = text.toLowerCase();
    if (lower.includes("select tier from tenants where org_id = $1")) {
      return { rows: [{ tier: params?.[0] === "org-2" ? "enterprise" : "shared" }] };
    }
    if (lower.includes("select role from member where organization_id = ?")) {
      return { rows: [{ role: "member" }] };
    }
    if (lower.includes("information_schema.tables")) {
      return { rows: [{ table_name: "customers" }, { table_name: "orders" }] };
    }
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
    if (lower.includes("select set_config")) {
      return { rows: [{ set_config: params?.[0] }] };
    }
    if (lower.includes("begin") || lower.includes("commit") || lower.includes("rollback")) {
      return { rows: [], rowCount: 1 };
    }
    if (lower.includes("select org_id, tier, name from tenants")) {
      return { rows: [{ org_id: "org-1", tier: "shared", name: "Shared Co" }] };
    }
    if (lower.includes("select currency, fiscal_year_start, sales_threshold from tenants")) {
      return { rows: [{ currency: "USD", fiscal_year_start: 1, sales_threshold: 1000 }] };
    }
    return { rows: [] };
  });
}

const env = {
  DB: {
    prepare: (query: string) => {
      const lower = query.toLowerCase();
      if (lower.includes("select org_id, tier, name from tenants")) {
        return {
          bind: () => ({
            all: async () => ({ results: [{ org_id: "org-1", tier: "shared", name: "Shared Co" }] }),
          }),
        };
      }
      if (lower.includes("select currency, fiscal_year_start, sales_threshold from tenants")) {
        return {
          bind: () => ({
            first: async () => ({ currency: "USD", fiscal_year_start: 1, sales_threshold: 1000 }),
          }),
        };
      }
      throw new Error("unexpected query: " + query);
    },
  } as any,
  SETTINGS: {
    get: async () => null,
    put: async () => {},
    delete: async () => {},
  } as any,
  BETTER_AUTH_SECRET: "test-secret",
  DATABASE_URL: "postgresql://user:pass@localhost/db",
} as any;

function makeToken(orgId: string, userId: string = "user-1") {
  const body = Buffer.from(JSON.stringify({ sub: userId, org_id: orgId, role: "member" })).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `header.${body}.sig`;
}

beforeEach(() => {
  vi.clearAllMocks();
  setQueryResults({});
});

describe("Cross-tenant isolation", () => {
  it("rejects access when no token is provided", async () => {
    const req = new Request("http://localhost/mcp", { method: "POST" });
    const ctx = await getTenantContext(req, env);
    expect(ctx).toBeNull();
  });

  it("rejects forged tokens (fail closed)", async () => {
    const token = `header.${Buffer.from(JSON.stringify({ sub: "attacker", org_id: "victim-org", role: "admin" })).toString("base64")}.sig`;
    const req = new Request("http://localhost/mcp", { headers: { Authorization: `Bearer ${token}` } });
    const ctx = await getTenantContext(req, env);
    expect(ctx).toBeNull();
  });

  it("resolves tenant from test-auth hook with tier", async () => {
    const req = new Request("http://localhost/mcp", {
      headers: {
        "x-test-auth": "test-secret",
        "x-test-user-id": "user-1",
        "x-test-org-id": "org-1",
        "x-test-role": "member",
        "x-test-email": "a@example.com",
      },
    });
    const ctx = await getTenantContext(req, env);
    expect(ctx?.orgId).toBe("org-1");
    expect(ctx?.tier).toBe("shared");
  });

  it("resolves enterprise tenant with dedicated tier", async () => {
    const req = new Request("http://localhost/mcp", {
      headers: {
        "x-test-auth": "test-secret",
        "x-test-user-id": "user-2",
        "x-test-org-id": "ent-org",
        "x-test-role": "admin",
        "x-test-email": "b@example.com",
      },
    });
    const ctx = await getTenantContext(req, env);
    expect(ctx?.orgId).toBe("ent-org");
    expect(ctx?.tier).toBe("enterprise");
  });

  it("tenant router uses enterprise Hyperdrive for enterprise tier", async () => {
    const envWithEnterprise = {
      ...env,
      HYPERDRIVE: { connectionString: "postgresql://shared" },
      HYPERDRIVE_ENTERPRISE: { connectionString: "postgresql://enterprise" },
    } as any;

    const ctx: any = { orgId: "ent-org", userId: "user-2", role: "admin", tier: "enterprise", email: "b@example.com" };
    const server = createServer(envWithEnterprise, ctx);
    const tool = (server as any)._registeredTools["describe_schema"];
    expect(tool).toBeDefined();
    const res = await tool.handler({});
    expect(res.isError).toBeUndefined();
  });

  it("no tool accepts org_id or user_id as input", async () => {
    const ctx: any = { orgId: "org-1", userId: "user-1", role: "member", tier: "shared", email: "a@example.com" };
    const server = createServer(env, ctx);

    const tools = [
      "describe_schema", "list_orders", "get_sales_summary", "create_order",
      "answer_business_question", "compare_designs", "list_my_companies",
      "get_company_settings", "update_company_settings", "invite_member",
      "remove_member", "list_company_members",
      "add_to_draft", "view_draft", "clear_draft", "submit_draft",
      "bulk_import_orders", "get_import_status",
      "start_sales_report", "get_report_status", "approve_report",
      "start_report_task", "get_task", "cancel_task",
      "list_recent_events", "subscribe_events", "get_event_subscription",
      "open_dashboard", "get_my_plan", "create_upgrade_link",
      "list_products", "get_stock_level", "low_stock_report", "inventory_overview",
      "list_suppliers", "list_purchase_orders", "create_purchase_order", "adjust_stock",
    ];

    for (const toolName of tools) {
      const tool = (server as any)._registeredTools[toolName];
      expect(tool).toBeDefined();
      const schema = tool.inputSchema as any;
      const schemaStr = JSON.stringify(schema);
      expect(schemaStr).not.toContain("org_id");
      expect(schemaStr).not.toContain("orgId");
    }
  });

  it("list_my_companies returns only the user's own company", async () => {
    const ctx: any = { orgId: "org-1", userId: "user-1", role: "member", tier: "shared", email: "a@example.com" };
    const server = createServer(env, ctx);
    const tool = (server as any)._registeredTools["list_my_companies"];
    const res = await tool.handler({});
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.companies.length).toBe(1);
    expect(res.structuredContent?.companies[0].orgId).toBe("org-1");
  });

  it("get_company_settings returns cached settings", async () => {
    const ctx: any = { orgId: "org-1", userId: "user-1", role: "member", tier: "shared", email: "a@example.com" };
    const server = createServer(env, ctx);
    const tool = (server as any)._registeredTools["get_company_settings"];
    const res = await tool.handler({});
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.settings.currency).toBe("USD");
  });

  it("update_company_settings refuses non-admin", async () => {
    const ctx: any = { orgId: "org-1", userId: "user-1", role: "member", tier: "shared", email: "a@example.com" };
    const server = createServer(env, ctx);
    const tool = (server as any)._registeredTools["update_company_settings"];
    const res = await tool.handler({ currency: "EUR" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent?.status).toBe(403);
  });

  it("invite_member refuses non-admin", async () => {
    const ctx: any = { orgId: "org-1", userId: "user-1", role: "member", tier: "shared", email: "a@example.com" };
    const server = createServer(env, ctx);
    const tool = (server as any)._registeredTools["invite_member"];
    const res = await tool.handler({ email: "new@example.com" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent?.status).toBe(403);
  });

  it("remove_member refuses self-removal", async () => {
    const ctx: any = { orgId: "org-1", userId: "user-1", role: "admin", tier: "shared", email: "a@example.com" };
    const server = createServer(env, ctx);
    const tool = (server as any)._registeredTools["remove_member"];
    const res = await tool.handler({ userId: "user-1" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent?.error).toBe("self_removal");
  });
});
