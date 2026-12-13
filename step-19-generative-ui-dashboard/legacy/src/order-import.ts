/**
 * Pure parsing and batching for bulk order imports.
 *
 * Kept free of runtime imports so it can be unit-tested in plain Node. The tool
 * uses it to validate the CSV and split it into queue messages; the consumer
 * uses deterministic order IDs so a retried message never creates a duplicate.
 */
import type { TenantEnvelope } from "./tenant.js";

export const IMPORT_MAX_CHARS = 200_000;
export const IMPORT_MAX_ROWS = 5_000;
export const IMPORT_BATCH_SIZE = 50;
export const IMPORT_HEADER = ["customer_id", "product_id", "quantity", "order_date"] as const;

export type ImportRow = {
  rowNumber: number;
  customer_id: string;
  product_id: string;
  quantity: number;
  order_date: string;
};

export type RowError = { rowNumber: number; reason: string };

export type ParseResult = {
  ok: boolean;
  error?: string;
  rows: ImportRow[];
  errors: RowError[];
};

export type ImportMessage = {
  type: "order-import";
  envelope: TenantEnvelope;
  importId: string;
  rows: ImportRow[];
};

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Validate and parse CSV text with the header: customer_id,product_id,quantity,order_date. */
export function parseOrderCsv(csv: string): ParseResult {
  if (typeof csv !== "string" || csv.trim().length === 0) {
    return { ok: false, error: "The CSV is empty.", rows: [], errors: [] };
  }
  if (csv.length > IMPORT_MAX_CHARS) {
    return { ok: false, error: `The CSV is too large (${csv.length} characters; limit ${IMPORT_MAX_CHARS}).`, rows: [], errors: [] };
  }

  const lines = csv.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return { ok: false, error: "The CSV is empty.", rows: [], errors: [] };
  }

  const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const expected = [...IMPORT_HEADER];
  if (header.length !== expected.length || expected.some((name, i) => header[i] !== name)) {
    return {
      ok: false,
      error: `Unexpected header. Expected "${expected.join(",")}" but got "${lines[0].trim()}".`,
      rows: [],
      errors: [],
    };
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > IMPORT_MAX_ROWS) {
    return { ok: false, error: `Too many rows (${dataLines.length}; limit ${IMPORT_MAX_ROWS}).`, rows: [], errors: [] };
  }

  const rows: ImportRow[] = [];
  const errors: RowError[] = [];

  dataLines.forEach((line, idx) => {
    const rowNumber = idx + 1;
    const cells = line.split(",").map((c) => c.trim());
    if (cells.length !== 4) {
      errors.push({ rowNumber, reason: `Expected 4 columns but found ${cells.length}.` });
      return;
    }
    const [customer_id, product_id, quantityRaw, order_date] = cells;
    if (!customer_id) return errors.push({ rowNumber, reason: "Missing customer_id." });
    if (!product_id) return errors.push({ rowNumber, reason: "Missing product_id." });
    if (!/^\d+$/.test(quantityRaw) || Number(quantityRaw) < 1) {
      return errors.push({ rowNumber, reason: `Invalid quantity "${quantityRaw}" (must be a whole number of 1 or more).` });
    }
    if (!isIsoDate(order_date)) {
      return errors.push({ rowNumber, reason: `Invalid order_date "${order_date}" (use YYYY-MM-DD).` });
    }
    rows.push({ rowNumber, customer_id, product_id, quantity: Number(quantityRaw), order_date });
  });

  if (rows.length === 0) {
    return { ok: false, error: "No valid rows to import.", rows: [], errors };
  }

  return { ok: true, rows, errors };
}

/** Split valid rows into queue messages of at most IMPORT_BATCH_SIZE rows. */
export function buildImportBatches(
  importId: string,
  envelope: TenantEnvelope,
  rows: ImportRow[],
): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
    messages.push({
      type: "order-import",
      envelope,
      importId,
      rows: rows.slice(i, i + IMPORT_BATCH_SIZE),
    });
  }
  return messages;
}

/**
 * Deterministic order ID for an imported row. The import ID plus row number
 * means a retried message targets the same order, so `ON CONFLICT DO NOTHING`
 * makes the write idempotent.
 */
export function importOrderId(importId: string, rowNumber: number): string {
  return `imp-${importId}-${rowNumber}`;
}
