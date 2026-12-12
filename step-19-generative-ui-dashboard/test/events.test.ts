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

import { createServer } from "../src/index.js";

function ctx() {
  return { orgId: "org-1", userId: "user-1", role: "admin", tier: "shared" } as any;
}

function fakeKV() {
  const store = new Map<string, string>();
  return {
    store,
    kv: {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string) => { store.set(k, v); },
      delete: async (k: string) => { store.delete(k); },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockImplementation(async () => ({ rows: [] }));
});

describe("events", () => {
  it("list_recent_events returns the company's stored events", async () => {
    const { kv } = fakeKV();
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SETTINGS: kv };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["list_recent_events"];
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes("FROM events")) {
        return { rows: [{ event_id: "e1", type: "order.created", payload: { orderId: "o1" }, created_at: "2025-01-01" }] };
      }
      return { rows: [] };
    });

    const res = await tool.handler({});

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent.count).toBe(1);
    expect(res.structuredContent.events[0].type).toBe("order.created");
  });

  it("subscribe_events stores a per-company preference read back by get_event_subscription", async () => {
    const { kv, store } = fakeKV();
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SETTINGS: kv };
    const server = createServer(env, ctx());

    const before = await (server as any)._registeredTools["get_event_subscription"].handler({});
    expect(before.structuredContent.enabled).toBe(false);

    await (server as any)._registeredTools["subscribe_events"].handler({ enabled: true });

    const keys = [...store.keys()];
    expect(keys.some((k) => k.startsWith("org:org-1:"))).toBe(true);

    const after = await (server as any)._registeredTools["get_event_subscription"].handler({});
    expect(after.structuredContent.enabled).toBe(true);
  });
});
