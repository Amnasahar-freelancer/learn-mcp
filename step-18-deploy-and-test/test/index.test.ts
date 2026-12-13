// Sign-in, tenancy and HTTP routing (carried over from step 4): the tenant is
// resolved from verified claims and re-checked in D1 on every request, and
// fails closed; /mcp refuses requests without a valid token.
import { describe, expect, it } from "vitest";
import worker, {
  ensurePersonalOrganization,
  fetchClientMetadata,
  findPrimaryOrganization,
  hashPassword,
  personalOrgId,
  resolveTenant,
  verifyPassword,
} from "../src/index.js";

const baseEnv = { BETTER_AUTH_SECRET: "test-secret", BETTER_AUTH_URL: "https://example.com" };

/** A real SQLite database built from the D1 auth migration, behind D1's API. */
async function sqliteD1() {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const db = new DatabaseSync(":memory:");
  const migration = readFileSync(new URL("../drizzle/0000_lame_jubilee.sql", import.meta.url), "utf8");
  for (const stmt of migration.split("--> statement-breakpoint")) if (stmt.trim()) db.exec(stmt);
  db.exec("PRAGMA foreign_keys = ON");
  const stmt = (sql: string, params: unknown[] = []): any => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    first: async () => db.prepare(sql).get(...(params as never[])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(params as never[])) }),
    run: async () => db.prepare(sql).run(...(params as never[])),
    // D1's raw(): rows as arrays of values, used by Drizzle inside Better Auth.
    raw: async () => db.prepare(sql).all(...(params as never[])).map((row) => Object.values(row as object)),
  });
  const addUser = (id: string, email: string) =>
    db.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(id, id, email, Date.now(), Date.now());
  return { db, DB: { prepare: (sql: string) => stmt(sql) }, addUser };
}

const throwingD1 = { prepare: () => { throw new Error("D1 unavailable"); } };

describe("resolveTenant fails closed", () => {
  it("refuses claims without a user or company", async () => {
    const { DB } = await sqliteD1();
    expect(await resolveTenant({}, { ...baseEnv, DB } as any)).toBeNull();
    expect(await resolveTenant({ sub: "user-1" }, { ...baseEnv, DB } as any)).toBeNull();
  });

  it("refuses a verified token when D1 has no membership row", async () => {
    const { DB } = await sqliteD1();
    expect(await resolveTenant({ sub: "user-1", org_id: "org-1" }, { ...baseEnv, DB } as any)).toBeNull();
  });

  it("refuses when the D1 lookup errors (no fallback to token claims)", async () => {
    expect(await resolveTenant({ sub: "user-1", org_id: "org-1", role: "admin" }, { ...baseEnv, DB: throwingD1 } as any)).toBeNull();
  });

  it("takes the role from D1, not from the token", async () => {
    const { db, DB, addUser } = await sqliteD1();
    addUser("owner", "o@example.com");
    addUser("user-1", "u1@example.com");
    await ensurePersonalOrganization({ ...baseEnv, DB } as any, "owner");
    db.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m1', ?, 'user-1', 'member', 1)").run(personalOrgId("owner"));
    const tenant = await resolveTenant({ sub: "user-1", org_id: personalOrgId("owner"), role: "admin", email: "u1@example.com" }, { ...baseEnv, DB } as any);
    expect(tenant).toEqual({ userId: "user-1", orgId: personalOrgId("owner"), role: "member", email: "u1@example.com" });
  });

  it("loses access on the next call once the membership is removed", async () => {
    const { db, DB, addUser } = await sqliteD1();
    addUser("user-1", "u1@example.com");
    const env = { ...baseEnv, DB } as any;
    const orgId = await ensurePersonalOrganization(env, "user-1");
    expect(await resolveTenant({ sub: "user-1", org_id: orgId }, env)).not.toBeNull();
    db.prepare("DELETE FROM member WHERE user_id = 'user-1'").run();
    expect(await resolveTenant({ sub: "user-1", org_id: orgId }, env)).toBeNull();
  });
});

