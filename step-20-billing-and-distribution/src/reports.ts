// Step 13: durable year-end sales reports on Cloudflare Workflows.
// Step 14: the same reports as MCP tasks (see tasks.ts). This file adds
// reports over several years, the size question a task asks in
// input_required (wait-for-size-confirmation), and cancellation.
//
//   start_sales_report   records the report in Neon (status "queued"), starts
//                        one Workflow run for it and answers at once with its
//                        report ID (which is also the run's instance ID).
//   SalesReportWorkflow  check-starter -> read-orders-page-1..N -> save-report
//                        -> wait-for-approval (step.waitForEvent) -> publish-report.
//                        Each step.do's result is saved by Workflows, so a
//                        crash or a redeploy resumes the run at the next step
//                        instead of reading the year again.
//   get_report_status    the step it is on, pages read, the summary once it
//                        is ready, and any error.
//   approve_report       admins only: sends the approval event to the run.
//
// Tenancy rules (AGENTS.md, "Background work" and "Authority at run time"):
//   * The run's params are the tenant envelope (orgId, userId, requestId) from
//     the verified token, plus the report ID and year. Nothing else.
//   * Every step's queries run through runAsTenant: the company's own
//     database (the tenant router), with row-level security set for that
//     transaction. A step never takes a company from anywhere but the envelope.
//   * The publish step re-reads D1 RIGHT BEFORE publishing: the approver must
//     still be an admin of the company and the starter still a member. If
//     either right is gone, the report is marked refused with the reason and
//     nothing is published. The check is inside the same step as the publish,
//     so a retried publish checks again.
//   * Status and approval look the report up in Neon first, as the caller's
//     company: another company's report is "not found" before the Workflow is
//     ever asked about it.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { z } from "zod";
import type { Env, TenantContext, Tier, WorkflowRunStatus } from "./env.js";
import { asErrorResult, asTextResult, forTenant, runAsTenant, ToolError, type Query, type ToolResult } from "./db.js";
import { formatCell } from "./sales.js";
import { makeEnvelope, type TenantEnvelope } from "./tenant.js";
import { PLAN_CANCELLED, planCancelledSince } from "./billing.js";
import { confirmationTokenInput } from "./security.js";
import { safeError } from "./redact.js";
import { span } from "./observability.js";

// ---------------------------------------------------------------------------
// Names and limits
// ---------------------------------------------------------------------------

/** The Workflow's name carries the step number, so a later step (which copies this code) never runs this step's reports. */
export const SALES_REPORT_WORKFLOW = "learn-mcp-step-20-sales-report";
/** The event type approve_report sends and the publish step waits for. */
export const APPROVAL_EVENT = "report-approval";
/** How long a finished report waits for an admin's approval before it expires. A waiting run uses no CPU. */
export const APPROVAL_TIMEOUT = "7 days";
/** Step 14: the event tasks/update (or the fallback) sends with the starter's answer to the size question. */
export const SIZE_EVENT = "report-size-confirmation";
/** How long a report over several years waits for its starter to confirm the size. */
export const SIZE_TIMEOUT = "1 day";
/** A report covers at most this many whole years. */
export const MAX_REPORT_YEARS = 5;

/**
 * pageSize: orders read per page (one step each), small enough for a quick
 * transaction and a small saved result. maxPages: at most this many pages
 * (20,000 orders in a year); a bigger year is refused with a reason.
 * An object only so the tests can use small pages; the server never changes it.
 */
export const reportLimits = { pageSize: 500, maxPages: 40 };

/** Every step: 3 retries, 10 s then 20 s then 40 s, and at most a minute per attempt. */
export const STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

const REPORT_ID = /^rpt-[0-9a-f]{12}$/;
export const FINAL = new Set(["published", "refused", "expired", "failed", "cancelled"]);
const TOP_N = 10;

