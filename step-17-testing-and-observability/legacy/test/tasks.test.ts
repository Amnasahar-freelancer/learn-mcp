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

import { createServer, mapWorkflowStatusToTask } from "../src/index.js";

function ctx() {
  return { orgId: "org-1", userId: "user-1", role: "admin", tier: "shared" } as any;
}

function fakeWorkflow(taskRow: Record<string, unknown> | null) {
  const terminate = vi.fn(async () => undefined);
  const status = vi.fn(async () => ({ status: "running", step: "load-orders" }));
  const get = vi.fn(() => ({ status, terminate }));
  const create = vi.fn(async () => ({ id: "run-1" }));
  const binding = { create, get };
  return { binding, create, get, status, terminate, taskRow };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockQuery.mockImplementation(async () => ({ rows: [] }));
});

describe("mapWorkflowStatusToTask", () => {
  it("maps Workflow states to the task lifecycle", () => {
    expect(mapWorkflowStatusToTask("complete")).toBe("completed");
    expect(mapWorkflowStatusToTask("errored")).toBe("failed");
    expect(mapWorkflowStatusToTask("terminated")).toBe("cancelled");
    expect(mapWorkflowStatusToTask("waiting")).toBe("input_required");
    expect(mapWorkflowStatusToTask("running")).toBe("working");
  });
});

describe("sales report tasks", () => {
  it("start_report_task records a task and returns a handle", async () => {
    const wf = fakeWorkflow(null);
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["start_report_task"];
    mockQuery.mockImplementation(async () => ({ rows: [] }));

    const res = await tool.handler({ year: 2025 });

    expect(res.isError).toBeUndefined();
    expect(typeof res.structuredContent.taskId).toBe("string");
    expect(res.structuredContent.runId).toBe("run-1");
    const insertedTask = mockQuery.mock.calls.some(([sql]) => String(sql).includes("INSERT INTO tasks"));
    expect(insertedTask).toBe(true);
  });

  it("get_task does not reveal another company's task", async () => {
    const wf = fakeWorkflow(null);
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["get_task"];
    mockQuery.mockImplementation(async () => ({ rows: [] }));

    const res = await tool.handler({ task_id: "someone-elses-task" });

    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("task_not_found");
  });

  it("cancel_task terminates the Workflow run behind the task", async () => {
    const wf = fakeWorkflow({ task_id: "task-1", workflow_run_id: "run-1", status: "working" });
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["cancel_task"];
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes("SELECT workflow_run_id, status FROM tasks")) {
        return { rows: [{ workflow_run_id: "run-1", status: "working" }] };
      }
      return { rows: [] };
    });

    const res = await tool.handler({ task_id: "task-1" });

    expect(res.isError).toBeUndefined();
    expect(wf.get).toHaveBeenCalledWith("run-1");
    expect(wf.terminate).toHaveBeenCalledTimes(1);
    expect(res.structuredContent.status).toBe("cancelled");
  });

  it("cancel_task refuses another company's task without terminating anything", async () => {
    const wf = fakeWorkflow(null);
    const env: any = { DATABASE_URL: "postgresql://u:p@localhost/db", SALES_REPORT_WORKFLOW: wf.binding };
    const server = createServer(env, ctx());
    const tool = (server as any)._registeredTools["cancel_task"];
    mockQuery.mockImplementation(async () => ({ rows: [] }));

    const res = await tool.handler({ task_id: "guessed-task" });

    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("task_not_found");
    expect(wf.terminate).not.toHaveBeenCalled();
  });
});
