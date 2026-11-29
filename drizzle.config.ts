import { env } from "#/utils/env";
import { defineConfig } from "drizzle-kit";
import { Effect, Redacted } from "effect";

// Read the configuration synchronously for the Drizzle Kit CLI:
const POSTGRESQL_URL = Effect.runSync(env.POSTGRESQL_URL);

export default defineConfig({
  dialect: "postgresql",
  dbCredentials: {
    url: Redacted.value(POSTGRESQL_URL),
  },
  out: "./drizzle",
  schema: "./src/tables/*.table.ts",
});
