/**
 * Better Auth config reference for Step 06.
 *
 * Real setup (manual/external): install/configure better-auth packages, create D1, set secrets,
 * generate/apply migrations (`npx auth generate`, `wrangler d1 migrations apply ...`).
 *
 * Intended plugins: mcp(), cimd(), jwt(), organization().
 */
export type Step06AuthEnv = {
  DB: unknown;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
};

export const step06AuthConfig = {
  plugins: ["mcp", "cimd", "jwt", "organization"] as const,
  notes: {
    mcp: "OAuth server for MCP clients (Claude/ChatGPT).",
    cimd: "Client ID Metadata Documents preferred; DCR only as fallback.",
    jwt: "JWT issuance/verification support.",
    organization: "Companies (tenants) + roles; create personal company on first sign-in.",
  },
};

export function getAuthSetupChecklist() {
  return [
    "Create D1 database and set wrangler d1_databases.database_id",
    "Set BETTER_AUTH_SECRET and BETTER_AUTH_URL via wrangler secret/.dev.vars",
    "Create Neon branch step-06 and a dev branch from it",
    "Create Hyperdrive in front of the production branch, query caching off",
    "Set HYPERDRIVE binding in wrangler.jsonc",
    "Apply Neon migrations from db/migrations/ (including RLS and connector role)",
    "Deploy and connect Claude/ChatGPT to /mcp",
  ];
}
