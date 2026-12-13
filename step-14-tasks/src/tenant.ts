// The tenant module: one tenant context per request.
//
//   * The company, user and role come only from the verified token and D1.
//     No tool, resource or prompt takes a company or user ID as input.
//   * Membership and role are re-checked in D1 on every request (resolveTenant
//     in auth.ts), so a removed or demoted member loses access on the next call.
//   * The tier (shared or enterprise) comes from the tenant registry in D1. A
//     company with no row is "shared", never "unknown": the shared database is
//     protected by row-level security, so a missing row can only ever give a
//     company less, not someone else's data.
//   * Every name that is not the database (KV keys, Durable Object names,
//     queue and Workflow envelopes) is built here and starts with the company.
import { resolveTenant } from "./auth.js";
import type { AuthContext, Env, Role, Tier, TenantContext } from "./env.js";
import { invitationIdForCode, newInvitationCode } from "./companies.js";
import { asErrorResult, asTextResult, type ToolResult } from "./db.js";

export type { TenantContext, Tier } from "./env.js";

/** The tier and settings of one company, as stored in D1's tenant_registry. */
export type CompanySettings = { currency: string; fiscalYearStart: number; salesThreshold: number };

export const DEFAULT_SETTINGS: CompanySettings = { currency: "USD", fiscalYearStart: 1, salesThreshold: 0 };
const SETTINGS_TTL_SECONDS = 60;

/**
 * Build the tenant context from verified token claims. Fails closed: no
 * membership, an unknown role, or a D1 error all mean "no access" (null).
 */
