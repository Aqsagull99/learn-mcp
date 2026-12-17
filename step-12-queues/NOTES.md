# Step 12 notes: Queues

**Live MCP server:** not deployed yet (will be `https://learn-mcp-step-12.aqsa-gull-dev-ai99-210.workers.dev/mcp`)

## This step's own resources

Nothing that the Worker uses is shared with step 11, so step 11 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the second, bootcamp-only account (`cf` profile `bootcamp-2`) | profile bound to this folder on 2026-12-17; `cf auth whoami` shows the account starting `2102326a` |
| Worker | `learn-mcp-step-12` at `https://learn-mcp-step-12.aqsa-gull-dev-ai99-210.workers.dev` | not deployed yet |
| D1 (sign-in data) | `learn-mcp-step-12-auth` (id `36448379-36ff-46ab-a031-5f5af325f4c9`) | created 2026-12-17 in APAC; migrations `0001_auth` and `0002_tenants` applied locally, then remotely |
| KV (settings cache) | `learn-mcp-step-12-settings` (id `78d66cc7649e4372b46b33ca8fa5de2e`) | created 2026-12-17 |
| Neon branch, production | `step-12` | made from `step-11` on 2026-12-17 with its own read-write compute; both tenant databases at migration 0012; new `stockroom_connector` password (in `.secrets.db-prod`, git-ignored) |
| Neon branch, dev | none | not made: see "Neon branch limit" below. Local `cf dev` uses `step-12` through `.env` (git-ignored) |
| Hyperdrive | `learn-mcp-step-12-db` (binding `HYPERDRIVE`), `learn-mcp-step-12-db-acme` (binding `HYPERDRIVE_ACME`) | created 2026-12-17 by Claude with my OK (ids `8ee38341…` and `e999c9b3…`, in `cloudflare.config.ts`), caching off, `stockroom_connector` on `step-12` (`neondb` and `stockroom_acme`). The request files held the password and are deleted. The second account now holds 4 of its 10 Hyperdrive configs |
| Queues | `learn-mcp-step-12-order-imports`, `learn-mcp-step-12-order-imports-dlq` | made in instruction 2 |

### Neon branch limit

Neon's Free plan allows 10 branches per project, and each test run makes one `test-run-<time>` branch. The old step branches (`step-05` to `step-10`) form a chain, and Neon won't delete a branch that has a child, so they can't go. On 2026-12-17 I asked Claude to delete `step-11-dev` (step 11 is tagged; that branch was for local work only). After making `step-12` there are 9 branches, which leaves room for the test run, so this step has no separate dev branch.

## Build log

1. **Copied step 11 into this folder (2026-12-17).** Copied every file git tracks in step 11 except `README.md`, `NOTES.md` and the screenshots: `src/`, `test/`, `scripts/`, `widgets/`, `migrations/`, `db/migrations/`, `evals/`, `policies/`, `cloudflare.config.ts`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, `package.json`, `package-lock.json`, `.gitignore`, `.dev.vars.example` and `TENANCY.md`, plus the git-ignored `.secrets.neon-test` and `.secrets.workers-ai` (same Neon project and Cloudflare account). Not copied: `node_modules/`, `.cloudflare/`, `dist/`, `.dev.vars`, `.env`, `.secrets.db-dev`, `.secrets.db-prod`. Step 11 was already on the Cloudflare CLI, so no `cf migrate` was needed.
   - Renamed `learn-mcp-step-11` to `learn-mcp-step-12` in `cloudflare.config.ts`, `package.json`, `package-lock.json`, the server name and `/` message in `src/index.ts`, `src/auth.ts` and `TENANCY.md`. `BETTER_AUTH_URL` is now the step 12 URL, `compatibilityDate` is 2026-12-17 (UTC), and `scripts/check-sign-up.mjs` defaults to the step 12 URL (it still had an old subdomain). Branch names in the script comments, `.dev.vars.example` and `TENANCY.md` now say `step-12`.
   - Made the D1 database and KV namespace above and put their ids in `cloudflare.config.ts` and the `migrate:*` scripts.
   - Made the `step-12` Neon branch, wrote `.secrets.db-prod` (owner strings with the new host), ran `npm run db:connector-password -- .secrets.db-prod` for a new connector password, wrote `.env` for `cf dev` from those connector strings, and a fresh `.dev.vars` with a newly generated `BETTER_AUTH_SECRET`. `npm run db:migrate:all -- .secrets.db-prod` says both databases are up to date.
   - Claude ran `cf hyperdrive create` for both configs with my OK (my own terminal's `cf` login didn't work in step 11), reading the request files in the shell without printing the password, then deleted the files and put the new ids in `cloudflare.config.ts`.
   - `npm run typecheck` passes, and `npx cf deploy --dry-run` (uploads nothing) builds the Worker and lists all seven bindings with step 12's own ids.
   - Tests: the first full run had 254 of 255 passing in 24 of 25 files. One `add_policy_document` test failed and one file's runner timed out ("Timeout starting cloudflare-pool runner"). That test file passed 17 of 17 on its own, and a second full run passed **273 of 273 tests in all 25 files**, so the failure was a timing problem, not the copy.

## Useful commands

- `npx cf auth activate bootcamp-2 .` and `npx cf auth whoami`: bind this folder to the second account and check which account `cf` uses.
- `npx cf d1 create --name learn-mcp-step-12-auth --primary-location-hint apac` and `npx cf kv namespaces create --title learn-mcp-step-12-settings`: this step's own D1 database and KV namespace.
- `npm run migrate:local`, then `npm run migrate:remote`: the auth migrations, local first.
- `npm run db:connector-password -- .secrets.db-prod`: a new password for `stockroom_connector` on `step-12` (then every Hyperdrive config on that branch must use it).
- `npx cf hyperdrive create --body "$(tr -d '\r\n' < hyperdrive.json)"` (Git Bash): a Hyperdrive config from a git-ignored request file; on Windows `npx` cuts an argument at a new line, so the file is joined into one line first.
- `npx cf deploy --dry-run`: builds the Worker and lists its bindings without uploading anything.
- `npm run db:migrate:all -- .secrets.db-prod`: bring every tenant database on `step-12` to the latest migration.
