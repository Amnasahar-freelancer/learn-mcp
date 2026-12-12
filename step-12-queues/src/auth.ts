// Sign-in for MCP clients (Claude, ChatGPT): Better Auth as the OAuth server,
// with D1 holding only the sign-in data. Carried over from step 4 unchanged in
// behaviour; names and page text are the only differences (the tier is resolved in tenant.ts).
//
// Better Auth and Drizzle are imported here, and index.ts imports this file
// BEFORE the MCP SDK. Their modules initialise Zod; the MCP SDK calls z.lazy()
// as soon as it loads. Loaded after it, Zod was still uninitialised and the
// bundled Worker crashed on startup with "ZodLazy is not a constructor".
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { drizzle } from "drizzle-orm/d1";
// Drizzle table definitions for the auth tables, matching drizzle/0000_*.sql.
// Better Auth's Drizzle adapter needs them to know the tables exist.
import * as authSchema from "../auth-schema";
import type { AuthContext, Env, Role } from "./env.js";
import { chosenCompany, needsCompanyChoice, tokenCompanyClaims } from "./companies.js";

export const SERVER_NAME = "learn-mcp-step-12";

// OAuth pages served by this Worker. Better Auth redirects the browser here
// with a signed query string during /api/auth/oauth2/authorize.
export const SIGN_IN_PATH = "/sign-in";
export const CONSENT_PATH = "/consent";
export const SELECT_COMPANY_PATH = "/select-company";
// Session-authenticated JSON routes used by the pages (same origin only).
export const COMPANIES_API_PATH = "/api/companies";
export const ACCEPT_INVITATION_API_PATH = "/api/invitations/accept";
export const PAGES_SCRIPT_PATH = "/auth-pages.js";
export const PROTECTED_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

/** The canonical MCP resource identifier. Access tokens are audience-bound to it. */
export function mcpResource(env: Env): string {
  return `${env.BETTER_AUTH_URL}/mcp`;
}

export function unauthorizedResponse(request: Request): Response {
  const origin = new URL(request.url).origin;
  const body = {
    error: "unauthorized",
    message: "A valid Bearer access token is required for /mcp.",
    oauth_authorization_server: `${origin}/.well-known/oauth-authorization-server`,
    oauth_protected_resource: `${origin}${PROTECTED_RESOURCE_METADATA_PATH}/mcp`,
  };
  return new Response(JSON.stringify(body), {
    status: 401,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "WWW-Authenticate": `Bearer resource_metadata="${origin}${PROTECTED_RESOURCE_METADATA_PATH}/mcp"`,
    },
  });
}

/**
 * Create a real Better Auth instance bound to this Worker's env, with the
 * jwt, organization, mcp and cimd plugins an MCP OAuth server needs.
 */
