// Step 12: background bulk order imports on Cloudflare Queues.
//
//   bulk_import_orders (producer)  checks the CSV, records the import in Neon,
//                                  puts the valid rows on the queue in batches
//                                  of 50 and answers at once with an import ID.
//   queue() consumer               writes each batch for the company in the
//                                  message's tenant envelope, idempotently.
//   dead-letter consumer           marks the rows of a batch that ran out of
//                                  retries as failed, so the import finishes.
//   get_import_status              rows done, rows failed and why, finished or not.
//
// Tenancy rules (AGENTS.md, "Background work" and "Authority at run time"):
//   * Every message carries the tenant envelope (orgId, userId, requestId),
//     built from the verified token, never from the file.
//   * Before writing, the consumer re-checks in D1 that the user who started
//     the import is STILL an admin of that company. If not, the import is
//     marked refused with a reason and the remaining rows are not written.
//   * Every write runs through runAsTenant: the company's own database (the
//     tenant router) with row-level security set for that transaction.
//
// Delivery is at least once, so the consumer is idempotent: a CSV row is
// recorded once (import_rows key), and the order it becomes has a number made
// from the import ID and row number, inserted with ON CONFLICT DO NOTHING in
// the same transaction.
import { z } from "zod";
import type { Env, TenantContext, Tier } from "./env.js";
import { asErrorResult, asTextResult, forTenant, runAsTenant, ToolError, type Query, type ToolResult } from "./db.js";
import { dateSchema, skuSchema } from "./orders.js";
import { makeEnvelope, type TenantEnvelope } from "./tenant.js";
import { confirmationTokenInput } from "./security.js";
import { PLAN_CANCELLED, planCancelledSince } from "./billing.js";
import { safeError } from "./redact.js";
import { span } from "./observability.js";
import { queueRole } from "./queue-names.js";

// ---------------------------------------------------------------------------
// Names and limits
// ---------------------------------------------------------------------------

/** The queue names carry the step number: a queue has one consumer, so later steps must never share them. */
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-20-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-20-order-imports-dlq";

/** Rows per queue message. One message is written in one transaction. */
export const IMPORT_BATCH_SIZE = 50;
/** The CSV travels as text inside the tool call (through the model's context), so it stays small. */
export const IMPORT_MAX_CHARS = 100_000;
export const IMPORT_MAX_ROWS = 1_000;
/** Queues accept at most 100 messages in one sendBatch: the limits above keep an import to one call (all or nothing). */
const MAX_MESSAGES_PER_SEND = 100;
if (Math.ceil(IMPORT_MAX_ROWS / IMPORT_BATCH_SIZE) > MAX_MESSAGES_PER_SEND) {
  throw new Error("IMPORT_MAX_ROWS / IMPORT_BATCH_SIZE must fit in one sendBatch call");
}

export const IMPORT_COLUMNS = ["customer_email", "sku", "quantity", "order_date"] as const;
export const EXPECTED_HEADER = IMPORT_COLUMNS.join(",");

const IMPORT_ID = /^imp-[0-9a-f]{12}$/;
/** How many failed rows a status answer lists one by one before it summarises. */
const FAILURES_LISTED = 10;

// ---------------------------------------------------------------------------
// Types the Worker runtime gives us (only the parts this module uses)
// ---------------------------------------------------------------------------

export type ImportQueue = {
  sendBatch: (messages: Iterable<{ body: unknown; contentType?: "json" }>) => Promise<unknown>;
};

export type QueueMessageLike = {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack: () => void;
  retry: (options?: { delaySeconds?: number }) => void;
};

export type MessageBatchLike = {
  readonly queue: string;
  readonly messages: readonly QueueMessageLike[];
};

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * Split CSV text into records (RFC 4180: quoted fields, "" for a quote, CRLF
 * or LF). Each record keeps its row number in the file, counting the header
 * as row 1, so a failure can say "row 7" and mean the user's row 7.
 */
export function parseCsvRecords(text: string): { row: number; fields: string[] }[] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: { row: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let row = 1;
  let recordRow = 1;

  const endRecord = () => {
    fields.push(field);
    records.push({ row: recordRow, fields });
    fields = [];
    field = "";
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") row++;
        field += ch;
      }
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      fields.push(field);
      field = "";
    } else if (ch === "\r") {
      /* part of CRLF: the \n ends the record */
    } else if (ch === "\n") {
      endRecord();
      row++;
      recordRow = row;
    } else field += ch;
  }
  if (field !== "" || fields.length > 0) endRecord();
  return records;
}

