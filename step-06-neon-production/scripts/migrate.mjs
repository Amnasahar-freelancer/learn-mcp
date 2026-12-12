// Apply the Neon migrations in db/migrations/ in order, once each, as the
// OWNER role. Development first, production once it works there.
//
//   npm run db:migrate                     development database
//   npm run db:migrate -- --target prod    production database
//   npm run db:status [-- --target prod]   applied and pending only
import pg from "pg";
import { applyMigrations, migrationStatus, readMigrations } from "./lib/migrations.mjs";
import { describeTarget, migrationsDir, ownerUrl, targetFromArgs } from "./lib/config.mjs";

// Any fixed number: two runs against the same database wait for each other.
const MIGRATION_LOCK_ID = 606_000_006;

async function main() {
  const target = targetFromArgs();
  const statusOnly = process.argv.includes("--status");
  const url = ownerUrl(target);
  const migrations = readMigrations(migrationsDir);
  const client = new pg.Client({ connectionString: url, application_name: "learn-mcp-step-06-migrate" });
  client.on("error", (err) => console.error("connection error:", err.message));
  await client.connect();
  console.log(`${target}: ${describeTarget(url)}`);
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
    if (statusOnly) {
      const status = await migrationStatus(client, migrations);
      console.log(`applied: ${status.applied.join(", ") || "(none)"}`);
      console.log(`pending: ${status.pending.join(", ") || "(none)"}`);
      if (status.changed.length) console.log(`CHANGED after applying: ${status.changed.join(", ")}`);
      if (status.missingFiles.length) console.log(`applied but no longer on disk: ${status.missingFiles.join(", ")}`);
      return;
    }
    const ran = await applyMigrations(client, migrations, (line) => console.log(line));
    console.log(ran.length ? `done: ${ran.length} migration(s) applied` : "up to date: nothing to apply");
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_ID]).catch(() => {});
    await client.end();
  }
}

main().catch((error) => {
  console.error(`migration failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
