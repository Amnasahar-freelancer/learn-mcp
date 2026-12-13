import { describe, expect, it } from "vitest";
import { buildToolLog } from "../src/observability.js";

describe("structured tool logs", () => {
  it("records the tool, tenant, outcome and duration", () => {
    const log = buildToolLog({ tool: "create_order", orgId: "org-1", userId: "user-1", ok: true, durationMs: 42 });
    expect(log.event).toBe("tool_call");
    expect(log.tool).toBe("create_order");
    expect(log.orgId).toBe("org-1");
    expect(log.ok).toBe(true);
    expect(log.durationMs).toBe(42);
  });

  it("redacts secrets in error text before logging", () => {
    const log = buildToolLog({ tool: "create_order", ok: false, durationMs: 5, error: "connect failed: postgresql://user:pass@host/db token=abc123" });
    const text = JSON.stringify(log);
    expect(text).not.toContain("pass@host");
    expect(text).toContain("<redacted>");
  });
});
