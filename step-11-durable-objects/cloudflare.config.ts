import { bindings, defineConfig } from "cf/config";
// Imported as a module (not a path string) so the generated types know what the
// Worker exports, which the tests use through exports.default from cloudflare:workers.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Step 11's Worker. Every resource id below belongs to this step only, so the
// Worker deploys beside steps 4 to 10 and never touches their data.
export default defineConfig({
  worker: {
    // The Worker's name becomes part of its URL: learn-mcp-step-11.<account>.workers.dev
    name: "learn-mcp-step-11",
    entrypoint,
    // Created on 2026-12-11 (UTC). Dates from 2026-08-04 turn Node.js
    // compatibility on by default, so there is no nodejs_compat flag.
    compatibilityDate: "2026-12-11",
    observability: { enabled: true },
    // Run the Worker next to its data: D1 is in APAC (Singapore) and Neon is in
    // aws:ap-southeast-1. Without this, a request from Claude's servers ran in
    // Virginia, every D1 and Neon query crossed the Pacific, and the OAuth
    // token request passed Claude's 10-second limit (found in step 10).
    placement: { mode: "targeted", region: "aws:ap-southeast-1" },
    env: {
      // The Worker's public origin. .dev.vars overrides it for local development.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-11.aqsagull.workers.dev"),
      // Uploaded with "cf deploy --secrets-file", and read from .dev.vars locally.
      // There is no DATABASE_URL: the Worker reaches Neon only through Hyperdrive.
      BETTER_AUTH_SECRET: bindings.secret(),

      // Neon, through Hyperdrive's connection pool, as the stockroom_connector
      // role, with query caching OFF: a cache keyed on query text doesn't see
      // which company the transaction set, so it could hand one company
      // another's rows. Locally, the dev branch's string comes from .env
      // (git-ignored); tests replace both strings with a temporary test branch.
      // TODO(step 11 resources): replace with learn-mcp-step-11-db's id.
      HYPERDRIVE: bindings.hyperdrive({
        id: "dfc2563b36194a72a0d700f0e48a972c",
        dev: { connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE },
      }),
      // A dedicated database for one enterprise company (stockroom_acme on this
      // step's branch, caching OFF). The D1 tenants table names this binding for
      // that company; the tenant router in src/tenant.ts is the only code that reads it.
      // TODO(step 11 resources): replace with learn-mcp-step-11-db-acme's id.
      HYPERDRIVE_ACME: bindings.hyperdrive({
        id: "94c4cc574ac544abaf672a8d6e6ea3d2",
        dev: { connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ACME },
      }),

      // Workers AI, for embeddings (@cf/baai/bge-m3, src/embeddings.ts). Tests
      // use the test embedder instead (EMBEDDINGS=test) and never call it.
      AI: bindings.ai(),

      // A cache of each company's settings, under org:<orgId>:settings (tenantKey).
      // Neon is the source of truth; an update clears the company's key.
      // TODO(step 11 resources): replace with learn-mcp-step-11-settings's id.
      SETTINGS_CACHE: bindings.kv({ id: "db8b92670a00471aa3a0a880cd383048" }),

      // Auth data only: users, sessions, companies and roles. In code this is env.DB.
      // Its migrations are in ./migrations, applied with
      // "cf d1 migrations apply <database-id> --dir migrations" (add --local for local).
      // TODO(step 11 resources): replace with learn-mcp-step-11-auth's id.
      DB: bindings.d1({ name: "learn-mcp-step-11-auth", id: "e8b6be49-0aea-4278-8882-ee06b890cddb" }),
    },
  },
});
