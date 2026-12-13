// The migration runner's logic, kept apart from the command line so the tests
// can run exactly this code against a real Postgres.
//
// Rules it enforces:
//   * Files named NNN_name.sql in db/migrations/ run once each, in order.
//   * Each file runs in its own transaction with its record in
//     public.schema_migrations, so a failed file leaves no half-applied change.
//   * A file that was changed after it ran stops the run: never edit an
//     applied migration, add a new numbered one instead.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const MIGRATION_FILE_PATTERN = /^\d{3}_[a-z0-9_]+\.sql$/;

/** Read the migration files in order, with a checksum of each. */
export function readMigrations(dir) {
  return readdirSync(dir)
    .filter((name) => MIGRATION_FILE_PATTERN.test(name))
    .sort()
    .map((name) => {
      const sql = readFileSync(path.join(dir, name), "utf8");
      // Line endings are normalised so a Windows and a Mac checkout of the
      // same file get the same checksum.
      const checksum = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
      return { name, sql, checksum };
    });
}

async function ensureHistoryTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      name       TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
}

/** Which migrations have run, and which are still pending. */
export async function migrationStatus(client, migrations) {
  await ensureHistoryTable(client);
  const { rows } = await client.query("SELECT name, checksum FROM public.schema_migrations ORDER BY name");
  const applied = new Map(rows.map((r) => [r.name, r.checksum]));
  const changed = migrations.filter((m) => applied.has(m.name) && applied.get(m.name) !== m.checksum).map((m) => m.name);
  const pending = migrations.filter((m) => !applied.has(m.name)).map((m) => m.name);
  const known = new Set(migrations.map((m) => m.name));
  const missingFiles = [...applied.keys()].filter((name) => !known.has(name));
  return { applied: [...applied.keys()], pending, changed, missingFiles };
}

/**
 * Apply every pending migration in order. `client` is anything with a
 * pg-style query(text, params) method. Returns the names it applied.
 */
export async function applyMigrations(client, migrations, log = () => {}) {
  const status = await migrationStatus(client, migrations);
  if (status.changed.length > 0) {
    throw new Error(
      `Migration(s) changed after they were applied: ${status.changed.join(", ")}. ` +
        "Never edit an applied migration; add a new numbered file instead.",
    );
  }
  const ran = [];
  for (const migration of migrations) {
    if (!status.pending.includes(migration.name)) continue;
    await client.query("BEGIN");
    try {
      await client.query(migration.sql);
      await client.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)", [
        migration.name,
        migration.checksum,
      ]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${migration.name} failed and was rolled back: ${reason}`);
    }
    ran.push(migration.name);
    log(`applied ${migration.name}`);
  }
  return ran;
}