describe("personal company", () => {
  it("is created with an admin membership, ids and integer timestamps", async () => {
    const { db, DB, addUser } = await sqliteD1();
    addUser("user-1", "u1@example.com");
    const env = { ...baseEnv, DB } as any;
    const orgId = await ensurePersonalOrganization(env, "user-1", "Ada");
    expect(orgId).toBe("personal-user-1");
    const org = db.prepare("SELECT * FROM organization WHERE id = ?").get(orgId!) as any;
    expect(org.name).toBe("Ada (personal)");
    expect(typeof org.created_at).toBe("number");
    const member = db.prepare("SELECT * FROM member WHERE organization_id = ? AND user_id = ?").get(orgId!, "user-1") as any;
    expect(member.id).toMatch(/[0-9a-f-]{36}/);
    expect(member.role).toBe("admin");
    expect(await resolveTenant({ sub: "user-1", org_id: orgId }, env)).toMatchObject({ userId: "user-1", orgId, role: "admin" });
  });

  it("is idempotent, and returns null rather than throwing when D1 fails", async () => {
    const { db, DB, addUser } = await sqliteD1();
    addUser("user-1", "u1@example.com");
    await ensurePersonalOrganization({ ...baseEnv, DB } as any, "user-1", "Ada");
    await ensurePersonalOrganization({ ...baseEnv, DB } as any, "user-1", "Ada");
    expect((db.prepare("SELECT COUNT(*) n FROM organization").get() as any).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) n FROM member").get() as any).n).toBe(1);
    await expect(ensurePersonalOrganization({ ...baseEnv, DB: throwingD1 } as any, "user-1")).resolves.toBeNull();
  });

  it("findPrimaryOrganization prefers a company the user administers, creating one if needed", async () => {
    const { db, DB, addUser } = await sqliteD1();
    addUser("user-1", "u1@example.com");
    addUser("user-2", "u2@example.com");
    const env = { ...baseEnv, DB } as any;
    expect(await findPrimaryOrganization(env, "user-2")).toBe(personalOrgId("user-2"));
    db.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m1', ?, 'user-1', 'member', 1)").run(personalOrgId("user-2"));
    expect(await findPrimaryOrganization(env, "user-1")).toBe(personalOrgId("user-2"));
    await ensurePersonalOrganization(env, "user-1");
    expect(await findPrimaryOrganization(env, "user-1")).toBe(personalOrgId("user-1"));
  });
});

describe("passwords", () => {
  it("round-trip with PBKDF2, reject a wrong password and use a fresh salt", async () => {
    const hash = await hashPassword("correct horse battery staple");
    expect(hash.startsWith("pbkdf2$100000$")).toBe(true);
    expect(await verifyPassword({ hash, password: "correct horse battery staple" })).toBe(true);
    expect(await verifyPassword({ hash, password: "wrong password" })).toBe(false);
    expect(await verifyPassword({ hash: "not-a-valid-hash", password: "x" })).toBe(false);
    expect(await hashPassword("same")).not.toBe(await hashPassword("same"));
  });
});

describe("CIMD client metadata fetch", () => {
  async function withFetch(response: () => Response, run: () => Promise<void>) {
    const original = globalThis.fetch;
    let calls = 0;
    (globalThis as any).fetch = async () => { calls++; return response(); };
    try { await run(); } finally { (globalThis as any).fetch = original; }
    return calls;
  }

  it.each([301, 302, 303, 307, 308])("refuses a %i redirect without following it", async (status) => {
    const calls = await withFetch(
      () => new Response(null, { status, headers: { location: "https://evil.example" } }),
      () => expect(fetchClientMetadata("https://client.example/metadata.json")).rejects.toThrow(`redirect (${status})`),
    );
    expect(calls).toBe(1);
  });

  it("accepts 304, rejects non-JSON and non-2xx, returns valid JSON", async () => {
    await withFetch(() => new Response(null, { status: 304 }), async () => {
      expect((await fetchClientMetadata("https://client.example/m.json")).status).toBe(304);
    });
    await withFetch(() => new Response("hi", { status: 200, headers: { "content-type": "text/plain" } }), () =>
      expect(fetchClientMetadata("https://client.example/m.json")).rejects.toThrow(/invalid content type/));
    await withFetch(() => new Response("no", { status: 404 }), () =>
      expect(fetchClientMetadata("https://client.example/m.json")).rejects.toThrow(/fetch failed with 404/));
    await withFetch(() => Response.json({ client_name: "Test Client" }), async () => {
      expect(await (await fetchClientMetadata("https://client.example/m.json")).json()).toEqual({ client_name: "Test Client" });
    });
  });
});

