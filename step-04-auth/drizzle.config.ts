import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: "./auth-schema.ts",
  out: "./drizzle",
});
