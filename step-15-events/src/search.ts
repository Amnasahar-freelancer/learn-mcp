// Search by meaning (step 08 on): sales-policy passages and product descriptions,
// with pgvector in the same Neon database and under the same row-level
// security as every other business table.
//
// Every search runs inside forTenant: one transaction with the company set
// from the verified token (never from tool input), and every query also names
// org_id = $1. A search answers only from the signed-in company's own rows,
// cites document and line, and abstains below a similarity threshold.
import { z } from "zod";
import type { Env, TenantContext } from "./env.js";
import { asErrorResult, asTextResult, bindingForTier, forTenant, type ToolResult } from "./db.js";
import { EmbeddingError, embed, embedderName, toVectorLiteral } from "./embeddings.js";
import { PolicyTextError, splitRules } from "./policy-text.js";
import { THRESHOLDS, TOP_K } from "./search-config.js";

// ---------- inputs ----------

export const searchPolicyInput = z.object({
  question: z
    .string()
    .trim()
    .min(3, "Ask a question of at least 3 characters.")
    .max(500, "Keep the question under 500 characters.")
    .describe("The user's question about the company's sales policies (discounts, returns, credit terms), in their own words."),
});

export const findProductsInput = z.object({
  description: z
    .string()
    .trim()
    .min(3, "Describe the product in at least 3 characters.")
    .max(300, "Keep the description under 300 characters.")
    .describe('What the user is looking for, in plain words, e.g. "something for keeping vaccines cold".'),
  limit: z.number().int().min(1).max(5).optional().describe("Most products to return, 1 to 5. Defaults to 3."),
});

export const addPolicyDocumentInput = z.object({
  document_id: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Use a short id of lowercase letters, digits and hyphens, e.g. returns or credit-terms.")
    .describe("A short id for the document, e.g. discounts, returns or credit-terms. Adding the same id again replaces that document."),
  title: z.string().trim().min(1).max(120).describe("The document's title, e.g. Returns policy."),
  text: z
    .string()
    .max(20_000, "The document is too large: the limit is 20,000 characters.")
    .describe('The document as numbered rules, one per line: "1. ...", "2. ...". Each rule becomes one citable passage (its line).'),
});

// ---------- helpers ----------

type PolicyHit = { document_id: string; title: string; version: number; line: number; content: string; similarity: number };
type ProductHit = { sku: string; name: string; description: string; catalog_price: string; similarity: number };

const round = (x: number) => Math.round(x * 1000) / 1000;

/** Fail closed before spending an embedding when the company's database is not bound. */
function databaseMissing(env: Env, auth: TenantContext, tool: string): Promise<ToolResult> | null {
  if (bindingForTier(env, auth.tier)?.connectionString) return null;
  return forTenant(env, auth, tool, "read", async () => asTextResult("", {}));
}

async function embedOne(env: Env, text: string, tool: string): Promise<number[] | ToolResult> {
  try {
    return (await embed(env, [text]))[0];
  } catch (error) {
    console.error(`${tool} embedding failed:`, error instanceof Error ? error.message : String(error));
    return asErrorResult("Search by meaning is unavailable right now (the embedding model did not answer). Please try again in a moment.", {
      error: "embedding_unavailable",
      tool,
    });
  }
}

// ---------- search_sales_policy ----------

export const POLICY_SEARCH_SQL = `
  WITH latest AS (
    SELECT document_id, max(version) AS version
    FROM policy_documents
    WHERE org_id = $1
    GROUP BY document_id
  )
  SELECT p.document_id, d.title, p.version, p.line, p.content,
         1 - (p.embedding <=> $2::vector) AS similarity
  FROM policy_passages AS p
  JOIN latest AS l ON l.document_id = p.document_id AND l.version = p.version
  JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id AND d.version = p.version
  WHERE p.org_id = $1
  ORDER BY p.embedding <=> $2::vector
  LIMIT ${TOP_K}`;

export async function searchSalesPolicy(env: Env, auth: TenantContext, question: string): Promise<ToolResult> {
  const tool = "search_sales_policy";
  const missing = databaseMissing(env, auth, tool);
  if (missing) return missing;
  const vector = await embedOne(env, question, tool);
  if (!Array.isArray(vector)) return vector;
  const threshold = THRESHOLDS[embedderName(env)].policy;

  return forTenant(env, auth, tool, "read", async (query) => {
    const [{ n }] = await query<{ n: number }>("SELECT count(*)::int AS n FROM policy_documents WHERE org_id = $1", [auth.orgId]);
    if (n === 0) {
      return asTextResult(
        "This company has no sales policy documents yet, so the policies can't answer this. Tell the user that, and don't guess a policy. " +
          "An admin can add one with add_policy_document.",
        { abstained: true, reason: "no_documents", passages: [], threshold },
      );
    }
    const hits = (await query<PolicyHit>(POLICY_SEARCH_SQL, [auth.orgId, toVectorLiteral(vector)])).map((h) => ({
      ...h,
      similarity: Number(h.similarity),
    }));
    const passages = hits
      .filter((h) => h.similarity >= threshold)
      .map((h) => ({ document: h.document_id, title: h.title, version: h.version, line: h.line, text: h.content, similarity: round(h.similarity) }));
    if (passages.length === 0) {
      return asTextResult(
        "No passage in this company's sales policies is close enough to this question. Tell the user the policies don't cover it; do not answer from general knowledge or guess a rule.",
        { abstained: true, reason: "below_threshold", passages: [], threshold, bestSimilarity: hits[0] ? round(hits[0].similarity) : null },
      );
    }
    const lines = passages.map((p) => `- [${p.document} line ${p.line}] (${p.title}, similarity ${p.similarity}) ${p.text}`);
    return asTextResult(
      `Passages from this company's sales policies, closest first:\n${lines.join("\n")}\n\n` +
        "Answer only from these passages, and cite each one you use as (document, line), e.g. (discounts, line 2). If they don't answer the question, say the policies don't cover it.",
      { abstained: false, passages, threshold },
    );
  });
}

