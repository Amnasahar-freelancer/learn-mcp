// The one place the Worker talks to Neon (book lesson 19.9).
//
// forTenant opens a connection through Hyperdrive, starts a transaction, sets
// the company for THAT transaction only, runs the tool's queries and commits.
// Tools never open a connection or set the company themselves.
//
//   * The company comes from the verified sign-in (AuthContext), never from
//     tool input, and is passed to set_config as a parameter, never pasted
//     into SQL text.
//   * set_config(..., true) is LOCAL to the transaction: when it commits or
//     rolls back the setting is gone, so a pooled connection that Hyperdrive
//     hands to the next request never carries this company along.
//   * Row-level security on every business table then filters every query to
//     that company, even one whose WHERE clause forgets org_id.
import { Client } from "pg";
import type { AuthContext, Env } from "./env.js";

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

/** Thrown by a tool to stop, roll back and return a clear error to the model. */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly details: Record<string, unknown>,
  ) {
    super(message);
  }
}

// Limits so one slow query cannot hang a tool call.
const CONNECT_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 10_000;

export type Access = "read" | "write";

/**
 * Run `work` as the signed-in user's company, in one transaction.
 * "read" opens a READ ONLY transaction, so even a write that slipped into a
 * read tool is refused by Postgres. "write" is for create_order only.
 *
 * Errors: a ToolError becomes that error result; any other failure is logged
 * (message only, never rows or parameters) and becomes a generic, recoverable
 * error that names no host, table or company.
 */
export async function forTenant(
  env: Env,
  auth: AuthContext,
  tool: string,
  access: Access,
  work: (query: Query) => Promise<ToolResult>,
): Promise<ToolResult> {
  if (!env.HYPERDRIVE?.connectionString) {
    return asErrorResult("The sales database is not configured on this server (no Hyperdrive binding).", {
      error: "database_not_configured",
      tool,
      nextAction: "Ask the server owner to bind Hyperdrive in wrangler.jsonc.",
    });
  }

  const client = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
    application_name: "learn-mcp-step-06",
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  });
  // A dropped connection emits "error"; without a listener it would crash the
  // request as an unhandled error instead of being logged.
  client.on("error", (err: Error) => console.error("pg client error:", err.message));

  const query: Query = async <T>(sql: string, params: unknown[] = []) => (await client.query(sql, params)).rows as T[];

  let inTransaction = false;
  try {
    await client.connect();
    await client.query(access === "read" ? "BEGIN READ ONLY" : "BEGIN");
    inTransaction = true;
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [auth.orgId]);
    const result = await work(query);
    await client.query("COMMIT");
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) await client.query("ROLLBACK").catch(() => {});
    if (error instanceof ToolError) return asErrorResult(error.message, { tool, ...error.details });
    // Log only the message and Postgres error code: no rows, no parameters.
    const code = (error as { code?: string }).code;
    console.error(`${tool} failed${code ? ` (${code})` : ""}:`, error instanceof Error ? error.message : String(error));
    return asErrorResult(`Could not reach the sales database for ${tool}. Please try again in a moment.`, {
      error: "database_error",
      tool,
      nextAction: "Retry; if it keeps failing, the server owner should check Neon and the Hyperdrive config.",
    });
  } finally {
    await client.end().catch(() => {
      /* best effort */
    });
  }
}