/** One CSV row, checked and normalised. Every field is checked again by the consumer. */
const importRowFields = z.object({
  customer_email: z.string().trim().toLowerCase().max(254).pipe(z.email("not an email address")),
  sku: z.string().pipe(skuSchema),
  quantity: z
    .string()
    .trim()
    .regex(/^\d+$/, "must be a whole number")
    .transform(Number)
    .pipe(z.number().int().min(1, "must be at least 1").max(1000, "must be at most 1000")),
  order_date: z.string().trim().pipe(dateSchema),
});

/** A row as it travels in a queue message. The consumer validates it again with this schema. */
export const importRowSchema = z.object({
  row: z.number().int().min(2),
  customer_email: z.string().max(254).pipe(z.email()),
  sku: skuSchema,
  quantity: z.number().int().min(1).max(1000),
  order_date: dateSchema,
});
export type ImportRow = z.infer<typeof importRowSchema>;

export type RowFailure = { row: number; reason: string };

export type ParsedImport =
  | { ok: true; rows: ImportRow[]; failures: RowFailure[]; totalRows: number }
  | { ok: false; error: string; message: string };

/** Check the header and limits, then sort every data row into valid rows and failures (with a reason). */
export function parseOrderCsv(text: string): ParsedImport {
  if (text.length > IMPORT_MAX_CHARS) {
    return {
      ok: false,
      error: "csv_too_large",
      message: `The CSV is ${text.length} characters; the limit is ${IMPORT_MAX_CHARS}. Split it into smaller files and import each one.`,
    };
  }
  const records = parseCsvRecords(text).filter((r) => r.fields.some((f) => f.trim() !== ""));
  if (records.length === 0) return { ok: false, error: "csv_empty", message: `The CSV is empty. The first line must be the header: ${EXPECTED_HEADER}` };

  const header = records[0].fields.map((h) => h.trim().toLowerCase());
  const missing = IMPORT_COLUMNS.filter((c) => !header.includes(c));
  const unknown = header.filter((h) => !(IMPORT_COLUMNS as readonly string[]).includes(h));
  const duplicated = header.filter((h, i) => header.indexOf(h) !== i);
  if (missing.length || unknown.length || duplicated.length) {
    const problems = [
      missing.length ? `missing ${missing.join(", ")}` : "",
      unknown.length ? `unexpected ${unknown.map((u) => JSON.stringify(u.slice(0, 40))).join(", ")}` : "",
      duplicated.length ? `repeated ${[...new Set(duplicated)].join(", ")}` : "",
    ].filter(Boolean);
    return {
      ok: false,
      error: "invalid_header",
      message: `The CSV header is not right (${problems.join("; ")}). The first line must name exactly these columns, in any order: ${EXPECTED_HEADER}`,
    };
  }

  const data = records.slice(1);
  if (data.length === 0) return { ok: false, error: "csv_no_rows", message: "The CSV has a header but no rows to import." };
  if (data.length > IMPORT_MAX_ROWS) {
    return {
      ok: false,
      error: "csv_too_many_rows",
      message: `The CSV has ${data.length} rows; the limit is ${IMPORT_MAX_ROWS} per import. Split it into smaller files and import each one.`,
    };
  }

  const rows: ImportRow[] = [];
  const failures: RowFailure[] = [];
  for (const record of data) {
    if (record.fields.length !== header.length) {
      failures.push({ row: record.row, reason: `invalid_row: expected ${header.length} values, found ${record.fields.length}` });
      continue;
    }
    const raw = Object.fromEntries(header.map((h, i) => [h, record.fields[i]]));
    const parsed = importRowFields.safeParse(raw);
    if (!parsed.success) {
      // The reason names the column and the rule, never the cell's own text:
      // the file is untrusted data and the reason goes back to the model.
      const issue = parsed.error.issues[0];
      failures.push({ row: record.row, reason: `invalid_row: ${String(issue.path[0] ?? "row")} ${issue.message}`.slice(0, 300) });
      continue;
    }
    rows.push({ row: record.row, ...parsed.data });
  }
  return { ok: true, rows, failures, totalRows: data.length };
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export const importMessageSchema = z.object({
  v: z.literal(1),
  kind: z.literal("order-import"),
  envelope: z.object({
    orgId: z.string().min(1).max(200),
    userId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(100),
  }),
  importId: z.string().regex(IMPORT_ID),
  rows: z.array(importRowSchema).min(1).max(IMPORT_BATCH_SIZE),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

/** Split the valid rows into queue messages, each wrapped in the tenant envelope. */
export function buildImportMessages(envelope: TenantEnvelope, importId: string, rows: ImportRow[]): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
    messages.push({ v: 1, kind: "order-import", envelope, importId, rows: rows.slice(i, i + IMPORT_BATCH_SIZE) });
  }
  return messages;
}

export function newImportId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `imp-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The order number an imported row becomes. The same row always gets the same number, so a repeat inserts nothing. */
export function importOrderNumber(importId: string, row: number): string {
  return `IMP-${importId.slice(4).toUpperCase()}-${String(row).padStart(4, "0")}`;
}

// ---------------------------------------------------------------------------
// bulk_import_orders (the producer)
// ---------------------------------------------------------------------------

export const bulkImportInput = z.object({
  csv: z
    .string()
    .min(1, "The CSV is empty.")
    .max(IMPORT_MAX_CHARS, `The CSV is over ${IMPORT_MAX_CHARS} characters. Split it into smaller files and import each one.`)
    .describe(
      `The CSV text, header first: ${EXPECTED_HEADER} (any column order). One row is one order of one product for an existing customer; ` +
        `prices come from the catalog. At most ${IMPORT_MAX_ROWS} rows and ${IMPORT_MAX_CHARS} characters.`,
    ),
  filename: z.string().trim().min(1).max(200).optional().describe("The file's name, shown in the import's status. Optional."),
  // Step 20: the second call of a usage confirmation (clients without elicitation).
  confirmation_token: confirmationTokenInput,
});
export type BulkImportInput = z.infer<typeof bulkImportInput>;

function forbidden(message: string): ToolResult {
  return asErrorResult(message, { error: "forbidden", status: 403 });
}

export async function startBulkImport(env: Env, auth: TenantContext, input: BulkImportInput): Promise<ToolResult> {
  if (auth.role !== "admin") {
    return forbidden("Forbidden (403): only admins can import orders in bulk. Ask an admin, or add single orders with create_order.");
  }
  const queue = env.ORDER_IMPORTS;
  if (!queue) {
    return asErrorResult("Bulk import is not available on this server: the import queue is not bound. Nothing was imported.", {
      error: "import_queue_unavailable",
      nextAction: "Ask the server owner to bind the ORDER_IMPORTS queue in wrangler.jsonc.",
    });
  }

  const parsed = parseOrderCsv(input.csv);
  if (!parsed.ok) {
    return asErrorResult(`${parsed.message} Nothing was imported.`, {
      error: parsed.error,
      expectedHeader: EXPECTED_HEADER,
      maxRows: IMPORT_MAX_ROWS,
      maxCharacters: IMPORT_MAX_CHARS,
      nextAction: "Fix the CSV as described, then call bulk_import_orders again.",
    });
  }

  const importId = newImportId();
  const envelope = makeEnvelope(auth, crypto.randomUUID());
  const messages = buildImportMessages(envelope, importId, parsed.rows);
  const filename = input.filename ?? null;

  // 1. Record the import, and the rows already rejected, before anything is queued:
  //    the consumer must always find the import it is writing for.
  const recorded = await forTenant(env, auth, "bulk_import_orders", "write", async (query) => {
    await query(
      `INSERT INTO imports (org_id, import_id, user_id, filename, total_rows, status)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [auth.orgId, importId, auth.userId, filename, parsed.totalRows, messages.length ? "queued" : "finished"],
    );
    if (parsed.failures.length) {
      await query(
        `INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
         SELECT $1, $2, f.row_number, 'failed', f.reason
         FROM unnest($3::int[], $4::text[]) AS f(row_number, reason)`,
        [auth.orgId, importId, parsed.failures.map((f) => f.row), parsed.failures.map((f) => f.reason)],
      );
    }
    return asTextResult("recorded", {});
  });
  if (recorded.isError) return recorded;

  // 2. Queue the valid rows. One sendBatch call (at most 20 messages): all or nothing.
  if (messages.length) {
    try {
      await span("queue.send", { queue: "order-imports", messages: messages.length, orgId: auth.orgId }, () =>
        queue.sendBatch(messages.map((body) => ({ body, contentType: "json" as const }))),
      );
    } catch (error) {
      console.error("bulk_import_orders: queue send failed:", safeError(error));
      await runAsTenant(env, auth, "write", (query) =>
        query(
          `UPDATE imports SET status = 'failed', reason = $3, updated_at = now()
           WHERE org_id = $1 AND import_id = $2`,
          [auth.orgId, importId, "The rows could not be queued. Nothing was imported."],
        ),
      ).catch(() => {});
      return asErrorResult("The import could not be queued, so nothing was imported. Please try again in a moment.", {
        error: "import_queue_failed",
        importId,
        nextAction: "Call bulk_import_orders again with the same CSV. This import is marked failed and will not run.",
      });
    }
  }

  const queued = parsed.rows.length;
  const rejected = parsed.failures.length;
  const listed = parsed.failures.slice(0, FAILURES_LISTED);
  const lines = [
    `Import ${importId} started for ${parsed.totalRows} row${parsed.totalRows === 1 ? "" : "s"}${filename ? ` from ${filename}` : ""}.`,
    queued
      ? `${queued} row${queued === 1 ? " is" : "s are"} queued and will be written in the background, in ${messages.length} batch${messages.length === 1 ? "" : "es"} of up to ${IMPORT_BATCH_SIZE}.`
      : "No row was valid, so nothing was queued.",
    rejected ? `${rejected} row${rejected === 1 ? " was" : "s were"} rejected now:` : "",
    ...listed.map((f) => `- row ${f.row}: ${f.reason}`),
    rejected > listed.length ? `- and ${rejected - listed.length} more (see get_import_status).` : "",
    `Call get_import_status with import_id ${importId} to see progress and failed rows.`,
  ].filter(Boolean);

  return asTextResult(lines.join("\n"), {
    importId,
    status: queued ? "queued" : "finished",
    totalRows: parsed.totalRows,
    queuedRows: queued,
    rejectedRows: rejected,
    batches: messages.length,
    failures: listed,
    nextAction: `Call get_import_status with import_id ${importId} until finished is true.`,
  });
}

