// Step 13: durable sales reports on Cloudflare Workflows.
//
//   * start_sales_report, get_report_status and approve_report through the
//     real MCP handler;
//   * the REAL SalesReportWorkflow class, driven by the stand-in runtime in
//     helpers/workflow.ts (saved step results, retries, replay, events,
//     timeouts), on a migrated Postgres (PGlite) as the connector role under
//     row-level security;
//   * D1 on real SQLite with the real auth migrations, so membership and role
//     are re-checked exactly as in production, and can change mid-run.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type TenantContext } from "../src/index.js";
import {
  APPROVAL_EVENT,
  SALES_REPORT_WORKFLOW,
  aggregatePage,
  mergePages,
  publishReport,
  reportLimits,
  type ReportParams,
} from "../src/reports.js";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { migratedDatabase, pgClientFor, pgState, resetPgState } from "./helpers/database.js";
import { makeUserStateNamespace } from "./helpers/user-state.js";
import { fakeWorkflows } from "./helpers/workflow.js";

// ---------- fixtures ----------

const ALPHA = "co-alpha";
const BETA = "co-beta";
const ADMIN: TenantContext = { userId: "user-admin", orgId: ALPHA, role: "admin", tier: "shared" };
const REP: TenantContext = { userId: "user-rep", orgId: ALPHA, role: "member", tier: "shared" };
const REP2: TenantContext = { userId: "user-rep2", orgId: ALPHA, role: "member", tier: "shared" };
const BETA_ADMIN: TenantContext = { userId: "user-beta", orgId: BETA, role: "admin", tier: "shared" };

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type ToolResult = { content: { type: string; text: string }[]; structuredContent?: any; isError?: boolean };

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
    s.prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(
      ctx.userId,
      ctx.userId,
      `${ctx.userId}@x.test`,
      now,
      now,
    );
    s.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)").run(`m-${ctx.userId}`, ctx.orgId, ctx.userId, ctx.role, now);
  }
  return s;
}

let db: PGlite;
let sqlite: DatabaseSync;
let wf: ReturnType<typeof fakeWorkflows>;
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

/** The year's totals straight from the tables (as the owner), to check the report against. */
async function expectedTotals(orgId: string, year: number) {
  const r = await db.query<{ orders: number; units: number; revenue: string }>(
    `SELECT count(DISTINCT o.order_number)::int AS orders, coalesce(sum(oi.quantity), 0)::int AS units,
            coalesce(sum(oi.quantity * oi.unit_price), 0)::numeric(14, 2)::text AS revenue
     FROM orders o LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
     WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date`,
    [orgId, `${year}-01-01`, `${year + 1}-01-01`],
  );
  return r.rows[0];
}

