// Give the connector role a fresh password and hand it to the places that
// connect as that role, and nowhere else:
//   * the shared tier: this step's HYPERDRIVE config, pointed at the shared
//     database; the enterprise tier: HYPERDRIVE_ENTERPRISE, pointed at its
//     dedicated database. Both with query caching OFF;
//   * local development: the git-ignored .env file, as the local connection
//     strings `wrangler dev` uses for the two bindings.
// Nothing here changes anything until you run it, and it shows nothing secret.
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
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { ownerUrl, readEnvFile, stepDir, targetsFromArgs } from "./lib/config.mjs";

const ROLE = "step07_connector";
// target -> the binding in wrangler.jsonc, and the local-dev variable wrangler reads for it
const BINDINGS = {
  shared: { binding: "HYPERDRIVE", localKey: "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE" },
  enterprise: { binding: "HYPERDRIVE_ENTERPRISE", localKey: "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE" },
};

function hyperdriveIdFromWrangler(binding) {
  const text = readFileSync(path.join(stepDir, "wrangler.jsonc"), "utf8");
  const match = text.match(new RegExp(`"binding"\\s*:\\s*"${binding}"\\s*,\\s*"id"\\s*:\\s*"([0-9a-f]{32})"`));
  if (!match) throw new Error(`No ${binding} binding with an id found in wrangler.jsonc`);
  return match[1];
}

function connectorUrl(owner, password) {
  const u = new URL(owner);
  u.username = ROLE;
  u.password = password;
  return u.toString();
}

async function main() {
  // --target shared|enterprise|all: which configs to update. Without it: both (original behaviour).
  const targets = process.argv.includes("--target") ? targetsFromArgs(process.argv, { allowAll: true }) : Object.keys(BINDINGS);
  const owners = Object.fromEntries(targets.map((t) => [t, ownerUrl(t)]));
  // Resolve every Hyperdrive id BEFORE changing anything, so a missing binding stops the run with nothing changed.
  const ids = Object.fromEntries(targets.map((t) => [t, hyperdriveIdFromWrangler(BINDINGS[t].binding)]));
  const password = randomBytes(32).toString("base64url");

  // 1. Set the password. Roles belong to the whole Neon branch, so this one
  //    statement covers both databases. Refuse a role that can skip the policies.
  const client = new pg.Client({ connectionString: owners[targets[0]] });
  await client.connect();
  try {
    const role = await client.query("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1", [ROLE]);
    if (role.rowCount === 0) throw new Error(`role ${ROLE} does not exist yet: run the migrations first (npm run db:migrate -- --target all)`);
    if (role.rows[0].rolbypassrls || role.rows[0].rolsuper) throw new Error(`role ${ROLE} has BYPASSRLS or SUPERUSER; refusing to hand it to the Worker`);
    await client.query(`ALTER ROLE ${ROLE} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
  } finally {
    await client.end();
  }
  console.log(`set a new password for ${ROLE}`);

  // 2. Hyperdrive: one config per database (direct, non-pooled host; Hyperdrive pools).
  for (const target of targets) {
    const { binding } = BINDINGS[target];
    const origin = new URL(owners[target]);
    const args = [
      path.join(stepDir, "node_modules", "wrangler", "bin", "wrangler.js"),
      "hyperdrive", "update", ids[target],
      "--origin-host", origin.hostname.replace("-pooler.", "."),
      "--origin-port", origin.port || "5432",
      "--database", origin.pathname.replace(/^\//, ""),
      "--origin-user", ROLE,
      "--origin-password", password,
      "--caching-disabled",
    ];
    const result = spawnSync(process.execPath, args, { cwd: stepDir, encoding: "utf8", env: { ...process.env, CI: "true" } });
    if (result.status !== 0) {
      // wrangler's error text does not contain the password, but keep it short.
      throw new Error(`wrangler hyperdrive update (${binding}) failed: ${(result.stderr || result.stdout).split("\n").filter(Boolean).slice(-3).join(" ")}`);
    }
    console.log(`updated ${binding}: ${ROLE} on ${origin.pathname.replace(/^\//, "")}, caching disabled`);
  }

  // 3. Local development: the connection strings `wrangler dev` uses.
  const envFile = path.join(stepDir, ".env");
  const values = readEnvFile(envFile);
  for (const target of targets) values[BINDINGS[target].localKey] = connectorUrl(owners[target], password);
  writeFileSync(envFile, Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  console.log("wrote .env with the local connection strings (git-ignored)");
}

main().catch((error) => {
  console.error(`configure failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