// ---------------------------------------------------------------------------
// get_import_status
// ---------------------------------------------------------------------------

export const importStatusInput = z.object({
  import_id: z
    .string()
    .trim()
    .regex(IMPORT_ID, "An import ID looks like imp-1a2b3c4d5e6f (bulk_import_orders returns it).")
    .optional()
    .describe("The import ID that bulk_import_orders returned. Leave out to list your five most recent imports."),
});
export type ImportStatusInput = z.infer<typeof importStatusInput>;

type ImportRecord = {
  import_id: string;
  filename: string | null;
  status: string;
  reason: string | null;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  created_at: string;
};

const IMPORT_SELECT = `
  SELECT i.import_id, i.filename, i.status, i.reason, i.total_rows,
         to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
         (SELECT count(*)::int FROM import_rows r
           WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.status = 'done')   AS rows_done,
         (SELECT count(*)::int FROM import_rows r
           WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.status = 'failed') AS rows_failed
  FROM imports AS i
  WHERE i.org_id = $1 AND i.user_id = $2`;

const STOPPED = new Set(["finished", "refused", "failed"]);

function summarise(r: ImportRecord) {
  const pending = Math.max(0, r.total_rows - r.rows_done - r.rows_failed);
  return {
    importId: r.import_id,
    filename: r.filename,
    status: r.status,
    finished: STOPPED.has(r.status),
    totalRows: r.total_rows,
    rowsDone: r.rows_done,
    rowsFailed: r.rows_failed,
    // Rows of a refused or failed import that were never written are not "pending": they will not run.
    rowsPending: STOPPED.has(r.status) ? 0 : pending,
    rowsNotImported: STOPPED.has(r.status) ? pending : 0,
    reason: r.reason,
    startedAt: r.created_at,
  };
}

