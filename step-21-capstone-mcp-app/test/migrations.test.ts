// The Neon migrations, run for real on a fresh Postgres (PGlite): they apply
// in order, the runner records them once, the schema has the company in every
// key, the constraints hold, no sale is lost by normalizing, and the
// production guards (row-level security, the connector role) are in place.
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { applyMigrations, migrationStatus, readMigrations } from "../scripts/lib/migrations.mjs";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { CONNECTOR_ROLE, asRole, migratedDatabase, migrationsDir, pgClientFor } from "./helpers/database.js";

let db: PGlite;
const one = async <T = any>(sql: string, params?: unknown[]) => (await db.query<T>(sql, params)).rows[0];
const all = async <T = any>(sql: string, params?: unknown[]) => (await db.query<T>(sql, params)).rows;

beforeAll(async () => {
  db = await migratedDatabase();
});

describe("migration runner", () => {
  it("applies the numbered files in order and records each once", async () => {
    const files = readMigrations(migrationsDir).map((m: { name: string }) => m.name);
    expect(files).toEqual([
      "001_staging_flat_sales.sql",
      "002_first_normal_form.sql",
      "003_second_normal_form.sql",
      "004_third_normal_form.sql",
      "005_row_level_security.sql",
      "006_connector_role.sql",
      "007_pgvector_search.sql",
      "008_company_playbook.sql",
      "009_draft_idempotency.sql",
      "010_order_imports.sql",
      "011_sales_reports.sql",
      "012_report_tasks.sql",
      "013_events.sql",
      "014_billing.sql",
      "015_inventory.sql",
    ]);
    const status = await migrationStatus(pgClientFor(db), readMigrations(migrationsDir));
    expect(status.applied).toEqual(files);
    expect(status.pending).toEqual([]);
  });

  it("does nothing on a second run", async () => {
    expect(await applyMigrations(pgClientFor(db), readMigrations(migrationsDir))).toEqual([]);
  });

  it("refuses to run when an applied migration was edited", async () => {
    const edited = readMigrations(migrationsDir).map((m: any, i: number) => (i === 0 ? { ...m, checksum: "different" } : m));
    await expect(applyMigrations(pgClientFor(db), edited)).rejects.toThrow(/changed after they were applied/);
  });

  it("rolls back a failing migration completely, recording nothing", async () => {
    const fresh = new PGlite();
    const bad = [{ name: "001_bad.sql", checksum: "x", sql: "CREATE TABLE half_done (id int); SELECT * FROM no_such_table;" }];
    await expect(applyMigrations(pgClientFor(fresh), bad)).rejects.toThrow(/001_bad.sql failed and was rolled back/);
    expect((await fresh.query("SELECT to_regclass('public.half_done') AS t")).rows[0]).toEqual({ t: null });
    expect((await fresh.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0]).toEqual({ n: 0 });
  });
});
describe("normalized schema", () => {
  const constraintsOf = (table: string) =>
    all<{ kind: string; def: string }>(
      `SELECT con.contype::text AS kind, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = $1`,
      [table],
    );

  it("puts the company (org_id) in every primary key and every foreign key", async () => {
    for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
      const constraints = await constraintsOf(table);
      const pk = constraints.find((c) => c.kind === "p");
      expect(pk?.def, table).toMatch(/^PRIMARY KEY \(org_id, /);
      for (const fk of constraints.filter((c) => c.kind === "f")) {
        expect(fk.def, `${table}: ${fk.def}`).toMatch(/^FOREIGN KEY \(org_id, .*REFERENCES \w+\(org_id, /);
      }
    }
  });

  it("has the expected keys and links", async () => {
    const defs = async (t: string) => (await constraintsOf(t)).map((c) => c.def);
    expect(await defs("order_items")).toEqual(
      expect.arrayContaining([
        "PRIMARY KEY (org_id, order_number, sku)",
        "FOREIGN KEY (org_id, order_number) REFERENCES orders(org_id, order_number)",
        "FOREIGN KEY (org_id, sku) REFERENCES products(org_id, sku)",
      ]),
    );
    expect(await defs("orders")).toContain("FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)");
    expect(await defs("products")).toContain("FOREIGN KEY (org_id, category_id) REFERENCES categories(org_id, category_id)");
    expect(await defs("customers")).toContain("UNIQUE (org_id, email)");
  });

  it("enforces NOT NULL, CHECK and UNIQUE constraints", async () => {
    const fails = (sql: string) => expect(db.query(sql)).rejects.toThrow();
    await fails("INSERT INTO order_items VALUES ('demo-org', 'SO-1001', 'WID-B', 0, 1.00)"); // quantity > 0
    await fails("INSERT INTO order_items VALUES ('demo-org', 'SO-1001', 'WID-B', 1, -1.00)"); // price >= 0
    await fails("INSERT INTO customers (org_id, name, email, city) VALUES ('demo-org', 'X', 'Not-Lower@Example.com', 'Y')");
    await fails("INSERT INTO customers (org_id, name, email, city) VALUES ('demo-org', 'Dup', 'alice.chen@example.com', 'Y')");
    await fails("INSERT INTO products (org_id, sku, name, category_id, catalog_price) VALUES ('demo-org', 'NEW-1', 'Widget A', 1, 5)");
    await fails("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ('demo-org', 'SO-9999', 1, NULL)");
  });

  it("stops a company's row from pointing at another company's row", async () => {
    // customer 1 exists only in demo-org; another company cannot reference it.
    await expect(
      db.query("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ('other-co', 'X-1', 1, '2025-01-01')"),
    ).rejects.toThrow(/foreign key/);
  });
});

describe("normalized data", () => {
  it("splits every packed cell into its own order line (1NF)", async () => {
    const r = await one(`
      SELECT (SELECT count(*)::int FROM staging.flat_sales) AS flat_rows,
             (SELECT count(*)::int FROM staging.flat_sales WHERE sku LIKE '%,%') AS packed_rows,
             (SELECT sum(cardinality(string_to_array(sku, ',')))::int FROM staging.flat_sales) AS lines_expected,
             (SELECT count(*)::int FROM order_items) AS order_items`);
    expect(r.packed_rows).toBeGreaterThan(0);
    expect(r.order_items).toBe(r.lines_expected);
  });

  it("keeps every cent: flat line totals equal the normalized revenue, month by month", async () => {
    const diff = await all(`
      SELECT f.month, f.revenue AS flat, n.revenue AS normalized
      FROM (SELECT to_char(order_date, 'YYYY-MM') AS month, sum(line_total) AS revenue
            FROM staging.flat_sales GROUP BY 1) f
      FULL JOIN (SELECT to_char(o.order_date, 'YYYY-MM') AS month, sum(oi.quantity * oi.unit_price) AS revenue
                 FROM orders o JOIN order_items oi USING (org_id, order_number) GROUP BY 1) n USING (month)
      WHERE f.revenue IS DISTINCT FROM n.revenue`);
    expect(diff).toEqual([]);
    expect((await one("SELECT sum(line_total)::text AS t FROM staging.flat_sales")).t).toBe("10225.05");
  });

  it("stores each customer once: one city (the latest) and one name (the usual spelling)", async () => {
    expect((await one("SELECT count(*)::int AS n FROM customers WHERE org_id = 'demo-org'")).n).toBe(8);
    expect(await one("SELECT name, city FROM customers WHERE email = 'bob.diaz@example.com'")).toEqual({ name: "Bob Diaz", city: "Ogdenville" });
    expect(await one("SELECT name, city FROM customers WHERE email = 'carol.lee@example.com'")).toEqual({ name: "Carol Lee", city: "Capital City" });
  });

  it("keeps the price paid on each line (the copy on purpose) while the catalog shows today's price", async () => {
    const widget = await one(`
      SELECT p.catalog_price::text AS catalog,
             array_agg(DISTINCT oi.unit_price::text ORDER BY oi.unit_price::text) AS paid
      FROM products p JOIN order_items oi USING (org_id, sku)
      WHERE p.org_id = 'demo-org' AND p.sku = 'WID-A' GROUP BY p.catalog_price`);
    expect(widget).toEqual({ catalog: "13.75", paid: ["12.50", "13.75"] });
  });

  it("can hold a product that has never sold (the insert anomaly, fixed)", async () => {
    const unsold = await all(`
      SELECT sku FROM products p WHERE NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.org_id = p.org_id AND oi.sku = p.sku)`);
    expect(unsold).toEqual([{ sku: "ACC-02" }]);
  });
});

// ---------------------------------------------------------------------------
// Row-level security and the connector role (book lessons 19.8 to 19.10)
// ---------------------------------------------------------------------------
const BUSINESS_TABLES = [
  "public.customers", "public.categories", "public.products", "public.orders", "public.order_items",
  "staging.flat_sales", "staging.order_lines", "staging.orders_2nf",
  "public.policy_documents",
  "public.policy_passages",
  "public.company_playbooks",
  "public.imports",
  "public.import_rows",
  "public.sales_reports",
  "public.event_outbox",
  // Step 20: billing.
  "public.company_plans",
  "public.checkout_sessions",
  "public.stripe_events",
  // Step 21: Stockroom Inventory.
  "public.suppliers",
  "public.stock_levels",
  "public.stock_movements",
  "public.purchase_orders",
  "public.purchase_order_lines",
];

describe("row-level security", () => {
  it("covers every table that has an org_id column, and nothing is missed", async () => {
    const withOrgId = (
      await all<{ t: string }>(`SELECT DISTINCT table_schema || '.' || table_name AS t FROM information_schema.columns
                               WHERE column_name = 'org_id' AND table_schema IN ('public', 'staging') ORDER BY 1`)
    ).map((r) => r.t);
    expect(withOrgId.sort()).toEqual([...BUSINESS_TABLES].sort());
  });

  it("is ENABLED and FORCED on every business table, with USING and WITH CHECK on app.tenant_id", async () => {
    for (const table of BUSINESS_TABLES) {
      const [schema, name] = table.split(".");
      const rel = await one(
        `SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
        [schema, name],
      );
      expect(rel, table).toEqual({ enabled: true, forced: true });
      const policies = await all(
        `SELECT cmd, roles::text AS roles, qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = $2`,
        [schema, name],
      );
      expect(policies, table).toHaveLength(1);
      expect(policies[0].cmd).toBe("ALL");
      expect(policies[0].roles).toBe("{public}"); // every role, not only the connector
      for (const expr of [policies[0].qual, policies[0].with_check]) {
        expect(expr, table).toBe("(org_id = current_setting('app.tenant_id'::text, true))");
      }
    }
  });

  it("fails closed: with no company set, the connector sees no rows and can write none", async () => {
    await asRole(db, CONNECTOR_ROLE, async () => {
      for (const table of ["customers", "products", "orders", "order_items", "staging.flat_sales"]) {
        expect((await one(`SELECT count(*)::int AS n FROM ${table}`)).n, table).toBe(0);
      }
      await expect(
        db.query("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ('demo-org', 'X-1', 1, '2025-01-01')"),
      ).rejects.toThrow(/row-level security/);
    });
  });

  it("set_config(..., true) lasts one transaction only, so a pooled connection keeps no company", async () => {
    await asRole(db, CONNECTOR_ROLE, async () => {
      await db.exec("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", ["demo-org"]);
      expect((await one("SELECT count(*)::int AS n FROM orders")).n).toBe(72);
      await db.exec("COMMIT");
      expect((await one("SELECT count(*)::int AS n FROM orders")).n).toBe(0);
    });
  });
});

describe("connector role", () => {
  it("has no BYPASSRLS (nor any other power to skip policies or manage roles)", async () => {
    const role = await one(
      "SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin FROM pg_roles WHERE rolname = $1",
      [CONNECTOR_ROLE],
    );
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolcanlogin: false });
  });

  it("can read the business tables and add orders, and nothing more", async () => {
    const privs = await all<{ t: string; p: string }>(
      `SELECT table_schema || '.' || table_name AS t, string_agg(privilege_type, ',' ORDER BY privilege_type) AS p
       FROM information_schema.role_table_grants WHERE grantee = $1 GROUP BY 1 ORDER BY 1`,
      [CONNECTOR_ROLE],
    );
    expect(privs).toEqual([
      { t: "public.categories", p: "SELECT" },
      { t: "public.checkout_sessions", p: "INSERT,SELECT" },
      { t: "public.company_plans", p: "INSERT,SELECT" },
      { t: "public.company_playbooks", p: "INSERT,SELECT" },
      { t: "public.customers", p: "SELECT" },
      { t: "public.event_outbox", p: "INSERT,SELECT" },
      { t: "public.import_rows", p: "INSERT,SELECT" },
      { t: "public.imports", p: "INSERT,SELECT" },
      { t: "public.order_items", p: "INSERT,SELECT" },
      { t: "public.orders", p: "INSERT,SELECT" },
      { t: "public.policy_documents", p: "INSERT,SELECT" },
      { t: "public.policy_passages", p: "INSERT,SELECT" },
      { t: "public.products", p: "SELECT" },
      { t: "public.purchase_order_lines", p: "INSERT,SELECT" },
      { t: "public.purchase_orders", p: "INSERT,SELECT" },
      { t: "public.sales_reports", p: "INSERT,SELECT" },
      { t: "public.stock_levels", p: "SELECT" },
      { t: "public.stock_movements", p: "INSERT,SELECT" },
      { t: "public.stripe_events", p: "INSERT,SELECT" },
      { t: "public.suppliers", p: "SELECT" },
      { t: "staging.flat_sales", p: "SELECT" },
    ]);
    // Step 12: UPDATE only on the import's status columns; step 13: only on a
    // report's progress and outcome columns (never its company, owner, year or ID).
    const columns = await all<{ t: string; c: string; p: string }>(
      `SELECT table_name AS t, column_name AS c, privilege_type AS p FROM information_schema.column_privileges
       WHERE grantee = $1 AND privilege_type = 'UPDATE' ORDER BY 1, 2`,
      [CONNECTOR_ROLE],
    );
    // Step 15: only an event's two publishing columns (never its company, name or data).
    expect(columns).toEqual([
      // Step 20: a checkout's completion time, and a plan's plan and Stripe references (never its company).
      { t: "checkout_sessions", c: "completed_at", p: "UPDATE" },
      ...["downgraded_at", "plan", "plan_event_at", "stripe_customer_id", "stripe_subscription_id", "updated_at"].map((c) => ({ t: "company_plans", c, p: "UPDATE" })),
      { t: "event_outbox", c: "published_at", p: "UPDATE" },
      { t: "event_outbox", c: "published_seq", p: "UPDATE" },
      { t: "imports", c: "reason", p: "UPDATE" },
      { t: "imports", c: "status", p: "UPDATE" },
      { t: "imports", c: "updated_at", p: "UPDATE" },
      // Step 21: an order's status and who and when; a stock level's count.
      ...["approved_at", "approved_by", "cancelled_at", "received_at", "status"].map((c) => ({ t: "purchase_orders", c, p: "UPDATE" })),
      ...["approved_at", "approved_by", "current_step", "orders_total", "pages_done", "pages_total", "published_at", "reason", "status", "summary", "updated_at"].map((c) => ({
        t: "sales_reports",
        c,
        p: "UPDATE",
      })),
      { t: "stock_levels", c: "on_hand", p: "UPDATE" },
      { t: "stock_levels", c: "updated_at", p: "UPDATE" },
    ]);
  });

  it("cannot change the schema, truncate, update or delete", async () => {
    await asRole(db, CONNECTOR_ROLE, async () => {
      for (const sql of [
        "CREATE TABLE public.sneaky (id int)",
        "CREATE TABLE staging.sneaky (id int)",
        "ALTER TABLE orders DISABLE ROW LEVEL SECURITY",
        "DROP POLICY tenant_isolation ON orders",
        "TRUNCATE orders",
        "TRUNCATE staging.flat_sales",
        "UPDATE products SET catalog_price = 0",
        "DELETE FROM order_items",
        "UPDATE policy_passages SET content = 'x'",
        "DELETE FROM policy_passages",
        "DELETE FROM policy_documents",
        "UPDATE products SET description_embedding = NULL",
        "TRUNCATE policy_passages",
        "UPDATE company_playbooks SET sales_targets = 'x'",
        "DELETE FROM company_playbooks",
        "TRUNCATE company_playbooks",
        "UPDATE imports SET total_rows = 1, org_id = 'x'",
        "UPDATE import_rows SET reason = 'x'",
        "DELETE FROM imports",
        "DELETE FROM import_rows",
        "TRUNCATE imports",
        "UPDATE sales_reports SET org_id = 'x'",
        "UPDATE sales_reports SET user_id = 'x', year = 2001",
        "UPDATE sales_reports SET to_year = 2030",
        "DELETE FROM sales_reports",
        "TRUNCATE sales_reports",
        "SELECT * FROM schema_migrations",
      ]) {
        await expect(db.query(sql), sql).rejects.toThrow(/permission denied|must be owner/);
      }
    });
  });

  it("gives no role the TRUNCATE right on any business table (row-level security does not apply to TRUNCATE)", async () => {
    const truncate = await all(
      `SELECT n.nspname || '.' || c.relname AS t, a.grantee::regrole::text AS grantee
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
            LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
       WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r' AND a.privilege_type = 'TRUNCATE'
         AND n.nspname || '.' || c.relname = ANY($1::text[])`,
      [BUSINESS_TABLES],
    );
    expect(truncate).toEqual([]);
  });

  it("can reach no SECURITY DEFINER function, no view that isn't security_invoker and no materialized view", async () => {
    const definers = await all(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_function_privilege($1, p.oid, 'EXECUTE')`,
      [CONNECTOR_ROLE],
    );
    expect(definers).toEqual([]);
    const views = await all(
      `SELECT n.nspname || '.' || c.relname AS v, c.relkind::text AS kind, c.reloptions FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('v', 'm') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND has_table_privilege($1, c.oid, 'SELECT')
         AND (c.relkind = 'm' OR NOT coalesce('security_invoker=true' = ANY(c.reloptions), false))`,
      [CONNECTOR_ROLE],
    );
    expect(views).toEqual([]);
  });
});

describe("seed script", () => {
  it("copies the demo sales into another company once, and refuses a second time", async () => {
    const fresh = await migratedDatabase();
    const client = pgClientFor(fresh);
    const first = await copyDemoSales(client, "personal-user-1");
    expect(first).toEqual({
      copied: true,
      counts: { categories: 4, products: 9, customers: 8, orders: 72, order_items: 114, flat_sales: 108 },
    });
    expect(await copyDemoSales(client, "personal-user-1")).toEqual({ copied: false, reason: "already_has_data" });
    const n = (await fresh.query<{ n: number }>("SELECT count(*)::int AS n FROM order_items WHERE org_id = 'personal-user-1'")).rows[0].n;
    expect(n).toBe(114);
  });

  it("works for an owner that row-level security applies to, by setting the company per transaction", async () => {
    // FORCE applies the policies to the tables' owner too. A role with full
    // rights but no BYPASSRLS stands in for such an owner here.
    const fresh = await migratedDatabase();
    await fresh.exec(`CREATE ROLE rls_owner NOLOGIN NOBYPASSRLS;
      GRANT USAGE ON SCHEMA public, staging TO rls_owner;
      GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public, staging TO rls_owner;`);
    const result = await asRole(fresh, "rls_owner", () => copyDemoSales(pgClientFor(fresh), "personal-user-2"));
    expect(result.copied).toBe(true);
    expect(result.counts.order_items).toBe(114);
    expect((await fresh.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = 'personal-user-2'")).rows[0].n).toBe(72);
  });

  it("rejects the demo company itself and malformed company IDs", async () => {
    const client = pgClientFor(await migratedDatabase());
    await expect(copyDemoSales(client, "demo-org")).rejects.toThrow(/demo company itself/);
    await expect(copyDemoSales(client, "x'; DROP TABLE orders; --")).rejects.toThrow(/may only contain/);
  });
});
