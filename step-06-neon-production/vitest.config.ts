import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testDatabase } from "./test/neon-branch";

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
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // A Neon branch made for this run, with every migration applied (see
          // test/neon-branch.ts). Never your dev branch from .dev.vars.
          DATABASE_URL: (await testDatabase()).connectionString,
        },
      },
    })),
  ],
  test: {
    // Creates the auth tables before each test file.
    setupFiles: ["./test/apply-migrations.ts"],
    // Deletes the run's Neon branch when the tests finish.
    globalSetup: ["./test/global-setup.ts"],
    // The first test also pays for starting workerd and loading the bundle,
    // which can take several seconds on a cold Windows machine.
    testTimeout: 30_000,
  },
});
