import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins/organization";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";

async function fetchClientMetadata(
  input: string | URL,
  init?: RequestInit
): Promise<Response> {
  throw new Error(
    "CIMD metadata fetch is not implemented in schema generation config."
  );
}

export const auth = betterAuth({
  secret: process.env.BETTER_AUTH_SECRET!,
  baseURL: process.env.BETTER_AUTH_URL!,
  plugins: [
    jwt(),
    organization(),
    mcp({
      loginPage: "/api/auth/sign-in",
      consentPage: "/api/auth/consent",
      resource: `${process.env.BETTER_AUTH_URL}/mcp`,
    }),
    cimd({
      fetchClientMetadataResource: fetchClientMetadata,
      metadataProfile: "mcp-2026-07-28",
    }),
  ],
});
