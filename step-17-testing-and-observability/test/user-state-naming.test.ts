// Every UserState object is named from the verified company and user, with
// the step 7 tenantObjectName helper, never from tool input.
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant.js";
import { userStateObjectName } from "../src/user-state-client.js";

const ctx = (orgId: string, userId: string) => ({ orgId, userId });

describe("UserState object naming and tenant isolation", () => {
  it("names the object org:<orgId>:user:<userId> through tenantObjectName", () => {
    expect(userStateObjectName(ctx("org-1", "user-1"))).toBe("org:org-1:user:user-1");
    expect(userStateObjectName(ctx("org-1", "user-1"))).toBe(tenantObjectName({ orgId: "org-1" }, "user", "user-1"));
  });

  it("never shares an object between two companies that reuse a user ID", () => {
    const a = userStateObjectName(ctx("org-a", "user-1"));
    const b = userStateObjectName(ctx("org-b", "user-1"));
    expect(a).not.toBe(b);
    expect(a.startsWith("org:org-a:")).toBe(true);
    expect(b.startsWith("org:org-b:")).toBe(true);
  });

  it("never shares an object between two users in the same company", () => {
    expect(userStateObjectName(ctx("org-1", "user-1"))).not.toBe(userStateObjectName(ctx("org-1", "user-2")));
  });
});
