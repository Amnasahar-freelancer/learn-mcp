// Step 17: the pure parts of the eval runner (no network), so tests can check them.

export const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";

/**
 * Validate the prompt set's shape; returns a list of problems (empty = OK).
 * @param {any[]} prompts
 * @param {Set<string> | null} [toolNames]
 * @returns {string[]}
 */
export function validatePrompts(prompts, toolNames = null, expectedCount = 30) {
  const problems = [];
  if (!Array.isArray(prompts)) return ["prompts.json is not an array"];
  if (prompts.length !== expectedCount) problems.push(`expected ${expectedCount} prompts, found ${prompts.length}`);
  const ids = new Set();
  for (const p of prompts) {
    if (!Number.isInteger(p.id) || ids.has(p.id)) problems.push(`prompt ${p.id}: missing or duplicate id`);
    ids.add(p.id);
    if (typeof p.prompt !== "string" || p.prompt.length < 5) problems.push(`prompt ${p.id}: no prompt text`);
    if (typeof p.expectedTool !== "string") problems.push(`prompt ${p.id}: no expectedTool`);
    if (typeof p.readOnly !== "boolean") problems.push(`prompt ${p.id}: readOnly must be true or false`);
    if (toolNames && !toolNames.has(p.expectedTool)) problems.push(`prompt ${p.id}: unknown tool ${p.expectedTool}`);
  }
  return problems;
}

/** Score one model choice: right tool, and every expected argument present with the same value. */
export function scoreChoice(prompt, toolUse) {
  if (!toolUse) return { pass: false, reason: "no tool called" };
  if (toolUse.name !== prompt.expectedTool) return { pass: false, reason: `called ${toolUse.name}` };
  for (const [k, v] of Object.entries(prompt.expectedArgs ?? {})) {
    // Step 19: an expected array (the dashboard's panels) passes when the
    // model chose at least those items, in any order.
    const got = toolUse.input?.[k];
    if (Array.isArray(v) && Array.isArray(got) && v.every((x) => got.includes(x))) continue;
    if (JSON.stringify(got) !== JSON.stringify(v)) return { pass: false, reason: `argument ${k} was ${JSON.stringify(toolUse.input?.[k])}` };
  }
  return { pass: true, reason: "" };
}

/** MCP tool definitions (from tools/list) as Claude API tools. */
export function toClaudeTools(mcpTools) {
  return mcpTools.map((t) => ({ name: t.name, description: t.description ?? "", input_schema: t.inputSchema ?? { type: "object", properties: {} } }));
}

/** A markdown results table. */
export function resultsTable(rows, title) {
  const passed = rows.filter((r) => r.pass).length;
  const lines = [`### ${title}: ${passed} / ${rows.length} passed`, "", "| # | Prompt | Expected | Result |", "| --- | --- | --- | --- |"];
  for (const r of rows) lines.push(`| ${r.id} | ${r.prompt.replace(/\|/g, "\\|")} | ${r.expectedTool} | ${r.pass ? "pass" : `FAIL: ${r.reason}`} |`);
  return lines.join("\n");
}

/** Parse a Streamable HTTP response body (plain JSON or SSE) into the JSON-RPC message. */
export function parseRpcBody(contentType, body) {
  if ((contentType ?? "").includes("text/event-stream")) {
    const data = body.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean);
    return JSON.parse(data.at(-1) ?? "{}");
  }
  return JSON.parse(body);
}
