// Copy the demo company's sample sales into another company, so a signed-in
// user (whose company is their own, not 'demo-org') has data to ask about.
// Kept apart from the command line so the tests can run it for real.

export const DEMO_ORG_ID = "demo-org";
const ORG_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Copy every demo row into `orgId` in one transaction. The IDs stay the same:
 * they only need to be unique within a company, because org_id is part of
 * every key. Refuses (and changes nothing) if the company already has data.
 */
export async function copyDemoSales(client, orgId) {
  if (!ORG_ID_PATTERN.test(orgId)) {
    throw new Error("The company ID may only contain letters, digits, '-' and '_'.");
  }
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself; choose your own company ID.");

  await client.query("BEGIN");
  try {
    const existing = await client.query(
      `SELECT (SELECT count(*) FROM products WHERE org_id = $1)
            + (SELECT count(*) FROM orders WHERE org_id = $1)
            + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS n`,
      [orgId],
    );
    if (Number(existing.rows[0].n) > 0) {
      await client.query("ROLLBACK");
      return { copied: false, reason: "already_has_data" };
    }

    // Parents before children, so every foreign key finds its row.
    const steps = [
      ["categories", `INSERT INTO categories (org_id, category_id, name)
         SELECT $1, category_id, name FROM categories WHERE org_id = $2`],
      ["products", `INSERT INTO products (org_id, sku, name, category_id, catalog_price)
         SELECT $1, sku, name, category_id, catalog_price FROM products WHERE org_id = $2`],
      ["customers", `INSERT INTO customers (org_id, customer_id, name, email, city)
         SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`],
      ["orders", `INSERT INTO orders (org_id, order_number, customer_id, order_date)
         SELECT $1, order_number, customer_id, order_date FROM orders WHERE org_id = $2`],
      ["order_items", `INSERT INTO order_items (org_id, order_number, sku, quantity, unit_price)
         SELECT $1, order_number, sku, quantity, unit_price FROM order_items WHERE org_id = $2`],
      // The flat spreadsheet too, so compare_designs works for this company.
      ["flat_sales", `INSERT INTO staging.flat_sales
           (org_id, order_number, order_date, customer_name, customer_email, customer_city,
            sku, product_name, category, unit_price, quantity, line_total)
         SELECT $1, order_number, order_date, customer_name, customer_email, customer_city,
                sku, product_name, category, unit_price, quantity, line_total
         FROM staging.flat_sales WHERE org_id = $2 ORDER BY row_id`],
    ];
    const counts = {};
    for (const [table, sql] of steps) {
      const result = await client.query(sql, [orgId, DEMO_ORG_ID]);
      counts[table] = result.rowCount ?? result.affectedRows ?? 0;
    }
    await client.query("COMMIT");
    return { copied: true, counts };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
