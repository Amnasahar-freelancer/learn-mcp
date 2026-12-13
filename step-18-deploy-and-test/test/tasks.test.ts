// Step 14: sales reports as MCP tasks (io.modelcontextprotocol/tasks).
//
//   * generate_sales_report, tasks/get, tasks/update and tasks/cancel through
//     the real MCP handler, with and without the extension in the client's
//     per-request capabilities;
//   * the REAL SalesReportWorkflow on the stand-in runtime (helpers/workflow.ts),
//     including terminate() for cancellation;
//   * Postgres (PGlite) as the connector role under row-level security, and
//     D1 on real SQLite, so a removal while a task waits behaves as in production.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type TenantContext } from "../src/index.js";
import { SIZE_EVENT, reportLimits, type ReportParams } from "../src/reports.js";
import { SIZE_INPUT_KEY, TASKS_EXTENSION, taskStatusFor } from "../src/tasks.js";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { migratedDatabase, pgClientFor, pgState, resetPgState } from "./helpers/database.js";
import { makeUserStateNamespace } from "./helpers/user-state.js";
import { fakeWorkflows } from "./helpers/workflow.js";
import { TEST_CONFIRMATION_KEY, confirmed } from "./helpers/confirm.js";

const ALPHA = "co-alpha";
const BETA = "co-beta";
const ADMIN: TenantContext = { userId: "user-admin", orgId: ALPHA, role: "admin", tier: "shared" };
const REP: TenantContext = { userId: "user-rep", orgId: ALPHA, role: "member", tier: "shared" };
const REP2: TenantContext = { userId: "user-rep2", orgId: ALPHA, role: "member", tier: "shared" };
const BETA_ADMIN: TenantContext = { userId: "user-beta", orgId: BETA, role: "admin", tier: "shared" };

const meta = (tasks: boolean) => ({
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": tasks ? { extensions: { [TASKS_EXTENSION]: {} } } : {},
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
  for (const ctx of [ADMIN, REP, REP2, BETA_ADMIN]) {
    s.prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(ctx.userId, ctx.userId, `${ctx.userId}@x.test`, now, now);
    s.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)").run(`m-${ctx.userId}`, ctx.orgId, ctx.userId, ctx.role, now);
  }
  return s;
}

let db: PGlite;
let sqlite: DatabaseSync;
let wf: ReturnType<typeof fakeWorkflows>;
let env: any;

/** One JSON-RPC request through the real handler. Tasks requests carry the task ID in the Mcp-Name header, as the 2026-07-28 transport requires. */
async function rpc(auth: TenantContext, method: string, params: Record<string, unknown>, tasks = true): Promise<any> {
  const handler = createMcpHandler(() => createServer(env, auth), { route: "/mcp" });
  const name = (params.name ?? params.taskId) as string | undefined;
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
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta(tasks) } }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  return res.json();
}

const callTool = async (auth: TenantContext, name: string, args: Record<string, unknown>, tasks = true) =>
  (await rpc(auth, "tools/call", { name, arguments: args }, tasks)).result;
const getTask = (auth: TenantContext, taskId: string) => rpc(auth, "tasks/get", { taskId });

