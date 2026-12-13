// Step 19: the sales dashboard (ui://dashboard), shown with show_dashboard
// results. The model chose the panels from the user's intent; the server
// filled them; this screen only lays them out with the widget library.
import * as React from "react";
import { BarChart, Card, DataTable, KpiRow, type BarRowProps, type KpiProps } from "./library.js";
import { StatusView, useToolWidget, type ToolResultLike } from "./shared.js";

export type PanelData =
  | { id: string; kind: "bars"; title: string; subtitle: string; rows: BarRowProps[] }
  | { id: string; kind: "table"; title: string; subtitle: string; columns: string[]; rows: (string | number)[][] };
export type DashboardData = { title: string; period: string; kpis: KpiProps[]; panels: PanelData[] };

/** Read the dashboard from a tool result, dropping anything malformed. */
export function readDashboard(result: ToolResultLike | null): DashboardData {
  const sc = result?.structuredContent ?? {};
  const kpis = Array.isArray(sc.kpis) ? (sc.kpis as KpiProps[]).filter((k) => typeof k?.label === "string") : [];
  const panels = Array.isArray(sc.panels)
    ? (sc.panels as PanelData[]).filter((p) => (p?.kind === "bars" || p?.kind === "table") && Array.isArray(p.rows))
    : [];
  return {
    title: typeof sc.title === "string" ? sc.title : "Sales dashboard",
    period: typeof sc.period === "string" ? sc.period : "",
    kpis,
    panels,
  };
}

export function DashboardView({ data }: { data: DashboardData }) {
  return (
    <div className="widget">
      <h1>{data.title}</h1>
      {data.period ? <p className="sub">{data.period}</p> : null}
      <KpiRow kpis={data.kpis} />
      <div className="grid">
        {data.panels.map((p) => (
          <Card key={p.id} title={p.title} subtitle={p.subtitle}>
            {p.kind === "bars" ? <BarChart rows={p.rows} label={p.title} /> : <DataTable columns={p.columns} rows={p.rows} />}
          </Card>
        ))}
      </div>
    </div>
  );
}

export function DashboardWidget() {
  const { connectError, result } = useToolWidget("Sales dashboard");
  const status = <StatusView title="Sales dashboard" connectError={connectError} result={result} />;
  if (connectError || !result || result.isError || result.structuredContent?.hasData === false) return status;
  return <DashboardView data={readDashboard(result)} />;
}