// ---------- find_products ----------

export const PRODUCT_SEARCH_SQL = `
  SELECT sku, name, description, catalog_price::text AS catalog_price,
         1 - (description_embedding <=> $2::vector) AS similarity
  FROM products
  WHERE org_id = $1 AND description_embedding IS NOT NULL
  ORDER BY description_embedding <=> $2::vector
  LIMIT $3`;

export async function findProducts(env: Env, auth: TenantContext, description: string, limit = 3): Promise<ToolResult> {
  const tool = "find_products";
  const missing = databaseMissing(env, auth, tool);
  if (missing) return missing;
  const vector = await embedOne(env, description, tool);
  if (!Array.isArray(vector)) return vector;
  const threshold = THRESHOLDS[embedderName(env)].product;

  return forTenant(env, auth, tool, "read", async (query) => {
    const [{ n }] = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL",
      [auth.orgId],
    );
    if (n === 0) {
      return asTextResult(
        "This company's product descriptions are not searchable yet (no product has a description embedding), so nothing can be found by meaning. Tell the user that; list_orders and get_sales_summary still work.",
        { abstained: true, reason: "no_indexed_products", products: [], threshold },
      );
    }
    const hits = (await query<ProductHit>(PRODUCT_SEARCH_SQL, [auth.orgId, toVectorLiteral(vector), limit])).map((h) => ({
      ...h,
      similarity: Number(h.similarity),
    }));
    const products = hits
      .filter((h) => h.similarity >= threshold)
      .map((h) => ({ sku: h.sku, name: h.name, description: h.description, catalogPrice: h.catalog_price, similarity: round(h.similarity) }));
    if (products.length === 0) {
      return asTextResult(
        "No product in this company's catalog matches that description closely enough. Tell the user the catalog has nothing like it; do not suggest products that were not returned.",
        { abstained: true, reason: "below_threshold", products: [], threshold, bestSimilarity: hits[0] ? round(hits[0].similarity) : null },
      );
    }
    const lines = products.map((p) => `- ${p.sku} ${p.name} ($${p.catalogPrice}, similarity ${p.similarity}): ${p.description}`);
    return asTextResult(
      `Products from this company's catalog that match, closest first:\n${lines.join("\n")}\n\nRecommend only these, by SKU and name, and say why each fits using its description.`,
      { abstained: false, products, threshold },
    );
  });
}

// ---------- add_policy_document ----------

export async function addPolicyDocument(
  env: Env,
  auth: TenantContext,
  input: { document_id: string; title: string; text: string },
): Promise<ToolResult> {
  const tool = "add_policy_document";
  if (auth.role !== "admin") {
    return asErrorResult("Forbidden (403): only admins can add policy documents. Ask an admin to perform this action.", {
      error: "forbidden",
      status: 403,
    });
  }
  let rules;
  try {
    rules = splitRules(input.text);
  } catch (error) {
    if (error instanceof PolicyTextError) return asErrorResult(error.message, { error: "invalid_document", tool });
    throw error;
  }
  const missing = databaseMissing(env, auth, tool);
  if (missing) return missing;

  let vectors: number[][];
  try {
    vectors = await embed(env, rules.map((r) => r.content));
  } catch (error) {
    console.error(`${tool} embedding failed:`, error instanceof EmbeddingError || error instanceof Error ? error.message : String(error));
    return asErrorResult("Could not embed the document right now; nothing was saved. Please try again in a moment.", {
      error: "embedding_unavailable",
      tool,
    });
  }

  // One write transaction: the new version and all its passages, or nothing.
  // Earlier versions stay in the table (never updated or deleted); search
  // reads only the latest version of each document.
  return forTenant(env, auth, tool, "write", async (query) => {
    const [{ next }] = await query<{ next: number }>(
      "SELECT coalesce(max(version), 0) + 1 AS next FROM policy_documents WHERE org_id = $1 AND document_id = $2",
      [auth.orgId, input.document_id],
    );
    await query("INSERT INTO policy_documents (org_id, document_id, version, title) VALUES ($1, $2, $3, $4)", [
      auth.orgId,
      input.document_id,
      next,
      input.title.trim(),
    ]);
    for (let i = 0; i < rules.length; i++) {
      await query(
        "INSERT INTO policy_passages (org_id, document_id, version, line, content, embedding) VALUES ($1, $2, $3, $4, $5, $6::vector)",
        [auth.orgId, input.document_id, next, rules[i].line, rules[i].content, toVectorLiteral(vectors[i])],
      );
    }
    const replaced = next > 1;
    return asTextResult(
      `${replaced ? "Replaced" : "Added"} "${input.title.trim()}" (${input.document_id}, version ${next}) with ${rules.length} rule${rules.length === 1 ? "" : "s"}; ` +
        `search_sales_policy now answers from it and cites its lines.${replaced ? " The previous version is kept but no longer searched." : ""}`,
      { document: input.document_id, version: next, passages: rules.length, replaced },
    );
  });
}
