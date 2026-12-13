// The retrieval eval: for each company, embed every rule of its policies and
// every question, rank the rules by cosine similarity, keep the top three
// above the threshold, and score:
//   foundInTop3        answerable questions whose expected (document, line) is returned
//   correctAbstentions off-topic questions that returned nothing
// It uses the Worker's own rule splitter, threshold and top-k, so it measures
// what search_sales_policy does (the SQL itself is covered by the unit tests).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { splitRules } from "../../src/policy-text.ts";
import { THRESHOLDS, TOP_K } from "../../src/search-config.ts";

/** Read a policy folder: one document per .md file; the "# " line is the title. */
export function loadPolicySet(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const text = readFileSync(path.join(dir, file), "utf8");
      const title = (/^#\s+(.+)$/m.exec(text)?.[1] ?? file.replace(/\.md$/, "")).trim();
      return { documentId: file.replace(/\.md$/, ""), title, rules: splitRules(text) };
    });
}

export function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Run the question set. `embed` is (texts) => vectors. Returns per-question
 * results and the two scores; `threshold` defaults to the embedder's own.
 * @param {{ evalFile: string, rootDir: string, embedderName: "test" | "workers-ai", embed: (texts: string[]) => Promise<number[][]>, threshold?: number }} options
 */
export async function runRetrievalEval({ evalFile, rootDir, embedderName, embed, threshold }) {
  const spec = JSON.parse(readFileSync(evalFile, "utf8"));
  const limit = threshold ?? THRESHOLDS[embedderName].policy;
  const ranked = [];
  for (const [company, folder] of Object.entries(spec.companies)) {
    const passages = loadPolicySet(path.join(rootDir, folder)).flatMap((d) =>
      d.rules.map((r) => ({ document: d.documentId, line: r.line, text: r.content })),
    );
    const passageVectors = await embed(passages.map((p) => p.text));
    const questions = spec.questions.filter((q) => q.company === company);
    const questionVectors = await embed(questions.map((q) => q.question));
    questions.forEach((q, i) => {
      const scored = passages
        .map((p, j) => ({ document: p.document, line: p.line, similarity: cosine(questionVectors[i], passageVectors[j]) }))
        .sort((x, y) => y.similarity - x.similarity)
        .slice(0, TOP_K);
      ranked.push({ ...q, scored });
    });
  }
  return { ...score(ranked, limit), threshold: limit, ranked, baseline: spec.baseline?.[embedderName] };
}

/** Score already-ranked results at a given threshold (also used to sweep thresholds). */
export function score(ranked, threshold) {
  const results = ranked.map((q) => {
    const returned = q.scored.filter((s) => s.similarity >= threshold);
    const abstained = returned.length === 0;
    const pass =
      q.expect === "abstain" ? abstained : returned.some((s) => s.document === q.expect.document && s.line === q.expect.line);
    return { company: q.company, question: q.question, expect: q.expect, pass, abstained, top: q.scored[0] };
  });
  const answerable = results.filter((r) => r.expect !== "abstain");
  const offTopic = results.filter((r) => r.expect === "abstain");
  return {
    results,
    foundInTop3: answerable.filter((r) => r.pass).length,
    answerable: answerable.length,
    correctAbstentions: offTopic.filter((r) => r.pass).length,
    offTopic: offTopic.length,
  };
}
