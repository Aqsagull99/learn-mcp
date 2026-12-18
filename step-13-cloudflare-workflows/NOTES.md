# Step 13 notes: Cloudflare Workflows

**Live MCP server:** not deployed yet (will be `https://learn-mcp-step-13.aqsa-gull-dev-ai99-210.workers.dev/mcp`)

## This step's own resources

Nothing that the Worker uses is shared with step 12, so step 12 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the second, bootcamp-only account (`cf` profile `bootcamp-2`) | profile bound to this folder on 2026-12-18; `cf auth whoami` shows the account starting `2102326a` |
| Worker | `learn-mcp-step-13` | not deployed yet |
| D1 (sign-in data) | `learn-mcp-step-13-auth` (id `d1eae085-2c17-4153-ab7c-be3ecb4afd1d`) | created 2026-12-18 in APAC; migrations `0001_auth` and `0002_tenants` applied locally, then remotely |
| KV (settings cache) | `learn-mcp-step-13-settings` (id `d1321adb1fcf4bb5affa16d807024841`) | created 2026-12-18 |
| Queues | `learn-mcp-step-13-order-imports` (id `c941d40f…`), `learn-mcp-step-13-order-imports-dlq` (id `45596af8…`) | created 2026-12-18 by Claude with my OK |
| Neon project | `stockroom-2` (new) | created 2026-12-18 by Claude through the Neon API, at my request: same organization, region `aws-ap-southeast-1` and Postgres 18 as the first project. Its id is in `.secrets.neon-test` (git-ignored); the API key is the same |
| Neon branch | `step-13` in `stockroom-2`, made from the empty default branch (renamed from `main` to `production`, as in the first project), with its own read-write compute | created 2026-12-18; databases `neondb` and `stockroom_acme`, both at migration 0013; new `stockroom_connector` password (no `BYPASSRLS`), owner and connector strings in `.secrets.db-prod`, connector strings for `cf dev` in `.env` (both git-ignored) |
| Hyperdrive | `learn-mcp-step-13-db` (binding `HYPERDRIVE`, id `60dba20e…`), `learn-mcp-step-13-db-acme` (binding `HYPERDRIVE_ACME`, id `0e8b63d6…`) | created 2026-12-18 by Claude with my OK, caching off, `stockroom_connector` on `step-13` of `stockroom-2` (`neondb` and `stockroom_acme`). The request files held the password and are deleted. The second account now holds 6 of its 10 Hyperdrive configs |

### Why a new Neon project

Neon's Free plan allows 10 branches per project. On 2026-12-18 the first project had 9: `production`, then the chain `step-05` to `step-12`. A `step-13` branch would make 10, and every test run needs one more `test-run-<time>` branch, so the tests could not run. No old branch can be deleted, because each is the parent of the next one, and `step-12` is still being graded. So I chose a new free project, `stockroom-2`, for step 13 on: our own migration, connector-password and seed scripts rebuild the database there, and the test branches are made in it too. Steps 5 to 12 are not affected. (The other option, a paid Neon plan, costs money.)

## Build log

