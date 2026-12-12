import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  checkRateLimit,
  emptyDraft,
  mergeDraftItem,
  type Draft,
  type RateState,
} from "../src/user-state-core.js";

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

import { createServer } from "../src/index.js";
import type { TenantContext } from "../src/tenant.js";

/**
 * A fake Durable Object namespace that implements the same JSON command
 * protocol as the real UserState object, keeping one independent state per
 * object name. This lets the tools be tested end to end in plain Node.
 */
function makeFakeUserState() {
  const states = new Map<string, { draft: Draft | null; rate?: RateState }>();

  const namespace = {
    get: (name: string) => ({
      fetch: async (_input: string, init?: RequestInit): Promise<Response> => {
        const cmd = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>;
        const s = states.get(name) ?? { draft: null };
        states.set(name, s);
        const now = Date.now();
        const reply = (body: unknown) =>
          new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

        switch (cmd.op) {
          case "getDraft":
            return reply({ draft: s.draft });
          case "addItem":
            s.draft = mergeDraftItem(s.draft ?? emptyDraft(now), cmd.item, now);
            return reply({ draft: s.draft });
          case "setCustomer":
            s.draft = { ...(s.draft ?? emptyDraft(now)), customer_id: cmd.customerId, updatedAt: now };
            return reply({ draft: s.draft });
          case "clearDraft":
            s.draft = null;
            return reply({ cleared: true });
          case "takeDraft":
            return reply({ draft: s.draft });
          case "checkRateLimit": {
            const d = checkRateLimit(s.rate, now);
            s.rate = d.state;
            return reply(d);
          }
          default:
            return new Response(JSON.stringify({ error: "unknown_op" }), { status: 400 });
        }
      },
    }),
  };

  return { namespace, states };
}

const ctx: TenantContext = { orgId: "org-1", userId: "user-1", role: "member", tier: "shared" };

function makeEnv(userState: ReturnType<typeof makeFakeUserState>["namespace"]) {
  return {
    DB: {} as any,
    SETTINGS: { get: async () => null, put: async () => {}, delete: async () => {} } as any,
    DATABASE_URL: "postgresql://user:pass@localhost/db",
    USER_STATE: userState as any,
  } as any;
}

function setPgResults() {
  mockQuery.mockImplementation(async (text: string): Promise<{ rows: Record<string, unknown>[]; rowCount?: number }> => {
    const lower = text.toLowerCase();
    if (lower.includes("select 1 from customers where customer_id = $1")) return { rows: [{ 1: 1 }] };
    if (lower.includes("select catalog_price from products")) return { rows: [{ catalog_price: "25.00" }] };
    if (lower.includes("insert into orders")) return { rows: [], rowCount: 1 };
    if (lower.includes("insert into order_items")) return { rows: [], rowCount: 1 };
    if (lower.includes("select set_config")) return { rows: [{ set_config: "org-1" }] };
    if (lower.includes("begin") || lower.includes("commit") || lower.includes("rollback")) return { rows: [], rowCount: 1 };
    return { rows: [] };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  setPgResults();
});

describe("Draft order tools", () => {
  it("builds a draft across calls and submits it, then clears it", async () => {
    const { namespace } = makeFakeUserState();
    const server = createServer(makeEnv(namespace), ctx) as any;

    const added = await server._registeredTools["add_to_draft"].handler({
      customer_id: "c1",
      product_id: "p1",
      quantity: 2,
    });
    expect(added.isError).toBeUndefined();

    const draft = await server._registeredTools["view_draft"].handler({});
    expect(draft.structuredContent.draft.items).toEqual([{ product_id: "p1", quantity: 2 }]);

    const submitted = await server._registeredTools["submit_draft"].handler({});
    expect(submitted.isError).toBeUndefined();
    expect(submitted.structuredContent.orderId).toBeTruthy();

    const after = await server._registeredTools["view_draft"].handler({});
    expect(after.structuredContent.isEmpty).toBe(true);
  });

  it("refuses to submit an incomplete draft and keeps it", async () => {
    const { namespace } = makeFakeUserState();
    const server = createServer(makeEnv(namespace), ctx) as any;

    await server._registeredTools["add_to_draft"].handler({ product_id: "p1", quantity: 1 });
    const res = await server._registeredTools["submit_draft"].handler({});
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("draft_incomplete");

    const draft = await server._registeredTools["view_draft"].handler({});
    expect(draft.structuredContent.isEmpty).toBe(false);
  });

  it("enforces 20 write calls per user per minute through the object", async () => {
    const { namespace } = makeFakeUserState();
    const server = createServer(makeEnv(namespace), ctx) as any;

    for (let i = 0; i < 20; i++) {
      const r = await server._registeredTools["add_to_draft"].handler({ product_id: `p${i}`, quantity: 1 });
      expect(r.isError).toBeUndefined();
    }

    const blocked = await server._registeredTools["add_to_draft"].handler({ product_id: "overflow", quantity: 1 });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent.error).toBe("RATE_LIMITED");
    expect(blocked.structuredContent.retryAfterSeconds).toBeGreaterThan(0);

    // The rejected call did not touch the draft.
    const draft = await server._registeredTools["view_draft"].handler({});
    expect(draft.structuredContent.draft.items).toHaveLength(20);
  });

  it("keeps each company's drafts in a separate object", async () => {
    const { namespace, states } = makeFakeUserState();

    const orgA = createServer(makeEnv(namespace), { ...ctx, orgId: "org-a" }) as any;
    await orgA._registeredTools["add_to_draft"].handler({ product_id: "p1", quantity: 3 });

    const orgB = createServer(makeEnv(namespace), { ...ctx, orgId: "org-b" }) as any;
    const bDraft = await orgB._registeredTools["view_draft"].handler({});

    expect(bDraft.structuredContent.isEmpty).toBe(true);
    expect(states.size).toBe(2);
    expect(states.has("org:org-a:user:user-1")).toBe(true);
    expect(states.has("org:org-b:user:user-1")).toBe(true);
  });
});
