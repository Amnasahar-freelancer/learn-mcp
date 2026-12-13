// Step 15: business events (io.modelcontextprotocol/events).
//
//   * the outbox: create_order and submit_draft record their events in the
//     order's own transaction; a rolled-back order records none;
//   * the queue: events are sent after the commit and published by the real
//     queue() handler; a duplicate delivery publishes nothing twice;
//   * events/list, events/poll and list_recent_events through the real MCP
//     handler, on Postgres (PGlite) as the connector role under row-level
//     security, with D1 on real SQLite;
//   * tenant isolation: one company never sees another company's events.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import worker, { createServer, type TenantContext } from "../src/index.js";
import { EVENTS_DLQ, EVENTS_EXTENSION, EVENTS_QUEUE, decodeCursor, encodeCursor } from "../src/events.js";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { migratedDatabase, pgClientFor, resetPgState } from "./helpers/database.js";
import { makeUserStateNamespace } from "./helpers/user-state.js";

const ALPHA = "co-alpha";
const BETA = "co-beta";
const ADMIN: TenantContext = { userId: "user-admin", orgId: ALPHA, role: "admin", tier: "shared" };
const REP: TenantContext = { userId: "user-rep", orgId: ALPHA, role: "member", tier: "shared" };
const BETA_ADMIN: TenantContext = { userId: "user-beta", orgId: BETA, role: "admin", tier: "shared" };

const meta = (events: boolean) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": events ? { extensions: { [EVENTS_EXTENSION]: {} } } : {},
});

function d1FromSqlite(sqlite: DatabaseSync) {
  const make = (sql: string, params: unknown[] = []) => ({
    bind: (...values: unknown[]) => make(sql, values),
    first: async <T>() => (sqlite.prepare(sql).get(...(params as never[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: sqlite.prepare(sql).all(...(params as never[])) as T[] }),
    run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...(params as never[])).changes) } }),
  });
  return { prepare: (sql: string) => make(sql) };
}

function newD1(): DatabaseSync {
  const s = new DatabaseSync(":memory:");
  for (const file of ["0000_lame_jubilee.sql", "0001_tenant_registry.sql"]) {
    const sql = readFileSync(fileURLToPath(new URL(`../drizzle/${file}`, import.meta.url)), "utf8");
    for (const statement of sql.split("--> statement-breakpoint")) if (statement.trim()) s.exec(statement);
  }
  const now = Date.now();
  for (const org of [ALPHA, BETA]) s.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)").run(org, org, org, now);
  for (const ctx of [ADMIN, REP, BETA_ADMIN]) {
    s.prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(ctx.userId, ctx.userId, `${ctx.userId}@x.test`, now, now);
    s.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)").run(`m-${ctx.userId}`, ctx.orgId, ctx.userId, ctx.role, now);
  }
  return s;
}

/** A stand-in for the events queue producer: it keeps what was sent, and can be told to fail. */
function fakeQueue() {
  const sent: { body: any }[] = [];
  return {
    sent,
    fail: false,
    async sendBatch(messages: Iterable<{ body: unknown }>) {
      if (this.fail) throw new Error("queue unavailable");
      for (const m of messages) sent.push(structuredClone(m) as { body: any });
    },
  };
}

let db: PGlite;
let sqlite: DatabaseSync;
let queue: ReturnType<typeof fakeQueue>;
let env: any;
let customers: Record<string, string>;
let skus: Record<string, string>;