export async function createAuth(env: Env) {
  if (!env.BETTER_AUTH_SECRET || !env.BETTER_AUTH_URL) {
    throw new Error("BETTER_AUTH_SECRET and BETTER_AUTH_URL must be set");
  }

  const db = drizzle(env.DB as unknown as never);
  // Without `schema`, every auth request failed with "Drizzle schema mismatch".
  const adapter = drizzleAdapter(db, { provider: "sqlite", schema: authSchema });

  return betterAuth({
    database: adapter,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    // Email + password accounts, so a new user can sign up and sign in on the
    // /sign-in page. Passwords are hashed with Web Crypto PBKDF2 (see below).
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      password: { hash: hashPassword, verify: verifyPassword },
    },
    databaseHooks: {
      user: {
        create: {
          // Every new user gets a personal company with themselves as admin,
          // so they have a tenant the moment they finish signing up.
          after: async (user) => {
            await ensurePersonalOrganization(env, user.id, user.name || user.email);
          },
        },
      },
    },
    plugins: [
      jwt(),
      organization(),
      mcp({
        loginPage: `${env.BETTER_AUTH_URL}${SIGN_IN_PATH}`,
        consentPage: `${env.BETTER_AUTH_URL}${CONSENT_PATH}`,
        resource: mcpResource(env),
        // Dynamic Client Registration (RFC 7591) alongside CIMD. MCP clients
        // that do not publish a Client ID Metadata Document (ChatGPT, MCP
        // Inspector) register here. Registered clients are public PKCE
        // clients; a user must still sign in and consent.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        // After sign-in, a user with more than one company picks the one this
        // connection is for. The choice is stored with the consent (as its
        // reference), so it is carried into the code, the token and every
        // refresh. Membership is re-checked at each of those steps.
        postLogin: {
          page: `${env.BETTER_AUTH_URL}${SELECT_COMPANY_PATH}`,
          shouldRedirect: ({ user, session, isContinuation }) =>
            needsCompanyChoice(env, user.id, session as { activeOrganizationId?: unknown }, isContinuation),
          consentReferenceId: ({ user, session }) =>
            chosenCompany(env, user.id, session as { activeOrganizationId?: unknown }),
        },
        // Put the chosen company in the access token. resolveTenant re-checks
        // that membership in D1 on every /mcp request.
        customAccessTokenClaims: async ({ user, referenceId }) =>
          tokenCompanyClaims(env, user?.id, referenceId, (userId) => findPrimaryOrganization(env, userId)),
      }),
      cimd({
        fetchClientMetadataResource: fetchClientMetadata,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  });
}

/**
 * CIMD client metadata fetcher. Refuses HTTP redirects (301, 302, 303, 307,
 * 308) so a metadata URL cannot bounce the server somewhere else. Accepts
 * 304 Not Modified for cache revalidation.
 */
export async function fetchClientMetadata(input: string | URL, init?: RequestInit): Promise<Response> {
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  const url = typeof input === "string" ? input : input.toString();
  const response = await fetch(url, { redirect: "manual", ...init });
  if (response.status === 304) return response;
  if (redirectStatuses.has(response.status)) {
    throw new Error(`CIMD: redirect (${response.status}) refused for ${url}`);
  }
  if (!response.ok) {
    throw new Error(`CIMD: fetch failed with ${response.status} for ${url}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    throw new Error(`CIMD: invalid content type ${contentType} for ${url}`);
  }
  return response;
}

/**
 * Build the caller's tenant context from verified token claims, checking the
 * current membership and role in D1 on every request, so a removed or demoted
 * user loses access on their next call. Fails closed: no row, an unknown role
 * or a D1 error all mean "no access".
 */
export async function resolveTenant(claims: Record<string, unknown>, env: Env): Promise<AuthContext | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  const orgId =
    (typeof claims.org_id === "string" && claims.org_id) ||
    (typeof claims.organization_id === "string" && claims.organization_id) ||
    (typeof claims.orgId === "string" && claims.orgId) ||
    null;
  if (!userId || !orgId) return null;

  let row: { role?: string } | null;
  try {
    row = await env.DB.prepare("SELECT role FROM member WHERE organization_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, userId)
      .first<{ role?: string }>();
  } catch (error) {
    console.error("membership lookup failed:", error instanceof Error ? error.message : String(error));
    return null;
  }
  if (!row || (row.role !== "admin" && row.role !== "member")) return null;

  const role: Role = row.role;
  return { userId, orgId, role, email: typeof claims.email === "string" ? claims.email : undefined };
}

/** The personal company ID for a user. Deterministic, so it is idempotent. */
export function personalOrgId(userId: string): string {
  return `personal-${userId}`;
}

/**
 * Ensure the user has a personal company with themselves as admin. Called
 * when a user is created, and again when a token is issued. Idempotent.
 * The auth tables store timestamps as integer milliseconds ("timestamp_ms").
 * Returns the company ID, or null if D1 failed (the error is logged).
 */
export async function ensurePersonalOrganization(env: Env, userId: string, displayName?: string): Promise<string | null> {
  const orgId = personalOrgId(userId);
  const now = Date.now();
  try {
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)")
      .bind(orgId, `${displayName || "My"} (personal)`.slice(0, 120), orgId, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO member (id, organization_id, user_id, role, created_at) " +
        "SELECT ?, ?, ?, 'admin', ? WHERE NOT EXISTS " +
        "(SELECT 1 FROM member WHERE organization_id = ? AND user_id = ?)",
    )
      .bind(crypto.randomUUID(), orgId, userId, now, orgId, userId)
      .run();
    return orgId;
  } catch (error) {
    console.error("ensurePersonalOrganization failed:", error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * The company a user's MCP access token is issued for: one they administer
 * first (normally their personal one), otherwise their oldest membership.
 * Creates the personal company if the user has none.
 */
export async function findPrimaryOrganization(env: Env, userId: string): Promise<string | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT organization_id AS orgId FROM member WHERE user_id = ? " +
        "ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, created_at ASC LIMIT 1",
    )
      .bind(userId)
      .first<{ orgId?: string }>();
    if (row?.orgId) return row.orgId;
  } catch (error) {
    console.error("findPrimaryOrganization failed:", error instanceof Error ? error.message : String(error));
    return null;
  }
  return await ensurePersonalOrganization(env, userId);
}

export async function listCompanyMembers(env: Env, auth: AuthContext) {
  const result = await env.DB.prepare(
    'SELECT m.user_id AS userId, m.role AS role, u.email AS email, u.name AS name FROM member m LEFT JOIN "user" u ON u.id = m.user_id WHERE m.organization_id = ? ORDER BY m.created_at ASC',
  )
    .bind(auth.orgId)
    .all<{ userId: string; role: string; email?: string; name?: string }>();
  return (result.results || []).map((r) => ({
    userId: r.userId,
    role: r.role === "admin" ? "admin" : "member",
    email: r.email ?? null,
    name: r.name ?? null,
  }));
}

// ---------------------------------------------------------------------------
// Password hashing with Web Crypto PBKDF2-SHA256.
// Better Auth's default (scrypt in JavaScript) is CPU-heavy and can exceed the
// Workers CPU limit; PBKDF2 runs natively. 100,000 iterations is the maximum
// Workers allows. Stored format: pbkdf2$<iterations>$<salt b64>$<hash b64>.
// ---------------------------------------------------------------------------
const PBKDF2_ITERATIONS = 100_000;

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(hash)}`;
}

export async function verifyPassword({ hash, password }: { hash: string; password: string }): Promise<boolean> {
  const [scheme, iter, saltB64, hashB64] = hash.split("$");
  const iterations = Number(iter);
  if (scheme !== "pbkdf2" || !Number.isInteger(iterations) || iterations < 1 || !saltB64 || !hashB64) return false;
  const expected = fromBase64(hashB64);
  const actual = await pbkdf2(password, fromBase64(saltB64), iterations);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Sign-in and consent pages. Static HTML: nothing from the request is written
// into the markup. The script reads the signed OAuth query from the address
// bar and sends it back to Better Auth as `oauth_query`, which resumes the
// authorization request after sign-in or consent.
// ---------------------------------------------------------------------------
export const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function pageShell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · learn-mcp step 11</title>
<style>
body{font-family:system-ui,sans-serif;background:#f6f7f9;color:#1d2330;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{background:#fff;border:1px solid #dde1e8;border-radius:12px;padding:28px;width:100%;max-width:380px;box-shadow:0 2px 10px rgba(0,0,0,.05)}
h1{font-size:1.3rem;margin:0 0 6px}p{margin:0 0 16px;color:#4a5263;font-size:.95rem}
label{display:block;font-size:.85rem;margin:12px 0 4px}input{width:100%;box-sizing:border-box;padding:9px;border:1px solid #c5cbd6;border-radius:8px;font-size:1rem}
.row{display:flex;gap:8px;margin-top:18px}button{flex:1;padding:10px;border-radius:8px;border:1px solid #2753c7;background:#2753c7;color:#fff;font-size:.95rem;cursor:pointer}
button.secondary{background:#fff;color:#2753c7}button:disabled{opacity:.6;cursor:wait}
ul{padding-left:20px;margin:0 0 8px}code{background:#eef1f6;padding:1px 4px;border-radius:4px;word-break:break-all}
#status{margin-top:14px;font-size:.9rem;color:#b42318;min-height:1.2em}
</style></head><body><main>${body}</main><script src="${PAGES_SCRIPT_PATH}"></script></body></html>`;
}

export const SIGN_IN_HTML = pageShell(
  "Sign in",
  `<h1>Sign in</h1><p>Sign in to let your MCP client read and record your company&rsquo;s sales. New here? Enter a name too and choose “Create account”.</p>
<form id="signin" data-page="sign-in">
<label for="name">Name (only for a new account)</label><input id="name" name="name" autocomplete="name">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required>
<label for="password">Password (at least 8 characters)</label><input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
<label for="invite">Invitation code (optional: to join a company that invited this email)</label><input id="invite" name="invite" autocomplete="off" spellcheck="false" maxlength="64">
<div class="row"><button type="submit" id="btn-signin">Sign in</button><button type="button" class="secondary" id="btn-signup">Create account</button></div>
<div id="status" role="status"></div></form>`,
);

export const SELECT_COMPANY_HTML = pageShell(
  "Choose a company",
  `<h1>Choose a company</h1><p>You belong to more than one company. Choose the one this MCP client will work in. To use another company later, connect again and choose it here.</p>
<form id="pick" data-page="select-company"><div id="companies" role="radiogroup" aria-label="Companies"></div>
<div class="row"><button type="submit" id="btn-continue">Continue</button></div>
<div id="status" role="status"></div></form>`,
);

export const CONSENT_HTML = pageShell(
  "Allow access",
  `<h1>Allow access?</h1><p>An MCP client wants to read your company&rsquo;s sales data and record new orders for it.</p>
<div data-page="consent"><p>Client: <code id="client"></code></p><p>Requested scopes:</p><ul id="scopes"></ul>
<div class="row"><button type="button" class="secondary" id="btn-deny">Deny</button><button type="button" id="btn-allow">Allow</button></div>
<div id="status" role="status"></div></div>`,
);

// Everything shown from the server (company names, client IDs, scopes) is set
// with textContent, never as HTML.
export const PAGES_SCRIPT = `(() => {
  const oauthQuery = location.search.slice(1);
  const params = new URLSearchParams(oauthQuery);
  const status = document.getElementById("status");
  const buttons = () => Array.from(document.querySelectorAll("button"));
  const setBusy = (busy) => buttons().forEach((b) => { b.disabled = busy; });
  const fail = (message) => { status.style.color = "#b42318"; status.textContent = message; };
  // POST JSON; resolves to the response data, or null after showing the error.
  async function call(path, body, withOAuthQuery) {
    status.textContent = "";
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(Object.assign({}, body, withOAuthQuery && oauthQuery ? { oauth_query: oauthQuery } : {})),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error_description || data.error || ("Request failed (" + res.status + ")"));
      return data || {};
    } catch (e) {
      fail(e.message);
      return null;
    }
  }
  function finish(data) {
    if (data && data.url) { location.assign(data.url); return; }
    status.style.color = "#1a7f37";
    status.textContent = "Done. You can close this window and return to your MCP client.";
  }
  async function run(steps) {
    setBusy(true);
    try { await steps(); } finally { setBusy(false); }
  }

  const form = document.getElementById("signin");
  if (form) {
    const v = (id) => document.getElementById(id).value.trim();
    // Sign in (or up), then, if a code was entered, join that company before
    // the OAuth flow continues, so it can be chosen on the next page.
    const signIn = (path, body) => run(async () => {
      const data = await call(path, body, true);
      if (!data) return;
      const code = v("invite");
      if (code) {
        const joined = await call("${ACCEPT_INVITATION_API_PATH}", { code }, false);
        if (!joined) return;
      }
      finish(data);
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      signIn("/api/auth/sign-in/email", { email: v("email"), password: document.getElementById("password").value });
    });
    document.getElementById("btn-signup").addEventListener("click", () => {
      if (!form.reportValidity()) return;
      signIn("/api/auth/sign-up/email", { name: v("name") || v("email").split("@")[0], email: v("email"), password: document.getElementById("password").value });
    });
  }

  const pick = document.getElementById("pick");
  if (pick) {
    const list = document.getElementById("companies");
    fetch("${COMPANIES_API_PATH}", { credentials: "same-origin", headers: { accept: "application/json" } })
      .then((r) => r.ok ? r.json() : Promise.reject(new Error("Sign in again to choose a company.")))
      .then((data) => {
        (data.companies || []).forEach((c, i) => {
          const label = document.createElement("label");
          const input = document.createElement("input");
          input.type = "radio"; input.name = "company"; input.value = c.orgId; input.style.width = "auto";
          if (i === 0) input.checked = true;
          label.appendChild(input);
          label.appendChild(document.createTextNode(" " + c.name + " (" + c.role + ")"));
          list.appendChild(label);
        });
      })
      .catch((e) => fail(e.message));
    pick.addEventListener("submit", (e) => {
      e.preventDefault();
      const chosen = pick.querySelector("input[name=company]:checked");
      if (!chosen) { fail("Choose a company."); return; }
      run(async () => {
        if (!(await call("/api/auth/organization/set-active", { organizationId: chosen.value }, false))) return;
        finish(await call("/api/auth/oauth2/continue", { postLogin: true }, true));
      });
    });
  }

  if (document.querySelector("[data-page=consent]")) {
    document.getElementById("client").textContent = params.get("client_id") || "(unknown client)";
    const scopes = document.getElementById("scopes");
    (params.get("scope") || "").split(" ").filter(Boolean).forEach((s) => {
      const li = document.createElement("li"); li.textContent = s; scopes.appendChild(li);
    });
    document.getElementById("btn-allow").addEventListener("click", () => run(async () => finish(await call("/api/auth/oauth2/consent", { accept: true }, true))));
    document.getElementById("btn-deny").addEventListener("click", () => run(async () => finish(await call("/api/auth/oauth2/consent", { accept: false }, true))));
  }
})();`;
