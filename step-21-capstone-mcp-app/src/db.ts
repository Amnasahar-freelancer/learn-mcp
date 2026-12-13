// The one place the Worker talks to Neon (book lessons 19.9 and 20.x).
//
// The tenant router lives here too: a shared-tier company is served from the
// shared database, an enterprise company from its own dedicated database,
// each behind its own Hyperdrive config. The tool code above never sees which.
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
import type { Env, HyperdriveLike, TenantContext } from "./env.js";
import { safeError } from "./redact.js";
import { span } from "./observability.js";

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
/**
 * Pick the Hyperdrive binding for the company's tier. There is NO fallback: an
 * enterprise company whose dedicated binding is missing gets an error, never
 * the shared database, so its requests can never land in (or be mixed with)
 * the shared tables.
 */
export function bindingForTier(env: Env, tier: TenantContext["tier"]): HyperdriveLike | undefined {
  return tier === "enterprise" ? env.HYPERDRIVE_ENTERPRISE : env.HYPERDRIVE;
}

/** Thrown by runAsTenant when the company's tier has no Hyperdrive binding. */
export class DatabaseNotConfigured extends Error {
  constructor() {
    super("database_not_configured");
  }
}

/**
 * The one place a query runs as a company: one transaction, READ ONLY for
 * "read", with app.tenant_id set for that transaction only. Throws on any
 * failure (DatabaseNotConfigured when the tier has no binding); forTenant
 * turns that into a tool result, and the skills source (step 10) uses it to
 * read the company's playbook.
 */
export async function runAsTenant<T>(env: Env, auth: TenantContext, access: Access, work: (query: Query) => Promise<T>): Promise<T> {
  // Step 17: one span per Neon transaction (tier and access only: no SQL, no rows).
  return span("db.transaction", { tier: auth.tier, access, orgId: auth.orgId }, () => runTransaction(env, auth, access, work));
}

async function runTransaction<T>(env: Env, auth: TenantContext, access: Access, work: (query: Query) => Promise<T>): Promise<T> {
  const binding = bindingForTier(env, auth.tier);
  if (!binding?.connectionString) throw new DatabaseNotConfigured();

  const client = new Client({
    connectionString: binding.connectionString,
    application_name: "learn-mcp-step-21",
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
    throw error;
  } finally {
    await client.end().catch(() => {
      /* best effort */
    });
  }
}

export async function forTenant(
  env: Env,
  auth: TenantContext,
  tool: string,
  access: Access,
  work: (query: Query) => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await runAsTenant(env, auth, access, work);
  } catch (error) {
    if (error instanceof DatabaseNotConfigured) {
      return asErrorResult("The sales database for this company is not configured on this server (no Hyperdrive binding).", {
        error: "database_not_configured",
        tool,
        nextAction: "Ask the server owner to bind Hyperdrive in wrangler.jsonc.",
      });
    }
    if (error instanceof ToolError) return asErrorResult(error.message, { tool, ...error.details });
    // Log only the message and Postgres error code: no rows, no parameters.
    const code = (error as { code?: string }).code;
    console.error(`${tool} failed${code ? ` (${code})` : ""}:`, safeError(error));
    return asErrorResult(`Could not reach the sales database for ${tool}. Please try again in a moment.`, {
      error: "database_error",
      tool,
      nextAction: "Retry; if it keeps failing, the server owner should check Neon and the Hyperdrive config.",
    });
  }
}
