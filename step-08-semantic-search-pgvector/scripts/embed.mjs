// Load a company's sales policies and product-description embeddings.
//
//   npm run embed -- <company-id> --target shared --policies company-a              DRY RUN: shows the plan
//   npm run embed -- <company-id> --target shared --policies company-a --confirm step08_shared
//   npm run embed -- <company-id> --target shared --products --confirm step08_shared
//
// --policies <set>  loads policies/<set>/*.md as that company's documents, one
//                   passage per numbered rule. A document whose rules are
//                   unchanged is skipped; a changed one is added as a NEW
//                   version (older versions are kept, never overwritten).
// --products        embeds the company's product descriptions that have no
//                   embedding yet (it never replaces an existing one).
//
// Writing needs --confirm with the exact database name, like db:seed. Each
// company is written in its own transaction with app.tenant_id set, so the
// policies' WITH CHECK refuses any row for another company. Uses the real
// model unless --embedder test (see scripts/lib/embedder.mjs).
import path from "node:path";
import pg from "pg";
import { describeTarget, ownerUrl, stepDir, targetsFromArgs } from "./lib/config.mjs";
import { embedderFromArgs, makeEmbedder } from "./lib/embedder.mjs";
import { loadPolicySet } from "./lib/retrieval.mjs";
import { asTenant } from "./lib/seed.mjs";

const ORG_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const vec = (v) => `[${v.join(",")}]`;

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function loadPolicies(client, orgId, documents, embed) {
  return asTenant(client, orgId, async () => {
    const summary = [];
    for (const doc of documents) {
      const latest = await client.query(
        `SELECT p.line, p.content FROM policy_passages p
         WHERE p.org_id = $1 AND p.document_id = $2
           AND p.version = (SELECT max(version) FROM policy_documents WHERE org_id = $1 AND document_id = $2)
         ORDER BY p.line`,
        [orgId, doc.documentId],
      );
      const same =
        latest.rows.length === doc.rules.length && latest.rows.every((r, i) => r.line === doc.rules[i].line && r.content === doc.rules[i].content);
      if (same) {
        summary.push(`${doc.documentId}: unchanged`);
        continue;
      }
      const vectors = await embed(doc.rules.map((r) => r.content));
      const { rows } = await client.query(
        "SELECT coalesce(max(version), 0) + 1 AS next FROM policy_documents WHERE org_id = $1 AND document_id = $2",
        [orgId, doc.documentId],
      );
      const version = Number(rows[0].next);
      await client.query("INSERT INTO policy_documents (org_id, document_id, version, title) VALUES ($1, $2, $3, $4)", [
        orgId,
        doc.documentId,
        version,
        doc.title,
      ]);
      for (let i = 0; i < doc.rules.length; i++) {
        await client.query(
          "INSERT INTO policy_passages (org_id, document_id, version, line, content, embedding) VALUES ($1, $2, $3, $4, $5, $6::vector)",
          [orgId, doc.documentId, version, doc.rules[i].line, doc.rules[i].content, vec(vectors[i])],
        );
      }
      summary.push(`${doc.documentId}: version ${version}, ${doc.rules.length} passages`);
    }
    return summary;
  });
}

export async function embedProducts(client, orgId, embed) {
  return asTenant(client, orgId, async () => {
    const { rows } = await client.query(
      "SELECT sku, description FROM products WHERE org_id = $1 AND description IS NOT NULL AND description_embedding IS NULL ORDER BY sku",
      [orgId],
    );
    if (rows.length === 0) return 0;
    const vectors = await embed(rows.map((r) => r.description));
    for (let i = 0; i < rows.length; i++) {
      // Only fills an empty embedding; an existing one is never replaced.
      await client.query(
        "UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND sku = $2 AND description_embedding IS NULL",
        [orgId, rows[i].sku, vec(vectors[i])],
      );
    }
    return rows.length;
  });
}

async function main() {
  const args = process.argv.slice(2);
  const valueFlags = ["--confirm", "--target", "--policies", "--embedder"];
  const orgId = args.find((a, i) => !a.startsWith("--") && !valueFlags.includes(args[i - 1]));
  const set = argValue(args, "--policies");
  const products = args.includes("--products");
  if (!orgId || (!set && !products)) {
    console.error("usage: npm run embed -- <company-id> --target shared|enterprise [--policies <set>] [--products] [--confirm <database-name>]");
    process.exit(2);
  }
  if (!ORG_ID_PATTERN.test(orgId)) throw new Error("The company ID may only contain letters, digits, '-' and '_'.");
  if (set && !/^[a-z0-9-]+$/.test(set)) throw new Error("--policies must name a folder under policies/, e.g. company-a");
  const documents = set ? loadPolicySet(path.join(stepDir, "policies", set)) : [];

  const [target] = targetsFromArgs();
  const url = ownerUrl(target);
  const database = new URL(url).pathname.replace(/^\//, "");
  const embedderName = embedderFromArgs();
  console.log(`${target}: ${describeTarget(url)}   embedder: ${embedderName}`);
  const plan = [
    set ? `${documents.length} policy documents (${documents.reduce((n, d) => n + d.rules.length, 0)} rules) from policies/${set}` : null,
    products ? "product descriptions that have no embedding yet" : null,
  ].filter(Boolean);
  if (argValue(args, "--confirm") !== database) {
    console.log(`DRY RUN: would load ${plan.join(" and ")} for company "${orgId}" in database "${database}". Nothing was changed.`);
    console.log(`To do it for real, add:  --confirm ${database}`);
    return;
  }

  const embed = makeEmbedder(embedderName);
  const client = new pg.Client({ connectionString: url, application_name: "learn-mcp-step-08-embed" });
  client.on("error", (err) => console.error("connection error:", err.message));
  await client.connect();
  try {
    if (set) for (const line of await loadPolicies(client, orgId, documents, embed)) console.log(`  ${line}`);
    if (products) console.log(`  products embedded: ${await embedProducts(client, orgId, embed)}`);
  } finally {
    await client.end();
  }
}

// Run only as a script (the tests import the functions above).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(stepDir, "scripts", "embed.mjs")) {
  main().catch((error) => {
    console.error(`embed failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
