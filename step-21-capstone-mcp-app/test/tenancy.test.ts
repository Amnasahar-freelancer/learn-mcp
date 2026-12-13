// Step 08's cross-tenant suite. Everything here runs real engines:
//   * D1 is stood in for by real SQLite (node:sqlite) with the real D1
//     migrations (drizzle/0000 and 0001), so the member, organization,
//     invitation and tenant_registry queries are executed for real;
//   * Neon is two real Postgres databases (PGlite) with every migration applied,
//     one for the shared tier and one for the enterprise tier, reached through
//     the real MCP handler and the real forTenant, as the connector role.
// The two tiers are told apart by their Hyperdrive connection strings, exactly
// as the Worker tells them apart in production.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import { createMcpHandler } from "agents/mcp/server";
import { createServer, type Env, type TenantContext } from "../src/index.js";
import { bindingForTier } from "../src/db.js";
import { makeEnvelope, resolveTenantContext, tenantKey, tenantObjectName } from "../src/tenant.js";
import { migratedDatabase, pgState, resetPgState } from "./helpers/database.js";
import { makeUserStateNamespace } from "./helpers/user-state.js";
import { TEST_CONFIRMATION_KEY, confirmed } from "./helpers/confirm.js";

// ---------- D1 on real SQLite ----------

function d1FromSqlite(sqlite: DatabaseSync, opts: { failOn?: RegExp } = {}) {
  const make = (sql: string, params: unknown[] = []) => ({
    bind: (...values: unknown[]) => make(sql, values),
    first: async <T>() => {
      if (opts.failOn?.test(sql)) throw new Error("D1 is down");
      return (sqlite.prepare(sql).get(...(params as never[])) as T | undefined) ?? null;
    },
    all: async <T>() => {
      if (opts.failOn?.test(sql)) throw new Error("D1 is down");
      return { results: sqlite.prepare(sql).all(...(params as never[])) as T[] };
    },
    run: async () => {
      if (opts.failOn?.test(sql)) throw new Error("D1 is down");
      const r = sqlite.prepare(sql).run(...(params as never[]));
      return { meta: { changes: Number(r.changes) } };
    },
  });
  return { prepare: (sql: string) => make(sql) };
}

function newSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0000_lame_jubilee.sql", "0001_tenant_registry.sql"]) {
    const sql = readFileSync(fileURLToPath(new URL(`../drizzle/${file}`, import.meta.url)), "utf8");
    for (const statement of sql.split("--> statement-breakpoint")) if (statement.trim()) sqlite.exec(statement);
  }
  return sqlite;
}

// ---------- a tiny Workers KV ----------

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    puts: [] as { key: string; ttl?: number }[],
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      store.set(key, value);
      this.puts.push({ key, ttl: options?.expirationTtl });
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

type ToolResult = { content: { type: string; text: string }[]; structuredContent?: any; isError?: boolean };

async function callTool(env: Env, ctx: TenantContext, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const handler = createMcpHandler(() => createServer(env, ctx), { route: "/mcp" });
  const res = await handler(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: META } }),
    }),
    env,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: ToolResult }).result;
}

// ---------- the fixture: two companies on the shared tier, one enterprise ----------

const SHARED_CS = "postgresql://step08_connector:secret@hyperdrive-shared.local:5432/step10";
const ENT_CS = "postgresql://step08_connector:secret@hyperdrive-ent.local:5432/step10_ent";

const ALPHA = "co-alpha"; // shared
const BETA = "co-beta"; // shared
const MEGA = "co-mega"; // enterprise

