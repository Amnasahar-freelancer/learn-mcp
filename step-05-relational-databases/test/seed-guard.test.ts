// The seed command must never write unless told the exact database name.
// These runs use an unreachable fake connection string: a dry run never
// connects, so they prove nothing is attempted without --confirm.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/seed-company.mjs", import.meta.url));
const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: "postgresql://u:topsecret@db.invalid:5432/step05?sslmode=require" },
    timeout: 20000,
  });

describe("db:seed safety guard", () => {
  it("without --confirm it is a dry run: exits 0, says nothing changed, never connects", () => {
    const r = run("personal-abc");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("DRY RUN");
    expect(r.stdout).toContain("--confirm step05");
    expect(r.stderr).not.toMatch(/ENOTFOUND|connect/i);
  });

  it("with the wrong database name it is still a dry run", () => {
    const r = run("personal-abc", "--confirm", "neondb");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("DRY RUN");
  });

  it("only the exact database name goes on to connect (here it fails to reach the fake host)", () => {
    const r = run("personal-abc", "--confirm", "step05");
    expect(r.stdout).not.toContain("DRY RUN");
    expect(r.status).not.toBe(0);
  });

  it("never prints the password, and still needs a company ID", () => {
    expect(run("personal-abc").stdout).not.toContain("topsecret");
    const r = run();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("usage");
  });
});
