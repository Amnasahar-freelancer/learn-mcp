import * as React from "react";
import { createRoot } from "react-dom/client";

export interface OrderFormProps {
  onSubmit: (order: { customer_id: string; items: Array<{ product_id: string; quantity: number }> }) => void;
}

export function OrderForm({ onSubmit }: OrderFormProps) {
  const [customerId, setCustomerId] = React.useState("");
  const [items, setItems] = React.useState<Array<{ product_id: string; quantity: number }>>([{ product_id: "", quantity: 1 }]);
  const [status, setStatus] = React.useState<string | null>(null);

  const addItem = () => {
    setItems([...items, { product_id: "", quantity: 1 }]);
  };

  const removeItem = (idx: number) => {
    setItems(items.filter((_, i) => i !== idx));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit({ customer_id: customerId, items });
  };

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", padding: "16px", maxWidth: "500px" }}>
      <h2>Order Entry Form</h2>
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
        <div>
          <label style={{ display: "block", marginBottom: "4px", fontWeight: "600" }}>Customer ID</label>
          <input
            value={customerId}
            onChange={(e) => setCustomerId(e.target.value)}
            placeholder="e.g. cust-1"
            style={{ width: "100%", padding: "8px", border: "1px solid #ccc", borderRadius: "6px" }}
          />
        </div>
        <div style={{ border: "1px solid #ccc", borderRadius: "6px", padding: "12px" }}>
          <h3 style={{ margin: "0 0 8px 0" }}>Items</h3>
          {items.map((item, idx) => (
            <div key={idx} style={{ display: "flex", gap: "8px", marginBottom: "8px" }}>
              <input
                value={item.product_id}
                onChange={(e) => {
                  const next = [...items];
                  next[idx].product_id = e.target.value;
                  setItems(next);
                }}
                placeholder="Product ID"
                style={{ flex: 1, padding: "6px", border: "1px solid #ccc", borderRadius: "4px" }}
              />
              <input
                type="number"
                value={item.quantity}
                onChange={(e) => {
                  const next = [...items];
                  next[idx].quantity = Math.max(1, Number(e.target.value) || 1);
                  setItems(next);
                }}
                min="1"
                style={{ width: "80px", padding: "6px", border: "1px solid #ccc", borderRadius: "4px" }}
              />
              <button type="button" onClick={() => removeItem(idx)} style={{ padding: "6px 12px" }}>Remove</button>
            </div>
          ))}
          <button type="button" onClick={addItem} style={{ padding: "6px 12px" }}>+ Add item</button>
        </div>
        <button
          type="submit"
          disabled={!customerId || items.some((i) => !i.product_id)}
          style={{ padding: "10px 20px", background: "#2563eb", color: "white", border: "none", borderRadius: "6px", cursor: "pointer" }}
        >
          Place Order
        </button>
      </form>
      {status && <p style={{ marginTop: "12px", color: status.startsWith("Created") ? "#166534" : "#dc2626" }}>{status}</p>}
    </div>
  );
}

if (typeof document !== "undefined") {
  const root = createRoot(document.getElementById("root")!);
  root.render(<OrderForm onSubmit={() => {}} />);
}