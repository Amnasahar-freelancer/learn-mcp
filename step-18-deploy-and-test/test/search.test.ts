// Search by meaning: search_sales_policy, find_products and add_policy_document,
// called through the real MCP handler and running their real SQL (pgvector) on
// a migrated Postgres (PGlite) as the connector role, under row-level
// security. Embeddings come from the deterministic test embedder, so nothing
// here needs the network.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import type { PGlite } from "@electric-sql/pglite";
import { createMcpHandler } from "agents/mcp/server";
import { createServer, type TenantContext } from "../src/index.js";
import { EmbeddingError, assertVector, embed } from "../src/embeddings.js";
import { PolicyTextError, splitRules } from "../src/policy-text.js";
import { THRESHOLDS } from "../src/search-config.js";
import { testEmbed } from "../src/test-embedder.js";
import { copyDemoSales } from "../scripts/lib/seed.mjs";
import { embedProducts, loadPolicies } from "../scripts/embed.mjs";
import { loadPolicySet, runRetrievalEval } from "../scripts/lib/retrieval.mjs";
import { migratedDatabase, pgClientFor, pgState, resetPgState } from "./helpers/database.js";
import { makeUserStateNamespace } from "./helpers/user-state.js";

const stepDir = fileURLToPath(new URL("..", import.meta.url));
const A: TenantContext = { userId: "u-a", orgId: "co-a", role: "admin", tier: "shared" };
const A_MEMBER: TenantContext = { userId: "u-a2", orgId: "co-a", role: "member", tier: "shared" };
const B: TenantContext = { userId: "u-b", orgId: "co-b", role: "member", tier: "shared" };
const EMPTY: TenantContext = { userId: "u-e", orgId: "personal-u-e", role: "admin", tier: "shared" };
const ENT: TenantContext = { userId: "u-x", orgId: "ent-co", role: "admin", tier: "enterprise" };

const noD1 = { prepare: () => { throw new Error("D1 not used in this test"); } };
const env = { DB: noD1, EMBEDDER: "test", HYPERDRIVE: { connectionString: "postgresql://step08_connector:secret@hyperdrive.local:5432/step10" } } as any;
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function callTool(auth: TenantContext, name: string, args: Record<string, unknown> = {}, testEnv = env) {
  const handler = createMcpHandler(() => createServer(testEnv, auth), { route: "/mcp" });
  const res = await handler(
    new Request("https://test.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: META } }),
    }),
    testEnv,
    { waitUntil() {}, passThroughOnException() {} } as never,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: { content: { text: string }[]; structuredContent?: any; isError?: boolean } }).result;
}

const embedTest = async (texts: string[]) => texts.map(testEmbed);
const rulesOf = (set: string) => loadPolicySet(path.join(stepDir, "policies", set)).flatMap((d) => d.rules.map((r) => r.content));
let db: PGlite;

beforeAll(async () => {
  db = await migratedDatabase();
  const owner = pgClientFor(db);
  await embedProducts(owner, "demo-org", embedTest);
  await copyDemoSales(owner, A.orgId); // products come with descriptions and embeddings
  await copyDemoSales(owner, B.orgId);
  await loadPolicies(owner, A.orgId, loadPolicySet(path.join(stepDir, "policies", "company-a")), embedTest);
  await loadPolicies(owner, B.orgId, loadPolicySet(path.join(stepDir, "policies", "company-b")), embedTest);
  // B also has a product A does not have, to prove product search stays in its company.
  await db.exec(`SELECT set_config('app.tenant_id', 'co-b', false);
    INSERT INTO products (org_id, sku, name, category_id, catalog_price, description)
    SELECT 'co-b', 'FRZ-9', 'Chest Freezer', category_id, 399, 'A chest freezer for frozen food and ice cream, minus 18 degrees.'
    FROM categories WHERE org_id = 'co-b' LIMIT 1;
    SELECT set_config('app.tenant_id', '', false);`);
  await embedProducts(owner, B.orgId, embedTest);
});

beforeEach(() => {
  resetPgState(db);
  // Step 11: a fresh UserState namespace per test (write tools check the per-user rate limit in it).
  env.USER_STATE = makeUserStateNamespace().namespace;
});

