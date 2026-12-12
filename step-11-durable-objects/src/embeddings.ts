// Embeddings: text to 1,024 numbers with bge-m3 on Workers AI (the AI
// binding), or the deterministic test embedder when EMBEDDER=test.
import type { Env } from "./env.js";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, type EmbedderName } from "./search-config.js";
import { testEmbed } from "./test-embedder.js";

/** Workers AI accepts a batch of texts; keep each call comfortably small. */
const BATCH = 50;

export class EmbeddingError extends Error {}

export function embedderName(env: Env): EmbedderName {
  return env.EMBEDDER === "test" ? "test" : "workers-ai";
}

/** Check one vector: exactly 1,024 finite numbers, not all zero. */
export function assertVector(v: unknown, where: string): number[] {
  if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(`${where}: expected ${EMBEDDING_DIMENSIONS} numbers, got ${Array.isArray(v) ? v.length : typeof v}.`);
  }
  if (!v.every((x) => typeof x === "number" && Number.isFinite(x))) throw new EmbeddingError(`${where}: not all numbers are finite.`);
  if (!v.some((x) => x !== 0)) throw new EmbeddingError(`${where}: the vector is all zeros.`);
  return v as number[];
}

/**
 * Embed texts, in order. Fails loudly (EmbeddingError) unless every text gets
 * exactly one vector of 1,024 finite numbers: a short or missing vector would
 * otherwise be stored and silently ruin search.
 */
export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (embedderName(env) === "test") return texts.map((t, i) => assertVector(testEmbed(t), `text ${i + 1}`));
  if (!env.AI) throw new EmbeddingError("The AI binding is not configured.");
  const out: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH) {
    const batch = texts.slice(start, start + BATCH);
    const result = (await env.AI.run(EMBEDDING_MODEL, { text: batch })) as { data?: unknown };
    const data = result?.data;
    if (!Array.isArray(data) || data.length !== batch.length) {
      throw new EmbeddingError(`Workers AI returned ${Array.isArray(data) ? data.length : "no"} vectors for ${batch.length} texts.`);
    }
    data.forEach((v, i) => out.push(assertVector(v, `text ${start + i + 1}`)));
  }
  return out;
}

/** pgvector's text form: [0.1,0.2,...]. Sent as a query parameter, never spliced into SQL. */
export function toVectorLiteral(v: number[]): string {
  return `[${v.join(",")}]`;
}
