// Step 20: billing that can't be tricked. Tools run through the real MCP
// handler and the webhook through the Worker's fetch, on a migrated Postgres
// (PGlite) as the connector role under forced row-level security, with the
// company's usage counted in its own (fake, one-at-a-time) Durable Object.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import worker, { createServer, type TenantContext } from "../src/index.js";
import { PLAN_LIMITS, applyStripeEvent, periodKey, planCancelledSince, signStripePayload, stripeApi, verifyStripeSignature } from "../src/billing.js";
import { companyStateClient } from "../src/user-state-client.js";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { migratedDatabase, pgClientFor, resetPgState } from "./helpers/database.js";
import { makeUserStateNamespace } from "./helpers/user-state.js";
import { TEST_CONFIRMATION_KEY } from "./helpers/confirm.js";

const A_ADMIN: TenantContext = { userId: "user-a-admin", orgId: "co-a", role: "admin", tier: "shared" };
const A_MEMBER: TenantContext = { userId: "user-a-member", orgId: "co-a", role: "member", tier: "shared" };
const B_ADMIN: TenantContext = { userId: "user-b-admin", orgId: "co-b", role: "admin", tier: "shared" };
const WEBHOOK_SECRET = "whsec_test_only_0123456789";
// The tenant registry (D1) knows no company here, so every company is on the shared tier.
const noD1 = { prepare: () => ({ bind: () => ({ first: async () => null }) }) };

let db: PGlite;
let env: any; // the Worker's Env with test doubles: any keeps the setup short
let sessions = 0;

function metaFor(caps: Record<string, unknown>) {
  return {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": caps,
  };
}

