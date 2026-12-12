// The sales chart, shown with get_sales_summary results (ui://sales-chart):
// one bar per month, product or customer, sized by revenue, plus the totals.
// The Month / Product / Customer buttons call get_sales_summary again through
// the host with the same dates, so the user can regroup without asking again.
import * as React from "react";
import { StatusView, callTool, count, money, resultText, text, useToolWidget, type ToolResultLike } from "./shared.js";

export type GroupBy = "month" | "product" | "customer";
export type SummaryGroup = Record<string, unknown> & { orders?: number; units?: number; revenue?: number };
export type Summary = {
  groupBy: GroupBy;
  from: string | null;
  to: string | null;
  totals: { orders?: number; units?: number; revenue?: number };
  groups: SummaryGroup[];
};

const GROUPS: GroupBy[] = ["month", "product", "customer"];

export function readSummary(result: ToolResultLike | null): Summary {
  const sc = result?.structuredContent ?? {};
  const groupBy = GROUPS.includes(sc.groupBy as GroupBy) ? (sc.groupBy as GroupBy) : "month";
  return {
    groupBy,
    from: typeof sc.from === "string" ? sc.from : null,
    to: typeof sc.to === "string" ? sc.to : null,
    totals: (sc.totals as Summary["totals"]) ?? {},
    groups: Array.isArray(sc.groups) ? (sc.groups as SummaryGroup[]) : [],
  };
}

/** The bar's label: the month, the product (with its SKU) or the customer. */
export function groupLabel(groupBy: GroupBy, g: SummaryGroup): string {
  if (groupBy === "month") return text(g.month);
  if (groupBy === "product") return g.sku ? `${text(g.product)} (${text(g.sku)})` : text(g.product);
  return text(g.customer);
}

export function SalesChartView(props: {
  summary: Summary;
  busy?: boolean;
  regroupError?: string | null;
  onRegroup?: (groupBy: GroupBy) => void;
}) {
  const { summary, busy = false, regroupError = null, onRegroup } = props;
  const { groupBy, groups, totals } = summary;
  const max = groups.reduce((m, g) => Math.max(m, Number(g.revenue) || 0), 0);
  const period = summary.from || summary.to ? `${summary.from ?? "the start"} to ${summary.to ?? "today"}` : "all time";
  return (
    <div className="widget">
      <h1>Sales by {groupBy}</h1>
      <p className="sub">Revenue for {period}.</p>
      <div className="totals">
        <div><span className="muted">Revenue</span><strong>{money(totals.revenue)}</strong></div>
        <div><span className="muted">Orders</span><strong>{count(totals.orders)}</strong></div>
        <div><span className="muted">Units</span><strong>{count(totals.units)}</strong></div>
      </div>
      {onRegroup ? (
        <div className="row" role="group" aria-label="Group sales by" style={{ marginBottom: 12 }}>
          {GROUPS.map((g) => (
            <button
              key={g}
              type="button"
              className="secondary"
              aria-pressed={g === groupBy}
              disabled={busy}
              onClick={() => g !== groupBy && onRegroup(g)}
            >
              {g[0].toUpperCase() + g.slice(1)}
            </button>
          ))}
        </div>
      ) : null}
      {regroupError ? <p className="error" role="alert">{regroupError}</p> : null}
      {groups.length === 0 ? (
        <p className="notice">No sales in this period.</p>
      ) : (
        <div className="bars" role="list" aria-label={`Revenue by ${groupBy}`} aria-busy={busy}>
          {groups.map((g, i) => {
            const label = groupLabel(groupBy, g);
            const pct = max > 0 ? Math.max(0, (Number(g.revenue) || 0) / max) * 100 : 0;
            return (
              <React.Fragment key={`${label}-${i}`}>
                <span className="label" role="listitem" title={label}>{label}</span>
                <div className="bar-track" aria-hidden="true">
                  <div className="bar" style={{ width: `${pct.toFixed(1)}%` }} />
                </div>
                <span className="num muted">{money(g.revenue)}</span>
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SalesChartWidget() {
  const { app, connectError, result, toolInput } = useToolWidget("Sales chart");
  const [summary, setSummary] = React.useState<Summary>(() => readSummary(null));
  const [busy, setBusy] = React.useState(false);
  const [regroupError, setRegroupError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setSummary(readSummary(result));
    setRegroupError(null);
  }, [result]);

  const status = <StatusView title="Sales" connectError={connectError} result={result} />;
  if (connectError || !result || result.isError || result.structuredContent?.hasData === false) return status;

  const regroup = async (groupBy: GroupBy) => {
    if (!app) return;
    setBusy(true);
    setRegroupError(null);
    const args: Record<string, unknown> = { group_by: groupBy };
    for (const key of ["from", "to", "limit"]) if (toolInput[key] !== undefined) args[key] = toolInput[key];
    const next = await callTool(app, "get_sales_summary", args);
    setBusy(false);
    if (next.isError) {
      setRegroupError(resultText(next) || "Could not regroup the sales.");
      return;
    }
    setSummary(readSummary(next));
  };

  return <SalesChartView summary={summary} busy={busy} regroupError={regroupError} onRegroup={regroup} />;
}
