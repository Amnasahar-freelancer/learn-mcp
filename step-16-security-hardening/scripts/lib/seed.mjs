// Copy the demo company's sample sales into another company, so a signed-in
// user (whose company is their own, not 'demo-org') has data to ask about.
//
// Row-level security is forced on every business table, so this script sets
// the company for each transaction exactly as the Worker does: it reads the
// demo rows in a transaction set to 'demo-org', then writes them in a
// transaction set to the target company. A transaction can only ever act as
// one company, so a copy across companies has to be two transactions.

export const DEMO_ORG_ID = "demo-org";
const ORG_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Run `work` in one transaction with app.tenant_id set to `orgId`. */
export async function asTenant(client, orgId, work) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

const TABLES = [
  // [table, columns]: parents before children, so every foreign key finds its row.
  ["categories", ["category_id", "name"]],
  // description and its embedding (step 08) come along, so the copy can be searched by meaning at once.
  ["products", ["sku", "name", "category_id", "catalog_price", "description", "description_embedding"]],
  ["customers", ["customer_id", "name", "email", "city"]],
  ["orders", ["order_number", "customer_id", "order_date"]],
  ["order_items", ["order_number", "sku", "quantity", "unit_price"]],
  ["staging.flat_sales", ["order_number", "order_date", "customer_name", "customer_email", "customer_city",
    "sku", "product_name", "category", "unit_price", "quantity", "line_total"]],
];

/**
 * Copy every demo row into `orgId`. IDs stay the same: they only need to be
 * unique within a company, because org_id is part of every key. Refuses (and
 * changes nothing) if the company already has data.
 */
export async function copyDemoSales(client, orgId) {
  if (!ORG_ID_PATTERN.test(orgId)) {
    throw new Error("The company ID may only contain letters, digits, '-' and '_'.");
  }
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself; choose your own company ID.");

  // 1. Read the demo company's rows, as the demo company.
  const demo = await asTenant(client, DEMO_ORG_ID, async () => {
    const rows = {};
    for (const [table, columns] of TABLES) {
      // Dates come back as text so they are written back exactly.
      // Dates and vectors come back as text so they are written back exactly.
      const select = columns.map((c) =>
        c === "order_date" ? "to_char(order_date, 'YYYY-MM-DD') AS order_date" : c === "description_embedding" ? "description_embedding::text AS description_embedding" : c,
      );
      const order = table === "staging.flat_sales" ? " ORDER BY row_id" : "";
      // WHERE org_id as well as the policy: on Neon the owner role has
      // BYPASSRLS, so the filter in the query is what keeps this to one company.
      rows[table] = (await client.query(`SELECT ${select.join(", ")} FROM ${table} WHERE org_id = $1${order}`, [DEMO_ORG_ID])).rows;
    }
    return rows;
  });

  // 2. Write them as the target company. The policies' WITH CHECK refuses any
  //    row whose org_id is not that company, so a mistake here cannot write
  //    into someone else's data.
  return asTenant(client, orgId, async () => {
    const existing = await client.query(
      `SELECT (SELECT count(*) FROM products WHERE org_id = $1) + (SELECT count(*) FROM orders WHERE org_id = $1)
            + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS n`,
      [orgId],
    );
    if (Number(existing.rows[0].n) > 0) return { copied: false, reason: "already_has_data" };

    const counts = {};
    for (const [table, columns] of TABLES) {
      const placeholders = columns.map((_, i) => `$${i + 2}`).join(", ");
      const sql = `INSERT INTO ${table} (org_id, ${columns.join(", ")}) VALUES ($1, ${placeholders})`;
      for (const row of demo[table]) await client.query(sql, [orgId, ...columns.map((c) => row[c])]);
      counts[table.replace("staging.", "")] = demo[table].length;
    }
    return { copied: true, counts };
  });
}