export function newReportId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `rpt-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// ---------------------------------------------------------------------------
// The run's params and the approval event
// ---------------------------------------------------------------------------

const envelopeSchema = z.object({
  orgId: z.string().min(1).max(200),
  userId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(100),
});

export const reportParamsSchema = z.object({
  v: z.literal(1),
  kind: z.literal("sales-report"),
  envelope: envelopeSchema,
  reportId: z.string().regex(REPORT_ID),
  year: z.number().int().min(2000).max(2100),
  /** Step 14: the last year covered, when the report covers several (NULL: just `year`). */
  toYear: z.number().int().min(2000).max(2100).optional(),
  /** Step 14: the starter already confirmed the size in the call that started it (the two-call fallback). */
  sizeConfirmed: z.boolean().optional(),
});
export type ReportParams = z.infer<typeof reportParamsSchema>;

/** The answer to the size question, as tasks/update (or the fallback) sends it. */
export const sizeAnswerSchema = z.object({
  userId: z.string().min(1).max(200),
  orgId: z.string().min(1).max(200),
  accepted: z.boolean(),
  requestId: z.string().min(1).max(100),
});
export type SizeAnswer = z.infer<typeof sizeAnswerSchema>;

export const approvalPayloadSchema = z.object({
  approverId: z.string().min(1).max(200),
  orgId: z.string().min(1).max(200),
  requestId: z.string().min(1).max(100),
});
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;

// ---------------------------------------------------------------------------
// Pages and the summary (pure functions: the same input always gives the same output)
// ---------------------------------------------------------------------------

type Totals = { orders: number; units: number; cents: number };

/** What one page step saves: its partial totals and where the next page starts. */
export type PageResult = {
  page: number;
  orders: number;
  lastDate: string | null;
  lastNumber: string | null;
  months: Record<string, Totals>;
  products: Record<string, { units: number; cents: number }>;
  customers: Record<string, { orders: number; cents: number }>;
};

type PageRow = { order_number: string; order_date: string; customer_id: string; sku: string | null; quantity: number | null; cents: string | null };

/** Add up one page's rows (one row per order line; an order without lines still counts as an order). */
export function aggregatePage(page: number, rows: PageRow[]): PageResult {
  const result: PageResult = { page, orders: 0, lastDate: null, lastNumber: null, months: {}, products: {}, customers: {} };
  let previous: string | null = null;
  for (const r of rows) {
    const month = r.order_date.slice(0, 7);
    const m = (result.months[month] ??= { orders: 0, units: 0, cents: 0 });
    const c = (result.customers[r.customer_id] ??= { orders: 0, cents: 0 });
    if (r.order_number !== previous) {
      result.orders++;
      m.orders++;
      c.orders++;
      previous = r.order_number;
    }
    const units = r.quantity ?? 0;
    const cents = Number(r.cents ?? 0);
    m.units += units;
    m.cents += cents;
    c.cents += cents;
    if (r.sku) {
      const p = (result.products[r.sku] ??= { units: 0, cents: 0 });
      p.units += units;
      p.cents += cents;
    }
    result.lastDate = r.order_date;
    result.lastNumber = r.order_number;
  }
  return result;
}

export type ReportSummary = {
  year: number;
  /** Step 14: the last year covered when the report spans several; null for one year. */
  toYear: number | null;
  orders: number;
  units: number;
  revenue: string;
  months: { month: string; orders: number; units: number; revenue: string }[];
  bestMonth: { month: string; revenue: string } | null;
  topProducts: { sku: string; name: string; units: number; revenue: string }[];
  topCustomers: { name: string; orders: number; revenue: string }[];
};

const money = (cents: number) => (cents / 100).toFixed(2);

/** Merge every page's totals into the report. Ties are broken by name, so the order never depends on the page order. */
export function mergePages(
  year: number,
  pages: PageResult[],
  names: { products: Record<string, string>; customers: Record<string, string> } = { products: {}, customers: {} },
  toYear: number | null = null,
): ReportSummary {
  const months = new Map<string, Totals>();
  const products = new Map<string, { units: number; cents: number }>();
  const customers = new Map<string, { orders: number; cents: number }>();
  for (const p of pages) {
    for (const [k, v] of Object.entries(p.months)) {
      const t = months.get(k) ?? { orders: 0, units: 0, cents: 0 };
      months.set(k, { orders: t.orders + v.orders, units: t.units + v.units, cents: t.cents + v.cents });
    }
    for (const [k, v] of Object.entries(p.products)) {
      const t = products.get(k) ?? { units: 0, cents: 0 };
      products.set(k, { units: t.units + v.units, cents: t.cents + v.cents });
    }
    for (const [k, v] of Object.entries(p.customers)) {
      const t = customers.get(k) ?? { orders: 0, cents: 0 };
      customers.set(k, { orders: t.orders + v.orders, cents: t.cents + v.cents });
    }
  }
  const monthRows = [...months.entries()].sort(([a], [b]) => a.localeCompare(b));
  const totals = monthRows.reduce((s, [, v]) => ({ orders: s.orders + v.orders, units: s.units + v.units, cents: s.cents + v.cents }), {
    orders: 0,
    units: 0,
    cents: 0,
  });
  const best = monthRows.reduce<[string, Totals] | null>((b, row) => (!b || row[1].cents > b[1].cents ? row : b), null);
  return {
    year,
    toYear,
    orders: totals.orders,
    units: totals.units,
    revenue: money(totals.cents),
    months: monthRows.map(([month, v]) => ({ month, orders: v.orders, units: v.units, revenue: money(v.cents) })),
    bestMonth: best ? { month: best[0], revenue: money(best[1].cents) } : null,
    topProducts: [...products.entries()]
      .sort(([a, x], [b, y]) => y.cents - x.cents || a.localeCompare(b))
      .slice(0, TOP_N)
      .map(([sku, v]) => ({ sku, name: names.products[sku] ?? sku, units: v.units, revenue: money(v.cents) })),
    topCustomers: [...customers.entries()]
      .sort(([a, x], [b, y]) => y.cents - x.cents || a.localeCompare(b))
      .slice(0, TOP_N)
      .map(([id, v]) => ({ name: names.customers[id] ?? `customer ${id}`, orders: v.orders, revenue: money(v.cents) })),
  };
}

// ---------------------------------------------------------------------------
// Authority, read from D1 at the moment it is needed
// ---------------------------------------------------------------------------

async function roleIn(env: Env, orgId: string, userId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE organization_id = ? AND user_id = ? LIMIT 1")
    .bind(orgId, userId)
    .first<{ role?: string }>();
  return row ? (row.role ?? "member") : null;
}

async function tierFor(env: Env, orgId: string): Promise<Tier> {
  const row = await env.DB.prepare("SELECT tier FROM tenant_registry WHERE org_id = ? LIMIT 1").bind(orgId).first<{ tier?: string }>();
  return row?.tier === "enterprise" ? "enterprise" : "shared";
}

/** The context a step's queries run under: the envelope's company, on that company's own database. */
async function runContext(env: Env, envelope: TenantEnvelope): Promise<TenantContext> {
  return { orgId: envelope.orgId, userId: envelope.userId, role: "member", tier: await tierFor(env, envelope.orgId) };
}

const STARTER_GONE = "The user who started this report is no longer a member of this company, so it was not finished.";

/** The years covered, as a half-open date range [from, to). */
function yearRange(p: Pick<ReportParams, "year" | "toYear">) {
  return { from: `${p.year}-01-01`, to: `${(p.toYear ?? p.year) + 1}-01-01` };
}

/** A report over more than one year asks its starter to confirm the size first, unless they already did. */
export function needsSizeConfirmation(p: Pick<ReportParams, "year" | "toYear" | "sizeConfirmed">): boolean {
  return (p.toYear ?? p.year) > p.year && !p.sizeConfirmed;
}

export const yearsLabel = (year: number, toYear?: number | null) => (toYear && toYear > year ? `${year} to ${toYear}` : String(year));

// ---------------------------------------------------------------------------
// The steps. Each is safe to run twice: it either reads, or sets the same
// values again, or is guarded by the report's current status.
// ---------------------------------------------------------------------------

export type StartResult = { allowed: true; pagesTotal: number; orders: number; needsConfirmation: boolean } | { allowed: false; reason: string };

/** check-starter: the starter must still be a member. Counts the year's orders and marks the report running. */
export async function checkStarter(env: Env, p: ReportParams): Promise<StartResult> {
  const { envelope, reportId } = p;
  const role = await roleIn(env, envelope.orgId, envelope.userId);
  const ctx = await runContext(env, envelope);
  const { from, to } = yearRange(p);
  return runAsTenant(env, ctx, "write", async (query) => {
    if (!role) {
      await setOutcome(query, envelope, reportId, "refused", STARTER_GONE);
      return { allowed: false as const, reason: STARTER_GONE };
    }
    // Step 20: a paid plan cancelled after this report was started stops it here.
    const [started] = await query<{ created_at: string | Date }>("SELECT created_at FROM sales_reports WHERE org_id = $1 AND report_id = $2", [envelope.orgId, reportId]);
    if (started && (await planCancelledSince(query, envelope.orgId, started.created_at))) {
      await setOutcome(query, envelope, reportId, "refused", PLAN_CANCELLED);
      return { allowed: false as const, reason: PLAN_CANCELLED };
    }
    const [{ n }] = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date",
      [envelope.orgId, from, to],
    );
    const pagesTotal = Math.ceil(n / reportLimits.pageSize);
    if (pagesTotal > reportLimits.maxPages) {
      const reason = `${yearsLabel(p.year, p.toYear)} has ${n} orders; a report can read at most ${reportLimits.maxPages * reportLimits.pageSize}.`;
      await setOutcome(query, envelope, reportId, "failed", reason);
      return { allowed: false as const, reason };
    }
    // Step 14: a report over several years stops here, in input_required,
    // until its starter confirms the size (or it is cancelled).
    const needsConfirmation = needsSizeConfirmation(p);
    await query(
      `UPDATE sales_reports SET status = $3, current_step = $4, pages_total = $5, orders_total = $6, updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status IN ('queued', 'running')`,
      [envelope.orgId, reportId, needsConfirmation ? "awaiting_input" : "running", needsConfirmation ? "confirm-size" : "check-starter", pagesTotal, n],
    );
    return { allowed: true as const, pagesTotal, orders: n, needsConfirmation };
  });
}

const PAGE_SQL = `
  WITH page AS (
    SELECT o.order_number, o.order_date, o.customer_id
    FROM orders AS o
    WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
      -- Keyset pagination: strictly after the previous page's last order.
      AND ($4::date IS NULL OR (o.order_date, o.order_number) > ($4::date, $5::text))
    ORDER BY o.order_date, o.order_number
    LIMIT $6
  )
  SELECT p.order_number, p.order_date::text AS order_date, p.customer_id::text AS customer_id,
         oi.sku, oi.quantity, round(oi.quantity * oi.unit_price * 100)::bigint::text AS cents
  FROM page AS p
  LEFT JOIN order_items AS oi ON oi.org_id = $1 AND oi.order_number = p.order_number
  ORDER BY p.order_date, p.order_number, oi.sku`;

/** read-orders-page-N: one page of the year's orders, added up. Reads, plus a progress counter set to the same value on a retry. */
export async function readPage(
  env: Env,
  p: ReportParams,
  page: number,
  cursor: { date: string; number: string } | null,
): Promise<PageResult> {
  const { envelope, reportId } = p;
  const ctx = await runContext(env, envelope);
  const { from, to } = yearRange(p);
  return runAsTenant(env, ctx, "write", async (query) => {
    const rows = await query<PageRow>(PAGE_SQL, [envelope.orgId, from, to, cursor?.date ?? null, cursor?.number ?? null, reportLimits.pageSize]);
    await query(
      `UPDATE sales_reports SET current_step = $3, pages_done = GREATEST(pages_done, $4), updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
      [envelope.orgId, reportId, `read-orders-page-${page}`, page],
    );
    return aggregatePage(page, rows);
  });
}