1. **Copied step 12 into this folder (2026-12-18).** Copied every file git tracks in step 12 except `README.md`, `NOTES.md` and the screenshots: `src/`, `test/`, `scripts/`, `widgets/`, `migrations/`, `db/migrations/` (0001 to 0013), `evals/`, `policies/`, `samples/`, `cloudflare.config.ts`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, `package.json`, `package-lock.json`, `.gitignore`, `.dev.vars.example` and `TENANCY.md`, plus the git-ignored `.secrets.workers-ai` (same Cloudflare account). Not copied: `node_modules/`, `.cloudflare/`, `dist/`, `.dev.vars`, `.env`, `.secrets.db-prod` and `.secrets.neon-test` (the new Neon project needs new ones). Step 12 was already on the Cloudflare CLI, so no `cf migrate` was needed.
   - Renamed `learn-mcp-step-12` to `learn-mcp-step-13` in `cloudflare.config.ts` (Worker name, `BETTER_AUTH_URL`, both queue names), `package.json`, `package-lock.json`, the server name and `/` message in `src/index.ts`, the queue names in `src/import-consumer.ts`, `src/auth.ts`, `scripts/check-sign-up.mjs`, the migrate script comments, `.dev.vars.example` and `TENANCY.md`. `compatibilityDate` is 2026-12-18 (UTC). Comments that say a feature came in "step 12" were left as they are, because that is still true.
   - Bound the `bootcamp-2` profile to this folder (`npx cf auth activate bootcamp-2 .`) and checked the account with `npx cf auth whoami`.
   - Claude made the D1 database, the KV namespace and the two queues above, and put their ids in `cloudflare.config.ts` and the `migrate:*` scripts. New queue names matter: a queue has only one consumer, so sharing step 12's queues would let step 13 take step 12's import messages.
   - Wrote a fresh `.dev.vars` with a newly generated `BETTER_AUTH_SECRET` (git-ignored).
   - `npm install` and `npm run typecheck` pass.

2. **Made the new Neon project (2026-12-18).** I asked Claude to make it instead of doing it in the console. Claude used the Neon API with the key from `.secrets.neon-test`, without printing the key or any password:
   - created `stockroom-2` (same organization, region and Postgres version as the first project) and wrote its id into `.secrets.neon-test`, so test runs now make their `test-run-<time>` branches there;
   - renamed the default branch `main` to `production` and left it empty, because test branches are made from it and the migrations must run on a fresh branch;
   - created the `step-13` branch from it and the `stockroom_acme` database on that branch;
   - wrote `.secrets.db-prod` with the owner strings (direct host, `sslmode=verify-full`, no `channel_binding`), ran `npm run db:migrate:all -- .secrets.db-prod` (both databases 0001 to 0013) and `npm run db:connector-password -- .secrets.db-prod`, then wrote `.env` for `cf dev` and checked that both connector logins work as `stockroom_connector` without `BYPASSRLS`.
   - Tests: one file (`test/skills.test.ts`) passed 21 of 21 against a test branch in the new project. The first full run was stopped by a 10-minute time limit in Claude's shell before it finished, not by a failure. The second, run in the background, passed **309 of 309 tests in all 28 files** and deleted its test branch. It took about 27 minutes (one file at a time, `maxWorkers: 1`), so I run the full suite in the background from now on.

3. **Made the Hyperdrive configs (2026-12-18).** With my OK, Claude wrote the two git-ignored request files from the connector strings in `.secrets.db-prod` (caching disabled), ran `npx cf hyperdrive create --body ...` for each without printing the password, deleted the files, and put the new ids in `cloudflare.config.ts` in place of step 12's. `npm run typecheck` passes, and `npx cf deploy --dry-run` (uploads nothing) lists all bindings with step 13's own ids: KV, the import queue, D1, both Hyperdrive configs and the step 13 URL. Not deployed yet.
   - I asked whether the Neon API key should be changed after Claude used it. It is the same personal key as before, kept in the git-ignored `.secrets.neon-test`; its value was never printed, so I kept it.

## Commands I learned

- `npx cf auth activate <profile> .`: bind a Cloudflare login profile to this folder, so every `cf` command here uses that account.
- `npx cf d1 create --name <name> --primary-location-hint apac`, `npx cf kv namespaces create --title <name>` and `npx cf queues create --queue-name <name>`: this step's own D1 database, KV namespace and queues.
- The Neon API (`https://console.neon.tech/api/v2`): `POST /projects` makes a project (it needs the organization id), `POST /projects/<id>/branches` a branch with its compute, `POST .../branches/<id>/databases` a database, and `GET .../connection_uri` a connection string.
- `npm run migrate:local`, then `npm run migrate:remote`: apply the D1 sign-in migrations, first to the local copy, then to the real database.
