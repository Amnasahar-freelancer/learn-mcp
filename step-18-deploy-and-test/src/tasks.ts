// Step 14: sales reports as MCP tasks (the Tasks extension,
// io.modelcontextprotocol/tasks), still run by the step 13 Workflow.
//
//   generate_sales_report   for a client that declares the extension in this
//                           request's capabilities: starts the Workflow and
//                           returns a task (resultType "task") whose taskId is
//                           the report ID, which is also the run's instance ID.
//                           For any other client it answers like
//                           start_sales_report, which stays as the fallback.
//   tasks/get               the task's status, mapped from the report in Neon
//                           (and the run's own status), its result once it is
//                           completed, its error once it failed, and the size
//                           question while it is in input_required.
//   tasks/update            the starter's answer to the size question.
//   tasks/cancel            terminates the Workflow run, then records it.
//
// The SDK we use (@modelcontextprotocol/server 2.4) carries the 2025-11-25
// task vocabulary but no runtime for the extension, so these handlers are our
// own, registered on the low-level server for each request.
//
// Ownership (AGENTS.md, "Background work"): every tasks/* request finds the
// report in Neon first, AS THE CALLER'S COMPANY (row-level security, and
// org_id = $1). A task ID of another company, or of another member's report,
// gets the same "not found" error as an ID that never existed, and the
// Workflow is never asked about it.
import { z } from "zod";
import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { runAsTenant, type ToolResult } from "./db.js";
import type { Env, TenantContext } from "./env.js";
import {
  APPROVAL_TIMEOUT,
  SIZE_TIMEOUT,
  answerSizeQuestion,
  cancelReportCore,
  describeSummary,
  effectiveStatus,
  findReports,
  reportStatusContent,
  startReportInput,
  startSalesReport,
  statusLine,
  yearsLabel,
  type ReportRow,
} from "./reports.js";
import { safeError } from "./redact.js";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** The key of the one input a report task can ask for. */
export const SIZE_INPUT_KEY = "confirm_report_size";
/** A task lives as long as its longest possible wait (size question, then approval), plus a day. */
export const TASK_TTL_MS = (1 + 7 + 1) * 86_400_000;
export const TASK_POLL_INTERVAL_MS = 5_000;

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** A report's status as a task's status. The task is the whole job: build, approve, publish. */
export function taskStatusFor(reportStatus: string): TaskStatus {
  switch (reportStatus) {
    case "awaiting_input":
      return "input_required";
    case "published":
      return "completed";
    case "refused":
    case "expired":
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      // queued, running and awaiting_approval: the job is still going.
      return "working";
  }
}

/** Did the client declare the Tasks extension in THIS request's capabilities? Never return a task to a client that did not. */
export function clientSupportsTasks(ctx: unknown): boolean {
  const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } })?.mcpReq?.envelope;
  const caps = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  return Boolean(caps?.extensions && TASKS_EXTENSION in caps.extensions);
}

/** The size question, as an elicitation form the client shows the user. */
export function sizeQuestion(row: Pick<ReportRow, "year" | "to_year" | "orders_total">) {
  const years = (row.to_year ?? row.year) - row.year + 1;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message:
        `This sales report covers ${yearsLabel(row.year, row.to_year)} (${years} years) and ${row.orders_total ?? "an unknown number of"} orders. ` +
        `Reading them takes longer than a one-year report. Continue? If nobody answers within ${SIZE_TIMEOUT}, it is cancelled.`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            title: "Build this report",
            description: `Yes: read all ${row.orders_total ?? ""} orders and build the report. No: cancel it.`,
          },
        },
        required: ["confirm"],
      },
    },
  };
}

/** The task's state, as tasks/get returns it. */
export function taskState(row: ReportRow, status: string, reason: string | null) {
  const taskStatus = taskStatusFor(status);
  const base = {
    taskId: row.report_id,
    status: taskStatus,
    statusMessage: statusLine(row, status, reason),
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: TASK_POLL_INTERVAL_MS,
  };
  if (taskStatus === "input_required") return { ...base, inputRequests: { [SIZE_INPUT_KEY]: sizeQuestion(row) } };
  if (taskStatus === "completed") {
    // What generate_sales_report would have returned had it run synchronously.
    const result: ToolResult = {
      content: [{ type: "text", text: [statusLine(row, status, reason), row.summary ? describeSummary(row.summary) : ""].filter(Boolean).join("\n") }],
      structuredContent: reportStatusContent(row, status, reason),
    };
    return { ...base, result };
  }
  if (taskStatus === "failed") return { ...base, error: { code: ProtocolErrorCode.InternalError, message: reason ?? `The report ${status}.` } };
  return base;
}

const taskIdParams = z.object({ taskId: z.string().min(1).max(200) }).loose();

