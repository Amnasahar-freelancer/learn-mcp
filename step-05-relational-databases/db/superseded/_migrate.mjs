import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

const repo = "C:/Users/Hussain Computer/Documents/GitHub/learn-mcp";
const envText = fs.readFileSync(path.join(repo, ".env.local"), "utf8");
const line = envText.split(/\r?\n/).find((l) => l.startsWith("DATABASE_URL_UNPOOLED="));
if (!line) {
  console.error("DATABASE_URL_UNPOOLED missing from .env.local");
  process.exit(1);
}
let raw = line.slice("DATABASE_URL_UNPOOLED=".length).trim();
if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
  raw = raw.slice(1, -1);
}
const baseUrl = new URL(raw);

function urlForDb(name) {
  const u = new URL(baseUrl.toString());
  u.pathname = "/" + name;
  return u.toString();
}

const mode = process.argv[2];
const dbName = process.argv[3];
const migrationsDir = process.argv[4];

function dbLabel() {
  if (dbName === "BASE") return baseUrl.pathname.replace(/^\//, "") || "default";
  return dbName || (baseUrl.pathname.replace(/^\//, "") || "default");
}

async function main() {
  if (mode === "create") {
    const client = new Client({ connectionString: baseUrl.toString() });
    await client.connect();
    const exists = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (exists.rowCount === 0) {
      await client.query(`CREATE DATABASE "${dbName.replace(/"/g, "")}"`);
      console.log(`created database ${dbName}`);
    } else {
      console.log(`database ${dbName} already exists`);
    }
    await client.end();
    return;
  }

  if (mode === "migrate") {
    const startFile = process.argv[5] || "";
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql") && f >= startFile)
      .sort();
    const client = new Client({
      connectionString: dbName === "BASE" ? baseUrl.toString() : urlForDb(dbLabel()),
    });
    await client.connect();
    for (const f of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
      try {
        await client.query(sql);
        console.log(`ok   ${dbLabel()}  ${f}`);
      } catch (e) {
        console.error(`FAIL ${dbLabel()}  ${f}  ${e.message}`);
        await client.end();
        process.exit(2);
      }
    }
    await client.end();
    console.log(`done ${dbLabel()} (${files.length} files)`);
    return;
  }

  console.error("usage: node _migrate.mjs create <db> | migrate <db> <dir>");
  process.exit(1);
}

main().catch((e) => {
  console.error("error:", e.message);
  process.exit(3);
});
