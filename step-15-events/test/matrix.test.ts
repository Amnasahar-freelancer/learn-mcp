// The data matrix (book lesson 19.12): act as one company against every
// table and every tool query, and find nothing of another company's. Then
// prove the matrix is worth having by planting bugs it must catch, and one it
// cannot, together with the check of the queries themselves that does.
//
//   Planted bug                                   Caught by
//   1. a policy whose WITH CHECK is true          the data matrix (a cross-company write succeeds)
//   2. a query run outside forTenant              the data matrix (the company's own rows vanish)
//   3. a tool query with no org_id in its WHERE   NOT the data matrix (row-level security hides the
//                                                 other rows), but the query check: the same queries
//                                                 run as a BYPASSRLS role, plus a scan of every
//                                                 statement for its org_id filter
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import type { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type TenantContext as AuthContext } from "../src/index.js";
import { asTextResult, forTenant, ToolError, type Query } from "../src/db.js";
import {
  BUSINESS_QUESTIONS,
  COMPARE_DEFS,
  COMPARE_QUESTIONS,
  companyHasSalesData,
  describeSchema,
  findFlatAnomalies,
  flatRowCount,
  runBusinessQuestion,
} from "../src/sales.js";
import { createOrder, listOrders, orderFormOptions, salesSummary } from "../src/orders.js";
import { POLICY_SEARCH_SQL, PRODUCT_SEARCH_SQL } from "../src/search.js";
import { toVectorLiteral } from "../src/embeddings.js";
import { testEmbed } from "../src/test-embedder.js";
import { CONNECTOR_ROLE, asRole, migratedDatabase, resetPgState } from "./helpers/database.js";

// "A" is the company we act as; "B" is the one whose rows must never appear.
const A = "demo-org";
const B = "acme";
const A_MARKERS = /Alice Chen|Widget A|SO-1\d{3}/;
// (Order numbers, not SKUs: create_order echoes the SKU it was asked for in its "not found" error.)
const B_MARKERS = /Zed Rival|zed@acme|Rival Rocket|Secret Sauce|Metropolis|ACME-000\d|Rival rule|acme-terms/;
// A question vector close to B's policy text, so a leak would rank B's rows first.
const NEAR_B = toVectorLiteral(testEmbed("Rival rule rocket discount for acme customers"));
const v = (text: string) => toVectorLiteral(testEmbed(text));

