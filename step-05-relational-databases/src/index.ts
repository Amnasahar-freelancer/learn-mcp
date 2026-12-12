// Keep this import FIRST: it loads Better Auth and Drizzle, which must
// initialise Zod before the MCP SDK loads (see the note in auth.ts).
import {
  CONSENT_HTML,
  CONSENT_PATH,
  PAGE_HEADERS,
  PAGES_SCRIPT,
  PAGES_SCRIPT_PATH,
  PROTECTED_RESOURCE_METADATA_PATH,
  SERVER_NAME,
  SIGN_IN_HTML,
  SIGN_IN_PATH,
  createAuth,
  listCompanyMembers,
  mcpResource,
  resolveTenant,
  unauthorizedResponse,
} from "./auth.js";
import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { asErrorResult, asTextResult, withReadOnlyPg, type Query, type ToolResult } from "./db.js";
import type { AuthContext, Env } from "./env.js";
import {
  BUSINESS_QUESTIONS,
  COMPARE_DEFS,
  COMPARE_QUESTIONS,
  companyHasSalesData,
  describeSchema,
  findFlatAnomalies,
  flatRowCount,
  formatCell,
  formatRows,
  runBusinessQuestion,
  shapeRow,
} from "./sales.js";

export type { AuthContext, Env } from "./env.js";
export {
  createAuth,
  ensurePersonalOrganization,
  fetchClientMetadata,
  findPrimaryOrganization,
  hashPassword,
  personalOrgId,
  resolveTenant,
  verifyPassword,
} from "./auth.js";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DEFAULT_LIMIT = 5;

/** What a tool says when the caller's company has no sales rows yet. */
function noDataResult(tool: string, orgId: string): ToolResult {
  return asTextResult(
    `Your company (${orgId}) has no sales data yet, so there is nothing to answer from. ` +
      `The server owner can load the sample data into your company with: npm run db:seed -- ${orgId}`,
    { tool, yourCompanyId: orgId, hasData: false, nextAction: `Run "npm run db:seed -- ${orgId}" in the step folder, then ask again.` },
  );
}

function forbidden(message: string): ToolResult {
  return asErrorResult(message, { error: "forbidden", status: 403 });
}

