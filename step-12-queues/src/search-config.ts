// Search settings shared by the Worker, the embed script and the retrieval
// eval, so the eval measures exactly what the server does. No imports.

/** The embedding model and its size. The question and the passages must use the same model. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

/** How many passages a search returns at most. */
export const TOP_K = 3;

/**
 * The lowest cosine similarity (1 = same direction) that still counts as an
 * answer. Below it the search abstains. Each embedder has its own scale, so
 * each has its own thresholds; "workers-ai" was tuned with npm run
 * eval:retrieval on the real model (see NOTES.md).
 */
export const THRESHOLDS = {
  // Measured on bge-m3 (2026-12-11, NOTES.md "Measuring retrieval"). Policy:
  // the eval is 10/10 and 2/2 from 0.475 to 0.625; 0.55 is the middle. Product:
  // 0.45 let 7 of 12 off-topic requests through; 0.575 abstains on all 12 and
  // finds 11 of 12 (prefer no suggestion to a wrong one).
  "workers-ai": { policy: 0.55, product: 0.575 },
  test: { policy: 0.25, product: 0.2 },
} as const;

export type EmbedderName = keyof typeof THRESHOLDS;