/** save-report: merge the pages, look up names, store the summary and wait for approval. The same pages give the same summary. */
export async function saveReport(env: Env, p: ReportParams, pages: PageResult[]): Promise<ReportSummary> {
  const { envelope, reportId, year } = p;
  const ctx = await runContext(env, envelope);
  return runAsTenant(env, ctx, "write", async (query) => {
    const draft = mergePages(year, pages, undefined, p.toYear ?? null);
    const skus = draft.topProducts.map((t) => t.sku);
    const customerIds = [...new Set(pages.flatMap((pg) => Object.keys(pg.customers)))];
    const productNames = await query<{ sku: string; name: string }>("SELECT sku, name FROM products WHERE org_id = $1 AND sku = ANY($2::text[])", [
      envelope.orgId,
      skus,
    ]);
    const customerNames = await query<{ id: string; name: string }>(
      "SELECT customer_id::text AS id, name FROM customers WHERE org_id = $1 AND customer_id = ANY($2::bigint[])",
      [envelope.orgId, customerIds],
    );
    const summary = mergePages(
      year,
      pages,
      {
        products: Object.fromEntries(productNames.map((r) => [r.sku, r.name])),
        customers: Object.fromEntries(customerNames.map((r) => [r.id, r.name])),
      },
      p.toYear ?? null,
    );
    await query(
      `UPDATE sales_reports SET status = 'awaiting_approval', current_step = 'wait-for-approval', summary = $3::jsonb, updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
      [envelope.orgId, reportId, JSON.stringify(summary)],
    );
    return summary;
  });
}

export type PublishOutcome = { outcome: "published" | "refused" | "skipped"; reason?: string; status?: string };

/**
 * publish-report: re-check the rights NOW, then publish or refuse. Throws if
 * D1 can't be read, so the step is retried rather than a report refused
 * because of an outage.
 */
export async function publishReport(env: Env, p: ReportParams, rawPayload: unknown): Promise<PublishOutcome> {
  const { envelope, reportId } = p;
  const parsed = approvalPayloadSchema.safeParse(rawPayload);
  const payload = parsed.success ? parsed.data : null;

  let refusal: string | null = null;
  if (!payload || payload.orgId !== envelope.orgId) {
    refusal = "The approval was not valid for this company's report, so the report was not published.";
  } else {
    const approverRole = await roleIn(env, envelope.orgId, payload.approverId);
    const starterRole = await roleIn(env, envelope.orgId, envelope.userId);
    if (approverRole !== "admin") {
      refusal = "The approver is no longer an admin of this company, so the report was not published. Another admin can start a new report.";
    } else if (!starterRole) {
      refusal = STARTER_GONE;
    }
  }

  const ctx = await runContext(env, envelope);
  return runAsTenant(env, ctx, "write", async (query) => {
    const changed = refusal
      ? await query<{ status: string }>(
          `UPDATE sales_reports SET status = 'refused', reason = $3, current_step = 'publish-report', updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval' RETURNING status`,
          [envelope.orgId, reportId, refusal],
        )
      : await query<{ status: string }>(
          `UPDATE sales_reports SET status = 'published', approved_by = $3, approved_at = now(), published_at = now(),
                  current_step = 'publish-report', updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval' RETURNING status`,
          [envelope.orgId, reportId, payload!.approverId],
        );
    if (changed.length) return refusal ? { outcome: "refused", reason: refusal } : { outcome: "published" };
    // A retry after the first attempt committed: report what is there, change nothing.
    const [row] = await query<{ status: string }>("SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2", [envelope.orgId, reportId]);
    return { outcome: "skipped", status: row?.status };
  });
}