// ---------- search_sales_policy ----------

describe("search_sales_policy", () => {
  it("returns up to three passages, closest first, each with document, line and similarity, and tells the model to cite", async () => {
    const res = await callTool(A, "search_sales_policy", { question: "Can I give a new customer 15% off their first order?" });
    expect(res.isError).toBeFalsy();
    const { abstained, passages, threshold } = res.structuredContent;
    expect(abstained).toBe(false);
    expect(threshold).toBe(THRESHOLDS.test.policy);
    expect(passages.length).toBeGreaterThan(0);
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(passages[0]).toMatchObject({ document: "discounts", line: 3, title: "Discount policy", version: 1 });
    expect(passages[0].text).toMatch(/welcome discount/);
    for (let i = 1; i < passages.length; i++) expect(passages[i - 1].similarity).toBeGreaterThanOrEqual(passages[i].similarity);
    for (const p of passages) expect(p.similarity).toBeGreaterThanOrEqual(threshold);
    expect(res.content[0].text).toMatch(/\[discounts line 3\]/);
    expect(res.content[0].text).toMatch(/cite each one you use as \(document, line\)/);
  });

  it("gives each company its own rule for the same question", async () => {
    const q = { question: "Can I give a new customer a discount on their first order?" };
    const a = (await callTool(A, "search_sales_policy", q)).structuredContent;
    const b = (await callTool(B, "search_sales_policy", q)).structuredContent;
    expect(a.passages[0].text).toMatch(/welcome discount/);
    expect(b.passages[0]).toMatchObject({ document: "discounts", line: 2 });
    expect(b.passages[0].text).toMatch(/do not receive a discount/);
  });

  it("never returns another company's passage, for any question in the set", async () => {
    const onlyA = rulesOf("company-a").filter((r) => !rulesOf("company-b").includes(r));
    const onlyB = rulesOf("company-b").filter((r) => !rulesOf("company-a").includes(r));
    const questions = JSON.parse((await import("node:fs")).readFileSync(path.join(stepDir, "evals", "retrieval.json"), "utf8")).questions;
    for (const { question } of questions) {
      const a = (await callTool(A, "search_sales_policy", { question })).structuredContent.passages.map((p: any) => p.text);
      const b = (await callTool(B, "search_sales_policy", { question })).structuredContent.passages.map((p: any) => p.text);
      for (const t of a) expect(onlyB, question).not.toContain(t);
      for (const t of b) expect(onlyA, question).not.toContain(t);
    }
  });

  it("abstains below the threshold, with no passages and a message not to guess", async () => {
    const res = await callTool(A, "search_sales_policy", { question: "What is the dress code for staff working in the warehouse?" });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ abstained: true, reason: "below_threshold", passages: [] });
    expect(res.structuredContent.bestSimilarity).toBeLessThan(THRESHOLDS.test.policy);
    expect(res.content[0].text).toMatch(/policies don't cover it/);
  });

  it("abstains for a company with no policy documents (and never shows another company's)", async () => {
    const res = await callTool(EMPTY, "search_sales_policy", { question: "Can I give a new customer 15% off?" });
    expect(res.structuredContent).toMatchObject({ abstained: true, reason: "no_documents", passages: [] });
  });

  it("runs in a READ ONLY transaction with the company set, and sends the question only as an embedding parameter", async () => {
    const sneaky = "discount'); DROP TABLE policy_passages; --";
    const res = await callTool(A, "search_sales_policy", { question: sneaky });
    expect(res.isError).toBeFalsy();
    const texts = pgState.log.map((l) => l.text);
    expect(texts).toContain("BEGIN READ ONLY");
    expect(pgState.log.find((l) => l.text.includes("set_config"))?.params).toEqual(["co-a"]);
    expect(texts.join("\n")).not.toContain("DROP TABLE");
    expect(JSON.stringify(pgState.log.map((l) => l.params))).not.toContain("DROP TABLE");
    expect((await db.query("SELECT count(*)::int AS n FROM policy_passages")).rows[0]).toEqual({ n: 30 });
  });

  it("validates the question", async () => {
    for (const question of ["", "hi", "x".repeat(501)]) {
      const res = await callTool(A, "search_sales_policy", { question });
      expect(res.isError, JSON.stringify(question)).toBe(true);
    }
  });
});