async function seedCompany(db: PGlite, orgId: string, marker: string) {
  const q = (text: string, params: unknown[]) => db.query(text, params);
  await q("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, $2)", [orgId, `${marker} Category`]);
  await q("INSERT INTO products (org_id, sku, name, category_id, catalog_price) VALUES ($1, $2, $3, 1, 10.00)", [orgId, `${marker}-SKU`, `${marker} Widget`]);
  await q("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, $2, $3, $4)", [orgId, `${marker} Customer`, `${marker.toLowerCase()}@x.test`, `${marker}ville`]);
  await q("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, $2, 1, '2025-03-03')", [orgId, `${marker}-0001`]);
  await q("INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price) VALUES ($1, $2, $3, 3, 10.00)", [orgId, `${marker}-0001`, `${marker}-SKU`]);
  await q(
    `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, sku, product_name, category, unit_price, quantity, line_total)
     VALUES ($1, $2, '2025-03-03', $3, $4, $5, $6, $7, $8, '10.00', '3', 30.00)`,
    [orgId, `${marker}-0001`, `${marker} Customer`, `${marker.toLowerCase()}@x.test`, `${marker}ville`, `${marker}-SKU`, `${marker} Widget`, `${marker} Category`],
  );
}

let sharedDb: PGlite;
let entDb: PGlite;
let sqlite: DatabaseSync;
let kv: ReturnType<typeof fakeKv>;
let env: Env;

const ctx = (orgId: string, userId: string, role: "admin" | "member", tier: "shared" | "enterprise"): TenantContext => ({ orgId, userId, role, tier });
const ALPHA_ADMIN = ctx(ALPHA, "u-alpha-admin", "admin", "shared");
const ALPHA_MEMBER = ctx(ALPHA, "u-alpha-member", "member", "shared");
const BETA_ADMIN = ctx(BETA, "u-beta-admin", "admin", "shared");
const MEGA_ADMIN = ctx(MEGA, "u-mega-admin", "admin", "enterprise");

beforeAll(async () => {
  sharedDb = await migratedDatabase();
  entDb = await migratedDatabase();
  await seedCompany(sharedDb, ALPHA, "ALPHA");
  await seedCompany(sharedDb, BETA, "BETA");
  await seedCompany(entDb, MEGA, "MEGA");
});

function seedD1(s: DatabaseSync) {
  const now = Date.now();
  const user = (id: string, email: string) => s.prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(id, id, email, now, now);
  const org = (id: string) => s.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)").run(id, id, id, now);
  const member = (id: string, orgId: string, userId: string, role: string) =>
    s.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)").run(id, orgId, userId, role, now);
  user("u-alpha-admin", "admin@alpha.test");
  user("u-alpha-member", "member@alpha.test");
  user("u-beta-admin", "admin@beta.test");
  user("u-mega-admin", "admin@mega.test");
  user("u-traveller", "traveller@x.test");
  org(ALPHA);
  org(BETA);
  org(MEGA);
  member("m1", ALPHA, "u-alpha-admin", "admin");
  member("m2", ALPHA, "u-alpha-member", "member");
  member("m3", BETA, "u-beta-admin", "admin");
  member("m4", MEGA, "u-mega-admin", "admin");
  member("m5", ALPHA, "u-traveller", "member");
  member("m6", BETA, "u-traveller", "member");
  s.prepare("INSERT INTO tenant_registry (org_id, tier) VALUES (?, 'enterprise')").run(MEGA);
}

beforeEach(() => {
  resetPgState(sharedDb);
  pgState.routes = [{ match: "hyperdrive-ent", db: entDb }];
  sqlite = newSqlite();
  seedD1(sqlite);
  kv = fakeKv();
  env = {
    DB: d1FromSqlite(sqlite) as never,
    SETTINGS: kv,
    HYPERDRIVE: { connectionString: SHARED_CS },
    HYPERDRIVE_ENTERPRISE: { connectionString: ENT_CS },
    // Step 11: the per-user UserState objects (rate limit, drafts), fresh per test.
    USER_STATE: makeUserStateNamespace().namespace,
    // Step 16: destructive tools confirm first (test-only key).
    CONFIRMATION_KEY: TEST_CONFIRMATION_KEY,
  };
});

// =====================================================================

