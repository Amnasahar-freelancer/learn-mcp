// Copy the demo company's sample sales into your own company, so your
// signed-in account has data to ask about.
//
//   npm run db:seed -- <your-company-id>                       dry run: shows the target, changes nothing
//   npm run db:seed -- <your-company-id> --confirm <database>   really copies; <database> must be the
//                                                               database name shown by the dry run
//
// The connection string in .dev.vars points at the live Neon database, so a
// plain run never writes: it prints what it WOULD do. Writing needs --confirm
// with the exact database name, so a copy-pasted command cannot seed
// production by accident.
//
// Your company ID is shown when a tool finds no data for your company, and in
// describe_schema's result (yourCompanyId). For a new account it looks like
// "personal-<your user id>". Running it twice is safe: a company that already
// has data is left unchanged.
import pg from "pg";
import { copyDemoSales } from "./lib/seed.mjs";
import { describeTarget, loadDatabaseUrl } from "./lib/database-url.mjs";

async function main() {
  const args = process.argv.slice(2);
  const confirmAt = args.indexOf("--confirm");
  const confirmed = confirmAt >= 0 ? args[confirmAt + 1] : undefined;
  const orgId = args.find((a, i) => !a.startsWith("--") && (confirmAt < 0 || i !== confirmAt + 1));
  if (!orgId) {
    console.error("usage: npm run db:seed -- <your-company-id> [--confirm <database-name>]");
    process.exit(2);
  }
  const url = loadDatabaseUrl();
  console.log(`database: ${describeTarget(url)}`);
  const database = new URL(url).pathname.replace(/^\//, "");
  if (confirmed !== database) {
    console.log(`DRY RUN: would copy the demo sales into company "${orgId}" in database "${database}". Nothing was changed.`);
    console.log(`To do it for real, add:  --confirm ${database}`);
    return;
  }
  const client = new pg.Client({ connectionString: url, application_name: "learn-mcp-step-05-seed" });
  client.on("error", (err) => console.error("connection error:", err.message));
  await client.connect();
  try {
    const result = await copyDemoSales(client, orgId);
    if (!result.copied) {
      console.log(`company ${orgId} already has sales data; nothing changed`);
      return;
    }
    console.log(`copied demo sales into ${orgId}:`, result.counts);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`seed failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
