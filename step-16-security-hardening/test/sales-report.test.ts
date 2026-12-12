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

function ctx(role: "member" | "admin" = "member") {
  return { orgId: "org-1", userId: "user-1", role, tier: "shared" } as any;
}

function fakeWorkflow(resultRows: () => Promise<{ rows: Record<string, unknown>[] }>) {
  const create = vi.fn(async (_opts: { params: unknown }) => ({ id: "run-1" }));
  const sendEvent = vi.fn(async (_e: { type: string; payload?: unknown }) => undefined);
  const status = vi.fn(async () => ({ status: "running", step: "load-orders" }));
  const get = vi.fn(() => ({ status, sendEvent }));
  return { binding: { create, get }, create, get, status, sendEvent, resultRows: resultRows };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockImplementation(async () => ({ rows: [] }));
});

describe("sales report tools", () => {
  it("start_sales_report creates a run with the tenant envelope and returns its ID", async () => {
    const wf = fakeWorkflow(async () => ({ rows: [] }));
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["start_sales_report"];

    const res = await tool.handler({ year: 2025 });

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent.runId).toBe("run-1");
    expect(wf.create).toHaveBeenCalledTimes(1);
    const params = (wf.create.mock.calls[0][0] as { params: Record<string, unknown> }).params;
    expect(params.orgId).toBe("org-1");
    expect(params.userId).toBe("user-1");
    expect(params.year).toBe(2025);
    const inserted = mockQuery.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO reports"));
    expect(inserted).toBe(true);
  });

  it("get_report_status does not reveal another company's run", async () => {
    const wf = fakeWorkflow(async () => ({ rows: [] }));
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["get_report_status"];
    mockQuery.mockImplementation(async () => ({ rows: [] }));

    const res = await tool.handler({ run_id: "someone-elses-run" });

    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("report_run_not_found");
    expect(wf.get).not.toHaveBeenCalled();
  });

  it("approve_report refuses a non-admin", async () => {
    const wf = fakeWorkflow(async () => ({ rows: [{ report_id: "run-1" }] }));
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx("member"));
    const tool = (server as any)._registeredTools["approve_report"];

    const res = await tool.handler({ run_id: "run-1" });

    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("forbidden");
    expect(wf.sendEvent).not.toHaveBeenCalled();
  });

  it("approve_report sends the approval event for an admin's own company run", async () => {
    const wf = fakeWorkflow(async () => ({ rows: [{ report_id: "run-1" }] }));
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx("admin"));
    const tool = (server as any)._registeredTools["approve_report"];
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes("SELECT report_id FROM reports")) return { rows: [{ report_id: "run-1" }] };
      return { rows: [] };
    });

    const res = await tool.handler({ run_id: "run-1" });

    expect(res.isError).toBeUndefined();
    expect(wf.sendEvent).toHaveBeenCalledWith({ type: "approval", payload: { approverId: "user-1" } });
  });

  it("approve_report does not send an event for another company's run", async () => {
    const wf = fakeWorkflow(async () => ({ rows: [] }));
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx("admin"));
    const tool = (server as any)._registeredTools["approve_report"];
    mockQuery.mockImplementation(async () => ({ rows: [] }));

    const res = await tool.handler({ run_id: "guessed-run" });

    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("report_run_not_found");
    expect(wf.sendEvent).not.toHaveBeenCalled();
  });
});