// ---------- find_products ----------

describe("find_products", () => {
  it("finds a product by what it is for, from its description", async () => {
    const res = await callTool(A, "find_products", { description: "something for keeping vaccines and medicine cold" });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.abstained).toBe(false);
    expect(res.structuredContent.products[0]).toMatchObject({ sku: "GAD-C" });
    expect(res.structuredContent.products[0].description).toMatch(/cooler box/);
    expect(res.content[0].text).toMatch(/Recommend only these/);
  });

  it("stays inside the company: B's freezer is never offered to A", async () => {
    const q = { description: "chest freezer for frozen food and ice cream", limit: 5 };
    const a = (await callTool(A, "find_products", q)).structuredContent.products.map((p: any) => p.sku);
    const b = (await callTool(B, "find_products", q)).structuredContent.products.map((p: any) => p.sku);
    expect(b[0]).toBe("FRZ-9");
    expect(a).not.toContain("FRZ-9");
  });

  it("abstains when nothing in the catalog is close", async () => {
    const res = await callTool(A, "find_products", { description: "diesel engine oil for lorries" });
    expect(res.structuredContent).toMatchObject({ abstained: true, reason: "below_threshold", products: [] });
  });

  it("says so when the company's products have no embeddings yet", async () => {
    const res = await callTool(EMPTY, "find_products", { description: "a cooler box" });
    expect(res.structuredContent).toMatchObject({ abstained: true, reason: "no_indexed_products" });
  });

  it("respects the limit", async () => {
    const res = await callTool(B, "find_products", { description: "storage bin crate for stock shelves", limit: 1 });
    expect(res.structuredContent.products).toHaveLength(1);
    expect((await callTool(B, "find_products", { description: "bins", limit: 6 })).isError).toBe(true);
  });
});

// ---------- add_policy_document ----------

describe("add_policy_document", () => {
  const doc = {
    document_id: "delivery",
    title: "Delivery policy",
    text: "# Delivery\nHow we deliver.\n1. Orders placed before 2pm ship the same day.\n2. Delivery is free for orders over 200 dollars,\n   otherwise a flat 15 dollar delivery charge applies.\n",
  };

  it("is admin-only: a member is refused and nothing is written", async () => {
    const res = await callTool(A_MEMBER, "add_policy_document", doc);
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ error: "forbidden", status: 403 });
    expect(pgState.clientsOpened).toBe(0);
  });

  it("adds one passage per rule (continuation lines join their rule) and search cites it", async () => {
    const res = await callTool(A, "add_policy_document", doc);
    expect(res.isError, JSON.stringify(res)).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ document: "delivery", version: 1, passages: 2, replaced: false });
    const found = await callTool(A, "search_sales_policy", { question: "Is delivery free for big orders over 200 dollars?" });
    expect(found.structuredContent.passages[0]).toMatchObject({ document: "delivery", line: 2 });
    expect(found.structuredContent.passages[0].text).toBe("Delivery is free for orders over 200 dollars, otherwise a flat 15 dollar delivery charge applies.");
    // B never sees A's new document.
    const b = await callTool(B, "search_sales_policy", { question: "Is delivery free for big orders over 200 dollars?" });
    expect(JSON.stringify(b.structuredContent)).not.toContain("delivery charge");
  });

  it("replaces a document in search by adding a new version; the old version is kept, not deleted", async () => {
    const res = await callTool(A, "add_policy_document", {
      document_id: "delivery",
      title: "Delivery policy",
      text: "1. Orders placed before noon ship the same day.\n2. Delivery is free for every order, whatever its size.",
    });
    expect(res.structuredContent).toMatchObject({ version: 2, replaced: true });
    const found = await callTool(A, "search_sales_policy", { question: "Is delivery free for big orders?" });
    const texts = found.structuredContent.passages.map((p: any) => p.text);
    expect(texts).toContain("Delivery is free for every order, whatever its size.");
    expect(texts.join(" ")).not.toContain("200 dollars");
    expect(found.structuredContent.passages.filter((p: any) => p.document === "delivery").every((p: any) => p.version === 2)).toBe(true);
    const versions = await db.query("SELECT version, count(*)::int AS n FROM policy_passages WHERE org_id = 'co-a' AND document_id = 'delivery' GROUP BY 1 ORDER BY 1");
    expect(versions.rows).toEqual([{ version: 1, n: 2 }, { version: 2, n: 2 }]);
  });

  it("refuses documents without numbered rules, out of order, or too large", async () => {
    const bad = async (text: string) => callTool(A, "add_policy_document", { document_id: "bad", title: "Bad", text });
    expect((await bad("Just a paragraph with no rules.")).structuredContent.error).toBe("invalid_document");
    expect((await bad("1. one\n3. three")).structuredContent.error).toBe("invalid_document");
    expect((await bad(Array.from({ length: 51 }, (_, i) => `${i + 1}. rule ${i + 1}`).join("\n"))).structuredContent.error).toBe("invalid_document");
    expect((await bad(`1. ${"x".repeat(1001)}`)).structuredContent.error).toBe("invalid_document");
    const huge = await bad("1. " + "y".repeat(20_001));
    expect(huge.isError).toBe(true);
    expect(huge.content[0].text).toMatch(/too large|20,000/);
    const badId = await callTool(A, "add_policy_document", { document_id: "../etc", title: "x", text: "1. a" });
    expect(badId.isError).toBe(true);
    expect((await db.query("SELECT count(*)::int AS n FROM policy_documents WHERE document_id = 'bad'")).rows[0]).toEqual({ n: 0 });
  });

  it("saves nothing when the embedding model fails", async () => {
    const failing = { ...env, EMBEDDER: undefined, AI: { run: async () => { throw new Error("model down"); } } };
    const res = await callTool(A, "add_policy_document", { document_id: "flaky", title: "Flaky", text: "1. A rule." }, failing);
    expect(res.structuredContent).toMatchObject({ error: "embedding_unavailable" });
    expect(pgState.clientsOpened).toBe(0);
  });
});