async function reportRow(orgId: string, reportId: string) {
  return (await db.query<any>("SELECT * FROM sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId])).rows[0];
}

/** Start a task with generate_sales_report and run its Workflow until it waits (for input or approval) or ends. */
async function startTask(as: TenantContext = REP, args: Record<string, unknown> = { year: 2025 }) {
  const result = await callTool(as, "generate_sales_report", args);
  expect(result.resultType, JSON.stringify(result)).toBe("task");
  const run = await wf.start(result.taskId);
  return { taskId: result.taskId as string, run, result };
}

const removeMember = (userId: string) => sqlite.prepare("DELETE FROM member WHERE user_id = ?").run(userId);
const pageReads = () => pgState.log.filter((l) => l.text.includes("WITH page AS")).length;
const accept = { [SIZE_INPUT_KEY]: { action: "accept", content: { confirm: true } } };

beforeAll(async () => {
  db = await migratedDatabase();
  await copyDemoSales(pgClientFor(db), ALPHA);
  await copyDemoSales(pgClientFor(db), BETA);
  // A few 2024 orders for A, so a two-year report has two years to read.
  await db.exec(`
    INSERT INTO orders (org_id, order_number, customer_id, order_date)
      SELECT 'co-alpha', 'OLD-' || n, (SELECT min(customer_id) FROM customers WHERE org_id = 'co-alpha'), DATE '2024-03-01' + n FROM generate_series(1, 5) AS n;
    INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price)
      SELECT 'co-alpha', 'OLD-' || n, (SELECT min(sku) FROM products WHERE org_id = 'co-alpha'), 2, 10 FROM generate_series(1, 5) AS n;`);
});

beforeEach(() => {
  resetPgState(db);
  sqlite = newD1();
  wf = fakeWorkflows(() => env);
  env = {
    DB: d1FromSqlite(sqlite),
    HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local:5432/step16" },
    USER_STATE: makeUserStateNamespace().namespace,
    SALES_REPORTS: wf.binding,
    CONFIRMATION_KEY: TEST_CONFIRMATION_KEY,
  };
});

afterEach(() => {
  reportLimits.pageSize = 500;
  reportLimits.maxPages = 40;
});

// ---------------------------------------------------------------------------
describe("the extension", () => {
  it("is advertised in server/discover", async () => {
    const { result } = await rpc(REP, "server/discover", {});
    expect(result.capabilities.extensions).toMatchObject({ [TASKS_EXTENSION]: {} });
  });

  it("maps every report status to a task status", () => {
    expect(Object.fromEntries(
      ["queued", "running", "awaiting_input", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"].map((s) => [s, taskStatusFor(s)]),
    )).toEqual({
      queued: "working",
      running: "working",
      awaiting_input: "input_required",
      awaiting_approval: "working",
      published: "completed",
      refused: "failed",
      expired: "failed",
      failed: "failed",
      cancelled: "cancelled",
    });
  });
});

describe("generate_sales_report", () => {
  it("returns a task for a client that declares the extension: the task ID is the report and the Workflow run", async () => {
    const result = await callTool(REP, "generate_sales_report", { year: 2025 });
    expect(result).toMatchObject({ resultType: "task", status: "working", ttlMs: expect.any(Number), pollIntervalMs: 5000 });
    expect(result.taskId).toMatch(/^rpt-[0-9a-f]{12}$/);
    expect(result.createdAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    // The task is durable before the answer: the report row and the run exist.
    expect(await reportRow(ALPHA, result.taskId)).toMatchObject({ user_id: REP.userId, status: "queued" });
    const params = wf.runs.get(result.taskId)!.params as ReportParams;
    expect(params.envelope).toMatchObject({ orgId: ALPHA, userId: REP.userId });
  });

  it("never returns a task to a client that did not declare the extension: it answers like start_sales_report", async () => {
    const result = await callTool(REP, "generate_sales_report", { year: 2025 }, false);
    expect(result.resultType).not.toBe("task");
    expect(result.structuredContent).toMatchObject({ status: "queued", reportId: expect.stringMatching(/^rpt-/) });
  });

  it("refuses impossible year ranges and starts nothing", async () => {
    for (const args of [{ year: 2025, to_year: 2023 }, { year: 2019, to_year: 2025 }]) {
      const result = await callTool(REP, "generate_sales_report", args);
      expect(result.structuredContent.error).toBe("invalid_years");
    }
    expect(wf.runs.size).toBe(0);
  });
});

describe("tasks/get", () => {
  it("follows the task from working to completed, with the report as its result", async () => {
    const { taskId } = await startTask();
    const waiting = (await getTask(REP, taskId)).result;
    expect(waiting).toMatchObject({ taskId, status: "working", pollIntervalMs: 5000 });
    expect(waiting.statusMessage).toContain("waiting for an admin to approve");
    expect(waiting.result).toBeUndefined();

    await callTool(ADMIN, "approve_report", { report_id: taskId });
    await wf.deliverAndFinish(taskId);
    const done = (await getTask(REP, taskId)).result;
    expect(done.status).toBe("completed");
    expect(done.result.content[0].text).toContain("published");
    expect(done.result.structuredContent).toMatchObject({ reportId: taskId, status: "published", summary: { year: 2025 } });
  });

  it("reports a refused report as failed, with the reason as the error", async () => {
    const { taskId } = await startTask();
    await callTool(ADMIN, "approve_report", { report_id: taskId });
    sqlite.prepare("UPDATE member SET role = 'member' WHERE user_id = ?").run(ADMIN.userId);
    await wf.deliverAndFinish(taskId);
    const failed = (await getTask(REP, taskId)).result;
    expect(failed.status).toBe("failed");
    expect(failed.error.message).toContain("no longer an admin");
  });
});

describe("input_required: the size question", () => {
  it("a report over more than one year waits for its starter, reading nothing, with an elicitation form that states the size", async () => {
    const { taskId, run } = await startTask(REP, { year: 2024, to_year: 2025 });
    expect(run.status).toBe("waiting");
    expect(pageReads()).toBe(0);
    const task = (await getTask(REP, taskId)).result;
    expect(task.status).toBe("input_required");
    const orders = (await reportRow(ALPHA, taskId)).orders_total;
    expect(orders).toBeGreaterThan(5);
    const question = task.inputRequests[SIZE_INPUT_KEY];
    expect(question).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["confirm"] } } });
    expect(question.params.message).toContain(`${orders} orders`);
    expect(question.params.message).toContain("2024 to 2025");
  });

  it("continues when the starter confirms through tasks/update, and covers both years", async () => {
    const { taskId } = await startTask(REP, { year: 2024, to_year: 2025 });
    const update = await rpc(REP, "tasks/update", { taskId, inputResponses: accept });
    expect(update.error).toBeUndefined();
    expect(wf.runs.get(taskId)!.step.inbox).toEqual([{ type: SIZE_EVENT, payload: { userId: REP.userId, orgId: ALPHA, accepted: true, requestId: expect.any(String) } }]);
    // The run carries on to the approval wait, so it pauses rather than finishes.
    await wf.deliverAndPause(taskId);
    expect(wf.runs.get(taskId)!.status).toBe("waiting");
    const row = await reportRow(ALPHA, taskId);
    expect(row.status).toBe("awaiting_approval");
    expect(row.summary).toMatchObject({ year: 2024, toYear: 2025, orders: row.orders_total });
    expect((await getTask(REP, taskId)).result.status).toBe("working");
  });

  it("is cancelled when the starter declines", async () => {
    const { taskId } = await startTask(REP, { year: 2024, to_year: 2025 });
    await rpc(REP, "tasks/update", { taskId, inputResponses: { [SIZE_INPUT_KEY]: { action: "decline" } } });
    const run = await wf.deliverAndFinish(taskId);
    expect(run.output).toMatchObject({ outcome: "cancelled" });
    expect(pageReads()).toBe(0);
    expect((await getTask(REP, taskId)).result).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("declined") });
  });

  it("authority at run time: a starter removed while the task waits is cancelled, not continued", async () => {
    const { taskId } = await startTask(REP, { year: 2024, to_year: 2025 });
    await rpc(REP, "tasks/update", { taskId, inputResponses: accept });
    removeMember(REP.userId); // removed after answering, before the run reads the answer
    const run = await wf.deliverAndFinish(taskId);
    expect(run.output).toMatchObject({ outcome: "cancelled" });
    expect(pageReads()).toBe(0);
    const row = await reportRow(ALPHA, taskId);
    expect(row).toMatchObject({ status: "cancelled", summary: null });
    expect(row.reason).toContain("removed from the company while it waited");
  });

  it("only the starter may answer: another member of the same company is refused and nothing is sent", async () => {
    const { taskId } = await startTask(REP, { year: 2024, to_year: 2025 });
    const res = await rpc(ADMIN, "tasks/update", { taskId, inputResponses: accept });
    expect(res.error.message).toContain("Only the person who started");
    expect(wf.runs.get(taskId)!.step.inbox).toEqual([]);
  });

  it("an answer event from anyone but the starter cancels the report", async () => {
    const { taskId } = await startTask(REP, { year: 2024, to_year: 2025 });
    await (await wf.binding.get(taskId)).sendEvent({ type: SIZE_EVENT, payload: { userId: ADMIN.userId, orgId: ALPHA, accepted: true, requestId: "forged" } });
    const run = await wf.deliverAndFinish(taskId);
    expect(run.output).toMatchObject({ outcome: "cancelled" });
    expect(pageReads()).toBe(0);
  });

  it("is cancelled when nobody answers in time", async () => {
    const { taskId } = await startTask(REP, { year: 2024, to_year: 2025 });
    const run = await wf.expireAndFinish(taskId);
    expect(run.output).toMatchObject({ outcome: "cancelled" });
    expect((await reportRow(ALPHA, taskId)).status).toBe("cancelled");
  });

  it("ignores answers to questions it never asked", async () => {
    const { taskId } = await startTask(REP, { year: 2024, to_year: 2025 });
    const res = await rpc(REP, "tasks/update", { taskId, inputResponses: { something_else: { action: "accept" } } });
    expect(res.error).toBeUndefined();
    expect(wf.runs.get(taskId)!.step.inbox).toEqual([]);
  });
});

