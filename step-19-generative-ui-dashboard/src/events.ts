// Step 15: business events (the MCP Events extension, io.modelcontextprotocol/events).
//
//   order.created            an order was saved (create_order, submit_draft).
//   sales.threshold_reached  the company's sales this month reached its
//                            configured threshold (once per month).
//
// How an event travels (book lesson 20.1; NOTES.md, "Events"):
//
//   1. OUTBOX. The tool writes the event to event_outbox in the SAME
//      transaction as the order (recordOrderEvents). A rolled-back order
//      leaves no event; a committed one always has its event.
//   2. QUEUE. After the commit, the tool sends the event IDs, wrapped in the
//      tenant envelope, to the learn-mcp-step-19-events queue
//      (enqueueEvents). The tool never waits for any client, so a slow client
//      never blocks create_order. If the send fails, the event stays
//      unpublished and list_recent_events re-sends it later.
//   3. PUBLISH. The queue consumer (handleEventsQueue) re-checks the envelope,
//      then gives each event its place in the company's stream under a
//      per-company lock. Delivery is at least once: publishing an event that
//      is already published changes nothing.
//   4. READ. Clients read published events: events/poll for clients that
//      support the extension (poll delivery: the natural fit for a stateless
//      server, with the position in an opaque cursor the client keeps), and
//      the list_recent_events tool for every other client.
//
// Tenancy: an event belongs to the company of the verified token that caused
// it. Every read and write runs as that company under row-level security, so
// one company never sees another company's events, whatever the cursor says.
// Payloads stay small and never carry personal data (no customer email).
import { z } from "zod";
import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { asErrorResult, asTextResult, forTenant, runAsTenant, type Query, type ToolResult } from "./db.js";
import type { Env, TenantContext } from "./env.js";
import { getSettings, makeEnvelope, type TenantEnvelope } from "./tenant.js";
import type { MessageBatchLike } from "./imports.js";
import { safeError } from "./redact.js";
import { span } from "./observability.js";
import { queueRole } from "./queue-names.js";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
/** The queue names carry the step number: a queue has one consumer, so later steps must never share them. */
export const EVENTS_QUEUE = "learn-mcp-step-19-events";
export const EVENTS_DLQ = "learn-mcp-step-19-events-dlq";

/** How often a polling client should come back when nothing is waiting. */
export const NEXT_POLL_MS = 30_000;
/** An event still unpublished after this long is re-sent by list_recent_events. */
export const STALE_UNPUBLISHED_MS = 60_000;
const MAX_EVENTS_PER_READ = 50;
const MAX_IDS_PER_MESSAGE = 10;

// ---------------------------------------------------------------------------
// The two events: names, payloads and what the model can do with them
// ---------------------------------------------------------------------------

const money = z.number().describe("An amount in the company's currency, rounded to cents.");

/** order.created: enough to act on, nothing personal (the customer's name, never their email). */
export const orderCreatedData = z.object({
  orderNumber: z.string().describe("The new order's number, e.g. SO-20261212-4F9A2C."),
  orderDate: z.string().describe("The order date, YYYY-MM-DD."),
  customerName: z.string().describe("The customer's name (no email or other contact details)."),
  total: money,
  itemCount: z.number().int().describe("How many different products the order has."),
});

/** sales.threshold_reached: the month, its total so far and the threshold it reached. */
export const thresholdReachedData = z.object({
  month: z.string().describe("The month, YYYY-MM."),
  total: money,
  threshold: money,
});

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

const EVENT_DEFS: Record<EventName, { description: string; data: z.ZodType; suggestedAction: string }> = {
  "order.created": {
    description: "An order was saved for your company (by create_order or by submitting a draft). Carries the order number, date, customer name and total.",
    data: orderCreatedData,
    suggestedAction: "Call list_orders to show the orders table with this order in context.",
  },
  "sales.threshold_reached": {
    description:
      "Your company's sales this month reached its sales threshold (set with update_company_settings). Sent at most once per month. Carries the month, its total and the threshold.",
    data: thresholdReachedData,
    suggestedAction: "Offer to start a sales report for this year with generate_sales_report (a background task), or show the month with get_sales_summary.",
  },
};

