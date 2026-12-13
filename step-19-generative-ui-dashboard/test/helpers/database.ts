// A real Postgres for the tests: PGlite is Postgres compiled to WebAssembly,
// so every migration, every policy and every tool query runs through the real
// SQL engine, in a fresh in-memory database owned by the test run.
//
// PGlite connects as a superuser, which skips row-level security. So the
// stand-in for pg's Client switches to the connector role on connect, exactly
// like Hyperdrive logs in as step08_connector in production: the policies and
// grants the tests see are the ones the Worker gets.
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { fileURLToPath } from "node:url";
import { applyMigrations, readMigrations } from "../../scripts/lib/migrations.mjs";

export const migrationsDir = fileURLToPath(new URL("../../db/migrations", import.meta.url));
export const CONNECTOR_ROLE = "step08_connector";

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

/** A fresh database with every migration applied (as the owner, a superuser here). */
export async function migratedDatabase(): Promise<PGlite> {
  const db = new PGlite({ extensions: { vector } });
  await applyMigrations(pgClientFor(db), readMigrations(migrationsDir));
  return db;
}

/** Run `fn` as `role` on `db`, then switch back to the owner. */
export async function asRole<T>(db: PGlite, role: string, fn: () => Promise<T>): Promise<T> {
  await db.exec(`SET ROLE ${role}`);
  try {
    return await fn();
  } finally {
    await db.exec("RESET ROLE");
  }
}

/**
 * Stands in for pg's Client inside the Worker code (installed with vi.mock in
 * each test file). Every Client talks to `state.db` as `state.role`.
 * `state.failConnect` simulates Neon being unreachable; `state.log` records
 * every statement and its parameters, in order.
 */
export const pgState: {
  db: PGlite | null;
  role: string;
  failConnect: Error | null;
  clientsOpened: number;
  clientsEnded: number;
  errorListeners: number;
  options: unknown[];
  /** Step 08: route a connection to a different database by a piece of its connection string (shared vs enterprise). */
  routes: { match: string; db: PGlite }[];
  log: { text: string; params: unknown[] }[];
} = {
  db: null,
  role: CONNECTOR_ROLE,
  failConnect: null,
  clientsOpened: 0,
  clientsEnded: 0,
  errorListeners: 0,
  options: [],
  routes: [],
  log: [],
};

export function resetPgState(db: PGlite) {
  Object.assign(pgState, {
    db,
    role: CONNECTOR_ROLE,
    failConnect: null,
    clientsOpened: 0,
    clientsEnded: 0,
    errorListeners: 0,
    options: [],
    routes: [],
    log: [],
  });
}

export class FakePgClient {
  private target: PGlite | null;
  constructor(options: unknown) {
    pgState.clientsOpened++;
    pgState.options.push(options);
    const cs = (options as { connectionString?: string }).connectionString ?? "";
    this.target = pgState.routes.find((r) => cs.includes(r.match))?.db ?? pgState.db;
  }
  on(event: string) {
    if (event === "error") pgState.errorListeners++;
    return this;
  }
  async connect() {
    if (pgState.failConnect) throw pgState.failConnect;
    if (!this.target) throw new Error("test database not set");
    await this.target.exec(`SET ROLE ${pgState.role}`);
  }
  async query(text: string, params?: unknown[]) {
    pgState.log.push({ text, params: params ?? [] });
    return pgClientFor(this.target!).query(text, params);
  }
  async end() {
    pgState.clientsEnded++;
    // A real connection would simply close; here the one PGlite session goes
    // back to the owner role for the next test step.
    if (this.target && !pgState.failConnect) await this.target.exec("RESET ROLE").catch(() => {});
  }
}