async function reportRow(orgId: string, reportId: string) {
  return (await db.query<any>("SELECT * FROM sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId])).rows[0];
}

/** Start a report through the tool and run its Workflow until it waits for approval (or ends). */
async function startAndRun(as: TenantContext = REP, year = 2025) {
  const res = await callTool(as, "start_sales_report", { year });
  expect(res.isError, res.content[0].text).toBeFalsy();
  const id: string = res.structuredContent.reportId;
  const run = await wf.start(id);
  return { id, run, res };
}

const setRole = (userId: string, role: string) => sqlite.prepare("UPDATE member SET role = ? WHERE user_id = ?").run(role, userId);
const removeMember = (userId: string) => sqlite.prepare("DELETE FROM member WHERE user_id = ?").run(userId);
const pageReads = () => pgState.log.filter((l) => l.text.includes("WITH page AS")).length;

beforeAll(async () => {
  db = await migratedDatabase();
  await copyDemoSales(pgClientFor(db), ALPHA);
  await copyDemoSales(pgClientFor(db), BETA);
});

beforeEach(() => {
  resetPgState(db);
  sqlite = newD1();
  wf = fakeWorkflows(() => env);
  env = {
    DB: d1FromSqlite(sqlite),
    HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local:5432/step15" },
    USER_STATE: makeUserStateNamespace().namespace,
    SALES_REPORTS: wf.binding,
  };
});

afterEach(() => {
  reportLimits.pageSize = 500;
  reportLimits.maxPages = 40;
});

// ---------------------------------------------------------------------------
// Pure pieces
// ---------------------------------------------------------------------------
describe("pages and the summary", () => {
  it("count an order once across its lines, count an order with no lines, and remember where the page ended", () => {
    const page = aggregatePage(1, [
      { order_number: "A-1", order_date: "2025-01-05", customer_id: "1", sku: "WID-A", quantity: 2, cents: "1000" },
      { order_number: "A-1", order_date: "2025-01-05", customer_id: "1", sku: "WID-B", quantity: 1, cents: "250" },
      { order_number: "A-2", order_date: "2025-02-01", customer_id: "2", sku: null, quantity: null, cents: null },
    ]);
    expect(page).toMatchObject({
      orders: 2,
      lastDate: "2025-02-01",
      lastNumber: "A-2",
      months: { "2025-01": { orders: 1, units: 3, cents: 1250 }, "2025-02": { orders: 1, units: 0, cents: 0 } },
      products: { "WID-A": { units: 2, cents: 1000 }, "WID-B": { units: 1, cents: 250 } },
      customers: { "1": { orders: 1, cents: 1250 }, "2": { orders: 1, cents: 0 } },
    });
  });

  it("merge pages into the same report whatever the page order, with ties broken by name", () => {
    const a = aggregatePage(1, [{ order_number: "1", order_date: "2025-03-01", customer_id: "7", sku: "B-1", quantity: 1, cents: "500" }]);
    const b = aggregatePage(2, [{ order_number: "2", order_date: "2025-01-01", customer_id: "8", sku: "A-1", quantity: 1, cents: "500" }]);
    const names = { products: { "A-1": "Apple", "B-1": "Banana" }, customers: { "7": "Gus", "8": "Hal" } };
    const s = mergePages(2025, [a, b], names);
    expect(mergePages(2025, [b, a], names)).toEqual(s);
    expect(s).toMatchObject({ year: 2025, orders: 2, units: 2, revenue: "10.00", bestMonth: { month: "2025-01", revenue: "5.00" } });
    expect(s.months.map((m) => m.month)).toEqual(["2025-01", "2025-03"]);
    expect(s.topProducts.map((t) => t.name)).toEqual(["Apple", "Banana"]);
    expect(s.topCustomers.map((t) => t.name)).toEqual(["Gus", "Hal"]);
  });
});

// ---------------------------------------------------------------------------
// Starting a report
// ---------------------------------------------------------------------------
describe("start_sales_report", () => {
  it("records the report, starts one run whose params are only the tenant envelope, the report ID and the year, and answers at once", async () => {
    const res = await callTool(REP, "start_sales_report", { year: 2025 });
    expect(res.isError).toBeFalsy();
    const id = res.structuredContent.reportId;
    expect(id).toMatch(/^rpt-[0-9a-f]{12}$/);
    expect(res.structuredContent.status).toBe("queued");
    expect(await reportRow(ALPHA, id)).toMatchObject({ user_id: REP.userId, year: 2025, status: "queued" });

    const run = wf.runs.get(id)!;
    expect(run.status).toBe("queued"); // the tool did not wait for the work
    const params = run.params as ReportParams;
    expect(Object.keys(params).sort()).toEqual(["envelope", "kind", "reportId", "v", "year"]);
    expect(params).toMatchObject({ v: 1, kind: "sales-report", reportId: id, year: 2025, envelope: { orgId: ALPHA, userId: REP.userId } });
    expect(params.envelope.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses a future year and starts nothing", async () => {
    const res = await callTool(REP, "start_sales_report", { year: new Date().getUTCFullYear() + 1 });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("future_year");
    expect(wf.runs.size).toBe(0);
  });

  it("refuses when the Workflow is not bound, and records nothing", async () => {
    delete env.SALES_REPORTS;
    const res = await callTool(REP, "start_sales_report", { year: 2025 });
    expect(res.structuredContent.error).toBe("workflow_unavailable");
    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1 AND user_id = $2", [ALPHA, "none"])).rows[0].n).toBe(0);
  });

  it("marks the report failed when the run can't be started", async () => {
    wf.binding.fail = new Error("workflows down");
    const res = await callTool(REP, "start_sales_report", { year: 2025 });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("workflow_start_failed");
    expect(await reportRow(ALPHA, res.structuredContent.reportId)).toMatchObject({ status: "failed" });
  });

  it("uses the Workflow name with this step's number", () => {
    expect(SALES_REPORT_WORKFLOW).toBe("learn-mcp-step-15-sales-report");
    const wrangler = readFileSync(fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)), "utf8");
    expect(wrangler).toContain('"name": "learn-mcp-step-15-sales-report"');
    expect(wrangler).toContain('"binding": "SALES_REPORTS"');
    expect(wrangler).toContain('"class_name": "SalesReportWorkflow"');
  });
});

// ---------------------------------------------------------------------------
// The Workflow
// ---------------------------------------------------------------------------
describe("the Workflow", () => {
  it("reads the year, saves a summary that matches the tables, and waits for approval", async () => {
    const { id, run } = await startAndRun();
    expect(run.status).toBe("waiting");
    expect(run.step.attempts).toEqual(["check-starter#1", "read-orders-page-1#1", "save-report#1"]);
    const row = await reportRow(ALPHA, id);
    expect(row).toMatchObject({ status: "awaiting_approval", current_step: "wait-for-approval", pages_done: 1, pages_total: 1 });
    const expected = await expectedTotals(ALPHA, 2025);
    expect(row.summary).toMatchObject({ year: 2025, orders: expected.orders, units: expected.units, revenue: expected.revenue });
    expect(row.summary.months.length).toBeGreaterThan(0);
    expect(row.summary.topProducts[0].name).not.toMatch(/^[A-Z0-9-]+$/); // a real name, not just the SKU

    const status = await callTool(REP, "get_report_status", { report_id: id });
    expect(status.structuredContent).toMatchObject({ status: "awaiting_approval", finished: false, summary: { orders: expected.orders } });
    expect(status.content[0].text).toContain("waiting for an admin");
  });

  it("reads a big year in pages, one step each, and gets the same totals as one page", async () => {
    const one = await startAndRun();
    reportLimits.pageSize = 7;
    const paged = await startAndRun();
    const expected = await expectedTotals(ALPHA, 2025);
    const pagesTotal = Math.ceil(expected.orders / 7);
    expect(paged.run.step.attempts).toEqual([
      "check-starter#1",
      ...Array.from({ length: pagesTotal }, (_, i) => `read-orders-page-${i + 1}#1`),
      "save-report#1",
    ]);
    const a = (await reportRow(ALPHA, one.id)).summary;
    const b = (await reportRow(ALPHA, paged.id)).summary;
    expect(b).toEqual(a);
    expect(await reportRow(ALPHA, paged.id)).toMatchObject({ pages_done: pagesTotal, pages_total: pagesTotal });
  });

  it("after a restart, replays finished steps from their saved results instead of reading Neon again", async () => {
    reportLimits.pageSize = 7;
    const { id, run } = await startAndRun();
    const reads = pageReads();
    const attempts = run.step.attempts.length;
    // A redeploy or crash: Workflows runs run() again from the top with the saved results.
    const again = await wf.start(id);
    expect(again.status).toBe("waiting");
    expect(pageReads()).toBe(reads);
    expect(run.step.attempts.length).toBe(attempts);
  });

  it("retries a failed step and still finishes the report", async () => {
    wf.binding; // (the run below gets its fault through the step)
    const res = await callTool(REP, "start_sales_report", { year: 2025 });
    const id = res.structuredContent.reportId;
    wf.runs.get(id)!.step.beforeAttempt = (name, attempt) => {
      if (name === "read-orders-page-1" && attempt === 1) pgState.failConnect = new Error("connection reset");
      else pgState.failConnect = null;
    };
    const run = await wf.start(id);
    expect(run.status).toBe("waiting");
    expect(run.step.attempts).toEqual(["check-starter#1", "read-orders-page-1#1", "read-orders-page-1#2", "save-report#1"]);
    expect((await reportRow(ALPHA, id)).summary.orders).toBe((await expectedTotals(ALPHA, 2025)).orders);
  });

  it("marks the report failed, naming the step, when a step runs out of retries", async () => {
    const res = await callTool(REP, "start_sales_report", { year: 2025 });
    const id = res.structuredContent.reportId;
    wf.runs.get(id)!.step.beforeAttempt = (name) => {
      if (name === "save-report") throw new Error("boom");
    };
    const run = await wf.start(id);
    expect(run.status).toBe("errored");
    expect(run.step.attempts.filter((a) => a.startsWith("save-report"))).toHaveLength(4); // 1 try + 3 retries
    expect(await reportRow(ALPHA, id)).toMatchObject({ status: "failed" });
    const status = await callTool(REP, "get_report_status", { report_id: id });
    expect(status.structuredContent).toMatchObject({ status: "failed", finished: true });
    expect(status.structuredContent.reason).toContain("save-report");
  });

  it("reports a run that stopped with an error as failed even when Neon could not be told", async () => {
    const res = await callTool(REP, "start_sales_report", { year: 2025 });
    const id = res.structuredContent.reportId;
    wf.runs.get(id)!.step.beforeAttempt = () => {
      pgState.failConnect = new Error("neon unreachable");
    };
    const run = await wf.start(id);
    expect(run.status).toBe("errored");
    pgState.failConnect = null;
    expect((await reportRow(ALPHA, id)).status).toBe("queued"); // the failure could not be written
    const status = await callTool(REP, "get_report_status", { report_id: id });
    expect(status.structuredContent).toMatchObject({ status: "failed", finished: true });
    expect(status.content[0].text).toContain("errored");
  });

  it("refuses a year with more orders than a report may read", async () => {
    reportLimits.pageSize = 7;
    reportLimits.maxPages = 2;
    const { id, run } = await startAndRun();
    expect(run.status).toBe("complete");
    expect(run.output).toMatchObject({ outcome: "refused" });
    expect(await reportRow(ALPHA, id)).toMatchObject({ status: "failed" });
    expect(pageReads()).toBe(0);
  });

  it("stops before reading anything when the starter has left the company", async () => {
    const res = await callTool(REP, "start_sales_report", { year: 2025 });
    removeMember(REP.userId);
    const run = await wf.start(res.structuredContent.reportId);
    expect(run.output).toMatchObject({ outcome: "refused" });
    expect(await reportRow(ALPHA, res.structuredContent.reportId)).toMatchObject({ status: "refused" });
    expect(pageReads()).toBe(0);
  });

  it("does nothing for a run with malformed params", async () => {
    await wf.binding.create({ id: "rpt-000000000000", params: { v: 1, kind: "sales-report", envelope: { orgId: ALPHA }, reportId: "x" } });
    const run = await wf.start("rpt-000000000000");
    expect(run.output).toEqual({ outcome: "malformed" });
    expect(run.step.attempts).toEqual([]);
    expect(pgState.clientsOpened).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Approval and publishing
// ---------------------------------------------------------------------------
describe("approval and publishing", () => {
  it("only admins approve; a member gets forbidden and no event is sent", async () => {
    const { id } = await startAndRun();
    const res = await callTool(REP, "approve_report", { report_id: id });
    expect(res.structuredContent).toMatchObject({ error: "forbidden", status: 403 });
    expect(wf.calls).not.toContain(`sendEvent:${id}`);
  });

  it("can't approve a report that is still being prepared", async () => {
    const res = await callTool(REP, "start_sales_report", { year: 2025 });
    const approve = await callTool(ADMIN, "approve_report", { report_id: res.structuredContent.reportId });
    expect(approve.structuredContent).toMatchObject({ error: "not_awaiting_approval", status: "queued" });
  });

  it("an admin's approval publishes the report and records who approved it", async () => {
    const { id } = await startAndRun();
    const approve = await callTool(ADMIN, "approve_report", { report_id: id });
    expect(approve.isError).toBeFalsy();
    expect(wf.runs.get(id)!.step.inbox).toEqual([
      { type: APPROVAL_EVENT, payload: { approverId: ADMIN.userId, orgId: ALPHA, requestId: expect.any(String) } },
    ]);
    const run = await wf.deliverAndFinish(id);
    expect(run.output).toEqual({ outcome: "published" });
    const row = await reportRow(ALPHA, id);
    expect(row).toMatchObject({ status: "published", approved_by: ADMIN.userId });
    expect(row.published_at).toBeTruthy();
    const status = await callTool(REP, "get_report_status", { report_id: id });
    expect(status.structuredContent).toMatchObject({ status: "published", finished: true, approvedBy: ADMIN.userId });
    expect(status.structuredContent.summary).toBeTruthy();
  });

  it("authority at run time: an approver demoted between approval and publish does not publish the report", async () => {
    const { id } = await startAndRun();
    expect((await callTool(ADMIN, "approve_report", { report_id: id })).isError).toBeFalsy();
    setRole(ADMIN.userId, "member"); // demoted after approving, before the publish step runs
    const run = await wf.deliverAndFinish(id);
    expect(run.output).toMatchObject({ outcome: "refused" });
    const row = await reportRow(ALPHA, id);
    expect(row).toMatchObject({ status: "refused", approved_by: null, published_at: null });
    expect(row.reason).toContain("no longer an admin");
    const status = await callTool(REP, "get_report_status", { report_id: id });
    expect(status.content[0].text).toContain("was refused");
  });

  it("authority at run time: a starter removed between approval and publish does not get the report published", async () => {
    const { id } = await startAndRun();
    await callTool(ADMIN, "approve_report", { report_id: id });
    removeMember(REP.userId);
    const run = await wf.deliverAndFinish(id);
    expect(run.output).toMatchObject({ outcome: "refused" });
    expect(await reportRow(ALPHA, id)).toMatchObject({ status: "refused", published_at: null });
  });

  it("an approval event for another company is refused", async () => {
    const { id } = await startAndRun();
    const instance = await wf.binding.get(id);
    await instance.sendEvent({ type: APPROVAL_EVENT, payload: { approverId: BETA_ADMIN.userId, orgId: BETA, requestId: "forged" } });
    const run = await wf.deliverAndFinish(id);
    expect(run.output).toMatchObject({ outcome: "refused" });
    expect(await reportRow(ALPHA, id)).toMatchObject({ status: "refused", approved_by: null });
  });

  it("expires when nobody approves in time", async () => {
    const { id } = await startAndRun();
    const run = await wf.expireAndFinish(id);
    expect(run.output).toMatchObject({ outcome: "expired" });
    expect(await reportRow(ALPHA, id)).toMatchObject({ status: "expired" });
    const approve = await callTool(ADMIN, "approve_report", { report_id: id });
    expect(approve.structuredContent.error).toBe("not_awaiting_approval");
  });

  it("publishing twice (a retried step) changes nothing the second time", async () => {
    const { id } = await startAndRun();
    await callTool(ADMIN, "approve_report", { report_id: id });
    await wf.deliverAndFinish(id);
    const first = await reportRow(ALPHA, id);
    const params = wf.runs.get(id)!.params as ReportParams;
    const again = await publishReport(env, params, { approverId: ADMIN.userId, orgId: ALPHA, requestId: "retry" });
    expect(again).toEqual({ outcome: "skipped", status: "published" });
    expect(await reportRow(ALPHA, id)).toEqual(first);
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation
// ---------------------------------------------------------------------------
describe("tenant isolation", () => {
  it("another company's admin gets 'not found' for status and approval, and the Workflow is never asked", async () => {
    const { id } = await startAndRun();
    const before = wf.calls.length;
    for (const tool of ["get_report_status", "approve_report"]) {
      const res = await callTool(BETA_ADMIN, tool, { report_id: id });
      expect(res.structuredContent.error, tool).toBe("report_not_found");
      expect(res.content[0].text).not.toContain(ALPHA);
    }
    expect(wf.calls.slice(before)).toEqual([]);
    const list = await callTool(BETA_ADMIN, "get_report_status", {});
    expect(list.structuredContent.reports.map((r: any) => r.reportId)).not.toContain(id);
    expect((await reportRow(ALPHA, id)).status).toBe("awaiting_approval");
  });

  it("members see only their own reports; admins see all of their company's", async () => {
    const mine = await startAndRun(REP);
    const theirs = await startAndRun(REP2);
    const repList = (await callTool(REP, "get_report_status", {})).structuredContent.reports.map((r: any) => r.reportId);
    expect(repList).toContain(mine.id);
    expect(repList).not.toContain(theirs.id);
    expect((await callTool(REP, "get_report_status", { report_id: theirs.id })).structuredContent.error).toBe("report_not_found");
    const adminList = (await callTool(ADMIN, "get_report_status", {})).structuredContent.reports.map((r: any) => r.reportId);
    expect(adminList).toEqual(expect.arrayContaining([mine.id, theirs.id]));
  });

  it("a report reads only its own company's orders", async () => {
    // B gets an extra order in 2025 that A must never count.
    await db.exec(`
      INSERT INTO orders (org_id, order_number, customer_id, order_date)
        SELECT 'co-beta', 'BETA-ONLY-1', customer_id, '2025-06-01' FROM customers WHERE org_id = 'co-beta' LIMIT 1;
      INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price)
        SELECT 'co-beta', 'BETA-ONLY-1', sku, 1000, 999 FROM products WHERE org_id = 'co-beta' LIMIT 1;`);
    const { id } = await startAndRun(REP);
    expect((await reportRow(ALPHA, id)).summary.revenue).toBe((await expectedTotals(ALPHA, 2025)).revenue);
    const b = await startAndRun(BETA_ADMIN);
    expect((await reportRow(BETA, b.id)).summary.revenue).toBe((await expectedTotals(BETA, 2025)).revenue);
    expect((await reportRow(BETA, b.id)).summary.revenue).not.toBe((await reportRow(ALPHA, id)).summary.revenue);
  });

  it("every statement on a business table filters on org_id = $1, run as the connector under row-level security", async () => {
    const { id } = await startAndRun();
    await callTool(ADMIN, "approve_report", { report_id: id });
    await wf.deliverAndFinish(id);
    await callTool(ADMIN, "get_report_status", { report_id: id });
    const business = pgState.log.filter((l) => /\b(FROM|JOIN|INTO|UPDATE)\s+(sales_reports|orders|order_items|products|customers)\b/i.test(l.text));
    expect(business.length).toBeGreaterThan(5);
    for (const l of business) {
      expect(/org_id\s*=\s*\$1\b/.test(l.text) || /^\s*INSERT INTO\s+\S+\s*\(\s*org_id\s*,[\s\S]*VALUES\s*\(\s*\$1\s*,/i.test(l.text), l.text).toBe(true);
    }
    expect(pgState.log.filter((l) => l.text.includes("set_config('app.tenant_id'")).every((l) => l.params[0] === ALPHA)).toBe(true);
  });
});
