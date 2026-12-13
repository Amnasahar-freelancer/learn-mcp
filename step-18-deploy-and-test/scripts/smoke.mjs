#!/usr/bin/env node
// Step 18: a smoke test to run right after every deploy (and in CI after the
// staging deploy). It needs no sign-in and changes nothing:
//   1. GET /            -> 200, JSON naming this server
//   2. POST /mcp        -> 401 with a WWW-Authenticate header (OAuth required)
//   3. protected resource metadata -> 200, naming this server's /mcp
//   4. authorization server metadata -> 200
// Usage: node scripts/smoke.mjs https://learn-mcp-step-18-staging.<you>.workers.dev
const base = (process.argv[2] ?? process.env.SMOKE_URL ?? "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(base)) {
  console.error("Usage: node scripts/smoke.mjs <base URL of the deployed Worker>");
  process.exit(2);
}

const checks = [];
async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, why: error instanceof Error ? error.message : String(error) });
  }
}
function expect(cond, why) {
  if (!cond) throw new Error(why);
}

await check("GET / names the server", async () => {
  const r = await fetch(`${base}/`);
  expect(r.status === 200, `status ${r.status}`);
  const body = await r.json();
  expect(typeof body.name === "string" && body.name.startsWith("learn-mcp-step-18"), `name ${body.name}`);
});
await check("POST /mcp without a token is refused with WWW-Authenticate", async () => {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(r.status === 401, `status ${r.status}`);
  expect(r.headers.get("www-authenticate"), "no WWW-Authenticate header");
});
await check("protected resource metadata", async () => {
  const r = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
  expect(r.status === 200, `status ${r.status}`);
  const body = await r.json();
  expect(body.resource === `${base}/mcp`, `resource ${body.resource}`);
});
await check("authorization server metadata", async () => {
  const r = await fetch(`${base}/.well-known/oauth-authorization-server`);
  expect(r.status === 200, `status ${r.status}`);
});

for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.ok ? "" : `: ${c.why}`}`);
const failed = checks.filter((c) => !c.ok).length;
console.log(failed ? `${failed} smoke check(s) failed: roll back (npm run rollback) or fix forward.` : "Smoke test passed.");
process.exit(failed ? 1 : 0);