export type SizeDecision = { proceed: true } | { proceed: false; reason: string };

/**
 * check-size-answer (step 14): the answer must come from the company and user
 * who started the report, and that user must STILL be a member now (D1, read
 * at this moment). Otherwise, or if they declined, the report is cancelled
 * with the reason. Throws if D1 can't be read, so the step is retried.
 */
export async function checkSizeAnswer(env: Env, p: ReportParams, rawPayload: unknown): Promise<SizeDecision> {
  const { envelope, reportId } = p;
  const parsed = sizeAnswerSchema.safeParse(rawPayload);
  let reason: string | null = null;
  if (!parsed.success || parsed.data.orgId !== envelope.orgId || parsed.data.userId !== envelope.userId) {
    reason = "The answer to the size question did not come from the person who started the report, so it was cancelled.";
  } else if (!(await roleIn(env, envelope.orgId, envelope.userId))) {
    reason = "The person who started this report was removed from the company while it waited for their answer, so it was cancelled.";
  } else if (!parsed.data.accepted) {
    reason = "The person who started this report declined its size, so it was cancelled.";
  }
  const ctx = await runContext(env, envelope);
  return runAsTenant(env, ctx, "write", async (query) => {
    if (reason) {
      await setOutcome(query, envelope, reportId, "cancelled", reason);
      return { proceed: false as const, reason };
    }
    await query(
      `UPDATE sales_reports SET status = 'running', current_step = 'check-size-answer', updated_at = now()
       WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_input'`,
      [envelope.orgId, reportId],
    );
    return { proceed: true as const };
  });
}

/** Set a final outcome, unless the report already has one. */
async function setOutcome(
  query: Query,
  envelope: Pick<TenantEnvelope, "orgId">,
  reportId: string,
  status: "refused" | "expired" | "failed" | "cancelled",
  reason: string,
): Promise<number> {
  const changed = await query(
    `UPDATE sales_reports SET status = $3, reason = $4, updated_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status IN ('queued', 'running', 'awaiting_input', 'awaiting_approval') RETURNING 1`,
    [envelope.orgId, reportId, status, reason.slice(0, 500)],
  );
  return changed.length;
}

async function markOutcome(env: Env, p: ReportParams, status: "expired" | "failed" | "cancelled", reason: string): Promise<void> {
  const ctx = await runContext(env, p.envelope);
  await runAsTenant(env, ctx, "write", (query) => setOutcome(query, p.envelope, p.reportId, status, reason));
}

// ---------------------------------------------------------------------------
// The Workflow
// ---------------------------------------------------------------------------

