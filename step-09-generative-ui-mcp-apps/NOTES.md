**Live MCP URL:** not deployed yet (will be https://learn-mcp-step-09.aqsagull.workers.dev/mcp)

# Step 09 notes: generative UI with MCP Apps

## This step's own resources

Nothing that the deployed Worker uses is shared with step 8, so step 8 stays live while it is graded. The one shared thing is the local dev branch `step-08-dev` (see below).

| Resource | Name | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-09` | not deployed yet; its `BETTER_AUTH_SECRET` is in the git-ignored `.secrets.step-09` (and `.dev.vars` for local) |
| D1 (sign-in data) | `learn-mcp-step-09-auth` | created 2026-12-09; migrations `0001_auth` and `0002_tenants` applied, remote and local |
| Workers KV | `learn-mcp-step-09-settings` | company settings cache, created 2026-12-09 |
| Neon branch, production | `step-09` | made from `step-08` on 2026-12-09, with its own read-write compute; all tenant databases at migration 0011 |
| Neon branch, dev | `step-08-dev` (shared with step 8) | no `step-09-dev`: the free plan's 10-branch limit; local work only, graders never use it |
| Dedicated database | `stockroom_acme` on `step-09` | came with the branch |
| Hyperdrive, shared | `learn-mcp-step-09-db` (binding `HYPERDRIVE`) | caching off, `stockroom_connector` role, `step-09` branch |
| Hyperdrive, dedicated | `learn-mcp-step-09-db-acme` (binding `HYPERDRIVE_ACME`) | caching off, `stockroom_connector` role, `step-09` branch |

The connector role got a new password on the `step-09` branch, so the deployed step 9 doesn't share a password with step 8. `.secrets.db-dev` and `.env` are copies of step 8's, because the dev branch is shared. If step 9 adds a Neon migration, it will also reach `step-08-dev`, which only matters for step 8's local `wrangler dev`, not for its deployed Worker. The Neon project now has 9 branches (`production`, `step-05`, `step-06`, `step-06-dev`, `step-07`, `step-07-dev`, `step-08`, `step-08-dev`, `step-09`), and each test run adds a temporary one, which reaches the limit of 10.

`compatibility_date` is `2026-12-09` (the day the step was created, UTC), the same as step 8, so the pinned Wrangler and Vitest plugin versions stay as they were.

## Build log

1. **Copied step 8 into this folder (2026-12-09).** Copied `src/`, `test/`, `scripts/`, `db/migrations/`, `migrations/`, `evals/`, `policies/`, the config files, `.dev.vars.example`, `TENANCY.md`, `.secrets.neon-test` and `.secrets.workers-ai` (account-level keys, git-ignored). Not copied: README, NOTES, screenshots, `node_modules/`, `.wrangler/`, `.dev.vars`, `.env`, step 8's `.secrets.db-*` and `.secrets.step-08`. Renamed `step-08` to `step-09` in the Worker name, `package.json`, `package-lock.json`, the server name, `BETTER_AUTH_URL`, the scripts and the comments. Created a new D1 database and KV namespace and a fresh `BETTER_AUTH_SECRET`. `npm install` done and the typecheck passes.
   - Blocked: the Neon project has 9 of the free plan's 10 branches, and this step needs two more plus a temporary one per test run. On my go-ahead, Claude deleted `step-05-dev` through the Neon API (2026-12-09). No deployed Worker used it: `learn-mcp-step-05` uses the `step-05` branch. `step-06-dev` could not be deleted, because Neon won't delete a branch that has a child branch, and `step-07-dev` was made from it. That left 8 branches, one short of `step-09`, `step-09-dev` and a test branch, so I chose to share step 8's dev branch instead of making `step-09-dev`.
2. **Neon and Hyperdrive (2026-12-09).** Claude created the `step-09` branch from `step-08` through the Neon API and wrote the owner strings into `.secrets.db-prod` (direct host, `sslmode=verify-full`). Then `npm run db:migrate:all -- .secrets.db-prod` (nothing to apply, both databases at 0011), `npm run db:connector-password -- .secrets.db-prod`, and the two Hyperdrive configs with caching off (checked with `wrangler hyperdrive get`: user `stockroom_connector`, caching disabled). `wrangler.jsonc` now holds only step 9's ids. Typecheck passes. All 206 tests pass (19 files, about 12 minutes) on a temporary Neon test branch, which was deleted at the end.

## Commands

- `npx wrangler d1 create learn-mcp-step-09-auth` and `npx wrangler kv namespace create learn-mcp-step-09-settings`: this step's own D1 database and KV namespace.
- `npx wrangler d1 migrations apply DB --local` / `--remote`: the D1 sign-in migrations.
- `npm run db:migrate:all -- .secrets.db-prod` and `npm run db:connector-password -- .secrets.db-prod`: migrate the step-09 branch and give its connector role a new password.
- `npx wrangler hyperdrive create <name> --connection-string=<connector string> --caching-disabled`: the two Hyperdrive configs (run from a small script so the string is never printed).
- `npm run typecheck`: `wrangler types`, then `tsc`.
- `npm test`: the full suite on a temporary Neon branch.
