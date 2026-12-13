// Joining a company with an invitation code, and choosing the company when
// connecting. Most tests drive the real Worker (Better Auth, the pages' JSON
// routes and the OAuth flow) against a real SQLite database built from the D1
// migrations, so what is tested is what is deployed.
import { createHash, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { resolveTenant } from "../src/index.js";
import {
  acceptInvitation,
  chosenCompany,
  invitationIdForCode,
  listUserCompanies,
  needsCompanyChoice,
  newInvitationCode,
  tokenCompanyClaims,
} from "../src/companies.js";
import { inviteMemberTool, removeMemberTool } from "../src/tenant.js";
import type { TenantContext } from "../src/env.js";

const ORIGIN = "https://step10.test";
const REDIRECT = "http://localhost:8976/cb";

/** A real SQLite database from the D1 migrations, behind D1's API. */
async function sqliteD1() {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const db = new DatabaseSync(":memory:");
  for (const file of ["0000_lame_jubilee.sql", "0001_tenant_registry.sql"]) {
    const sql = readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) if (stmt.trim()) db.exec(stmt);
  }
  db.exec("PRAGMA foreign_keys = ON");
  const stmt = (sql: string, params: unknown[] = []): any => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    first: async () => db.prepare(sql).get(...(params as never[])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(params as never[])) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } }),
    raw: async () => db.prepare(sql).all(...(params as never[])).map((row) => Object.values(row as object)),
  });
  return { db, DB: { prepare: (sql: string) => stmt(sql) } };
}

let db: Awaited<ReturnType<typeof sqliteD1>>["db"];
let env: any;
beforeEach(async () => {
  const d = await sqliteD1();
  db = d.db;
  env = { DB: d.DB, BETTER_AUTH_SECRET: randomBytes(32).toString("base64"), BETTER_AUTH_URL: ORIGIN };
});

// ---------- a tiny browser: one cookie jar per person ----------

type Browser = { cookies: Record<string, string> };
const browser = (): Browser => ({ cookies: {} });

async function send(b: Browser | null, path: string, init: RequestInit & { origin?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.origin !== null) headers.set("origin", init.origin ?? ORIGIN);
  if (b) headers.set("cookie", Object.entries(b.cookies).map(([k, v]) => `${k}=${v}`).join("; "));
  const res = await worker.fetch(new Request(ORIGIN + path, { ...init, headers, redirect: "manual" }), env, {});
  if (b) {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      b.cookies[kv.slice(0, i)] = kv.slice(i + 1);
    }
  }
  return res;
}
const postJson = (b: Browser | null, path: string, body: unknown, origin?: string | null) =>
  send(b, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), origin });

async function signUp(b: Browser, email: string, name = email.split("@")[0]) {
  const res = await postJson(b, "/api/auth/sign-up/email", { name, email, password: "a-strong-password-1" });
  expect(res.status).toBe(200);
  return ((await res.json()) as { user: { id: string } }).user.id;
}

async function registerClient() {
  const res = await postJson(null, "/api/auth/oauth2/register", {
    client_name: "test client",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

const b64u = (b: Buffer) => b.toString("base64url");
const nextUrl = async (res: Response) => res.headers.get("location") ?? ((await res.json().catch(() => ({}))) as { url?: string }).url ?? "";

/** Start an authorization; returns where the browser is sent next and the PKCE verifier. */
async function authorize(b: Browser, clientId: string) {
  const verifier = b64u(randomBytes(32));
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "openid profile email",
    state: "st",
    code_challenge: b64u(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  });
  const next = new URL(await nextUrl(await send(b, `/api/auth/oauth2/authorize?${q}`)), ORIGIN);
  return { next, verifier };
}

/** From the consent page to an access token; returns the token's claims. */
async function consentAndToken(b: Browser, clientId: string, consentUrl: URL, verifier: string) {
  const token = await consentAndAccessToken(b, clientId, consentUrl, verifier);
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
}

/** From the consent page to the raw access token (a signed JWT), as an MCP client receives it. */
async function consentAndAccessToken(b: Browser, clientId: string, consentUrl: URL, verifier: string) {
  expect(consentUrl.pathname).toBe("/consent");
  const res = await postJson(b, "/api/auth/oauth2/consent", { accept: true, oauth_query: consentUrl.search.slice(1) });
  const cb = new URL(await nextUrl(res));
  expect(cb.origin + cb.pathname).toBe(REDIRECT);
  const tokenRes = await send(null, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: cb.searchParams.get("code") ?? "",
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }),
  });
  const body = (await tokenRes.json()) as { access_token?: string };
  expect(body.access_token, JSON.stringify(body)).toBeTruthy();
  return body.access_token!;
}