async function rpc(auth: TenantContext, method: string, params: Record<string, unknown>, events = true): Promise<any> {
  const handler = createMcpHandler(() => createServer(env, auth), { route: "/mcp" });
  const name = params.name as string | undefined;
  const res = await handler(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(name ? { "mcp-name": name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta(events) } }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  return res.json();
}

const callTool = async (auth: TenantContext, name: string, args: Record<string, unknown>) =>
  (await rpc(auth, "tools/call", { name, arguments: args })).result;
const poll = (auth: TenantContext, name: string, cursor: string | null, extra: Record<string, unknown> = {}) =>
  rpc(auth, "events/poll", { name, arguments: {}, cursor, ...extra });

/** Deliver everything the tools sent to the real queue() handler, then forget it. */
async function drainQueue(queueName = EVENTS_QUEUE) {
  const bodies = queue.sent.splice(0).map((m) => m.body);
  await deliver(bodies, queueName);
  return bodies;
}

async function deliver(bodies: unknown[], queueName = EVENTS_QUEUE) {
  const acked: string[] = [];
  const retried: string[] = [];
  const messages = bodies.map((body, i) => ({ id: `m${i}`, body, attempts: 1, ack: () => acked.push(`m${i}`), retry: () => retried.push(`m${i}`) }));
  await worker.queue({ queue: queueName, messages } as never, env);
  return { acked, retried };
}

const order = (orgId: string, quantity = 1) => ({ customer_email: customers[orgId], items: [{ sku: skus[orgId], quantity }] });

async function outbox(orgId: string) {
  return (await db.query<any>("SELECT * FROM event_outbox WHERE org_id = $1 ORDER BY seq", [orgId])).rows;
}

beforeAll(async () => {
  db = await migratedDatabase();
  await copyDemoSales(pgClientFor(db), ALPHA);
  await copyDemoSales(pgClientFor(db), BETA);
  customers = {};
  skus = {};
  for (const org of [ALPHA, BETA]) {
    customers[org] = (await db.query<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 ORDER BY email LIMIT 1", [org])).rows[0].email;
    skus[org] = (await db.query<{ sku: string }>("SELECT sku FROM products WHERE org_id = $1 ORDER BY sku LIMIT 1", [org])).rows[0].sku;
  }
});

beforeEach(async () => {
  resetPgState(db);
  await db.exec("DELETE FROM event_outbox");
  sqlite = newD1();
  queue = fakeQueue();
  env = {
    DB: d1FromSqlite(sqlite),
    HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local:5432/step15" },
    USER_STATE: makeUserStateNamespace().namespace,
    EVENTS: queue,
  };
});

const setThreshold = (orgId: string, threshold: number) =>
  sqlite.prepare("INSERT INTO tenant_registry (org_id, sales_threshold, updated_at) VALUES (?, ?, ?) ON CONFLICT(org_id) DO UPDATE SET sales_threshold = excluded.sales_threshold").run(orgId, threshold, Date.now());

// ---------------------------------------------------------------------------
describe("the extension", () => {
  it("is advertised in server/discover", async () => {
    const { result } = await rpc(REP, "server/discover", {});
    expect(result.capabilities.extensions).toMatchObject({ [EVENTS_EXTENSION]: {} });
  });

  it("events/list declares both events, poll delivery only, with payload schemas that carry no email", async () => {
    const { result } = await rpc(REP, "events/list", {});
    expect(result.events.map((e: any) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const e of result.events) {
      expect(e.delivery).toEqual(["poll"]);
      expect(e.payloadSchema.type).toBe("object");
      expect(Object.keys(e.payloadSchema.properties).filter((k) => /email|phone|address/i.test(k))).toEqual([]);
    }
  });

  it("events/poll refuses an event it does not have", async () => {
    const res = await poll(REP, "order.deleted", null);
    expect(res.error.code).toBe(-32023);
  });
});

describe("the outbox", () => {
  it("create_order records order.created in the same transaction and sends its ID, in the tenant envelope, after the commit", async () => {
    const result = await callTool(REP, "create_order", order(ALPHA, 2));
    expect(result.isError).toBeFalsy();
    const rows = await outbox(ALPHA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "order.created", user_id: REP.userId, published_seq: null });
    expect(rows[0].data).toMatchObject({ orderNumber: result.structuredContent.orderNumber, total: result.structuredContent.total, itemCount: 1 });
    expect(JSON.stringify(rows[0].data)).not.toContain("@");
    expect(result.structuredContent.eventIds).toEqual([rows[0].event_id]);
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0].body).toMatchObject({ kind: "events-publish", envelope: { orgId: ALPHA, userId: REP.userId, requestId: rows[0].request_id }, eventIds: [rows[0].event_id] });
  });

  it("a rolled-back order records no event and sends nothing", async () => {
    const result = await callTool(REP, "create_order", { customer_email: customers[ALPHA], items: [{ sku: "NOPE-1", quantity: 1 }] });
    expect(result.structuredContent.error).toBe("product_not_found");
    expect(await outbox(ALPHA)).toHaveLength(0);
    expect(queue.sent).toHaveLength(0);
  });

  it("a failed queue send still saves the order; the event waits in the outbox and list_recent_events sends it again", async () => {
    queue.fail = true;
    const result = await callTool(REP, "create_order", order(ALPHA));
    expect(result.isError).toBeFalsy();
    expect(queue.sent).toHaveLength(0);
    const [row] = await outbox(ALPHA);
    expect(row.published_seq).toBeNull();

    // Not yet stale: nothing is re-sent.
    queue.fail = false;
    const early = await callTool(REP, "list_recent_events", {});
    expect(early.structuredContent).toMatchObject({ events: [], pendingPublish: 1 });
    expect(queue.sent).toHaveLength(0);

    // Stale: re-sent, then published.
    await db.query("UPDATE event_outbox SET occurred_at = now() - interval '5 minutes' WHERE org_id = $1", [ALPHA]);
    await callTool(REP, "list_recent_events", {});
    expect(queue.sent).toHaveLength(1);
    expect(queue.sent[0].body.eventIds).toEqual([row.event_id]);
    await drainQueue();
    const after = await callTool(REP, "list_recent_events", {});
    expect(after.structuredContent.events.map((e: any) => e.eventId)).toEqual([row.event_id]);
    expect(after.structuredContent.pendingPublish).toBe(0);
  });
});