export async function resolveTenantContext(claims: Record<string, unknown>, env: Env): Promise<TenantContext | null> {
  const auth = await resolveTenant(claims, env);
  if (!auth) return null;
  try {
    const row = await env.DB.prepare("SELECT tier FROM tenant_registry WHERE org_id = ? LIMIT 1")
      .bind(auth.orgId)
      .first<{ tier?: string }>();
    const tier: Tier = row?.tier === "enterprise" ? "enterprise" : "shared";
    return { ...auth, tier };
  } catch (error) {
    console.error("tenant tier lookup failed:", error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** A tenant-scoped key for Workers KV: always starts with the company. */
export function tenantKey(ctx: Pick<AuthContext, "orgId">, ...parts: string[]): string {
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

/** A tenant-scoped Durable Object name (used from step 11 on). */
export function tenantObjectName(ctx: Pick<AuthContext, "orgId">, kind: string, id: string): string {
  return `org:${ctx.orgId}:${kind}:${id}`;
}

/** Carried with every queue message, Workflow run, task and event (steps 12 to 16), and re-checked before any consequential action. */
export type TenantEnvelope = { orgId: string; userId: string; requestId: string };

export function makeEnvelope(ctx: AuthContext, requestId: string): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

function forbidden(message: string): ToolResult {
  return asErrorResult(message, { error: "forbidden", status: 403 });
}

function d1Failed(tool: string, error: unknown): ToolResult {
  console.error(`${tool} failed:`, error instanceof Error ? error.message : String(error));
  return asErrorResult(`Could not complete ${tool}. Please try again in a moment.`, {
    error: "company_lookup_failed",
    tool,
    nextAction: "Retry; if it keeps failing, the server owner should check the D1 binding and migrations.",
  });
}

// ---------- settings (D1 is the source of truth, KV is a 60-second cache) ----------

type SettingsRow = { currency: string; fiscal_year_start: number; sales_threshold: number };

export async function getSettings(env: Env, ctx: TenantContext): Promise<CompanySettings & { cached: boolean }> {
  const key = tenantKey(ctx, "settings");
  const cached = await env.SETTINGS?.get(key).catch(() => null);
  if (cached) {
    try {
      const parsed = JSON.parse(cached) as CompanySettings;
      return { currency: parsed.currency, fiscalYearStart: parsed.fiscalYearStart, salesThreshold: parsed.salesThreshold, cached: true };
    } catch {
      /* a corrupt cache entry is ignored and rebuilt below */
    }
  }
  const row = await env.DB.prepare("SELECT currency, fiscal_year_start, sales_threshold FROM tenant_registry WHERE org_id = ? LIMIT 1")
    .bind(ctx.orgId)
    .first<SettingsRow>();
  const settings: CompanySettings = row
    ? { currency: row.currency, fiscalYearStart: row.fiscal_year_start, salesThreshold: row.sales_threshold }
    : { ...DEFAULT_SETTINGS };
  await env.SETTINGS?.put(key, JSON.stringify(settings), { expirationTtl: SETTINGS_TTL_SECONDS }).catch(() => {});
  return { ...settings, cached: false };
}

export async function getCompanySettingsTool(env: Env, ctx: TenantContext): Promise<ToolResult> {
  try {
    const settings = await getSettings(env, ctx);
    return asTextResult(
      `Settings for your company: currency ${settings.currency}, fiscal year starts in month ${settings.fiscalYearStart}, sales threshold ${settings.salesThreshold}.`,
      { settings: { currency: settings.currency, fiscalYearStart: settings.fiscalYearStart, salesThreshold: settings.salesThreshold }, tier: ctx.tier, cached: settings.cached },
    );
  } catch (error) {
    return d1Failed("get_company_settings", error);
  }
}

export type SettingsUpdate = Partial<CompanySettings>;

export async function updateCompanySettingsTool(env: Env, ctx: TenantContext, updates: SettingsUpdate): Promise<ToolResult> {
  if (ctx.role !== "admin") return forbidden("Forbidden (403): only admins can update company settings. Ask an admin to perform this action.");
  const changed = Object.entries(updates).filter(([, v]) => v !== undefined);
  if (changed.length === 0) return asErrorResult("Nothing to update: give at least one setting.", { error: "no_changes" });
  try {
    // Upsert the whole row from the current values plus the change, so a
    // company that has no registry row yet gets one (as a shared company).
    const current = await getSettings(env, { ...ctx });
    const next = {
      currency: updates.currency ?? current.currency,
      fiscalYearStart: updates.fiscalYearStart ?? current.fiscalYearStart,
      salesThreshold: updates.salesThreshold ?? current.salesThreshold,
    };
    // tier is deliberately NOT written here: a tool can never change a company's tier.
    await env.DB.prepare(
      "INSERT INTO tenant_registry (org_id, currency, fiscal_year_start, sales_threshold, updated_at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(org_id) DO UPDATE SET currency = excluded.currency, fiscal_year_start = excluded.fiscal_year_start, " +
        "sales_threshold = excluded.sales_threshold, updated_at = excluded.updated_at",
    )
      .bind(ctx.orgId, next.currency, next.fiscalYearStart, next.salesThreshold, Date.now())
      .run();
    await env.SETTINGS?.delete(tenantKey(ctx, "settings")).catch(() => {});
    return asTextResult("Company settings updated.", { updated: changed.map(([k]) => k), settings: next });
  } catch (error) {
    return d1Failed("update_company_settings", error);
  }
}

// ---------- companies and members (D1) ----------

/** The companies the signed-in user belongs to (their own memberships only). */
export async function listMyCompaniesTool(env: Env, ctx: TenantContext): Promise<ToolResult> {
  try {
    const result = await env.DB.prepare(
      "SELECT o.id AS id, o.name AS name, m.role AS role FROM member m JOIN organization o ON o.id = m.organization_id WHERE m.user_id = ? ORDER BY o.name",
    )
      .bind(ctx.userId)
      .all<{ id: string; name: string; role: string }>();
    const companies = (result.results ?? []).map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role === "admin" ? "admin" : "member",
      current: r.id === ctx.orgId,
    }));
    return asTextResult(
      `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}. This connection speaks for ${ctx.orgId}; to work in another company, reconnect and choose it when signing in (no tool switches company).`,
      { companies, count: companies.length, currentCompany: ctx.orgId, tier: ctx.tier },
    );
  } catch (error) {
    return d1Failed("list_my_companies", error);
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITATION_DAYS = 7;

/**
 * Record a pending invitation for an email address and return a one-time
 * code for the admin to share privately. Nothing is emailed, and this tool
 * never adds a member: the invitee joins by signing in with the invited email
 * and entering the code (see companies.ts). Only the code's hash is stored.
 */
export async function inviteMemberTool(env: Env, ctx: TenantContext, emailInput: string, role: Role): Promise<ToolResult> {
  if (ctx.role !== "admin") return forbidden("Forbidden (403): only admins can invite members. Ask an admin to perform this action.");
  const email = emailInput.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email)) return asErrorResult("That does not look like an email address.", { error: "invalid_email" });
  try {
    const member = await env.DB.prepare(
      'SELECT 1 AS found FROM member m JOIN "user" u ON u.id = m.user_id WHERE m.organization_id = ? AND lower(u.email) = ? LIMIT 1',
    )
      .bind(ctx.orgId, email)
      .first();
    if (member) return asErrorResult(`${email} is already a member of this company.`, { error: "already_member", email });

    const pending = await env.DB.prepare(
      "SELECT 1 AS found FROM invitation WHERE organization_id = ? AND lower(email) = ? AND status = 'pending' AND expires_at > ? LIMIT 1",
    )
      .bind(ctx.orgId, email, Date.now())
      .first();
    if (pending) return asErrorResult(`${email} already has a pending invitation.`, { error: "already_invited", email });

    const now = Date.now();
    const code = newInvitationCode();
    await env.DB.prepare(
      "INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)",
    )
      .bind(await invitationIdForCode(code), ctx.orgId, email, role, now + INVITATION_DAYS * 86_400_000, now, ctx.userId)
      .run();
    return asTextResult(
      `Invitation created for ${email} as ${role}, valid for ${INVITATION_DAYS} days. No email is sent. Share this one-time invitation code with them privately: ${code}\n` +
        `They join by signing in (or creating an account) with ${email} and entering the code on the sign-in page. It works only for that email, once. This is the only time the code is shown.`,
      { email, role, expiresInDays: INVITATION_DAYS, invitationCode: code },
    );
  } catch (error) {
    return d1Failed("invite_member", error);
  }
}

/**
 * Remove a member of the caller's company. The member's tokens stop working on
 * their next call, because membership is re-checked on every request.
 */
export async function removeMemberTool(env: Env, ctx: TenantContext, emailInput: string): Promise<ToolResult> {
  if (ctx.role !== "admin") return forbidden("Forbidden (403): only admins can remove members. Ask an admin to perform this action.");
  const email = emailInput.trim().toLowerCase();
  try {
    // organization_id comes from the token, so this can only ever find the caller's own company's members.
    const target = await env.DB.prepare(
      'SELECT m.user_id AS userId FROM member m JOIN "user" u ON u.id = m.user_id WHERE m.organization_id = ? AND lower(u.email) = ? LIMIT 1',
    )
      .bind(ctx.orgId, email)
      .first<{ userId: string }>();
    if (!target) {
      return asErrorResult("No such member in this company.", { error: "not_member", nextAction: "Use list_company_members to see the current members' emails." });
    }
    if (target.userId === ctx.userId) return asErrorResult("You cannot remove yourself. Ask another admin to remove you.", { error: "self_removal" });
    const outcome = (await env.DB.prepare("DELETE FROM member WHERE organization_id = ? AND user_id = ?")
      .bind(ctx.orgId, target.userId)
      .run()) as { meta?: { changes?: number } };
    if (!outcome?.meta?.changes) {
      return asErrorResult("No such member in this company.", { error: "not_member", nextAction: "Use list_company_members to see the current member IDs." });
    }
    return asTextResult("Member removed. They lose access on their next call.", { removed: true });
  } catch (error) {
    return d1Failed("remove_member", error);
  }
}
