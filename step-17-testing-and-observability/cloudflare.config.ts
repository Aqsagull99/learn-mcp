import { bindings, defineConfig, exports, triggers } from "cf/config";
// Imported as a module (not a path string) so the generated types know what the
// Worker exports, which the tests use through exports.default from cloudflare:workers.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import type { EventQueueMessage } from "./src/event-outbox.ts";
import type { ImportMessage } from "./src/import-shapes.ts";

// Step 17's Worker. Every resource id below belongs to this step only, so the
// Worker deploys beside steps 4 to 15 and never touches their data.
export default defineConfig({
  worker: {
    // The Worker's name becomes part of its URL: learn-mcp-step-17.<account>.workers.dev
    name: "learn-mcp-step-17",
    entrypoint,
    // Created on 2027-01-01 (UTC). 2026-12-21 is the newest date the copied
    // toolchain's workerd binary supports (2027-01-01 is rejected by vitest).
    // Dates from 2026-08-04 turn Node.js compatibility on by default, so there
    // is no nodejs_compat flag.
    compatibilityDate: "2026-12-21",
    // Logs say what happened, traces say where the time went (OBSERVABILITY.md).
    // Every request is kept, because this server is small; lower headSamplingRate
    // when it isn't. Query strings are removed, because sign-in links carry codes.
    observability: {
      redactQueryString: true,
      logs: { enabled: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 1 },
    },
    // UserState (src/user-state.ts): one Durable Object per signed-in person, with
    // SQLite storage. Declaring the export creates the namespace on deploy. The
    // Worker reaches its own class through `exports.UserState` from
    // cloudflare:workers, so it needs no separate binding in env.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      // The yearly sales report Workflow (step 13, src/sales-report-workflow.ts).
      // Declaring the export creates the Workflow on deploy. The step number in
      // the name keeps later steps, which copy this config, from sharing it.
      SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-17-sales-report" }),
    },
    // Run the Worker next to its data: D1 is in APAC (Singapore) and Neon is in
    // aws:ap-southeast-1. Without this, a request from Claude's servers ran in
    // Virginia, every D1 and Neon query crossed the Pacific, and the OAuth
    // token request passed Claude's 10-second limit (found in step 10).
    placement: { mode: "targeted", region: "aws:ap-southeast-1" },
    // Background order imports (step 12). This Worker consumes both queues in
    // its queue() handler and tells them apart by batch.queue. The step number
    // in the names keeps later steps, which copy this config, from consuming
    // this step's messages (a queue has only one consumer).
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-17-order-imports",
        // Up to 5 messages per batch. Each message holds whole orders, about 50
        // CSV rows, so one run handles at most about 250 rows: far below the
        // consumer's 15-minute and 30-second CPU limits, and small enough that
        // a retry of the whole batch (if the handler crashed) repeats little.
        maxBatchSize: 5,
        // Don't wait longer than 5 seconds for a batch to fill, so a small
        // import starts almost at once.
        maxBatchTimeout: 5,
        // At most 2 batches at the same time, so a big import never opens more
        // Neon connections than the free compute handles comfortably.
        maxConcurrency: 2,
        // A message that fails (database unreachable, for example) is tried 3
        // more times, 10 seconds apart unless the code asks for a longer wait...
        maxRetries: 3,
        retryDelay: 10,
        // ...then moved here instead of being deleted, so its rows can still be
        // marked failed and the import can finish.
        deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
      }),
      // The dead-letter queue's own consumer: without one, its messages would
      // just expire (after 24 hours on the Free plan) and the import would
      // never finish. It only marks rows failed, so a small batch is enough.
      triggers.queue({
        name: "learn-mcp-step-17-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 5,
        retryDelay: 30,
      }),
      // Events (step 15): each message is a reference to one outbox event. The
      // consumer reads the event from the company's database and POSTs it to
      // matching webhook subscriptions, one event at a time so a slow endpoint
      // doesn't stall unrelated events. A failed delivery retries, then goes to
      // its own dead-letter queue; the event stays in the outbox for replay.
      triggers.queue({
        name: "learn-mcp-step-17-events",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxConcurrency: 1,
        maxRetries: 3,
        retryDelay: 10,
        deadLetterQueue: "learn-mcp-step-17-events-dlq",
      }),
      triggers.queue({
        name: "learn-mcp-step-17-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 30,
      }),
      // The outbox sweep (step 15): every 5 minutes, re-publish events whose
      // post-commit queue send failed, so a send failure after commit never
      // loses an event.
      triggers.scheduled({ schedule: "*/5 * * * *" }),
    ],
    env: {
      // The producer side: bulk_import_orders sends batches with
      // env.ORDER_IMPORTS.sendBatch(...), typed with the message schema in src/import-shapes.ts.
      ORDER_IMPORTS: bindings.queue<ImportMessage>({ name: "learn-mcp-step-17-order-imports" }),
      // Events (step 15): recordOrder sends one message per outbox event after
      // the order commits, typed with the schema in src/event-outbox.ts.
      EVENTS: bindings.queue<EventQueueMessage>({ name: "learn-mcp-step-17-events" }),
      // The report Workflow, as env.SALES_REPORTS: the tools create runs with
      // env.SALES_REPORTS.create(...) and look them up with .get(id), and the
      // tests reach it here to watch a run (introspectWorkflowInstance).
      SALES_REPORTS: bindings.workflow({
        name: "learn-mcp-step-17-sales-report",
        worker: "learn-mcp-step-17",
        exportName: "SalesReportWorkflow",
      }),

      // The Worker's public origin. .dev.vars overrides it for local development.
      BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.aqsabravegirl3.workers.dev"),
      // Uploaded with "cf deploy --secrets-file", and read from .dev.vars locally.
      // There is no DATABASE_URL: the Worker reaches Neon only through Hyperdrive.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Seals confirmations (src/confirm.ts). A key of its own, so changing one never affects the other.
      CONFIRMATION_SECRET: bindings.secret(),

      // Neon, through Hyperdrive's connection pool, as the stockroom_connector
      // role, with query caching OFF: a cache keyed on query text doesn't see
      // which company the transaction set, so it could hand one company
      // another's rows. Locally, the dev branch's string comes from .env
      // (git-ignored); tests replace both strings with a temporary test branch.
      // This step's own config, learn-mcp-step-17-db (step-17 branch of the stockroom-2 Neon project, caching off).
      HYPERDRIVE: bindings.hyperdrive({
        id: "e51af70d5acb41709d925d8d728c7837",
        dev: { connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE },
      }),
      // A dedicated database for one enterprise company (stockroom_acme on this
      // step's branch, caching OFF). The D1 tenants table names this binding for
      // that company; the tenant router in src/tenant.ts is the only code that reads it.
      HYPERDRIVE_ACME: bindings.hyperdrive({
        id: "65fb99a81d3a435f8953b34cf4b4fc3f",
        dev: { connectionString: process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ACME },
      }),

      // Workers AI, for embeddings (@cf/baai/bge-m3, src/embeddings.ts). Tests
      // use the test embedder instead (EMBEDDINGS=test) and never call it.
      AI: bindings.ai(),
      // Write-tool calls each person may make per minute, counted in their UserState (step 11).
      WRITE_CALLS_PER_MINUTE: bindings.text("20"),
      // Every MCP request each person may make per minute, reads included (step 16), counted in their UserState too.
      // Cloudflare's own rate limiting binding was tried first: live, it let 200 quick requests through a limit of 120.
      CALLS_PER_MINUTE: bindings.text("120"),

      // A cache of each company's settings, under org:<orgId>:settings (tenantKey).
      // Neon is the source of truth; an update clears the company's key.
      // This step's own namespace, learn-mcp-step-17-settings.
      SETTINGS_CACHE: bindings.kv({ id: "c96e63ea3d6f427dad995a32994cbb30" }),

      // Auth data only: users, sessions, companies and roles. In code this is env.DB.
      // Its migrations are in ./migrations, applied with
      // npm run migrate:local, then npm run migrate:remote.
      DB: bindings.d1({ name: "learn-mcp-step-17-auth", id: "52c3707d-5c9f-4bec-8721-b38c1ab2f38b" }),
    },
  },
});
