// Apply the Neon migrations in db/migrations/ in order, once each.
//
//   npm run db:migrate            apply every pending migration
//   npm run db:migrate -- --status  list applied and pending migrations only
//
// Run it against a Neon branch for this step (DATABASE_URL in .dev.vars),
// never against a database another step depends on.
import pg from "pg";
import { applyMigrations, migrationStatus, readMigrations } from "./lib/migrations.mjs";
import { describeTarget, loadDatabaseUrl, migrationsDir } from "./lib/database-url.mjs";

// Any fixed number works; it only has to be the same for every run, so two
// people migrating the same database at once wait for each other.
const MIGRATION_LOCK_ID = 505_000_005;

async function main() {
  const statusOnly = process.argv.includes("--status");
  const url = loadDatabaseUrl();
  const migrations = readMigrations(migrationsDir);
  const client = new pg.Client({ connectionString: url, application_name: "learn-mcp-step-05-migrate" });
  client.on("error", (err) => console.error("connection error:", err.message));
  await client.connect();
  console.log(`database: ${describeTarget(url)}`);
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