export async function getImportStatus(env: Env, auth: TenantContext, input: ImportStatusInput): Promise<ToolResult> {
  return forTenant(env, auth, "get_import_status", "read", async (query) => {
    if (!input.import_id) {
      const recent = (await query<ImportRecord>(`${IMPORT_SELECT} ORDER BY i.created_at DESC LIMIT 5`, [auth.orgId, auth.userId])).map(summarise);
      const text = recent.length
        ? `Your ${recent.length} most recent import${recent.length === 1 ? "" : "s"}:\n` +
          recent.map((s) => `- ${s.importId}${s.filename ? ` (${s.filename})` : ""}: ${s.status}, ${s.rowsDone} done, ${s.rowsFailed} failed of ${s.totalRows}`).join("\n")
        : "You have no imports yet. Start one with bulk_import_orders.";
      return asTextResult(text, { imports: recent, count: recent.length });
    }

    // Only the caller's own imports, in the caller's company: anyone else's
    // gets the same "not found", so the answer never says whether it exists.
    const found = await query<ImportRecord>(`${IMPORT_SELECT} AND i.import_id = $3`, [auth.orgId, auth.userId, input.import_id]);
    if (found.length === 0) {
      throw new ToolError(`No import ${input.import_id} of yours was found in this company.`, {
        error: "import_not_found",
        nextAction: "Call get_import_status without import_id to list your recent imports.",
      });
    }
    const status = summarise(found[0]);
    const failures = await query<{ row: number; reason: string }>(
      `SELECT row_number AS row, reason FROM import_rows
       WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
       ORDER BY row_number LIMIT $3`,
      [auth.orgId, input.import_id, FAILURES_LISTED],
    );
    // Many failures are summarised by kind (the reason's code, before the colon) instead of listed.
    const byKind =
      status.rowsFailed > FAILURES_LISTED
        ? await query<{ kind: string; rows: number; first_row: number }>(
            `SELECT split_part(reason, ':', 1) AS kind, count(*)::int AS rows, min(row_number) AS first_row
             FROM import_rows WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
             GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 10`,
            [auth.orgId, input.import_id],
          )
        : [];

    const head = status.finished
      ? status.status === "finished"
        ? `Import ${status.importId} is finished: ${status.rowsDone} of ${status.totalRows} rows imported, ${status.rowsFailed} failed.`
        : `Import ${status.importId} stopped (${status.status}): ${status.reason ?? "no reason recorded"} ` +
          `${status.rowsDone} rows were imported, ${status.rowsFailed} failed and ${status.rowsNotImported} were not imported.`
      : `Import ${status.importId} is ${status.status}: ${status.rowsDone} done, ${status.rowsFailed} failed, ${status.rowsPending} still waiting, of ${status.totalRows}. Check again in a few seconds.`;
    const lines = [
      head,
      failures.length ? "Failed rows (row numbers count the header as row 1):" : "",
      ...failures.map((f) => `- row ${f.row}: ${f.reason}`),
      status.rowsFailed > failures.length ? `- and ${status.rowsFailed - failures.length} more failed rows. By kind: ${byKind.map((k) => `${k.kind} ${k.rows}`).join(", ")}.` : "",
      status.rowsFailed ? "To retry failed rows, fix them and import just those rows again." : "",
    ].filter(Boolean);

    return asTextResult(lines.join("\n"), {
      ...status,
      failures,
      failuresByKind: byKind.map((k) => ({ kind: k.kind, rows: k.rows, firstRow: k.first_row })),
      moreFailures: Math.max(0, status.rowsFailed - failures.length),
    });
  });
}