describe("the tenant context: one per request, from the verified token and D1", () => {
  const claims = (sub: string, org: string) => ({ sub, org_id: org, email: `${sub}@x.test` });

  it("resolves the company, role and tier; a company with no registry row is shared", async () => {
    expect(await resolveTenantContext(claims("u-alpha-admin", ALPHA), env)).toMatchObject({ orgId: ALPHA, userId: "u-alpha-admin", role: "admin", tier: "shared" });
    expect(await resolveTenantContext(claims("u-alpha-member", ALPHA), env)).toMatchObject({ role: "member", tier: "shared" });
    expect(await resolveTenantContext(claims("u-mega-admin", MEGA), env)).toMatchObject({ orgId: MEGA, tier: "enterprise" });
  });

  it("the role comes from D1, not from the token", async () => {
    const forged = { sub: "u-alpha-member", org_id: ALPHA, role: "admin" };
    expect(await resolveTenantContext(forged, env)).toMatchObject({ role: "member" });
  });

  it("fails closed: wrong company, no company claim, no subject, unknown role", async () => {
    expect(await resolveTenantContext(claims("u-alpha-admin", BETA), env)).toBeNull(); // not a member of BETA
    expect(await resolveTenantContext(claims("u-alpha-admin", MEGA), env)).toBeNull();
    expect(await resolveTenantContext({ sub: "u-alpha-admin" }, env)).toBeNull();
    expect(await resolveTenantContext({ org_id: ALPHA }, env)).toBeNull();
    sqlite.prepare("UPDATE member SET role = 'owner' WHERE id = 'm2'").run();
    expect(await resolveTenantContext(claims("u-alpha-member", ALPHA), env)).toBeNull();
  });

  it("fails closed when D1 is unreachable (membership or tier lookup)", async () => {
    for (const failOn of [/FROM member/, /FROM tenant_registry/]) {
      const broken = { ...env, DB: d1FromSqlite(sqlite, { failOn }) as never };
      expect(await resolveTenantContext(claims("u-alpha-admin", ALPHA), broken), String(failOn)).toBeNull();
    }
  });

  it("a user in two companies gets the company the token names, nothing else", async () => {
    expect(await resolveTenantContext(claims("u-traveller", ALPHA), env)).toMatchObject({ orgId: ALPHA });
    expect(await resolveTenantContext(claims("u-traveller", BETA), env)).toMatchObject({ orgId: BETA });
  });

  it("removal and demotion take effect on the very next call", async () => {
    expect(await resolveTenantContext(claims("u-alpha-member", ALPHA), env)).not.toBeNull();
    sqlite.prepare("UPDATE member SET role = 'admin' WHERE id = 'm2'").run();
    expect(await resolveTenantContext(claims("u-alpha-member", ALPHA), env)).toMatchObject({ role: "admin" });
    sqlite.prepare("UPDATE member SET role = 'member' WHERE id = 'm2'").run();
    expect(await resolveTenantContext(claims("u-alpha-member", ALPHA), env)).toMatchObject({ role: "member" });
    sqlite.prepare("DELETE FROM member WHERE id = 'm2'").run();
    expect(await resolveTenantContext(claims("u-alpha-member", ALPHA), env)).toBeNull();
  });
});

