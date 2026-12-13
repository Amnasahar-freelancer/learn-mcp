import { describe, expect, it } from "vitest";
import { userStateObjectName } from "../src/user-state-client.js";
import type { TenantContext } from "../src/tenant.js";

function ctx(orgId: string, userId: string): TenantContext {
  return { orgId, userId, role: "member", tier: "shared" };
}

describe("UserState object naming and tenant isolation", () => {
  it("names the object from the company and user, not from tool input", () => {
    expect(userStateObjectName(ctx("org-1", "user-1"))).toBe("org:org-1:user:user-1");
  });

  it("never shares an object between two companies that reuse a user ID", () => {
    const a = userStateObjectName(ctx("org-a", "user-1"));
    const b = userStateObjectName(ctx("org-b", "user-1"));
    expect(a).not.toBe(b);
    expect(a.startsWith("org:org-a:")).toBe(true);
    expect(b.startsWith("org:org-b:")).toBe(true);
  });

  it("never shares an object between two users in the same company", () => {
    const a = userStateObjectName(ctx("org-1", "user-1"));
    const b = userStateObjectName(ctx("org-1", "user-2"));
    expect(a).not.toBe(b);
  });
});