const adminOf = (orgId: string, userId: string): TenantContext => ({ orgId, userId, role: "admin", tier: "shared" });

async function invite(orgId: string, adminId: string, email: string, role: "admin" | "member" = "member") {
  const res = await inviteMemberTool(env, adminOf(orgId, adminId), email, role);
  expect(res.isError, JSON.stringify(res)).toBeFalsy();
  return (res.structuredContent as { invitationCode: string }).invitationCode;
}

const invitationRows = () => db.prepare("SELECT id, organization_id, email, role, status FROM invitation").all() as any[];
const membership = (orgId: string, userId: string) =>
  db.prepare("SELECT role FROM member WHERE organization_id = ? AND user_id = ?").get(orgId, userId) as { role: string } | undefined;

// ---------- invitations ----------

describe("invitation codes", () => {
  it("invite_member returns a one-time code and stores only its hash", async () => {
    const ann = browser();
    const annId = await signUp(ann, "ann@co.test");
    const code = await invite(`personal-${annId}`, annId, "bob@co.test");
    expect(code).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const [row] = invitationRows();
    expect(row.id).toBe(await invitationIdForCode(code));
    expect(row.id).not.toContain(code);
    expect(JSON.stringify(db.prepare("SELECT * FROM invitation").all())).not.toContain(code);
    expect(row).toMatchObject({ email: "bob@co.test", role: "member", status: "pending" });
    expect(newInvitationCode()).not.toBe(newInvitationCode());
  });

  it("the invited person joins with the code and the invited email, once, with the invited role", async () => {
    const ann = browser(), bob = browser();
    const annId = await signUp(ann, "ann@co.test");
    const annOrg = `personal-${annId}`;
    const code = await invite(annOrg, annId, "Bob@Co.test", "member");
    const bobId = await signUp(bob, "bob@co.test");

    const res = await postJson(bob, "/api/invitations/accept", { code });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ joined: true, role: "member", alreadyMember: false });
    expect(membership(annOrg, bobId)).toEqual({ role: "member" });
    expect(invitationRows()[0].status).toBe("accepted");

    // Used up: a second try (even by the same person) is refused.
    expect((await postJson(bob, "/api/invitations/accept", { code })).status).toBe(400);
    // Bob still has his own company too, and nothing else.
    expect((await listUserCompanies(env, bobId)).map((c) => [c.orgId, c.role])).toEqual([
      [`personal-${bobId}`, "admin"],
      [annOrg, "member"],
    ]);
  });

  it("a code is useless with any other account, and the failed try does not use it up", async () => {
    const ann = browser(), mallory = browser(), carol = browser();
    const annId = await signUp(ann, "ann@co.test");
    const annOrg = `personal-${annId}`;
    const code = await invite(annOrg, annId, "carol@co.test");
    const malloryId = await signUp(mallory, "mallory@evil.test");

    const res = await postJson(mallory, "/api/invitations/accept", { code });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_invitation");
    expect(membership(annOrg, malloryId)).toBeUndefined();
    expect(invitationRows()[0].status).toBe("pending");

    // The real invitee can still use it.
    const carolId = await signUp(carol, "carol@co.test");
    expect((await postJson(carol, "/api/invitations/accept", { code })).status).toBe(200);
    expect(membership(annOrg, carolId)).toEqual({ role: "member" });
  });

  it("refuses wrong, malformed and expired codes with the same answer", async () => {
    const ann = browser(), bob = browser();
    const annId = await signUp(ann, "ann@co.test");
    const code = await invite(`personal-${annId}`, annId, "bob@co.test");
    await signUp(bob, "bob@co.test");
    const answers = new Set<string>();
    for (const bad of [newInvitationCode(), "short", "x".repeat(65), "not a code!!!!!!!!!!!!!!!!!!!!!!!!!!!", "", 42]) {
      const res = await postJson(bob, "/api/invitations/accept", { code: bad });
      expect(res.status).toBe(400);
      answers.add(await res.text());
    }
    db.prepare("UPDATE invitation SET expires_at = ?").run(Date.now() - 1);
    const expired = await postJson(bob, "/api/invitations/accept", { code });
    expect(expired.status).toBe(400);
    answers.add(await expired.text());
    expect(answers.size).toBe(1); // no oracle: every failure looks the same
  });

  it("needs a signed-in session, and refuses cross-site posts (CSRF) and non-JSON bodies", async () => {
    const ann = browser(), bob = browser();
    const annId = await signUp(ann, "ann@co.test");
    const code = await invite(`personal-${annId}`, annId, "bob@co.test");
    await signUp(bob, "bob@co.test");
    expect((await postJson(null, "/api/invitations/accept", { code })).status).toBe(401);
    expect((await postJson(bob, "/api/invitations/accept", { code }, "https://evil.example")).status).toBe(403);
    expect((await postJson(bob, "/api/invitations/accept", { code }, null)).status).toBe(403);
    const form = await send(bob, "/api/invitations/accept", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `code=${code}` });
    expect(form.status).toBe(415);
    expect((await send(bob, "/api/invitations/accept")).status).toBe(405);
    expect(invitationRows()[0].status).toBe("pending");
  });

  it("never changes an existing membership's role", async () => {
    const annId = "u-ann", bobId = "u-bob";
    const now = Date.now();
    db.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(annId, "Ann", "ann@co.test", now, now);
    db.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(bobId, "Bob", "bob@co.test", now, now);
    db.prepare("INSERT INTO organization (id, name, slug, created_at) VALUES ('co', 'Co', 'co', ?)").run(now);
    db.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m1', 'co', ?, 'member', ?)").run(bobId, now);
    const code = newInvitationCode();
    db.prepare("INSERT INTO invitation (id, organization_id, email, role, status, expires_at, created_at, inviter_id) VALUES (?, 'co', 'bob@co.test', 'admin', 'pending', ?, ?, ?)")
      .run(await invitationIdForCode(code), now + 60_000, now, annId);
    expect(await acceptInvitation(env, { id: bobId, email: "bob@co.test" }, code)).toEqual({ ok: true, orgId: "co", role: "member", alreadyMember: true });
    expect(membership("co", bobId)).toEqual({ role: "member" });
  });

  it("two simultaneous uses of one code: exactly one succeeds", async () => {
    const ann = browser(), bob = browser();
    const annId = await signUp(ann, "ann@co.test");
    const code = await invite(`personal-${annId}`, annId, "bob@co.test");
    const bobId = await signUp(bob, "bob@co.test");
    const results = await Promise.all([1, 2, 3].map(() => acceptInvitation(env, { id: bobId, email: "bob@co.test" }, code)));
    expect(results.filter((r) => r.ok && !r.alreadyMember)).toHaveLength(1);
    expect(db.prepare("SELECT count(*) AS n FROM member WHERE organization_id = ? AND user_id = ?").get(`personal-${annId}`, bobId)).toEqual({ n: 1 });
  });
});

