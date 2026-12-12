export type StockStatus = "out" | "low" | "ok";

/** Classify a stock level: out at zero, low at or below the reorder point, else ok. */
export function stockStatus(onHand: number, reorderPoint: number): StockStatus {
  if (onHand <= 0) return "out";
  if (onHand <= reorderPoint) return "low";
  return "ok";
}

/** How much to order to reach the target (default twice the reorder point). */
export function suggestReorderQty(onHand: number, reorderPoint: number, target = reorderPoint * 2): number {
  const goal = Math.max(reorderPoint, target);
  return Math.max(0, goal - onHand);
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function lineTotal(quantity: number, unitCost: number): number {
  return round2(quantity * unitCost);
}

export type PoLineInput = { product_id: string; quantity: number; unit_cost?: number };

/** A purchase order needs at least one line, positive quantities, and no duplicate product. */
export function validatePoLines(lines: PoLineInput[]): { ok: true } | { ok: false; error: string } {
  if (!Array.isArray(lines) || lines.length === 0) return { ok: false, error: "empty" };
  const seen = new Set<string>();
  for (const line of lines) {
    if (!line || typeof line.product_id !== "string" || line.product_id.trim() === "") return { ok: false, error: "missing_product" };
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) return { ok: false, error: "bad_quantity" };
    if (line.unit_cost !== undefined && (!Number.isFinite(line.unit_cost) || line.unit_cost < 0)) return { ok: false, error: "bad_cost" };
    if (seen.has(line.product_id)) return { ok: false, error: "duplicate_product" };
    seen.add(line.product_id);
  }
  return { ok: true };
}