// ---------------------------------------------------------------------------
// The consumers
// ---------------------------------------------------------------------------

/** A seam for the tests: a fault injected before a message's transaction commits. */
export const consumerHooks: { beforeCommit?: (msg: ImportMessage) => void | Promise<void> } = {};

type Authority = { allowed: true; tier: Tier } | { allowed: false; tier: Tier; reason: string };

/**
 * Who may still write for this message, read from D1 NOW, not when the import
 * began. Throws if D1 can't be read, so the message is retried rather than an
 * import being refused because of an outage.
 */
async function currentAuthority(env: Env, envelope: TenantEnvelope): Promise<Authority> {
  const member = await env.DB.prepare("SELECT role FROM member WHERE organization_id = ? AND user_id = ? LIMIT 1")
    .bind(envelope.orgId, envelope.userId)
    .first<{ role?: string }>();
  const tier = await tierFor(env, envelope.orgId);
  if (!member) {
    return {
      allowed: false,
      tier,
      reason: "The user who started this import is no longer a member of this company, so the remaining rows were not imported.",
    };
  }
  if (member.role !== "admin") {
    return {
      allowed: false,
      tier,
      reason: "The user who started this import is no longer an admin of this company (only admins may import orders), so the remaining rows were not imported.",
    };
  }
  return { allowed: true, tier };
}

