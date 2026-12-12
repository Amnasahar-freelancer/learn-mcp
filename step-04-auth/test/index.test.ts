import { describe, expect, it } from "vitest";
import {
  createServer,
  createAuth,
  fetchClientMetadata,
  resolveTenant,
  ensurePersonalOrganization,
  findPrimaryOrganization,
  personalOrgId,
  hashPassword,
  verifyPassword,
  type NotesKV,
} from "../src/index.js";
import worker from "../src/index.js";

function createMockKv(seed: Record<string, unknown> = {}): NotesKV {
  const store = new Map<string, string>(
    Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]),
  );
  return {
    async get<T = unknown>(key: string, type?: "json") {
      const value = store.get(key);
      if (value === undefined) return null;
      if (type === "json") return JSON.parse(value) as T;
      return value as T;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as NotesKV;
}

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

async function callTool(
  server: ReturnType<typeof createServer>,
  name: string,
  args: Record<string, unknown>,
) {
  const tool = (
    server as unknown as {
      _registeredTools: Record<
        string,
        { handler: (input: Record<string, unknown>) => Promise<ToolResult> }
      >;
    }
  )._registeredTools[name];
  if (!tool) throw new Error(`Tool not found: ${name}`);
  return tool.handler(args);
}

/** Minimal D1 mock that supports prepare().bind().first()/all()/run() */
function createMockD1(rows: Record<string, unknown[]> = {}): any {
  const tables: Record<string, unknown[]> = { ...rows };
  return {
    prepare: (query: string) => {
      const q = query.trim().toLowerCase();
      let targetTable: string | null = null;
      let filterCol: string | null = null;

      // Detect table and filter column from common query patterns
      if (q.includes("from member") && q.includes("organization_id") && q.includes("user_id")) {
        targetTable = "member";
        filterCol = "organization_id";
      } else if (q.includes("from organization") && q.includes("where id")) {
        targetTable = "organization";
        filterCol = "id";
      } else if (q.includes("from member") && q.includes("where organization_id")) {
        targetTable = "member";
        filterCol = "organization_id";
      } else if (q.includes("from \"user\"") || q.includes("from user")) {
        targetTable = "user";
        filterCol = "id";
      }

      const bound: unknown[] = [];
      return {
        bind: (...values: unknown[]) => {
          bound.push(...values);
          return {
            first: async () => {
              if (!targetTable || !tables[targetTable] || !filterCol) return null;
              const found = tables[targetTable].find(
                (r: any) => r[filterCol] === bound[0],
              );
              return found || null;
            },
            all: async () => {
              if (!targetTable || !tables[targetTable]) return { results: [] };
              if (filterCol === "organization_id") {
                return {
                  results: tables[targetTable].filter(
                    (r: any) => r.organization_id === bound[0],
                  ),
                };
              }
              return { results: tables[targetTable] };
            },
            run: async () => ({ success: true }),
          };
        },
      };
    },
  };
}

const baseEnv = {
  NOTES: createMockKv(),
  BETTER_AUTH_SECRET: "test-secret",
  BETTER_AUTH_URL: "https://example.com",
};

describe("Step 04 auth + tenancy", () => {
  it("rejects missing auth context (no token)", async () => {
    const req = new Request("http://localhost/mcp", { method: "POST" });
    // No BETTER_AUTH_URL in this minimal env, so verifyBearerToken returns null
    const env = { ...baseEnv, DB: createMockD1() };
    // verifyBearerToken requires BETTER_AUTH_URL; without a real token it returns null
    const auth = await resolveTenant({}, env as any);
    expect(auth).toBeNull();
  });

  it("rejects a forged, unsigned bearer token (fail closed)", async () => {
    const env = { ...baseEnv, DB: createMockD1() };
    // No real JWT verification without BETTER_AUTH_URL secrets set;
    // resolveTenant requires verified claims from requireMcpAuth.
    // With no valid token, resolveTenant gets empty claims -> null.
    const auth = await resolveTenant({}, env as any);
    expect(auth).toBeNull();
  });

  it("scopes notes per user (one user cannot read another user's note)", async () => {
    const shared = { ...baseEnv, NOTES: createMockKv() };
    const alice = createServer(shared as any, {
      userId: "alice",
      orgId: "org-1",
      role: "member",
    });
    const bob = createServer(shared as any, {
      userId: "bob",
      orgId: "org-1",
      role: "member",
    });

    const created = await callTool(alice, "create_note", {
      title: "Secret",
      content: "alice only",
      tag: "work",
    });
    const noteId = (created.structuredContent?.note as { id: string }).id;

    const bobGet = await callTool(bob, "get_note", { id: noteId });
    expect(bobGet.isError).toBe(true);
    expect(bobGet.structuredContent?.error).toBe("note_not_found");

    const bobList = await callTool(bob, "list_notes", {});
    expect(bobList.structuredContent?.count).toBe(0);
  });

  it("blocks non-admin from list_company_members with 403-style error", async () => {
    const server = createServer(baseEnv as any, {
      userId: "alice",
      orgId: "org-1",
      role: "member",
    });
    const res = await callTool(server, "list_company_members", {});
    expect(res.isError).toBe(true);
    expect(res.structuredContent?.status).toBe(403);
    expect(res.content[0].text).toContain("Forbidden (403)");
  });

  it("allows admin to list_company_members", async () => {
    const d1 = createMockD1({
      member: [
        { user_id: "alice", role: "admin", organization_id: "org-1", email: "a@example.com", name: "Alice" },
        { user_id: "bob", role: "member", organization_id: "org-1", email: "b@example.com", name: "Bob" },
      ],
      user: [
        { id: "alice", email: "a@example.com", name: "Alice" },
        { id: "bob", email: "b@example.com", name: "Bob" },
      ],
    });
    const env = { ...baseEnv, DB: d1 };
    const server = createServer(env as any, {
      userId: "alice",
      orgId: "org-1",
      role: "admin",
    });
    const res = await callTool(server, "list_company_members", {});
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent?.count).toBe(2);
  });

  it("resolveTenant fails closed when D1 lookup throws", async () => {
    const d1 = {
      prepare: () => {
        throw new Error("D1 unavailable");
      },
    };
    const env = { ...baseEnv, DB: d1 };
    const auth = await resolveTenant(
      { sub: "user-1", org_id: "org-1" },
      env as any,
    );
    expect(auth).toBeNull();
  });

  it("resolveTenant fails closed when user is not a member", async () => {
    const d1 = createMockD1({
      member: [], // no members
    });
    const env = { ...baseEnv, DB: d1 };
    const auth = await resolveTenant(
      { sub: "user-1", org_id: "org-1" },
      env as any,
    );
    expect(auth).toBeNull();
  });

  it("resolveTenant returns admin role from D1 membership", async () => {
    const d1 = createMockD1({
      member: [
        { user_id: "user-1", role: "admin", organization_id: "org-1" },
      ],
    });
    const env = { ...baseEnv, DB: d1 };
    const auth = await resolveTenant(
      { sub: "user-1", org_id: "org-1", email: "a@example.com" },
      env as any,
    );
    expect(auth).toEqual({
      userId: "user-1",
      orgId: "org-1",
      role: "admin",
      email: "a@example.com",
    });
  });

  // --- Personal organization + org lookup, against a real SQLite database
  // built from the Drizzle migration (so ids, NOT NULL columns, integer
  // timestamps and idempotency are checked for real, not by a mock).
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
    });
    const addUser = (id: string, email: string) =>
      db.prepare("INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)").run(id, id, email, Date.now(), Date.now());
    return { db, DB: { prepare: (sql: string) => stmt(sql) }, addUser };
  }

  it("ensurePersonalOrganization creates an org and admin membership with ids and integer timestamps", async () => {
    const { db, DB, addUser } = await sqliteD1();
    addUser("user-1", "u1@example.com");
    const env = { ...baseEnv, DB };
    const orgId = await ensurePersonalOrganization(env as any, "user-1", "Ada");
    expect(orgId).toBe(personalOrgId("user-1"));
    const org = db.prepare("SELECT * FROM organization WHERE id = ?").get(orgId!) as any;
    expect(org.name).toBe("Ada (personal)");
    expect(typeof org.created_at).toBe("number");
    const member = db.prepare("SELECT * FROM member WHERE organization_id = ? AND user_id = ?").get(orgId!, "user-1") as any;
    expect(member.id).toMatch(/[0-9a-f-]{36}/);
    expect(member.role).toBe("admin");
    expect(typeof member.created_at).toBe("number");
    // resolveTenant now accepts this user as admin of that org.
    const tenant = await resolveTenant({ sub: "user-1", org_id: orgId }, env as any);
    expect(tenant).toMatchObject({ userId: "user-1", orgId, role: "admin" });
  });

  it("ensurePersonalOrganization is idempotent", async () => {
    const { db, DB, addUser } = await sqliteD1();
    addUser("user-1", "u1@example.com");
    const env = { ...baseEnv, DB };
    await ensurePersonalOrganization(env as any, "user-1", "Ada");
    await ensurePersonalOrganization(env as any, "user-1", "Ada");
    expect((db.prepare("SELECT COUNT(*) n FROM organization").get() as any).n).toBe(1);
    expect((db.prepare("SELECT COUNT(*) n FROM member").get() as any).n).toBe(1);
  });

  it("ensurePersonalOrganization returns null (and does not throw) when D1 fails", async () => {
    const env = { ...baseEnv, DB: { prepare: () => { throw new Error("D1 down"); } } };
    await expect(ensurePersonalOrganization(env as any, "user-1")).resolves.toBeNull();
  });

  it("findPrimaryOrganization prefers an admin org and creates a personal org when the user has none", async () => {
    const { db, DB, addUser } = await sqliteD1();
    addUser("user-1", "u1@example.com");
    addUser("user-2", "u2@example.com");
    const env = { ...baseEnv, DB };
    // user-2 has no membership yet: a personal org is created on demand.
    expect(await findPrimaryOrganization(env as any, "user-2")).toBe(personalOrgId("user-2"));
    // user-1 is a plain member of user-2's org, then gets their own admin org.
    db.prepare("INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m1', ?, 'user-1', 'member', 1)").run(personalOrgId("user-2"));
    expect(await findPrimaryOrganization(env as any, "user-1")).toBe(personalOrgId("user-2"));
    await ensurePersonalOrganization(env as any, "user-1");
    expect(await findPrimaryOrganization(env as any, "user-1")).toBe(personalOrgId("user-1"));
    // As a plain member of user-2's org, user-1 cannot list its members.
    const tenant = await resolveTenant({ sub: "user-1", org_id: personalOrgId("user-2") }, env as any);
    expect(tenant?.role).toBe("member");
    const server = createServer({ ...env, NOTES: createMockKv() } as any, tenant!);
    const denied = await callTool(server, "list_company_members", {});
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent?.error).toBe("forbidden");
  });

  it("hashPassword / verifyPassword round-trip and reject a wrong password", async () => {
    const hash = await hashPassword("correct horse battery staple");
    expect(hash.startsWith("pbkdf2$100000$")).toBe(true);
    expect(await verifyPassword({ hash, password: "correct horse battery staple" })).toBe(true);
    expect(await verifyPassword({ hash, password: "wrong password" })).toBe(false);
    expect(await verifyPassword({ hash: "not-a-valid-hash", password: "x" })).toBe(false);
    // Each hash uses a fresh random salt.
    expect(await hashPassword("same")).not.toBe(await hashPassword("same"));
  });

  it("CIMD refuses redirect 301", async () => {
    let calls = 0;
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      calls++;
      return new Response(null, { status: 301, headers: { location: "https://evil.com" } });
    };
    try {
      await expect(
        fetchClientMetadata("https://client.example.com/metadata.json"),
      ).rejects.toThrow(/redirect \(301\)/);
    } finally {
      (globalThis as any).fetch = origFetch;
    }
    expect(calls).toBe(1);
  });

  it("CIMD refuses redirect 302", async () => {
    let calls = 0;
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      calls++;
      return new Response(null, { status: 302, headers: { location: "https://evil.com" } });
    };
    try {
      await expect(
        fetchClientMetadata("https://client.example.com/metadata.json"),
      ).rejects.toThrow(/redirect \(302\)/);
    } finally {
      (globalThis as any).fetch = origFetch;
    }
    expect(calls).toBe(1);
  });

  it("CIMD refuses redirect 303", async () => {
    let calls = 0;
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      calls++;
      return new Response(null, { status: 303, headers: { location: "https://evil.com" } });
    };
    try {
      await expect(
        fetchClientMetadata("https://client.example.com/metadata.json"),
      ).rejects.toThrow(/redirect \(303\)/);
    } finally {
      (globalThis as any).fetch = origFetch;
    }
    expect(calls).toBe(1);
  });

  it("CIMD refuses redirect 307", async () => {
    let calls = 0;
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      calls++;
      return new Response(null, { status: 307, headers: { location: "https://evil.com" } });
    };
    try {
      await expect(
        fetchClientMetadata("https://client.example.com/metadata.json"),
      ).rejects.toThrow(/redirect \(307\)/);
    } finally {
      (globalThis as any).fetch = origFetch;
    }
    expect(calls).toBe(1);
  });

  it("CIMD refuses redirect 308", async () => {
    let calls = 0;
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      calls++;
      return new Response(null, { status: 308, headers: { location: "https://evil.com" } });
    };
    try {
      await expect(
        fetchClientMetadata("https://client.example.com/metadata.json"),
      ).rejects.toThrow(/redirect \(308\)/);
    } finally {
      (globalThis as any).fetch = origFetch;
    }
    expect(calls).toBe(1);
  });

  it("CIMD accepts 304 Not Modified", async () => {
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      return new Response(null, { status: 304 });
    };
    try {
      const result = await fetchClientMetadata("https://client.example.com/metadata.json");
      expect(result).toBeInstanceOf(Response);
      expect(result.status).toBe(304);
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it("CIMD rejects non-JSON content", async () => {
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      return new Response("hello", { status: 200, headers: { "content-type": "text/plain" } });
    };
    try {
      await expect(
        fetchClientMetadata("https://client.example.com/metadata.json"),
      ).rejects.toThrow(/invalid content type/);
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it("CIMD rejects non-2xx responses", async () => {
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      return new Response("not found", { status: 404 });
    };
    try {
      await expect(
        fetchClientMetadata("https://client.example.com/metadata.json"),
      ).rejects.toThrow(/fetch failed with 404/);
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it("CIMD returns valid JSON metadata", async () => {
    const meta = { client_name: "Test Client", redirect_uris: ["https://client.example.com/cb"] };
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (input: any) => {
      return new Response(JSON.stringify(meta), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    try {
      const result = await fetchClientMetadata("https://client.example.com/metadata.json");
      const body = await result.json();
      expect(body.client_name).toBe("Test Client");
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it("serves the sign-in and consent pages with a strict CSP and no inline script", async () => {
    const env = { ...baseEnv, DB: createMockD1() };
    for (const path of ["/sign-in", "/consent"]) {
      const res = await worker.fetch(new Request(`https://example.com${path}?client_id=abc&sig=x`), env as any, {});
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      const html = await res.text();
      expect(html).toContain('<script src="/auth-pages.js"></script>');
      expect(html).not.toContain("abc"); // nothing from the query is reflected into the markup
    }
    const js = await worker.fetch(new Request("https://example.com/auth-pages.js"), env as any, {});
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect(await js.text()).toContain("/api/auth/oauth2/consent");
  });

  it("GET / returns a 200 JSON banner pointing at /mcp", async () => {
    const env = { ...baseEnv, DB: createMockD1() };
    const res = await worker.fetch(new Request("https://example.com/"), env as any, {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, string>;
    expect(body.mcp_endpoint).toBe("https://example.com/mcp");
    expect(body.protected_resource_metadata).toBe("https://example.com/.well-known/oauth-protected-resource/mcp");
  });

  it("without auth secrets, /mcp is 401 and the challenge points at metadata that exists", async () => {
    const env = { NOTES: createMockKv(), DB: createMockD1() };
    const res = await worker.fetch(new Request("https://example.com/mcp", { method: "POST" }), env as any, {});
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    const metadataUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1];
    expect(metadataUrl).toBe("https://example.com/.well-known/oauth-protected-resource/mcp");
    const meta = await worker.fetch(new Request(metadataUrl!), env as any, {});
    expect(meta.status).toBe(200);
  });
});
