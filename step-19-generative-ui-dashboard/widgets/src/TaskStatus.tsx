// The task status screen (ui://task-status), shown with start_sales_report,
// generate_sales_report and get_report_status results: a report's progress
// while it runs (step and pages read), then its summary once it is ready.
//
// While the report is still going, it asks get_report_status again through
// the host every few seconds (and on Refresh). The host sends that call with
// the user's own sign-in, so the server checks the company again each time.
import * as React from "react";
import { StatusView, callTool, count, money, resultText, text, useToolWidget, type ToolResultLike } from "./shared.js";

export type ReportSummaryView = {
  year?: number;
  toYear?: number | null;
  orders?: number;
  units?: number;
  revenue?: string | number;
  bestMonth?: { month?: string; revenue?: string | number } | null;
  topProducts?: { name?: string; sku?: string; revenue?: string | number }[];
  topCustomers?: { name?: string; revenue?: string | number }[];
};

export type ReportStatusView = {
  reportId: string | null;
  years: string;
  status: string;
  finished: boolean;
  currentStep: string | null;
  pagesDone: number;
  pagesTotal: number | null;
  ordersTotal: number | null;
  reason: string | null;
  summary: ReportSummaryView | null;
};

const LABELS: Record<string, string> = {
  queued: "Queued",
  running: "Reading orders",
  awaiting_input: "Waiting for your confirmation",
  awaiting_approval: "Ready, waiting for an admin's approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Read a report status (or a start) result; anything unexpected becomes a safe default. */
export function readReportStatus(result: ToolResultLike | null): ReportStatusView {
  const sc = result?.structuredContent ?? {};
  const year = num(sc.year);
  const toYear = num(sc.toYear);
  const status = str(sc.status) ?? "unknown";
  return {
    reportId: str(sc.reportId),
    years: year == null ? "" : toYear && toYear > year ? `${year} to ${toYear}` : String(year),
    status,
    finished: sc.finished === true,
    currentStep: str(sc.currentStep),
    pagesDone: num(sc.pagesDone) ?? 0,
    pagesTotal: num(sc.pagesTotal),
    ordersTotal: num(sc.ordersTotal),
    reason: str(sc.reason),
    summary: sc.summary && typeof sc.summary === "object" ? (sc.summary as ReportSummaryView) : null,
  };
}

export function ReportStatusScreen(props: { view: ReportStatusView; busy?: boolean; refreshError?: string | null; onRefresh?: () => void }) {
  const { view, busy = false, refreshError = null, onRefresh } = props;
  const s = view.summary;
  const percent = view.pagesTotal ? Math.round((Math.min(view.pagesDone, view.pagesTotal) / view.pagesTotal) * 100) : view.finished ? 100 : 0;
  return (
    <div className="widget">
      <h1>Sales report {view.years}</h1>
      <p className="sub">
        {text(view.reportId)} · <strong>{LABELS[view.status] ?? view.status}</strong>
        {!view.finished && view.currentStep ? ` · step ${view.currentStep}` : ""}
      </p>
      {view.status === "running" || view.status === "queued" ? (
        <div style={{ marginBottom: 12 }}>
          <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label="Pages of orders read" className="bar-track">
            <div className="bar" style={{ width: `${percent}%` }} />
          </div>
          <span className="muted">{view.pagesTotal != null ? `${count(view.pagesDone)} of ${count(view.pagesTotal)} pages read` : "Starting…"}</span>
        </div>
      ) : null}
      {view.status === "awaiting_input" ? (
        <p className="notice">
          This report covers {view.ordersTotal == null ? "many" : count(view.ordersTotal)} orders over several years. Confirm the size in your chat app to go on.
        </p>
      ) : null}
      {view.reason ? <p className={view.status === "published" ? "notice" : "error"}>{view.reason}</p> : null}
      {s ? (
        <>
          <div className="totals">
            <div><span className="muted">Revenue</span><strong>{money(s.revenue)}</strong></div>
            <div><span className="muted">Orders</span><strong>{count(s.orders)}</strong></div>
            <div><span className="muted">Units</span><strong>{count(s.units)}</strong></div>
          </div>
          {s.bestMonth?.month ? (
            <p>
              Best month: <strong>{text(s.bestMonth.month)}</strong> ({money(s.bestMonth.revenue)})
            </p>
          ) : null}
          {s.topProducts?.length ? (
            <section aria-label="Top products">
              <h2>Top products</h2>
              <ol>
                {s.topProducts.slice(0, 5).map((p, i) => (
                  <li key={`${text(p.sku)}-${i}`}>
                    {text(p.name)} <span className="muted">{money(p.revenue)}</span>
                  </li>
                ))}
              </ol>
            </section>
          ) : null}
          {s.topCustomers?.length ? (
            <section aria-label="Top customers">
              <h2>Top customers</h2>
              <ol>
                {s.topCustomers.slice(0, 5).map((c, i) => (
                  <li key={`${text(c.name)}-${i}`}>
                    {text(c.name)} <span className="muted">{money(c.revenue)}</span>
                  </li>
                ))}
              </ol>
            </section>
          ) : null}
        </>
      ) : null}
      {onRefresh && !view.finished ? (
        <div className="row">
          <button type="button" onClick={onRefresh} disabled={busy}>
            {busy ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      ) : null}
      {refreshError ? (
        <p className="error" role="alert">
          {refreshError}
        </p>
      ) : null}
    </div>
  );
}

/** How often the screen asks again while the report is still going, and for how long at most. */
const POLL_MS = 5_000;
const MAX_POLLS = 120;

export function TaskStatusWidget() {
  const { app, connectError, result } = useToolWidget("task-status");
  const [latest, setLatest] = React.useState<ToolResultLike | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [refreshError, setRefreshError] = React.useState<string | null>(null);
  const polls = React.useRef(0);

  const current = latest ?? result;
  const view = readReportStatus(current);

  const refresh = React.useCallback(async () => {
    if (!app || !view.reportId) return;
    setBusy(true);
    const next = await callTool(app, "get_report_status", { report_id: view.reportId });
    setBusy(false);
    if (next.isError) setRefreshError(resultText(next) || "Could not refresh the report.");
    else {
      setRefreshError(null);
      setLatest(next);
    }
  }, [app, view.reportId]);

  React.useEffect(() => {
    if (!app || !view.reportId || view.finished || polls.current >= MAX_POLLS) return;
    const timer = setTimeout(() => {
      polls.current++;
      void refresh();
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [app, view.reportId, view.finished, current, refresh]);

  const status = StatusView({ title: "Sales report", connectError, result });
  if (status) return status;
  return <ReportStatusScreen view={view} busy={busy} refreshError={refreshError} onRefresh={app ? () => void refresh() : undefined} />;
}
