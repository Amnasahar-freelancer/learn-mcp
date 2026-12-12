// Give the connector role a fresh password and hand it to the two places that
// connect as that role, and nowhere else:
//   * production: this step's Hyperdrive config (wrangler.jsonc's HYPERDRIVE
//     binding), pointed at the production database, with query caching OFF;
//   * development: the git-ignored .env file, as the local connection string
//     `wrangler dev` uses for the HYPERDRIVE binding.
//
//   npm run db:configure-hyperdrive
//
// Run it after migration 006 has created the role in both databases, and again
// whenever you want to rotate the password. The password is generated here,
// never printed, and never written to a committed file.
//
// Why caching is off (book lesson 19.9): Hyperdrive's cache keys on the query
// text and parameters. Our queries depend on app.tenant_id, set inside the
// transaction, which the cache doesn't see, so a cached answer for one company
// could be served to another.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { ownerUrl, readEnvFile, stepDir } from "./lib/config.mjs";

const ROLE = "step06_connector";
const LOCAL_KEY = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";

function hyperdriveIdFromWrangler() {
  const text = readFileSync(path.join(stepDir, "wrangler.jsonc"), "utf8");
  const match = text.match(/"binding"\s*:\s*"HYPERDRIVE"\s*,\s*"id"\s*:\s*"([0-9a-f]{32})"/);
  if (!match) throw new Error("No HYPERDRIVE binding with an id found in wrangler.jsonc");
  return match[1];
}

function connectorUrl(owner, password) {
  const u = new URL(owner);
  u.username = ROLE;
  u.password = password;
  return u.toString();
}

async function main() {
  const prodOwner = ownerUrl("prod");
  const devOwner = ownerUrl("dev");
  const password = randomBytes(32).toString("base64url");

  // 1. Set the password (roles belong to the whole Neon branch, so this one
  //    statement covers both databases).
  const client = new pg.Client({ connectionString: prodOwner });
  await client.connect();
  try {
    const role = await client.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [ROLE]);
    if (role.rowCount === 0) throw new Error(`role ${ROLE} does not exist yet: run the migrations first`);
    if (role.rows[0].rolbypassrls) throw new Error(`role ${ROLE} has BYPASSRLS; refusing to hand it to the Worker`);
    await client.query(`ALTER ROLE ${ROLE} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }
  console.log(`set a new password for ${ROLE}`);

  // 2. Production: update Hyperdrive (direct, non-pooled host; Hyperdrive pools).
  const prod = new URL(prodOwner);
  const args = [
    path.join(stepDir, "node_modules", "wrangler", "bin", "wrangler.js"),
    "hyperdrive", "update", hyperdriveIdFromWrangler(),
    "--origin-host", prod.hostname.replace("-pooler.", "."),
    "--origin-port", prod.port || "5432",
    "--database", prod.pathname.replace(/^\//, ""),
    "--origin-user", ROLE,
    "--origin-password", password,
    "--caching-disabled",
  ];
  const result = spawnSync(process.execPath, args, { cwd: stepDir, encoding: "utf8" });
  if (result.status !== 0) {
    // wrangler's error text does not contain the password, but keep it short.
    throw new Error(`wrangler hyperdrive update failed: ${(result.stderr || result.stdout).split("\n").filter(Boolean).slice(-3).join(" ")}`);
  }
  console.log(`updated Hyperdrive: ${ROLE} on ${prod.pathname.replace(/^\//, "")}, caching disabled`);

  // 3. Development: the local connection string for `wrangler dev`.
  const envFile = path.join(stepDir, ".env");
  const values = readEnvFile(envFile);
  values[LOCAL_KEY] = connectorUrl(devOwner, password);
  writeFileSync(envFile, Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  console.log(`${existsSync(envFile) ? "wrote" : "created"} .env with the local connection string (git-ignored)`);
}

main().catch((error) => {
  console.error(`configure failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
