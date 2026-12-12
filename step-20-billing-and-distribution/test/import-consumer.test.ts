import { describe, expect, it, vi, beforeEach } from "vitest";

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

import { processImportBatch } from "../src/index.js";

function makeEnv(opts: { member: { role: string } | null }) {
  return {
    DB: {
      prepare: (query: string) => {
        const lower = query.toLowerCase();
        return {
          bind: () => ({
            first: async () => {
              if (lower.includes("from tenants")) return { tier: "shared" };
              if (lower.includes("from member")) return opts.member;
              return null;
            },
            all: async () => ({ results: [] }),
            run: async () => ({}),
          }),
        };
      },
    },
    DATABASE_URL: "postgresql://user:pass@localhost/db",
  } as any;
}

function makeBatch(importId = "imp-1") {
  return {
    queue: "learn-mcp-step-12-order-imports",
    messages: [
      {
        body: {
          type: "order-import",
          envelope: { orgId: "org-1", userId: "user-1", requestId: importId },
          importId,
          rows: [
            { rowNumber: 1, customer_id: "c1", product_id: "p1", quantity: 2, order_date: "2025-01-15" },
          ],
        },
      },
    ],
  } as any;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("order import queue consumer", () => {
  it("does not create a duplicate order when the same batch is delivered twice", async () => {
    let rowExists = false;
    let ordersInserted = 0;

    mockQuery.mockImplementation(async (text: string): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }> => {
      const lower = text.toLowerCase();
      if (lower.includes("select status from import_rows")) {
        return { rows: rowExists ? [{ status: "done" }] : [] };
      }
      if (lower.includes("select user_id, status from imports")) {
        return { rows: [{ user_id: "user-1", status: "queued" }] };
      }
      if (lower.includes("select 1 from customers")) return { rows: [{ 1: 1 }] };
      if (lower.includes("select catalog_price from products")) return { rows: [{ catalog_price: "10.00" }] };
      if (lower.includes("insert into orders")) {
        ordersInserted++;
        return { rows: [{ order_id: "x" }] };
      }
      if (lower.includes("insert into order_items")) return { rows: [], rowCount: 1 };
      if (lower.includes("insert into import_rows")) {
        rowExists = true;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [] };
    });

    const env = makeEnv({ member: { role: "member" } });
    await processImportBatch(makeBatch(), env);
    await processImportBatch(makeBatch(), env);

    expect(ordersInserted).toBe(1);
  });

  it("refuses the remaining batch when the user was removed mid-import", async () => {
    const env = makeEnv({ member: null });
    await processImportBatch(makeBatch(), env);

    const refused = mockQuery.mock.calls.some(([sql]) =>
      String(sql).toLowerCase().includes("status = 'refused'"),
    );
    expect(refused).toBe(true);
    // No order was written for a removed user.
    const wroteOrder = mockQuery.mock.calls.some(([sql]) =>
      String(sql).toLowerCase().includes("insert into orders"),
    );
    expect(wroteOrder).toBe(false);
  });
});