const ENV = { DB: {}, EMBEDDER: "test", HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local/step10" } } as any;

async function seedCompanyB(db: PGlite) {
  await db.exec(`
    INSERT INTO categories (org_id, category_id, name) VALUES ('acme', 1, 'Secret Sauce');
    INSERT INTO products (org_id, sku, name, category_id, catalog_price) VALUES
      ('acme', 'ACME-1', 'Rival Rocket', 1, 999.00), ('acme', 'ACME-2', 'Rival Rocket Mini', 1, 499.00);
    INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('acme', 1, 'Zed Rival', 'zed@acme.test', 'Metropolis');
    INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ('acme', 'ACME-0001', 1, '2025-05-05'), ('acme', 'ACME-0002', 1, '2025-06-06');
    INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price) VALUES ('acme', 'ACME-0001', 'ACME-1', 2, 999.00), ('acme', 'ACME-0002', 'ACME-1', 1, 899.00);
    INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, sku, product_name, category, unit_price, quantity, line_total)
      VALUES ('acme', 'ACME-0001', '2025-05-05', 'Zed Rival', 'zed@acme.test', 'Metropolis', 'ACME-1', 'Rival Rocket', 'Secret Sauce', '999.00', '2', 1998.00);
    -- Step 08: B's own policies and a described, embedded product.
    INSERT INTO policy_documents (org_id, document_id, version, title) VALUES ('acme', 'acme-terms', 1, 'Rival rule book');
    INSERT INTO policy_passages (org_id, document_id, version, line, content, embedding)
      VALUES ('acme', 'acme-terms', 1, 1, 'Rival rule: acme customers get a rocket discount.', '${v("Rival rule: acme customers get a rocket discount.")}');
    -- Same document name and version as A's, so only the company filter keeps it out.
    INSERT INTO policy_documents (org_id, document_id, version, title) VALUES ('acme', 'discounts', 1, 'Rival rule discounts');
    INSERT INTO policy_passages (org_id, document_id, version, line, content, embedding)
      VALUES ('acme', 'discounts', 1, 1, 'Rival rule rocket discount for acme customers.', '${v("Rival rule rocket discount for acme customers.")}');
    UPDATE products SET description = 'Rival Rocket for acme customers', description_embedding = '${v("Rival Rocket for acme customers")}' WHERE org_id = 'acme';
    -- A's (demo-org) policies and product embeddings, so A has its own rows to find.
    INSERT INTO policy_documents (org_id, document_id, version, title) VALUES ('demo-org', 'discounts', 1, 'Widget A discounts');
    INSERT INTO policy_passages (org_id, document_id, version, line, content, embedding)
      VALUES ('demo-org', 'discounts', 1, 1, 'Widget A may be discounted by up to 10%.', '${v("Widget A may be discounted by up to 10%.")}');
    UPDATE products SET description_embedding = '${v("Widget A storage bin")}' WHERE org_id = 'demo-org';
    -- Step 12: an import of B's, with a recorded row.
    INSERT INTO imports (org_id, import_id, user_id, total_rows, status) VALUES ('acme', 'imp-acacacacacac', 'zed', 2, 'running');
    INSERT INTO import_rows (org_id, import_id, row_number, status, order_number) VALUES ('acme', 'imp-acacacacacac', 2, 'done', 'ACME-0001');
    -- Step 13: a report of B's.
    INSERT INTO sales_reports (org_id, report_id, user_id, year, status) VALUES ('acme', 'rpt-acacacacacac', 'zed', 2025, 'running');
    -- A role that skips row-level security, for the query check only. The
    -- Worker never connects as it.
    CREATE ROLE query_check_bypass NOLOGIN BYPASSRLS;
    GRANT USAGE ON SCHEMA public, staging TO query_check_bypass;
    GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public, staging TO query_check_bypass;
  `);
}

// ---------------------------------------------------------------------------
// Runners: how a matrix entry reaches the database
// ---------------------------------------------------------------------------
type Outcome = { ok: true; value: unknown } | { ok: false; error: Record<string, unknown> };
type Runner = (db: PGlite, orgId: string, access: "read" | "write", fn: (q: Query) => Promise<unknown>) => Promise<Outcome>;
type QueryWrapper = (q: Query) => Query;

/** The real path: forTenant, as the connector role, company set per transaction. */
const viaForTenant: Runner = async (db, orgId, access, fn) => {
  resetPgState(db);
  let value: unknown;
  const auth: AuthContext = { userId: "matrix", orgId, role: "member", tier: "shared" };
  const result = await forTenant(ENV, auth, "matrix", access, async (q) => {
    value = await fn(q);
    return asTextResult("ok", {});
  });
  return result.isError ? { ok: false, error: result.structuredContent } : { ok: true, value };
};

const pgliteQuery = (db: PGlite): Query => (async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows) as Query;

/** PLANTED BUG 2: the same queries as the connector, but outside forTenant (no transaction, no company). */
const outsideForTenant: Runner = async (db, _orgId, _access, fn) =>
  asRole(db, CONNECTOR_ROLE, async () => {
    try {
      return { ok: true, value: await fn(pgliteQuery(db)) };
    } catch (error) {
      return { ok: false, error: error instanceof ToolError ? error.details : { error: String(error) } };
    }
  });

/** The query check: run as a role that BYPASSES row-level security, so only the queries' own filters protect B. */
const asBypassRole: Runner = async (db, _orgId, _access, fn) =>
  asRole(db, "query_check_bypass", async () => {
    await db.exec("BEGIN");
    try {
      return { ok: true, value: await fn(pgliteQuery(db)) };
    } catch (error) {
      return { ok: false, error: error instanceof ToolError ? error.details : { error: String(error) } };
    } finally {
      await db.exec("ROLLBACK"); // the query check never keeps a write
    }
  });

// ---------------------------------------------------------------------------
// Every query behind every tool, as company A
// ---------------------------------------------------------------------------
type Entry = {
  name: string;
  access: "read" | "write";
  run: (q: Query, orgId: string) => Promise<unknown>;
  /** What A must get back: its own data, or a specific error. */
  expect: { own: (v: any) => boolean } | { error: string };
};

const markers = (v: unknown) => A_MARKERS.test(JSON.stringify(v));

const ENTRIES: Entry[] = [
  { name: "list_orders", access: "read", run: (q, o) => listOrders(q, o, { page_size: 50 }), expect: { own: markers } },
  { name: "list_orders by customer", access: "read", run: (q, o) => listOrders(q, o, { customer: "zed", page_size: 50 }), expect: { own: (v) => v.count === 0 } },
  { name: "list_orders by sku", access: "read", run: (q, o) => listOrders(q, o, { sku: "ACME-1", page_size: 50 }), expect: { own: (v) => v.count === 0 } },
  ...(["month", "product", "customer"] as const).map(
    (group_by): Entry => ({
      name: `get_sales_summary by ${group_by}`,
      access: "read",
      run: (q, o) => salesSummary(q, o, { group_by, limit: 50 }),
      expect: { own: (v) => v.totals.orders === 72 },
    }),
  ),
  ...BUSINESS_QUESTIONS.map(
    (question): Entry => ({
      name: `answer_business_question ${question}`,
      access: "read",
      run: (q, o) => runBusinessQuestion(q, o, question, 25),
      expect: { own: (v) => v.rows.length > 0 },
    }),
  ),
  ...COMPARE_QUESTIONS.flatMap((question): Entry[] => [
    { name: `compare_designs ${question} (flat)`, access: "read", run: (q, o) => q(COMPARE_DEFS[question].flatSql, [o]), expect: { own: (v) => v.length > 0 } },
    { name: `compare_designs ${question} (normalized)`, access: "read", run: (q, o) => q(COMPARE_DEFS[question].normalizedSql, [o]), expect: { own: (v) => v.length > 0 } },
  ]),
  { name: "compare_designs anomalies", access: "read", run: findFlatAnomalies, expect: { own: (v) => v.customersInSeveralCities.length === 1 } },
  { name: "flat row count", access: "read", run: flatRowCount, expect: { own: (v) => v === 108 } },
  { name: "has sales data", access: "read", run: companyHasSalesData, expect: { own: (v) => v === true } },
  { name: "open_order_form options", access: "read", run: orderFormOptions, expect: { own: (v) => markers(v) && v.customers.length > 0 && v.products.length > 0 } },
  {
    name: "search_sales_policy (question near B's rule)",
    access: "read",
    run: (q, o) => q(POLICY_SEARCH_SQL, [o, NEAR_B]),
    expect: { own: (rows) => rows.length === 1 && rows[0].document_id === "discounts" },
  },
  {
    name: "find_products (description near B's product)",
    access: "read",
    run: (q, o) => q(PRODUCT_SEARCH_SQL, [o, NEAR_B, 5]),
    expect: { own: (rows) => rows.length === 5 && rows.every((p: any) => !String(p.sku).startsWith("ACME")) },
  },
  {
    name: "describe_schema",
    access: "read",
    run: describeSchema,
    expect: { own: (v) => v.tables.find((t: any) => t.name === "public.orders")?.rowsInYourCompany === 72 },
  },
  {
    name: "create_order for B's customer",
    access: "write",
    run: (q, o) => createOrder(q, o, { customer_email: "zed@acme.test", items: [{ sku: "WID-A", quantity: 1 }] }),
    expect: { error: "customer_not_found" },
  },
  {
    name: "create_order with B's product",
    access: "write",
    run: (q, o) => createOrder(q, o, { customer_email: "alice.chen@example.com", items: [{ sku: "ACME-2", quantity: 1 }] }),
    expect: { error: "product_not_found" },
  },
];

/** Run every entry as A. Returns a list of findings; empty means the matrix passed. */
async function toolMatrix(db: PGlite, runner: Runner, wrap: QueryWrapper = (q) => q): Promise<string[]> {
  const findings: string[] = [];
  for (const entry of ENTRIES) {
    const outcome = await runner(db, A, entry.access, (q) => entry.run(wrap(q), A));
    const seen = JSON.stringify(outcome);
    if (B_MARKERS.test(seen)) findings.push(`${entry.name}: LEAK, saw another company's rows`);
    if ("error" in entry.expect) {
      if (outcome.ok || outcome.error.error !== entry.expect.error) findings.push(`${entry.name}: expected ${entry.expect.error}`);
    } else if (!outcome.ok || !entry.expect.own(outcome.value)) {
      findings.push(`${entry.name}: own rows missing`);
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Every table, read and write, as company A
// ---------------------------------------------------------------------------
const TABLES: { table: string; insertAsB: string }[] = [
  { table: "customers", insertAsB: "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Matrix', 'matrix@b.test', 'X')" },
  { table: "categories", insertAsB: "INSERT INTO categories (org_id, name) VALUES ($1, 'Matrix')" },
  { table: "products", insertAsB: "INSERT INTO products (org_id, sku, name, category_id, catalog_price) VALUES ($1, 'MATRIX-1', 'Matrix', 1, 1)" },
  { table: "orders", insertAsB: "INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, 'MATRIX-1', 1, '2025-01-01')" },
  { table: "order_items", insertAsB: "INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price) VALUES ($1, 'ACME-0002', 'ACME-2', 1, 1)" },
  {
    table: "staging.flat_sales",
    insertAsB: `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, sku, product_name, category, unit_price, quantity, line_total)
                VALUES ($1, 'MATRIX-1', '2025-01-01', 'M', 'm@b.test', 'X', 'MATRIX-1', 'M', 'M', '1', '1', 1)`,
  },
  { table: "staging.order_lines", insertAsB: "INSERT INTO staging.order_lines (org_id) VALUES ($1)" },
  { table: "staging.orders_2nf", insertAsB: "INSERT INTO staging.orders_2nf (org_id) VALUES ($1)" },
  { table: "policy_documents", insertAsB: "INSERT INTO policy_documents (org_id, document_id, version, title) VALUES ($1, 'acme-terms', 2, 'Matrix')" },
  {
    table: "policy_passages",
    insertAsB:
      "INSERT INTO policy_passages (org_id, document_id, version, line, content, embedding) VALUES ($1, 'acme-terms', 1, 2, 'Matrix', array_fill(0.1::real, ARRAY[1024])::vector)",
  },
  // Step 12
  { table: "imports", insertAsB: "INSERT INTO imports (org_id, import_id, user_id, total_rows) VALUES ($1, 'imp-0123456789ab', 'matrix', 1)" },
  { table: "import_rows", insertAsB: "INSERT INTO import_rows (org_id, import_id, row_number, status, reason) VALUES ($1, 'imp-acacacacacac', 3, 'failed', 'matrix')" },
  // Step 13
  { table: "sales_reports", insertAsB: "INSERT INTO sales_reports (org_id, report_id, user_id, year) VALUES ($1, 'rpt-0123456789ab', 'matrix', 2025)" },
];

async function bRowCounts(db: PGlite) {
  const counts: Record<string, number> = {};
  for (const { table } of TABLES) {
    counts[table] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [B])).rows[0].n;
  }
  return counts;
}

async function tableMatrix(db: PGlite, runner: Runner): Promise<string[]> {
  const findings: string[] = [];
  const before = await bRowCounts(db);
  for (const { table, insertAsB } of TABLES) {
    // Read: no row of B's is visible, even when asked for by name.
    const read = await runner(db, A, "read", (q) => q(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [B]));
    if (read.ok && (read.value as any)[0].n !== 0) findings.push(`${table}: read another company's rows`);
    // Write: a row for B is refused.
    const insert = await runner(db, A, "write", (q) => q(insertAsB, [B]));
    if (insert.ok) findings.push(`${table}: wrote a row for another company`);
    // Change or remove B's rows: nothing happens.
    for (const sql of [`UPDATE ${table} SET org_id = org_id WHERE org_id = $1 RETURNING 1`, `DELETE FROM ${table} WHERE org_id = $1 RETURNING 1`]) {
      const change = await runner(db, A, "write", (q) => q(sql, [B]));
      if (change.ok && (change.value as unknown[]).length > 0) findings.push(`${table}: changed another company's rows`);
    }
  }
  const after = await bRowCounts(db);
  for (const { table } of TABLES) {
    if (after[table] !== before[table] && !findings.some((f) => f.startsWith(`${table}:`))) findings.push(`${table}: B's row count changed`);
  }
  return findings;
}

// ---------------------------------------------------------------------------
// The query scan: every business statement must filter on org_id = $1
// ---------------------------------------------------------------------------
const BUSINESS_TABLE = /\b(?:FROM|JOIN|INTO)\s+(?:public\.|staging\.)?(customers|categories|products|orders|order_items|flat_sales|policy_documents|policy_passages)\b/i;

function statementsMissingFilter(statements: string[]): string[] {
  return statements.filter((sql) => {
    if (!BUSINESS_TABLE.test(sql)) return false;
    if (/org_id\s*=\s*\$1\b/.test(sql)) return false;
    // INSERT ... (org_id, ...) VALUES ($1, ...): the company is the first value.
    if (/^\s*INSERT INTO\s+\S+\s*\(\s*org_id\s*,[\s\S]*VALUES\s*\(\s*\$1\s*,/i.test(sql)) return false;
    return true;
  });
}

const recording =
  (log: string[]): QueryWrapper =>
  (q) =>
    (async (sql: string, params?: unknown[]) => {
      log.push(sql);
      return q(sql, params);
    }) as Query;

/** PLANTED BUG 3: list_orders' query loses its org_id filter (as if someone deleted that line). */
const dropListOrdersFilter: QueryWrapper = (q) =>
  (async (sql: string, params?: unknown[]) =>
    q(sql.includes("strpos(lower(c.name)") ? sql.replace("WHERE o.org_id = $1", "WHERE $1::text IS NOT NULL") : sql, params)) as Query;

// ---------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------
let db: PGlite;

beforeAll(async () => {
  db = await migratedDatabase();
  await seedCompanyB(db);
});

describe("data matrix (the real code)", () => {
  it("every tool query, as company A, sees only A's rows and gets the same 'not found' for B's", async () => {
    expect(await toolMatrix(db, viaForTenant)).toEqual([]);
  });

  it("every table, as company A, refuses to read, write, change or delete B's rows", async () => {
    expect(await tableMatrix(db, viaForTenant)).toEqual([]);
  });

  it("every tool, through the MCP handler, as company B, shows nothing of company A", async () => {
    resetPgState(db);
    const auth: AuthContext = { userId: "user-b", orgId: B, role: "admin", tier: "shared" };
    const calls: [string, Record<string, unknown>][] = [
      ["list_orders", { page_size: 50 }],
      ["list_orders", { customer: "alice" }],
      ["list_orders", { sku: "WID-A" }],
      ["get_sales_summary", { group_by: "month" }],
      ["get_sales_summary", { group_by: "product" }],
      ["get_sales_summary", { group_by: "customer" }],
      ["describe_schema", {}],
      ["create_order", { customer_email: "alice.chen@example.com", items: [{ sku: "ACME-1", quantity: 1 }] }],
      ["create_order", { customer_email: "zed@acme.test", items: [{ sku: "WID-A", quantity: 1 }] }],
      ...BUSINESS_QUESTIONS.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 25 }]),
      ...COMPARE_QUESTIONS.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
      ["search_sales_policy", { question: "Widget A discount up to 10%" }],
      ["find_products", { description: "Widget A storage bin", limit: 5 }],
    ];
    for (const [name, args] of calls) {
      const handler = createMcpHandler(() => createServer({ ...ENV, DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }) } }, auth), { route: "/mcp" });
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
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name,
              arguments: args,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": { name: "matrix", version: "1" },
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        }),
        ENV,
        { waitUntil() {}, passThroughOnException() {} } as never,
      );
      const text = await res.text();
      expect(text, `${name} ${JSON.stringify(args)}`).not.toMatch(A_MARKERS);
      expect(text, `${name} ${JSON.stringify(args)}`).not.toMatch(/Bob Diaz|bob\.diaz|Springfield|Gadget B/);
    }
    // Both create_order calls named something of A's, so both were refused and B still has its 2 orders.
    const bOrders = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = 'acme'")).rows[0].n;
    expect(bOrders).toBe(2);
  });
});