// ---------- choosing the company when connecting ----------

describe("choosing a company on the OAuth flow", () => {
  async function bobInAnnsCompany() {
    const ann = browser(), bob = browser();
    const annId = await signUp(ann, "ann@co.test");
    const annOrg = `personal-${annId}`;
    const code = await invite(annOrg, annId, "bob@co.test");
    const bobId = await signUp(bob, "bob@co.test");
    expect((await postJson(bob, "/api/invitations/accept", { code })).status).toBe(200);
    return { ann, annId, annOrg, bob, bobId, bobOrg: `personal-${bobId}`, clientId: await registerClient() };
  }

  it("a user with one company goes straight to consent, and the token names that company", async () => {
    const ann = browser();
    const annId = await signUp(ann, "ann@co.test");
    const clientId = await registerClient();
    const { next, verifier } = await authorize(ann, clientId);
    expect(next.pathname).toBe("/consent");
    const claims = await consentAndToken(ann, clientId, next, verifier);
    expect(claims.org_id).toBe(`personal-${annId}`);
  });

  it("a user with two companies is asked to choose, and the token is for the chosen one, with that company's role", async () => {
    const { bob, bobId, annOrg, clientId } = await bobInAnnsCompany();
    const { next, verifier } = await authorize(bob, clientId);
    expect(next.pathname).toBe("/select-company");

    const listed = await send(bob, "/api/companies");
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as any).companies.map((c: any) => [c.orgId, c.role])).toEqual([
      [`personal-${bobId}`, "admin"],
      [annOrg, "member"],
    ]);

    expect((await postJson(bob, "/api/auth/organization/set-active", { organizationId: annOrg })).status).toBe(200);
    const cont = await postJson(bob, "/api/auth/oauth2/continue", { postLogin: true, oauth_query: next.search.slice(1) });
    const consent = new URL(await nextUrl(cont), ORIGIN);
    const claims = await consentAndToken(bob, clientId, consent, verifier);
    expect(claims.org_id).toBe(annOrg);
    expect(claims.sub).toBe(bobId);
    // The role comes from D1 for that company: member, so admin tools refuse.
    expect(await resolveTenant(claims, env)).toMatchObject({ orgId: annOrg, userId: bobId, role: "member" });
  });

  it("choosing the personal company gives a token for it, as admin", async () => {
    const { bob, bobId, bobOrg, clientId } = await bobInAnnsCompany();
    const { next, verifier } = await authorize(bob, clientId);
    expect((await postJson(bob, "/api/auth/organization/set-active", { organizationId: bobOrg })).status).toBe(200);
    const consent = new URL(await nextUrl(await postJson(bob, "/api/auth/oauth2/continue", { postLogin: true, oauth_query: next.search.slice(1) })), ORIGIN);
    const claims = await consentAndToken(bob, clientId, consent, verifier);
    expect(claims.org_id).toBe(bobOrg);
    expect(await resolveTenant(claims, env)).toMatchObject({ orgId: bobOrg, userId: bobId, role: "admin" });
  });

  it("continuing without choosing sends the user back to the picker (no default company)", async () => {
    const { bob, clientId } = await bobInAnnsCompany();
    const { next } = await authorize(bob, clientId);
    const cont = await postJson(bob, "/api/auth/oauth2/continue", { postLogin: true, oauth_query: next.search.slice(1) });
    expect(new URL(await nextUrl(cont), ORIGIN).pathname).toBe("/select-company");
  });

  it("cannot choose a company the user does not belong to", async () => {
    const { bob, clientId } = await bobInAnnsCompany();
    const eve = browser();
    const eveId = await signUp(eve, "eve@other.test");
    const { next } = await authorize(bob, clientId);
    const set = await postJson(bob, "/api/auth/organization/set-active", { organizationId: `personal-${eveId}` });
    expect(set.status).toBeGreaterThanOrEqual(400);
    const cont = await postJson(bob, "/api/auth/oauth2/continue", { postLogin: true, oauth_query: next.search.slice(1) });
    expect(new URL(await nextUrl(cont), ORIGIN).pathname).toBe("/select-company");
  });

  it("/api/companies lists only the session user's own companies and needs a session", async () => {
    const { bob, ann, annId, bobOrg } = await bobInAnnsCompany();
    expect((await send(null, "/api/companies")).status).toBe(401);
    const annList = ((await (await send(ann, "/api/companies")).json()) as any).companies;
    expect(annList.map((c: any) => c.orgId)).toEqual([`personal-${annId}`]);
    expect(JSON.stringify(annList)).not.toContain(bobOrg);
    expect((await send(bob, "/api/companies", { method: "POST" })).status).toBe(405);
  });

  it("serves the picker page with the same strict headers as the other pages", async () => {
    const res = await send(null, "/select-company");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const html = await res.text();
    expect(html).toContain('data-page="select-company"');
    const script = await (await send(null, "/auth-pages.js")).text();
    expect(script).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
  });
});