export type ReportRunResult = { outcome: "published" | "refused" | "expired" | "cancelled" | "skipped" | "malformed"; reason?: string };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<ReportRunResult> {
    // The params are checked again here: a run is never trusted just because it was started.
    const parsed = reportParamsSchema.safeParse(event.payload);
    if (!parsed.success) {
      console.error(`sales-report ${event.instanceId}: malformed params; nothing done`);
      return { outcome: "malformed" };
    }
    const p = parsed.data;
    const env = this.env;
    let current = "check-starter";

    try {
      const start = await step.do("check-starter", STEP_CONFIG, () => checkStarter(env, p));
      if (!start.allowed) return { outcome: "refused", reason: start.reason };

      // Step 14: the task is in input_required until the starter answers the
      // size question (tasks/update). The run uses no CPU while it waits.
      if (start.needsConfirmation) {
        let answer: { payload: unknown };
        try {
          answer = await step.waitForEvent<unknown>("wait-for-size-confirmation", { type: SIZE_EVENT, timeout: SIZE_TIMEOUT });
        } catch {
          const reason = `Nobody confirmed the report's size within ${SIZE_TIMEOUT}, so it was cancelled.`;
          await step.do("mark-cancelled", STEP_CONFIG, () => markOutcome(env, p, "cancelled", reason));
          return { outcome: "cancelled", reason };
        }
        current = "check-size-answer";
        const decision = await step.do(current, STEP_CONFIG, () => checkSizeAnswer(env, p, answer.payload));
        if (!decision.proceed) return { outcome: "cancelled", reason: decision.reason };
      }

      // run() is replayed from the top after a restart, but every finished
      // step returns its saved result, so the loop rebuilds the same pages
      // without reading Neon again.
      const pages: PageResult[] = [];
      let cursor: { date: string; number: string } | null = null;
      for (let page = 1; page <= start.pagesTotal; page++) {
        current = `read-orders-page-${page}`;
        const result: PageResult = await step.do(current, STEP_CONFIG, () => readPage(env, p, page, cursor));
        pages.push(result);
        if (result.orders < reportLimits.pageSize || !result.lastDate || !result.lastNumber) break;
        cursor = { date: result.lastDate, number: result.lastNumber };
      }

      current = "save-report";
      await step.do(current, STEP_CONFIG, () => saveReport(env, p, pages));
    } catch (error) {
      await step.do("mark-failed", STEP_CONFIG, () =>
        markOutcome(env, p, "failed", `The ${current} step failed after its retries. Start a new report to try again.`),
      );
      throw error;
    }

    // The run sleeps here, using no CPU, until approve_report sends the event
    // or the timeout passes. It survives redeploys while it waits.
    let approval: { payload: unknown };
    try {
      approval = await step.waitForEvent<unknown>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
    } catch {
      const reason = `No admin approved the report within ${APPROVAL_TIMEOUT}. Start a new report if it is still needed.`;
      await step.do("mark-expired", STEP_CONFIG, () => markOutcome(env, p, "expired", reason));
      return { outcome: "expired", reason };
    }

    const published = await step.do("publish-report", STEP_CONFIG, () => publishReport(env, p, approval.payload));
    return { outcome: published.outcome, reason: published.reason };
  }
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

const thisYear = () => new Date().getUTCFullYear();

export const startReportInput = z.object({
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .describe("The calendar year to report on, e.g. 2025, or the first year when to_year is given. It must not be in the future."),
  to_year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe(`Optional: the last year to cover, for a report over several whole years (at most ${MAX_REPORT_YEARS} years in all). Leave out for one year.`),
  confirm_large: z
    .boolean()
    .optional()
    .describe(
      "Only for clients without the Tasks extension: set true AFTER the user has confirmed the size of a report over more than one year (the first call says how many orders it covers).",
    ),
  // Step 20: the second call of a usage confirmation (clients without elicitation).
  confirmation_token: confirmationTokenInput,
});
export type StartReportInput = z.infer<typeof startReportInput>;

export const reportIdInput = z
  .string()
  .trim()
  .regex(REPORT_ID, "A report ID looks like rpt-1a2b3c4d5e6f (start_sales_report returns it).");

export const reportStatusInput = z.object({
  report_id: reportIdInput.optional().describe("The report ID that start_sales_report returned. Leave out to list recent reports."),
});
export type ReportStatusInput = z.infer<typeof reportStatusInput>;

export const approveReportInput = z.object({
  report_id: reportIdInput.describe("The report ID to approve, as get_report_status shows it."),
});
export type ApproveReportInput = z.infer<typeof approveReportInput>;

export const cancelReportInput = z.object({
  report_id: reportIdInput.describe("The report ID to cancel, as get_report_status shows it."),
});
export type CancelReportInput = z.infer<typeof cancelReportInput>;

function unavailable(): ToolResult {
  return asErrorResult("Sales reports are not available on this server: the report Workflow is not bound. Nothing was started.", {
    error: "workflow_unavailable",
    nextAction: "Ask the server owner to bind the SALES_REPORTS Workflow in wrangler.jsonc.",
  });
}

/**
 * How the report is started:
 *   "task"     (generate_sales_report for a client with the Tasks extension):
 *              a report over several years asks its size question later, in
 *              input_required, through tasks/get and tasks/update;
 *   "fallback" (start_sales_report, or a client without Tasks): the plain
 *              two-call pattern: the first call says the size and starts
 *              nothing; the second, with confirm_large, starts it confirmed.
 */
export type StartMode = "task" | "fallback";

export type StartedReport = { reportId: string; year: number; toYear: number | null; createdAt: string };

