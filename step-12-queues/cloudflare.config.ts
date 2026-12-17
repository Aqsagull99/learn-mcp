import { bindings, defineConfig, exports } from "cf/config";
// Imported as a module (not a path string) so the generated types know what the
// Worker exports, which the tests use through exports.default from cloudflare:workers.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 12's Worker. Every resource id below belongs to this step only, so the
// Worker deploys beside steps 4 to 11 and never touches their data.
export default defineConfig({
  worker: {
    // The Worker's name becomes part of its URL: learn-mcp-step-12.<account>.workers.dev
    name: "learn-mcp-step-12",
    entrypoint,
    // Created on 2026-12-17 (UTC). Dates from 2026-08-04 turn Node.js
    // compatibility on by default, so there is no nodejs_compat flag.
    compatibilityDate: "2026-12-17",
    observability: { enabled: true },
    // UserState (src/user-state.ts): one Durable Object per signed-in person, with
    // SQLite storage. Declaring the export creates the namespace on deploy. The
    // Worker reaches its own class through `exports.UserState` from
    // cloudflare:workers, so it needs no separate binding in env.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    // Run the Worker next to its data: D1 is in APAC (Singapore) and Neon is in
    // aws:ap-southeast-1. Without this, a request from Claude's servers ran in
    // Virginia, every D1 and Neon query crossed the Pacific, and the OAuth
    // token request passed Claude's 10-second limit (found in step 10).
    placement: { mode: "targeted", region: "aws:ap-southeast-1" },
    env: {
      // The Worker's public origin. .dev.vars overrides it for local development.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-12.aqsa-gull-dev-ai99-210.workers.dev"),
      // Uploaded with "cf deploy --secrets-file", and read from .dev.vars locally.
      // There is no DATABASE_URL: the Worker reaches Neon only through Hyperdrive.
      BETTER_AUTH_SECRET: bindings.secret(),

      // Neon, through Hyperdrive's connection pool, as the stockroom_connector
      // role, with query caching OFF: a cache keyed on query text doesn't see
      // which company the transaction set, so it could hand one company
      // another's rows. Locally, the dev branch's string comes from .env
      // (git-ignored); tests replace both strings with a temporary test branch.
      // This step's own config, learn-mcp-step-12-db (step-12 branch, caching off).
      HYPERDRIVE: bindings.hyperdrive({
        id: "8ee383415321402eb3c2872801b874d5",
        dev: { connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE },
      }),
      // A dedicated database for one enterprise company (stockroom_acme on this
      // step's branch, caching OFF). The D1 tenants table names this binding for
      // that company; the tenant router in src/tenant.ts is the only code that reads it.
      HYPERDRIVE_ACME: bindings.hyperdrive({
        id: "e999c9b3406d45418ff3e5eec95e5470",
        dev: { connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ACME },
      }),

      // Workers AI, for embeddings (@cf/baai/bge-m3, src/embeddings.ts). Tests
      // use the test embedder instead (EMBEDDINGS=test) and never call it.
      AI: bindings.ai(),
      // Write-tool calls each person may make per minute, counted in their UserState (step 11).
      WRITE_CALLS_PER_MINUTE: bindings.text("20"),

      // A cache of each company's settings, under org:<orgId>:settings (tenantKey).
      // Neon is the source of truth; an update clears the company's key.
      // This step's own namespace, learn-mcp-step-12-settings.
      SETTINGS_CACHE: bindings.kv({ id: "78d66cc7649e4372b46b33ca8fa5de2e" }),

      // Auth data only: users, sessions, companies and roles. In code this is env.DB.
      // Its migrations are in ./migrations, applied with
      // npm run migrate:local, then npm run migrate:remote.
      DB: bindings.d1({ name: "learn-mcp-step-12-auth", id: "36448379-36ff-46ab-a031-5f5af325f4c9" }),
    },
  },
});
