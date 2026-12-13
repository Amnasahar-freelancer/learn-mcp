// Step 19: the small widget library the dashboard composes from. Each part
// takes plain props (no tool result), so it renders the same in any screen
// and in the tests; colours come from the host's theme variables in
// styles.css. All text is rendered by React as text, never as page markup.
import * as React from "react";
import { count, money } from "./shared.js";

export type KpiProps = { label: string; value: number; format: "money" | "count" };
export type BarRowProps = { label: string; value: number; detail?: string };

/** One headline number. */
export function KpiCard({ label, value, format }: KpiProps) {
  return (
    <div className="kpi">
      <span className="muted">{label}</span>
      <strong>{format === "money" ? money(value) : count(value)}</strong>
    </div>
  );
}

/** A row of headline numbers. */
export function KpiRow({ kpis }: { kpis: KpiProps[] }) {
  return (
    <div className="totals" role="group" aria-label="Key figures">
      {kpis.map((k) => (
        <KpiCard key={k.label} {...k} />
      ))}
    </div>
  );
}

/** A titled card holding one chart or table. */
export function Card(props: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <section className="card" aria-label={props.title}>
      <h2>{props.title}</h2>
      {props.subtitle ? <p className="sub">{props.subtitle}</p> : null}
      {props.children}
    </section>
  );
}

/** Horizontal bars sized by value (money), with an optional detail line. */
export function BarChart({ rows, label }: { rows: BarRowProps[]; label: string }) {
  if (rows.length === 0) return <p className="notice">No sales in this period.</p>;
  const max = rows.reduce((m, r) => Math.max(m, r.value), 0);
  return (
    <div className="bars" role="list" aria-label={label}>
      {rows.map((r, i) => (
        <React.Fragment key={`${r.label}-${i}`}>
          <span className="label" role="listitem" title={r.detail ? `${r.label}: ${r.detail}` : r.label}>{r.label}</span>
          <div className="bar-track" aria-hidden="true">
            <div className="bar" style={{ width: `${(max > 0 ? (r.value / max) * 100 : 0).toFixed(1)}%` }} />
          </div>
          <span className="num muted">{money(r.value)}</span>
        </React.Fragment>
      ))}
    </div>
  );
}

/** A plain table. Numbers in a column named Total are shown as money. */
export function DataTable({ columns, rows }: { columns: string[]; rows: (string | number)[][] }) {
  if (rows.length === 0) return <p className="notice">Nothing to show yet.</p>;
  return (
    <table>
      <thead>
        <tr>{columns.map((c) => <th key={c} className={typeof rows[0]?.[columns.indexOf(c)] === "number" ? "num" : undefined}>{c}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>
            {row.map((cell, j) =>
              typeof cell === "number" ? (
                <td key={j} className="num">{columns[j] === "Total" ? money(cell) : count(cell)}</td>
              ) : (
                <td key={j}>{cell}</td>
              ),
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
