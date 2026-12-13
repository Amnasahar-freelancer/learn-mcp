// The order form, shown with open_order_form results (ui://order-form).
// The customer and product lists come from the tool result, so they are the
// signed-in company's own. "Create order" calls create_order through the host:
// the server checks the company again, copies prices from the catalog and
// saves the whole order in one transaction, or nothing.
import * as React from "react";
import { StatusView, callTool, money, resultText, text, useToolWidget, type ToolResultLike } from "./shared.js";

export type FormCustomer = { name: string; email: string };
export type FormProduct = { sku: string; name: string; catalog_price?: number };
export type OrderFormOptions = { customers: FormCustomer[]; products: FormProduct[] };
export type OrderDraft = { customer_email: string; items: { sku: string; quantity: number }[] };
export type Outcome = { ok: true; message: string; orderNumber: string } | { ok: false; message: string };

/** The server's own limits (createOrderInput), checked here too for a quicker answer. */
export const MAX_ITEMS = 20;
export const MAX_QUANTITY = 1000;

export function readFormOptions(result: ToolResultLike | null): OrderFormOptions {
  const sc = result?.structuredContent ?? {};
  return {
    customers: Array.isArray(sc.customers) ? (sc.customers as FormCustomer[]) : [],
    products: Array.isArray(sc.products) ? (sc.products as FormProduct[]) : [],
  };
}

/** Returns what is wrong with the draft, or null when it can be sent. */
export function validateDraft(draft: OrderDraft): string | null {
  if (!draft.customer_email) return "Choose a customer.";
  if (draft.items.length === 0) return "Add at least one product.";
  if (draft.items.length > MAX_ITEMS) return `An order can have at most ${MAX_ITEMS} different products.`;
  if (draft.items.some((i) => !i.sku)) return "Choose a product on every line, or remove the empty line.";
  if (new Set(draft.items.map((i) => i.sku)).size !== draft.items.length) return "Each product may appear only once: combine the quantities.";
  if (draft.items.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > MAX_QUANTITY)) {
    return `Quantities must be whole numbers from 1 to ${MAX_QUANTITY}.`;
  }
  return null;
}

/** Reads create_order's result into a message for the form. */
export function readOutcome(result: ToolResultLike): Outcome {
  if (result.isError) return { ok: false, message: resultText(result) || "The order was not created." };
  const sc = result.structuredContent ?? {};
  const orderNumber = text(sc.orderNumber);
  return { ok: true, orderNumber, message: `Created order ${orderNumber} for ${text(sc.customer)}, total ${money(sc.total)}.` };
}

