// Step 17: observability. One request ID per /mcp request, carried through
// every await by AsyncLocalStorage, so each structured log line (the audit
// line of a tool call, and the span lines below) can be joined to the others
// from the same request in Workers Logs.
//
// Cloudflare's automatic tracing (observability.traces in wrangler.jsonc)
// already records the request and every binding call (Hyperdrive, D1, KV,
// Queues, Workflows, Durable Objects) as spans. span() adds our own named
// spans around the three hand-offs that matter most when something breaks:
// the Neon transaction, a queue send and a Workflow start. Each span logs one
// JSON line: name, requestId, duration, ok, and a few safe attributes. Never
// arguments, rows, tokens or personal data.
import { AsyncLocalStorage } from "node:async_hooks";
import { safeError } from "./redact.js";

type RequestContext = { requestId: string };
const store = new AsyncLocalStorage<RequestContext>();

/** Run `fn` with this request's ID available to every log line it writes. */
export function withRequest<T>(requestId: string, fn: () => T): T {
  return store.run({ requestId }, fn);
}

/** The current request's ID, or null outside a request (queue and Workflow runs use their own). */
export function currentRequestId(): string | null {
  return store.getStore()?.requestId ?? null;
}

/** Cloudflare's ray ID when there is one (it links to the dashboard), else a random ID. */
export function requestIdFor(request: Request): string {
  return request.headers.get("cf-ray") ?? crypto.randomUUID();
}

export type SpanAttributes = Record<string, string | number | boolean | null | undefined>;

export type SpanLine = {
  span: string;
  requestId: string | null;
  at: string;
  ms: number;
  ok: boolean;
  error?: string;
} & SpanAttributes;

/** Where span lines go. Workers Logs keeps console output; tests replace this. */
export const spanSink = { write: (line: SpanLine) => console.log(JSON.stringify(line)) };

/** Time `fn` as a named span and log one line whether it succeeds or throws. */
export async function span<T>(name: string, attributes: SpanAttributes, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const base = { span: name, requestId: currentRequestId(), at: new Date(started).toISOString(), ...attributes };
  try {
    const result = await fn();
    spanSink.write({ ...base, ms: Date.now() - started, ok: true });
    return result;
  } catch (error) {
    // safeError strips connection strings and passwords; cap the length too.
    spanSink.write({ ...base, ms: Date.now() - started, ok: false, error: safeError(error).slice(0, 120) });
    throw error;
  }
}
