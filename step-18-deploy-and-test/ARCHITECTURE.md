# Architecture: the server's boundaries

When coding agents write most of the code, nobody reads every line, so we govern the
shape of the server instead. These are the boundaries; `scripts/check-architecture.mjs`
(also `scripts/check-architecture.sh`) enforces the first one and CI runs it on every push.

## Boundaries

1. **The database driver is confined to the database layer.** Only `src/db.ts` (the
   `PgClient` type) and `src/index.ts` (`tenantRouter`/`forTenant`) may import `pg` or
   `./db.js`. Tools, workflows, queues, security and observability code never touch the
   driver directly; they call `tenantRouter` and `forTenant`.

2. **The tenant comes from the verified token only.** `src/tenant.ts` resolves the company,
   user and role once per request. No tool takes `org_id` or `user_id` as input, and no key
   is built without the company prefix (`tenantKey`, `tenantObjectName`).

3. **Every business query is tenant-scoped.** Queries go through `forTenant`, which sets
   `app.tenant_id` per transaction; RLS is forced on every business table.

4. **Long work is not held in a request.** Queues, the Workflow and the task registry own
   background work; handlers re-check membership before consequential actions.

5. **Secrets never leave the security layer unredacted.** Logs and audit records go through
   `redact`/`buildToolLog`.

## Enforced today

- Boundary 1 is checked by `scripts/check-architecture.mjs`. A deliberate `import { Client }
  from "pg"` in any other file under `src/` makes the check fail with the file and line.

## How to run

```bash
node scripts/check-architecture.mjs   # or: npm run check:architecture
```

CI: `.github/workflows/step-17-ci.yml` runs the typecheck, the tests (including the
cross-tenant suite) and this check on every push and pull request.
