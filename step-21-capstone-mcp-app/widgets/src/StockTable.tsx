// Step 21: the stock table (ui://stock-table), shown with list_stock results.
// Lowest stock first; "Load more" calls list_stock again through the host
// with the cursor, and the server checks the company again.
import * as React from "react";
import { StatusView, callTool, count, money, resultText, text, useToolWidget, type ToolResultLike } from "./shared.js";

export type StockItem = { sku: string; product: string; on_hand: number; reorder_point: number; supplier: string; unit_cost: number; status: string };
export type StockPage = { items: StockItem[]; hasMore: boolean; nextCursor: string | null };

export function readStock(result: ToolResultLike | null): StockPage {
  const sc = result?.structuredContent ?? {};
  return {
    items: Array.isArray(sc.items) ? (sc.items as StockItem[]) : [],
    hasMore: sc.hasMore === true,
    nextCursor: typeof sc.nextCursor === "string" ? sc.nextCursor : null,
  };
}

const BADGE: Record<string, string> = { ok: "In stock", low: "Low", out: "Out" };

export function StockTableView(props: { page: StockPage; busy?: boolean; error?: string | null; onMore?: () => void }) {
  const { page, busy = false, error = null, onMore } = props;
  return (
    <div className="widget">
      <h1>Stock</h1>
      {page.items.length === 0 ? (
        <p className="notice">No products match.</p>
      ) : (
        <table>
          <thead>
            <tr><th>SKU</th><th>Product</th><th className="num">On hand</th><th className="num">Reorder at</th><th>Supplier</th><th className="num">Unit cost</th><th>Status</th></tr>
          </thead>
          <tbody>
            {page.items.map((s) => (
              <tr key={s.sku}>
                <td>{text(s.sku)}</td>
                <td>{text(s.product)}</td>
                <td className="num">{count(s.on_hand)}</td>
                <td className="num">{count(s.reorder_point)}</td>
                <td>{text(s.supplier)}</td>
                <td className="num">{money(s.unit_cost)}</td>
                <td><span className={`badge ${s.status}`}>{BADGE[s.status] ?? text(s.status)}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {error ? <p className="error" role="alert">{error}</p> : null}
      {page.hasMore && onMore ? (
        <button type="button" className="secondary" disabled={busy} onClick={onMore} style={{ marginTop: 10 }}>{busy ? "Loading…" : "Load more"}</button>
      ) : null}
    </div>
  );
}

export function StockTableWidget() {
  const { app, connectError, result, toolInput } = useToolWidget("Stock table");
  const [page, setPage] = React.useState<StockPage>(() => readStock(null));
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => setPage(readStock(result)), [result]);
  const status = <StatusView title="Stock" connectError={connectError} result={result} />;
  if (connectError || !result || result.isError) return status;
  const more = async () => {
    if (!app || !page.nextCursor) return;
    setBusy(true);
    setError(null);
    const args: Record<string, unknown> = { cursor: page.nextCursor };
    for (const key of ["status", "page_size"]) if (toolInput[key] !== undefined) args[key] = toolInput[key];
    const next = await callTool(app, "list_stock", args);
    setBusy(false);
    if (next.isError) return setError(resultText(next) || "Could not load more.");
    const got = readStock(next);
    setPage({ items: [...page.items, ...got.items], hasMore: got.hasMore, nextCursor: got.nextCursor });
  };
  return <StockTableView page={page} busy={busy} error={error} onMore={more} />;
}
