#!/usr/bin/env node
// Post-deploy smoke test. Confirms a deployed /mcp endpoint answers the handful of
// requests a client makes first, and that the tenant isolation tool set is present.
//
// Usage: node scripts/smoke.mjs https://your-worker.example.com/mcp
// (Add an Authorization header with SMOKE_TOKEN if required by your auth setup.)

const url = process.argv[2] || process.env.MCP_URL;
if (!url) {
  console.error("Usage: node scripts/smoke.mjs <https://host/mcp>");
  process.exit(1);
}

const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
if (process.env.SMOKE_TOKEN) headers.authorization = `Bearer ${process.env.SMOKE_TOKEN}`;

async function rpc(method, params = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const text = await res.text();
  // Streamable HTTP may answer as SSE; take the data line.
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const body = line ? JSON.parse(line.slice(5)) : JSON.parse(text);
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

const tools = await rpc("tools/list");
const names = new Set((tools.tools || []).map((t) => t.name));
const required = ["create_order", "list_orders", "get_task", "list_recent_events"];
const missing = required.filter((n) => !names.has(n));
if (missing.length) {
  console.error(`Smoke test failed: missing tools: ${missing.join(", ")}`);
  process.exit(1);
}
console.log(`Smoke test passed: ${names.size} tools on ${url}`);