// ---------- tiers and failure ----------

describe("enterprise tier and failures", () => {
  it("an enterprise company fails closed on every search tool, before any embedding is computed", async () => {
    let calls = 0;
    const spyEnv = { ...env, EMBEDDER: undefined, AI: { run: async () => { calls++; return { data: [testEmbed("x")] }; } } };
    for (const [tool, args] of [
      ["search_sales_policy", { question: "discount for new customers" }],
      ["find_products", { description: "cooler box" }],
      ["add_policy_document", { document_id: "x", title: "X", text: "1. A rule." }],
    ] as const) {
      const res = await callTool(ENT, tool, args, spyEnv);
      expect(res.structuredContent, tool).toMatchObject({ error: "database_not_configured" });
    }
    expect(calls).toBe(0);
    expect(pgState.clientsOpened).toBe(0);
  });

  it("uses the AI binding with bge-m3 when not in test mode", async () => {
    const seen: string[] = [];
    const aiEnv = { ...env, EMBEDDER: undefined, AI: { run: async (model: string, input: { text: string[] }) => { seen.push(model); return { data: input.text.map(testEmbed) }; } } };
    const res = await callTool(A, "search_sales_policy", { question: "late payment interest" }, aiEnv);
    expect(res.isError).toBeFalsy();
    expect(seen).toEqual(["@cf/baai/bge-m3"]);
    // Production thresholds apply with the real model.
    expect(res.structuredContent.threshold).toBe(THRESHOLDS["workers-ai"].policy);
  });

  it("returns a clear error when the model is unavailable", async () => {
    const res = await callTool(A, "find_products", { description: "cooler" }, { ...env, EMBEDDER: undefined, AI: undefined });
    expect(res.structuredContent).toMatchObject({ error: "embedding_unavailable" });
  });
});

// ---------- building blocks ----------

