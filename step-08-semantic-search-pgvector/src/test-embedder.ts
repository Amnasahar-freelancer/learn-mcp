// A deterministic, offline stand-in for the embedding model, for unit tests
// and CI: no network, no Cloudflare login, the same numbers every run.
//
// It is NOT a language model. It hashes words (after a light clean-up) and
// neighbouring word pairs into 1,024 buckets, so texts that share words point
// the same way and their cosine similarity is high. That is enough to test
// citing, abstaining, ranking and tenant isolation; how well search
// understands meaning is measured with the real model (npm run eval:retrieval).
//
// This file has no imports, so the Node scripts can load it directly too.

export const TEST_EMBEDDING_DIMENSIONS = 1024;

const STOP_WORDS = new Set(
  ("a an and are as at be by can do does for from has have how i if in is it its of on or our so that the their them " +
    "there this to up us we what when which who will with you your my me any than then into about over may")
    .split(" "),
);

function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function testTokens(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9%]+/g) ?? []).filter((w) => !STOP_WORDS.has(w)).map(stem);
}

/** FNV-1a, 32-bit. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** One text to a unit-length vector of 1,024 numbers. */
export function testEmbed(text: string): number[] {
  const v = new Array<number>(TEST_EMBEDDING_DIMENSIONS).fill(0);
  const tokens = testTokens(text);
  const add = (feature: string, weight: number) => {
    const h = hash(feature);
    v[h % TEST_EMBEDDING_DIMENSIONS] += (h & 0x80000000 ? -1 : 1) * weight;
  };
  tokens.forEach((t, i) => {
    add(`w:${t}`, 1);
    if (i > 0) add(`b:${tokens[i - 1]}_${t}`, 0.5);
  });
  // A small constant feature, so an empty or all-stop-word text is still a
  // valid (non-zero) vector rather than a division by zero.
  add("__bias__", 0.05);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}
