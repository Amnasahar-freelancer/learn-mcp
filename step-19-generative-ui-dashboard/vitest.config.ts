import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// The node-side suite: every tool through the real MCP handler, on a real
// Postgres (PGlite), with the real UserState class on an in-memory storage.
// The Durable Object's own runtime behaviour (truly simultaneous calls,
// alarms) is tested in workerd by vitest.workers.config.ts.
export default defineConfig({
  resolve: {
    alias: {
      // Workers-only module: the node tests use a stand-in base class.
      "cloudflare:workers": fileURLToPath(new URL("./test/stubs/cloudflare-workers.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    // legacy/ keeps the replaced first build of this step (and their old tests) for the
    // record. They are not part of this server, so they never run.
    // test/workers/ runs in the Workers runtime (npm run test:workers).
    exclude: [...configDefaults.exclude, "legacy/**", "test/workers/**"],
    testTimeout: 30_000,
    // beforeAll hooks build several in-memory Postgres (PGlite) databases and
    // run every migration; under a full parallel run that can pass the 10 s
    // default and fail a whole file at random.
    hookTimeout: 60_000,
  },
});
