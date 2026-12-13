// The orders table, shown with list_orders results (ui://orders-table).
// "Load more" calls list_orders again through the host with the same filters
// and the nextCursor, and appends the next page.
import * as React from "react";
import { StatusView, callTool, count, money, resultText, text, useToolWidget, type ToolResultLike } from "./shared.js";

export type OrderRow = {
  order_number: string;
  order_date: string;
  customer: string;
  customer_email?: string;
  lines?: number;
  units?: number;
  total?: number;
};

export type OrdersPage = { orders: OrderRow[]; hasMore: boolean; nextCursor: string | null };

/** Reads list_orders' structured result; anything unexpected becomes an empty page. */
export function readOrdersPage(result: ToolResultLike | null): OrdersPage {
  const sc = result?.structuredContent ?? {};
  const orders = Array.isArray(sc.orders) ? (sc.orders as OrderRow[]) : [];
  return { orders, hasMore: sc.hasMore === true, nextCursor: typeof sc.nextCursor === "string" ? sc.nextCursor : null };
}

export function OrdersTableView(props: {
  orders: OrderRow[];
  hasMore: boolean;
  loadingMore?: boolean;
  loadError?: string | null;
  onLoadMore?: () => void;
}) {
  const { orders, hasMore, loadingMore = false, loadError = null, onLoadMore } = props;
  return (
    <div className="widget">
      <h1>Orders</h1>
      <p className="sub">Your company&rsquo;s orders, newest first.</p>
      {orders.length === 0 ? (
        <p className="notice">No orders match these filters.</p>
      ) : (
        <table>
          <caption className="sr-only">Orders, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Date</th>
              <th scope="col">Customer</th>
              <th scope="col" className="num">Units</th>
              <th scope="col" className="num">Total</th>
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={text(o.order_number)}>
                <td>{text(o.order_number)}</td>
                <td>{text(o.order_date)}</td>
                <td>
                  {text(o.customer)}
                  {o.customer_email ? <div className="muted">{text(o.customer_email)}</div> : null}
                </td>
                <td className="num">{count(o.units)}</td>
                <td className="num">{money(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {loadError ? <p className="error" role="alert">{loadError}</p> : null}
      {hasMore && onLoadMore ? (
        <div className="actions">
          <button type="button" className="secondary" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Load more orders"}
          </button>
        </div>
      ) : null}
      <p className="muted" aria-live="polite">{orders.length} order{orders.length === 1 ? "" : "s"} shown{hasMore ? ", more available" : ""}.</p>
    </div>
  );
}

export function OrdersTableWidget() {
  const { app, connectError, result, toolInput } = useToolWidget("Orders table");
  const [page, setPage] = React.useState<OrdersPage>({ orders: [], hasMore: false, nextCursor: null });
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  // A new tool result (a new question) replaces whatever was shown.
  React.useEffect(() => {
    setPage(readOrdersPage(result));
    setLoadError(null);
  }, [result]);

  const status = <StatusView title="Orders" connectError={connectError} result={result} />;
  if (connectError || !result || result.isError || result.structuredContent?.hasData === false) return status;

  const loadMore = async () => {
    if (!app || !page.nextCursor) return;
    setLoadingMore(true);
    setLoadError(null);
    // The same filters the model used, minus its cursor, plus ours.
    const { cursor: _ignored, ...filters } = toolInput;
    const next = await callTool(app, "list_orders", { ...filters, cursor: page.nextCursor });
    setLoadingMore(false);
    if (next.isError) {
      setLoadError(resultText(next) || "Could not load more orders.");
      return;
    }
    const more = readOrdersPage(next);
    setPage((prev) => ({ orders: [...prev.orders, ...more.orders], hasMore: more.hasMore, nextCursor: more.nextCursor }));
  };

  return (
    <OrdersTableView
      orders={page.orders}
      hasMore={page.hasMore}
      loadingMore={loadingMore}
      loadError={loadError}
      onLoadMore={loadMore}
    />
  );
}
