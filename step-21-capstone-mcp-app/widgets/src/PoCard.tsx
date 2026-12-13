// Step 21: the purchase-order card (ui://po-card), shown with
// create_purchase_order, get_purchase_order and approve_purchase_order. A
// draft shows an Approve button that calls approve_purchase_order through the
// host; the server refuses it unless the caller is a manager.
import * as React from "react";
import { StatusView, callTool, count, money, resultText, text, useToolWidget, type ToolResultLike } from "./shared.js";

export type PoLine = { sku: string; product: string; quantity: number; unit_cost: number; line_total: number };
export type Po = { po_number: string; status: string; supplier: string; notes: string | null; lines: PoLine[]; total: number };

export function readPo(result: ToolResultLike | null): Po | null {
  const sc = result?.structuredContent;
  if (!sc || typeof sc.po_number !== "string") return null;
  return {
    po_number: sc.po_number,
    status: text(sc.status),
    supplier: text(sc.supplier),
    notes: typeof sc.notes === "string" ? sc.notes : null,
    lines: Array.isArray(sc.lines) ? (sc.lines as PoLine[]) : [],
    total: Number(sc.total) || 0,
  };
}

export function PoCardView(props: { po: Po; busy?: boolean; error?: string | null; onApprove?: () => void }) {
  const { po, busy = false, error = null, onApprove } = props;
  return (
    <div className="widget">
      <h1>{po.po_number}</h1>
      <p className="sub">
        To {po.supplier} · <span className={`badge ${po.status}`}>{po.status}</span>
      </p>
      <table>
        <thead><tr><th>Product</th><th className="num">Qty</th><th className="num">Unit cost</th><th className="num">Line total</th></tr></thead>
        <tbody>
          {po.lines.map((l) => (
            <tr key={l.sku}>
              <td>{text(l.product)} ({text(l.sku)})</td>
              <td className="num">{count(l.quantity)}</td>
              <td className="num">{money(l.unit_cost)}</td>
              <td className="num">{money(l.line_total)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ textAlign: "right" }}><strong>Total {money(po.total)}</strong></p>
      {po.notes ? <p className="muted">Notes: {po.notes}</p> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
      {po.status === "draft" && onApprove ? (
        <button type="button" disabled={busy} onClick={onApprove}>{busy ? "Approving…" : "Approve (managers)"}</button>
      ) : null}
    </div>
  );
}

export function PoCardWidget() {
  const { app, connectError, result } = useToolWidget("Purchase order");
  const [po, setPo] = React.useState<Po | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => setPo(readPo(result)), [result]);
  const status = <StatusView title="Purchase order" connectError={connectError} result={result} />;
  if (connectError || !result || result.isError || !po) return status;
  const approve = async () => {
    if (!app) return;
    setBusy(true);
    setError(null);
    const res = await callTool(app, "approve_purchase_order", { po_number: po.po_number });
    setBusy(false);
    if (res.isError) return setError(resultText(res) || "Could not approve.");
    setPo(readPo(res) ?? po);
  };
  return <PoCardView po={po} busy={busy} error={error} onApprove={approve} />;
}