async function tierFor(env: Env, orgId: string): Promise<Tier> {
  const row = await env.DB.prepare("SELECT tier FROM tenant_registry WHERE org_id = ? LIMIT 1").bind(orgId).first<{ tier?: string }>();
  return row?.tier === "enterprise" ? "enterprise" : "shared";
}

/** The context a message's writes run under: its envelope's company, on that company's own database. */
function messageContext(envelope: TenantEnvelope, tier: Tier): TenantContext {
  return { orgId: envelope.orgId, userId: envelope.userId, role: "member", tier };
}

/** Lock the import's row for this transaction (so two batches don't race on its status) and read it. */
async function lockImport(query: Query, orgId: string, importId: string) {
  const rows = await query<{ user_id: string; status: string }>(
    "SELECT user_id, status FROM imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE",
    [orgId, importId],
  );
  return rows[0] ?? null;
}

/** Move the import on: running while rows are waiting, finished once every row has an outcome. */
async function updateProgress(query: Query, orgId: string, importId: string) {
  await query(
    `UPDATE imports AS i
     SET status = CASE WHEN (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id) >= i.total_rows
                       THEN 'finished' ELSE 'running' END,
         updated_at = now()
     WHERE i.org_id = $1 AND i.import_id = $2 AND i.status IN ('queued', 'running')`,
    [orgId, importId],
  );
}

/** Write one message's rows. Throws on database errors so the queue retries the message. */
export async function importMessage(env: Env, msg: ImportMessage): Promise<"written" | "refused" | "skipped"> {
  const { envelope, importId } = msg;
  const authority = await currentAuthority(env, envelope);
  const ctx = messageContext(envelope, authority.tier);

  if (!authority.allowed) {
    await runAsTenant(env, ctx, "write", async (query) => {
      await query(
        `UPDATE imports SET status = 'refused', reason = $4, updated_at = now()
         WHERE org_id = $1 AND import_id = $2 AND user_id = $3 AND status IN ('queued', 'running')`,
        [envelope.orgId, importId, envelope.userId, authority.reason],
      );
    });
    console.warn(`order-import ${importId}: refused (request ${envelope.requestId}): the starting user's right to import is gone`);
    return "refused";
  }

  return runAsTenant(env, ctx, "write", async (query) => {
    const record = await lockImport(query, envelope.orgId, importId);
    // Not this company's import (row-level security hides any other), or not
    // this user's: write nothing. Retrying would not change the answer.
    if (!record || record.user_id !== envelope.userId) {
      console.warn(`order-import ${importId}: no such import for the envelope's company and user (request ${envelope.requestId}); message dropped`);
      return "skipped";
    }
    if (record.status !== "queued" && record.status !== "running") return "skipped";
    // Step 20: a paid plan cancelled after this import was started stops it here.
    const [started] = await query<{ created_at: string | Date }>("SELECT created_at FROM imports WHERE org_id = $1 AND import_id = $2", [envelope.orgId, importId]);
    if (started && (await planCancelledSince(query, envelope.orgId, started.created_at))) {
      await query(
        "UPDATE imports SET status = 'refused', reason = $3, updated_at = now() WHERE org_id = $1 AND import_id = $2 AND status IN ('queued', 'running')",
        [envelope.orgId, importId, PLAN_CANCELLED],
      );
      return "refused";
    }

    const numbers = msg.rows.map((r) => r.row);
    const recorded = new Set(
      (
        await query<{ row_number: number }>(
          "SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])",
          [envelope.orgId, importId, numbers],
        )
      ).map((r) => r.row_number),
    );
    const todo = msg.rows.filter((r) => !recorded.has(r.row));

    if (todo.length) {
      const customers = new Map(
        (
          await query<{ customer_id: string; email: string }>(
            "SELECT customer_id, email FROM customers WHERE org_id = $1 AND email = ANY($2::text[])",
            [envelope.orgId, [...new Set(todo.map((r) => r.customer_email))]],
          )
        ).map((c) => [c.email, c.customer_id]),
      );
      const products = new Set(
        (
          await query<{ sku: string }>("SELECT sku FROM products WHERE org_id = $1 AND sku = ANY($2::text[])", [
            envelope.orgId,
            [...new Set(todo.map((r) => r.sku))],
          ])
        ).map((p) => p.sku),
      );
      const today = new Date().toISOString().slice(0, 10);

      for (const row of todo) {
        const customerId = customers.get(row.customer_email);
        const reason = !customerId
          ? `customer_not_found: no customer with the email ${row.customer_email} in your company`
          : !products.has(row.sku)
            ? `product_not_found: the SKU ${row.sku} is not in your catalog`
            : row.order_date > today
              ? "future_date: order_date cannot be in the future"
              : null;
        if (reason) {
          await query(
            `INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
             VALUES ($1, $2, $3, 'failed', $4) ON CONFLICT DO NOTHING`,
            [envelope.orgId, importId, row.row, reason.slice(0, 300)],
          );
          continue;
        }
        const orderNumber = importOrderNumber(importId, row.row);
        const inserted = await query(
          `INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, $2, $3, $4::date)
           ON CONFLICT (org_id, order_number) DO NOTHING RETURNING order_number`,
          [envelope.orgId, orderNumber, customerId, row.order_date],
        );
        if (inserted.length) {
          // The price is the catalog's, copied at the moment of import: the file cannot set it.
          await query(
            `INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price)
             SELECT $1, $2, p.sku, $4, p.catalog_price FROM products AS p WHERE p.org_id = $1 AND p.sku = $3`,
            [envelope.orgId, orderNumber, row.sku, row.quantity],
          );
        }
        await query(
          `INSERT INTO import_rows (org_id, import_id, row_number, status, order_number)
           VALUES ($1, $2, $3, 'done', $4) ON CONFLICT DO NOTHING`,
          [envelope.orgId, importId, row.row, orderNumber],
        );
      }
    }
    await updateProgress(query, envelope.orgId, importId);
    await consumerHooks.beforeCommit?.(msg);
    return "written";
  });
}

