// npm run eval:retrieval                       the real model (needs WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID)
// npm run eval:retrieval -- --embedder test    the deterministic test embedder (CI)
// add --sweep to see both scores at a range of thresholds, for tuning.
//
// Exits 1 if found-in-top-3 or correct abstentions drop below the baseline
// recorded for that embedder in evals/retrieval.json.
import path from "node:path";
import { stepDir } from "./lib/config.mjs";
import { embedderFromArgs, makeEmbedder } from "./lib/embedder.mjs";
import { runRetrievalEval, score } from "./lib/retrieval.mjs";

async function main() {
  const embedderName = embedderFromArgs();
  const report = await runRetrievalEval({
    evalFile: path.join(stepDir, "evals", "retrieval.json"),
    rootDir: stepDir,
    embedderName,
    embed: makeEmbedder(embedderName),
  });
  console.log(`embedder: ${embedderName}   threshold: ${report.threshold}`);
  for (const r of report.results) {
    const want = r.expect === "abstain" ? "abstain" : `${r.expect.document}:${r.expect.line}`;
    const got = r.abstained ? "abstained" : `${r.top.document}:${r.top.line}`;
    console.log(`${r.pass ? "PASS" : "FAIL"}  [${r.company}] best ${r.top.similarity.toFixed(3)}  want ${want.padEnd(16)} got ${got.padEnd(16)} ${r.question}`);
  }
  console.log(`\nfound in top 3:      ${report.foundInTop3}/${report.answerable}`);
  console.log(`correct abstentions: ${report.correctAbstentions}/${report.offTopic}`);

  if (process.argv.includes("--sweep")) {
    console.log("\nthreshold  found  abstain");
    for (let t = 0.2; t <= 0.801; t += 0.025) {
      const s = score(report.ranked, t);
      console.log(`  ${t.toFixed(3)}    ${String(s.foundInTop3).padStart(2)}/${s.answerable}   ${s.correctAbstentions}/${s.offTopic}`);
    }
  }

  const base = report.baseline ?? { foundInTop3: 0, correctAbstentions: 0 };
  const dropped = report.foundInTop3 < base.foundInTop3 || report.correctAbstentions < base.correctAbstentions;
  console.log(`baseline:            ${base.foundInTop3} found, ${base.correctAbstentions} abstentions -> ${dropped ? "DROPPED" : "ok"}`);
  if (dropped) process.exit(1);
}

main().catch((error) => {
  console.error(`eval failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