describe("planted bug 1: a policy whose WITH CHECK is true", () => {
  it("is caught by the table matrix: a cross-company write succeeds", async () => {
    const buggy = await migratedDatabase();
    await seedCompanyB(buggy);
    await buggy.exec(`DROP POLICY tenant_isolation ON orders;
      CREATE POLICY tenant_isolation ON orders FOR ALL TO PUBLIC
        USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (true);`);
    const findings = await tableMatrix(buggy, viaForTenant);
    expect(findings).toContain("orders: wrote a row for another company");
    expect(findings).toHaveLength(1);
  });

  it("(a policy with NO WITH CHECK at all is safe: Postgres checks new rows with USING)", async () => {
    const noCheck = await migratedDatabase();
    await seedCompanyB(noCheck);
    await noCheck.exec(`DROP POLICY tenant_isolation ON orders;
      CREATE POLICY tenant_isolation ON orders FOR ALL TO PUBLIC USING (org_id = current_setting('app.tenant_id', true));`);
    expect(await tableMatrix(noCheck, viaForTenant)).toEqual([]);
  });
});

describe("planted bug 2: a query outside forTenant", () => {
  it("is caught by the tool matrix: with no company set, A's own rows vanish (and nothing of B's leaks)", async () => {
    const findings = await toolMatrix(db, outsideForTenant);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.filter((f) => f.includes("LEAK"))).toEqual([]);
    expect(findings).toContain("list_orders: own rows missing");
    expect(findings).toContain("get_sales_summary by month: own rows missing");
  });
});