export const RETRIES_EXHAUSTED_REASON =
  "retries_exhausted: this row's batch failed several times in a row (for example the database was unreachable); import this row again";

/** Dead-letter queue: give every row of the message an outcome (failed) so the import can finish. */
export async function failDeadLetter(env: Env, msg: ImportMessage): Promise<void> {
  const { envelope, importId } = msg;
  const ctx = messageContext(envelope, await tierFor(env, envelope.orgId));
  // Only failure records are written here, never business data, so no authority check is needed.
  await runAsTenant(env, ctx, "write", async (query) => {
    const record = await lockImport(query, envelope.orgId, importId);
    if (!record || record.user_id !== envelope.userId) return;
    if (record.status !== "queued" && record.status !== "running") return;
    await query(
      `INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
       SELECT $1, $2, r, 'failed', $4 FROM unnest($3::int[]) AS r
       ON CONFLICT DO NOTHING`,
      [envelope.orgId, importId, msg.rows.map((r) => r.row), RETRIES_EXHAUSTED_REASON],
    );
    await updateProgress(query, envelope.orgId, importId);
  });
}

/** Wait a little longer after each failed attempt: 10 s, 20 s, 40 s, up to 2 minutes. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(120, 10 * 2 ** Math.max(0, attempts - 1));
}

/**
 * The Worker's queue() handler. Each message is acknowledged on its own, so
 * one failing batch never makes the others run again:
 *   * a malformed message is acknowledged and logged (retrying can't fix it);
 *   * a refused or written message is acknowledged;
 *   * a database or D1 error retries the message with a growing delay; after
 *     max_retries it goes to the dead-letter queue.
 */
export async function handleImportQueue(batch: MessageBatchLike, env: Env): Promise<void> {
  // Step 18: by role, so the staging queues (learn-mcp-step-20-staging-...) work too.
  const role = queueRole(batch.queue);
  const deadLetters = role === "order-imports-dlq";
  if (!deadLetters && role !== "order-imports") {
    console.error(`queue(): messages from unexpected queue ${batch.queue}; not processed`);
    for (const message of batch.messages) message.retry();
    return;
  }
  for (const message of batch.messages) {
    const parsed = importMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      console.error(`${batch.queue}: malformed message ${message.id} acknowledged without processing`);
      message.ack();
      continue;
    }
    try {
      if (deadLetters) await failDeadLetter(env, parsed.data);
      else await importMessage(env, parsed.data);
      message.ack();
    } catch (error) {
      const code = (error as { code?: string }).code;
      console.error(
        `${batch.queue}: message ${message.id} (import ${parsed.data.importId}) attempt ${message.attempts} failed${code ? ` (${code})` : ""}:`,
        safeError(error),
      );
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}