export function OrderFormView(props: { options: OrderFormOptions; onSubmit?: (draft: OrderDraft) => Promise<Outcome> }) {
  const { options, onSubmit } = props;
  const [customerEmail, setCustomerEmail] = React.useState("");
  const [items, setItems] = React.useState<{ sku: string; quantity: number }[]>([{ sku: "", quantity: 1 }]);
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [outcome, setOutcome] = React.useState<Outcome | null>(null);

  const priceOf = (sku: string) => options.products.find((p) => p.sku === sku)?.catalog_price;
  const estimate = items.reduce((sum, i) => sum + (Number(priceOf(i.sku)) || 0) * (i.quantity || 0), 0);

  const setItem = (index: number, change: Partial<{ sku: string; quantity: number }>) =>
    setItems((prev) => prev.map((item, i) => (i === index ? { ...item, ...change } : item)));

  const reset = () => {
    setCustomerEmail("");
    setItems([{ sku: "", quantity: 1 }]);
    setOutcome(null);
    setProblem(null);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!onSubmit || busy) return;
    const draft = { customer_email: customerEmail, items };
    const invalid = validateDraft(draft);
    setProblem(invalid);
    if (invalid) return;
    setBusy(true);
    const result = await onSubmit(draft);
    setBusy(false);
    setOutcome(result);
  };

  if (options.customers.length === 0 || options.products.length === 0) {
    return (
      <div className="widget">
        <h1>New order</h1>
        <p className="notice">
          {options.customers.length === 0 ? "Your company has no customers yet" : "Your company has no products yet"}, so an order
          can&rsquo;t be created here.
        </p>
      </div>
    );
  }

  // After a success the form locks until the user starts another order, so a
  // second click can never create the same order twice.
  const done = outcome?.ok === true;

  return (
    <div className="widget">
      <h1>New order</h1>
      <p className="sub">Prices come from your catalog when the order is saved.</p>
      <form onSubmit={submit} noValidate>
        <label htmlFor="customer">Customer</label>
        <div className="row">
          <select id="customer" className="grow" value={customerEmail} disabled={busy || done} onChange={(e) => setCustomerEmail(e.target.value)}>
            <option value="">Choose a customer…</option>
            {options.customers.map((c) => (
              <option key={c.email} value={c.email}>
                {text(c.name)} ({text(c.email)})
              </option>
            ))}
          </select>
        </div>

        <label>Products</label>
        {items.map((item, index) => (
          <div className="row" key={index} style={{ marginBottom: 6 }}>
            <select
              aria-label={`Product ${index + 1}`}
              className="grow"
              value={item.sku}
              disabled={busy || done}
              onChange={(e) => setItem(index, { sku: e.target.value })}
            >
              <option value="">Choose a product…</option>
              {options.products.map((p) => (
                <option key={p.sku} value={p.sku}>
                  {text(p.name)} ({text(p.sku)}) {p.catalog_price != null ? `– ${money(p.catalog_price)}` : ""}
                </option>
              ))}
            </select>
            <input
              aria-label={`Quantity ${index + 1}`}
              className="qty"
              type="number"
              min={1}
              max={MAX_QUANTITY}
              step={1}
              value={item.quantity}
              disabled={busy || done}
              onChange={(e) => setItem(index, { quantity: Math.trunc(Number(e.target.value)) })}
            />
            <button
              type="button"
              className="secondary"
              aria-label={`Remove product ${index + 1}`}
              disabled={busy || done || items.length === 1}
              onClick={() => setItems((prev) => prev.filter((_, i) => i !== index))}
            >
              Remove
            </button>
          </div>
        ))}
        <div className="row">
          <button
            type="button"
            className="secondary"
            disabled={busy || done || items.length >= MAX_ITEMS}
            onClick={() => setItems((prev) => [...prev, { sku: "", quantity: 1 }])}
          >
            + Add product
          </button>
          <span className="muted">Estimated total: {money(estimate)}</span>
        </div>

        {problem ? <p className="error" role="alert">{problem}</p> : null}
        {outcome ? (
          <p className={outcome.ok ? "success" : "error"} role={outcome.ok ? "status" : "alert"}>
            {outcome.message}
          </p>
        ) : null}

        <div className="row actions">
          {done ? (
            <button type="button" onClick={reset}>Start another order</button>
          ) : (
            <button type="submit" disabled={busy || !onSubmit}>{busy ? "Creating…" : "Create order"}</button>
          )}
        </div>
      </form>
    </div>
  );
}

export function OrderFormWidget() {
  const { app, connectError, result } = useToolWidget("Order form");
  const status = <StatusView title="New order" connectError={connectError} result={result} />;
  if (connectError || !result || result.isError || result.structuredContent?.hasData === false) return status;

  const submit = async (draft: OrderDraft): Promise<Outcome> => {
    if (!app) return { ok: false, message: "Not connected to the chat app yet." };
    const outcome = readOutcome(await callTool(app, "create_order", draft));
    // Tell the model what happened without posting a chat message, so its next
    // answer knows the order exists (and does not create it again).
    if (outcome.ok) {
      await app
        .updateModelContext({ content: [{ type: "text", text: `The user created order ${outcome.orderNumber} in the order form. ${outcome.message}` }] })
        .catch(() => {
          /* the order is saved either way; the host may not support this */
        });
    }
    return outcome;
  };

  return <OrderFormView options={readFormOptions(result)} onSubmit={submit} />;
}