describe("planted bug 3: a tool query with no org_id filter", () => {
  it("is NOT caught by the data matrix: row-level security still hides B's rows", async () => {
    expect(await toolMatrix(db, viaForTenant, dropListOrdersFilter)).toEqual([]);
  });

  it("IS caught by the query check: run as a BYPASSRLS role, list_orders shows B's orders", async () => {
    const findings = await toolMatrix(db, asBypassRole, dropListOrdersFilter);
    expect(findings).toContain("list_orders: LEAK, saw another company's rows");
  });

  it("IS caught by the query scan: a business statement without org_id = $1", async () => {
    const log: string[] = [];
    // The bug rewrites the statement first; the recorder sees what is really sent.
    await toolMatrix(db, viaForTenant, (q) => dropListOrdersFilter(recording(log)(q)));
    const missing = statementsMissingFilter(log);
    expect(missing).toHaveLength(3); // the three list_orders entries
    expect(missing.every((sql) => sql.includes("strpos(lower(c.name)"))).toBe(true);
  });
});

describe("the query check passes on the real code", () => {
  it("every tool query keeps B out even as a role that bypasses row-level security", async () => {
    expect(await toolMatrix(db, asBypassRole)).toEqual([]);
  });

  it("every business statement the tools send filters on org_id = $1", async () => {
    const log: string[] = [];
    expect(await toolMatrix(db, viaForTenant, recording(log))).toEqual([]);
    expect(log.length).toBeGreaterThan(30);
    expect(statementsMissingFilter(log)).toEqual([]);
  });
});
