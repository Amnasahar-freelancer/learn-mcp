import { describe, expect, it, vi, beforeEach } from "vitest";
import { resolveTenant, tenantKey, tenantObjectName, makeEnvelope, type TenantContext } from "../src/tenant.js";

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
