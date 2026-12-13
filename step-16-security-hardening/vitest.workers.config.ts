import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Step 11: the UserState Durable Object in the real Workers runtime (workerd,
// through Miniflare, fully local; no Cloudflare account or network needed).
// A small test entry exports only the class, so these tests don't need the
// auth database, Hyperdrive or Workers AI bindings.
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./test/workers/entry.ts",
      miniflare: {
        compatibilityDate: "2026-12-12",
        durableObjects: { USER_STATE: { className: "UserState", useSQLite: true } },
      },
    }),
  ],
  test: {
    include: ["test/workers/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