// ---------- the building blocks, directly ----------

describe("company choice rules", () => {
  async function twoCompanies() {
    const ann = browser(), bob = browser();
    const annId = await signUp(ann, "ann@co.test");
    const code = await invite(`personal-${annId}`, annId, "bob@co.test");
    const bobId = await signUp(bob, "bob@co.test");
    await postJson(bob, "/api/invitations/accept", { code });
    return { annId, annOrg: `personal-${annId}`, bobId, bobOrg: `personal-${bobId}` };
  }

  it("needsCompanyChoice and chosenCompany", async () => {
    const { annId, annOrg, bobId, bobOrg } = await twoCompanies();
    expect(await needsCompanyChoice(env, annId, {}, false)).toBe(false);
    expect(await chosenCompany(env, annId, {})).toBe(annOrg);
    expect(await chosenCompany(env, annId, { activeOrganizationId: bobOrg })).toBe(annOrg); // a stranger's company is ignored

    expect(await needsCompanyChoice(env, bobId, {}, false)).toBe(true);
    expect(await needsCompanyChoice(env, bobId, { activeOrganizationId: annOrg }, false)).toBe(true); // always ask on a new authorization
    expect(await needsCompanyChoice(env, bobId, { activeOrganizationId: annOrg }, true)).toBe(false);
    expect(await needsCompanyChoice(env, bobId, { activeOrganizationId: "personal-someone-else" }, true)).toBe(true);
    expect(await needsCompanyChoice(env, bobId, {}, true)).toBe(true);
    expect(await chosenCompany(env, bobId, { activeOrganizationId: annOrg })).toBe(annOrg);
    await expect(chosenCompany(env, bobId, {})).rejects.toThrow("company_not_selected");
    await expect(chosenCompany(env, bobId, { activeOrganizationId: "personal-someone-else" })).rejects.toThrow("company_not_selected");
  });

  it("tokenCompanyClaims re-checks membership, so removal also stops new and refreshed tokens", async () => {
    const { annId, annOrg, bobId, bobOrg } = await twoCompanies();
    const fallback = async () => bobOrg;
    expect(await tokenCompanyClaims(env, bobId, annOrg, fallback)).toEqual({ org_id: annOrg });
    expect(await tokenCompanyClaims(env, bobId, undefined, fallback)).toEqual({ org_id: bobOrg });
    expect(await tokenCompanyClaims(env, bobId, "personal-nobody", fallback)).toEqual({});
    expect(await tokenCompanyClaims(env, undefined, annOrg, fallback)).toEqual({});

    const removed = await removeMemberTool(env, adminOf(annOrg, annId), "bob@co.test");
    expect(removed.isError, JSON.stringify(removed)).toBeFalsy();
    expect(await tokenCompanyClaims(env, bobId, annOrg, fallback)).toEqual({});
    expect(await resolveTenant({ sub: bobId, org_id: annOrg }, env)).toBeNull();
  });
});

