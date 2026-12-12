# Step 04 auth notes (local scaffold)

Live `/mcp` URL: https://learn-mcp-step-04.amnasahar-best.workers.dev/mcp

This step's Worker enforces Bearer auth on `/mcp` and scopes notes by `org:<orgId>:user:<userId>`.
`list_company_members` is admin-only.

## External/manual actions required (not performed by agent)
- Create D1 database: `npx wrangler d1 create learn-mcp-step-04-auth` and put the real `database_id` in `wrangler.jsonc` (do not guess).
- Create a new KV namespace for notes: `npx wrangler kv namespace create NOTES` and put its real id in `wrangler.jsonc`.
- Set secrets (do not commit): `npx wrangler secret put BETTER_AUTH_SECRET` and `npx wrangler secret put BETTER_AUTH_URL` (and any provider secrets you choose).
- Configure Better Auth with D1 adapter/bindings appropriate to your runtime, then generate/apply migrations:
  - `npx auth generate`
  - `npx wrangler d1 migrations apply learn-mcp-step-04-auth`
- Connect/sign in from Claude and ChatGPT using the deployed `/mcp` URL.

## What is implemented locally
- `/mcp` requires Bearer token; missing token returns 401 + OAuth discovery metadata headers/body.
- Identity (userId/orgId/role) is taken from verified token context (and D1 role lookup when available), never from tool args.
- Notes KV keys are tenant+user scoped; resources/prompts operate on the signed-in user's notes.
- Admin-only `list_company_members` tool returns 403-style error for members.
