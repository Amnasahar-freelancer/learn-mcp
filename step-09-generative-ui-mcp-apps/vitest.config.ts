import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // legacy/ keeps the replaced Step 09 files (and their old tests) for the
    // record. They are not part of this server, so they never run.
    exclude: [...configDefaults.exclude, "legacy/**"],
    testTimeout: 30_000,
    // beforeAll hooks build several in-memory Postgres (PGlite) databases and
    // run every migration; under a full parallel run that can pass the 10 s
    // default and fail a whole file at random.
    hookTimeout: 60_000,
  },
});
