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

describe("Skills over MCP", () => {
  function setQueryResults(results: Record<string, { rows: unknown[]; rowCount?: number }>) {
    mockQuery.mockImplementation(async (_text: string, _params?: unknown[]) => {
      const lower = _text.toLowerCase();
      if (lower.includes("playbook_version")) {
        return results.playbook_version ?? { rows: [] };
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

  it("list_company_skills returns shared skill plus company playbook when playbook exists", async () => {
    const { createServer } = await import("../src/index.js");
    setQueryResults({
      playbook_version: { rows: [{ playbook_version: 3 }] },
    });

    const server = createServer(env, makeAuth("org-1", "member"));
    const tool = (server as any)._registeredTools["list_company_skills"];
    const res = await tool.handler({});

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.skills.length).toBe(2);
    expect(res.structuredContent?.skills[0].name).toBe("monthly-sales-review");
    expect(res.structuredContent?.skills[1].name).toBe("company-playbook");
    expect(res.structuredContent?.cacheScope).toBe("private");
  });

  it("list_company_skills returns only shared skill when no playbook exists", async () => {
    const { createServer } = await import("../src/index.js");
    setQueryResults({
      playbook_version: { rows: [] },
    });

    const server = createServer(env, makeAuth("org-1", "member"));
    const tool = (server as any)._registeredTools["list_company_skills"];
    const res = await tool.handler({});

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.skills.length).toBe(1);
    expect(res.structuredContent?.skills[0].name).toBe("monthly-sales-review");
  });

  it("list_company_skills is scoped to the caller's company (orgId in query)", async () => {
    const { createServer } = await import("../src/index.js");
    const server = createServer(env, makeAuth("org-42", "member"));
    const tool = (server as any)._registeredTools["list_company_skills"];
    await tool.handler({});

    const allSql = mockQuery.mock.calls.map((c: any) => String(c[0]).toLowerCase());
    expect(allSql.some((s: string) => s.includes("playbook_version") && s.includes("$1"))).toBe(true);
    expect(mockQuery.mock.calls.some((c: any) => c[1]?.includes("org-42"))).toBe(true);
  });

  it("update_company_playbook is admin-only", async () => {
    const { createServer } = await import("../src/index.js");
    const server = createServer(env, makeAuth("org-1", "member"));
    const tool = (server as any)._registeredTools["update_company_playbook"];
    const res = await tool.handler({ targets: "Q1: $100k", terms: "Net-30", signoff: "Director approval" });

    expect(res.isError).toBe(true);
    expect(res.structuredContent?.error).toContain("forbidden");
  });

  it("update_company_playbook bumps version and stores settings", async () => {
    const { createServer } = await import("../src/index.js");
    const server = createServer(env, makeAuth("org-1", "admin"));
    const tool = (server as any)._registeredTools["update_company_playbook"];
    const res = await tool.handler({ targets: "Q1: $100k", terms: "Net-30", signoff: "Director approval" });

    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("version bumped");
    const allSql = mockQuery.mock.calls.map((c: any) => String(c[0]).toLowerCase());
    expect(allSql.some((s: string) => s.includes("playbook_version = playbook_version + 1"))).toBe(true);
    expect(allSql.some((s: string) => s.includes("$4"))).toBe(true);
  });
});