// Step 11: the draft-order tools and the per-user write rate limit, called
// through the real MCP handler, on a migrated Postgres (PGlite) as the
// connector role under row-level security, with the REAL UserState class
// behind USER_STATE (in-memory storage, one queue per object).
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type TenantContext } from "../src/index.js";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { migratedDatabase, pgClientFor, pgState, resetPgState } from "./helpers/database.js";
import { makeUserStateNamespace } from "./helpers/user-state.js";
import { TEST_CONFIRMATION_KEY, confirmed } from "./helpers/confirm.js";

const REP: TenantContext = { userId: "user-rep", orgId: "draft-co", role: "member", tier: "shared" };
const OTHER_CO_SAME_USER: TenantContext = { userId: "user-rep", orgId: "other-co", role: "member", tier: "shared" };
const ALICE = "alice.chen@example.com";

const noD1 = { prepare: () => { throw new Error("D1 not used in this test"); } };
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type ToolResult = { content: { type: string; text: string }[]; structuredContent?: any; isError?: boolean };

let db: PGlite;
let users: ReturnType<typeof makeUserStateNamespace>;
let env: any;

async function callTool(auth: TenantContext, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const handler = createMcpHandler(() => createServer(env, auth), { route: "/mcp" });
  const res = await handler(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: META } }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: ToolResult }).result;
}

async function ordersFor(orgId: string, draftId: string) {
  return (await db.query("SELECT order_number FROM orders WHERE org_id = $1 AND source_draft_id = $2", [orgId, draftId])).rows;
}

beforeAll(async () => {
  db = await migratedDatabase();
  await copyDemoSales(pgClientFor(db), REP.orgId);
  await copyDemoSales(pgClientFor(db), OTHER_CO_SAME_USER.orgId);
});

beforeEach(() => {
  resetPgState(db);
  // A fresh namespace per test: tests never share a user's object or count.
  users = makeUserStateNamespace();
  env = { DB: noD1, HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local:5432/step11" }, USER_STATE: users.namespace, CONFIRMATION_KEY: TEST_CONFIRMATION_KEY };
});

describe("draft order over several calls", () => {
  it("builds a draft across calls, submits it as one order, then clears it", async () => {
    const a = await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 2, customer_email: ALICE });
    expect(a.isError).toBeFalsy();
    expect(a.structuredContent.draft).toMatchObject({ customerEmail: ALICE, readyToSubmit: true });
    await callTool(REP, "add_to_draft", { sku: "wid-a", quantity: 1 }); // SKUs are normalised to upper case
    const view = await callTool(REP, "view_draft");
    expect(view.structuredContent.draft.items).toEqual([{ sku: "WID-A", quantity: 3 }]);

    const submitted = await callTool(REP, "submit_draft");
    expect(submitted.isError).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({ created: true, alreadyPlaced: false, draftCleared: true });
    expect(submitted.structuredContent.lines).toEqual([expect.objectContaining({ sku: "WID-A", quantity: 3 })]);
    expect(await ordersFor(REP.orgId, view.structuredContent.draft.draftId)).toHaveLength(1);

    const after = await callTool(REP, "view_draft");
    expect(after.structuredContent.draft.exists).toBe(false);
  });

  it("checks the SKU and customer when adding, and leaves the draft unchanged on a mistake", async () => {
    const badSku = await callTool(REP, "add_to_draft", { sku: "GHOST-1", quantity: 1 });
    expect(badSku).toMatchObject({ isError: true, structuredContent: { error: "product_not_found" } });
    const badCustomer = await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1, customer_email: "ghost@nowhere.test" });
    expect(badCustomer).toMatchObject({ isError: true, structuredContent: { error: "customer_not_found" } });
    expect((await callTool(REP, "view_draft")).structuredContent.draft.exists).toBe(false);
  });

  it("refuses to submit a draft with no customer, and keeps it", async () => {
    await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1 });
    const res = await callTool(REP, "submit_draft");
    expect(res).toMatchObject({ isError: true, structuredContent: { error: "draft_incomplete" } });
    expect((await callTool(REP, "view_draft")).structuredContent.draft.itemCount).toBe(1);
  });

  it("clear_draft throws the draft away and places nothing", async () => {
    await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1, customer_email: ALICE });
    // Step 16: the first call only asks; the draft is still there.
    const asked = await callTool(REP, "clear_draft");
    expect(asked.structuredContent).toMatchObject({ confirmationRequired: true, changed: false });
    expect((await callTool(REP, "view_draft")).structuredContent.draft.exists).toBe(true);
    const cleared = await confirmed((args) => callTool(REP, "clear_draft", args));
    expect(cleared.structuredContent).toEqual({ cleared: true });
    expect((await callTool(REP, "view_draft")).structuredContent.draft.exists).toBe(false);
  });
});

