import { Client } from "pg";

export type PgClient = {
  connect: () => Promise<unknown>;
  query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>;
  end: () => Promise<void>;
};

export function createPgClient(connectionString: string): PgClient {
  const client = new Client({ connectionString });
  return {
    connect: () => client.connect(),
    query: (text: string, params?: unknown[]) => client.query(text, params),
    end: () => client.end(),
  };
}

export async function runMigrations(client: PgClient, migrationNames: string[]): Promise<void> {
  await client.query(
    `CREATE TABLE IF NOT EXISTS _migrations (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`,
  );

  for (const name of migrationNames) {
    const already = await client.query(
      "SELECT 1 FROM _migrations WHERE name = $1 LIMIT 1",
      [name],
    );
    if (already.rows.length > 0) continue;

    await client.query(
      "INSERT INTO _migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING",
      [name],
    );
  }
}

/**
 * Verifies the connector role has NOBYPASSRLS. Returns true if the role exists
 * and rolbypassrls is false (row-level security applies to it).
 */
export async function verifyConnectorRole(client: PgClient): Promise<{ ok: boolean; role?: string; bypassRls?: boolean }> {
  try {
    const result = await client.query(
      "SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = $1",
      ["mcp_connector"],
    );
    const rows = result.rows as Array<{ rolname: string; rolbypassrls: boolean }>;
    if (rows.length === 0) {
      return { ok: false };
    }
    return { ok: !rows[0].rolbypassrls, role: rows[0].rolname, bypassRls: rows[0].rolbypassrls };
  } catch {
    return { ok: false };
  }
}
