import * as React from "react";
import { createRoot } from "react-dom/client";

export interface OrdersTableProps {
  orders: Array<{ order_id: string; order_date: string; customer_name: string; total: number }>;
  hasMore: boolean;
  nextCursor: string | null;
}

export function OrdersTable({ orders, hasMore, nextCursor }: OrdersTableProps) {
  return (
    <div style={{ fontFamily: "system-ui, sans-serif", padding: "16px" }}>
      <h2>Orders Table</h2>
      <table style={{ borderCollapse: "collapse", width: "100%" }}>
        <thead>
          <tr>
            <th style={{ border: "1px solid #ccc", padding: "8px", textAlign: "left" }}>Order ID</th>
            <th style={{ border: "1px solid #ccc", padding: "8px", textAlign: "left" }}>Date</th>
            <th style={{ border: "1px solid #ccc", padding: "8px", textAlign: "left" }}>Customer</th>
            <th style={{ border: "1px solid #ccc", padding: "8px", textAlign: "right" }}>Total</th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.order_id}>
              <td style={{ border: "1px solid #ccc", padding: "8px" }}>{o.order_id}</td>
              <td style={{ border: "1px solid #ccc", padding: "8px" }}>{o.order_date}</td>
              <td style={{ border: "1px solid #ccc", padding: "8px" }}>{o.customer_name}</td>
              <td style={{ border: "1px solid #ccc", padding: "8px", textAlign: "right" }}>{o.total.toLocaleString("en-US", { style: "currency", currency: "USD" })}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {hasMore && (
        <button style={{ marginTop: "12px", padding: "8px 16px" }}>Load more ({nextCursor})</button>
      )}
    </div>
  );
}

if (typeof document !== "undefined") {
  const root = createRoot(document.getElementById("root")!);
  root.render(<OrdersTable orders={[]} hasMore={false} nextCursor={null} />);
}