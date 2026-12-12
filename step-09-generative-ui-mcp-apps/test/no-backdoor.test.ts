// The first Step 08 build shipped a test-only login: a request whose
// x-test-auth header equalled BETTER_AUTH_SECRET could pick its own user,
// company, role and tier. These tests make sure nothing like it exists:
// in the source, and at the Worker's front door.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("pg", async () => ({ Client: (await import("./helpers/database.js")).FakePgClient }));

import worker from "../src/index.js";
import { pgState } from "./helpers/database.js";

const SECRET = "a-long-random-secret-for-tests-0123456789abcdef";

describe("no test-auth backdoor", () => {
  it("the source has no test headers, no org-ID-prefix tiers and no secret-as-credential check", () => {
    const dir = fileURLToPath(new URL("../src/", import.meta.url));
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(dir + file, "utf8");
      expect(text, file).not.toMatch(/x-test|test-auth|testSecret|testHeader/i);
      expect(text, file).not.toMatch(/startsWith\(\s*["']ent-/);
      expect(text, file).not.toMatch(/headers\.get\([^)]*\)\s*={2,3}\s*(env\.)?BETTER_AUTH_SECRET/);
    }
  });

  it("the Worker never takes a company, user, role or tier from request headers, even with the secret", async () => {
    const touched: string[] = [];
    const env = {
      BETTER_AUTH_SECRET: SECRET,
      BETTER_AUTH_URL: "https://test.example",
      DB: { prepare: (sql: string) => { touched.push(sql); throw new Error("D1 must not be reached"); } },
      HYPERDRIVE: { connectionString: "postgresql://step08_connector:x@h.local/step09_shared" },
      HYPERDRIVE_ENTERPRISE: { connectionString: "postgresql://step08_connector:x@h.local/ent" },
    };
    pgState.clientsOpened = 0;
    for (const org of ["ent-corp", "co-alpha", "demo-org"]) {
      const res = await worker.fetch(
        new Request("https://test.example/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-test-auth": SECRET,
            "x-test-user-id": "attacker",
            "x-test-org-id": org,
            "x-test-role": "admin",
            authorization: "Bearer not.a.token",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        env as never,
        {},
      );
      expect(res.status, org).toBe(401);
    }
    expect(pgState.clientsOpened).toBe(0); // no database connection was ever opened
  });
});