describe("sales.threshold_reached", () => {
  it("fires once per month when the month's sales reach the company's threshold", async () => {
    setThreshold(ALPHA, 1);
    await callTool(REP, "create_order", order(ALPHA));
    await callTool(REP, "create_order", order(ALPHA));
    const names = (await outbox(ALPHA)).map((r) => r.name);
    expect(names).toEqual(["order.created", "sales.threshold_reached", "order.created"]);
    const threshold = (await outbox(ALPHA)).find((r) => r.name === "sales.threshold_reached");
    expect(threshold.data).toMatchObject({ month: new Date().toISOString().slice(0, 7), threshold: 1 });
    expect(threshold.data.total).toBeGreaterThanOrEqual(1);
  });

  it("is off when the threshold is 0 (the default)", async () => {
    await callTool(REP, "create_order", order(ALPHA));
    expect((await outbox(ALPHA)).map((r) => r.name)).toEqual(["order.created"]);
  });

  it("is not sent while the month is still below the threshold", async () => {
    setThreshold(ALPHA, 100_000_000);
    await callTool(REP, "create_order", order(ALPHA));
    expect((await outbox(ALPHA)).map((r) => r.name)).toEqual(["order.created"]);
  });
});

describe("publishing through the queue", () => {
  it("an event is only visible once published, and a duplicate delivery publishes nothing twice", async () => {
    await callTool(REP, "create_order", order(ALPHA));
    expect((await callTool(REP, "list_recent_events", {})).structuredContent.events).toEqual([]);

    const bodies = await drainQueue();
    const again = await deliver(bodies); // the queue delivers the same message a second time
    expect(again.acked).toEqual(["m0"]);
    const rows = await outbox(ALPHA);
    expect(rows.map((r) => Number(r.published_seq))).toEqual([1]);
    const events = (await callTool(REP, "list_recent_events", {})).structuredContent.events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventId: rows[0].event_id, name: "order.created", suggestedAction: expect.stringContaining("list_orders") });
  });

  it("each company's stream is numbered on its own, 1, 2, 3, in order", async () => {
    for (let i = 0; i < 3; i++) await callTool(REP, "create_order", order(ALPHA));
    await callTool(BETA_ADMIN, "create_order", order(BETA));
    await drainQueue();
    expect((await outbox(ALPHA)).map((r) => Number(r.published_seq))).toEqual([1, 2, 3]);
    expect((await outbox(BETA)).map((r) => Number(r.published_seq))).toEqual([1]);
  });

  it("drops a malformed message and a message for a company that no longer exists", async () => {
    await callTool(REP, "create_order", order(ALPHA));
    const [body] = queue.sent.splice(0).map((m) => m.body);
    const bad = await deliver([{ v: 1, kind: "events-publish", envelope: { orgId: ALPHA }, eventIds: ["x"] }]);
    expect(bad.acked).toEqual(["m0"]);
    sqlite.prepare("DELETE FROM organization WHERE id = ?").run(ALPHA);
    const gone = await deliver([body]);
    expect(gone.acked).toEqual(["m0"]);
    expect((await outbox(ALPHA))[0].published_seq).toBeNull();
  });

  it("the dead-letter queue acknowledges without publishing: the outbox keeps the event for a re-send", async () => {
    await callTool(REP, "create_order", order(ALPHA));
    const { acked } = await deliver(queue.sent.splice(0).map((m) => m.body), EVENTS_DLQ);
    expect(acked).toEqual(["m0"]);
    expect((await outbox(ALPHA))[0].published_seq).toBeNull();
  });

  it("a message whose publish fails is retried, not lost", async () => {
    await callTool(REP, "create_order", order(ALPHA));
    env.HYPERDRIVE = undefined; // the database is unreachable
    const { retried } = await deliver(queue.sent.splice(0).map((m) => m.body));
    expect(retried).toEqual(["m0"]);
  });
});