/** The events/list descriptors: poll delivery only (no push stream or webhooks on this stateless server). */
export function eventDescriptors() {
  return EVENT_NAMES.map((name) => ({
    name,
    description: EVENT_DEFS[name].description,
    delivery: ["poll"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: z.toJSONSchema(EVENT_DEFS[name].data),
  }));
}

// ---------------------------------------------------------------------------
// 1. Outbox: written in the order's own transaction
// ---------------------------------------------------------------------------

export function newEventId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `evt-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export type OrderForEvents = { orderNumber: string; orderDate: string; customer: string; total: number; lines: unknown[] };

/**
 * Record order.created, and sales.threshold_reached when this month's sales
 * have reached the company's threshold (0 means off). Runs inside the
 * caller's write transaction, as the caller's company. Returns the IDs of the
 * events it recorded, for enqueueEvents once the transaction has committed.
 */
export async function recordOrderEvents(query: Query, envelope: TenantEnvelope, order: OrderForEvents, threshold: number): Promise<string[]> {
  const ids: string[] = [];
  const created = orderCreatedData.parse({
    orderNumber: order.orderNumber,
    orderDate: order.orderDate,
    customerName: order.customer,
    total: order.total,
    itemCount: order.lines.length,
  });
  ids.push(await insertEvent(query, envelope, "order.created", created, null));

  if (threshold > 0) {
    const month = order.orderDate.slice(0, 7);
    const [row] = await query<{ total: string | number }>(
      `SELECT coalesce(sum(oi.quantity * oi.unit_price), 0) AS total
       FROM orders AS o
       JOIN order_items AS oi ON oi.org_id = o.org_id AND oi.order_number = o.order_number
       WHERE o.org_id = $1 AND o.order_date >= ($2 || '-01')::date AND o.order_date < (($2 || '-01')::date + interval '1 month')`,
      [envelope.orgId, month],
    );
    const total = Math.round(Number(row?.total ?? 0) * 100) / 100;
    if (total >= threshold) {
      const data = thresholdReachedData.parse({ month, total, threshold });
      // ON CONFLICT on the month's dedupe key: at most once per company per month.
      const id = await insertEvent(query, envelope, "sales.threshold_reached", data, `sales.threshold_reached:${month}`);
      if (id) ids.push(id);
    }
  }
  return ids.filter(Boolean);
}

async function insertEvent(query: Query, envelope: TenantEnvelope, name: EventName, data: unknown, dedupeKey: string | null): Promise<string> {
  const rows = await query<{ event_id: string }>(
    `INSERT INTO event_outbox (org_id, event_id, name, data, dedupe_key, user_id, request_id)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
     ON CONFLICT (org_id, dedupe_key) DO NOTHING
     RETURNING event_id`,
    [envelope.orgId, newEventId(), name, JSON.stringify(data), dedupeKey, envelope.userId, envelope.requestId],
  );
  return rows[0]?.event_id ?? "";
}

/** The company's sales threshold, or 0 (off) if the settings can't be read: a settings outage never blocks an order. */
export async function salesThresholdFor(env: Env, auth: TenantContext): Promise<number> {
  try {
    return (await getSettings(env, auth)).salesThreshold;
  } catch (error) {
    console.error("events: could not read the sales threshold:", safeError(error));
    return 0;
  }
}

/** A fresh envelope for one request that may cause events. */
export function eventEnvelope(auth: TenantContext): TenantEnvelope {
  return makeEnvelope(auth, crypto.randomUUID());
}

// ---------------------------------------------------------------------------
// 2. Queue: sent after the commit, never awaited by a client
// ---------------------------------------------------------------------------

export const eventsMessageSchema = z.object({
  v: z.literal(1),
  kind: z.literal("events-publish"),
  envelope: z.object({
    orgId: z.string().min(1).max(200),
    userId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(100),
  }),
  eventIds: z.array(z.string().regex(/^evt-[0-9a-f]{24}$/)).min(1).max(MAX_IDS_PER_MESSAGE),
});
export type EventsMessage = z.infer<typeof eventsMessageSchema>;

/**
 * Send committed events to the queue. Never throws: the order is already
 * saved, and an unsent event is still in the outbox, where
 * list_recent_events finds it and sends it again.
 */
export async function enqueueEvents(env: Env, envelope: TenantEnvelope, eventIds: string[]): Promise<boolean> {
  if (eventIds.length === 0) return true;
  if (!env.EVENTS) {
    console.error(`events: no EVENTS queue binding; ${eventIds.length} event(s) stay in the outbox (request ${envelope.requestId})`);
    return false;
  }
  const messages: { body: EventsMessage; contentType: "json" }[] = [];
  for (let i = 0; i < eventIds.length; i += MAX_IDS_PER_MESSAGE) {
    messages.push({ body: { v: 1, kind: "events-publish", envelope, eventIds: eventIds.slice(i, i + MAX_IDS_PER_MESSAGE) }, contentType: "json" });
  }
  try {
    const queue = env.EVENTS;
    await span("queue.send", { queue: "events", messages: messages.length, orgId: envelope.orgId }, () => queue.sendBatch(messages));
    return true;
  } catch (error) {
    console.error(`events: queue send failed (request ${envelope.requestId}); events stay in the outbox:`, safeError(error));
    return false;
  }
}

// ---------------------------------------------------------------------------
// 3. Publish: the queue consumer
// ---------------------------------------------------------------------------

/**
 * Publish one message's events. Re-checks the envelope first: the company
 * must still exist. Events are facts that already happened, so the user who
 * caused them need not still be a member; their company is what matters.
 * Returns how many events this call published (0 on a repeat delivery).
 */
export async function publishEvents(env: Env, msg: EventsMessage): Promise<number> {
  const { envelope } = msg;
  const org = await env.DB.prepare("SELECT id FROM organization WHERE id = ? LIMIT 1").bind(envelope.orgId).first<{ id: string }>();
  if (!org) {
    console.warn(`events: company in envelope no longer exists (request ${envelope.requestId}); message dropped`);
    return 0;
  }
  const tierRow = await env.DB.prepare("SELECT tier FROM tenant_registry WHERE org_id = ? LIMIT 1").bind(envelope.orgId).first<{ tier?: string }>();
  const ctx: TenantContext = { orgId: envelope.orgId, userId: envelope.userId, role: "member", tier: tierRow?.tier === "enterprise" ? "enterprise" : "shared" };

  return runAsTenant(env, ctx, "write", async (query) => {
    // One publisher per company at a time, until this transaction ends, so
    // published_seq is handed out in commit order and a poller's cursor never
    // jumps over an event that commits later.
    await query("SELECT pg_advisory_xact_lock(hashtext('event_outbox:' || $1))", [envelope.orgId]);
    const pending = await query<{ event_id: string }>(
      "SELECT event_id FROM event_outbox WHERE org_id = $1 AND event_id = ANY($2::text[]) AND published_seq IS NULL ORDER BY seq",
      [envelope.orgId, msg.eventIds],
    );
    for (const { event_id } of pending) {
      await query(
        `UPDATE event_outbox
         SET published_seq = (SELECT coalesce(max(published_seq), 0) + 1 FROM event_outbox WHERE org_id = $1),
             published_at = now()
         WHERE org_id = $1 AND event_id = $2 AND published_seq IS NULL`,
        [envelope.orgId, event_id],
      );
    }
    return pending.length;
  });
}

/** The Worker's queue() handler for the events queue and its dead-letter queue. Each message is acknowledged on its own. */
export async function handleEventsQueue(batch: MessageBatchLike, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const parsed = eventsMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      console.error(`${batch.queue}: malformed message ${message.id} acknowledged without processing`);
      message.ack();
      continue;
    }
    if (queueRole(batch.queue) === "events-dlq") {
      // Ran out of retries. The events are still in the outbox, unpublished;
      // list_recent_events sends them again once the database is back.
      console.error(`${EVENTS_DLQ}: ${parsed.data.eventIds.length} event(s) left unpublished (request ${parsed.data.envelope.requestId})`);
      message.ack();
      continue;
    }
    try {
      await publishEvents(env, parsed.data);
      message.ack();
    } catch (error) {
      console.error(`${batch.queue}: message ${message.id} attempt ${message.attempts} failed:`, safeError(error));
      message.retry({ delaySeconds: Math.min(120, 10 * 2 ** Math.max(0, message.attempts - 1)) });
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Read: events/poll and list_recent_events
// ---------------------------------------------------------------------------

/** The cursor is opaque to clients: the last published position they have seen. */
export function encodeCursor(position: number): string {
  return Buffer.from(JSON.stringify({ p: position })).toString("base64url");
}

export function decodeCursor(raw: string): number | null {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { p?: unknown };
    if (typeof c.p === "number" && Number.isSafeInteger(c.p) && c.p >= 0) return c.p;
  } catch {
    /* fall through */
  }
  return null;
}

type EventRow = { event_id: string; name: EventName; data: unknown; occurred_at: unknown; published_seq: string | number };

export function occurrence(row: EventRow) {
  return {
    eventId: row.event_id,
    name: row.name,
    timestamp: new Date(row.occurred_at as string).toISOString(),
    data: typeof row.data === "string" ? JSON.parse(row.data) : row.data,
  };
}

async function latestPosition(query: Query, orgId: string): Promise<number> {
  const [row] = await query<{ p: string | number | null }>("SELECT max(published_seq) AS p FROM event_outbox WHERE org_id = $1", [orgId]);
  return Number(row?.p ?? 0);
}

/** Published events after `after`, oldest first, one more than asked so the caller knows if there are more. */
async function eventsAfter(query: Query, orgId: string, after: number, names: readonly EventName[], limit: number, maxAgeMs?: number) {
  return query<EventRow>(
    `SELECT event_id, name, data, occurred_at, published_seq
     FROM event_outbox
     WHERE org_id = $1 AND published_seq > $2 AND name = ANY($3::text[])
       AND ($4::bigint IS NULL OR published_at >= now() - ($4::bigint * interval '1 millisecond'))
     ORDER BY published_seq
     LIMIT $5`,
    [orgId, after, names, maxAgeMs ?? null, limit + 1],
  );
}

const pollParams = z
  .object({
    name: z.string().min(1).max(100),
    arguments: z.record(z.string(), z.unknown()).optional(),
    cursor: z.string().max(200).nullable().optional(),
    maxAgeMs: z.number().int().min(0).optional(),
    maxEvents: z.number().int().min(1).max(MAX_EVENTS_PER_READ).optional(),
  })
  .loose();

/** -32023: the Events extension's NotFound code. */
const EVENTS_NOT_FOUND = -32023;

function isEventName(name: string): name is EventName {
  return (EVENT_NAMES as readonly string[]).includes(name);
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    console.error("events: request failed:", safeError(error));
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The events service hit a temporary error. Please try again in a moment.");
  }
}

/** The extension's handlers and the list_recent_events fallback tool. Built per request from the verified tenant context. */
export function registerEvents(server: McpServer, env: Env, auth: TenantContext): void {
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  server.server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).loose() }, async () => ({
    resultType: "complete",
    events: eventDescriptors(),
  }));

  server.server.setRequestHandler("events/poll", { params: pollParams }, (params) =>
    guarded(async () => {
      if (!isEventName(params.name)) {
        throw new ProtocolError(EVENTS_NOT_FOUND as never, `This server has no event called ${params.name.slice(0, 60)}. Call events/list to see its events.`);
      }
      if (params.arguments && Object.keys(params.arguments).length > 0) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${params.name} takes no arguments.`);
      }
      const limit = params.maxEvents ?? MAX_EVENTS_PER_READ;
      return runAsTenant(env, auth, "read", async (query) => {
        // A null (or absent) cursor means "from now": nothing old is replayed.
        if (params.cursor == null) {
          const now = await latestPosition(query, auth.orgId);
          return { resultType: "complete", events: [], cursor: encodeCursor(now), truncated: false, hasMore: false, nextPollMs: NEXT_POLL_MS };
        }
        const after = decodeCursor(params.cursor);
        if (after === null) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "That cursor is not valid. Poll with cursor null to start from now.");
        const rows = await eventsAfter(query, auth.orgId, after, [params.name as EventName], limit, params.maxAgeMs);
        const page = rows.slice(0, limit);
        // The cursor moves only as far as the last event returned. Reading a
        // separate "latest" position could jump over an event published in
        // between (each statement sees the newest commits).
        const last = page.at(-1);
        const position = last ? Number(last.published_seq) : after;
        return {
          resultType: "complete",
          events: page.map(occurrence),
          cursor: encodeCursor(position),
          truncated: false,
          hasMore: rows.length > limit,
          nextPollMs: NEXT_POLL_MS,
        };
      });
    }),
  );

  server.registerTool(
    "list_recent_events",
    {
      description:
        "Use this to check what has happened in the user's company: new orders (order.created) and this month's sales reaching the threshold (sales.threshold_reached). " +
        "It is the fallback for clients without MCP Events support. Without `after` it returns the latest events; pass the returned `cursor` as `after` next time to get only newer ones. " +
        "Each event has an eventId: an event you have already seen may appear again, so ignore an eventId you already handled. Each event also suggests a next step. Read-only.",
      inputSchema: listRecentEventsInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input) => {
      let stale: { event_id: string; user_id: string; request_id: string }[] = [];
      const result = await forTenant(env, auth, "list_recent_events", "read", async (query) => {
        const out = await listRecentEvents(query, auth.orgId, input);
        stale = await query(
          `SELECT event_id, user_id, request_id FROM event_outbox
           WHERE org_id = $1 AND published_seq IS NULL AND occurred_at < now() - ($2::bigint * interval '1 millisecond')
           ORDER BY seq LIMIT 50`,
          [auth.orgId, STALE_UNPUBLISHED_MS],
        );
        return out;
      });
      // Self-healing outbox: re-send events whose first send was lost. Publishing is idempotent.
      if (!result.isError && stale.length > 0) {
        await enqueueEvents(env, { orgId: auth.orgId, userId: auth.userId, requestId: `resend-${crypto.randomUUID()}` }, stale.map((s) => s.event_id));
      }
      return result;
    },
  );
}