describe("submit_draft never places one draft twice", () => {
  it("a retry after the draft could not be cleared returns the same order", async () => {
    await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 4, customer_email: ALICE });
    const draftId = (await callTool(REP, "view_draft")).structuredContent.draft.draftId;

    users.failOps.add("finishSubmit"); // the order saves, the clear fails
    const first = await callTool(REP, "submit_draft");
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ created: true, draftCleared: false });
    expect(first.content[0].text).toContain("will not order twice");

    users.failOps.delete("finishSubmit");
    // Right away, the draft is still held by the first submit: a retry is told to wait.
    const tooSoon = await callTool(REP, "submit_draft");
    expect(tooSoon.structuredContent.error).toBe("submit_in_progress");

    // Once the hold has expired, the retry finds the order already placed for
    // this draft, returns it, and clears the draft. Still one order.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      const retry = await callTool(REP, "submit_draft");
      expect(retry.structuredContent).toMatchObject({
        created: false,
        alreadyPlaced: true,
        draftCleared: true,
        orderNumber: first.structuredContent.orderNumber,
      });
    } finally {
      vi.useRealTimers();
    }
    expect(await ordersFor(REP.orgId, draftId)).toHaveLength(1);
  });

  it("two submits at the same moment place one order", async () => {
    await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1, customer_email: ALICE });
    const draftId = (await callTool(REP, "view_draft")).structuredContent.draft.draftId;
    const [a, b] = await Promise.all([callTool(REP, "submit_draft"), callTool(REP, "submit_draft")]);
    const placed = [a, b].filter((r) => !r.isError && r.structuredContent.created === true);
    const others = [a, b].filter((r) => r !== placed[0]);
    expect(placed).toHaveLength(1);
    expect(others[0].isError ? others[0].structuredContent.error : others[0].structuredContent.alreadyPlaced).toBeTruthy();
    expect(await ordersFor(REP.orgId, draftId)).toHaveLength(1);
  });

  it("a failed write keeps the draft so the user can fix it and retry", async () => {
    await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1, customer_email: ALICE });
    pgState.failConnect = new Error("Neon unreachable");
    const failed = await callTool(REP, "submit_draft");
    expect(failed).toMatchObject({ isError: true, structuredContent: { draftKept: true } });
    pgState.failConnect = null;
    const view = await callTool(REP, "view_draft");
    expect(view.structuredContent.draft).toMatchObject({ exists: true, itemCount: 1 });
    // The hold was released: the user can change the draft and submit again.
    expect((await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1 })).isError).toBeFalsy();
    expect((await callTool(REP, "submit_draft")).structuredContent.created).toBe(true);
  });
});

describe("per-user write rate limit", () => {
  it("allows 20 write calls a minute, then returns a clear, recoverable error", async () => {
    for (let i = 0; i < 20; i++) {
      const r = await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1 });
      expect(r.isError, `call ${i + 1}`).toBeFalsy();
    }
    const blocked = await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1 });
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({ error: "RATE_LIMITED", limit: 20, windowSeconds: 60, tool: "add_to_draft" });
    expect(blocked.structuredContent.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.content[0].text).toMatch(/Try again in \d+ seconds .*retrying sooner will be refused/);
    // The refused call changed nothing.
    expect((await callTool(REP, "view_draft")).structuredContent.draft.items).toEqual([{ sku: "WID-A", quantity: 20 }]);
  });

  it("counts every write tool, including clear_draft and create_order, against the same limit", async () => {
    for (let i = 0; i < 20; i++) await callTool(REP, "clear_draft");
    expect((await callTool(REP, "clear_draft")).structuredContent.error).toBe("RATE_LIMITED");
    const order = await callTool(REP, "create_order", { customer_email: ALICE, items: [{ sku: "WID-A", quantity: 1 }] });
    expect(order.structuredContent.error).toBe("RATE_LIMITED");
    // Reading is never limited.
    expect((await callTool(REP, "view_draft")).isError).toBeFalsy();
  });

  it("fails closed: with no USER_STATE binding, writes are refused, not let through", async () => {
    env = { ...env, USER_STATE: undefined };
    const r = await callTool(REP, "create_order", { customer_email: ALICE, items: [{ sku: "WID-A", quantity: 1 }] });
    expect(r).toMatchObject({ isError: true, structuredContent: { error: "rate_limit_unavailable" } });
    expect(pgState.clientsOpened).toBe(0); // the database was never touched
  });

  it("keeps each user's count separate, also for the same user ID in another company", async () => {
    for (let i = 0; i < 20; i++) await callTool(REP, "clear_draft");
    expect((await callTool(REP, "clear_draft")).structuredContent.error).toBe("RATE_LIMITED");
    expect((await callTool(OTHER_CO_SAME_USER, "clear_draft")).isError).toBeFalsy();
  });
});

describe("tenant isolation of drafts", () => {
  it("keeps the same user ID's drafts apart in two companies, in two named objects", async () => {
    await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 3 });
    expect((await callTool(OTHER_CO_SAME_USER, "view_draft")).structuredContent.draft.exists).toBe(false);
    expect([...users.objects.keys()].sort()).toEqual(["org:draft-co:user:user-rep", "org:other-co:user:user-rep"]);
  });

  it("no draft tool takes a company, user or object name as input", async () => {
    const server = createServer(env, REP) as any;
    for (const name of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      const shape = (server._registeredTools[name].inputSchema as { shape?: Record<string, unknown> }).shape ?? {};
      for (const prop of Object.keys(shape)) {
        expect(prop, `${name}.${prop}`).not.toMatch(/org|company|tenant|user|object|name|draft_?id/i);
      }
    }
    expect(Object.keys((server._registeredTools.add_to_draft.inputSchema as { shape: object }).shape).sort()).toEqual(["customer_email", "quantity", "sku"]);
  });
});

describe("alarm clean-up through the tools", () => {
  it("a draft untouched for a day is gone after the alarm, and view_draft shows it empty", async () => {
    await callTool(REP, "add_to_draft", { sku: "WID-A", quantity: 1, customer_email: ALICE });
    const name = "org:draft-co:user:user-rep";
    expect(users.storage(name).alarm).not.toBeNull();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 1000);
      await users.runAlarm(name);
      expect(users.storage(name).data.has("draft")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect((await callTool(REP, "view_draft")).structuredContent.draft.exists).toBe(false);
  });
});
