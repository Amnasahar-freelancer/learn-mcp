#!/usr/bin/env node
// Step 17: npm run evals.
//
//   1. Always: validate evals/prompts.json (free, offline).
//   2. With MCP_URL, MCP_ACCESS_TOKEN and Claude API credentials
//      (ANTHROPIC_API_KEY, or a profile from `ant auth login`):
//      a. Choice-only eval: read the tool definitions from the STAGING
//         server's tools/list, send each prompt to Claude with them, and check
//         which tool and arguments it chooses. Nothing runs on the server.
//      b. Connector run: the read-only prompts with the staging server
//         attached through the Claude API's MCP connector, which really runs
//         the tools it calls. Write tools are kept out. Widgets are not
//         returned this way: check them in the manual pass.
//   Results go to evals/results-<date>.md. Each live run costs a little.
//
// Never point MCP_URL at production, and never commit the token.
import { readFile, writeFile } from "node:fs/promises";
import Anthropic from "@anthropic-ai/sdk";
import { MODEL, parseRpcBody, resultsTable, scoreChoice, toClaudeTools, validatePrompts } from "./lib.mjs";

// Step 19: EVAL_SET=dashboard runs the 20 dashboard prompts; step 21:
// EVAL_SET=inventory runs the 25 Stockroom Inventory prompts.
const SETS = { general: ["./prompts.json", 30], dashboard: ["./dashboard-prompts.json", 20], inventory: ["./inventory-prompts.json", 25] };
const [file, expectedCount] = SETS[process.env.EVAL_SET ?? "general"] ?? SETS.general;
const prompts = JSON.parse(await readFile(new URL(file, import.meta.url), "utf8"));
const problems = validatePrompts(prompts, null, expectedCount);
if (problems.length) {
  console.error("Eval set is not valid:\n  " + problems.join("\n  "));
  process.exit(1);
}
console.log(`Eval set OK: ${prompts.length} prompts (${prompts.filter((p) => p.readOnly).length} read-only).`);

const { MCP_URL, MCP_ACCESS_TOKEN } = process.env;
if (!MCP_URL || !MCP_ACCESS_TOKEN) {
  console.log("Dry run only: set MCP_URL (your staging /mcp URL) and MCP_ACCESS_TOKEN to run the live evals.");
  console.log("No Claude API credits? Do the manual pass in claude.ai and ChatGPT and record it in evals/RESULTS.md.");
  process.exit(0);
}

// 2a. tools/list from the staging server (stateless Streamable HTTP: no session).
const res = await fetch(MCP_URL, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${MCP_ACCESS_TOKEN}` },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
});
if (!res.ok) {
  console.error(`tools/list failed: HTTP ${res.status}. Check MCP_URL and that the token is current.`);
  process.exit(1);
}
const mcpTools = parseRpcBody(res.headers.get("content-type"), await res.text())?.result?.tools ?? [];
const toolNames = new Set(mcpTools.map((t) => t.name));
const unknown = validatePrompts(prompts, toolNames);
if (unknown.length) {
  console.error("The eval set names tools the server does not list:\n  " + unknown.join("\n  "));
  process.exit(1);
}

const client = new Anthropic();
// Refusals: the API re-runs a declined request on a fallback model it picks.
const fallback = { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" };
const system = "You are a sales assistant for one company. Use the tools to answer. Pick the single best tool for the request.";

const choice = [];
for (const p of prompts) {
  let toolUse = null;
  try {
    const msg = await client.beta.messages.create({
      ...fallback,
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: "low" },
      system,
      tools: toClaudeTools(mcpTools),
      tool_choice: { type: "auto" },
      messages: [{ role: "user", content: p.prompt }],
    });
    toolUse = msg.content.find((b) => b.type === "tool_use") ?? null;
  } catch (error) {
    if (error instanceof Anthropic.APIError) console.error(`prompt ${p.id}: API error ${error.status}`);
    else throw error;
  }
  choice.push({ ...p, ...scoreChoice(p, toolUse) });
  process.stdout.write(choice.at(-1).pass ? "." : "x");
}
console.log();

// 2b. Read-only prompts through the MCP connector (the tools really run).
const connector = [];
for (const p of prompts.filter((q) => q.readOnly)) {
  let toolUse = null;
  try {
    const msg = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      output_config: { effort: "low" },
      betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system,
      mcp_servers: [{ type: "url", url: MCP_URL, name: "stockroom", authorization_token: MCP_ACCESS_TOKEN }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
      messages: [{ role: "user", content: p.prompt }],
    });
    const call = msg.content.find((b) => b.type === "mcp_tool_use");
    toolUse = call ? { name: call.name, input: call.input } : null;
  } catch (error) {
    if (error instanceof Anthropic.APIError) console.error(`prompt ${p.id}: API error ${error.status}`);
    else throw error;
  }
  connector.push({ ...p, ...scoreChoice(p, toolUse) });
  process.stdout.write(connector.at(-1).pass ? "." : "x");
}
console.log();

const date = new Date().toISOString().slice(0, 10);
const report = [`# Eval run ${date} (model ${MODEL})`, "", resultsTable(choice, "Choice-only"), "", resultsTable(connector, "MCP connector (read-only)"), ""].join("\n");
const out = new URL(`./results-${date}.md`, import.meta.url);
await writeFile(out, report);
console.log(report);
console.log(`\nWritten to evals/results-${date}.md`);

// Step 18: the release gate. With EVAL_MIN_PASS (e.g. 0.9), a choice-only pass
// rate below it fails the run, and CI does not promote the release.
const min = Number(process.env.EVAL_MIN_PASS ?? "");
if (min > 0) {
  const rate = choice.filter((r) => r.pass).length / choice.length;
  console.log(`Release gate: pass rate ${(rate * 100).toFixed(0)}% (minimum ${(min * 100).toFixed(0)}%).`);
  if (rate < min) process.exit(1);
}