describe("HTTP routes", () => {
  it("serves the sign-in and consent pages with a strict CSP and nothing reflected", async () => {
    const { DB } = await sqliteD1();
    for (const path of ["/sign-in", "/consent"]) {
      const res = await worker.fetch(new Request(`https://example.com${path}?client_id=abc&sig=x`), { ...baseEnv, DB } as any, {});
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      const html = await res.text();
      expect(html).toContain('<script src="/auth-pages.js"></script>');
      expect(html).not.toContain("abc");
    }
    const js = await worker.fetch(new Request("https://example.com/auth-pages.js"), { ...baseEnv, DB } as any, {});
    expect(js.headers.get("content-type")).toContain("javascript");
  });

  it("GET / returns a JSON banner pointing at /mcp", async () => {
    const { DB } = await sqliteD1();
    const res = await worker.fetch(new Request("https://example.com/"), { ...baseEnv, DB } as any, {});
    const body = (await res.json()) as Record<string, string>;
    expect(body).toMatchObject({ name: "learn-mcp-step-18", mcp_endpoint: "https://example.com/mcp" });
  });

  it("refuses /mcp without a token, with a challenge pointing at metadata that exists", async () => {
    const { DB } = await sqliteD1();
    const env = { ...baseEnv, DB } as any;
    const res = await worker.fetch(new Request("https://example.com/mcp", { method: "POST" }), env, {});
    expect(res.status).toBe(401);
    const metadataUrl = (res.headers.get("www-authenticate") ?? "").match(/resource_metadata="([^"]+)"/)?.[1];
    expect(metadataUrl).toBe("https://example.com/.well-known/oauth-protected-resource/mcp");
    const meta = await worker.fetch(new Request(metadataUrl!), env, {});
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ resource: "https://example.com/mcp" });
  });

  it("refuses /mcp with a forged, unsigned token", async () => {
    const { DB } = await sqliteD1();
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const forged = `${b64({ alg: "none" })}.${b64({ sub: "attacker", org_id: "victim-org", aud: "https://example.com/mcp" })}.`;
    const res = await worker.fetch(
      new Request("https://example.com/mcp", { method: "POST", headers: { authorization: `Bearer ${forged}` } }),
      { ...baseEnv, DB } as any,
      {},
    );
    expect(res.status).toBe(401);
  });

  it("ignores the old x-test-auth headers completely", async () => {
    const { DB } = await sqliteD1();
    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "x-test-auth": "test-secret", "x-test-user-id": "u", "x-test-org-id": "demo-org", "x-test-role": "admin" },
      }),
      { ...baseEnv, BETTER_AUTH_URL: "http://localhost", DB } as any,
      {},
    );
    expect(res.status).toBe(401);
  });

  it("without the auth secrets, /mcp is 401 and /api/auth explains what is missing", async () => {
    const env = { DB: throwingD1 } as any;
    expect((await worker.fetch(new Request("https://example.com/mcp", { method: "POST" }), env, {})).status).toBe(401);
    const authRes = await worker.fetch(new Request("https://example.com/api/auth/jwks"), env, {});
    expect(authRes.status).toBe(501);
    expect(await authRes.json()).toMatchObject({ error: "auth_not_configured" });
  });
});