describe("the two-call fallback for clients without Tasks", () => {
  it("states the size and starts nothing, then starts a confirmed report that never waits for input", async () => {
    const first = await callTool(REP, "start_sales_report", { year: 2024, to_year: 2025 }, false);
    expect(first.structuredContent).toMatchObject({ error: "confirmation_required", years: 2, orders: expect.any(Number) });
    expect(wf.runs.size).toBe(0);

    const second = await callTool(REP, "start_sales_report", { year: 2024, to_year: 2025, confirm_large: true }, false);
    const id = second.structuredContent.reportId;
    expect((wf.runs.get(id)!.params as ReportParams).sizeConfirmed).toBe(true);
    const run = await wf.start(id);
    expect(run.step.attempts).not.toContain("check-size-answer#1");
    expect((await reportRow(ALPHA, id)).status).toBe("awaiting_approval");
  });
});

describe("cancellation", () => {
  it("tasks/cancel terminates the Workflow run and the task ends cancelled", async () => {
    reportLimits.pageSize = 7;
    const { taskId, run } = await startTask();
    const res = await rpc(REP, "tasks/cancel", { taskId });
    expect(res.result).toBeDefined();
    expect(wf.calls).toContain(`terminate:${taskId}`);
    expect(run.status).toBe("terminated");
    const row = await reportRow(ALPHA, taskId);
    expect(row).toMatchObject({ status: "cancelled", reason: "Cancelled by the person who started it." });
    expect((await getTask(REP, taskId)).result.status).toBe("cancelled");
    // Nothing of the run happens after it is terminated.
    const attempts = run.step.attempts.length;
    await callTool(ADMIN, "approve_report", { report_id: taskId });
    expect(run.step.attempts.length).toBe(attempts);
  });

  it("an admin can cancel a member's task; cancelling a finished task changes nothing", async () => {
    const { taskId } = await startTask(REP);
    await rpc(ADMIN, "tasks/cancel", { taskId });
    expect((await reportRow(ALPHA, taskId)).reason).toBe("Cancelled by an admin of the company.");
    const before = wf.calls.length;
    await rpc(REP, "tasks/cancel", { taskId });
    expect(wf.calls.slice(before)).not.toContain(`terminate:${taskId}`);
  });

  it("cancel_report does the same for clients without Tasks", async () => {
    const { taskId } = await startTask(REP);
    const res = await confirmed((args) => callTool(REP, "cancel_report", args, false), { report_id: taskId });
    expect(res.structuredContent).toMatchObject({ cancelled: true, status: "cancelled" });
    expect(wf.runs.get(taskId)!.status).toBe("terminated");
  });

  it("a run that was terminated while Neon could not be told still shows as cancelled", async () => {
    const { taskId } = await startTask(REP);
    await (await wf.binding.get(taskId)).terminate();
    expect((await reportRow(ALPHA, taskId)).status).toBe("awaiting_approval");
    expect((await getTask(REP, taskId)).result.status).toBe("cancelled");
  });
});

