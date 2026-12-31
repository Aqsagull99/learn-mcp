import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { testDatabase } from "./test/neon-branch.ts";

// Runs the tests inside the real Workers runtime (workerd), using this
// step's cloudflare.config.ts, so the test hits the same code that gets deployed.
export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      // A Neon branch made for this run, with every migration applied (see
      // test/neon-branch.ts). Never your dev branch from .env.
      const database = await testDatabase();
      // Set before cloudflare.config.ts is read, so the HYPERDRIVE binding
      // can never fall back to the dev branch's string in .env.
      process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = database.connectorUrl;
      process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ACME = database.dedicatedConnectorUrl;
      return {
        // Reads ./cloudflare.config.ts.
        config: true,
        // No binding reaches Cloudflare (the AI binding would): tests and CI need
        // no network to Cloudflare and no login. Embeddings come from the test embedder.
        remoteBindings: false,
        miniflare: {
          // The Worker reaches the test branch as the connector role, as in production.
          // HYPERDRIVE_ACME is the enterprise test company's own database on the same branch.
          hyperdrives: { HYPERDRIVE: database.connectorUrl, HYPERDRIVE_ACME: database.dedicatedConnectorUrl },
          bindings: {
            // Test-only values. The real secret is never in the project.
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "vitest-only-not-a-real-secret-000000",
            CONFIRMATION_SECRET: "vitest-only-confirmation-key-0000000",
            // The deterministic test embedder (scripts/retrieval-lib.mjs), never bge-m3.
            EMBEDDINGS: "test",
            // Raised from the real 20: one test user makes dozens of writes in a few
            // seconds. test/rate-limit.test.ts fills the window to this value instead.
            WRITE_CALLS_PER_MINUTE: "60",
            TEST_MIGRATIONS: await readD1Migrations("./migrations"),
            // The owner role, for fixtures that add customers and products and
            // for checks of the roles themselves. Tools never see it.
            TEST_OWNER_DATABASE_URL: database.ownerUrl,
            TEST_DEDICATED_OWNER_DATABASE_URL: database.dedicatedOwnerUrl,
          },
        },
      };
    }),
  ],
  test: {
    // One test file at a time. Each file runs in its own workerd, and on a
    // two-core laptop several at once starved them of CPU: the database sat
    // "idle in transaction" waiting for the test for up to 14.6 s, so the
    // Worker's own 5 s connect and 10 s query timeouts fired ("Connection
    // terminated unexpectedly", "This socket has been closed"). Two at a time
    // was enough for 18 files, but not once the search tests made it 19.
    // The timeouts protect production, so the tests slow down instead.
    maxWorkers: 1,
    // Creates the auth tables before each test file.
    setupFiles: ["./test/apply-migrations.ts"],
    // Deletes the run's Neon branch when the tests finish.
    globalSetup: ["./test/global-setup.ts"],
    // The first test also pays for starting workerd and loading the bundle,
    // which can take several seconds on a cold Windows machine.
    testTimeout: 30_000,
    // beforeAll hooks sign up, seed the test branch and connect, which can
    // take longer than the 10-second default on a cold start.
    hookTimeout: 30_000,
  },
});
