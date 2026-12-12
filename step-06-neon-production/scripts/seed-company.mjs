// Copy the demo company's sample sales into your own company.
//
//   npm run db:seed -- <your-company-id>                                   development database
//   npm run db:seed -- <your-company-id> --target prod                     production: DRY RUN only
//   npm run db:seed -- <your-company-id> --target prod --confirm step06_prod   production: really copies
//
// Seeding production needs --confirm with the exact database name, so a
// copy-pasted command cannot write to it by accident. Development writes
// directly: it holds only throwaway data.
//
// Your company ID is shown when a tool finds no data for your company. For a
// new account it looks like "personal-<your user id>". Running it twice is
// safe: a company that already has data is left unchanged.
import pg from "pg";
import { copyDemoSales } from "./lib/seed.mjs";
import { describeTarget, ownerUrl, targetFromArgs } from "./lib/config.mjs";

async function main() {
  const args = process.argv.slice(2);
  const confirmAt = args.indexOf("--confirm");
  const confirmed = confirmAt >= 0 ? args[confirmAt + 1] : undefined;
  const targetAt = args.indexOf("--target");
  const orgId = args.find((a, i) => !a.startsWith("--") && (confirmAt < 0 || i !== confirmAt + 1) && (targetAt < 0 || i !== targetAt + 1));
  if (!orgId) {
    console.error("usage: npm run db:seed -- <your-company-id> [--target prod [--confirm <database-name>]]");
    process.exit(2);
  }
  const target = targetFromArgs();
  const url = ownerUrl(target);
  const database = new URL(url).pathname.replace(/^\//, "");
  if (target === "prod" && confirmed !== database) {
    console.log(`prod: ${describeTarget(url)}`);
    console.log(`DRY RUN: would copy the demo sales into company "${orgId}" in database "${database}". Nothing was changed.`);
    console.log(`To do it for real, add:  --confirm ${database}`);
    return;
  }
  const client = new pg.Client({ connectionString: url, application_name: "learn-mcp-step-06-seed" });
  client.on("error", (err) => console.error("connection error:", err.message));
  await client.connect();
  console.log(`${target}: ${describeTarget(url)}`);
  try {
    const result = await copyDemoSales(client, orgId);
    console.log(result.copied ? `copied demo sales into ${orgId}: ${JSON.stringify(result.counts)}` : `company ${orgId} already has sales data; nothing changed`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`seed failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
