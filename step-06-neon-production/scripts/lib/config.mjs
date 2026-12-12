// Where the command-line scripts find their connection strings. Only these
// scripts use the OWNER role's connection string (it can change the schema);
// the Worker never sees it and reaches Neon only through Hyperdrive as the
// connector role. Nothing here is ever printed.
//
// .env.owner (git-ignored, see .env.owner.example):
//   OWNER_DATABASE_URL_DEV=...   the development database (local work, trying migrations)
//   OWNER_DATABASE_URL_PROD=...  the production database (behind Hyperdrive)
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

/** "dev" unless the command line says --target prod. */
export function targetFromArgs(argv = process.argv) {
  const i = argv.indexOf("--target");
  const target = i >= 0 ? argv[i + 1] : "dev";
  if (target !== "dev" && target !== "prod") throw new Error("--target must be dev or prod");
  return target;
}

export function ownerUrl(target) {
  const key = target === "prod" ? "OWNER_DATABASE_URL_PROD" : "OWNER_DATABASE_URL_DEV";
  const url = process.env[key] || readEnvFile(path.join(stepDir, ".env.owner"))[key];
  if (!url) throw new Error(`${key} is not set. Put it in .env.owner (see .env.owner.example).`);
  return url;
}

/** A safe description of a target: host and database, never the password. */
export function describeTarget(url) {
  const u = new URL(url);
  return `${u.hostname} / ${u.pathname.replace(/^\//, "")} as ${decodeURIComponent(u.username)}`;
}