export function createServer(env: Env, auth: AuthContext) {
  const server = new McpServer({ name: SERVER_NAME, version: "1.0.0" });

  server.registerTool(
    "describe_schema",
    {
      description:
        "Use this when the user asks how the sales database is designed: its tables, columns, primary keys, foreign keys and constraints, or why it is normalized. " +
        "Returns each table's purpose, columns, keys and links, plus how many rows your company has in it. Read-only; no sample rows.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      withReadOnlyPg(env, "describe_schema", async (query) => {
        const { missing, tables } = await describeSchema(query, auth.orgId);
        if (missing.length > 0) {
          return asErrorResult(`The sales tables are not set up in this database yet (missing: ${missing.join(", ")}).`, {
            error: "schema_not_migrated",
            missing,
            nextAction: "The server owner should run: npm run db:migrate",
          });
        }
        const lines = tables.map(
          (t) =>
            `- ${t.name} (${t.rowsInYourCompany} rows for your company): ${t.purpose}\n` +
            `  key: ${t.primaryKey ?? "none"}` +
            (t.columns.length
              ? `\n  columns: ${t.columns.map((c) => `${c.name}: ${c.type}${c.nullable ? " (nullable)" : ""}`).join(", ")}`
              : "") +
            (t.foreignKeys.length ? `\n  links: ${t.foreignKeys.join("; ")}` : ""),
        );
        return asTextResult(
          `Sales database design (the same tables for every company; rows are filtered to your company):\n${lines.join("\n")}`,
          { yourCompanyId: auth.orgId, tables },
        );
      }),
  );

  server.registerTool(
    "answer_business_question",
    {
      description:
        "Use this to answer a question about the signed-in company's sales: revenue over time, best products or customers, categories, cities, order size, repeat buyers, price changes or unsold products. " +
        "Pick the closest named question; each runs a fixed, reviewed query over the normalized tables for your company only. It never accepts SQL. Read-only.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "monthly_revenue: revenue and order count per month. top_products: products by revenue and units. top_customers: customers by total spend. " +
              "revenue_by_category: revenue per product category. revenue_by_city: revenue per customer city. average_order_value: average, smallest and largest order. " +
              "repeat_customers: customers with more than one order. sales_summary: totals for orders, customers, units, revenue and date range. " +
              "price_changes: products sold at a price other than today's catalog price. unsold_products: catalog products with no sales.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe(`How many rows to return for top_products, top_customers and repeat_customers. Defaults to ${DEFAULT_LIMIT}.`),
      }),
      annotations: READ_ONLY,
    },
    async ({ question, limit }) =>
      withReadOnlyPg(env, "answer_business_question", async (query) => {
        if (!(await companyHasSalesData(query, auth.orgId))) return noDataResult("answer_business_question", auth.orgId);
        const answer = await runBusinessQuestion(query, auth.orgId, question, limit ?? DEFAULT_LIMIT);
        const body = answer.rows.length ? formatRows(answer.rows) : "- None found.";
        return asTextResult(`${answer.label} for your company:\n${body}`, {
          question,
          label: answer.label,
          rows: answer.rows,
          count: answer.rows.length,
          limit: answer.limitApplied,
        });
      }),
  );

  server.registerTool(
    "compare_designs",
    {
      description:
        "Use this when the user asks why the database is normalized, why the old spreadsheet gave wrong or inconsistent answers (for example a customer with two cities or two names), or what 1NF, 2NF or 3NF fix. " +
        "Runs one question against the original flat spreadsheet and the normalized tables for your company, shows both answers, and lists the anomalies found in the spreadsheet. Read-only.",
      inputSchema: z.object({
        question: z
          .enum(COMPARE_QUESTIONS)
          .describe(
            "monthly_revenue: both designs add up revenue. top_customers: customers by spend (shows name typos splitting a customer). " +
              "customer_count: how many customers each design thinks there are. units_by_product: units sold per product (shows packed multi-product cells).",
          ),
      }),
      annotations: READ_ONLY,
    },
    async ({ question }) =>
      withReadOnlyPg(env, "compare_designs", async (query) => {
        if ((await flatRowCount(query, auth.orgId)) === 0) return noDataResult("compare_designs", auth.orgId);
        return compareDesigns(query, auth.orgId, question);
      }),
  );

  server.registerTool(
    "list_company_members",
    {
      description:
        "Admin-only. Use this when an admin asks who belongs to their company. Lists the members and roles of the signed-in company. Members receive a 403-style forbidden error.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      if (auth.role !== "admin") {
        return forbidden("Forbidden (403): only admins can list company members. Ask an admin to perform this action.");
      }
      try {
        const members = await listCompanyMembers(env, auth);
        const memberLines = members
          .map((m) => `  - ${m.name ?? m.userId} (${m.role})${m.email ? ` <${m.email}>` : ""}`)
          .join("\n");
        return asTextResult(
          `Found ${members.length} company member${members.length === 1 ? "" : "s"}:\n${memberLines}`,
          {
            members,
            count: members.length,
          },
        );
      } catch (error) {
        console.error("list_company_members failed:", error instanceof Error ? error.message : String(error));
        return asErrorResult("Could not list company members. Please try again in a moment.", {
          error: "member_lookup_failed",
          nextAction: "Retry; if it keeps failing, the server owner should check the D1 binding and migrations.",
        });
      }
    },
  );

  return server;
}

async function compareDesigns(query: Query, orgId: string, question: (typeof COMPARE_QUESTIONS)[number]): Promise<ToolResult> {
  const def = COMPARE_DEFS[question];
  const flatRows = (await query(def.flatSql, [orgId])).map(shapeRow);
  const normalizedRows = (await query(def.normalizedSql, [orgId])).map(shapeRow);
  const anomalies = await findFlatAnomalies(query, orgId);
  const sameAnswer = JSON.stringify(flatRows) === JSON.stringify(normalizedRows);

  const anomalyLines: string[] = [];
  for (const a of anomalies.customersInSeveralCities) {
    anomalyLines.push(`- Update anomaly: ${a.email} appears in several cities (${formatCell("cities", a.cities)}).`);
  }
  for (const a of anomalies.customersWithSeveralNames) {
    anomalyLines.push(`- Update anomaly: ${a.email} is spelled several ways (${formatCell("names", a.names)}).`);
  }
  for (const a of anomalies.productsWithSeveralPrices) {
    anomalyLines.push(
      `- ${a.sku} was sold at several prices (${formatCell("prices", a.prices)}). Expected after a price change; it is why order_items keeps the price paid.`,
    );
  }
  const packed = anomalies.rowsWithSeveralProductsInOneCell;
  if (packed.count > 0) {
    anomalyLines.push(`- 1NF violation: ${packed.count} rows pack several products into one cell (e.g. ${packed.examples.join("; ")}).`);
  }

  const text = [
    `Comparing "${question}" for your company.`,
    "",
    "Flat spreadsheet (staging.flat_sales):",
    formatRows(flatRows) || "- (no rows)",
    "",
    "Normalized tables:",
    formatRows(normalizedRows) || "- (no rows)",
    "",
    sameAnswer ? "The two designs give the same answer." : "The two designs give DIFFERENT answers.",
    def.lesson,
    "",
    "Anomalies in the flat spreadsheet:",
    anomalyLines.join("\n") || "- None found.",
  ].join("\n");

  return asTextResult(text, { question, sameAnswer, flatRows, normalizedRows, anomalies, lesson: def.lesson });
}

