// The one place the Worker talks to Neon. Tools call withReadOnlyPg and get a
// query function; they never build a connection themselves.
import { Client } from "pg";
import type { Env } from "./env.js";

/** Run one parameterized statement. SQL is always a fixed string in our code. */
export type Query = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
};

export function asTextResult(text: string, structuredContent: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

export function asErrorResult(text: string, structuredContent: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent, isError: true };
}

// Limits so one slow query cannot hang a tool call.
const CONNECT_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 10_000;

/**
 * Open one Postgres connection for a single tool call (a Worker must not keep
 * connections between requests), run `work` inside a READ ONLY transaction,
 * and always close the connection.
 *
 * READ ONLY is a second guard behind the fixed SQL: even if a write slipped
 * into a query, Postgres would refuse it. Any failure becomes a clear,
 * recoverable tool error; the real message (which can name the database host)
 * is logged for the owner and never sent to the model.
 */
export async function withReadOnlyPg(
  env: Env,
  tool: string,
  work: (query: Query) => Promise<ToolResult>,
): Promise<ToolResult> {
  if (!env.DATABASE_URL) {
    return asErrorResult("The sales database is not configured on this server (the DATABASE_URL secret is missing).", {
      error: "database_not_configured",
      tool,
      nextAction: "Ask the server owner to set the DATABASE_URL secret.",
    });
  }

  const client = new Client({
    connectionString: env.DATABASE_URL,
    application_name: "learn-mcp-step-05",
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  });
  // A dropped connection emits "error"; without a listener it would crash the
  // request as an unhandled error instead of being logged.
  client.on("error", (err: Error) => console.error("pg client error:", err.message));

  const query: Query = async <T>(sql: string, params: unknown[] = []) => {
    const result = await client.query(sql, params);
    return result.rows as T[];
  };

  let inTransaction = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    inTransaction = true;
    const result = await work(query);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    console.error(`${tool} failed:`, error instanceof Error ? error.message : String(error));
    if (inTransaction) await client.query("ROLLBACK").catch(() => {});
    return asErrorResult(`Could not read the sales database for ${tool}. Please try again in a moment.`, {
      error: "database_error",
      tool,
      nextAction: "Retry; if it keeps failing, the server owner should check the Neon database and the DATABASE_URL secret.",
    });
  } finally {
    await client.end().catch(() => {
      /* best effort */
    });
  }
}
