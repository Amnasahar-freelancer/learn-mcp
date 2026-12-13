#!/usr/bin/env node
// Fails when a boundary in ARCHITECTURE.md is crossed.
// Boundary 1: only the database layer may touch the driver. That is src/db.ts
// (the type) and src/index.ts (tenantRouter/forTenant). Any other file under
// src/ importing the `pg` driver or `./db.js` is a violation.

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const DRIVER_ALLOWED = new Set(["db.ts", "index.ts"]);
const DRIVER_IMPORT = /from\s+["'](pg|\.\/db\.js)["']/;

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else if (entry.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

const violations = [];
for (const file of await walk(SRC)) {
  const name = relative(SRC, file).replace(/\\/g, "/");
  if (DRIVER_ALLOWED.has(name)) continue;
  const lines = (await readFile(file, "utf8")).split("\n");
  lines.forEach((line, i) => {
    if (DRIVER_IMPORT.test(line)) violations.push(`${name}:${i + 1}: ${line.trim()}`);
  });
}

if (violations.length > 0) {
  console.error("Architecture check failed: the database driver is imported outside the database layer.");
  console.error("Only src/db.ts and src/index.ts may import pg or ./db.js. See ARCHITECTURE.md.");
  for (const v of violations) console.error("  " + v);
  process.exit(1);
}
console.log("Architecture check passed: no boundary crossed.");