describe("tenant isolation", () => {
  it("a task ID from another company is refused by tasks/get, tasks/update and tasks/cancel, exactly like an unknown ID, and the Workflow is never asked", async () => {
    const { taskId } = await startTask(REP, { year: 2024, to_year: 2025 });
    const unknown = await getTask(BETA_ADMIN, "rpt-0123456789ab");
    const before = wf.calls.length;
    for (const [method, params] of [
      ["tasks/get", { taskId }],
      ["tasks/update", { taskId, inputResponses: accept }],
      ["tasks/cancel", { taskId }],
    ] as const) {
      const res = await rpc(BETA_ADMIN, method, params);
      expect(res.result, method).toBeUndefined();
      expect(res.error.code, method).toBe(unknown.error.code);
      expect(res.error.message, method).toBe(unknown.error.message.replace("rpt-0123456789ab", taskId));
    }
    expect(wf.calls.slice(before)).toEqual([]);
    expect(wf.runs.get(taskId)!.status).toBe("waiting");
    expect((await reportRow(ALPHA, taskId)).status).toBe("awaiting_input");
  });

  it("another member's task in the same company is not found either", async () => {
    const { taskId } = await startTask(REP);
    expect((await getTask(REP2, taskId)).error.code).toBe(-32602);
    expect((await rpc(REP2, "tasks/cancel", { taskId })).error.code).toBe(-32602);
    expect(wf.runs.get(taskId)!.status).toBe("waiting");
  });

  it("a malformed task ID is refused without a database call", async () => {
    const opened = pgState.clientsOpened;
    const res = await getTask(REP, "../../etc");
    expect(res.error.code).toBe(-32602);
    expect(pgState.clientsOpened).toBe(opened);
  });
});
