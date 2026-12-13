# Step 16 notes: Security hardening

Live `/mcp` URL: NOT DEPLOYED YET (see "Deployment status" below).

This step was rebuilt on 2026-12-12 from the rebuilt step 15, which carries step 14's React MCP App widgets, pgvector search, skills and Tasks, plus Events. The first step 16 build, with its notes, is kept unchanged in `legacy/`.

The threat model, every fix and the test behind each are in [SECURITY.md](SECURITY.md).

## What changed in this step

- **Confirmations for destructive tools** (`src/security.ts`). `clear_draft`, `remove_member` and `cancel_report` ask before acting:
  - **Elicitation:** a form-mode elicitation (`input_required`) asking the user to type the exact word: `CLEAR`, the member's email, or the report ID.
  - **Two-call fallback:** for clients without elicitation, the first call returns a sealed `confirmation_token` and the second sends it back.
  - **The seal:** SDK v2 `createRequestStateCodec`, keyed by the `CONFIRMATION_KEY` secret. It binds `orgId` and `userId` (through `bind`), the tool name and a SHA-256 hash of the arguments (in the signed payload, compared on the retry), and expires after 300 seconds.
- **An audit line for every tool call**: user, company, tool, time, outcome, error code and duration, to Workers Logs. No arguments, results or personal data.
- **Untrusted-data notice.** Results that carry text other people wrote start with a notice and carry `_meta["learn-mcp/untrusted-data"]`.
- **Secrets out of logs.** `src/redact.ts` (`safeError`) is used at all 27 places that log an error.
- **Tighter input.** `remove_member` now requires a valid email.
- **New tests:**
  - `test/security.test.ts` (19 tests);
  - two token tests in `test/companies.test.ts`: another audience, and expired or missing;
  - `test/helpers/confirm.ts`, which existing tests use to confirm destructive calls.

## Verification (2026-12-12)

- Typecheck (`tsc --noEmit`): PASS.
- Tests (`vitest run`): PASS, 383 of 383 in 20 files.
- Re-run in this folder (2026-12-12) after `npm ci`: `npm run typecheck` (wrangler types, tsc, tsc -p widgets) exit 0; `vitest run` 20 files, 383 tests pass; `npm run build` and `wrangler deploy --dry-run` exit 0 (all IDs still zero placeholders). Before `npm ci` this folder's `node_modules` was the first build's and the typecheck failed on missing packages; the earlier results above came from step 14's packages (the same lockfile).
- Build (`npm run build`) and dry-run (`wrangler deploy --dry-run`): PASS.
- Workers-runtime tests (`npm run test:workers`): NOT RUN. `workerd.exe` cannot start on this machine (0xC0000135, a missing DLL).
- **Not done:** per-tool OAuth scopes. The reason is in SECURITY.md ("Scopes per tool").

## Deployment status

Not deployed. Steps 14 to 21 go to a second free Cloudflare account. To do when it is ready (each needs the learner's approval):

- [ ] In the second account, create:
  - D1 `learn-mcp-step-16-auth` (apply `drizzle/`);
  - KV `learn-mcp-step-16-settings`;
  - queues `learn-mcp-step-16-order-imports`, `-order-imports-dlq`, `-events` and `-events-dlq`;
  - Hyperdrive `learn-mcp-step-16-shared` (caching off).

  Put their IDs in `wrangler.jsonc`, where they are zero placeholders now.
- [ ] Neon: branch `step-16` from `step-15`. No new migration in this step.
- [ ] Secrets: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` and the new `CONFIRMATION_KEY` (`openssl rand -base64 48`).
- [ ] Deploy, then do the manual check in SECURITY.md in Claude and ChatGPT.

## Submission items only you can do

- Screenshots `claude.png` and `chatgpt.png`: a refused request, the injection test passing, and the server working.
- The three **Reflection** lines (what you learned, what was hard and how you got past it, what you will learn next), in your own words.
