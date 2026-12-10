# Step 10 notes: Skills over MCP

## This step's own resources

Nothing that the Worker uses is shared with step 9, so step 9 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Worker | `learn-mcp-step-10` | not deployed yet; its `BETTER_AUTH_SECRET` is in the git-ignored `.secrets.step-10` (and `.dev.vars` for local) |
| D1 (sign-in data) | `learn-mcp-step-10-auth` | created 2026-12-10; migrations `0001_auth` and `0002_tenants` applied, remote and local |
| KV (settings cache) | `learn-mcp-step-10-settings` | created 2026-12-10 |
| Neon branch, production | `step-10` | made from `step-09` on 2026-12-10, with its own read-write compute; both tenant databases at migration 0011 |
| Neon branch, dev | `step-10-dev` | made from `step-10` on 2026-12-10, for local work only; graders never use it |
| Hyperdrive | `learn-mcp-step-10-db` (binding `HYPERDRIVE`), `learn-mcp-step-10-db-acme` (binding `HYPERDRIVE_ACME`) | created 2026-12-10, caching off, `stockroom_connector` role, `step-10` branch |

The connector role got a new password on both step 10 branches, so step 10 shares no password with step 9.

**Neon branch limit.** On 2026-12-10 I first asked Claude to delete `step-06-dev` and `step-07-dev`. Neon refused, because a branch with child branches can't be deleted: `step-06-dev` was the parent of `step-07-dev`, which was the parent of `step-08-dev`. I kept everything step 8's deployed Worker uses (the `step-08` branch), because its defence video is still to come, and I let Claude delete the three dev branches `step-08-dev`, `step-07-dev` and `step-06-dev`, children first. They were only for local `wrangler dev`, so the deployed Workers of steps 6 to 9 are not affected; only local `wrangler dev` for steps 8 and 9 no longer has a database. The project now has 8 branches (`production`, `step-05` to `step-10`, `step-10-dev`), which leaves room for the test run's temporary branch. `step-05`, `step-06` and `step-07` can't be deleted while their child branches exist.

## Build log

1. **Copied step 9 into this folder (2026-12-10).** Copied `src/`, `test/`, `scripts/`, `widgets/`, `db/migrations/`, `migrations/`, `evals/`, `policies/`, the config files, `.dev.vars.example`, `TENANCY.md`, `.secrets.neon-test`, `.secrets.workers-ai`, and `.secrets.db-dev` and `.env` (later rewritten for `step-10-dev`, item 2). These files are git-ignored. Not copied: README, NOTES, screenshots, `node_modules/`, `.wrangler/`, `dist/`, `.dev.vars`, `.secrets.db-prod` and `.secrets.step-09`. Renamed `step-09` to `step-10` in the Worker name, `package.json`, `package-lock.json`, the server name, the `/` message, `BETTER_AUTH_URL`, the scripts, `TENANCY.md` and the comments. Set `compatibility_date` to 2026-12-10 (UTC). Created a new D1 database and KV namespace and a fresh `BETTER_AUTH_SECRET`. `npm install` is done and the typecheck passes.

2. **Neon and Hyperdrive (2026-12-10).** After deleting the three old dev branches (above), Claude created `step-10` from `step-09` and `step-10-dev` from `step-10` through the Neon API, and wrote the owner strings into `.secrets.db-prod` and `.secrets.db-dev` (direct host, `sslmode=verify-full`). Then `npm run db:migrate:all` on both (nothing to apply, both databases at 0011), `npm run db:connector-password` for both (dev also writes `.env`), and the two Hyperdrive configs with caching off (checked with `wrangler hyperdrive get`: user `stockroom_connector`, caching disabled). `wrangler.jsonc` now holds only step 10's ids. Typecheck passes. All 223 tests pass (20 files, about 13 minutes) on a temporary Neon test branch, which was deleted at the end.

## Commands

- `npx wrangler d1 create learn-mcp-step-10-auth` and `npx wrangler kv namespace create learn-mcp-step-10-settings`: this step's own D1 database and KV namespace.
- `npx wrangler d1 migrations apply DB --remote` (and `--local`): the auth tables.
- `npm run db:migrate:all -- .secrets.db-prod` and `npm run db:connector-password -- .secrets.db-prod` (and the same without the file for `step-10-dev`): migrate the branches and give the connector role a new password.
- `npx wrangler hyperdrive create <name> --connection-string=<connector string> --caching-disabled`: the two Hyperdrive configs (run from a small script so the string is never printed).
- `npm run typecheck`: builds the widgets, generates types and type-checks the Worker and the widgets.
- `npm test`: builds the widgets, then runs the full suite on a temporary Neon branch.