export async function startSalesReport(
  env: Env,
  auth: TenantContext,
  input: StartReportInput,
  mode: StartMode = "fallback",
  onStarted?: (started: StartedReport) => void,
): Promise<ToolResult> {
  const workflow = env.SALES_REPORTS;
  if (!workflow) return unavailable();
  const toYear = input.to_year !== undefined && input.to_year !== input.year ? input.to_year : null;
  const last = toYear ?? input.year;
  if (last > thisYear()) {
    return asErrorResult(`${last} is in the future, so there is nothing to report yet.`, {
      error: "future_year",
      nextAction: `Choose ${thisYear()} or an earlier year.`,
    });
  }
  if (toYear !== null && (toYear < input.year || toYear - input.year + 1 > MAX_REPORT_YEARS)) {
    return asErrorResult(`A report covers 1 to ${MAX_REPORT_YEARS} whole years, with to_year after year.`, {
      error: "invalid_years",
      nextAction: `Choose year and to_year at most ${MAX_REPORT_YEARS - 1} years apart, to_year after year.`,
    });
  }
  const label = yearsLabel(input.year, toYear);

  // The two-call fallback: say the size and start nothing until the user confirms.
  if (toYear !== null && mode === "fallback" && !input.confirm_large) {
    return forTenant(env, auth, "start_sales_report", "read", async (query) => {
      const [{ n }] = await query<{ n: number }>(
        "SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date >= $2::date AND order_date < $3::date",
        [auth.orgId, `${input.year}-01-01`, `${toYear + 1}-01-01`],
      );
      return asErrorResult(
        `A report for ${label} covers ${toYear - input.year + 1} years and ${n} orders. Nothing was started. ` +
          "Ask the user to confirm that size; if they agree, call start_sales_report again with the same years and confirm_large: true.",
        { error: "confirmation_required", years: toYear - input.year + 1, orders: n, nextAction: "Confirm with the user, then call again with confirm_large: true." },
      );
    });
  }

  const reportId = newReportId();
  const params: ReportParams = {
    v: 1,
    kind: "sales-report",
    envelope: makeEnvelope(auth, crypto.randomUUID()),
    reportId,
    year: input.year,
    ...(toYear !== null ? { toYear } : {}),
    ...(toYear !== null && mode === "fallback" ? { sizeConfirmed: true } : {}),
  };

  // 1. Record the report before the run starts, so the run always finds it.
  let createdAt = new Date().toISOString();
  const recorded = await forTenant(env, auth, "start_sales_report", "write", async (query) => {
    const [row] = await query<{ created_at: string }>(
      `INSERT INTO sales_reports (org_id, report_id, user_id, year, to_year, status) VALUES ($1, $2, $3, $4, $5, 'queued')
       RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at`,
      [auth.orgId, reportId, auth.userId, input.year, toYear],
    );
    createdAt = row?.created_at ?? createdAt;
    return asTextResult("recorded", {});
  });
  if (recorded.isError) return recorded;

  // 2. Start the run. Its ID is the report ID (and the task ID).
  try {
    await span("workflow.create", { workflow: "sales-report", orgId: auth.orgId }, () => workflow.create({ id: reportId, params }));
  } catch (error) {
    console.error("start_sales_report: workflow create failed:", safeError(error));
    await runAsTenant(env, auth, "write", (query) =>
      setOutcome(query, params.envelope, reportId, "failed", "The report run could not be started. Nothing was read."),
    ).catch(() => {});
    return asErrorResult("The report could not be started. Please try again in a moment.", {
      error: "workflow_start_failed",
      reportId,
      nextAction: "Call start_sales_report again. This report is marked failed and will not run.",
    });
  }
  onStarted?.({ reportId, year: input.year, toYear, createdAt });

  return asTextResult(
    `Report ${reportId} for ${label} started. It reads the orders in the background, then waits for an admin to approve it before it is published.\n` +
      `Call get_report_status with report_id ${reportId} to follow it.`,
    {
      reportId,
      year: input.year,
      toYear,
      status: "queued",
      nextAction: `Call get_report_status with report_id ${reportId} until it is awaiting_approval or finished.`,
    },
  );
}

export type ReportRow = {
  report_id: string;
  user_id: string;
  year: number;
  to_year: number | null;
  status: string;
  current_step: string | null;
  pages_done: number;
  pages_total: number | null;
  orders_total: number | null;
  summary: ReportSummary | null;
  approved_by: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
  published_at: string | null;
};

const REPORT_SELECT = `
  SELECT report_id, user_id, year, to_year, status, current_step, pages_done, pages_total, orders_total, summary, approved_by, reason,
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
         to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
  FROM sales_reports
  WHERE org_id = $1 AND ($2::text IS NULL OR user_id = $2)`;

/** Members see their own reports; admins see every report of their company (they approve them). Never another company's. */
export async function findReports(query: Query, auth: TenantContext, reportId?: string, onlyOwn = false): Promise<ReportRow[]> {
  const owner = auth.role === "admin" && !onlyOwn ? null : auth.userId;
  return reportId
    ? query<ReportRow>(`${REPORT_SELECT} AND report_id = $3`, [auth.orgId, owner, reportId])
    : query<ReportRow>(`${REPORT_SELECT} ORDER BY created_at DESC LIMIT 5`, [auth.orgId, owner]);
}

function notFound(reportId: string): never {
  throw new ToolError(`No report ${reportId} was found in this company.`, {
    error: "report_not_found",
    nextAction: "Call get_report_status without report_id to list recent reports.",
  });
}

