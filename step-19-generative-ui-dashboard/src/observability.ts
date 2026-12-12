import { redact } from "./security.js";

export type ToolLogInput = {
  tool: string;
  orgId?: string;
  userId?: string;
  ok: boolean;
  durationMs: number;
  error?: string;
};

/**
 * Build one structured, redacted log record for a tool call. Structured logs are
 * one JSON object per line, which the Cloudflare dashboard, Logpush and
 * OpenTelemetry can all read.
 */
export function buildToolLog(input: ToolLogInput): Record<string, unknown> {
  return redact({
    event: "tool_call",
    at: new Date().toISOString(),
    tool: input.tool,
    orgId: input.orgId ?? null,
    userId: input.userId ?? null,
    ok: input.ok,
    durationMs: input.durationMs,
    error: input.error ?? null,
  }) as Record<string, unknown>;
}

export function logToolCall(input: ToolLogInput): void {
  console.log(JSON.stringify(buildToolLog(input)));
}

/**
 * Wrap a tool handler so every call is timed and logged. Secrets are redacted by
 * buildToolLog, so a connection string or token in an error never reaches logs.
 */
export async function traceTool<T>(
  tool: string,
  meta: { orgId?: string; userId?: string },
  fn: () => Promise<T>,
): Promise<T> {
  const start = Date.now();
  try {
    const result = await fn();
    logToolCall({ tool, ...meta, ok: true, durationMs: Date.now() - start });
    return result;
  } catch (err) {
    logToolCall({ tool, ...meta, ok: false, durationMs: Date.now() - start, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}
