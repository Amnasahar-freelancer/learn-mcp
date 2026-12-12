// Where the command-line scripts find their connection strings. Only these
// scripts use the OWNER role's connection string (it can change the schema);
// the Worker never sees it and reaches Neon only through Hyperdrive as the
// connector role. Nothing here is ever printed.
//
// .env.owner (git-ignored, see .env.owner.example):
//   OWNER_DATABASE_URL_SHARED=...      the shared database (standard-tier companies, row-level security)
//   OWNER_DATABASE_URL_ENTERPRISE=...  the enterprise tier's dedicated database
// Migrations run across EVERY tenant database: pass --target shared,
// --target enterprise or --target all.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const stepDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const migrationsDir = path.join(stepDir, "db", "migrations");

export function readEnvFile(file) {
  const values = {};
  if (!existsSync(file)) return values;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return values;
}

export const TARGETS = ["shared", "enterprise"];

/** The --target on the command line: shared, enterprise or (if allowAll) all. There is no default: both databases hold real tenants. */
export function targetsFromArgs(argv = process.argv, { allowAll = false } = {}) {
  const i = argv.indexOf("--target");
  const target = i >= 0 ? argv[i + 1] : undefined;
  if (target === "all" && allowAll) {
    // Every target that has an owner connection string. The enterprise database is optional.
    return TARGETS.filter((t) => hasOwnerUrl(t));
  }
  if (TARGETS.includes(target)) return [target];
  throw new Error(`--target must be ${allowAll ? "shared, enterprise or all" : "shared or enterprise"}`);
}

export function hasOwnerUrl(target) {
  const key = target === "enterprise" ? "OWNER_DATABASE_URL_ENTERPRISE" : "OWNER_DATABASE_URL_SHARED";
  return Boolean(process.env[key] || readEnvFile(path.join(stepDir, ".env.owner"))[key]);
}

export function ownerUrl(target) {
  const key = target === "enterprise" ? "OWNER_DATABASE_URL_ENTERPRISE" : "OWNER_DATABASE_URL_SHARED";
  const url = process.env[key] || readEnvFile(path.join(stepDir, ".env.owner"))[key];
  if (!url) throw new Error(`${key} is not set. Put it in .env.owner (see .env.owner.example).`);
  return url;
}

/** A safe description of a target: host and database, never the password. */
export function describeTarget(url) {
  const u = new URL(url);
  return `${u.hostname} / ${u.pathname.replace(/^\//, "")} as ${decodeURIComponent(u.username)}`;
}
