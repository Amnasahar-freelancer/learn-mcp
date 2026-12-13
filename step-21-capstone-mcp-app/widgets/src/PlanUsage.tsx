// Step 20: the plan and usage widget (ui://plan), shown with get_my_plan.
// It shows numbers only: there is no checkout, card form or payment link in
// it. Upgrading happens through upgrade_plan, on Stripe's own page.
import { KpiRow } from "./library.js";
import { StatusView, count, text, useToolWidget, type ToolResultLike } from "./shared.js";

export type PlanData = { plan: string; period: string; used: number; limit: number; remaining: number };

export function readPlan(result: ToolResultLike | null): PlanData {
  const sc = result?.structuredContent ?? {};
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return { plan: text(sc.plan) || "free", period: text(sc.period), used: n(sc.used), limit: n(sc.limit), remaining: n(sc.remaining) };
}

export function PlanView({ data }: { data: PlanData }) {
  const pct = data.limit > 0 ? Math.min(100, (data.used / data.limit) * 100) : 0;
  return (
    <div className="widget">
      <h1>Your plan: {data.plan}</h1>
      <p className="sub">Usage in {data.period}</p>
      <div className="bar-track" role="progressbar" aria-valuemin={0} aria-valuemax={data.limit} aria-valuenow={data.used} aria-label="Units used this month">
        <div className="bar" style={{ width: `${pct.toFixed(1)}%` }} />
      </div>
      <p className="muted">{count(data.used)} of {count(data.limit)} units used</p>
      <KpiRow kpis={[{ label: "Left this month", value: data.remaining, format: "count" }]} />
    </div>
  );
}

export function PlanWidget() {
  const { connectError, result } = useToolWidget("Plan and usage");
  const status = <StatusView title="Your plan" connectError={connectError} result={result} />;
  if (connectError || !result || result.isError) return status;
  return <PlanView data={readPlan(result)} />;
}
