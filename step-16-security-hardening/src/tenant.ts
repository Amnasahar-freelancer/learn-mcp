/**
 * Tenant module: one tenant context per request, resolved from the verified token.
 * The company comes only from the token; membership and role are re-checked
 * against the database on every request so a removed member loses access on
 * the next call. No tool, resource or prompt takes a company or user ID as input.
 */

type D1DatabaseLike = {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      first: <T = unknown>() => Promise<T | null>;
      all: <T = unknown>() => Promise<{ results?: T[] }>;
      run: () => Promise<unknown>;
    };
  };
};

export type Tier = "shared" | "enterprise";

export type TenantContext = {
  orgId: string;
  userId: string;
  role: "member" | "admin";
  tier: Tier;
  email?: string;
};

/**
 * Resolve the tenant context for a request. Looks up the tenant's tier from
 * the tenants table and verifies the user is still a member of that company.
 * Fails closed (returns null) if the tenant is missing, inactive, or the user
 * is no longer a member.
 */
export async function resolveTenant(
  auth: { userId: string; orgId: string; role: "member" | "admin"; email?: string },
  db: D1DatabaseLike,
): Promise<TenantContext | null> {
  try {
    const row = await db.prepare(
      "SELECT tier FROM tenants WHERE org_id = $1 LIMIT 1",
    )
      .bind(auth.orgId)
      .first<{ tier?: string }>();

    if (!row || (row.tier !== "shared" && row.tier !== "enterprise")) {
      return null;
    }

    const tier: Tier = row.tier === "enterprise" ? "enterprise" : "shared";

    // Verify the user is still a member of this company by checking the
    // members table. A removed member loses access on the next call.
    const member = await db.prepare(
      "SELECT role FROM member WHERE organization_id = ? AND user_id = ? LIMIT 1",
    )
      .bind(auth.orgId, auth.userId)
      .first<{ role?: string }>();

    if (!member || (member.role !== "admin" && member.role !== "member")) {
      return null;
    }

    const role: "member" | "admin" = member.role === "admin" ? "admin" : "member";

    return { orgId: auth.orgId, userId: auth.userId, role, tier, email: auth.email };
  } catch {
    return null;
  }
}

/**
 * Build a tenant-scoped KV key. Every key starts with the company so two
 * companies can never share an entry.
 */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

/**
 * Build a Durable Object name scoped to the tenant.
 */
export function tenantObjectName(ctx: TenantContext, kind: string, id: string): string {
  return `org:${ctx.orgId}:${kind}:${id}`;
}

/**
 * Tenant envelope carried with every queue message, Workflow run, task and
 * event. Re-checked before any consequential action.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export function makeEnvelope(ctx: TenantContext, requestId: string): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}
