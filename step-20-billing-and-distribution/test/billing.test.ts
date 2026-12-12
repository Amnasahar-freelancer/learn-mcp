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

import { checkUsageLimit, periodKey, verifyStripeSignature, handleStripeEvent, consumeUsage, PLAN_LIMITS } from "../src/billing.js";
import { createServer } from "../src/index.js";
import serverDefault from "../src/index.js";

function ctx(role = "admin") {
  return { orgId: "org-1", userId: "user-1", role, tier: "shared" } as any;
}

async function sign(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockImplementation(async () => ({ rows: [] }));
});

describe("plans and limits", () => {
  it("allows under the limit and blocks at it", () => {
    expect(checkUsageLimit("free", 99).allowed).toBe(true);
    expect(checkUsageLimit("free", 99).remaining).toBe(1);
    expect(checkUsageLimit("free", 100).allowed).toBe(false);
    expect(checkUsageLimit("free", 100).remaining).toBe(0);
    expect(PLAN_LIMITS.business).toBeGreaterThan(PLAN_LIMITS.pro);
  });
  it("periodKey is YYYY-MM in UTC", () => {
    expect(periodKey(new Date("2026-12-08T23:00:00Z"))).toBe("2026-12");
  });
});

describe("Stripe webhook signatures", () => {
  it("accepts a valid signature and rejects tampering and old timestamps", async () => {
    const secret = "whsec_test";
    const payload = '{"id":"evt_1"}';
    const t = 1_800_000_000;
    const v1 = await sign(secret, `${t}.${payload}`);
    expect(await verifyStripeSignature(payload, `t=${t},v1=${v1}`, secret, 300, t)).toBe(true);
    expect(await verifyStripeSignature(payload + "x", `t=${t},v1=${v1}`, secret, 300, t)).toBe(false);
    expect(await verifyStripeSignature(payload, `t=${t},v1=${v1}`, secret, 300, t + 10_000)).toBe(false);
  });
});

describe("handleStripeEvent idempotency", () => {
  it("ignores a duplicate event id", async () => {
    const client = { query: vi.fn(async () => ({ rows: [] })) };
    const res = await handleStripeEvent(client, { id: "evt_1", type: "checkout.session.completed" });
    expect(res.duplicate).toBe(true);
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it("moves the company to the paid plan on checkout completion", async () => {
    const calls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        calls.push(String(sql));
        if (String(sql).includes("INSERT INTO stripe_events")) return { rows: [{ id: "evt_1" }] };
        return { rows: [] };
      }),
    };
    const res = await handleStripeEvent(client, {
      id: "evt_1", type: "checkout.session.completed",
      data: { object: { customer: "cus_1", metadata: { org_id: "org-1", plan: "pro" } } },
    });
    expect(res.applied).toBe(true);
    expect(calls.some((s) => s.includes("INSERT INTO org_plans"))).toBe(true);
  });
});

describe("consumeUsage is atomic", () => {
  it("returns ok with the new count when the row fits", async () => {
    const client = { query: vi.fn(async () => ({ rows: [{ used: 5 }] })) };
    expect(await consumeUsage(client, "org-1", 100, 1, "2026-12")).toEqual({ ok: true, used: 5 });
  });
  it("refuses when the atomic update matches no row (over the limit)", async () => {
    const client = { query: vi.fn(async () => ({ rows: [] })) };
    const res = await consumeUsage(client, "org-1", 100, 1, "2026-12");
    expect(res.ok).toBe(false);
  });
});

describe("stripe webhook route", () => {
  it("accepts a correctly signed event and rejects a bad signature", async () => {
    const secret = "whsec_route";
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", STRIPE_WEBHOOK_SECRET: secret };
    const payload = JSON.stringify({ id: "evt_route", type: "customer.subscription.deleted" });
    const t = Math.floor(Date.now() / 1000);
    const v1 = await sign(secret, `${t}.${payload}`);

    const good = new Request("https://example.com/stripe/webhook", {
      method: "POST",
      headers: { "stripe-signature": `t=${t},v1=${v1}` },
      body: payload,
    });
    const okRes = await (serverDefault as any).fetch(good, env, {});
    expect(okRes.status).toBe(200);

    const bad = new Request("https://example.com/stripe/webhook", {
      method: "POST",
      headers: { "stripe-signature": `t=${t},v1=deadbeef` },
      body: payload,
    });
    const badRes = await (serverDefault as any).fetch(bad, env, {});
    expect(badRes.status).toBe(400);
  });
});

describe("billing tools", () => {
  it("get_my_plan returns the company's plan and usage", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db" };
    const server = createServer(env, ctx());
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes("FROM org_plans")) return { rows: [{ plan: "pro" }] };
      if (String(sql).includes("FROM org_usage")) return { rows: [{ used: 250 }] };
      return { rows: [] };
    });
    const res = await (server as any)._registeredTools["get_my_plan"].handler({});
    expect(res.structuredContent.plan).toBe("pro");
    expect(res.structuredContent.limit).toBe(PLAN_LIMITS.pro);
    expect(res.structuredContent.used).toBe(250);
    expect(res.structuredContent.ui).toBe("ui://my-plan");
  });

  it("a non-admin cannot create an upgrade link", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", STRIPE_PAYMENT_LINK_PRO: "https://buy.stripe.com/test_pro" };
    const server = createServer(env, ctx("member"));
    const res = await (server as any)._registeredTools["create_upgrade_link"].handler({ plan: "pro" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("forbidden");
  });

  it("an admin gets a URL-mode elicitation to Stripe Checkout", async () => {
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", STRIPE_PAYMENT_LINK_PRO: "https://buy.stripe.com/test_pro" };
    const server = createServer(env, ctx("admin"));
    const res = await (server as any)._registeredTools["create_upgrade_link"].handler({ plan: "pro" });
    expect(res.structuredContent.input_required).toBe(true);
    expect(res.structuredContent.elicitation.mode).toBe("url");
    expect(res.structuredContent.checkoutUrl).toContain("stripe.com");
  });
});