function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "profile", "email", "offline_access"],
    resource_name: SERVER_NAME,
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: unknown): Promise<Response> {
    const url = new URL(request.url);

    // Without the auth secrets, serve only what lets a client discover that
    // sign-in is required, and refuse /mcp.
    if (!env.BETTER_AUTH_SECRET || !env.BETTER_AUTH_URL) {
      if (url.pathname === PROTECTED_RESOURCE_METADATA_PATH || url.pathname === `${PROTECTED_RESOURCE_METADATA_PATH}/mcp`) {
        return Response.json(protectedResourceMetadata(url.origin));
      }
      if (url.pathname.startsWith("/api/auth")) {
        return Response.json(
          { error: "auth_not_configured", message: "Set BETTER_AUTH_SECRET and BETTER_AUTH_URL with wrangler secret put." },
          { status: 501 },
        );
      }
      if (url.pathname === "/mcp") return unauthorizedResponse(request);
      if (url.pathname === "/") {
        return new Response(`${SERVER_NAME}: sales-data MCP server. MCP endpoint: /mcp (OAuth protected).`, {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response("Not found", { status: 404 });
    }

    // Static routes that need no auth instance.
    if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
      return Response.json({
        name: SERVER_NAME,
        description: "Step 05: an OAuth-protected MCP server that answers questions from a normalized sales database on Neon.",
        mcp_endpoint: `${url.origin}/mcp`,
        protected_resource_metadata: `${url.origin}${PROTECTED_RESOURCE_METADATA_PATH}/mcp`,
        sign_in: `${url.origin}${SIGN_IN_PATH}`,
      });
    }
    if (url.pathname === SIGN_IN_PATH) return new Response(SIGN_IN_HTML, { headers: PAGE_HEADERS });
    if (url.pathname === CONSENT_PATH) return new Response(CONSENT_HTML, { headers: PAGE_HEADERS });
    if (url.pathname === PAGES_SCRIPT_PATH) {
      return new Response(PAGES_SCRIPT, {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
      });
    }

    let auth: Awaited<ReturnType<typeof createAuth>>;
    try {
      auth = await createAuth(env);
    } catch (error) {
      console.error("createAuth failed:", error instanceof Error ? error.message : String(error));
      if (url.pathname === "/mcp") return unauthorizedResponse(request);
      return Response.json({ error: "auth_not_configured", message: "Better Auth initialization failed." }, { status: 501 });
    }

    // /mcp: requireMcpAuth verifies the access token (signature, expiry and
    // audience), then the tenant is resolved from its claims and D1.
    if (url.pathname === "/mcp") {
      return await requireMcpAuth(
        auth,
        async (req, claims) => {
          const tenant = await resolveTenant(claims, env);
          if (!tenant) return unauthorizedResponse(req);
          const handler = createMcpHandler(() => createServer(env, tenant), { route: "/mcp" });
          return handler(req, env, ctx as never);
        },
        // Tokens must be audience-bound to this server's /mcp resource.
        { resource: mcpResource(env) },
      )(request);
    }

    // The issuer is ".../api/auth"; some MCP clients only try the root
    // well-known URLs, so serve the same documents there too.
    const rootMetadataAliases: Record<string, string> = {
      "/.well-known/oauth-authorization-server": "/.well-known/oauth-authorization-server/api/auth",
      "/.well-known/openid-configuration": "/api/auth/.well-known/openid-configuration",
      "/.well-known/openid-configuration/api/auth": "/api/auth/.well-known/openid-configuration",
    };
    const aliasTarget = rootMetadataAliases[url.pathname];
    if (aliasTarget && (request.method === "GET" || request.method === "HEAD")) {
      const target = new URL(aliasTarget, url.origin);
      return await auth.handler(new Request(target, { method: request.method, headers: request.headers }));
    }

    // Everything else (OAuth endpoints, discovery metadata) is Better Auth's.
    // An uncaught error here becomes Cloudflare error 1101, so log the real
    // error for the owner and return a clean JSON 500 instead.
    try {
      return await auth.handler(request);
    } catch (error) {
      console.error("auth handler failed:", error instanceof Error ? error.message : String(error));
      return Response.json({ error: "auth_error", message: "The sign-in service hit an internal error. Please try again." }, { status: 500 });
    }
  },
};