describe("events/poll", () => {
  it("a null cursor starts from now; later events arrive in order, and the cursor moves on", async () => {
    await callTool(REP, "create_order", order(ALPHA));
    await drainQueue();
    const start = (await poll(REP, "order.created", null)).result;
    expect(start).toMatchObject({ resultType: "complete", events: [], truncated: false, hasMore: false, nextPollMs: 30000 });
    expect(decodeCursor(start.cursor)).toBe(1);

    await callTool(REP, "create_order", order(ALPHA));
    await callTool(REP, "create_order", order(ALPHA));
    await drainQueue();
    const first = (await poll(REP, "order.created", start.cursor, { maxEvents: 1 })).result;
    expect(first.events).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    const second = (await poll(REP, "order.created", first.cursor)).result;
    expect(second.events).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(second.events[0].eventId).not.toBe(first.events[0].eventId);
    expect(second.events[0]).toMatchObject({ name: "order.created", timestamp: expect.stringMatching(/Z$/), data: { orderNumber: expect.any(String) } });
    const empty = (await poll(REP, "order.created", second.cursor)).result;
    expect(empty.events).toEqual([]);
    expect(empty.cursor).toBe(second.cursor);
  });

  it("refuses a cursor it did not make, and arguments the event does not take", async () => {
    expect((await poll(REP, "order.created", "not-a-cursor")).error.code).toBe(-32602);
    expect((await poll(REP, "order.created", null, { arguments: { orgId: BETA } })).error.code).toBe(-32602);
  });
});

describe("tenant isolation", () => {
  it("one company never receives another company's events, whatever cursor it sends", async () => {
    setThreshold(ALPHA, 1);
    await callTool(REP, "create_order", order(ALPHA));
    await drainQueue();
    // Company B polls from the very beginning, and lists everything.
    for (const name of ["order.created", "sales.threshold_reached"]) {
      expect((await poll(BETA_ADMIN, name, encodeCursor(0))).result.events).toEqual([]);
    }
    expect((await callTool(BETA_ADMIN, "list_recent_events", {})).structuredContent.events).toEqual([]);
    // Company A sees its own.
    expect((await poll(ADMIN, "order.created", encodeCursor(0))).result.events).toHaveLength(1);
  });

  it("a forged message naming company A's events under company B's envelope publishes nothing", async () => {
    await callTool(REP, "create_order", order(ALPHA));
    const [body] = queue.sent.splice(0).map((m) => m.body);
    await deliver([{ ...body, envelope: { orgId: BETA, userId: BETA_ADMIN.userId, requestId: "forged" } }]);
    expect((await outbox(ALPHA))[0].published_seq).toBeNull();
  });
});

describe("list_recent_events (the fallback)", () => {
  it("works without the extension, filters by event, and pages with `after`", async () => {
    setThreshold(ALPHA, 1);
    await callTool(REP, "create_order", order(ALPHA));
    await callTool(REP, "create_order", order(ALPHA));
    await drainQueue();
    const all = (await rpc(REP, "tools/call", { name: "list_recent_events", arguments: {} }, false)).result;
    expect(all.structuredContent.events.map((e: any) => e.name)).toEqual(["order.created", "sales.threshold_reached", "order.created"]);
    expect(all.content[0].text).toContain("3 event(s)");
    const thresholds = (await callTool(REP, "list_recent_events", { name: "sales.threshold_reached" })).structuredContent.events;
    expect(thresholds).toHaveLength(1);
    expect(thresholds[0].suggestedAction).toContain("generate_sales_report");

    await callTool(REP, "create_order", order(ALPHA));
    await drainQueue();
    const newer = (await callTool(REP, "list_recent_events", { after: all.structuredContent.cursor })).structuredContent;
    expect(newer.events).toHaveLength(1);
    expect(newer.events[0].name).toBe("order.created");
  });
});
