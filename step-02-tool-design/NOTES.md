# Step 02 notes — Tool Design

Live `/mcp` URL: https://learn-mcp-step-02.amnasahar-best.workers.dev/mcp

## What was built

MCP notes server using Cloudflare Workers and KV. Four tools: `list_notes`, `get_note`, `create_note`, `delete_note`. Notes are stored in Workers KV with tenant-scoped keys. Zod 4 schemas validate all inputs.

## Tools

- `list_notes` — List notes with optional tag filter and limit.
- `get_note` — Get full content of a note by ID.
- `create_note` — Create a new note with title, content, and tag.
- `delete_note` — Delete a note by ID (destructive).

## Tests

`npm test` — Vitest unit tests pass.
`npx tsc --noEmit` — Clean, no TypeScript errors.

## Deployment

Deployed to Cloudflare Workers as `learn-mcp-step-02`. KV namespace `NOTES` bound. MCP endpoint at `/mcp` verified with Streamable HTTP protocol.

## Reflection

What I learned: how to design MCP tools with proper input validation, annotations (readOnlyHint, destructiveHint, idempotentHint), and structured content responses.
What was hard: managing the notes index in KV and handling concurrent writes.
What I will learn next: resources and prompts as additional MCP primitives.
