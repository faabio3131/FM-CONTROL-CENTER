import { defineConfig } from "drizzle-kit";

// Raw-SQL-owned IRON tables (0022–0025) intentionally remain outside Drizzle generation.
// Never infer a destructive live schema diff from the partial ORM schema.
if (process.argv.slice(2).some(arg => arg === "push" || arg === "drop")) {
  throw new Error("Use only reviewed versioned migrations; direct schema push/drop is forbidden");
}

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required for drizzle commands");
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/infrastructure/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL },
  strict: true,
  verbose: true,
});
