import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using this
// step's wrangler.jsonc, so the test hits the same code that gets deployed.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    // The first test also pays for starting workerd and loading the bundle,
    // which can take several seconds on a cold Windows machine.
    testTimeout: 30_000,
  },
});