describe("the tenant router: the tier picks the database, tools never know", () => {
  it("picks the binding by tier, with no fallback", () => {
    expect(bindingForTier(env, "shared")?.connectionString).toBe(SHARED_CS);
    expect(bindingForTier(env, "enterprise")?.connectionString).toBe(ENT_CS);
    expect(bindingForTier({ ...env, HYPERDRIVE_ENTERPRISE: undefined }, "enterprise")).toBeUndefined();
  });

  it("a shared company's tool call connects through the shared Hyperdrive, an enterprise one through its own", async () => {
    await callTool(env, ALPHA_ADMIN, "answer_business_question", { question: "sales_summary" });
    expect((pgState.options.at(-1) as { connectionString: string }).connectionString).toBe(SHARED_CS);
    await callTool(env, MEGA_ADMIN, "answer_business_question", { question: "sales_summary" });
    expect((pgState.options.at(-1) as { connectionString: string }).connectionString).toBe(ENT_CS);
  });

  it("an enterprise company is served from its own database, shared companies from theirs", async () => {
    const mega = await callTool(env, MEGA_ADMIN, "list_orders");
    expect(mega.structuredContent.orders.map((o: any) => o.order_number)).toEqual(["MEGA-0001"]);
    const alpha = await callTool(env, ALPHA_ADMIN, "list_orders");
    expect(alpha.structuredContent.orders.map((o: any) => o.order_number)).toEqual(["ALPHA-0001"]);
  });

  it("an enterprise company with no dedicated binding is refused: it is NEVER served from the shared database", async () => {
    pgState.clientsOpened = 0;
    const res = await callTool({ ...env, HYPERDRIVE_ENTERPRISE: undefined }, MEGA_ADMIN, "list_orders");
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe("database_not_configured");
    expect(pgState.clientsOpened).toBe(0);
    // and the shared database contains no MEGA rows to find by accident
    const { rows } = await sharedDb.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [MEGA]);
    expect(rows[0]).toEqual({ n: 0 });
  });

  it("the tier cannot be forged by anything the caller sends: it only comes from the registry", async () => {
    // A shared user asking for the enterprise company's data gets only their own.
    const res = await callTool(env, ALPHA_ADMIN, "answer_business_question", { question: "top_customers" });
    expect(JSON.stringify(res)).not.toMatch(/MEGA|BETA/);
  });

  it("each database holds only its own tier's companies' rows", async () => {
    const s = await sharedDb.query("SELECT DISTINCT org_id FROM orders ORDER BY org_id");
    expect((s.rows as { org_id: string }[]).map((r) => r.org_id)).not.toContain(MEGA);
    // (the migrations seed the same sample 'demo-org' company into every database)
    const e = await entDb.query("SELECT DISTINCT org_id FROM orders WHERE org_id <> 'demo-org' ORDER BY org_id");
    expect((e.rows as { org_id: string }[]).map((r) => r.org_id)).toEqual([MEGA]);
  });
});

