import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using this
// step's wrangler.jsonc, so the test hits the same code that gets deployed.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Test-only values. The real secret is never in the project.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "vitest-only-not-a-real-secret-000000",
          // Tests never use your dev branch from .dev.vars. They get a database of
          // their own through TEST_DATABASE_URL (a Neon branch made for the run,
          // added with the sales tables); until then this address goes nowhere.
          DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgresql://no-test-database@invalid.localhost/none",
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    // Creates the auth tables before each test file.
    setupFiles: ["./test/apply-migrations.ts"],
    // The first test also pays for starting workerd and loading the bundle,
    // which can take several seconds on a cold Windows machine.
    testTimeout: 30_000,
  },
});
