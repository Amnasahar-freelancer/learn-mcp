// Which companies a user belongs to, choosing one when they connect, and
// joining a company through an invitation code. All of it reads and writes D1
// (sign-in data only); none of it touches the sales databases.
//
// Why a code and not "sign in with the invited email"? This server does not
// verify email addresses, so anyone could sign up as the invited address.
// The invitee must hold the one-time code the admin shared with them AND be
// signed in with the invited email. Only the code's SHA-256 hash is stored
// (as the invitation ID), so reading D1 does not reveal a usable code.
import type { Env, Role } from "./env.js";
import { safeError } from "./redact.js";

export type Company = { orgId: string; name: string; role: Role };

/** The user's own memberships, oldest first. Unknown roles are left out. */
export async function listUserCompanies(env: Env, userId: string): Promise<Company[]> {
  const result = await env.DB.prepare(
    "SELECT o.id AS orgId, o.name AS name, m.role AS role FROM member m JOIN organization o ON o.id = m.organization_id " +
      "WHERE m.user_id = ? ORDER BY m.created_at ASC, o.id ASC",
  )
    .bind(userId)
    .all<{ orgId: string; name: string; role: string }>();
  return (result.results ?? [])
    .filter((r) => r.role === "admin" || r.role === "member")
    .map((r) => ({ orgId: r.orgId, name: r.name, role: r.role as Role }));
}

/** The user's current role in a company, or null if they are not a member. */
export async function membershipRole(env: Env, orgId: string, userId: string): Promise<Role | null> {
  const row = await env.DB.prepare("SELECT role FROM member WHERE organization_id = ? AND user_id = ? LIMIT 1")
    .bind(orgId, userId)
    .first<{ role?: string }>();
  return row?.role === "admin" || row?.role === "member" ? row.role : null;
}

// ---------- choosing a company when connecting (OAuth post-login step) ----------

type SessionLike = { activeOrganizationId?: unknown };

function activeOrg(session: SessionLike | undefined): string | null {
  const v = session?.activeOrganizationId;
  return typeof v === "string" && v ? v : null;
}

/**
 * Should the browser be sent to the company picker? Only when the user has
 * more than one company. On the way back (`isContinuation`), the selection
 * counts only if the session's active company is one they still belong to;
 * the client can call /oauth2/continue without choosing, so this re-checks.
 */
export async function needsCompanyChoice(
  env: Env,
  userId: string,
  session: SessionLike | undefined,
  isContinuation: boolean,
): Promise<boolean> {
  const companies = await listUserCompanies(env, userId);
  if (companies.length <= 1) return false;
  if (!isContinuation) return true;
  const chosen = activeOrg(session);
  return !(chosen && companies.some((c) => c.orgId === chosen));
}

/**
 * The company this authorization is for. Consent, the authorization code and
 * any refresh token are stored against it, so it becomes the token's org_id.
 * Throws (stopping the flow) when a user with several companies has not
 * chosen one they belong to: there is no silent default.
 */
export async function chosenCompany(env: Env, userId: string, session: SessionLike | undefined): Promise<string> {
  const companies = await listUserCompanies(env, userId);
  if (companies.length > 1) {
    const chosen = activeOrg(session);
    if (chosen && companies.some((c) => c.orgId === chosen)) return chosen;
    throw new Error("company_not_selected");
  }
  if (companies.length === 1) return companies[0].orgId;
  throw new Error("no_company");
}

/**
 * The org_id claim for an access token. `referenceId` is the company chosen
 * at consent (also on refresh). Membership is checked again here, so a user
 * removed since consenting gets a token with no company, which /mcp refuses.
 * `fallback` gives the company for authorizations made without a reference.
 */
export async function tokenCompanyClaims(
  env: Env,
  userId: string | undefined,
  referenceId: string | undefined,
  fallback: (userId: string) => Promise<string | null>,
): Promise<{ org_id?: string }> {
  if (!userId) return {};
  try {
    const orgId = referenceId || (await fallback(userId));
    if (!orgId) return {};
    return (await membershipRole(env, orgId, userId)) ? { org_id: orgId } : {};
  } catch (error) {
    console.error("tokenCompanyClaims failed:", safeError(error));
    return {};
  }
}

// ---------- invitation codes ----------

export const INVITATION_CODE_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

/** A new random code (24 bytes, base64url) to give to the invitee. */
export function newInvitationCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The invitation row ID for a code: "inv_" + SHA-256 (hex). */
export async function invitationIdForCode(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  return "inv_" + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export type AcceptResult = { ok: true; orgId: string; role: Role; alreadyMember: boolean } | { ok: false };

function changes(result: unknown): number {
  const r = result as { meta?: { changes?: number }; changes?: number | bigint } | null;
  return Number(r?.meta?.changes ?? r?.changes ?? 0);
}

/**
 * Accept an invitation for a signed-in user. Every failure gives the same
 * answer ({ ok: false }), so the endpoint cannot be used to learn which codes,
 * emails or companies exist. The invitation is used up first (a conditional
 * update), so two simultaneous attempts cannot both succeed. An existing
 * membership is never changed: accepting cannot raise someone's role.
 */
export async function acceptInvitation(env: Env, user: { id: string; email: string }, code: string): Promise<AcceptResult> {
  if (typeof code !== "string" || !INVITATION_CODE_PATTERN.test(code.trim())) return { ok: false };
  if (!user?.id || typeof user.email !== "string" || !user.email) return { ok: false };
  const id = await invitationIdForCode(code.trim());
  const now = Date.now();
  const inv = await env.DB.prepare(
    "SELECT organization_id AS orgId, email, role, status, expires_at AS expiresAt FROM invitation WHERE id = ? LIMIT 1",
  )
    .bind(id)
    .first<{ orgId: string; email: string; role: string; status: string; expiresAt: number }>();
  if (!inv) return { ok: false };
  if (inv.status !== "pending" || !(Number(inv.expiresAt) > now)) return { ok: false };
  if (inv.email.trim().toLowerCase() !== user.email.trim().toLowerCase()) return { ok: false };
  if (inv.role !== "admin" && inv.role !== "member") return { ok: false };
  const org = await env.DB.prepare("SELECT 1 AS found FROM organization WHERE id = ? LIMIT 1").bind(inv.orgId).first();
  if (!org) return { ok: false };

  const used = await env.DB.prepare(
    "UPDATE invitation SET status = 'accepted' WHERE id = ? AND status = 'pending' AND expires_at > ?",
  )
    .bind(id, now)
    .run();
  if (changes(used) !== 1) return { ok: false };

  const existing = await membershipRole(env, inv.orgId, user.id);
  if (existing) return { ok: true, orgId: inv.orgId, role: existing, alreadyMember: true };
  await env.DB.prepare(
    "INSERT INTO member (id, organization_id, user_id, role, created_at) SELECT ?, ?, ?, ?, ? " +
      "WHERE NOT EXISTS (SELECT 1 FROM member WHERE organization_id = ? AND user_id = ?)",
  )
    .bind(crypto.randomUUID(), inv.orgId, user.id, inv.role, now, inv.orgId, user.id)
    .run();
  return { ok: true, orgId: inv.orgId, role: inv.role, alreadyMember: false };
}
