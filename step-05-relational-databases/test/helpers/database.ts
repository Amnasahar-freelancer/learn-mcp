// A real Postgres for the tests: PGlite is Postgres compiled to WebAssembly,
// so every migration and every tool query runs through the real SQL engine,
// in a fresh in-memory database owned by the test run. A mock could not catch
// a wrong SQL statement; this can.
import { PGlite } from "@electric-sql/pglite";
import { fileURLToPath } from "node:url";
import { applyMigrations, readMigrations } from "../../scripts/lib/migrations.mjs";

export const migrationsDir = fileURLToPath(new URL("../../db/migrations", import.meta.url));

export type PgLikeClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
};

/** Wrap PGlite in node-postgres's query(text, params) shape. */
export function pgClientFor(db: PGlite): PgLikeClient {
  return {
    async query(text: string, params?: unknown[]) {
      if (params && params.length > 0) {
        const r = await db.query(text, params);
        return { rows: r.rows as any[], rowCount: r.affectedRows ?? r.rows.length };
      }
      // Without parameters, node-postgres sends the text as-is and allows
      // several statements (a migration file); PGlite's exec does the same.
      const results = await db.exec(text);
      const last = results.at(-1);
      return { rows: (last?.rows ?? []) as any[], rowCount: last?.affectedRows ?? 0 };
    },
  };
}

/** A fresh database with every migration applied. */
export async function migratedDatabase(): Promise<PGlite> {
  const db = new PGlite();
  await applyMigrations(pgClientFor(db), readMigrations(migrationsDir));
  return db;
}

/**
 * Stands in for pg's Client inside the Worker code (installed with vi.mock in
 * each test file). Every Client talks to `state.db`. `state.failConnect`
 * simulates Neon being unreachable.
 */
export const pgState: { db: PGlite | null; failConnect: Error | null; clientsOpened: number; clientsEnded: number; errorListeners: number } = {
  db: null,
  failConnect: null,
  clientsOpened: 0,
  clientsEnded: 0,
  errorListeners: 0,
};

export class FakePgClient {
  constructor(_options: unknown) {
    pgState.clientsOpened++;
  }
  on(event: string) {
    if (event === "error") pgState.errorListeners++;
    return this;
  }
  async connect() {
    if (pgState.failConnect) throw pgState.failConnect;
    if (!pgState.db) throw new Error("test database not set");
  }
  async query(text: string, params?: unknown[]) {
    return pgClientFor(pgState.db!).query(text, params);
  }
  async end() {
    pgState.clientsEnded++;
  }
}
