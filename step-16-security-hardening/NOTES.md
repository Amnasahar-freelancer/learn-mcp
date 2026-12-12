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
