// Seeding production must be deliberate: --target prod without the exact
// database name is a dry run. Fake owner URLs, nothing is ever contacted.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/seed-company.mjs", import.meta.url));
const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      OWNER_DATABASE_URL_PROD: "postgresql://o:topsecret@prod.invalid:5432/step06_prod?sslmode=require",
      OWNER_DATABASE_URL_DEV: "postgresql://o:topsecret@dev.invalid:5432/step06_dev?sslmode=require",
    },
    timeout: 30000,
  });

describe("db:seed production guard", () => {
  it("--target prod without --confirm is a dry run that never connects", () => {
    const r = run("personal-abc", "--target", "prod");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("DRY RUN");
    expect(r.stdout).toContain("--confirm step06_prod");
    expect(r.stdout + r.stderr).not.toMatch(/topsecret|ENOTFOUND/);
  });

  it("the wrong database name (even the dev one) is still a dry run", () => {
    for (const name of ["step06_dev", "neondb", "step05"]) {
      expect(run("personal-abc", "--target", "prod", "--confirm", name).stdout).toContain("DRY RUN");
    }
  });

  it("the exact production name goes on to connect (and fails on the fake host)", () => {
    const r = run("personal-abc", "--target", "prod", "--confirm", "step06_prod");
    expect(r.stdout).not.toContain("DRY RUN");
    expect(r.status).not.toBe(0);
  });

  it("development needs no confirmation (it holds throwaway data)", () => {
    const r = run("personal-abc");
    expect(r.stdout).not.toContain("DRY RUN");
    expect(r.status).not.toBe(0); // it went on to connect to the fake host
  });

  it("still needs a company ID, wherever the flags are", () => {
    expect(run().status).toBe(2);
    expect(run("--target", "prod").status).toBe(2);
    expect(run("--target", "prod", "personal-abc").stdout).toContain("DRY RUN");
  });
});
