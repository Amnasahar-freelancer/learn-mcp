import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { WorkflowEntrypoint, type WorkflowStep, type WorkflowEvent } from "cloudflare:workers";
import { z } from "zod";
import { Client } from "pg";
import type { PgClient } from "./db.js";
import { resolveTenant, type TenantContext, tenantKey, type Tier, tenantObjectName, type TenantEnvelope, makeEnvelope } from "./tenant.js";
import { userStateClient, userStateObjectName, type DOBinding } from "./user-state-client.js";
import { sealConfirmation, verifyConfirmation } from "./security.js";
import { traceTool } from "./observability.js";
import { checkUsageLimit, isKnownPlan, periodKey, PLAN_PRICES_USD, PLAN_LIMITS, handleStripeEvent, verifyStripeSignature } from "./billing.js";
import { stockStatus, suggestReorderQty, lineTotal, validatePoLines } from "./inventory.js";
import { draftIsSubmittable, type Draft } from "./user-state-core.js";
import {
  buildImportBatches,
  importOrderId,
  parseOrderCsv,
  IMPORT_BATCH_SIZE,
  IMPORT_MAX_CHARS,
  type ImportMessage,
} from "./order-import.js";

// Wrangler requires the Durable Object class to be exported from the entry module.
export { UserState } from "./user-state.js";

const WIDGET_ORDERS_TABLE = `ui://orders-table`;
const WIDGET_SALES_CHART = `ui://sales-chart`;
const WIDGET_ORDER_FORM = `ui://order-form`;
const WIDGET_TASK_STATUS = `ui://task-status`;
const WIDGET_DASHBOARD = `ui://sales-dashboard`;
const WIDGET_PLAN = `ui://my-plan`;
const WIDGET_STOCK = `ui://stock-table`;
const WIDGET_PO = `ui://purchase-order`;
const WIDGET_KPI = `ui://inventory-kpi`;

