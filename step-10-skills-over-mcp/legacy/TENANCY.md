# Tenancy Decision Record — Step 07

## Isolation models compared

| Model | Isolation | Cost | Migrations | Noisy neighbours | Compliance |
|-------|-----------|------|------------|------------------|------------|
| Shared schema + row-level security | Good (database-enforced) | Lowest | One migration for all | One tenant can slow others | OK for most |
| Schema per tenant | Stronger | Medium | One per schema | Medium | Better |
| Database (Neon project) per tenant | Strongest | Highest | One per database | None | Best |

## Decision

**Shared schema with row-level security for most companies** (small distributors on the shared plan).

**Dedicated Neon database for enterprise tier** (one large retailer that requires its own database for compliance).

The choice is hidden behind a **tenant router**: shared-tier companies connect through the shared Hyperdrive config; enterprise companies connect through their own Hyperdrive config pointing at their own Neon database. Tool code never knows which tier it is using.

## Data access points and tenant context

Every touchpoint with company data receives the tenant context from the verified token:

- **MCP tools** (`describe_schema`, `list_orders`, `get_sales_summary`, `create_order`, `answer_business_question`, `compare_designs`): tenant context set via `set_config('app.tenant_id', $1, true)` inside each transaction; row-level security enforces `org_id = current_setting('app.tenant_id', true)` on every table.
- **Company tools** (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, `list_company_members`): operate on the `tenants` and `member` tables in D1, scoped to the caller's `orgId`.
- **Workers KV**: settings cached under `org:<orgId>:settings` (built with `tenantKey()`).
- **Durable Objects**: named `org:<orgId>:<kind>:<id>` (built with `tenantObjectName()`).
- **Queue messages, Workflow runs, tasks, events**: carry a `TenantEnvelope` (`{ orgId, userId, requestId }`) re-checked before any consequential action.

## Company life cycle

- **Create**: a `tenants` row is inserted on sign-up (tier `shared` by default, `enterprise` for dedicated database customers).
- **Invite**: `invite_member` records a pending membership; the invitee accepts on a signed-in page. No email is sent by the server.
- **Switch company**: no `switch_company` tool exists. The company comes from the token chosen at connect time; the user reconnects to work in a different company.
- **Remove member**: `remove_member` deletes the membership row; the removed member loses access on their next call (membership and role are re-checked against D1 on every request).
- **Close company**: not implemented in this step; would soft-delete the `tenants` row and revoke all memberships.

## Per-company SSO

Per-company single sign-on (via Better Auth's SSO plugin) is documented as optional. A company's OIDC provider can be linked to its organization so staff signing in through it land in that company with the member role. This differs from the step 4 setup because the provider is bound to a specific organization rather than being global.

## Cross-tenant test results

The suite in `test/tenancy/cross-tenant.test.ts` runs two companies (shared-tier `org-1` and enterprise `ent-org`) and verifies:

- Missing or forged tokens are rejected (fail closed).
- Each company resolves to the correct tier from the token.
- The tenant router selects the correct Hyperdrive binding per tier.
- No tool input schema contains `org_id` or `orgId` (company context never comes from tool input).
- `list_my_companies` returns only the caller's own company.
- `get_company_settings` returns settings cached in KV.
- Admin-only tools refuse non-admin callers.
- `remove_member` refuses self-removal.

All 16 tests pass: `npm test`.

## SSO note

The server sends no invitation email. An invite is accepted only by a signed-in user whose verified email matches the invitation. This limitation is recorded here because Better Auth's organization plugin endpoints expect a signed-in browser session, not the connector's OAuth token.
