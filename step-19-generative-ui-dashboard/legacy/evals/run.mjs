#!/usr/bin/env node
// Eval runner. It always validates the prompt set. With ANTHROPIC_API_KEY and a
// deployed MCP server URL it can be extended to run the prompts live through the
// Claude API's MCP connector; without them it does a dry run and prints the set.
//
// Usage:
//   node evals/run.mjs                 # validate + dry run
//   ANTHROPIC_API_KEY=... MCP_URL=... node evals/run.mjs   # (live run: extend here)

import { readFile } from "node:fs/promises";

const file = new URL("./prompts.json", import.meta.url);
const prompts = JSON.parse(await readFile(file, "utf8"));

if (!Array.isArray(prompts) || prompts.length !== 30) {
  console.error(`Expected 30 prompts, found ${Array.isArray(prompts) ? prompts.length : "none"}.`);
  process.exit(1);
}
for (const p of prompts) {
  if (!p.id || !p.prompt || !p.expectedTool) {
    console.error(`Prompt ${p.id ?? "?"} is missing prompt or expectedTool.`);
    process.exit(1);
  }
}

console.log(`Eval set OK: ${prompts.length} prompts.`);
if (!process.env.ANTHROPIC_API_KEY || !process.env.MCP_URL) {
  console.log("Dry run: set ANTHROPIC_API_KEY and MCP_URL to run these through the Claude API's MCP connector.");
  console.log("Until then, do the manual pass in Claude and ChatGPT and record first-pass/final results in evals/RESULTS.md.");
  process.exit(0);
}

console.log("Live eval is not implemented in this teaching step; add the Claude MCP-connector call here.");
console.log("Prompts to run:");
for (const p of prompts) console.log(`  ${p.id}. [${p.expectedTool}] ${p.prompt}`);
