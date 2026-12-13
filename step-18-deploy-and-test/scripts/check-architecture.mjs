#!/usr/bin/env node
// Step 17: the architecture check. Each rule below is one boundary from
// ARCHITECTURE.md that a text search can enforce. It prints every violation
// as "rule: file:line: code" and exits 1; it exits 2 (never 0) if a folder it
// must search is missing, so a moved folder can't make it pass by accident.
//
// What it CANNOT catch (review these by hand): a rule broken through an
// indirection (a helper re-exporting the driver, a dynamic import, a string
// built at run time), a tool that leaks another company's data through
// correct-looking code, and anything outside src/ and widgets/src/.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Each rule: a pattern, the files allowed to contain it, and why. */
export const RULES = [
  {
    id: "R1 driver-in-db-only",
    why: "Only src/db.ts imports the Postgres driver; tools reach Neon through runAsTenant/forTenant.",
    pattern: /from\s+["']pg["']|require\(\s*["']pg["']\s*\)|import\s+pg\b/,
    allowed: ["src/db.ts"],
  },
  {
    id: "R2 tenant-set-in-db-only",
    why: "Only src/db.ts opens a transaction and sets app.tenant_id (set_config).",
    pattern: /set_config\s*\(|["'`]BEGIN( READ ONLY)?["'`]/,
    allowed: ["src/db.ts"],
  },
  {
    id: "R3 no-tenant-ids-in-tool-input",
    why: "No tool input schema has an orgId or userId field: the company and user come only from the verified token.",
    pattern: /\b(orgId|org_id|userId|user_id|organizationId)\s*:\s*z\./,
    allowed: [],
    // Only inside a tool's input: an inline inputSchema, or a schema named
    // ...Input. Queue and Workflow envelopes (…MessageSchema, envelopeSchema)
    // must carry the tenant, and are re-checked by their handlers.
    inToolInput: true,
  },
  {
    id: "R4 durable-object-names-via-helper",
    why: "Durable Object stubs are made only in src/user-state-client.ts, from the tenant helper's name.",
    pattern: /\.(idFromName|getByName)\s*\(/,
    allowed: ["src/user-state-client.ts", "src/env.ts"],
  },
  {
    id: "R5 settings-kv-in-tenant-only",
    why: "The per-company settings cache (SETTINGS KV) is read and written only by src/tenant.ts, with org-prefixed keys.",
    pattern: /\bSETTINGS\s*\??\.\s*(get|put|delete|list)\s*\(/,
    allowed: ["src/tenant.ts"],
  },
  {
    id: "R6 secrets-read-in-few-places",
    why: "Secrets are read from env only by the modules that need them.",
    pattern: /env\.(BETTER_AUTH_SECRET|CONFIRMATION_KEY|STRIPE_[A-Z_]+)\b/,
    allowed: ["src/auth.ts", "src/index.ts", "src/security.ts", "src/billing.ts"],
  },
  {
    id: "R7 widgets-stay-in-the-browser",
    why: "Widgets (widgets/src) never import server modules or the driver: they get data only from tool results.",
    pattern: /from\s+["'](pg|\.\.\/\.\.\/src\/[^"']*|\.\.\/src\/[^"']*)["']/,
    allowed: [],
    scope: "widgets/src",
  },
];

const SCOPES = ["src", "widgets/src"];

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|mjs|js)$/.test(e.name) && !e.name.endsWith(".generated.ts")) out.push(p);
  }
  return out;
}

/** Is line i inside an inputSchema or a const named ...Input? (Nearest declaration above it wins.) */
function insideToolInput(lines, i) {
  for (let j = i; j >= Math.max(0, i - 40); j--) {
    if (/\binputSchema\s*:/.test(lines[j])) return true;
    const decl = /\b(?:const|let|var)\s+(\w+)\s*=/.exec(lines[j]);
    if (decl) return /Input$/.test(decl[1]);
  }
  return false;
}

/** Check a tree; returns the violations (tests call this on a fixture tree). */
export function checkTree(root = ROOT) {
  const files = {};
  for (const scope of SCOPES) {
    const dir = join(root, scope);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      const err = new Error(`folder missing: ${scope}`);
      err.code = "MISSING";
      throw err;
    }
    for (const f of walk(dir)) files[relative(root, f).replace(/\\/g, "/")] = readFileSync(f, "utf8");
  }
  const violations = [];
  for (const rule of RULES) {
    const scope = rule.scope ?? "src";
    for (const [file, text] of Object.entries(files)) {
      if (!file.startsWith(scope + "/") || rule.allowed.includes(file)) continue;
      text.split("\n").forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return; // comments describe rules; they don't break them
        if (rule.pattern.test(line) && (!rule.inToolInput || insideToolInput(text.split("\n"), i))) violations.push({ rule: rule.id, why: rule.why, file, line: i + 1, code: line.trim().slice(0, 120) });
      });
    }
  }
  return violations;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let violations;
  try {
    violations = checkTree();
  } catch (error) {
    console.error(`Architecture check could not run: ${error.message}`);
    process.exit(2);
  }
  if (violations.length) {
    console.error(`Architecture check FAILED: ${violations.length} violation(s). See ARCHITECTURE.md.`);
    for (const v of violations) console.error(`  ${v.rule}: ${v.file}:${v.line}: ${v.code}\n    (${v.why})`);
    process.exit(1);
  }
  console.log(`Architecture check passed: ${RULES.length} rules, no boundary crossed.`);
}