export const listRecentEventsInput = z.object({
  name: z.enum(EVENT_NAMES).optional().describe("Only this event. Leave out for both."),
  after: z.string().max(200).optional().describe("The cursor from the previous call, to get only events published since. Leave out for the latest events."),
  limit: z.number().int().min(1).max(MAX_EVENTS_PER_READ).optional().describe("How many events, 1 to 50. Defaults to 10."),
});

export async function listRecentEvents(query: Query, orgId: string, input: z.infer<typeof listRecentEventsInput>): Promise<ToolResult> {
  const names = input.name ? [input.name] : EVENT_NAMES;
  const limit = input.limit ?? 10;
  let rows: EventRow[];
  let hasMore: boolean;
  if (input.after !== undefined) {
    const after = decodeCursor(input.after);
    if (after === null) {
      return asErrorResult("That cursor is not valid. Leave `after` out to get the latest events.", { error: "invalid_cursor" });
    }
    const found = await eventsAfter(query, orgId, after, names, limit);
    hasMore = found.length > limit;
    rows = found.slice(0, limit);
  } else {
    // The latest events, newest last.
    const latest = await query<EventRow>(
      `SELECT event_id, name, data, occurred_at, published_seq FROM event_outbox
       WHERE org_id = $1 AND published_seq IS NOT NULL AND name = ANY($2::text[])
       ORDER BY published_seq DESC LIMIT $3`,
      [orgId, names, limit],
    );
    rows = latest.reverse();
    hasMore = false;
  }
  // As far as the last event returned. With no events and no `after`, none of
  // these events exists yet, so 0 (the start) misses nothing.
  const position = rows.length > 0 ? Number(rows.at(-1)!.published_seq) : input.after !== undefined ? (decodeCursor(input.after) ?? 0) : 0;
  const [pending] = await query<{ n: string | number }>("SELECT count(*) AS n FROM event_outbox WHERE org_id = $1 AND published_seq IS NULL", [orgId]);
  const events = rows.map((r) => ({ ...occurrence(r), suggestedAction: EVENT_DEFS[r.name].suggestedAction }));
  const lines = events.map((e) => `- ${e.timestamp} ${e.name}: ${describeEvent(e.name, e.data)} (${e.eventId})`);
  const text =
    events.length === 0
      ? "No new events for your company."
      : `${events.length} event(s) for your company:\n${lines.join("\n")}${hasMore ? "\nMore events are waiting: call again with `after` set to the cursor." : ""}`;
  return asTextResult(text, { events, cursor: encodeCursor(position), hasMore, pendingPublish: Number(pending?.n ?? 0) });
}

function describeEvent(name: EventName, data: Record<string, unknown>): string {
  if (name === "order.created") return `order ${data.orderNumber} for ${data.customerName}, total ${data.total}`;
  return `sales for ${data.month} reached ${data.total} (threshold ${data.threshold})`;
}

