// The Neon migrations, run for real on a fresh Postgres (PGlite): they apply
// in order, the runner records them once, the schema has the company in every
// key, the constraints hold, and no sale is lost or changed by normalizing.
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { applyMigrations, migrationStatus, readMigrations } from "../scripts/lib/migrations.mjs";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { migratedDatabase, migrationsDir, pgClientFor } from "./helpers/database.js";

let db: PGlite;
const one = async <T = any>(sql: string, params?: unknown[]) => (await db.query<T>(sql, params)).rows[0];
const all = async <T = any>(sql: string, params?: unknown[]) => (await db.query<T>(sql, params)).rows;

beforeAll(async () => {
  db = await migratedDatabase();
});

describe("migration runner", () => {
  it("applies the numbered files in order and records each once", async () => {
    const files = readMigrations(migrationsDir).map((m) => m.name);
    expect(files).toEqual([
      "001_staging_flat_sales.sql",
      "002_first_normal_form.sql",
      "003_second_normal_form.sql",
      "004_third_normal_form.sql",
    ]);
    const recorded = await all<{ name: string }>("SELECT name FROM public.schema_migrations ORDER BY name");
    expect(recorded.map((r) => r.name)).toEqual(files);
  });

  it("does nothing on a second run", async () => {
    const ran = await applyMigrations(pgClientFor(db), readMigrations(migrationsDir));
    expect(ran).toEqual([]);
    expect((await one("SELECT count(*)::int AS n FROM staging.flat_sales")).n).toBe(108);
  });

  it("refuses to run when an applied migration was edited", async () => {
    const fresh = await migratedDatabase();
    const edited = readMigrations(migrationsDir).map((m) =>
      m.name === "002_first_normal_form.sql" ? { ...m, checksum: "edited" } : m,
    );
    await expect(applyMigrations(pgClientFor(fresh), edited)).rejects.toThrow(/changed after they were applied: 002_first_normal_form.sql/);
  });

  it("rolls back a failing migration completely, recording nothing", async () => {
    const fresh = new PGlite();
    const client = pgClientFor(fresh);
    const broken = [
      { name: "001_ok.sql", sql: "CREATE TABLE t (id INT PRIMARY KEY);", checksum: "a" },
      { name: "002_broken.sql", sql: "CREATE TABLE half_done (id INT); SELECT no_such_column FROM t;", checksum: "b" },
    ];
    await expect(applyMigrations(client, broken)).rejects.toThrow(/002_broken.sql failed and was rolled back/);
    const status = await migrationStatus(client, broken);
    expect(status.applied).toEqual(["001_ok.sql"]);
    expect(status.pending).toEqual(["002_broken.sql"]);
    expect((await fresh.query("SELECT to_regclass('public.half_done') AS t")).rows[0]).toEqual({ t: null });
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

  it("rejects the demo company itself and malformed company IDs", async () => {
    const client = pgClientFor(await migratedDatabase());
    await expect(copyDemoSales(client, "demo-org")).rejects.toThrow(/demo company itself/);
    await expect(copyDemoSales(client, "x'; DROP TABLE orders; --")).rejects.toThrow(/may only contain/);
  });
});