/** The answer to the size question: an elicitation result. Only an explicit "accept" with confirm: true goes ahead. */
const sizeResponse = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.object({ confirm: z.boolean() }).loose().optional(),
});

function taskNotFound(taskId: string): ProtocolError {
  // The same answer whether the task never existed or belongs to someone else.
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `No task ${taskId.slice(0, 40)} was found for you in this company.`, { taskId: taskId.slice(0, 40) });
}

async function ownTask(env: Env, auth: TenantContext, taskId: string): Promise<ReportRow> {
  if (!/^rpt-[0-9a-f]{12}$/.test(taskId)) throw taskNotFound(taskId);
  const row = await runAsTenant(env, auth, "read", async (query) => (await findReports(query, auth, taskId))[0] ?? null);
  if (!row) throw taskNotFound(taskId);
  return row;
}

/** A database or Workflows failure becomes a recoverable internal error that names nothing internal. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    console.error("tasks: request failed:", safeError(error));
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The task service hit a temporary error. Please try again in a moment.");
  }
}

/** The task handlers, the capability and generate_sales_report. Built per request from the verified tenant context. */
export function registerReportTasks(
  server: McpServer,
  env: Env,
  auth: TenantContext,
  rateLimit: (env: Env, auth: TenantContext, tool: string) => Promise<ToolResult | null>,
  screenUri: string,
): void {
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.server.setRequestHandler("tasks/get", { params: taskIdParams }, (params) =>
    guarded(async () => {
      const row = await ownTask(env, auth, params.taskId);
      const { status, reason } = await effectiveStatus(env, row);
      return taskState(row, status, reason);
    }),
  );

  // The SDK lifts `inputResponses` off every request before the handler runs
  // (it is the 2026-07-28 multi-round-trip field), keeping only bare response
  // objects, and hands them over as ctx.mcpReq.inputResponses, unvalidated.
  server.server.setRequestHandler("tasks/update", { params: taskIdParams }, (params, ctx) =>
    guarded(async () => {
      await ownTask(env, auth, params.taskId);
      const responses = (ctx as { mcpReq?: { inputResponses?: Record<string, unknown> } }).mcpReq?.inputResponses ?? {};
      // Responses for keys we never asked about are ignored, as the extension says.
      const raw = responses[SIZE_INPUT_KEY];
      if (raw === undefined) return {};
      const answer = sizeResponse.safeParse(raw);
      if (!answer.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to ${SIZE_INPUT_KEY} must be an elicitation result.`);
      const accepted = answer.data.action === "accept" && answer.data.content?.confirm === true;
      const outcome = await answerSizeQuestion(env, auth, params.taskId, accepted);
      if (outcome === "not_found") throw taskNotFound(params.taskId);
      if (outcome === "not_starter") {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the person who started this report can answer its question.");
      }
      // "not_waiting": the question was already answered (or the task ended): ignored.
      return {};
    }),
  );

  server.server.setRequestHandler("tasks/cancel", { params: taskIdParams }, (params) =>
    guarded(async () => {
      await ownTask(env, auth, params.taskId);
      const outcome = await cancelReportCore(env, auth, params.taskId);
      if (!outcome.found) throw taskNotFound(params.taskId);
      return {};
    }),
  );

  registerAppTool(
    server,
    "generate_sales_report",
    {
      description:
        "Use this when the user wants a full sales report for one or more whole years (\"build the 2025 annual report\", \"report on 2023 to 2025\"). " +
        "It runs as a background task that reads every order in those years, adds up revenue by month, product and customer, and is published once an admin approves it with approve_report. " +
        "Clients that support MCP tasks get a task to follow; others get a report ID to follow with get_report_status. " +
        "A report over more than one year first asks the user to confirm its size. Each call starts a NEW report.",
      inputSchema: startReportInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: screenUri } },
    },
    async (input, ctx) => {
      const limited = await rateLimit(env, auth, "generate_sales_report");
      if (limited) return limited;
      if (!clientSupportsTasks(ctx)) return startSalesReport(env, auth, input, "fallback");
      let started: { reportId: string; createdAt: string; year: number; toYear: number | null } | null = null;
      const result = await startSalesReport(env, auth, input, "task", (s) => (started = s));
      if (!started || result.isError) return result;
      const s = started as { reportId: string; createdAt: string; year: number; toYear: number | null };
      // The task exists (the report row and its run are created) before this answer is sent.
      return {
        resultType: "task",
        taskId: s.reportId,
        status: "working",
        statusMessage: `Report ${s.reportId} for ${yearsLabel(s.year, s.toYear)} started. It is published after an admin approves it (approve_report), within ${APPROVAL_TIMEOUT} of being ready.`,
        createdAt: s.createdAt,
        lastUpdatedAt: s.createdAt,
        ttlMs: TASK_TTL_MS,
        pollIntervalMs: TASK_POLL_INTERVAL_MS,
      } as never;
    },
  );
}

