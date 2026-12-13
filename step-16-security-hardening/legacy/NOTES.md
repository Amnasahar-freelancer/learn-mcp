# Step 16: Security Hardening

Live `/mcp` URL: TODO_AFTER_DEPLOY

## What was built
- `SECURITY.md`: the threat model, each risk with its fix, and the test that proves it.
- `src/security.ts`:
  - Sealed confirmations: HMAC-SHA256 over `orgId|userId|tool|argsHash|expiresAt`, with a
    five-minute expiry. A token cannot be reused, tampered with, or moved to another company.
  - `redact` / `auditRecord`: strip secret-looking keys and connection strings.
  - `looksLikeInjection` / `asData`: outsider text is treated as data and only flagged, never run.
- `remove_member` now uses the two-call confirmation pattern: the first call returns a sealed
  `confirmation_state` and changes nothing; the second verifies it and then removes.
- Existing hardening kept: tight Zod schemas, RLS + explicit `org_id` on every query, re-checked
  membership in queues and Workflow steps, CSV size caps, no secrets in tool results.

## Verification done
- `npx tsc --noEmit` clean.
- `npm test`: 58 tests pass, including accepted/tampered/expired/cross-company confirmation
  tokens, redaction, injection detection, and the `remove_member` two-call flow.
- `npx wrangler deploy --dry-run`: bundles and shows the Workflow and DO.

## Important limitation to record
The auth path is the bootcamp's local `x-test-auth` backdoor, not real Better Auth. Deploying
this step for real means wiring Better Auth (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, D1) and
adding issuer/audience validation in `getTenantContext`. The confirmation secret already reads
`BETTER_AUTH_SECRET` when present.

## Still needs the learner
- Replace `REPLACE_WITH_STEP_16_*`, apply migrations, deploy.
- Screenshot a refused request and the injection test passing in Claude and ChatGPT.
- Tag `step-16-done`.

## Reflection (you write this in your own words)
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:

## Verification status (2026-12-12)

Checked by Claude Code on the learner's machine. Nothing here was deployed.

- Typecheck (`tsc --noEmit`): PASS.
- Tests (`vitest run`): PASS, 58 of 58. These run in Node with stand-ins, not in the Workers runtime.
- Dry-run build (`wrangler deploy --dry-run`): PASS.
- Live deployment: NOT DEPLOYED. `https://learn-mcp-step-16.amnasahar-best.workers.dev/mcp` returns Cloudflare error 1042 (no Worker).
- OAuth, database, live tools and live tenant isolation: NOT TESTED, because there is no deployment.

### Blockers

1. **Hyperdrive limit.** The Cloudflare account uses 10 of the Free plan's 10 Hyperdrive configs (steps 06 to 12). This step has no config of its own, and `wrangler.jsonc` still has placeholder IDs for D1 and Hyperdrive, so it must not be deployed yet.
2. **Built on the old step 14.** This step's code descends from the old step 14 (now in `step-14-tasks/legacy/`), not the current step 14. It has no React widgets through `@modelcontextprotocol/ext-apps` (its widgets are hand-written HTML strings) and no pgvector search. Rebuilding it from the current step 14 needs the learner's approval, because it replaces this step's code.
3. **Workers runtime unavailable on this machine.** `workerd.exe` exits with 0xC0000135 (a DLL is missing; the Microsoft Visual C++ Redistributable x64 is likely needed), so `wrangler dev` and Workers-runtime tests cannot run here.
