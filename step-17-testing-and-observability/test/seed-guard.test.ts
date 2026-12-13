// Seeding must be deliberate: both Step 08 databases hold real tenants, so
// without --confirm <exact database name> db:seed is a dry run that never
// connects. Fake owner URLs: nothing real is ever contacted.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/seed-company.mjs", import.meta.url));
const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      OWNER_DATABASE_URL_SHARED: "postgresql://o:topsecret@shared.invalid:5432/step10?sslmode=require",
      OWNER_DATABASE_URL_ENTERPRISE: "postgresql://o:topsecret@ent.invalid:5432/step10_ent?sslmode=require",
    },
    timeout: 30000,
  });

describe("db:seed guard", () => {
  it("without --confirm it is a dry run that never connects, for either database", () => {
    for (const [target, db] of [["shared", "step10"], ["enterprise", "step10_ent"]]) {
      const r = run("personal-abc", "--target", target);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("DRY RUN");
      expect(r.stdout).toContain(`--confirm ${db}`);
      expect(r.stdout + r.stderr).not.toMatch(/topsecret|ENOTFOUND/);
    }
  });

  it("the wrong database name is still a dry run (the other tenant database, or another step's)", () => {
    for (const name of ["step10_ent", "neondb", "step05", "step06_prod"]) {
      expect(run("personal-abc", "--target", "shared", "--confirm", name).stdout).toContain("DRY RUN");
    }
    expect(run("personal-abc", "--target", "enterprise", "--confirm", "step10").stdout).toContain("DRY RUN");
  });

  it("the exact database name goes on to connect (and fails on the fake host)", () => {
    const r = run("personal-abc", "--target", "shared", "--confirm", "step10");
    expect(r.stdout).not.toContain("DRY RUN");
    expect(r.status).not.toBe(0);
  });

  it("there is no default target: a missing or unknown --target is refused before anything else", () => {
    for (const args of [["personal-abc"], ["personal-abc", "--target", "prod"], ["personal-abc", "--target", "all"]]) {
      const r = run(...args);
      expect(r.status, args.join(" ")).not.toBe(0);
      expect(r.stdout).not.toContain("DRY RUN");
    }
  });

  it("still needs a company ID, wherever the flags are", () => {
    expect(run().status).toBe(2);
    expect(run("--target", "shared").status).toBe(2);
    expect(run("--target", "shared", "personal-abc").stdout).toContain("DRY RUN");
  });
});