/** What the run says, used only to spot a run that stopped while Neon still says it is going. */
export async function runStatus(env: Env, reportId: string): Promise<WorkflowRunStatus | null> {
  try {
    return (await env.SALES_REPORTS?.get(reportId).then((i) => i.status())) ?? null;
  } catch (error) {
    console.error(`report ${reportId}: workflow status failed:`, safeError(error));
    return null;
  }
}

/**
 * The report's status and reason, from Neon, corrected by the run's own status
 * when the run stopped (errored, or terminated by a cancel) while Neon could
 * not be told.
 */
export async function effectiveStatus(env: Env, row: ReportRow): Promise<{ status: string; reason: string | null }> {
  if (FINAL.has(row.status)) return { status: row.status, reason: row.reason };
  const run = await runStatus(env, row.report_id);
  if (run?.status === "errored") {
    return { status: "failed", reason: `The report run stopped (errored) in the ${row.current_step ?? "first"} step. Start a new report to try again.` };
  }
  if (run?.status === "terminated") return { status: "cancelled", reason: "The report run was cancelled." };
  return { status: row.status, reason: row.reason };
}

export function describeSummary(s: ReportSummary): string {
  const lines = [
    `${yearsLabel(s.year, s.toYear)}: ${s.orders} orders, ${s.units} units, ${formatCell("revenue", s.revenue)} revenue.`,
    s.bestMonth ? `Best month: ${s.bestMonth.month} (${formatCell("revenue", s.bestMonth.revenue)}).` : "No sales in this period.",
    s.topProducts.length ? `Top products: ${s.topProducts.slice(0, 3).map((t) => `${t.name} (${formatCell("revenue", t.revenue)})`).join(", ")}.` : "",
    s.topCustomers.length ? `Top customers: ${s.topCustomers.slice(0, 3).map((t) => `${t.name} (${formatCell("revenue", t.revenue)})`).join(", ")}.` : "",
  ];
  return lines.filter(Boolean).join("\n");
}

/** One line on where a report is, for a status answer or a task's statusMessage. */
export function statusLine(row: ReportRow, status: string, reason: string | null): string {
  const id = `Report ${row.report_id} (${yearsLabel(row.year, row.to_year)})`;
  const progress = row.pages_total != null ? `${row.pages_done} of ${row.pages_total} pages of orders read` : "not started reading yet";
  const lines: Record<string, string> = {
    queued: `${id} is queued to start. Check again in a few seconds.`,
    running: `${id} is running: step ${row.current_step ?? "check-starter"}, ${progress}. Check again in a few seconds.`,
    awaiting_input: `${id} covers ${row.orders_total ?? "?"} orders over several years and waits for the person who started it to confirm that size.`,
    awaiting_approval: `${id} is ready and waiting for an admin to approve it (approve_report). It expires if nobody approves it within ${APPROVAL_TIMEOUT}.`,
    published: `${id} was approved and published${row.published_at ? ` at ${row.published_at}` : ""}.`,
    refused: `${id} was refused: ${reason ?? "no reason recorded"}`,
    expired: `${id} expired: ${reason ?? "nobody approved it in time."}`,
    failed: `${id} failed: ${reason ?? "a step failed after its retries."}`,
    cancelled: `${id} was cancelled: ${reason ?? "no reason recorded"}`,
  };
  return lines[status] ?? `${id} is ${status}.`;
}

/** The structured status every surface shares (get_report_status, the TaskStatus widget, a task's result). */
export function reportStatusContent(row: ReportRow, status: string, reason: string | null): Record<string, unknown> {
  const showSummary = row.summary && (status === "awaiting_approval" || status === "published");
  return {
    reportId: row.report_id,
    year: row.year,
    toYear: row.to_year,
    status,
    finished: FINAL.has(status),
    currentStep: row.current_step,
    pagesDone: row.pages_done,
    pagesTotal: row.pages_total,
    ordersTotal: row.orders_total,
    reason,
    summary: showSummary ? row.summary : null,
    approvedBy: row.approved_by,
    publishedAt: row.published_at,
    startedAt: row.created_at,
  };
}

export function reportStatusResult(row: ReportRow, status: string, reason: string | null): ToolResult {
  const content = reportStatusContent(row, status, reason);
  const text = [statusLine(row, status, reason), content.summary ? describeSummary(row.summary!) : ""].filter(Boolean).join("\n");
  return asTextResult(text, content);
}

export async function getReportStatus(env: Env, auth: TenantContext, input: ReportStatusInput): Promise<ToolResult> {
  return forTenant(env, auth, "get_report_status", "read", async (query) => {
    if (!input.report_id) {
      const recent = await findReports(query, auth);
      const text = recent.length
        ? `${auth.role === "admin" ? "Your company's" : "Your"} ${recent.length} most recent report${recent.length === 1 ? "" : "s"}:\n` +
          recent
            .map((r) => `- ${r.report_id}: ${yearsLabel(r.year, r.to_year)}, ${r.status}${r.current_step && !FINAL.has(r.status) ? ` (${r.current_step})` : ""}`)
            .join("\n")
        : "There are no reports yet. Start one with start_sales_report.";
      return asTextResult(text, {
        reports: recent.map((r) => ({ reportId: r.report_id, year: r.year, toYear: r.to_year, status: r.status, currentStep: r.current_step, startedAt: r.created_at })),
        count: recent.length,
      });
    }
    const [row] = await findReports(query, auth, input.report_id);
    if (!row) notFound(input.report_id);
    const { status, reason } = await effectiveStatus(env, row);
    return reportStatusResult(row, status, reason);
  });
}

// ---------------------------------------------------------------------------
// Step 14: cancelling a report, and answering its size question
// ---------------------------------------------------------------------------

