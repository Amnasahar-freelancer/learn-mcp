# Architecture: the server's boundaries

When coding agents write most of the code, nobody reads every line, so the shape of the server is governed instead (book lesson 15.10). These rules are proposals taken from what the code does today. **You decide each one** (keep, change or drop), and you own this file: an agent may propose a change to a rule, but never change a rule and the code it governs in the same commit.

`scripts/check-architecture.sh` (which runs `scripts/check-architecture.mjs`) enforces every rule a text search can check. CI runs it on every push (`.github/workflows/step-18-deploy.yml`), and `test/step17.test.ts` proves it fails on a planted violation.

## Rules

| Rule | Boundary | Allowed only in | Checked by the script? |
| --- | --- | --- | --- |
| R1 | Import the Postgres driver (`pg`) | `src/db.ts` | Yes |
| R2 | Open a transaction (`BEGIN`) or set the tenant (`set_config`) | `src/db.ts` (`runAsTenant`, `forTenant`) | Yes |
| R3 | An `orgId`/`userId` field in a tool's input schema | nowhere (queue and Workflow envelopes carry the tenant, and their handlers re-check it) | Yes |
| R4 | Make a Durable Object stub (`idFromName`, `getByName`) | `src/user-state-client.ts`, from the name the tenant helper builds (`org:<orgId>:user:<userId>`) | Yes |
| R5 | Read or write the settings KV (`SETTINGS`) | `src/tenant.ts`, with `org:<orgId>:` keys | Yes |
| R6 | Read a secret from `env` (`BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, `STRIPE_*`) | `src/auth.ts`, `src/index.ts`, `src/security.ts` (and `src/billing.ts` from step 20) | Yes |
| R7 | Widgets import server code or the driver | nowhere: widgets get data only from tool results | Yes |
| R8 | Every tool call goes through `instrumentTools` (audit line, untrusted-data notice) | `createServer` calls it before registering tools | No: review |
| R9 | Background work re-checks the user's current membership and role before each consequential action | queue consumers, the Workflow, the events consumer | No: tests (`tenancy`, `reports`, `imports`, `events`) |

## What the check cannot catch

A rule broken through an indirection (a module that re-exports the driver, a dynamic `import()`, a name built at run time), a query that is correct-looking but leaks another company's data (the cross-tenant tests catch those), and anything outside `src/` and `widgets/src/`. A missing folder makes the check exit 2, never pass.

## How to run it

```bash
npm run check:architecture        # or: bash scripts/check-architecture.sh
```

To see it fail on purpose: add `import { Client } from "pg";` to `src/orders.ts`, run the check, write the failure it prints in `NOTES.md`, then undo the edit.