// The other tests stop at the token. This one sends the token to /mcp, so the
// whole chain an MCP client uses is covered: sign-in, consent, a signed access
// token, and requireMcpAuth verifying it (JWKS signature, issuer, audience,
// expiry, azp) before the tenant is resolved from D1.
describe("a real access token on /mcp", () => {
  const mcp = (token: string, body: unknown) =>
    worker.fetch(
      new Request(ORIGIN + "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify(body),
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };

  async function signedInToken() {
    const ann = browser();
    const annId = await signUp(ann, "ann@co.test");
    const clientId = await registerClient();
    const { next, verifier } = await authorize(ann, clientId);
    return { annId, token: await consentAndAccessToken(ann, clientId, next, verifier) };
  }

  it("is accepted: initialize and tools/list answer 200 for the token's company", async () => {
    const { annId, token } = await signedInToken();
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ iss: `${ORIGIN}/api/auth`, sub: annId, org_id: `personal-${annId}` });
    expect(claims.aud).toContain(`${ORIGIN}/mcp`);

    const init = await mcp(token, initialize);
    expect(init.status).toBe(200);
    expect(await init.text()).toContain('"serverInfo":{"name":"learn-mcp-step-19"');

    const list = await mcp(token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(list.status).toBe(200);
    const text = await list.text();
    for (const tool of ["find_products", "search_sales_policy", "list_orders"]) expect(text).toContain(`"name":"${tool}"`);
  });

  it("is refused once its signature is tampered with, or its claims are changed", async () => {
    const { token } = await signedInToken();
    const [h, p, s] = token.split(".");
    const flipped = s.slice(0, -2) + (s.at(-2) === "A" ? "B" : "A") + s.at(-1);
    expect((await mcp(`${h}.${p}.${flipped}`, initialize)).status).toBe(401);
    const other = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url").toString()), org_id: "personal-someone-else" })).toString("base64url");
    expect((await mcp(`${h}.${other}.${s}`, initialize)).status).toBe(401);
  });

  // Step 16: a genuine, correctly signed token minted for THIS server is
  // refused by another server that trusts the same keys: its audience (and
  // issuer) name the first server. This is the "confused deputy" case: a token
  // is never accepted for, or passed on to, a resource it was not issued for.
  it("is refused (401) by a server with another audience, even though its signature is valid", async () => {
    const { token } = await signedInToken();
    const OTHER = "https://other-server.test";
    const otherEnv = { ...env, BETTER_AUTH_URL: OTHER };
    const res = await worker.fetch(
      new Request(OTHER + "/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
        body: JSON.stringify(initialize),
      }),
      otherEnv,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(OTHER);
    // The same token still works on the server it was issued for.
    expect((await mcp(token, initialize)).status).toBe(200);
  });

  it("is refused without a token, or with an expired one", async () => {
    expect((await mcp("", initialize)).status).toBe(401);
    const { token } = await signedInToken();
    const exp = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp as number;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((exp + 60) * 1000);
    try {
      expect((await mcp(token, initialize)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is refused once the membership is gone, though the token is still valid", async () => {
    const { annId, token } = await signedInToken();
    db.prepare("DELETE FROM member WHERE user_id = ?").run(annId);
    expect((await mcp(token, initialize)).status).toBe(401);
  });
});
