// Types shared by the auth module, the tenant module and the tools.

export type D1PreparedStatement = {
  bind: (...values: unknown[]) => D1PreparedStatement;
  first: <T = unknown>() => Promise<T | null>;
  all: <T = unknown>() => Promise<{ results?: T[] }>;
  run: () => Promise<unknown>;
};

export type D1DatabaseLike = {
  prepare: (query: string) => D1PreparedStatement;
};

/** The part of Cloudflare's Hyperdrive binding this server uses. */
export type HyperdriveLike = {
  /** A connection string to Hyperdrive's pool; it logs in as the connector role. */
  connectionString: string;
};

export type Env = {
  /** D1: sign-in data only (users, sessions, OAuth clients, companies, members). */
  DB: D1DatabaseLike;
  /** Neon, through Hyperdrive, as the least-privilege connector role. The Worker holds no connection string of its own. */
  HYPERDRIVE?: HyperdriveLike;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
};

export type Role = "member" | "admin";

/** Who is calling, resolved once per request from the verified token and D1. */
export type AuthContext = {
  userId: string;
  orgId: string;
  role: Role;
  email?: string;
};
