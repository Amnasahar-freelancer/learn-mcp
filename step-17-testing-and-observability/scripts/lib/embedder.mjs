// Embeddings for the command-line scripts: the same model as the Worker
// (bge-m3 on Workers AI, called over Cloudflare's REST API), or the
// deterministic test embedder when EMBEDDER=test (CI, no network).
//
// Credentials for the real model come from the environment or the git-ignored
// .env.owner, and are never printed:
//   WORKERS_AI_API_TOKEN   a Cloudflare API token with Workers AI read access.
//                          Deliberately NOT CLOUDFLARE_API_TOKEN, which
//                          Wrangler would also pick up for deploys.
//   WORKERS_AI_ACCOUNT_ID  the Cloudflare account ID.
import path from "node:path";
import { readEnvFile, stepDir } from "./config.mjs";
import { testEmbed } from "../../src/test-embedder.ts";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from "../../src/search-config.ts";

const BATCH = 50;

function credential(name) {
  return process.env[name] || readEnvFile(path.join(stepDir, ".env.owner"))[name] || "";
}

function check(v, where) {
  if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
    throw new Error(`${where}: expected ${EMBEDDING_DIMENSIONS} finite numbers from the embedder`);
  }
  return v;
}

/** "test" or "workers-ai": --embedder on the command line, else EMBEDDER, else the real model. */
export function embedderFromArgs(argv = process.argv) {
  const i = argv.indexOf("--embedder");
  const name = i >= 0 ? argv[i + 1] : process.env.EMBEDDER === "test" ? "test" : "workers-ai";
  if (name !== "test" && name !== "workers-ai") throw new Error("--embedder must be test or workers-ai");
  return name;
}

/** Returns an async (texts) => vectors function for the named embedder. */
export function makeEmbedder(name) {
  if (name === "test") return async (texts) => texts.map((t, i) => check(testEmbed(t), `text ${i + 1}`));
  const token = credential("WORKERS_AI_API_TOKEN");
  const account = credential("WORKERS_AI_ACCOUNT_ID");
  if (!token || !account) {
    throw new Error("Set WORKERS_AI_API_TOKEN and WORKERS_AI_ACCOUNT_ID (environment or .env.owner) to use the real model, or pass --embedder test.");
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${EMBEDDING_MODEL}`;
  return async (texts) => {
    const out = [];
    for (let start = 0; start < texts.length; start += BATCH) {
      const batch = texts.slice(start, start + BATCH);
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ text: batch }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body?.success) {
        const message = body?.errors?.[0]?.message ?? `HTTP ${res.status}`;
        throw new Error(`Workers AI embedding failed: ${message}`);
      }
      const data = body.result?.data;
      if (!Array.isArray(data) || data.length !== batch.length) throw new Error("Workers AI returned the wrong number of vectors");
      data.forEach((v, i) => out.push(check(v, `text ${start + i + 1}`)));
    }
    return out;
  };
}