describe("embeddings", () => {
  it("embed() fails loudly unless every text gets exactly 1,024 finite numbers", async () => {
    const withData = (data: unknown) => ({ AI: { run: async () => ({ data }) } }) as any;
    await expect(embed(withData([new Array(1023).fill(0.1)]), ["a"])).rejects.toThrow(EmbeddingError);
    await expect(embed(withData([new Array(1024).fill(Number.NaN)]), ["a"])).rejects.toThrow(/finite/);
    await expect(embed(withData([new Array(1024).fill(0)]), ["a"])).rejects.toThrow(/zeros/);
    await expect(embed(withData([testEmbed("a")]), ["a", "b"])).rejects.toThrow(/1 vectors for 2 texts/);
    await expect(embed(withData(undefined), ["a"])).rejects.toThrow(EmbeddingError);
    expect(await embed(withData([testEmbed("a")]), ["a"])).toHaveLength(1);
    expect(() => assertVector("nope", "x")).toThrow(EmbeddingError);
  });

  it("batches large inputs and keeps their order", async () => {
    const sizes: number[] = [];
    const ai = { AI: { run: async (_m: string, { text }: { text: string[] }) => { sizes.push(text.length); return { data: text.map(testEmbed) }; } } } as any;
    const texts = Array.from({ length: 120 }, (_, i) => `rule ${i}`);
    const out = await embed(ai, texts);
    expect(sizes).toEqual([50, 50, 20]);
    expect(out[119]).toEqual(testEmbed("rule 119"));
  });

  it("the test embedder is deterministic, unit-length and 1,024 long", () => {
    const v = testEmbed("Returns within 30 days");
    expect(v).toHaveLength(1024);
    expect(v).toEqual(testEmbed("Returns within 30 days"));
    expect(Math.abs(Math.hypot(...v) - 1)).toBeLessThan(1e-9);
    expect(testEmbed("")).toHaveLength(1024);
  });
});

describe("splitRules", () => {
  it("splits numbered rules, joins continuation lines, and ignores the heading", () => {
    expect(splitRules("# Title\nIntro.\n1. First\n   more\n2) Second\n\n3. Third")).toEqual([
      { line: 1, content: "First more" },
      { line: 2, content: "Second" },
      { line: 3, content: "Third" },
    ]);
  });
  it("rejects empty, unnumbered and out-of-order documents", () => {
    for (const t of ["", "   ", "no rules here", "2. starts at two", "1. a\n2. b\n2. b again"]) expect(() => splitRules(t)).toThrow(PolicyTextError);
  });
  it("every sample policy splits into five rules", () => {
    for (const set of ["company-a", "company-b"]) {
      for (const d of loadPolicySet(path.join(stepDir, "policies", set))) expect(d.rules, `${set}/${d.documentId}`).toHaveLength(5);
    }
  });
});

// ---------- the question set (CI) ----------

describe("retrieval question set", () => {
  it("has twelve questions: six per company, five answerable and one off-topic each", async () => {
    const spec = JSON.parse((await import("node:fs")).readFileSync(path.join(stepDir, "evals", "retrieval.json"), "utf8"));
    expect(spec.questions).toHaveLength(12);
    for (const company of ["company-a", "company-b"]) {
      const qs = spec.questions.filter((q: any) => q.company === company);
      expect(qs).toHaveLength(6);
      expect(qs.filter((q: any) => q.expect === "abstain")).toHaveLength(1);
      // Every expected citation exists in that company's policies.
      const docs = loadPolicySet(path.join(stepDir, spec.companies[company]));
      for (const q of qs.filter((q: any) => q.expect !== "abstain")) {
        expect(docs.find((d) => d.documentId === q.expect.document)?.rules.some((r) => r.line === q.expect.line), q.question).toBe(true);
      }
    }
  });

  it("does not drop below the recorded baseline with the test embedder (CI gate)", async () => {
    const report = await runRetrievalEval({
      evalFile: path.join(stepDir, "evals", "retrieval.json"),
      rootDir: stepDir,
      embedderName: "test",
      embed: embedTest,
    });
    expect(report.foundInTop3).toBeGreaterThanOrEqual(report.baseline.foundInTop3);
    expect(report.correctAbstentions).toBeGreaterThanOrEqual(report.baseline.correctAbstentions);
    expect(report.baseline.foundInTop3).toBeGreaterThan(0); // a real baseline is recorded
  });
});