async function rpc(auth: TenantContext, method: string, params: Record<string, unknown>, caps: Record<string, unknown> = {}) {
  const handler = createMcpHandler(() => createServer(env, auth), { route: "/mcp" });
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  const res = await handler(
    new Request("https://test.example/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: metaFor(caps) } }) }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: any }).result;
}
const call = (auth: TenantContext, name: string, args: Record<string, unknown> = {}, caps: Record<string, unknown> = {}) => rpc(auth, "tools/call", { name, arguments: args }, caps);

async function webhook(event: Record<string, unknown>, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = await signStripePayload(secret, t, payload);
  const res = await worker.fetch(
    new Request("https://test.example/stripe/webhook", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${sig}` }, body: payload }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as { outcome: string }) : null };
}

const planOf = async (orgId: string) => (await db.query<{ plan: string }>("SELECT plan FROM company_plans WHERE org_id = $1", [orgId])).rows[0]?.plan ?? "free";

/** An admin starts a checkout; the fake Stripe returns a new session each time. */
async function startCheckout(auth: TenantContext, plan = "pro") {
  const res = await call(auth, "upgrade_plan", { plan });
  expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
  return (await db.query<{ session_id: string }>("SELECT session_id FROM checkout_sessions WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1", [auth.orgId])).rows[0].session_id;
}

beforeAll(async () => {
  db = await migratedDatabase();
  await copyDemoSales(pgClientFor(db), "co-a");
  await copyDemoSales(pgClientFor(db), "co-b");
  stripeApi.fetch = async () => {
    sessions += 1;
    const id = `cs_test_session${sessions}`;
    return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  };
});

beforeEach(async () => {
  resetPgState(db);
  await db.exec("DELETE FROM stripe_events; DELETE FROM checkout_sessions; DELETE FROM company_plans;");
  env = {
    DB: noD1,
    HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local:5432/step20" },
    USER_STATE: makeUserStateNamespace().namespace,
    CONFIRMATION_KEY: TEST_CONFIRMATION_KEY,
    BILLING: "enforce",
    STRIPE_SECRET_KEY: "sk_test_only",
    STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STRIPE_PRICE_PRO: "price_pro",
    STRIPE_PRICE_BUSINESS: "price_business",
    BETTER_AUTH_URL: "https://test.example",
  };
});

describe("upgrading", () => {
  it("a member who isn't an admin is refused, and no checkout is created", async () => {
    const res = await call(A_MEMBER, "upgrade_plan", { plan: "pro" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("forbidden");
    expect((await db.query("SELECT * FROM checkout_sessions")).rows).toEqual([]);
  });

  it("an admin gets Stripe's checkout link; the session is recorded against the signed-in company; the plan doesn't change yet", async () => {
    const res = await call(A_ADMIN, "upgrade_plan", { plan: "pro" });
    expect(res.structuredContent.checkoutUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const rows = (await db.query("SELECT org_id, plan, created_by FROM checkout_sessions")).rows;
    expect(rows).toEqual([{ org_id: "co-a", plan: "pro", created_by: "user-a-admin" }]);
    expect(await planOf("co-a")).toBe("free");
  });

  it("a client with URL-mode elicitation gets input_required that opens the checkout page, never a card form", async () => {
    const res = await call(A_ADMIN, "upgrade_plan", { plan: "pro" }, { elicitation: { url: {} } });
    expect(res.resultType).toBe("input_required");
    const req = JSON.stringify(res.inputRequests);
    expect(req).toContain('"mode":"url"');
    expect(req).toContain("https://checkout.stripe.com/");
    expect(req).not.toMatch(/card number|cvc|requestedSchema/i);
  });

  it("get_my_plan shows plan and usage, has no checkout in it, and is never metered", async () => {
    const res = await call(A_MEMBER, "get_my_plan");
    expect(res.structuredContent).toMatchObject({ plan: "free", limit: PLAN_LIMITS.free, metered: true });
    expect(JSON.stringify(res)).not.toContain("checkout.stripe.com");
    expect((await companyStateClient(env, A_MEMBER).usage(periodKey())).used).toBe(0);
  });
});

describe("the webhook", () => {
  it("refuses a bad signature and changes nothing", async () => {
    const session = await startCheckout(A_ADMIN);
    const res = await webhook({ id: "evt_bad", type: "checkout.session.completed", created: 1_800_000_000, data: { object: { id: session, client_reference_id: "co-a" } } }, "whsec_wrong");
    expect(res.status).toBe(400);
    expect(await planOf("co-a")).toBe("free");
  });

  it("a session recorded against company A can't change company B's plan, even when its metadata names B", async () => {
    const session = await startCheckout(A_ADMIN);
    const res = await webhook({
      id: "evt_a1",
      type: "checkout.session.completed",
      created: Math.floor(Date.now() / 1000),
      data: { object: { id: session, client_reference_id: "co-a", subscription: "sub_a1", customer: "cus_a1", metadata: { org_id: "co-b", plan: "business" } } },
    });
    expect(res.body?.outcome).toBe("applied");
    expect(await planOf("co-a")).toBe("pro"); // the plan recorded with the session, not the metadata's
    expect(await planOf("co-b")).toBe("free");
  });

  it("a tag naming another company finds no record there, and changes nothing", async () => {
    const session = await startCheckout(A_ADMIN);
    const res = await webhook({ id: "evt_tag", type: "checkout.session.completed", created: Math.floor(Date.now() / 1000), data: { object: { id: session, client_reference_id: "co-b" } } });
    expect(res.body?.outcome).toBe("unknown_company");
    expect(await planOf("co-a")).toBe("free");
    expect(await planOf("co-b")).toBe("free");
  });

  it("the checkout tags the session with the signed-in company, set by the server", async () => {
    let sent = "";
    const original = stripeApi.fetch;
    stripeApi.fetch = async (url, init) => ((sent = String(init.body)), original(url, init));
    try {
      await call(A_ADMIN, "upgrade_plan", { plan: "pro" });
    } finally {
      stripeApi.fetch = original;
    }
    const params = new URLSearchParams(sent);
    expect(params.get("client_reference_id")).toBe("co-a");
    expect(params.get("subscription_data[metadata][org_ref]")).toBe("co-a");
    expect(params.get("line_items[0][price]")).toBe("price_pro");
  });

  it("an event for a session the server never created changes nothing", async () => {
    const res = await webhook({ id: "evt_x", type: "checkout.session.completed", created: 1_800_000_000, data: { object: { id: "cs_test_forged", client_reference_id: "co-b", metadata: { org_id: "co-b" } } } });
    expect(res.body?.outcome).toBe("unknown_company");
    expect(await planOf("co-b")).toBe("free");
  });

  it("the same event delivered twice changes the plan once", async () => {
    const session = await startCheckout(A_ADMIN);
    const event = { id: "evt_twice", type: "checkout.session.completed", created: Math.floor(Date.now() / 1000), data: { object: { id: session, client_reference_id: "co-a", subscription: "sub_twice" } } };
    expect((await webhook(event)).body?.outcome).toBe("applied");
    expect((await webhook(event)).body?.outcome).toBe("duplicate");
    expect((await db.query("SELECT count(*)::int AS n FROM stripe_events WHERE event_id = 'evt_twice'")).rows).toEqual([{ n: 1 }]);
    expect(await planOf("co-a")).toBe("pro");
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    const now = Math.floor(Date.now() / 1000);
    const session = await startCheckout(A_ADMIN);
    await webhook({ id: "evt_paid", type: "checkout.session.completed", created: now - 100, data: { object: { id: session, client_reference_id: "co-a", subscription: "sub_order" } } });
    expect((await webhook({ id: "evt_cancel", type: "customer.subscription.deleted", created: now, data: { object: { id: "sub_order", metadata: { org_ref: "co-a" } } } })).body?.outcome).toBe("applied");
    expect(await planOf("co-a")).toBe("free");
    // A late copy of the payment, older than the cancellation, is ignored.
    expect((await webhook({ id: "evt_paidlate", type: "checkout.session.completed", created: now - 50, data: { object: { id: session, client_reference_id: "co-a", subscription: "sub_order" } } })).body?.outcome).toBe("stale");
    expect(await planOf("co-a")).toBe("free");
  });

  it("a cancellation records when the plan went down, which stops work started before it", async () => {
    const session = await startCheckout(A_ADMIN);
    const now = Math.floor(Date.now() / 1000);
    await webhook({ id: "evt_p", type: "checkout.session.completed", created: now - 10, data: { object: { id: session, client_reference_id: "co-a", subscription: "sub_c" } } });
    const startedBefore = new Date(Date.now() - 60_000);
    await webhook({ id: "evt_c", type: "customer.subscription.deleted", created: now, data: { object: { id: "sub_c", metadata: { org_ref: "co-a" } } } });
    const q = async (sql: string, params?: unknown[]) => (await db.query(sql, params)).rows as any[];
    expect(await planCancelledSince(q as never, "co-a", startedBefore)).toBe(true);
    expect(await planCancelledSince(q as never, "co-a", new Date(Date.now() + 60_000))).toBe(false);
    expect(await planCancelledSince(q as never, "co-b", startedBefore)).toBe(false);
  });

  it("verifies Stripe's signature format and its 5-minute window", async () => {
    const t = 1_800_000_000;
    const sig = await signStripePayload("s", t, "{}");
    expect(await verifyStripeSignature("{}", `t=${t},v1=${sig}`, "s", t)).toBe(true);
    expect(await verifyStripeSignature("{}", `t=${t},v1=${sig}`, "s", t + 301)).toBe(false);
    expect(await verifyStripeSignature("{ }", `t=${t},v1=${sig}`, "s", t)).toBe(false);
    expect(await applyStripeEvent(env, { nope: true })).toBe("ignored");
  });
});

describe("usage limits", () => {
  it("twenty calls at once can't go past the limit (the company's Durable Object counts them one at a time)", async () => {
    const limit = PLAN_LIMITS.free;
    await companyStateClient(env, A_ADMIN).consumeUsage(periodKey(), limit, limit - 10);
    const results = await Promise.all(Array.from({ length: 20 }, () => call(A_MEMBER, "describe_schema")));
    const ok = results.filter((r) => !r.isError);
    const refused = results.filter((r) => r.structuredContent?.error === "usage_limit_reached");
    expect(ok).toHaveLength(10);
    expect(refused).toHaveLength(10);
    expect((await companyStateClient(env, A_ADMIN).usage(periodKey())).used).toBe(limit);
    // The refusal is recoverable and points at the upgrade, outside the chat.
    expect(refused[0].content[0].text).toMatch(/upgrade_plan/);
    // Company B's usage is its own.
    expect((await call(B_ADMIN, "describe_schema")).isError).toBeFalsy();
    // At the limit, the plan can still be seen and upgraded.
    expect((await call(A_MEMBER, "get_my_plan")).isError).toBeFalsy();
    expect((await call(A_ADMIN, "upgrade_plan", { plan: "pro" })).isError).toBeFalsy();
  });

  it("a ChatGPT listing (UPGRADE_LINKS off) keeps the limit but drops the upgrade link", async () => {
    env.UPGRADE_LINKS = "off";
    await companyStateClient(env, A_ADMIN).consumeUsage(periodKey(), PLAN_LIMITS.free, PLAN_LIMITS.free);
    const res = await call(A_MEMBER, "describe_schema");
    expect(res.structuredContent.error).toBe("usage_limit_reached");
    expect(res.content[0].text).not.toMatch(/upgrade/i);
    expect((await call(A_ADMIN, "upgrade_plan", { plan: "pro" })).structuredContent.error).toBe("upgrades_unavailable");
  });

  it("a paid plan's higher limit applies as soon as the webhook confirms it", async () => {
    await companyStateClient(env, A_ADMIN).consumeUsage(periodKey(), PLAN_LIMITS.free, PLAN_LIMITS.free);
    expect((await call(A_MEMBER, "describe_schema")).structuredContent.error).toBe("usage_limit_reached");
    const session = await startCheckout(A_ADMIN);
    await webhook({ id: "evt_up", type: "checkout.session.completed", created: Math.floor(Date.now() / 1000), data: { object: { id: session, client_reference_id: "co-a", subscription: "sub_up" } } });
    expect((await call(A_MEMBER, "describe_schema")).isError).toBeFalsy();
  });

  it("a call that uses a large share of the limit is confirmed first, saying how much it uses", async () => {
    const res = await call(A_ADMIN, "start_sales_report", { year: 2025 });
    expect(res.structuredContent).toMatchObject({ confirmationRequired: true, changed: false });
    expect(res.content[0].text).toMatch(/uses 20 of your company's 300 monthly units/);
    expect((await companyStateClient(env, A_ADMIN).usage(periodKey())).used).toBe(0);
  });
});
