// Builds the Worker (src/index.ts) with Cloudflare's Vite plugin, which reads
// cloudflare.config.ts. The widgets have their own config (widgets/vite.config.ts),
// run by scripts/build-widgets.mjs before this build.
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // The MCP SDK imports "zod/v4" and Better Auth imports "zod". Two entry points
    // into zod in one bundle crashed the Worker on start ("ZodLazy is not a
    // constructor") under Wrangler's bundler, so both names point at one zod.
    alias: { "zod/v4": "zod" },
  },
});
