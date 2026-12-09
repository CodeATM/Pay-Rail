import { defineConfig } from "drizzle-kit";
import { loadEnvFile } from "@payrail/config";

loadEnvFile();

const url =
  process.env.DATABASE_URL_DIRECT ??
  process.env.DATABASE_URL ??
  "postgresql://payrail:payrail@localhost:5432/payrail";

export default defineConfig({
  schema: "./src/schema/index.ts",
  out: "./src/migrations",
  dialect: "postgresql",
  dbCredentials: { url },
  strict: true,
  verbose: true,
});