export type CancelOutcome = { found: false } | { found: true; row: ReportRow; status: string; reason: string | null; cancelled: boolean };

/**
 * Cancel a report: the person who started it, or an admin of its company.
 * Terminates the Workflow run first, then records the cancellation, so a
 * report is never marked cancelled while its run carries on.
 */
export async function cancelReportCore(env: Env, auth: TenantContext, reportId: string): Promise<CancelOutcome> {
  const row = await runAsTenant(env, auth, "read", async (query) => (await findReports(query, auth, reportId))[0] ?? null);
  if (!row) return { found: false };
  const current = await effectiveStatus(env, row);
  if (FINAL.has(current.status)) return { found: true, row, ...current, cancelled: false };

  const workflow = env.SALES_REPORTS;
  if (!workflow) throw new ToolError("Reports can't be cancelled on this server: the report Workflow is not bound.", { error: "workflow_unavailable" });
  const instance = await workflow.get(reportId);
  await instance.terminate();

  const who = row.user_id === auth.userId ? "the person who started it" : "an admin of the company";
  const reason = `Cancelled by ${who}.`;
  await runAsTenant(env, auth, "write", (query) => setOutcome(query, { orgId: auth.orgId }, reportId, "cancelled", reason));
  return { found: true, row, status: "cancelled", reason, cancelled: true };
}

export async function cancelReport(env: Env, auth: TenantContext, input: CancelReportInput): Promise<ToolResult> {
  let outcome: CancelOutcome;
  try {
    outcome = await cancelReportCore(env, auth, input.report_id);
  } catch (error) {
    if (error instanceof ToolError) return asErrorResult(error.message, error.details);
    console.error("cancel_report failed:", safeError(error));
    return asErrorResult("The report could not be cancelled. Please try again in a moment.", { error: "cancel_failed", nextAction: "Call cancel_report again." });
  }
  if (!outcome.found) {
    return asErrorResult(`No report ${input.report_id} was found in this company.`, {
      error: "report_not_found",
      nextAction: "Call get_report_status without report_id to list recent reports.",
    });
  }
  if (!outcome.cancelled) {
    return asTextResult(`Report ${input.report_id} had already finished (${outcome.status}); nothing to cancel.`, {
      reportId: input.report_id,
      status: outcome.status,
      cancelled: false,
    });
  }
  return asTextResult(`Report ${input.report_id} was cancelled and its background job stopped.`, { reportId: input.report_id, status: "cancelled", cancelled: true });
}

export type AnswerOutcome = "sent" | "not_found" | "not_starter" | "not_waiting";

/**
 * Send the starter's answer to the size question to the run. Only the person
 * who started the report may answer (in its own company: the lookup runs
 * under row-level security as the caller's company). The run checks the
 * answer, and the starter's membership, again before it continues.
 */
export async function answerSizeQuestion(env: Env, auth: TenantContext, reportId: string, accepted: boolean): Promise<AnswerOutcome> {
  const row = await runAsTenant(env, auth, "read", async (query) => (await findReports(query, auth, reportId))[0] ?? null);
  if (!row) return "not_found";
  if (row.user_id !== auth.userId) return "not_starter";
  if (row.status !== "awaiting_input") return "not_waiting";
  const workflow = env.SALES_REPORTS;
  if (!workflow) throw new ToolError("Reports are not available on this server: the report Workflow is not bound.", { error: "workflow_unavailable" });
  const payload: SizeAnswer = { userId: auth.userId, orgId: auth.orgId, accepted, requestId: crypto.randomUUID() };
  await (await workflow.get(reportId)).sendEvent({ type: SIZE_EVENT, payload });
  return "sent";
}

export async function approveReport(env: Env, auth: TenantContext, input: ApproveReportInput): Promise<ToolResult> {
  if (auth.role !== "admin") {
    return asErrorResult("Forbidden (403): only admins can approve reports. Ask an admin to approve it.", { error: "forbidden", status: 403 });
  }
  const workflow = env.SALES_REPORTS;
  if (!workflow) return unavailable();

  const found = await forTenant(env, auth, "approve_report", "read", async (query) => {
    const [row] = await findReports(query, auth, input.report_id);
    if (!row) notFound(input.report_id);
    if (row.status !== "awaiting_approval") {
      const why: Record<string, string> = {
        queued: "it is still being prepared; approve it once get_report_status says it is awaiting approval",
        running: "it is still being prepared; approve it once get_report_status says it is awaiting approval",
        published: "it is already published",
      };
      throw new ToolError(`Report ${row.report_id} can't be approved: ${why[row.status] ?? `it is ${row.status}`}.`, {
        error: "not_awaiting_approval",
        status: row.status,
        nextAction: "Call get_report_status to see where it is.",
      });
    }
    return asTextResult("found", {});
  });
  if (found.isError) return found;

  const payload: ApprovalPayload = { approverId: auth.userId, orgId: auth.orgId, requestId: crypto.randomUUID() };
  try {
    const instance = await workflow.get(input.report_id);
    await instance.sendEvent({ type: APPROVAL_EVENT, payload });
  } catch (error) {
    console.error("approve_report: send event failed:", safeError(error));
    return asErrorResult("The approval could not be sent. Please try again in a moment.", {
      error: "approval_send_failed",
      nextAction: "Call approve_report again.",
    });
  }
  return asTextResult(
    `Approval sent for report ${input.report_id}. It is published after a last check that you are still an admin and the person who started it is still a member. ` +
      "Call get_report_status to confirm.",
    { reportId: input.report_id, approvalSent: true, nextAction: `Call get_report_status with report_id ${input.report_id}.` },
  );
}