describe("every business tool is isolated, on both tiers", () => {
  const readTools: [string, Record<string, unknown>][] = [
    ["list_orders", {}],
    ["get_sales_summary", { group_by: "customer" }],
    ["describe_schema", {}],
    ["answer_business_question", { question: "top_customers" }],
    ["answer_business_question", { question: "top_products" }],
    ["answer_business_question", { question: "monthly_revenue" }],
    ["answer_business_question", { question: "unsold_products" }],
    ["compare_designs", { question: "top_customers" }],
    ["open_order_form", {}],
  ];
  const callers: [string, TenantContext, string[]][] = [
    ["ALPHA", ALPHA_ADMIN, ["BETA", "MEGA"]],
    ["BETA", BETA_ADMIN, ["ALPHA", "MEGA"]],
    ["MEGA", MEGA_ADMIN, ["ALPHA", "BETA"]],
  ];

  for (const [name, caller, others] of callers) {
    it(`${name} never sees another company's data in any read tool`, async () => {
      for (const [tool, args] of readTools) {
        const res = await callTool(env, caller, tool, args);
        const text = JSON.stringify(res);
        for (const other of others) expect(text, `${tool} as ${name}`).not.toContain(other);
        // (describe_schema, monthly revenue and unsold products name no customer or product)
        const namesEntities = tool !== "describe_schema" && !["monthly_revenue", "unsold_products"].includes(String(args.question));
        if (namesEntities) expect(text, `${tool} ${JSON.stringify(args)} as ${name} sees own data`).toContain(name);
      }
    });
  }

  it("create_order writes only into the caller's company, in the caller's database", async () => {
    const before = await entDb.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [MEGA]);
    const res = await callTool(env, MEGA_ADMIN, "create_order", { customer_email: "mega@x.test", items: [{ sku: "MEGA-SKU", quantity: 2 }] });
    expect(res.isError).toBeFalsy();
    const after = await entDb.query("SELECT org_id, count(*)::int AS n FROM orders WHERE org_id <> 'demo-org' GROUP BY org_id");
    expect(after.rows).toEqual([{ org_id: MEGA, n: Number((before.rows[0] as any).n) + 1 }]);
    // nothing landed in the shared database
    const shared = await sharedDb.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [MEGA]);
    expect(shared.rows[0]).toEqual({ n: 0 });
  });

  it("a shared caller cannot order another company's product or customer", async () => {
    const res = await callTool(env, ALPHA_ADMIN, "create_order", { customer_email: "beta@x.test", items: [{ sku: "BETA-SKU", quantity: 1 }] });
    expect(res.isError).toBe(true);
    const { rows } = await sharedDb.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [ALPHA]);
    expect(rows[0]).toEqual({ n: 1 });
  });

  it("each company's playbook reaches only that company, on both tiers (tool, skills/list, skills/get, resources/read)", async () => {
    const send = async (ctx: TenantContext, method: string, params: Record<string, unknown> = {}) => {
      const handler = createMcpHandler(() => createServer(env, ctx), { route: "/mcp" });
      const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method };
      if (typeof params.uri === "string") headers["mcp-name"] = params.uri;
      const res = await handler(
        new Request("https://test.example/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }) }),
        env,
        { waitUntil() {}, passThroughOnException() {} } as never,
      );
      return JSON.stringify(await res.json());
    };
    for (const [name, caller] of callers) {
      const saved = await callTool(env, caller, "update_company_playbook", { sales_targets: `${name}-PLAYBOOK target` });
      expect(saved.isError, name).toBeFalsy();
    }
    for (const [name, caller, others] of callers) {
      const seen = [
        JSON.stringify(await callTool(env, caller, "get_company_playbook")),
        await send(caller, "skills/list"),
        await send(caller, "skills/get", { uri: "skill://company-playbook/SKILL.md" }),
        await send(caller, "resources/read", { uri: "skill://company-playbook/SKILL.md" }),
      ].join("\n");
      expect(seen, name).toContain(`${name}-PLAYBOOK target`);
      for (const other of others) expect(seen, `${name} sees ${other}`).not.toContain(`${other}-PLAYBOOK`);
    }
    // Each playbook is stored in its own tier's database only.
    expect((await entDb.query("SELECT DISTINCT org_id FROM company_playbooks")).rows).toEqual([{ org_id: MEGA }]);
    expect((await sharedDb.query("SELECT org_id FROM company_playbooks ORDER BY org_id")).rows.map((r: any) => r.org_id)).toEqual([ALPHA, BETA].sort());
  });

  it("no tool takes a company, user ID, tier or SQL as input", async () => {
    const handler = createMcpHandler(() => createServer(env, ALPHA_ADMIN), { route: "/mcp" });
    const res = await handler(
      new Request("https://test.example/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const { result } = (await res.json()) as { result: { tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] } };
    expect(result.tools).toHaveLength(44); // step 21 adds the eleven inventory tools; step 20 adds get_my_plan and upgrade_plan; step 19 adds show_dashboard; step 15 adds list_recent_events; step 14 adds generate_sales_report and cancel_report; step 13 adds start_sales_report, get_report_status and approve_report; step 12 adds bulk_import_orders and get_import_status; step 11 adds add_to_draft, view_draft, clear_draft, submit_draft
    for (const tool of result.tools) {
      for (const prop of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(prop, `${tool.name}.${prop}`).not.toMatch(/org|company|tenant|tier|user_?id|sql|query|price|database/i);
      }
    }
  });
});

describe("names built from the company", () => {
  it("KV keys, Durable Object names and envelopes start with the company", () => {
    expect(tenantKey(ALPHA_ADMIN, "settings")).toBe("org:co-alpha:settings");
    expect(tenantKey(ALPHA_ADMIN, "a", "b")).toBe("org:co-alpha:a:b");
    expect(tenantObjectName(ALPHA_ADMIN, "user", "u1")).toBe("org:co-alpha:user:u1");
    expect(makeEnvelope(ALPHA_ADMIN, "req-1")).toEqual({ orgId: ALPHA, userId: "u-alpha-admin", requestId: "req-1" });
  });
});

