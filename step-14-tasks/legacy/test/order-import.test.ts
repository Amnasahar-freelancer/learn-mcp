import { describe, expect, it } from "vitest";
import {
  IMPORT_BATCH_SIZE,
  IMPORT_MAX_CHARS,
  buildImportBatches,
  importOrderId,
  parseOrderCsv,
} from "../src/order-import.js";
import { makeEnvelope, type TenantContext } from "../src/tenant.js";

const ctx: TenantContext = { orgId: "org-1", userId: "user-1", role: "member", tier: "shared" };

const HEADER = "customer_id,product_id,quantity,order_date";

describe("parseOrderCsv", () => {
  it("parses valid rows and reports their row numbers", () => {
    const result = parseOrderCsv(`${HEADER}\nc1,p1,2,2025-01-15\nc2,p2,1,2025-02-01`);
    expect(result.ok).toBe(true);
    expect(result.rows).toEqual([
      { rowNumber: 1, customer_id: "c1", product_id: "p1", quantity: 2, order_date: "2025-01-15" },
      { rowNumber: 2, customer_id: "c2", product_id: "p2", quantity: 1, order_date: "2025-02-01" },
    ]);
    expect(result.errors).toHaveLength(0);
  });

  it("rejects an unexpected header", () => {
    const result = parseOrderCsv(`name,qty\nA,1`);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/header/i);
  });

  it("keeps valid rows and records a reason for each bad row", () => {
    const csv = `${HEADER}\nc1,p1,2,2025-01-15\nc2,p2,zero,2025-02-01\nc3,p3,1,not-a-date\n,d,1,2025-02-02`;
    const result = parseOrderCsv(csv);
    expect(result.ok).toBe(true);
    expect(result.rows).toHaveLength(1);
    expect(result.errors).toHaveLength(3);
    expect(result.errors.map((e) => e.rowNumber)).toEqual([2, 3, 4]);
  });

  it("rejects CSV text over the size limit", () => {
    const result = parseOrderCsv(`${HEADER}\n` + "x".repeat(IMPORT_MAX_CHARS));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/too large/i);
  });
});

describe("buildImportBatches", () => {
  it("splits rows into batches of at most 50 with the tenant envelope", () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      rowNumber: i + 1,
      customer_id: "c",
      product_id: "p",
      quantity: 1,
      order_date: "2025-01-01",
    }));
    const envelope = makeEnvelope(ctx, "import-1");
    const messages = buildImportBatches("import-1", envelope, rows);

    expect(messages).toHaveLength(3);
    expect(messages[0].rows).toHaveLength(IMPORT_BATCH_SIZE);
    expect(messages[2].rows).toHaveLength(20);
    for (const m of messages) {
      expect(m.type).toBe("order-import");
      expect(m.envelope.orgId).toBe("org-1");
      expect(m.envelope.userId).toBe("user-1");
      expect(m.importId).toBe("import-1");
    }
  });
});

describe("importOrderId", () => {
  it("is deterministic and unique per row, so retries are idempotent", () => {
    expect(importOrderId("imp", 1)).toBe(importOrderId("imp", 1));
    expect(importOrderId("imp", 1)).not.toBe(importOrderId("imp", 2));
    expect(importOrderId("imp", 1)).toContain("imp");
  });
});