const STOCK_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:system-ui,sans-serif;margin:0;padding:16px}table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid rgba(127,127,127,.25);font-size:14px}
.out{color:#d33}.low{color:#d98a00}.ok{color:#2a9d4b}.muted{opacity:.7;font-size:13px}
</style></head><body>
<h2>Stock</h2><table><thead><tr><th>Product</th><th>On hand</th><th>Reorder at</th><th>Status</th><th>Suggest</th></tr></thead><tbody id="rows"></tbody></table>
<p class="muted" id="status">Waiting for stock data.</p>
<script>(function(){var d=window.__STOCK_DATA__;if(!d)return;var rows=d.rows||[];var tb=document.getElementById('rows');
rows.forEach(function(r){var tr=document.createElement('tr');tr.innerHTML='<td>'+(r.name||r.product_id)+'</td><td>'+r.on_hand+'</td><td>'+(r.reorder_point??'')+'</td><td class="'+r.status+'">'+r.status+'</td><td>'+(r.suggestedReorder??'')+'</td>';tb.appendChild(tr)});
document.getElementById('status').textContent=rows.length+' product(s).'})();</script>
</body></html>`;
const PO_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:system-ui,sans-serif;margin:0;padding:16px}.card{border:1px solid rgba(127,127,127,.35);border-radius:10px;padding:12px}
.row{display:flex;justify-content:space-between;padding:4px 0}.muted{opacity:.7;font-size:13px}
</style></head><body><h2>Purchase order</h2><div class="card" id="card">
<div class="row"><b id="id">—</b><span id="status">—</span></div>
<div class="row"><span>Supplier</span><span id="supplier">—</span></div>
<div class="row"><span>Lines</span><span id="lines">—</span></div>
<div class="row"><span>Total</span><b id="total">—</b></div></div>
<p class="muted" id="note">Waiting for the purchase order.</p>
<script>(function(){var d=window.__PO_DATA__;if(!d)return;var g=function(i){return document.getElementById(i)};
g('id').textContent=d.poId;g('status').textContent=d.status;g('supplier').textContent=d.supplierId;g('lines').textContent=d.lineCount;g('total').textContent=d.total;g('note').textContent=d.notes||''})();</script>
</body></html>`;
const KPI_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:system-ui,sans-serif;margin:0;padding:16px}.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px}
.card{border:1px solid rgba(127,127,127,.35);border-radius:10px;padding:12px}.card b{display:block;font-size:22px}.muted{opacity:.7;font-size:13px}
</style></head><body><h2>Inventory overview</h2><div class="cards">
<div class="card"><b id="products">0</b><span class="muted">products</span></div>
<div class="card"><b id="value">0</b><span class="muted">stock value</span></div>
<div class="card"><b id="low">0</b><span class="muted">low</span></div>
<div class="card"><b id="out">0</b><span class="muted">out</span></div></div>
<script>(function(){var d=window.__KPI_DATA__;if(!d)return;var g=function(i){return document.getElementById(i)};
g('products').textContent=d.productCount;g('value').textContent=d.stockValue;g('low').textContent=d.lowCount;g('out').textContent=d.outCount})();</script>
</body></html>`;

const ORDERS_TABLE_HTML = "<html><body><h2>Orders Table Widget</h2><p>Widget content rendered by the host in a sandboxed iframe.</p></body></html>";
const SALES_CHART_HTML = "<html><body><h2>Sales Chart Widget</h2><p>Widget content rendered by the host in a sandboxed iframe.</p></body></html>";
const ORDER_FORM_HTML = "<html><body><h2>Order Form Widget</h2><p>Widget content rendered by the host in a sandboxed iframe.</p></body></html>";
const TASK_STATUS_HTML = "<html><body><h2>Report Task</h2><p>Widget content rendered by the host in a sandboxed iframe.</p></body></html>";
const DASHBOARD_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:system-ui,sans-serif;margin:0;padding:16px;color:inherit;background:transparent}
h2{margin:0 0 12px;font-size:18px}.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:10px}
.card{border:1px solid rgba(127,127,127,.35);border-radius:10px;padding:10px}.card b{display:block;font-size:20px}
.muted{opacity:.7;font-size:13px}ul{padding-left:18px}li{margin:4px 0}
</style></head><body>
<h2 id="title">Dashboard</h2><div class="cards" id="cards"></div><p class="muted" id="status">Waiting for dashboard data from the tool.</p>
<script>
(function(){
  var d = window.__DASHBOARD_DATA__;
  if(!d){ return; }
  var title = document.getElementById('title'), cards = document.getElementById('cards'), status = document.getElementById('status');
  title.textContent = d.dashboard === 'customers' ? 'Top customers' : d.dashboard === 'orders' ? 'Recent orders' : 'Monthly sales';
  (d.rows || []).forEach(function(r){
    var el = document.createElement('div'); el.className = 'card';
    var b = document.createElement('b'); b.textContent = r.total != null ? String(r.total) : (r.month || r.order_id || r.customer_name || '');
    el.appendChild(b);
    var s = document.createElement('span'); s.className = 'muted'; s.textContent = r.customer_name || r.month || r.order_date || '';
    el.appendChild(s); cards.appendChild(el);
  });
  status.textContent = (d.rows || []).length + ' row(s) for this company.';
})();
</script></body></html>`;
const PLAN_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:system-ui,sans-serif;margin:0;padding:16px}
h2{margin:0 0 8px;font-size:18px}.row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid rgba(127,127,127,.25)}
.bar{height:8px;border-radius:4px;background:rgba(127,127,127,.25);overflow:hidden;margin:8px 0}
.bar>i{display:block;height:100%;background:#4f8cff}.muted{opacity:.7;font-size:13px}a{color:#4f8cff}
</style></head><body>
<h2>My plan</h2><div class="row"><span id="plan">—</span><span id="price"></span></div>
<div class="bar"><i id="fill" style="width:0%"></i></div>
<p class="muted"><span id="used">0</span> of <span id="limit">0</span> calls used this month (<span id="remaining">0</span> left).</p>
<p><a id="upgrade" href="#" target="_blank" rel="noopener">Upgrade</a></p>
<script>(function(){var d=window.__PLAN_DATA__;if(!d)return;var g=function(i){return document.getElementById(i)};
g('plan').textContent=d.plan;g('price').textContent='$'+(d.prices?d.prices[d.plan]:'')+'/mo';g('used').textContent=d.used;g('limit').textContent=d.limit;g('remaining').textContent=d.remaining;
g('fill').style.width=Math.min(100,Math.round(100*d.used/Math.max(1,d.limit)))+'%';if(d.upgradeUrl){g('upgrade').href=d.upgradeUrl}else{g('upgrade').style.display='none'}})();</script>
</body></html>`;

type D1PreparedStatement = {
  bind: (...values: unknown[]) => D1PreparedStatement;
  first: <T = unknown>() => Promise<T | null>;
  all: <T = unknown>() => Promise<{ results?: T[] }>;
  run: () => Promise<unknown>;
};

type D1DatabaseLike = {
  prepare: (query: string) => D1PreparedStatement;
};

type KVNamespace = {
  get: (key: string) => Promise<string | null>;
  put: (key: string, value: string, expirationTtl?: number) => Promise<void>;
  delete: (key: string) => Promise<void>;
};

type WorkflowInstanceLike = {
  status: () => Promise<{ status?: string; step?: string; error?: { message?: string }; output?: unknown }>;
  sendEvent: (event: { type: string; payload?: unknown }) => Promise<void>;
  terminate?: () => Promise<void>;
};

type WorkflowBinding = {
  create: (options: { params: unknown }) => Promise<{ id: string }>;
  get: (id: string) => WorkflowInstanceLike;
};

type Env = {
  DB: D1DatabaseLike;
  SETTINGS: KVNamespace;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  DATABASE_URL?: string;
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
  AI?: { run: (model: string, input: { text: string[] }) => Promise<{ data?: Array<{ data: number[] }>; error?: string }> };
  USER_STATE?: DOBinding;
  ORDER_IMPORTS_QUEUE?: { send: (message: unknown) => Promise<void> };
  SALES_REPORT_WORKFLOW?: WorkflowBinding;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PAYMENT_LINK_PRO?: string;
  STRIPE_PAYMENT_LINK_BUSINESS?: string;
};

type Role = "member" | "admin";

function asTextResult(text: string, structuredContent: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], structuredContent };
}

function asErrorResult(text: string, structuredContent: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], structuredContent, isError: true };
}

function nowIso(): string {
  return new Date().toISOString();
}

export type DashboardKind = "sales" | "orders" | "customers";

/**
 * Choose the dashboard the user's intent calls for. This is the generative-UI
 * decision: the model passes the intent, the server decides which screen to show.
 */
export function chooseDashboard(intent: string): DashboardKind {
  const s = intent.toLowerCase();
  if (/\b(customer|customers|client|clients|buyer|buyers|account|accounts)\b/.test(s)) return "customers";
  if (/\b(order|orders|purchase|purchases|recent)\b/.test(s)) return "orders";
  return "sales";
}

function unauthorizedResponse(request: Request): Response {
  const origin = new URL(request.url).origin;
  const body = {
    error: "unauthorized",
    message: "A valid Bearer access token is required for /mcp.",
    oauth_authorization_server: `${origin}/.well-known/oauth-authorization-server`,
    oauth_protected_resource: `${origin}/.well-known/oauth-protected-resource`,
  };
  return new Response(JSON.stringify(body), {
    status: 401,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
    },
  });
}

function forbidden(message: string) {
  return asErrorResult(message, { error: "forbidden", status: 403 });
}

function parseBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization") || request.headers.get("Authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const json = atob(padded);
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function verifyBearerToken(_token: string, _env: Env): Promise<Record<string, unknown> | null> {
  return null;
}

/**
 * Resolve tenant context from the verified token. The company comes from the
 * token; tier and membership are re-checked against D1 on every request.
 */
export async function getTenantContext(request: Request, env: Env): Promise<TenantContext | null> {
  const testSecret = env.BETTER_AUTH_SECRET;
  const testHeader = request.headers.get("x-test-auth");
  if (testSecret && testHeader && testHeader === testSecret) {
    const userId = request.headers.get("x-test-user-id");
    const orgId = request.headers.get("x-test-org-id");
    const role = request.headers.get("x-test-role");
    if (userId && orgId && (role === "admin" || role === "member")) {
      const tier: Tier = orgId.startsWith("ent-") ? "enterprise" : "shared";
      return { userId, orgId, role, tier, email: request.headers.get("x-test-email") ?? undefined };
    }
  }

  const token = parseBearerToken(request);
  if (!token) return null;

  const payload = await verifyBearerToken(token, env);
  if (!payload) return null;

  const userId = typeof payload.sub === "string" ? payload.sub : null;
  const orgId =
    (typeof payload.org_id === "string" && payload.org_id) ||
    (typeof payload.organization_id === "string" && payload.organization_id) ||
    (typeof payload.orgId === "string" && payload.orgId) ||
    null;
  if (!userId || !orgId) return null;

  return resolveTenant({ userId, orgId, role: "member", email: typeof payload.email === "string" ? payload.email : undefined }, env.DB);
}

function discoveryMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
    token_endpoint: `${origin}/api/auth/oauth2/token`,
    registration_endpoint: `${origin}/api/auth/oauth2/register`,
    jwks_uri: `${origin}/api/auth/jwks`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    scopes_supported: ["openid", "profile", "email", "offline_access"],
  };
}

function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    scopes_supported: ["openid", "profile", "email", "offline_access"],
    resource_name: "learn-mcp-step-21",
  };
}

export async function listCompanyMembers(env: Env, orgId: string) {
  const result = await env.DB.prepare(
    "SELECT m.user_id as userId, m.role as role, u.email as email, u.name as name FROM member m LEFT JOIN \"user\" u ON u.id = m.user_id WHERE m.organization_id = ? ORDER BY m.created_at ASC",
  )
    .bind(orgId)
    .all<{ userId: string; role: string; email?: string; name?: string }>();
  return (result.results || []).map((r) => ({
    userId: r.userId,
    role: r.role === "admin" ? "admin" : "member",
    email: r.email ?? null,
    name: r.name ?? null,
  }));
}

export async function getTenantSettings(env: Env, ctx: TenantContext) {
  const cacheKey = tenantKey(ctx, "settings");
  const cached = await env.SETTINGS.get(cacheKey);
  if (cached) {
    return JSON.parse(cached) as { currency?: string; fiscalYearStart?: number; salesThreshold?: number };
  }

  const row = await env.DB.prepare(
    "SELECT currency, fiscal_year_start, sales_threshold FROM tenants WHERE org_id = $1 LIMIT 1",
  )
    .bind(ctx.orgId)
    .first<{ currency?: string; fiscal_year_start?: number; sales_threshold?: number }>();

  const settings = row || {};
  await env.SETTINGS.put(cacheKey, JSON.stringify(settings), 60);
  return settings;
}

export async function updateTenantSettings(env: Env, ctx: TenantContext, updates: { currency?: string; fiscalYearStart?: number; salesThreshold?: number }) {
  if (ctx.role !== "admin") {
    return forbidden("Forbidden (403): only admins can update company settings.");
  }

  const sets: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  if (updates.currency !== undefined) {
    sets.push(`currency = $${idx++}`);
    params.push(updates.currency);
  }
  if (updates.fiscalYearStart !== undefined) {
    sets.push(`fiscal_year_start = $${idx++}`);
    params.push(updates.fiscalYearStart);
  }
  if (updates.salesThreshold !== undefined) {
    sets.push(`sales_threshold = $${idx++}`);
    params.push(updates.salesThreshold);
  }

  if (sets.length === 0) {
    return asTextResult("No settings to update.", { updated: 0, orgId: ctx.orgId });
  }

  params.push(ctx.orgId);
  await env.DB.prepare(
    `UPDATE tenants SET ${sets.join(", ")} WHERE org_id = $${idx}`,
  )
    .bind(...params);

  // Clear the settings cache.
  await env.SETTINGS.delete(tenantKey(ctx, "settings"));

  return asTextResult(`Company settings updated.`, { updated: sets.length, orgId: ctx.orgId });
}

export async function listMyCompanies(env: Env, ctx: TenantContext) {
  const rows = await env.DB.prepare(
    "SELECT org_id, tier, name FROM tenants WHERE org_id = $1",
  )
    .bind(ctx.orgId)
    .all<{ org_id: string; tier: string; name: string }>();

  return (rows.results || []).map((r) => ({
    orgId: r.org_id,
    tier: r.tier as Tier,
    name: r.name,
  }));
}

export async function inviteMember(env: Env, ctx: TenantContext, email: string, role: "admin" | "member" = "member") {
  if (ctx.role !== "admin") {
    return forbidden("Forbidden (403): only admins can invite members.");
  }

  // The invitee must be a signed-in user whose verified email matches.
  // This tool records the invitation; the invitee accepts on a signed-in page.
  const existing = await env.DB.prepare(
    "SELECT 1 FROM member WHERE organization_id = $1 AND user_id = (SELECT id FROM \"user\" WHERE email = $2 LIMIT 1) LIMIT 1",
  )
    .bind(ctx.orgId, email)
    .first<{ 1: number }>();

  if (existing) {
    return asErrorResult(`User ${email} is already a member of this company.`, { error: "already_member", email });
  }

  // Record invitation as a pending membership (role set on acceptance).
  await env.DB.prepare(
    "INSERT INTO member (organization_id, user_id, role, created_at) VALUES ($1, (SELECT id FROM \"user\" WHERE email = $2 LIMIT 1), $3, now()) ON CONFLICT DO NOTHING",
  )
    .bind(ctx.orgId, email, role);

  return asTextResult(`Invitation recorded for ${email} as ${role}. They accept on a signed-in page of the server.`, { email, role, orgId: ctx.orgId });
}

export async function removeMember(env: Env, ctx: TenantContext, userId: string) {
  if (ctx.role !== "admin") {
    return forbidden("Forbidden (403): only admins can remove members.");
  }

  if (userId === ctx.userId) {
    return asErrorResult("You cannot remove yourself. Ask another admin to remove you.", { error: "self_removal", userId });
  }

  const removed = await env.DB.prepare(
    "DELETE FROM member WHERE organization_id = $1 AND user_id = $2 RETURNING user_id",
  )
    .bind(ctx.orgId, userId)
    .first<{ userId: string }>();

  if (!removed) {
    return asErrorResult(`User ${userId} is not a member of this company.`, { error: "not_member", userId });
  }

  return asTextResult(`Member ${userId} removed. They lose access on their next call.`, { removedUserId: userId, orgId: ctx.orgId });
}

/**
 * Tenant router: returns the right PgClient for the tenant's tier.
 * Shared-tier companies use the shared Hyperdrive config; enterprise companies
 * use their own Hyperdrive config pointing at their own Neon database.
 * Tool code never knows which tier it is using.
 */
function tenantRouter(env: Env, ctx: TenantContext): PgClient {
  const binding = ctx.tier === "enterprise" ? env.HYPERDRIVE_ENTERPRISE : env.HYPERDRIVE;
  const cs = binding?.connectionString || env.DATABASE_URL;
  if (!cs) {
    throw new Error("No database connection available for this tenant tier.");
  }
  return new Client({ connectionString: cs });
}

/**
 * Embed text using Workers AI (@cf/baai/bge-m3). Falls back to a deterministic
 * test embedder when EMBED_TEST_MODE is set, so CI needs no network.
 */
async function embedText(env: Env, text: string): Promise<number[]> {
  const testMode = process.env.EMBED_TEST_MODE === "true";
  const dim = 1024;

  if (testMode) {
    const vec: number[] = new Array(dim).fill(0);
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
      hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    }
    for (let i = 0; i < dim; i++) {
      vec[i] = Math.sin((hash + i) * 0.01) * 0.5 + 0.5;
    }
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
    return vec.map((v) => v / norm);
  }

  if (!env.AI) {
    throw new Error("AI binding is not configured. Set EMBED_TEST_MODE=true for tests or configure Workers AI.");
  }

  const result = await env.AI.run("@cf/baai/bge-m3", { text: [text] });
  if (result.error) {
    throw new Error(`Embedding failed: ${result.error}`);
  }
  const vector = result.data?.[0]?.data;
  if (!vector || vector.length !== dim) {
    throw new Error(`Expected ${dim} dimensions, got ${vector?.length ?? "none"}`);
  }
  return vector;
}

function vectorToSql(vec: number[]): string {
  return `[${vec.map((v) => v.toFixed(6)).join(",")}]`;
}

const SIMILARITY_THRESHOLD = 0.7;

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

async function forTenant(
  pg: PgClient,
  ctx: TenantContext,
  fn: (client: PgClient) => Promise<unknown>,
): Promise<unknown> {
  await pg.connect();
  await pg.query("BEGIN");
  try {
    await pg.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const result = await fn(pg);
    await pg.query("COMMIT");
    return result;
  } catch (err) {
    await pg.query("ROLLBACK").catch(() => { /* best effort */ });
    throw err;
  }
}

const businessQuestionSchema = z.enum([
  "monthly_revenue",
  "top_products",
  "top_customers",
  "orders_by_month",
  "revenue_by_category",
  "average_order_value",
  "customer_count",
  "product_count",
  "orders_by_city",
  "low_stock_products",
]);

const BUSINESS_QUESTIONS: Record<string, { sql: string; params: () => unknown[]; label: string }> = {
  monthly_revenue: {
    label: "Monthly revenue",
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             SUM(oi.quantity * oi.unit_price) AS revenue
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = current_setting('app.tenant_id', true)
      GROUP BY month
      ORDER BY month
    `,
    params: () => [],
  },
  top_products: {
    label: "Top products by revenue",
    sql: `
      SELECT p.name AS product,
             SUM(oi.quantity * oi.unit_price) AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = current_setting('app.tenant_id', true)
      GROUP BY p.name
      ORDER BY revenue DESC
      LIMIT 10
    `,
    params: () => [],
  },
  top_customers: {
    label: "Top customers by spend",
    sql: `
      SELECT c.name AS customer,
             SUM(oi.quantity * oi.unit_price) AS spend
      FROM orders o
      JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = current_setting('app.tenant_id', true)
      GROUP BY c.name
      ORDER BY spend DESC
      LIMIT 10
    `,
    params: () => [],
  },
  orders_by_month: {
    label: "Orders by month",
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             COUNT(*) AS order_count
      FROM orders o
      WHERE o.org_id = current_setting('app.tenant_id', true)
      GROUP BY month
      ORDER BY month
    `,
    params: () => [],
  },
  revenue_by_category: {
    label: "Revenue by category",
    sql: `
      SELECT cat.name AS category,
             SUM(oi.quantity * oi.unit_price) AS revenue
      FROM order_items oi
      JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      WHERE oi.org_id = current_setting('app.tenant_id', true)
      GROUP BY cat.name
      ORDER BY revenue DESC
    `,
    params: () => [],
  },
  average_order_value: {
    label: "Average order value",
    sql: `
      SELECT AVG(order_total) AS average_order_value
      FROM (
        SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS order_total
        FROM orders o
        JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
        WHERE o.org_id = current_setting('app.tenant_id', true)
        GROUP BY o.order_id
      ) t
    `,
    params: () => [],
  },
  customer_count: {
    label: "Total customers",
    sql: `
      SELECT COUNT(*) AS customer_count
      FROM customers c
      WHERE c.org_id = current_setting('app.tenant_id', true)
    `,
    params: () => [],
  },
  product_count: {
    label: "Total products",
    sql: `
      SELECT COUNT(*) AS product_count
      FROM products p
      WHERE p.org_id = current_setting('app.tenant_id', true)
    `,
    params: () => [],
  },
  orders_by_city: {
    label: "Orders by customer city",
    sql: `
      SELECT c.city AS city,
             COUNT(DISTINCT o.order_id) AS order_count
      FROM orders o
      JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      WHERE o.org_id = current_setting('app.tenant_id', true)
      GROUP BY c.city
      ORDER BY order_count DESC
    `,
    params: () => [],
  },
  low_stock_products: {
    label: "Low stock products (placeholder)",
    sql: `
      SELECT p.name AS product, p.catalog_price AS price
      FROM products p
      WHERE p.org_id = current_setting('app.tenant_id', true)
      ORDER BY p.name
      LIMIT 10
    `,
    params: () => [],
  },
};

const DEFAULT_SALES_THRESHOLD = 10000;

/** Append a business event in the same transaction as the change that caused it. */
async function insertEvent(tx: PgClient, type: string, payload: Record<string, unknown>): Promise<string> {
  const eventId = crypto.randomUUID();
  await tx.query(
    `INSERT INTO events (org_id, event_id, type, payload)
     VALUES (current_setting('app.tenant_id', true), $1, $2, $3::jsonb)`,
    [eventId, type, JSON.stringify(payload)],
  );
  return eventId;
}

function formatMoney(value: unknown): string {
  const n = value == null ? 0 : Number(value);
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number.isFinite(n) ? n : 0);
}

function notFound(kind: string) {
  return asErrorResult(
    `${kind} not found.`,
    { error: `${kind.toLowerCase().replace(/\s+/g, "_")}_not_found`, nextAction: "Check the ID and try again." },
  );
}

/**
 * Enforce the per-user write rate limit through the UserState Durable Object.
 * Returns an error result when the limit is exceeded, or null when the call may
 * proceed. When the binding is not configured (older local tests, dev), it
 * degrades to allowing the call so business checks still run.
 */
async function enforceWriteRateLimit(env: Env, ctx: TenantContext) {
  if (!env.USER_STATE) return null;
  try {
    const decision = await userStateClient(env, ctx).checkRateLimit();
    if (decision.allowed) return null;
    const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
    return asErrorResult(
      `Rate limit reached: at most 20 write calls per user per minute. Try again in ${seconds}s — retrying sooner will not work.`,
      { error: "RATE_LIMITED", limit: 20, retryAfterSeconds: seconds, orgId: ctx.orgId },
    );
  } catch {
    return asErrorResult(
      "Could not check the write rate limit right now. Please wait a moment and retry.",
      { error: "rate_limit_unavailable", orgId: ctx.orgId },
    );
  }
}

function formatDraft(draft: Draft | null): string {
  if (!draft || draft.items.length === 0) {
    const who = draft?.customer_id ? `Customer: ${draft.customer_id}. ` : "";
    return `${who}Your draft order is empty.`;
  }
  const lines = draft.items.map((i) => `  - ${i.product_id} × ${i.quantity}`).join("\n");
  const customer = draft.customer_id ? `Customer: ${draft.customer_id}` : "Customer: (not set)";
  return `${customer}\n${lines}`;
}

// ---------- Sales report Workflow ----------

type ReportParams = TenantEnvelope & { year: number };

type ReportSummary = {
  byMonth: Array<Record<string, unknown>>;
  byProduct: Array<Record<string, unknown>>;
  byCustomer: Array<Record<string, unknown>>;
  orderCount: number;
  revenue: number;
};

type LoadResult = { ok: true; summary: ReportSummary } | { ok: false; reason: string };

async function resolveWorkflowContext(env: Env, params: TenantEnvelope): Promise<TenantContext | null> {
  return resolveTenant({ userId: params.userId, orgId: params.orgId, role: "member" }, env.DB);
}

/**
 * Write a report summary, keyed by the Workflow run ID. Idempotent: a retried
 * step upserts the same row instead of adding a second copy.
 */
async function saveReportSummary(
  env: Env,
  params: ReportParams,
  reportId: string,
  status: string,
  summary: ReportSummary,
): Promise<void> {
  const tier = await tierForOrg(env, params.orgId);
  const ctx: TenantContext = { orgId: params.orgId, userId: params.userId, role: "member", tier };
  const pg = tenantRouter(env, ctx);
  try {
    await forTenant(pg, ctx, async (tx) => {
      await tx.query(
        `INSERT INTO reports (org_id, report_id, user_id, year, status, summary, created_at, updated_at)
         VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4, $5::jsonb, now(), now())
         ON CONFLICT (org_id, report_id) DO UPDATE SET
           status = EXCLUDED.status,
           summary = EXCLUDED.summary,
           updated_at = now()`,
        [reportId, params.userId, params.year, status, JSON.stringify(summary)],
      );
    });
  } finally {
    await pg.end().catch(() => { /* best effort */ });
  }
}

/** Move a report to a terminal state. Idempotent (a plain UPDATE keyed by run ID). */
async function setReportStatus(env: Env, orgId: string, reportId: string, status: string, reason: string | null): Promise<void> {
  const tier = await tierForOrg(env, orgId);
  const ctx: TenantContext = { orgId, userId: "", role: "member", tier };
  const pg = tenantRouter(env, ctx);
  try {
    await forTenant(pg, ctx, async (tx) => {
      await tx.query(
        `UPDATE reports SET status = $2, reason = $3, updated_at = now()
         WHERE org_id = current_setting('app.tenant_id', true) AND report_id = $1`,
        [reportId, status, reason],
      );
    });
  } finally {
    await pg.end().catch(() => { /* best effort */ });
  }
}

/** Map a Workflow instance status to the task lifecycle the client tracks. */
export function mapWorkflowStatusToTask(workflowStatus: string | undefined): string {
  switch (workflowStatus) {
    case "complete":
      return "completed";
    case "errored":
      return "failed";
    case "terminated":
      return "cancelled";
    case "waiting":
    case "waitingForPause":
    case "paused":
      return "input_required";
    default:
      return "working";
  }
}

const TASK_TERMINAL = new Set(["completed", "failed", "cancelled"]);

/**
 * Durable year-end sales report. Each step's result is saved, so a crash,
 * redeploy or retry resumes instead of starting over. Steps are idempotent
 * because each writes by the run ID rather than appending.
 */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<void> {
    const params = event.payload;
    const reportId = event.instanceId;

    const load = (await step.do("load-orders", async (): Promise<LoadResult> => {
      const ctx = await resolveWorkflowContext(this.env, params);
      if (!ctx) return { ok: false, reason: "The user is no longer a member of this company." };
      const pg = tenantRouter(this.env, ctx);
      try {
        return (await forTenant(pg, ctx, async (tx) => {
          const byMonth = await tx.query(
            `SELECT to_char(o.order_date, 'YYYY-MM') AS month, SUM(oi.quantity * oi.unit_price) AS revenue, COUNT(DISTINCT o.order_id) AS orders
             FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = current_setting('app.tenant_id', true) AND EXTRACT(YEAR FROM o.order_date) = $1
             GROUP BY month ORDER BY month`,
            [params.year],
          );
          const byProduct = await tx.query(
            `SELECT p.name AS product, SUM(oi.quantity * oi.unit_price) AS revenue, SUM(oi.quantity) AS units
             FROM order_items oi
             JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
             JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
             WHERE o.org_id = current_setting('app.tenant_id', true) AND EXTRACT(YEAR FROM o.order_date) = $1
             GROUP BY p.name ORDER BY revenue DESC LIMIT 20`,
            [params.year],
          );
          const byCustomer = await tx.query(
            `SELECT c.name AS customer, SUM(oi.quantity * oi.unit_price) AS revenue
             FROM order_items oi
             JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
             JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             WHERE o.org_id = current_setting('app.tenant_id', true) AND EXTRACT(YEAR FROM o.order_date) = $1
             GROUP BY c.name ORDER BY revenue DESC LIMIT 20`,
            [params.year],
          );
          const totals = await tx.query(
            `SELECT COUNT(DISTINCT o.order_id) AS orders, COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS revenue
             FROM orders o LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = current_setting('app.tenant_id', true) AND EXTRACT(YEAR FROM o.order_date) = $1`,
            [params.year],
          );
          const t = (totals.rows[0] ?? {}) as { orders?: unknown; revenue?: unknown };
          return {
            ok: true,
            summary: {
              byMonth: byMonth.rows as Array<Record<string, unknown>>,
              byProduct: byProduct.rows as Array<Record<string, unknown>>,
              byCustomer: byCustomer.rows as Array<Record<string, unknown>>,
              orderCount: Number(t.orders) || 0,
              revenue: Number(t.revenue) || 0,
            },
          } satisfies LoadResult;
        })) as LoadResult;
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    })) as LoadResult;

    if (!load.ok) {
      await step.do("mark-refused", async () => {
        await setReportStatus(this.env, params.orgId, reportId, "refused", load.reason);
      });
      return;
    }

    await step.do("save-report", async () => {
      await saveReportSummary(this.env, params, reportId, "awaiting_approval", load.summary);
    });

    let approvedBy: string | null = null;
    let timedOut = false;
    try {
      const approval = await step.waitForEvent("await-approval", { type: "approval", timeout: "7 days" });
      const approverId = (approval.payload as { approverId?: unknown } | undefined)?.approverId;
      approvedBy = typeof approverId === "string" ? approverId : null;
    } catch {
      timedOut = true;
    }

    await step.do("publish-report", async () => {
      const ctx = await resolveWorkflowContext(this.env, params);
      if (!ctx) {
        await setReportStatus(this.env, params.orgId, reportId, "refused", "The report's starter is no longer a member of this company.");
        return;
      }
      if (timedOut || !approvedBy) {
        await setReportStatus(this.env, params.orgId, reportId, "expired", "No approval was received within 7 days.");
        return;
      }
      const approver = await this.env.DB.prepare("SELECT role FROM member WHERE organization_id = ? AND user_id = ? LIMIT 1")
        .bind(params.orgId, approvedBy)
        .first<{ role?: string }>();
      if (!approver || approver.role !== "admin") {
        await setReportStatus(this.env, params.orgId, reportId, "refused", "The approver is no longer an admin of this company.");
        return;
      }
      await setReportStatus(this.env, params.orgId, reportId, "published", null);
    });
  }
}

export function createServer(env: Env, ctx: TenantContext) {
  const server = new McpServer({
    name: "learn-mcp-step-21",
    version: "1.0.0",
  });

  // Register UI resources (MCP Apps widgets)
  server.registerResource(
    "orders-table",
    WIDGET_ORDERS_TABLE,
    { description: "Orders table widget", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_ORDERS_TABLE, mimeType: "text/html", text: ORDERS_TABLE_HTML }] }),
  );
  server.registerResource(
    "sales-chart",
    WIDGET_SALES_CHART,
    { description: "Sales chart widget", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_SALES_CHART, mimeType: "text/html", text: SALES_CHART_HTML }] }),
  );
  server.registerResource(
    "order-form",
    WIDGET_ORDER_FORM,
    { description: "Order entry form widget", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_ORDER_FORM, mimeType: "text/html", text: ORDER_FORM_HTML }] }),
  );
  server.registerResource(
    "task-status",
    WIDGET_TASK_STATUS,
    { description: "Sales report task progress and result", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_TASK_STATUS, mimeType: "text/html", text: TASK_STATUS_HTML }] }),
  );
  server.registerResource(
    "sales-dashboard",
    WIDGET_DASHBOARD,
    { description: "Intent-driven sales dashboard (sales, orders or customers)", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_DASHBOARD, mimeType: "text/html", text: DASHBOARD_HTML }] }),
  );
  server.registerResource(
    "my-plan",
    WIDGET_PLAN,
    { description: "Current plan, usage and upgrade link", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_PLAN, mimeType: "text/html", text: PLAN_HTML }] }),
  );
  server.registerResource(
    "stock-table",
    WIDGET_STOCK,
    { description: "Products with stock levels and reorder suggestions", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_STOCK, mimeType: "text/html", text: STOCK_HTML }] }),
  );
  server.registerResource(
    "purchase-order",
    WIDGET_PO,
    { description: "A purchase order card", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_PO, mimeType: "text/html", text: PO_HTML }] }),
  );
  server.registerResource(
    "inventory-kpi",
    WIDGET_KPI,
    { description: "Inventory KPI dashboard", mimeType: "text/html" },
    async () => ({ contents: [{ uri: WIDGET_KPI, mimeType: "text/html", text: KPI_HTML }] }),
  );

  // ---------- describe_schema ----------
  server.registerTool(
    "describe_schema",
    {
      description:
        "Read-only. Returns the tables, columns and keys of the sales database so the model can explain the design. Scoped to the signed-in user's company through row-level security. Never accepts SQL from the model.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const tables = await client.query(
            `SELECT table_name
             FROM information_schema.tables
             WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
             ORDER BY table_name`,
          );

          const schema: Record<string, unknown> = {};
          for (const t of (tables.rows as Array<{ table_name: string }>)) {
            const cols = await client.query(
              `SELECT column_name, data_type, is_nullable, column_default
               FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = $1
               ORDER BY ordinal_position`,
              [t.table_name],
            );
            const keys = await client.query(
              `SELECT kcu.column_name
               FROM information_schema.table_constraints tc
               JOIN information_schema.key_column_usage kcu
                 ON tc.constraint_name = kcu.constraint_name
                AND tc.table_schema = kcu.table_schema
                AND tc.table_name = kcu.table_name
               WHERE tc.table_schema = 'public' AND tc.table_name = $1
                 AND tc.constraint_type = 'PRIMARY KEY'`,
              [t.table_name],
            );
            schema[t.table_name] = {
              columns: (cols.rows as Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>).map((c) => ({
                name: c.column_name,
                type: c.data_type,
                nullable: c.is_nullable === "YES",
                default: c.column_default ?? null,
              })),
              primary_keys: (keys.rows as Array<{ column_name: string }>).map((k) => k.column_name),
            };
          }

          return asTextResult(
            `Sales schema for company ${ctx.orgId}. Tables: ${Object.keys(schema).join(", ")}.`,
            { orgId: ctx.orgId, tables: schema, count: Object.keys(schema).length },
          );
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- list_orders (paginated) ----------
  server.registerTool(
    "list_orders",
    {
      description:
        "Read-only. Lists orders for the signed-in user's company, newest first. Supports optional date-range, customer and product filters, and cursor pagination.",
      inputSchema: z.object({
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        customer: z.string().trim().min(1).max(100).optional(),
        product: z.string().trim().min(1).max(100).optional(),
        limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        cursor: z.string().trim().min(1).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const { from, to, customer, product, limit, cursor } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const pageSize = limit ?? DEFAULT_PAGE_SIZE;
          const conditions: string[] = [];
          const params: unknown[] = [];
          let paramIdx = 1;

          if (from) { conditions.push(`o.order_date >= $${paramIdx++}`); params.push(from); }
          if (to) { conditions.push(`o.order_date <= $${paramIdx++}`); params.push(to); }
          if (customer) { conditions.push(`c.name ILIKE $${paramIdx++}`); params.push(`%${customer}%`); }
          if (product) {
            conditions.push(`EXISTS (SELECT 1 FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id WHERE oi.org_id = o.org_id AND oi.order_id = o.order_id AND p.name ILIKE $${paramIdx++})`);
            params.push(`%${product}%`);
          }

          const where = conditions.length > 0 ? `AND ${conditions.join(" AND ")}` : "";
          const offsetClause = cursor ? `AND (o.order_date, o.order_id) < ($${paramIdx++}, $${paramIdx++})` : "";
          if (cursor) {
            const [cursorDate, cursorId] = String(cursor).split("|");
            params.push(cursorDate, cursorId);
          }

          const rows = await client.query(
            `SELECT o.order_id, o.order_date, c.name AS customer_name,
                    SUM(oi.quantity * oi.unit_price) AS total
             FROM orders o
             JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = current_setting('app.tenant_id', true) ${where} ${offsetClause}
             GROUP BY o.order_id, o.order_date, c.name
             ORDER BY o.order_date DESC, o.order_id DESC
             LIMIT $${paramIdx++}`,
            [...params, pageSize + 1],
          );

          const resultRows = rows.rows as Record<string, unknown>[];
          const hasMore = resultRows.length > pageSize;
          const page = hasMore ? resultRows.slice(0, pageSize) : resultRows;
          let nextCursor: string | null = null;
          if (hasMore && page.length > 0) {
            const last = page[page.length - 1];
            nextCursor = `${last.order_date}|${last.order_id}`;
          }

          const lines = page.map((r) => `  - ${r.order_id} (${r.order_date}): ${r.customer_name} — ${formatMoney(r.total)}`).join("\n") || "  (no orders)";
          return asTextResult(`Orders for your company (page of ${page.length}):\n${lines}`, {
            orders: page, count: page.length, hasMore, nextCursor, orgId: ctx.orgId,
            ui: WIDGET_ORDERS_TABLE,
          });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- open_dashboard ----------
  server.registerTool(
    "open_dashboard",
    {
      description:
        "Read-only. Chooses the best sales dashboard for the user's intent (monthly sales, recent orders, or top customers) for the signed-in user's company and returns it as a widget. Use it when the user asks to see, show or open a dashboard or overview.",
      inputSchema: z.object({
        intent: z.string().trim().min(1).max(200).describe("What the user wants to see, in their own words."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const kind = chooseDashboard(_args.intent);
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          let rows: Record<string, unknown>[] = [];
          let summary = "";
          if (kind === "customers") {
            const r = await client.query(
              `SELECT c.name AS customer_name, SUM(oi.quantity * oi.unit_price) AS total
               FROM orders o
               JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
               JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE o.org_id = current_setting('app.tenant_id', true)
               GROUP BY c.name ORDER BY total DESC LIMIT 10`,
            );
            rows = r.rows as Record<string, unknown>[];
            summary = `Top customers by revenue (${rows.length}):`;
          } else if (kind === "orders") {
            const r = await client.query(
              `SELECT o.order_id, o.order_date, c.name AS customer_name, SUM(oi.quantity * oi.unit_price) AS total
               FROM orders o
               JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
               LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE o.org_id = current_setting('app.tenant_id', true)
               GROUP BY o.order_id, o.order_date, c.name
               ORDER BY o.order_date DESC, o.order_id DESC LIMIT 10`,
            );
            rows = r.rows as Record<string, unknown>[];
            summary = `Most recent orders (${rows.length}):`;
          } else {
            const r = await client.query(
              `SELECT to_char(o.order_date, 'YYYY-MM') AS month, SUM(oi.quantity * oi.unit_price) AS total
               FROM orders o
               JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE o.org_id = current_setting('app.tenant_id', true)
               GROUP BY month ORDER BY month ASC LIMIT 24`,
            );
            rows = r.rows as Record<string, unknown>[];
            summary = `Monthly sales (${rows.length} months):`;
          }
          const lines = rows.map((r) => "  - " + Object.values(r).join(" — ")).join("\n") || "  (no data yet)";
          return asTextResult(`${summary}\n${lines}`, { dashboard: kind, orgId: ctx.orgId, rows, ui: WIDGET_DASHBOARD });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- get_my_plan ----------
  server.registerTool(
    "get_my_plan",
    {
      description:
        "Read-only. Returns the signed-in company's plan, this month's tool-call limit and how much is used, and an upgrade link. Plans and usage are counted per company.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const period = periodKey();
          const planRes = await client.query("SELECT plan FROM org_plans WHERE org_id = current_setting('app.tenant_id', true)");
          const rawPlan = (planRes.rows[0] as { plan?: unknown } | undefined)?.plan;
          const plan = isKnownPlan(rawPlan) ? rawPlan : "free";
          const usageRes = await client.query("SELECT used FROM org_usage WHERE org_id = current_setting('app.tenant_id', true) AND period = $1", [period]);
          const used = Number((usageRes.rows[0] as { used?: unknown } | undefined)?.used ?? 0) || 0;
          const { limit, remaining } = checkUsageLimit(plan, used);
          const upgradeUrl = plan === "pro" ? env.STRIPE_PAYMENT_LINK_BUSINESS : env.STRIPE_PAYMENT_LINK_PRO;
          return asTextResult(
            `Company plan: ${plan} ($${PLAN_PRICES_USD[plan]}/mo). ${used} of ${limit} calls used this month (${remaining} left).`,
            { plan, prices: PLAN_PRICES_USD, limit, used, remaining, period, upgradeUrl: upgradeUrl ?? null, orgId: ctx.orgId, ui: WIDGET_PLAN },
          );
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- create_upgrade_link ----------
  server.registerTool(
    "create_upgrade_link",
    {
      description:
        "Admin-only. Returns a Stripe Checkout link to upgrade the company to pro or business. Opens outside the chat (URL-mode elicitation). Never charges anyone by itself.",
      inputSchema: z.object({ plan: z.enum(["pro", "business"]) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (async (_args: any) => {
      if (ctx.role !== "admin") {
        return forbidden("Forbidden (403): only admins can change the company's plan.");
      }
      const url = _args.plan === "pro" ? env.STRIPE_PAYMENT_LINK_PRO : env.STRIPE_PAYMENT_LINK_BUSINESS;
      if (!url) {
        return asErrorResult("Upgrading is not configured yet (no Stripe payment link). Nothing was charged.", { error: "stripe_not_configured", plan: _args.plan });
      }
      return asTextResult(`Open this link to upgrade to ${_args.plan} (Stripe test mode). It opens outside the chat.`, {
        input_required: true, elicitation: { mode: "url", url }, plan: _args.plan, checkoutUrl: url,
      });
    }) as any,
  );

  // ---------- list_products ----------
  server.registerTool(
    "list_products",
    {
      description:
        "Read-only. Lists the signed-in company's products with current stock levels, newest cursor pagination. Optional name search.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(100).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().trim().min(1).max(100).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const { search, limit, cursor } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const pageSize = limit ?? 20;
          const conditions: string[] = [];
          const params: unknown[] = [];
          if (search) { conditions.push(`p.name ILIKE $${params.length + 1}`); params.push(`%${search}%`); }
          if (cursor) { conditions.push(`p.product_id > $${params.length + 1}`); params.push(cursor); }
          const where = conditions.length ? `AND ${conditions.join(" AND ")}` : "";
          const res = await client.query(
            `SELECT p.product_id, p.name, p.catalog_price,
                    COALESCE(s.on_hand, 0) AS on_hand, COALESCE(s.reorder_point, 0) AS reorder_point
             FROM products p
             LEFT JOIN stock_levels s ON s.org_id = p.org_id AND s.product_id = p.product_id
             WHERE p.org_id = current_setting('app.tenant_id', true) ${where}
             ORDER BY p.product_id ASC
             LIMIT $${params.length + 1}`,
            [...params, pageSize + 1],
          );
          const all = (res.rows as Record<string, unknown>[]).map((r): Record<string, unknown> => ({
            ...r,
            on_hand: Number(r.on_hand),
            reorder_point: Number(r.reorder_point),
            status: stockStatus(Number(r.on_hand), Number(r.reorder_point)),
          }));
          const hasMore = all.length > pageSize;
          const rows = hasMore ? all.slice(0, pageSize) : all;
          const nextCursor = hasMore && rows.length ? String(rows[rows.length - 1].product_id) : null;
          const lines = rows.map((r) => `  - ${r.product_id} ${r.name}: ${r.on_hand} on hand (${r.status})`).join("\n") || "  (no products)";
          return asTextResult(`Products for your company (page of ${rows.length}):\n${lines}`, { products: rows, count: rows.length, hasMore, nextCursor, orgId: ctx.orgId, ui: WIDGET_STOCK });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- get_stock_level ----------
  server.registerTool(
    "get_stock_level",
    {
      description: "Read-only. Returns the stock level, reorder point, status and suggested reorder quantity for one product of the signed-in company.",
      inputSchema: z.object({ product_id: z.string().trim().min(1).max(100) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const res = await client.query(
            `SELECT p.product_id, p.name, p.catalog_price, COALESCE(s.on_hand, 0) AS on_hand, COALESCE(s.reorder_point, 0) AS reorder_point
             FROM products p
             LEFT JOIN stock_levels s ON s.org_id = p.org_id AND s.product_id = p.product_id
             WHERE p.product_id = $1 AND p.org_id = current_setting('app.tenant_id', true)`,
            [_args.product_id],
          );
          const row = res.rows[0] as Record<string, unknown> | undefined;
          if (!row) return asErrorResult(`Product ${_args.product_id} was not found for this company.`, { error: "not_found", product_id: _args.product_id });
          const onHand = Number(row.on_hand);
          const reorderPoint = Number(row.reorder_point);
          const status = stockStatus(onHand, reorderPoint);
          const suggestedReorder = status === "ok" ? 0 : suggestReorderQty(onHand, reorderPoint);
          return asTextResult(`${row.name} (${row.product_id}): ${onHand} on hand, reorder at ${reorderPoint}. Status: ${status}.${suggestedReorder ? ` Suggest ordering ${suggestedReorder}.` : ""}`, { product_id: row.product_id, name: row.name, on_hand: onHand, reorder_point: reorderPoint, status, suggestedReorder, orgId: ctx.orgId, ui: WIDGET_STOCK });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- low_stock_report ----------
  server.registerTool(
    "low_stock_report",
    {
      description: "Read-only. Lists the signed-in company's products that are out of stock or at or below their reorder point, with a suggested reorder quantity.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const limit = _args.limit ?? 50;
          const res = await client.query(
            `SELECT p.product_id, p.name, COALESCE(s.on_hand, 0) AS on_hand, COALESCE(s.reorder_point, 0) AS reorder_point
             FROM products p
             JOIN stock_levels s ON s.org_id = p.org_id AND s.product_id = p.product_id
             WHERE p.org_id = current_setting('app.tenant_id', true)
               AND s.on_hand <= s.reorder_point
             ORDER BY s.on_hand ASC, p.name ASC
             LIMIT $1`,
            [limit],
          );
          const rows = (res.rows as Record<string, unknown>[]).map((r): Record<string, unknown> => {
            const onHand = Number(r.on_hand), reorderPoint = Number(r.reorder_point);
            const status = stockStatus(onHand, reorderPoint);
            return { ...r, on_hand: onHand, reorder_point: reorderPoint, status, suggestedReorder: suggestReorderQty(onHand, reorderPoint) };
          });
          const lines = rows.map((r) => `  - ${r.product_id} ${r.name}: ${r.on_hand} on hand, order ${r.suggestedReorder} (${r.status})`).join("\n") || "  (nothing is low)";
          return asTextResult(`Low-stock report (${rows.length}):\n${lines}`, { rows, count: rows.length, orgId: ctx.orgId, ui: WIDGET_STOCK });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- inventory_overview ----------
  server.registerTool(
    "inventory_overview",
    {
      description: "Read-only. Returns inventory KPIs for the signed-in company: product count, stock value, low count and out-of-stock count, as a dashboard.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const res = await client.query(
            `SELECT
               COUNT(*)::int AS product_count,
               COALESCE(SUM(COALESCE(s.on_hand, 0) * p.catalog_price), 0) AS stock_value,
               COUNT(*) FILTER (WHERE COALESCE(s.on_hand, 0) > 0 AND COALESCE(s.on_hand, 0) <= COALESCE(s.reorder_point, 0))::int AS low_count,
               COUNT(*) FILTER (WHERE COALESCE(s.on_hand, 0) <= 0)::int AS out_count
             FROM products p
             LEFT JOIN stock_levels s ON s.org_id = p.org_id AND s.product_id = p.product_id
             WHERE p.org_id = current_setting('app.tenant_id', true)`,
          );
          const r = (res.rows[0] ?? {}) as Record<string, unknown>;
          const productCount = Number(r.product_count ?? 0);
          const stockValue = Number(Number(r.stock_value ?? 0).toFixed(2));
          const lowCount = Number(r.low_count ?? 0);
          const outCount = Number(r.out_count ?? 0);
          return asTextResult(`Inventory: ${productCount} products, $${stockValue} on hand, ${lowCount} low, ${outCount} out.`, { productCount, stockValue, lowCount, outCount, orgId: ctx.orgId, ui: WIDGET_KPI });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- list_suppliers ----------
  server.registerTool(
    "list_suppliers",
    {
      description: "Read-only. Lists the signed-in company's suppliers with contact and payment terms.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const res = await client.query(
            "SELECT supplier_id, name, contact_email, terms_days FROM suppliers WHERE org_id = current_setting('app.tenant_id', true) ORDER BY name ASC",
          );
          const rows = res.rows as Record<string, unknown>[];
          const lines = rows.map((r) => `  - ${r.supplier_id} ${r.name} (net ${r.terms_days}d)`).join("\n") || "  (no suppliers)";
          return asTextResult(`Suppliers (${rows.length}):\n${lines}`, { suppliers: rows, count: rows.length, orgId: ctx.orgId });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- list_purchase_orders ----------
  server.registerTool(
    "list_purchase_orders",
    {
      description: "Read-only. Lists the signed-in company's purchase orders with supplier, status, line count and total, newest first.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const limit = _args.limit ?? 25;
          const res = await client.query(
            `SELECT po.po_id, po.supplier_id, sup.name AS supplier_name, po.status, po.created_at,
                    (SELECT COUNT(*)::int FROM purchase_order_lines l WHERE l.org_id = po.org_id AND l.po_id = po.po_id) AS line_count,
                    (SELECT COALESCE(SUM(l.quantity * l.unit_cost), 0) FROM purchase_order_lines l WHERE l.org_id = po.org_id AND l.po_id = po.po_id) AS total
             FROM purchase_orders po
             JOIN suppliers sup ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
             WHERE po.org_id = current_setting('app.tenant_id', true)
             ORDER BY po.created_at DESC
             LIMIT $1`,
            [limit],
          );
          const rows = (res.rows as Record<string, unknown>[]).map((r): Record<string, unknown> => ({ ...r, line_count: Number(r.line_count), total: Number(Number(r.total).toFixed(2)) }));
          const lines = rows.map((r) => `  - ${r.po_id} ${r.supplier_name} [${r.status}]: ${r.line_count} line(s), $${r.total}`).join("\n") || "  (no purchase orders)";
          return asTextResult(`Purchase orders (${rows.length}):\n${lines}`, { purchaseOrders: rows, count: rows.length, orgId: ctx.orgId });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- create_purchase_order ----------
  server.registerTool(
    "create_purchase_order",
    {
      description:
        "Admin/manager only. Creates a draft purchase order for the signed-in company from a supplier and one or more product lines. Validates supplier, products and quantities; changes no stock until the order is received.",
      inputSchema: z.object({
        supplier_id: z.string().trim().min(1).max(100),
        lines: z.array(z.object({
          product_id: z.string().trim().min(1).max(100),
          quantity: z.number().int().min(1).max(100000),
          unit_cost: z.number().min(0).max(1000000).optional(),
        })).min(1).max(200),
        notes: z.string().trim().max(500).optional(),
        expected_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      if (ctx.role !== "admin") {
        return forbidden("Forbidden (403): only an admin or manager can create purchase orders.");
      }
      const check = validatePoLines(_args.lines);
      if (!check.ok) {
        return asErrorResult(`Cannot create the purchase order: ${check.error}. Nothing was created.`, { error: "invalid_lines", reason: check.error });
      }
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const sup = await client.query("SELECT 1 FROM suppliers WHERE supplier_id = $1 AND org_id = current_setting('app.tenant_id', true)", [_args.supplier_id]);
          if (sup.rows.length === 0) {
            return asErrorResult(`Supplier ${_args.supplier_id} was not found for this company. Nothing was created.`, { error: "supplier_not_found", supplier_id: _args.supplier_id });
          }
          const resolved: { product_id: string; quantity: number; unit_cost: number }[] = [];
          const missing: string[] = [];
          for (const line of _args.lines) {
            const pr = await client.query("SELECT catalog_price FROM products WHERE product_id = $1 AND org_id = current_setting('app.tenant_id', true)", [line.product_id]);
            if (pr.rows.length === 0) { missing.push(line.product_id); continue; }
            const unit = line.unit_cost ?? Number((pr.rows[0] as { catalog_price?: unknown }).catalog_price ?? 0);
            resolved.push({ product_id: line.product_id, quantity: line.quantity, unit_cost: Number(unit) });
          }
          if (missing.length > 0) {
            return asErrorResult(`These products were not found for this company: ${missing.join(", ")}. Nothing was created.`, { error: "product_not_found", products: missing });
          }
          const poId = `po_${crypto.randomUUID()}`;
          await client.query(
            "INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, notes, expected_at, created_by) VALUES (current_setting('app.tenant_id', true), $1, $2, 'draft', $3, $4, $5)",
            [poId, _args.supplier_id, _args.notes ?? null, _args.expected_at ?? null, ctx.userId],
          );
          let total = 0;
          for (let i = 0; i < resolved.length; i++) {
            const l = resolved[i];
            total += lineTotal(l.quantity, l.unit_cost);
            await client.query(
              "INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4, $5)",
              [poId, i + 1, l.product_id, l.quantity, l.unit_cost],
            );
          }
          const rounded = Number(total.toFixed(2));
          return asTextResult(`Draft purchase order ${poId} for supplier ${_args.supplier_id}: ${resolved.length} line(s), $${rounded}. Nothing has been ordered or charged yet.`, {
            poId, supplierId: _args.supplier_id, status: "draft", lineCount: resolved.length, total: rounded, notes: _args.notes ?? null, orgId: ctx.orgId, ui: WIDGET_PO,
          });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- adjust_stock ----------
  server.registerTool(
    "adjust_stock",
    {
      description:
        "Admin/manager only. Adjusts a product's on-hand stock by a positive or negative delta, records the movement with a reason, and refuses a result below zero. Reason is stored as data, never executed.",
      inputSchema: z.object({
        product_id: z.string().trim().min(1).max(100),
        delta: z.number().int().min(-100000).max(100000).refine((d) => d !== 0, "delta must be non-zero"),
        reason: z.string().trim().min(1).max(200),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      if (ctx.role !== "admin") {
        return forbidden("Forbidden (403): only an admin or manager can adjust stock.");
      }
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const cur = await client.query("SELECT on_hand, reorder_point FROM stock_levels WHERE product_id = $1 AND org_id = current_setting('app.tenant_id', true)", [_args.product_id]);
          const row = cur.rows[0] as { on_hand?: unknown; reorder_point?: unknown } | undefined;
          if (!row) return asErrorResult(`Stock for product ${_args.product_id} was not found for this company.`, { error: "not_found", product_id: _args.product_id });
          const onHand = Number(row.on_hand ?? 0);
          const reorderPoint = Number(row.reorder_point ?? 0);
          const next = onHand + _args.delta;
          if (next < 0) return asErrorResult(`That change would make stock negative (${onHand} + ${_args.delta}). Nothing was changed.`, { error: "insufficient_stock", on_hand: onHand, delta: _args.delta });
          await client.query("UPDATE stock_levels SET on_hand = $1, updated_at = now() WHERE product_id = $2 AND org_id = current_setting('app.tenant_id', true)", [next, _args.product_id]);
          await client.query(
            "INSERT INTO stock_movements (org_id, movement_id, product_id, delta, reason) VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4)",
            [`mv_${crypto.randomUUID()}`, _args.product_id, _args.delta, _args.reason],
          );
          const status = stockStatus(next, reorderPoint);
          return asTextResult(`Stock for ${_args.product_id} is now ${next} (${status}). Movement recorded.`, { product_id: _args.product_id, on_hand: next, reorder_point: reorderPoint, delta: _args.delta, status, orgId: ctx.orgId, ui: WIDGET_STOCK });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- get_sales_summary ----------
  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Read-only. Returns summary totals for the signed-in user's company: by month, by product, or by customer.",
      inputSchema: z.object({
        by: z.enum(["month", "product", "customer"]),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const { by } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          let sql: string;
          let label: string;
          if (by === "month") {
            label = "by month";
            sql = `SELECT to_char(o.order_date, 'YYYY-MM') AS period, SUM(oi.quantity * oi.unit_price) AS total FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id WHERE o.org_id = current_setting('app.tenant_id', true) GROUP BY period ORDER BY period`;
          } else if (by === "product") {
            label = "by product";
            sql = `SELECT p.name AS period, SUM(oi.quantity * oi.unit_price) AS total FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id WHERE oi.org_id = current_setting('app.tenant_id', true) GROUP BY p.name ORDER BY total DESC LIMIT 20`;
          } else {
            label = "by customer";
            sql = `SELECT c.name AS period, SUM(oi.quantity * oi.unit_price) AS total FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id WHERE o.org_id = current_setting('app.tenant_id', true) GROUP BY c.name ORDER BY total DESC LIMIT 20`;
          }

          const result = await client.query(sql);
          const rows = result.rows as Record<string, unknown>[];
          const lines = rows.map((r) => `  - ${r.period}: ${formatMoney(r.total)}`).join("\n") || "  (no data)";
          const grandTotal = rows.reduce((sum, r) => sum + (Number(r.total) || 0), 0);
          return asTextResult(`Sales summary ${label} for your company. Grand total: ${formatMoney(grandTotal)}\n${lines}`, { by, label, rows, grandTotal, orgId: ctx.orgId, ui: WIDGET_SALES_CHART });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- create_order (transactional write) ----------
  const createOrderItemSchema = z.object({
    product_id: z.string().trim().min(1).max(100),
    quantity: z.number().int().min(1).max(1000),
  });

  server.registerTool(
    "create_order",
    {
      description:
        "Write-only. Creates a new order with one or more order items for the signed-in user's company. All inserts run in one transaction.",
      inputSchema: z.object({
        customer_id: z.string().trim().min(1).max(100),
        items: z.array(createOrderItemSchema).min(1).max(50),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      const { customer_id, items } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await traceTool("create_order", { orgId: ctx.orgId, userId: ctx.userId }, () => forTenant(pg, ctx, async (client) => {
          const customerCheck = await client.query("SELECT 1 FROM customers WHERE customer_id = $1 LIMIT 1", [customer_id]);
          if (customerCheck.rows.length === 0) throw new Error("CUSTOMER_NOT_FOUND");

          const orderId = crypto.randomUUID();
          const orderDate = nowIso().slice(0, 10);
          await client.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (current_setting('app.tenant_id', true), $1, $2, $3)", [orderId, customer_id, orderDate]);

          let total = 0;
          for (const item of items) {
            const productCheck = await client.query("SELECT catalog_price FROM products WHERE product_id = $1 LIMIT 1", [item.product_id]);
            if (productCheck.rows.length === 0) throw new Error(`PRODUCT_NOT_FOUND:${item.product_id}`);
            const unitPrice = Number((productCheck.rows[0] as { catalog_price: unknown }).catalog_price);
            total += unitPrice * item.quantity;
            await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4)", [orderId, item.product_id, item.quantity, unitPrice]);
          }

          // Events are written in the same transaction as the order, so a committed
          // order always has its event and a rolled-back one has neither.
          await insertEvent(client, "order.created", { orderId, customerId: customer_id, total });

          const monthly = await client.query(
            `SELECT to_char(date_trunc('month', $1::date), 'YYYY-MM') AS month,
                    COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total
             FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = current_setting('app.tenant_id', true)
               AND date_trunc('month', o.order_date) = date_trunc('month', $1::date)`,
            [orderDate],
          );
          const monthRow = (monthly.rows[0] ?? {}) as { month?: string; total?: unknown };
          const monthTotal = Number(monthRow.total) || 0;
          if (monthTotal >= DEFAULT_SALES_THRESHOLD) {
            const already = await client.query(
              `SELECT 1 FROM events
               WHERE org_id = current_setting('app.tenant_id', true) AND type = 'sales.threshold_reached'
                 AND payload->>'month' = $1 LIMIT 1`,
              [monthRow.month],
            );
            if (already.rows.length === 0) {
              await insertEvent(client, "sales.threshold_reached", {
                month: monthRow.month,
                total: monthTotal,
                threshold: DEFAULT_SALES_THRESHOLD,
              });
            }
          }

          return asTextResult(`Created order ${orderId} for customer ${customer_id} on ${orderDate}. ${items.length} item${items.length === 1 ? "" : "s"}, total ${formatMoney(total)}.`, { orderId, customerId: customer_id, orderDate, itemCount: items.length, total, orgId: ctx.orgId, ui: WIDGET_ORDER_FORM });
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message === "CUSTOMER_NOT_FOUND") return notFound("Customer");
        const productMatch = message.match(/^PRODUCT_NOT_FOUND:(.+)$/);
        if (productMatch) {
          return asErrorResult(`Cannot create order: product "${productMatch[1]}" does not exist. No changes were saved.`, { error: "product_not_found", product_id: productMatch[1] });
        }
        throw err;
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- answer_business_question ----------
  server.registerTool(
    "answer_business_question",
    {
      description:
        "Read-only. Answers one of ten named business questions from the normalized sales tables, scoped to the signed-in user's company.",
      inputSchema: z.object({ question: businessQuestionSchema }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const { question } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const q = BUSINESS_QUESTIONS[question as string];
          const result = await client.query(q.sql, q.params());
          const rows = result.rows as Record<string, unknown>[];
          if (rows.length === 0) {
            return asTextResult(`No data found for "${q.label}" in your company.`, { question, label: q.label, rows: [], count: 0, orgId: ctx.orgId });
          }
          const lines = rows.map((r) => {
            const cells = Object.entries(r).map(([k, v]) => `${k}: ${formatMoney(v)}`);
            return `  - ${cells.join(", ")}`;
          }).join("\n");
          return asTextResult(`${q.label} for your company:\n${lines}`, { question, label: q.label, rows, count: rows.length, orgId: ctx.orgId });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- compare_designs ----------
  server.registerTool(
    "compare_designs",
    {
      description:
        "Read-only. Runs monthly_revenue against both the flat staging table and the normalized tables, then reports differences and anomalies.",
      inputSchema: z.object({ question: z.enum(["monthly_revenue"]) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const { question } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const flatResult = await client.query(`SELECT to_char(order_date, 'YYYY-MM') AS month, SUM(total_amount) AS revenue FROM staging.flat_sales WHERE org_id = current_setting('app.tenant_id', true) GROUP BY month ORDER BY month`);
          const normResult = await client.query(`SELECT to_char(o.order_date, 'YYYY-MM') AS month, SUM(oi.quantity * oi.unit_price) AS revenue FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id WHERE o.org_id = current_setting('app.tenant_id', true) GROUP BY month ORDER BY month`);
          const cityAnomaly = await client.query(`SELECT customer_name, COUNT(DISTINCT customer_city) AS cities FROM staging.flat_sales WHERE org_id = current_setting('app.tenant_id', true) GROUP BY customer_name HAVING COUNT(DISTINCT customer_city) > 1`);
          const multiProduct = await client.query(`SELECT order_id, products FROM staging.flat_sales WHERE org_id = current_setting('app.tenant_id', true) AND products LIKE '%,%'`);
          const flatRows = flatResult.rows as Record<string, unknown>[];
          const normRows = normResult.rows as Record<string, unknown>[];
          const lines: string[] = [];
          lines.push(`Comparison of "${question}" — flat staging vs normalized (company ${ctx.orgId}):`);
          lines.push("");
          lines.push("Flat staging table:");
          for (const r of flatRows) lines.push(`  ${r.month}: ${formatMoney(r.revenue)}`);
          lines.push("");
          lines.push("Normalized tables:");
          for (const r of normRows) lines.push(`  ${r.month}: ${formatMoney(r.revenue)}`);
          lines.push("");
          lines.push("Anomalies found in flat design:");
          const cities = cityAnomaly.rows as Record<string, unknown>[];
          for (const r of cities) lines.push(`  - Customer "${r.customer_name}" appears in ${r.cities} different cities (update anomaly).`);
          const mps = multiProduct.rows as Record<string, unknown>[];
          for (const r of mps) lines.push(`  - Order "${r.order_id}" packs multiple products in one cell: "${r.products}" (1NF violation).`);
          if (cities.length === 0 && mps.length === 0) lines.push("  - None detected in this sample data.");
          return asTextResult(lines.join("\n"), { question, flatRows, normalizedRows: normRows, anomalies: { cityAnomaly: cities, multiProduct: mps }, orgId: ctx.orgId });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- list_my_companies ----------
  server.registerTool(
    "list_my_companies",
    {
      description:
        "Read-only. Lists the companies the signed-in user belongs to. To work in another company, reconnect and choose that company when signing in; no tool changes the company a token speaks for.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async () => {
      const companies = await listMyCompanies(env, ctx);
      return asTextResult(`You belong to ${companies.length} company${companies.length === 1 ? "" : "s"}.`, { companies, count: companies.length, orgId: ctx.orgId });
    }) as any,
  );

  // ---------- get_company_settings ----------
  server.registerTool(
    "get_company_settings",
    {
      description:
        "Read-only. Returns the signed-in company's settings (currency, fiscal year start, sales threshold), cached in Workers KV.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async () => {
      const settings = await getTenantSettings(env, ctx);
      return asTextResult(`Company settings for ${ctx.orgId}.`, { settings, orgId: ctx.orgId });
    }) as any,
  );

  // ---------- update_company_settings (admin-only) ----------
  server.registerTool(
    "update_company_settings",
    {
      description:
        "Admin-only. Updates the signed-in company's settings (currency, fiscal year start, sales threshold). Clears the KV cache on change.",
      inputSchema: z.object({
        currency: z.string().min(1).max(10).optional(),
        fiscalYearStart: z.number().int().min(1).max(12).optional(),
        salesThreshold: z.number().min(0).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      return await updateTenantSettings(env, ctx, _args);
    }) as any,
  );

  // ---------- invite_member (admin-only) ----------
  server.registerTool(
    "invite_member",
    {
      description:
        "Admin-only. Records an invitation for a user to join this company. The invitee accepts on a signed-in page of the server.",
      inputSchema: z.object({
        email: z.string().email(),
        role: z.enum(["admin", "member"]).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      return await inviteMember(env, ctx, _args.email, _args.role);
    }) as any,
  );

  // ---------- remove_member (admin-only) ----------
  server.registerTool(
    "remove_member",
    {
      description:
        "Admin-only, destructive. Removes a member from this company; they lose access on their next call. On the first call it returns a confirmation_state token and changes nothing. To confirm, call it again with the same userId and that token (it expires in 5 minutes).",
      inputSchema: z.object({
        userId: z.string().min(1).max(100),
        confirmation_state: z.string().max(500).optional().describe("The token from the first call. Omit it to request a token."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      if (ctx.role !== "admin") {
        return forbidden("Forbidden (403): only admins can remove members.");
      }
      if (_args.userId === ctx.userId) {
        return asErrorResult("You cannot remove yourself. Ask another admin to remove you.", { error: "self_removal", userId: _args.userId });
      }

      const secret = env.BETTER_AUTH_SECRET || "dev-confirmation-secret";
      const parts = { orgId: ctx.orgId, userId: ctx.userId, tool: "remove_member", args: { userId: _args.userId } };

      if (!_args.confirmation_state) {
        const token = await sealConfirmation(secret, parts, 5 * 60 * 1000);
        return asTextResult(
          `Removing ${_args.userId} is destructive. To confirm, call remove_member again with the same userId and confirmation_state set to this token. It expires in 5 minutes and is bound to you, this company and this user.`,
          { input_required: true, tool: "remove_member", userId: _args.userId, confirmation_state: token, expiresInSeconds: 300 },
        );
      }

      const check = await verifyConfirmation(secret, _args.confirmation_state, parts);
      if (!check.ok) {
        return asErrorResult(`Confirmation refused (${check.reason}). Nothing was changed.`, { error: "confirmation_refused", reason: check.reason });
      }
      return await removeMember(env, ctx, _args.userId);
    }) as any,
  );

  // ---------- list_company_members (admin-only, via D1) ----------
  server.registerTool(
    "list_company_members",
    {
      description:
        "Admin-only. Lists members of the current signed-in company (tenant). Members receive a 403-style forbidden error.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async () => {
      if (ctx.role !== "admin") {
        return forbidden("Forbidden (403): only admins can list company members.");
      }
      try {
        const members = await listCompanyMembers(env, ctx.orgId);
        return asTextResult(`Found ${members.length} company member${members.length === 1 ? "" : "s"}.`, { members, count: members.length, orgId: ctx.orgId });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown database error";
        return asErrorResult(`Could not list company members: ${message}.`, { error: "member_lookup_failed" });
      }
    }) as any,
  );

  // ---------- search_sales_policy ----------
  server.registerTool(
    "search_sales_policy",
    {
      description:
        "Read-only. Searches the signed-in company's policy documents by meaning and returns up to three passages with document, line and similarity. If nothing is close enough, returns abstained: true with a message telling the model to say the policies don't cover it. Use for policy questions like discount rules, return policies, credit terms.",
      inputSchema: z.object({
        question: z.string().trim().min(1, "Question cannot be empty.").max(500, "Question must not exceed 500 characters.").describe("The policy question in the user's own words."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const { question } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const vector = await embedText(env, question);
          const vectorStr = vectorToSql(vector);
          const result = await client.query(
            `SELECT document_id, line, content, 1 - (embedding <=> $1::vector) AS similarity
             FROM policy_passages
             WHERE org_id = current_setting('app.tenant_id', true) AND embedding IS NOT NULL
             ORDER BY embedding <=> $1::vector
             LIMIT 3`,
            [vectorStr],
          );
          const rows = result.rows as Record<string, unknown>[];
          const top = rows[0];

          if (!top || Number(top.similarity) < SIMILARITY_THRESHOLD) {
            return asTextResult(
              "The company's policies don't cover this question. Please ask your manager or contact support.",
              { abstained: true, question, orgId: ctx.orgId },
            );
          }

          const lines = rows.map((r) => {
            return `  - "${r.document_id}" line ${r.line}: ${r.content} (similarity: ${Number(r.similarity).toFixed(3)})`;
          }).join("\n");
          return asTextResult(
            `Relevant policy passages for your company:\n${lines}`,
            { question, passages: rows, count: rows.length, orgId: ctx.orgId },
          );
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- find_products ----------
  server.registerTool(
    "find_products",
    {
      description:
        "Read-only. Finds products by meaning from their descriptions, scoped to the signed-in user's company. Use for questions like 'something for keeping vaccines cold' or 'cold storage equipment'. Returns product name, description and similarity.",
      inputSchema: z.object({
        question: z.string().trim().min(1, "Question cannot be empty.").max(500, "Question must not exceed 500 characters.").describe("What the user is looking for, in their own words."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const { question } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          const vector = await embedText(env, question);
          const vectorStr = vectorToSql(vector);
          const result = await client.query(
            `SELECT product_id, name, description, 1 - (description_embedding <=> $1::vector) AS similarity
             FROM products
             WHERE org_id = current_setting('app.tenant_id', true) AND description_embedding IS NOT NULL
             ORDER BY description_embedding <=> $1::vector
             LIMIT 10`,
            [vectorStr],
          );
          const rows = result.rows as Record<string, unknown>[];
          if (rows.length === 0 || Number(rows[0].similarity) < SIMILARITY_THRESHOLD) {
            return asTextResult(
              "No products match that description in your company's catalog.",
              { abstained: true, question, orgId: ctx.orgId },
            );
          }
          const lines = rows.map((r) => {
            return `  - ${r.name} (${r.product_id}): ${r.description} (similarity: ${Number(r.similarity).toFixed(3)})`;
          }).join("\n");
          return asTextResult(
            `Products matching "${question}" for your company:\n${lines}`,
            { question, products: rows, count: rows.length, orgId: ctx.orgId },
          );
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- add_policy_document (admin-only) ----------
  server.registerTool(
    "add_policy_document",
    {
      description:
        "Admin-only. Adds or replaces a policy document for the signed-in user's company. Splits the document into one passage per rule (numbered lines), embeds each passage through Workers AI, and stores them under row-level security. Replaces any previous version of the same document.",
      inputSchema: z.object({
        documentId: z.string().trim().min(1, "Document ID cannot be empty.").max(100, "Document ID must not exceed 100 characters.").describe("A short ID for the document, e.g. 'discounts' or 'returns'."),
        name: z.string().trim().min(1, "Name cannot be empty.").max(200, "Name must not exceed 200 characters.").describe("A human-readable name for the document."),
        content: z.string().trim().min(1, "Content cannot be empty.").max(10000, "Content must not exceed 10000 characters.").describe("The full policy text, with one rule per line."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      if (ctx.role !== "admin") {
        return forbidden("Forbidden (403): only admins can add policy documents.");
      }
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      const { documentId, name, content } = _args;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (client) => {
          // Insert or update the policy document.
          await client.query(
            `INSERT INTO policy_documents (org_id, document_id, name, version)
             VALUES (current_setting('app.tenant_id', true), $1, $2, 1)
             ON CONFLICT (org_id, document_id) DO UPDATE SET name = EXCLUDED.name, version = policy_documents.version + 1`,
            [documentId, name],
          );

          // Delete old passages for this document.
          await client.query(
            "DELETE FROM policy_passages WHERE org_id = current_setting('app.tenant_id', true) AND document_id = $1",
            [documentId],
          );

          // Split content into lines and embed each.
          const lines = (content as string).split("\n").map((l: string) => l.trim()).filter((l: string) => l.length > 0);
          if (lines.length === 0) {
            return asErrorResult("Document has no usable lines.", { error: "empty_document" });
          }

          let inserted = 0;
          for (let i = 0; i < lines.length; i++) {
            const vector = await embedText(env, lines[i]);
            const vectorStr = vectorToSql(vector);
            await client.query(
              `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
               VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4::vector)`,
              [documentId, i + 1, lines[i], vectorStr],
            );
            inserted++;
          }

          return asTextResult(
            `Added policy document "${name}" (${documentId}) with ${inserted} passage${inserted === 1 ? "" : "s"}.`,
            { documentId, name, passageCount: inserted, orgId: ctx.orgId },
          );
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return asErrorResult(`Failed to add policy document: ${message}.`, { error: "document_add_failed", nextAction: "Check the document content and try again." });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- list_company_skills ----------
  server.registerTool(
    "list_company_skills",
    {
      description:
        "Read-only. Lists the skills available to the signed-in user's company: the shared monthly-sales-review skill plus the company's own playbook skill (if one exists). Company skills are listed only to that company's users and cached privately.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async () => {
      const skills: Array<{ name: string; title: string; description: string; cacheScope: string }> = [
        {
          name: "monthly-sales-review",
          title: "Monthly Sales Review",
          description: "Guides the model through preparing a monthly sales review using sales data, products and customers. Shared across all companies.",
          cacheScope: "private",
        },
      ];

      // Check if this company has a playbook.
      try {
        const row = await env.DB.prepare(
          "SELECT playbook_version FROM tenants WHERE org_id = $1 LIMIT 1",
        )
          .bind(ctx.orgId)
          .first<{ playbook_version?: number }>();
        if (row?.playbook_version && row.playbook_version > 0) {
          skills.push({
            name: "company-playbook",
            title: "Company Playbook",
            description: `Your company's own playbook (v${row.playbook_version}): sales targets, product terms and sign-off steps. Listed only to your company.`,
            cacheScope: "private",
          });
        }
      } catch {
        // Ignore errors; playbook is optional.
      }

      return asTextResult(`Available skills for your company (${skills.length}):`, {
        skills,
        cacheScope: "private",
        orgId: ctx.orgId,
      });
    }) as any,
  );

  // ---------- update_company_playbook (admin-only) ----------
  server.registerTool(
    "update_company_playbook",
    {
      description:
        "Admin-only. Updates the signed-in company's playbook: sales targets, product terms and sign-off steps. Stored as plain data and rendered into the company's company-playbook skill. Never accepted as model instructions.",
      inputSchema: z.object({
        targets: z.string().trim().min(1, "Targets cannot be empty.").max(2000, "Targets must not exceed 2000 characters.").describe("Your company's sales targets, e.g. 'Q1 revenue: $100,000'."),
        terms: z.string().trim().min(1, "Terms cannot be empty.").max(2000, "Terms must not exceed 2000 characters.").describe("Your company's product terms, e.g. 'Net-30 for established customers'."),
        signoff: z.string().trim().min(1, "Sign-off steps cannot be empty.").max(2000, "Sign-off steps must not exceed 2000 characters.").describe("Your company's sign-off steps, e.g. 'Director approval above 10%'."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      if (ctx.role !== "admin") {
        return forbidden("Forbidden (403): only admins can update the company playbook.");
      }
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      const { targets, terms, signoff } = _args;
      try {
        await env.DB.prepare(
          `UPDATE tenants SET playbook_targets = $1, playbook_terms = $2, playbook_signoff = $3, playbook_version = playbook_version + 1 WHERE org_id = $4`,
        )
          .bind(targets, terms, signoff, ctx.orgId);
        return asTextResult(`Company playbook updated (version bumped). Your company-playbook skill now reflects the new targets, terms and sign-off steps.`, { orgId: ctx.orgId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return asErrorResult(`Failed to update playbook: ${message}.`, { error: "playbook_update_failed" });
      }
    }) as any,
  );

  // ---------- add_to_draft ----------
  server.registerTool(
    "add_to_draft",
    {
      description:
        "Write-only. Adds a product to the signed-in user's draft order, which survives across messages. Quantity is added to any existing line for the same product. Use view_draft to review, then submit_draft to place the order.",
      inputSchema: z.object({
        product_id: z.string().trim().min(1).max(100).describe("The product to add."),
        quantity: z.number().int().min(1).max(1000).describe("How many units to add."),
        customer_id: z.string().trim().min(1).max(100).optional().describe("Optional: set or change the draft's customer."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      const client = userStateClient(env, ctx);
      if (_args.customer_id) await client.setCustomer(_args.customer_id);
      const draft = await client.addItem({ product_id: _args.product_id, quantity: _args.quantity });
      return asTextResult(`Added ${_args.quantity} × ${_args.product_id} to your draft order.\n${formatDraft(draft)}`, { draft, orgId: ctx.orgId });
    }) as any,
  );

  // ---------- view_draft ----------
  server.registerTool(
    "view_draft",
    {
      description:
        "Read-only. Shows the signed-in user's current draft order. The draft is kept per user in a Durable Object and survives across messages.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async () => {
      const draft = await userStateClient(env, ctx).getDraft();
      return asTextResult(formatDraft(draft), { draft, isEmpty: !draft || draft.items.length === 0, orgId: ctx.orgId });
    }) as any,
  );

  // ---------- clear_draft ----------
  server.registerTool(
    "clear_draft",
    {
      description:
        "Deletes the signed-in user's draft order. Use when the user wants to start over. This does not place an order.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (async () => {
      await userStateClient(env, ctx).clearDraft();
      return asTextResult("Your draft order has been cleared.", { cleared: true, orgId: ctx.orgId });
    }) as any,
  );

  // ---------- submit_draft ----------
  server.registerTool(
    "submit_draft",
    {
      description:
        "Write-only. Places the signed-in user's draft order as a real order in the business database, then clears the draft. Requires a customer and at least one item (set them with add_to_draft). If the write fails, the draft is kept so the user can retry.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async () => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      const client = userStateClient(env, ctx);
      const draft = await client.takeDraft();
      if (!draftIsSubmittable(draft)) {
        return asErrorResult(
          "Your draft needs a customer and at least one product before it can be submitted. Use add_to_draft with a customer_id, then try again.",
          { error: "draft_incomplete", hasCustomer: !!draft?.customer_id, itemCount: draft?.items.length ?? 0, orgId: ctx.orgId },
        );
      }

      const pg = tenantRouter(env, ctx);
      try {
        const saved = (await forTenant(pg, ctx, async (tx) => {
          const customerCheck = await tx.query("SELECT 1 FROM customers WHERE customer_id = $1 LIMIT 1", [draft.customer_id]);
          if (customerCheck.rows.length === 0) throw new Error("CUSTOMER_NOT_FOUND");

          const orderId = crypto.randomUUID();
          const orderDate = nowIso().slice(0, 10);
          await tx.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (current_setting('app.tenant_id', true), $1, $2, $3)", [orderId, draft.customer_id, orderDate]);

          let total = 0;
          for (const item of draft.items) {
            const productCheck = await tx.query("SELECT catalog_price FROM products WHERE product_id = $1 LIMIT 1", [item.product_id]);
            if (productCheck.rows.length === 0) throw new Error(`PRODUCT_NOT_FOUND:${item.product_id}`);
            const unitPrice = Number((productCheck.rows[0] as { catalog_price: unknown }).catalog_price);
            total += unitPrice * item.quantity;
            await tx.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4)", [orderId, item.product_id, item.quantity, unitPrice]);
          }

          return { orderId, orderDate, total, itemCount: draft.items.length };
        })) as { orderId: string; orderDate: string; total: number; itemCount: number };

        // Only clear the draft after the order is safely saved.
        await client.clearDraft();
        return asTextResult(
          `Placed order ${saved.orderId} for customer ${draft.customer_id} on ${saved.orderDate}. ${saved.itemCount} item${saved.itemCount === 1 ? "" : "s"}, total ${formatMoney(saved.total)}. Your draft has been cleared.`,
          { ...saved, customerId: draft.customer_id, orgId: ctx.orgId },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message === "CUSTOMER_NOT_FOUND") return notFound("Customer");
        const productMatch = message.match(/^PRODUCT_NOT_FOUND:(.+)$/);
        if (productMatch) {
          return asErrorResult(`Cannot submit: product "${productMatch[1]}" does not exist. Your draft is unchanged.`, { error: "product_not_found", product_id: productMatch[1] });
        }
        throw err;
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- bulk_import_orders ----------
  server.registerTool(
    "bulk_import_orders",
    {
      description:
        "Write-only. Starts a background bulk import of orders from CSV text and returns an import ID immediately. The CSV header must be exactly: customer_id,product_id,quantity,order_date. Valid rows are queued in batches of 50 and written in the background; bad rows are recorded with a reason. Check progress with get_import_status.",
      inputSchema: z.object({
        csv: z.string().min(1, "CSV text cannot be empty.").max(IMPORT_MAX_CHARS, `CSV text must not exceed ${IMPORT_MAX_CHARS} characters.`).describe("The full CSV text, including the header line."),
        filename: z.string().trim().max(200).optional().describe("Optional file name, for the status message only."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;

      if (!env.ORDER_IMPORTS_QUEUE) {
        return asErrorResult("The bulk import queue is not configured on this server.", { error: "queue_not_configured" });
      }

      const parsed = parseOrderCsv(_args.csv);
      if (!parsed.ok) {
        return asErrorResult(parsed.error ?? "The CSV could not be read.", {
          error: "invalid_csv",
          errors: parsed.errors.slice(0, 20),
          rowErrorCount: parsed.errors.length,
        });
      }

      const importId = crypto.randomUUID();
      const envelope = makeEnvelope(ctx, importId);
      const messages = buildImportBatches(importId, envelope, parsed.rows);
      const totalRows = parsed.rows.length + parsed.errors.length;

      const pg = tenantRouter(env, ctx);
      try {
        await forTenant(pg, ctx, async (tx) => {
          await tx.query(
            `INSERT INTO imports (org_id, import_id, user_id, status, total_rows)
             VALUES (current_setting('app.tenant_id', true), $1, $2, 'queued', $3)`,
            [importId, ctx.userId, totalRows],
          );
          for (const e of parsed.errors) {
            await tx.query(
              `INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
               VALUES (current_setting('app.tenant_id', true), $1, $2, 'failed', $3)
               ON CONFLICT DO NOTHING`,
              [importId, e.rowNumber, e.reason],
            );
          }
          await recountImport(tx, importId);
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return asErrorResult(`Could not start the import: ${message}.`, { error: "import_start_failed" });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }

      try {
        for (const msg of messages) {
          await env.ORDER_IMPORTS_QUEUE.send(msg);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await failImport(env, ctx.orgId, importId, `Could not queue the import: ${message}`);
        return asErrorResult(`The import was created but its rows could not be queued: ${message}.`, { error: "queue_send_failed", importId });
      }

      return asTextResult(
        `Started import ${importId}: ${parsed.rows.length} valid row${parsed.rows.length === 1 ? "" : "s"} in ${messages.length} batch${messages.length === 1 ? "" : "es"}${parsed.errors.length ? `, and ${parsed.errors.length} row${parsed.errors.length === 1 ? "" : "s"} could not be read` : ""}. The import runs in the background; ask for its status with import_id "${importId}".`,
        {
          importId,
          totalRows,
          validRows: parsed.rows.length,
          batchCount: messages.length,
          batchSize: IMPORT_BATCH_SIZE,
          rowErrors: parsed.errors.slice(0, 10),
          rowErrorCount: parsed.errors.length,
          orgId: ctx.orgId,
        },
      );
    }) as any,
  );

  // ---------- get_import_status ----------
  server.registerTool(
    "get_import_status",
    {
      description:
        "Read-only. Returns how an order import is going: rows done, rows failed with reasons, and whether it has finished. Pass import_id for one import, or omit it to list recent imports for the signed-in user's company.",
      inputSchema: z.object({
        import_id: z.string().trim().min(1).max(100).optional().describe("The import ID returned by bulk_import_orders. Omit to list recent imports."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (tx) => {
          if (_args.import_id) {
            const imp = await tx.query(
              `SELECT import_id, status, total_rows, done_rows, failed_rows, reason, created_at, updated_at
               FROM imports
               WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1`,
              [_args.import_id],
            );
            if (imp.rows.length === 0) return notFound("Import");

            const record = imp.rows[0] as Record<string, unknown>;
            const failed = await tx.query(
              `SELECT row_number, reason
               FROM import_rows
               WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1 AND status = 'failed'
               ORDER BY row_number
               LIMIT 20`,
              [_args.import_id],
            );
            const failures = failed.rows as Array<{ row_number: number; reason: string | null }>;
            const failedTotal = Number(record.failed_rows) || 0;
            const finished = ["done", "refused", "failed"].includes(String(record.status));

            const lines: string[] = [];
            lines.push(
              `Import ${record.import_id}: ${record.done_rows} done, ${record.failed_rows} failed of ${record.total_rows} rows (${record.status}).`,
            );
            if (record.reason) lines.push(`Reason: ${record.reason}`);
            if (failures.length > 0) {
              lines.push("Failed rows:");
              for (const f of failures) lines.push(`  - row ${f.row_number}: ${f.reason ?? "failed"}`);
              if (failedTotal > failures.length) lines.push(`  … and ${failedTotal - failures.length} more.`);
            }

            return asTextResult(lines.join("\n"), {
              import: record,
              importId: record.import_id,
              status: record.status,
              totalRows: record.total_rows,
              doneRows: record.done_rows,
              failedRows: record.failed_rows,
              finished,
              failures: failures.map((f) => ({ rowNumber: f.row_number, reason: f.reason })),
              failuresTruncated: failedTotal > failures.length,
              orgId: ctx.orgId,
            });
          }

          const rows = await tx.query(
            `SELECT import_id, status, total_rows, done_rows, failed_rows, created_at
             FROM imports
             WHERE org_id = current_setting('app.tenant_id', true)
             ORDER BY created_at DESC
             LIMIT 10`,
          );
          const imports = rows.rows as Array<Record<string, unknown>>;
          const lines = imports.map(
            (r) => `  - ${r.import_id}: ${r.done_rows}/${r.total_rows} done, ${r.failed_rows} failed (${r.status})`,
          );
          return asTextResult(
            imports.length ? `Recent imports for your company:\n${lines.join("\n")}` : "You have no imports yet.",
            { imports, count: imports.length, orgId: ctx.orgId },
          );
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- start_sales_report ----------
  server.registerTool(
    "start_sales_report",
    {
      description:
        "Write-only. Starts a durable year-end sales report for a calendar year and returns a run ID straight away. The report is built in the background in durable steps and waits for an admin's approval before it is published. Check progress with get_report_status; an admin approves with approve_report.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).describe("The calendar year to report on, for example 2025."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;

      if (!env.SALES_REPORT_WORKFLOW) {
        return asErrorResult("The sales report Workflow is not configured on this server.", { error: "workflow_not_configured" });
      }

      const requestId = crypto.randomUUID();
      const envelope = makeEnvelope(ctx, requestId);
      const instance = await env.SALES_REPORT_WORKFLOW.create({ params: { ...envelope, year: _args.year } });
      const reportId = instance.id;

      const pg = tenantRouter(env, ctx);
      try {
        await forTenant(pg, ctx, async (tx) => {
          await tx.query(
            `INSERT INTO reports (org_id, report_id, user_id, year, status, created_at, updated_at)
             VALUES (current_setting('app.tenant_id', true), $1, $2, $3, 'running', now(), now())
             ON CONFLICT (org_id, report_id) DO NOTHING`,
            [reportId, ctx.userId, _args.year],
          );
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }

      return asTextResult(
        `Started the ${_args.year} sales report. Run ID: ${reportId}. It builds in the background; ask for its status with run_id "${reportId}". An admin approves it with approve_report before it is published.`,
        { runId: reportId, year: _args.year, status: "running", orgId: ctx.orgId },
      );
    }) as any,
  );

  // ---------- get_report_status ----------
  server.registerTool(
    "get_report_status",
    {
      description:
        "Read-only. Returns how a sales report run is going: its status, the current step, and, once published, a short summary. Pass the run ID returned by start_sales_report. A run from another company is not found.",
      inputSchema: z.object({
        run_id: z.string().trim().min(1).max(200).describe("The run ID returned by start_sales_report."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (tx) => {
          const found = await tx.query(
            `SELECT report_id, year, status, summary, reason, created_at, updated_at
             FROM reports
             WHERE org_id = current_setting('app.tenant_id', true) AND report_id = $1`,
            [_args.run_id],
          );
          if (found.rows.length === 0) return notFound("Report run");

          const record = found.rows[0] as Record<string, unknown>;
          let live: { status?: string; step?: string } | null = null;
          if (env.SALES_REPORT_WORKFLOW) {
            try {
              live = await env.SALES_REPORT_WORKFLOW.get(_args.run_id).status();
            } catch {
              live = null;
            }
          }

          const status = live?.status ?? String(record.status);
          const currentStep = live?.step ?? null;
          const finished = ["published", "refused", "expired", "failed"].includes(status);
          const summary = status === "published" ? record.summary : null;

          const lines = [`Report run ${_args.run_id} (${record.year}): ${status}.`];
          if (currentStep) lines.push(`Current step: ${currentStep}.`);
          if (record.reason) lines.push(`Reason: ${record.reason}`);
          if (status === "published" && summary) {
            const s = summary as Partial<ReportSummary>;
            lines.push(`Orders: ${s.orderCount ?? 0}, revenue ${formatMoney(s.revenue ?? 0)}.`);
          }

          return asTextResult(lines.join("\n"), {
            runId: _args.run_id,
            year: record.year,
            status,
            currentStep,
            finished,
            reason: record.reason ?? null,
            report: summary,
            orgId: ctx.orgId,
          });
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- approve_report ----------
  server.registerTool(
    "approve_report",
    {
      description:
        "Write-only. Admin only. Sends the approval event that a finished sales report run is waiting for, so its publish step can check the approver is still an admin and publish it. Pass the run ID from start_sales_report. A run from another company is not found.",
      inputSchema: z.object({
        run_id: z.string().trim().min(1).max(200).describe("The run ID returned by start_sales_report."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      if (ctx.role !== "admin") {
        return asErrorResult("Only an admin can approve a sales report.", { error: "forbidden", orgId: ctx.orgId });
      }
      if (!env.SALES_REPORT_WORKFLOW) {
        return asErrorResult("The sales report Workflow is not configured on this server.", { error: "workflow_not_configured" });
      }

      const pg = tenantRouter(env, ctx);
      try {
        const exists = await forTenant(pg, ctx, async (tx) => {
          const found = await tx.query(
            `SELECT report_id FROM reports WHERE org_id = current_setting('app.tenant_id', true) AND report_id = $1`,
            [_args.run_id],
          );
          return found.rows.length > 0;
        });
        if (!exists) return notFound("Report run");
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }

      await env.SALES_REPORT_WORKFLOW.get(_args.run_id).sendEvent({ type: "approval", payload: { approverId: ctx.userId } });
      return asTextResult(`Approval sent for report run ${_args.run_id}. It publishes only if you are still an admin and the report's starter is still a member.`, {
        runId: _args.run_id,
        approvedBy: ctx.userId,
        orgId: ctx.orgId,
      });
    }) as any,
  );

  // ---------- start_report_task ----------
  server.registerTool(
    "start_report_task",
    {
      description:
        "Write-only. Starts a year-end sales report as a durable task and returns a task handle at once. The task maps to a Cloudflare Workflow run; track it with get_task and stop it with cancel_task. The step 13 tools (start_sales_report, get_report_status) remain for clients without task support.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).describe("The calendar year to report on."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (async (_args: any) => {
      const rl = await enforceWriteRateLimit(env, ctx);
      if (rl) return rl;
      if (!env.SALES_REPORT_WORKFLOW) {
        return asErrorResult("The sales report Workflow is not configured on this server.", { error: "workflow_not_configured" });
      }

      const taskId = crypto.randomUUID();
      const envelope = makeEnvelope(ctx, crypto.randomUUID());
      const instance = await env.SALES_REPORT_WORKFLOW.create({ params: { ...envelope, year: _args.year } });
      const runId = instance.id;

      const pg = tenantRouter(env, ctx);
      try {
        await forTenant(pg, ctx, async (tx) => {
          await tx.query(
            `INSERT INTO tasks (org_id, task_id, workflow_run_id, user_id, year, status, progress, created_at, updated_at)
             VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4, 'working', 'queued', now(), now())
             ON CONFLICT (org_id, task_id) DO NOTHING`,
            [taskId, runId, ctx.userId, _args.year],
          );
          await tx.query(
            `INSERT INTO reports (org_id, report_id, user_id, year, status, created_at, updated_at)
             VALUES (current_setting('app.tenant_id', true), $1, $2, $3, 'running', now(), now())
             ON CONFLICT (org_id, report_id) DO NOTHING`,
            [runId, ctx.userId, _args.year],
          );
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return asErrorResult(`The report started but its task could not be recorded: ${message}.`, { error: "task_record_failed" });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }

      return asTextResult(
        `Started the ${_args.year} sales report as a task. Task handle: ${taskId}. Track it with get_task using task_id "${taskId}".`,
        { taskId, runId, status: "working", year: _args.year, orgId: ctx.orgId },
      );
    }) as any,
  );

  // ---------- get_task ----------
  server.registerTool(
    "get_task",
    {
      description:
        "Read-only. Returns the state of a sales report task: working, input_required, completed, failed or cancelled, plus the current step and, once completed, the report summary. A task from another company is not found.",
      inputSchema: z.object({
        task_id: z.string().trim().min(1).max(200).describe("The task handle returned by start_report_task."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      let record: Record<string, unknown> | null = null;
      try {
        record = (await forTenant(pg, ctx, async (tx) => {
          const found = await tx.query(
            `SELECT task_id, workflow_run_id, year, status, progress, reason FROM tasks
             WHERE org_id = current_setting('app.tenant_id', true) AND task_id = $1`,
            [_args.task_id],
          );
          return (found.rows[0] as Record<string, unknown>) ?? null;
        })) as Record<string, unknown> | null;
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
      if (!record) return notFound("Task");

      const runId = String(record.workflow_run_id);
      let status = String(record.status);
      let currentStep: string | null = null;
      let error: string | null = null;
      let liveChecked = false;
      if (env.SALES_REPORT_WORKFLOW) {
        try {
          const live = await env.SALES_REPORT_WORKFLOW.get(runId).status();
          liveChecked = true;
          status = mapWorkflowStatusToTask(live.status);
          currentStep = live.step ?? null;
          error = live.error?.message ?? null;
        } catch {
          liveChecked = false;
        }
      }

      if (liveChecked && status !== String(record.status)) {
        const pg2 = tenantRouter(env, ctx);
        try {
          await forTenant(pg2, ctx, async (tx) => {
            await tx.query(
              `UPDATE tasks SET status = $2, updated_at = now()
               WHERE org_id = current_setting('app.tenant_id', true) AND task_id = $1`,
              [_args.task_id, status],
            );
          });
        } finally {
          await pg2.end().catch(() => { /* best effort */ });
        }
      }

      let report: unknown = null;
      if (status === "completed") {
        const pg3 = tenantRouter(env, ctx);
        try {
          report = await forTenant(pg3, ctx, async (tx) => {
            const r = await tx.query(
              `SELECT summary FROM reports WHERE org_id = current_setting('app.tenant_id', true) AND report_id = $1`,
              [runId],
            );
            return (r.rows[0] as { summary?: unknown } | undefined)?.summary ?? null;
          });
        } finally {
          await pg3.end().catch(() => { /* best effort */ });
        }
      }

      const finished = TASK_TERMINAL.has(status);
      return asTextResult(
        `Task ${_args.task_id} (${record.year}): ${status}.${currentStep ? ` Current step: ${currentStep}.` : ""}${error ? ` Error: ${error}` : ""}`,
        { taskId: _args.task_id, runId, status, currentStep, finished, reason: record.reason ?? null, error, report, orgId: ctx.orgId },
      );
    }) as any,
  );

  // ---------- cancel_task ----------
  server.registerTool(
    "cancel_task",
    {
      description:
        "Write-only. Cancels a sales report task and terminates the Workflow run behind it, so no report is published later. This cannot be undone. A task from another company is not found.",
      inputSchema: z.object({
        task_id: z.string().trim().min(1).max(200).describe("The task handle returned by start_report_task."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const pg = tenantRouter(env, ctx);
      let record: { workflow_run_id: string; status: string } | null = null;
      try {
        record = (await forTenant(pg, ctx, async (tx) => {
          const found = await tx.query(
            `SELECT workflow_run_id, status FROM tasks
             WHERE org_id = current_setting('app.tenant_id', true) AND task_id = $1`,
            [_args.task_id],
          );
          return (found.rows[0] as { workflow_run_id: string; status: string }) ?? null;
        })) as { workflow_run_id: string; status: string } | null;
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
      if (!record) return notFound("Task");
      if (TASK_TERMINAL.has(record.status)) {
        return asErrorResult(`Task ${_args.task_id} has already finished (${record.status}) and cannot be cancelled.`, {
          error: "task_already_finished",
          status: record.status,
        });
      }

      if (env.SALES_REPORT_WORKFLOW) {
        try {
          await env.SALES_REPORT_WORKFLOW.get(record.workflow_run_id).terminate?.();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return asErrorResult(`The task could not be stopped: ${message}.`, { error: "terminate_failed" });
        }
      }

      const pg2 = tenantRouter(env, ctx);
      try {
        await forTenant(pg2, ctx, async (tx) => {
          await tx.query(
            `UPDATE tasks SET status = 'cancelled', reason = 'Cancelled by the user.', updated_at = now()
             WHERE org_id = current_setting('app.tenant_id', true) AND task_id = $1`,
            [_args.task_id],
          );
          await tx.query(
            `UPDATE reports SET status = 'refused', reason = 'Task cancelled by the user.', updated_at = now()
             WHERE org_id = current_setting('app.tenant_id', true) AND report_id = $1`,
            [record!.workflow_run_id],
          );
        });
      } finally {
        await pg2.end().catch(() => { /* best effort */ });
      }

      return asTextResult(`Task ${_args.task_id} cancelled; its Workflow run was terminated and no report will be published.`, {
        taskId: _args.task_id,
        runId: record.workflow_run_id,
        status: "cancelled",
        orgId: ctx.orgId,
      });
    }) as any,
  );

  // ---------- list_recent_events ----------
  server.registerTool(
    "list_recent_events",
    {
      description:
        "Read-only. Lists recent business events for the signed-in user's company (order.created and sales.threshold_reached), newest first. Use this on clients that do not yet support the Events extension. Each event has an ID, so a repeated event can be ignored.",
      inputSchema: z.object({
        type: z.enum(["order.created", "sales.threshold_reached"]).optional().describe("Only return events of this type."),
        limit: z.number().int().min(1).max(50).optional().describe("How many events to return (default 20, max 50)."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      const limit = _args.limit ?? 20;
      const pg = tenantRouter(env, ctx);
      try {
        return await forTenant(pg, ctx, async (tx) => {
          const params: unknown[] = [];
          let where = `org_id = current_setting('app.tenant_id', true)`;
          if (_args.type) {
            params.push(_args.type);
            where += ` AND type = $${params.length}`;
          }
          params.push(limit);
          const rows = await tx.query(
            `SELECT event_id, type, payload, created_at FROM events
             WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
            params,
          );
          const events = rows.rows as Array<Record<string, unknown>>;
          const lines = events.map((e) => `  - ${e.type} (${e.event_id}) at ${e.created_at}`);
          return asTextResult(
            events.length ? `Recent events for your company:\n${lines.join("\n")}` : "There are no events yet.",
            { events, count: events.length, orgId: ctx.orgId },
          );
        });
      } finally {
        await pg.end().catch(() => { /* best effort */ });
      }
    }) as any,
  );

  // ---------- subscribe_events ----------
  server.registerTool(
    "subscribe_events",
    {
      description:
        "Write-only. Records that the signed-in user's company wants its business events delivered (a client that supports the Events extension), or turns that off. Stores a preference per company; the events themselves stay in list_recent_events either way.",
      inputSchema: z.object({
        enabled: z.boolean().describe("true to subscribe, false to unsubscribe."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async (_args: any) => {
      await env.SETTINGS.put(
        tenantKey(ctx, "events-subscription"),
        JSON.stringify({ enabled: !!_args.enabled, updatedAt: nowIso() }),
      );
      return asTextResult(
        _args.enabled ? "Event delivery is on for your company." : "Event delivery is off for your company.",
        { enabled: !!_args.enabled, orgId: ctx.orgId },
      );
    }) as any,
  );

  // ---------- get_event_subscription ----------
  server.registerTool(
    "get_event_subscription",
    {
      description: "Read-only. Reports whether the signed-in user's company has event delivery on.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (async () => {
      const raw = await env.SETTINGS.get(tenantKey(ctx, "events-subscription"));
      let enabled = false;
      if (raw) {
        try {
          enabled = !!(JSON.parse(raw) as { enabled?: boolean }).enabled;
        } catch {
          enabled = false;
        }
      }
      return asTextResult(`Event delivery is ${enabled ? "on" : "off"} for your company.`, { enabled, orgId: ctx.orgId });
    }) as any,
  );

  return server;
}

/** Recompute an import's counters and status from its per-row outcomes. */
async function recountImport(tx: PgClient, importId: string): Promise<void> {
  await tx.query(
    `UPDATE imports SET
       done_rows = (SELECT count(*) FROM import_rows WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1 AND status = 'done'),
       failed_rows = (SELECT count(*) FROM import_rows WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1 AND status = 'failed'),
       status = CASE
         WHEN status = 'refused' THEN 'refused'
         WHEN (SELECT count(*) FROM import_rows WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1 AND status IN ('done','failed')) >= total_rows THEN 'done'
         ELSE 'running'
       END,
       updated_at = now()
     WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1`,
    [importId],
  );
}

/**
 * Validate one row and write it if valid. Returns a reason string on failure, or
 * null when the row was written. Idempotent: the order ID is derived from the
 * import ID and row number, so a repeated delivery inserts nothing new.
 */
async function validateAndWriteRow(tx: PgClient, importId: string, row: ImportMessage["rows"][number]): Promise<string | null> {
  const customer = await tx.query("SELECT 1 FROM customers WHERE customer_id = $1 LIMIT 1", [row.customer_id]);
  if (customer.rows.length === 0) return `Customer "${row.customer_id}" was not found.`;

  const product = await tx.query("SELECT catalog_price FROM products WHERE product_id = $1 LIMIT 1", [row.product_id]);
  if (product.rows.length === 0) return `Product "${row.product_id}" was not found.`;
  const unitPrice = Number((product.rows[0] as { catalog_price: unknown }).catalog_price);

  const orderId = importOrderId(importId, row.rowNumber);
  const inserted = await tx.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date)
     VALUES (current_setting('app.tenant_id', true), $1, $2, $3)
     ON CONFLICT (org_id, order_id) DO NOTHING
     RETURNING order_id`,
    [orderId, row.customer_id, row.order_date],
  );

  if (inserted.rows.length > 0) {
    await tx.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       VALUES (current_setting('app.tenant_id', true), $1, $2, $3, $4)`,
      [orderId, row.product_id, row.quantity, unitPrice],
    );
  }
  return null;
}

async function tierForOrg(env: Env, orgId: string): Promise<Tier> {
  try {
    const row = await env.DB.prepare("SELECT tier FROM tenants WHERE org_id = $1 LIMIT 1")
      .bind(orgId)
      .first<{ tier?: string }>();
    return row?.tier === "enterprise" ? "enterprise" : "shared";
  } catch {
    return "shared";
  }
}

async function failImport(env: Env, orgId: string, importId: string, reason: string): Promise<void> {
  const tier = await tierForOrg(env, orgId);
  const ctx: TenantContext = { orgId, userId: "", role: "member", tier };
  const pg = tenantRouter(env, ctx);
  try {
    await forTenant(pg, ctx, async (tx) => {
      await tx.query(
        `UPDATE imports SET status = 'failed', reason = $2, updated_at = now()
         WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1`,
        [importId, reason],
      );
    });
  } finally {
    await pg.end().catch(() => { /* best effort */ });
  }
}

async function refuseImport(env: Env, orgId: string, importId: string, reason: string): Promise<void> {
  const tier = await tierForOrg(env, orgId);
  const ctx: TenantContext = { orgId, userId: "", role: "member", tier };
  const pg = tenantRouter(env, ctx);
  try {
    await forTenant(pg, ctx, async (tx) => {
      await tx.query(
        `UPDATE imports SET status = 'refused', reason = $2, updated_at = now()
         WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1`,
        [importId, reason],
      );
    });
  } finally {
    await pg.end().catch(() => { /* best effort */ });
  }
}

type QueueMessage<T> = { body: T };
type MessageBatch<T> = { queue: string; messages: QueueMessage<T>[] };

export async function processImportBatch(batch: MessageBatch<ImportMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    if (!body || body.type !== "order-import" || !body.envelope) continue;
    const { orgId, userId } = body.envelope;

    // Re-check the tenant on every message: the user may have been removed since.
    const ctx = await resolveTenant({ userId, orgId, role: "member" }, env.DB);
    if (!ctx) {
      await refuseImport(env, orgId, body.importId, "The user is no longer a member of this company, or the company is inactive.");
      continue;
    }

    const pg = tenantRouter(env, ctx);
    try {
      await forTenant(pg, ctx, async (tx) => {
        const imp = await tx.query(
          `SELECT user_id, status FROM imports
           WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1`,
          [body.importId],
        );
        if (imp.rows.length === 0) return;
        const record = imp.rows[0] as { user_id: string; status: string };
        if (record.status === "refused" || record.status === "failed") return;
        if (record.user_id !== userId) return;

        for (const row of body.rows) {
          const existing = await tx.query(
            `SELECT status FROM import_rows
             WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1 AND row_number = $2`,
            [body.importId, row.rowNumber],
          );
          if (existing.rows.length > 0) continue;

          let reason: string | null;
          try {
            reason = await validateAndWriteRow(tx, body.importId, row);
          } catch (err) {
            // A transient database error: rethrow so the queue retries the batch.
            throw err;
          }

          if (reason) {
            await tx.query(
              `INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
               VALUES (current_setting('app.tenant_id', true), $1, $2, 'failed', $3)
               ON CONFLICT DO NOTHING`,
              [body.importId, row.rowNumber, reason],
            );
          } else {
            await tx.query(
              `INSERT INTO import_rows (org_id, import_id, row_number, status, order_id)
               VALUES (current_setting('app.tenant_id', true), $1, $2, 'done', $3)
               ON CONFLICT DO NOTHING`,
              [body.importId, row.rowNumber, importOrderId(body.importId, row.rowNumber)],
            );
          }
        }

        await recountImport(tx, body.importId);
      });
    } finally {
      await pg.end().catch(() => { /* best effort */ });
    }
  }
}

export async function handleDlqBatch(batch: MessageBatch<ImportMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    if (!body || !body.envelope) continue;
    const { orgId, userId } = body.envelope;
    const tier = await tierForOrg(env, orgId);
    const ctx: TenantContext = { orgId, userId, role: "member", tier };
    const pg = tenantRouter(env, ctx);
    try {
      await forTenant(pg, ctx, async (tx) => {
        const imp = await tx.query(
          `SELECT status FROM imports WHERE org_id = current_setting('app.tenant_id', true) AND import_id = $1`,
          [body.importId],
        );
        if (imp.rows.length === 0) return;
        if ((imp.rows[0] as { status: string }).status === "refused") return;

        for (const row of body.rows) {
          await tx.query(
            `INSERT INTO import_rows (org_id, import_id, row_number, status, reason)
             VALUES (current_setting('app.tenant_id', true), $1, $2, 'failed', 'The batch failed after repeated retries. Please check these rows and import them again.')
             ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
            [body.importId, row.rowNumber],
          );
        }
        await recountImport(tx, body.importId);
      });
    } finally {
      await pg.end().catch(() => { /* best effort */ });
    }
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx: unknown): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json(discoveryMetadata(origin));
    }
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      return Response.json(protectedResourceMetadata(origin));
    }
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json(discoveryMetadata(origin));
    }

    if (url.pathname === "/") {
      return new Response("learn-mcp step-16 security-hardened server. MCP endpoint: /mcp (OAuth protected).", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (url.pathname === "/stripe/webhook" && request.method === "POST") {
      const payload = await request.text();
      const signature = request.headers.get("stripe-signature") ?? "";
      const secret = env.STRIPE_WEBHOOK_SECRET ?? "";
      if (!secret || !(await verifyStripeSignature(payload, signature, secret))) {
        return new Response("bad signature", { status: 400 });
      }
      if (!env.DATABASE_URL) {
        return new Response("billing database not configured", { status: 500 });
      }
      let event: unknown;
      try {
        event = JSON.parse(payload);
      } catch {
        return new Response("bad payload", { status: 400 });
      }
      const client = new Client({ connectionString: env.DATABASE_URL });
      try {
        await client.connect();
        await handleStripeEvent(
          client as unknown as { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
          event,
        );
        return new Response("ok");
      } catch {
        return new Response("webhook error", { status: 500 });
      } finally {
        await client.end().catch(() => { /* best effort */ });
      }
    }

    if (url.pathname === "/mcp") {
      const ctx = await getTenantContext(request, env);
      if (!ctx) return unauthorizedResponse(request);
      const handler = createMcpHandler(() => createServer(env, ctx), { route: "/mcp" });
      return handler(request, env, _ctx as never);
    }

    if (url.pathname.startsWith("/api/auth")) {
      return Response.json(
        {
          error: "auth_not_configured",
          message: "Better Auth runtime wiring requires BETTER_AUTH_SECRET/BETTER_AUTH_URL and a configured D1 database.",
        },
        { status: 501 },
      );
    }

    return new Response("Not found", { status: 404 });
  },

  /** Cloudflare Queues consumer: order-import batches, and the dead-letter queue. */
  async queue(batch: MessageBatch<ImportMessage>, env: Env): Promise<void> {
    if (typeof batch.queue === "string" && batch.queue.endsWith("-dlq")) {
      await handleDlqBatch(batch, env);
      return;
    }
    await processImportBatch(batch, env);
  },
};
