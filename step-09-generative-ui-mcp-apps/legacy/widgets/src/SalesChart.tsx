import * as React from "react";
import { createRoot } from "react-dom/client";

export interface SalesChartProps {
  groups: Array<{ period: string; total: number }>;
  grandTotal: number;
  label: string;
}

export function SalesChart({ groups, grandTotal, label }: SalesChartProps) {
  const max = groups.reduce((m, g) => Math.max(m, g.total), 0);
  return (
    <div style={{ fontFamily: "system-ui, sans-serif", padding: "16px" }}>
      <h2>Sales Summary — {label}</h2>
      <p style={{ fontSize: "1.2em", fontWeight: "bold" }}>Grand total: {grandTotal.toLocaleString("en-US", { style: "currency", currency: "USD" })}</p>
      <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "16px" }}>
        {groups.map((g) => {
          const pct = max > 0 ? (g.total / max) * 100 : 0;
          return (
            <div key={g.period} style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ width: "120px" }}>{g.period}</span>
              <div style={{ flex: 1, height: "24px", background: "#eee", borderRadius: "12px", overflow: "hidden" }}>
                <div style={{ height: "100%", width: `${pct}%`, background: "#2563eb" }} />
              </div>
              <span style={{ width: "100px", textAlign: "right" }}>{g.total.toLocaleString("en-US", { style: "currency", currency: "USD" })}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

if (typeof document !== "undefined") {
  const root = createRoot(document.getElementById("root")!);
  root.render(<SalesChart groups={[]} grandTotal={0} label="by month" />);
}