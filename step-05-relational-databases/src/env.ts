// Types shared by the auth module, the database helper and the tools.

export type D1PreparedStatement = {
  bind: (...values: unknown[]) => D1PreparedStatement;
  first: <T = unknown>() => Promise<T | null>;
  all: <T = unknown>() => Promise<{ results?: T[] }>;
  run: () => Promise<unknown>;
};

export type D1DatabaseLike = {
  prepare: (query: string) => D1PreparedStatement;
};

export type Env = {
  /** D1: sign-in data only (users, sessions, OAuth clients, companies, members). */
  DB: D1DatabaseLike;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  /** Neon: the business database. A Wrangler secret, never committed. */
  DATABASE_URL?: string;
};

export type Role = "member" | "admin";

/** Who is calling, resolved once per request from the verified token and D1. */
export type AuthContext = {
  userId: string;
  orgId: string;
  role: Role;
  email?: string;
};
