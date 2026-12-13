// Step 21: the reorder form (ui://reorder-form), shown with open_reorder_form.
// One section per supplier with the low items and a suggested quantity. The
// user adjusts quantities and submits one supplier's order: the form calls
// create_purchase_order through the host, which checks the company again and
// prices the lines from the company's own records.
import * as React from "react";
import { StatusView, callTool, count, money, resultText, text, useToolWidget, type ToolResultLike } from "./shared.js";

export type ReorderLine = { sku: string; product: string; on_hand: number; reorder_point: number; quantity: number; unit_cost: number };
export type ReorderGroup = { supplier_id: number; supplier: string; lead_time_days: number; lines: ReorderLine[] };

export function readGroups(result: ToolResultLike | null): ReorderGroup[] {
  const groups = result?.structuredContent?.groups;
  return Array.isArray(groups) ? (groups as ReorderGroup[]).filter((g) => Array.isArray(g?.lines)) : [];
}

/** The lines to order: quantities above zero only. Null when nothing is chosen. */
export function orderLines(group: ReorderGroup, quantities: Record<string, number>): { sku: string; quantity: number }[] | null {
  const lines = group.lines
    .map((l) => ({ sku: l.sku, quantity: Math.floor(quantities[l.sku] ?? l.quantity) }))
    .filter((l) => Number.isFinite(l.quantity) && l.quantity > 0 && l.quantity <= 100_000);
  return lines.length ? lines : null;
}

export function ReorderFormView(props: {
  groups: ReorderGroup[];
  quantities?: Record<string, number>;
  onQuantity?: (sku: string, q: number) => void;
  onSubmit?: (group: ReorderGroup) => void;
  busy?: number | null;
  messages?: Record<number, { ok: boolean; text: string }>;
}) {
  const { groups, quantities = {}, onQuantity, onSubmit, busy = null, messages = {} } = props;
  if (groups.length === 0) return <div className="widget"><h1>Reorder</h1><p className="notice">Nothing is low: no reorder needed.</p></div>;
  return (
    <div className="widget">
      <h1>Reorder</h1>
      <p className="sub">One purchase order per supplier. A manager approves each one.</p>
      {groups.map((g) => {
        const total = g.lines.reduce((s, l) => s + (quantities[l.sku] ?? l.quantity) * l.unit_cost, 0);
        const msg = messages[g.supplier_id];
        return (
          <section key={g.supplier_id} className="card" aria-label={`Order from ${g.supplier}`} style={{ marginBottom: 12 }}>
            <h2>{text(g.supplier)}</h2>
            <p className="sub">Lead time {count(g.lead_time_days)} days</p>
            <table>
              <thead><tr><th>Product</th><th className="num">On hand</th><th className="num">Order</th><th className="num">Unit cost</th></tr></thead>
              <tbody>
                {g.lines.map((l) => (
                  <tr key={l.sku}>
                    <td>{text(l.product)} ({text(l.sku)})</td>
                    <td className="num">{count(l.on_hand)}</td>
                    <td className="num">
                      <input
                        type="number"
                        min={0}
                        max={100000}
                        aria-label={`Quantity of ${l.sku}`}
                        value={quantities[l.sku] ?? l.quantity}
                        onChange={(e) => onQuantity?.(l.sku, Number(e.target.value))}
                        style={{ width: 80 }}
                      />
                    </td>
                    <td className="num">{money(l.unit_cost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row" style={{ marginTop: 8 }}>
              <strong>{money(total)}</strong>
              {onSubmit ? (
                <button type="button" disabled={busy !== null || msg?.ok === true} onClick={() => onSubmit(g)}>
                  {busy === g.supplier_id ? "Creating…" : "Create purchase order"}
                </button>
              ) : null}
            </div>
            {msg ? <p className={msg.ok ? "notice" : "error"} role={msg.ok ? "status" : "alert"}>{msg.text}</p> : null}
          </section>
        );
      })}
    </div>
  );
}

export function ReorderFormWidget() {
  const { app, connectError, result } = useToolWidget("Reorder form");
  const [quantities, setQuantities] = React.useState<Record<string, number>>({});
  const [busy, setBusy] = React.useState<number | null>(null);
  const [messages, setMessages] = React.useState<Record<number, { ok: boolean; text: string }>>({});
  const status = <StatusView title="Reorder" connectError={connectError} result={result} />;
  if (connectError || !result || result.isError) return status;
  const submit = async (group: ReorderGroup) => {
    const lines = orderLines(group, quantities);
    if (!app || !lines) return setMessages({ ...messages, [group.supplier_id]: { ok: false, text: "Enter at least one quantity above zero." } });
    setBusy(group.supplier_id);
    const res = await callTool(app, "create_purchase_order", { supplier_id: group.supplier_id, lines });
    setBusy(null);
    const po = res.structuredContent?.po_number;
    setMessages({
      ...messages,
      [group.supplier_id]: res.isError ? { ok: false, text: resultText(res) || "Could not create the order." } : { ok: true, text: `Draft ${text(po)} created; a manager approves it.` },
    });
  };
  return (
    <ReorderFormView
      groups={readGroups(result)}
      quantities={quantities}
      onQuantity={(sku, q) => setQuantities({ ...quantities, [sku]: q })}
      onSubmit={submit}
      busy={busy}
      messages={messages}
    />
  );
}
