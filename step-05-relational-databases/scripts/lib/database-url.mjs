// Find the Neon connection string for the command-line scripts: the
// DATABASE_URL environment variable if set, otherwise the git-ignored
// .dev.vars file in this step folder. The value is never printed.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const stepDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVars = path.join(stepDir, ".dev.vars");
  if (existsSync(devVars)) {
    for (const line of readFileSync(devVars, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*DATABASE_URL\s*=\s*(.*)\s*$/);
      if (match) return match[1].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
  throw new Error("DATABASE_URL is not set. Put it in .dev.vars (see .dev.vars.example) or the environment.");
}

/** A safe description of the target: host and database name, no password. */
export function describeTarget(url) {
  const u = new URL(url);
  return `${u.hostname} / ${u.pathname.replace(/^\//, "") || "(default database)"}`;
}

export const migrationsDir = path.join(stepDir, "db", "migrations");