describe("company settings: D1 is the truth, KV is a 60-second cache under the company's key", () => {
  it("defaults, then reads from the cache, under org:<orgId>:settings only", async () => {
    const first = await callTool(env, ALPHA_ADMIN, "get_company_settings");
    expect(first.structuredContent).toMatchObject({ settings: { currency: "USD", fiscalYearStart: 1, salesThreshold: 0 }, tier: "shared", cached: false });
    const second = await callTool(env, ALPHA_ADMIN, "get_company_settings");
    expect(second.structuredContent.cached).toBe(true);
    expect([...kv.store.keys()]).toEqual(["org:co-alpha:settings"]);
    expect(kv.puts[0]).toEqual({ key: "org:co-alpha:settings", ttl: 60 });
  });

  it("an admin updates settings; the cache is cleared; the other company is untouched", async () => {
    await callTool(env, ALPHA_ADMIN, "get_company_settings");
    await callTool(env, BETA_ADMIN, "get_company_settings");
    const res = await callTool(env, ALPHA_ADMIN, "update_company_settings", { currency: "eur", fiscalYearStart: 4, salesThreshold: 2500 });
    expect(res.isError).toBeFalsy();
    expect(kv.store.has("org:co-alpha:settings")).toBe(false);
    expect(kv.store.has("org:co-beta:settings")).toBe(true);
    const alpha = await callTool(env, ALPHA_ADMIN, "get_company_settings");
    expect(alpha.structuredContent.settings).toEqual({ currency: "EUR", fiscalYearStart: 4, salesThreshold: 2500 });
    const beta = await callTool(env, BETA_ADMIN, "get_company_settings");
    expect(beta.structuredContent.settings).toEqual({ currency: "USD", fiscalYearStart: 1, salesThreshold: 0 });
  });

  it("a member can read but not change settings", async () => {
    const res = await callTool(env, ALPHA_MEMBER, "update_company_settings", { currency: "GBP" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ error: "forbidden", status: 403 });
    expect(sqlite.prepare("SELECT count(*) AS n FROM tenant_registry WHERE org_id = ?").get(ALPHA)).toEqual({ n: 0 });
    expect((await callTool(env, ALPHA_MEMBER, "get_company_settings")).isError).toBeFalsy();
  });

  it("an update can never change the tier, and an enterprise company stays enterprise", async () => {
    await callTool(env, MEGA_ADMIN, "update_company_settings", { currency: "CAD" });
    expect(sqlite.prepare("SELECT tier, currency FROM tenant_registry WHERE org_id = ?").get(MEGA)).toEqual({ tier: "enterprise", currency: "CAD" });
    await callTool(env, ALPHA_ADMIN, "update_company_settings", { currency: "CAD" });
    expect(sqlite.prepare("SELECT tier FROM tenant_registry WHERE org_id = ?").get(ALPHA)).toEqual({ tier: "shared" });
  });

  it("refuses bad values and empty updates", async () => {
    const handler = (args: Record<string, unknown>) => callTool(env, ALPHA_ADMIN, "update_company_settings", args);
    expect((await handler({})).isError).toBe(true);
    for (const bad of [{ fiscalYearStart: 13 }, { fiscalYearStart: 0 }, { salesThreshold: -1 }, { currency: "12" }, { currency: "US$" }]) {
      const res = await handler(bad);
      expect(res.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(sqlite.prepare("SELECT count(*) AS n FROM tenant_registry WHERE org_id = ?").get(ALPHA)).toEqual({ n: 0 });
  });

  it("survives KV being down and D1 failing", async () => {
    const downKv = { get: async () => { throw new Error("kv down"); }, put: async () => { throw new Error("kv down"); }, delete: async () => { throw new Error("kv down"); } };
    const ok = await callTool({ ...env, SETTINGS: downKv }, ALPHA_ADMIN, "get_company_settings");
    expect(ok.isError).toBeFalsy();
    const broken = await callTool({ ...env, DB: d1FromSqlite(sqlite, { failOn: /tenant_registry/ }) as never }, ALPHA_ADMIN, "get_company_settings");
    expect(broken.isError).toBe(true);
    expect(JSON.stringify(broken)).not.toMatch(/D1 is down|SELECT/);
  });
});

describe("companies and members", () => {
  it("list_my_companies shows the caller's own companies only, and marks the current one", async () => {
    const res = await callTool(env, ctx(ALPHA, "u-traveller", "member", "shared"), "list_my_companies");
    expect(res.structuredContent.companies.map((c: any) => [c.id, c.current])).toEqual([[ALPHA, true], [BETA, false]]);
    const solo = await callTool(env, MEGA_ADMIN, "list_my_companies");
    expect(solo.structuredContent.companies.map((c: any) => c.id)).toEqual([MEGA]);
    expect(JSON.stringify(solo)).not.toMatch(/co-alpha|co-beta/);
  });

  it("list_company_members is admin-only and scoped to the company", async () => {
    const forbidden = await callTool(env, ALPHA_MEMBER, "list_company_members");
    expect(forbidden.structuredContent).toMatchObject({ error: "forbidden", status: 403 });
    const ok = await callTool(env, ALPHA_ADMIN, "list_company_members");
    expect(ok.structuredContent.members.map((m: any) => m.email).sort()).toEqual(["admin@alpha.test", "member@alpha.test", "traveller@x.test"]);
    expect(JSON.stringify(ok)).not.toMatch(/beta\.test|mega\.test/);
  });

  it("invite_member: admin only, validated, recorded as a pending invitation, never a membership", async () => {
    const denied = await callTool(env, ALPHA_MEMBER, "invite_member", { email: "new@x.test" });
    expect(denied.structuredContent).toMatchObject({ status: 403 });
    expect((await callTool(env, ALPHA_ADMIN, "invite_member", { email: "not-an-email" })).structuredContent.error).toBe("invalid_email");

    const ok = await callTool(env, ALPHA_ADMIN, "invite_member", { email: " New@X.test ", role: "member" });
    expect(ok.isError).toBeFalsy();
    expect(sqlite.prepare("SELECT organization_id, email, role, status, inviter_id FROM invitation").all()).toEqual([
      { organization_id: ALPHA, email: "new@x.test", role: "member", status: "pending", inviter_id: "u-alpha-admin" },
    ]);
    expect(sqlite.prepare("SELECT count(*) AS n FROM member").get()).toEqual({ n: 6 }); // nobody joined

    expect((await callTool(env, ALPHA_ADMIN, "invite_member", { email: "new@x.test" })).structuredContent.error).toBe("already_invited");
    expect((await callTool(env, ALPHA_ADMIN, "invite_member", { email: "member@alpha.test" })).structuredContent.error).toBe("already_member");
  });

  it("remove_member: admin only, by email, own company only, never yourself", async () => {
    expect((await callTool(env, ALPHA_MEMBER, "remove_member", { email: "traveller@x.test" })).structuredContent).toMatchObject({ status: 403 });
    const removeAs = (args: Record<string, unknown>) => callTool(env, ALPHA_ADMIN, "remove_member", args);
    expect((await confirmed(removeAs, { email: "admin@alpha.test" })).structuredContent.error).toBe("self_removal");
    // admin@beta.test is a member of BETA only: ALPHA's admin cannot touch it
    const cross = await confirmed(removeAs, { email: "admin@beta.test" });
    expect(cross.structuredContent.error).toBe("not_member");
    expect(sqlite.prepare("SELECT count(*) AS n FROM member WHERE organization_id = ?").get(BETA)).toEqual({ n: 2 });

    // removing a person who is in both companies removes them from ALPHA only
    const ok = await confirmed(removeAs, { email: "traveller@x.test" });
    expect(ok.isError).toBeFalsy();
    expect(sqlite.prepare("SELECT organization_id FROM member WHERE user_id = 'u-traveller'").all()).toEqual([{ organization_id: BETA }]);
    // ... and they lose access to ALPHA on their very next call
    expect(await resolveTenantContext({ sub: "u-traveller", org_id: ALPHA }, env)).toBeNull();
    expect(await resolveTenantContext({ sub: "u-traveller", org_id: BETA }, env)).not.toBeNull();
  });

  it("D1 failures return a clean error that leaks nothing", async () => {
    const broken = { ...env, DB: d1FromSqlite(sqlite, { failOn: /member/ }) as never };
    for (const [tool, args] of [["list_my_companies", {}], ["invite_member", { email: "a@b.test" }], ["remove_member", { email: "a@b.test" }]] as const) {
      // remove_member asks to confirm first (step 16); confirm, so the D1 call is reached.
      const res = await confirmed((a) => callTool(broken, ALPHA_ADMIN, tool, a), args as Record<string, unknown>);
      expect(res.isError, tool).toBe(true);
      expect(JSON.stringify(res), tool).not.toMatch(/D1 is down|FROM member/);
    }
  });
});
