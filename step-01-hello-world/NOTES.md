# Step 01 notes — Hello World

Live `/mcp` URL: https://learn-mcp-step-01.amnasahar-best.workers.dev/mcp

## What was built

Minimal remote MCP server on Cloudflare Workers with two tools: `greet` and `get_time`. Uses `createMcpHandler` from `agents/mcp/server` with Streamable HTTP transport at `/mcp`.

## Tools

- `greet` — Returns a personalized greeting.
- `get_time` — Returns the current date and time in a requested IANA timezone.

## Tests

`npm test` — Vitest unit tests pass.
`npx tsc --noEmit` — Clean, no TypeScript errors.

## Deployment

Deployed to Cloudflare Workers as `learn-mcp-step-01`. MCP endpoint at `/mcp` responds to Streamable HTTP protocol requests (initialize, tools/list, tools/call).

## Reflection

What I learned: how to build a minimal remote MCP server on Cloudflare Workers using the MCP SDK and Streamable HTTP transport.
What was hard: ensuring the MCP handler is created once at module level for stateless operation per the 2026-07-28 spec.
What I will learn next: tool design patterns and validation with Zod schemas.
