# Security: threat model, fixes and the tests that prove them

This is the hardened version of the Stockroom sales server. Every risk below names
the fix in the code and the test that proves it (`npm test`).

## Assets and trust boundaries
- **Business data** (orders, customers, products, reports, events, imports) lives in Neon
  behind row-level security, reached only through the tenant router.
- **Auth data** lives in D1. **Small per-user state** lives in the `UserState` Durable Object.
  **Long jobs** are Workflow runs. **Events** are durable rows.
- **Untrusted input**: tool arguments from the model, outsider-written text (imported customer
  or product names, CSV), and anything in the OAuth token other than what is verified.

## Risks, fixes and proof

1. **Cross-company read or write (IDOR).** A guessed order/report/task/import ID from another
   company must reveal nothing.
   - Fix: every query filters `org_id = current_setting('app.tenant_id', true)` and RLS is
     forced; the company comes only from the verified token, never tool input; no tool accepts
     `org_id`/`user_id`.
   - Proof: `test/tenancy/cross-tenant.test.ts` (all tools), and the task/report tests that a
     foreign run/task is `not_found`.

2. **Reusing or forging a destructive confirmation.** A confirmation token must be bound to the
   company, user, tool and arguments, expire, and resist tampering.
   - Fix: `src/security.ts` seals an HMAC-SHA256 token over
     `orgId|userId|tool|argsHash|expiresAt`. `remove_member` returns a token first and changes
     nothing, then verifies it on the second call.
   - Proof: `test/security.test.ts` — untouched token accepted; tampered, expired and
     other-company tokens refused.

3. **Stale authority in background work.** A user removed or demoted after starting a job must
   not have it continue.
   - Fix: queue messages, Workflow steps and email imports re-check membership right before each
     consequential action (step 12 `processImportBatch`, step 13 `publish-report`).
   - Proof: `test/import-consumer.test.ts` (removed user's batch refused) and the report
     publish re-check in `SalesReportWorkflow`.

4. **Prompt injection from outsider-written text.** Text imported from a file or written by a
   customer must be treated as data, not as instructions.
   - Fix: outsider text is only ever stored or shown as data; `looksLikeInjection` flags
     instruction-like values so a tool can warn, and nothing in the server evals tool text.
   - Proof: `test/security.test.ts` — instruction-like text is detected and still never executed;
     normal product text is not flagged.

5. **Secrets leaking into logs or results.** Connection strings, tokens and keys must never be
   returned.
   - Fix: `redact` removes secret-looking keys and connection strings; `auditRecord` wraps log
     data with redaction.
   - Proof: `test/security.test.ts` — token, api key and database URL are redacted.

6. **Oversized or malformed input.** Huge or malformed arguments can exhaust memory or the model
   context.
   - Fix: tight Zod schemas on every tool (length caps, enums, `min`/`max`). CSV imports cap
     characters and rows (`IMPORT_MAX_CHARS`, `IMPORT_MAX_ROWS`).
   - Proof: schema limits in `src/index.ts` and the CSV parsing tests in
     `test/order-import.test.ts`.

7. **Wrong-audience token.** A token minted for another service must not authenticate here.
   - Fix: the token is verified before the tenant is resolved, and the company/user/role are
     re-read from the database each request. In this bootcamp's local mode the `x-test-auth`
     backdoor stands in for Better Auth (see NOTES.md); deploy with real Better Auth configured
     (`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`) and add the audience check in `getTenantContext`.

## Out of scope here (later steps)
- Full OAuth audience/issuer validation with Better Auth and SSO (step 4 wiring, production).
- Rate limiting is present for writes (UserState DO); tune limits per plan in step 20.
