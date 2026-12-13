// Apply the Neon migrations in db/migrations/ in order, once each, as the
// OWNER role, to EVERY tenant database (the shared one and the enterprise
// tier's dedicated one), so their schemas never drift apart.
//
//   npm run db:status -- --target all        applied and pending only (changes nothing)
//   npm run db:migrate -- --target all       apply to both
//   npm run db:migrate -- --target shared    apply to one
import pg from "pg";
import { applyMigrations, migrationStatus, readMigrations } from "./lib/migrations.mjs";
import { describeTarget, migrationsDir, ownerUrl, targetsFromArgs } from "./lib/config.mjs";

// Any fixed number: two runs against the same database wait for each other.
const MIGRATION_LOCK_ID = 608_000_008;

async function migrateOne(target, statusOnly) {
  const url = ownerUrl(target);
  const migrations = readMigrations(migrationsDir);
  const client = new pg.Client({ connectionString: url, application_name: "learn-mcp-step-18-migrate" });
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

async function main() {
  const statusOnly = process.argv.includes("--status");
  for (const target of targetsFromArgs(process.argv, { allowAll: true })) await migrateOne(target, statusOnly);
}

main().catch((error) => {
  console.error(`migration failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
