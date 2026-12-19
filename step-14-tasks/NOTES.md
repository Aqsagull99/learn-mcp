# Step 14 notes: Tasks

**Live MCP server:** not deployed yet (will be `https://learn-mcp-step-14.aqsa-gull-dev-ai99-210.workers.dev/mcp`)

## This step's own resources

Nothing that the Worker uses is shared with step 13, so step 13 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the second, bootcamp-only account (`cf` profile `bootcamp-2`) | profile bound to this folder on 2026-12-19; `cf auth whoami` shows the account starting `2102326a` |
| Worker | `learn-mcp-step-14` at `https://learn-mcp-step-14.aqsa-gull-dev-ai99-210.workers.dev` | not deployed yet |
| Workflow | `learn-mcp-step-14-sales-report` (class `SalesReportWorkflow`, binding `SALES_REPORTS`) | will be created by the first deploy |
| D1 (sign-in data) | `learn-mcp-step-14-auth` (id `6a93b890-e0b4-453b-8071-352199c8b213`) | created 2026-12-19 in APAC; migrations `0001_auth` and `0002_tenants` applied locally, then remotely |
| KV (settings cache) | `learn-mcp-step-14-settings` (id `9d6b07cba5e040f998fad5708fa4b77f`) | created 2026-12-19 |
| Queues | `learn-mcp-step-14-order-imports` (id `c385442e…`), `learn-mcp-step-14-order-imports-dlq` (id `5dacb40d…`) | created 2026-12-19 by Claude with my OK |
| Neon project | `stockroom-2` (the same one as step 13) | its id is in `.secrets.neon-test` (git-ignored, copied from step 13) |
| Neon branch | `step-14` in `stockroom-2`, made from `step-13`, with its own read-write compute | created 2026-12-19; databases `neondb` and `stockroom_acme`, both at migration 0014; its own new `stockroom_connector` password (no `BYPASSRLS`); owner and connector strings in `.secrets.db-prod`, connector strings for `cf dev` in `.env` (both git-ignored). The project now has 3 branches (`production`, `step-13`, `step-14`) of the Free plan's 10 |
| Hyperdrive | `learn-mcp-step-14-db` (binding `HYPERDRIVE`, id `05421c62…`), `learn-mcp-step-14-db-acme` (binding `HYPERDRIVE_ACME`, id `1bcde25c…`) | created 2026-12-19 by Claude with my OK, caching off, `stockroom_connector` on `step-14` of `stockroom-2` (`neondb` and `stockroom_acme`). The second account now holds 8 of its 10 Hyperdrive configs (steps 11 to 14), which leaves room for step 15 |

## Build log

1. **Copied step 13 into this folder (2026-12-19).**
   - **Copied:** every file git tracks in step 13 except `README.md`, `NOTES.md` and the screenshots: `src/`, `test/`, `scripts/`, `widgets/`, `migrations/`, `db/migrations/` (0001 to 0014), `evals/`, `policies/`, `samples/`, `cloudflare.config.ts`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, `package.json`, `package-lock.json`, `.gitignore`, `.dev.vars.example` and `TENANCY.md`. I also copied the git-ignored `.secrets.workers-ai` (same Cloudflare account) and `.secrets.neon-test` (same Neon project).
   - **Not copied:** `node_modules/`, `.cloudflare/`, `dist/`, `.dev.vars`, `.env` and `.secrets.db-prod`; the new branch needs new ones. Step 13 already used the Cloudflare CLI and Vite, so `cf migrate` wasn't needed.
   - **Renamed:** `learn-mcp-step-13` became `learn-mcp-step-14` in these places:
     - `cloudflare.config.ts`: the Worker name, `BETTER_AUTH_URL`, the Workflow name and its binding's `worker`, and both queue names.
     - `package.json` and `package-lock.json`.
     - `src/index.ts`: the server name and the `/` message.
     - `src/import-consumer.ts`: the queue names.
     - `src/sales-report-workflow.ts`, `src/auth.ts`, `scripts/check-sign-up.mjs` and the migrate script comments.
     - `.dev.vars.example` and `TENANCY.md`.
   - `compatibilityDate` is 2026-12-19 (UTC). I left comments that say a feature came in "step 13" as they are, because that is still true.
   - Bound the `bootcamp-2` profile to this folder and checked the account with `npx cf auth whoami`. The first check said "Not logged in". It worked on the next try, once the saved login had been refreshed.
   - Claude created the D1 database, the KV namespace and the two queues, then put their ids in `cloudflare.config.ts` and the `migrate:*` scripts. The queue names must be new: a queue has only one consumer, so sharing step 13's queues would let step 14 take step 13's import messages.
   - Applied the auth migrations to D1 with `npm run migrate:local` and then `npm run migrate:remote`. The first local run timed out while the local runtime started; the second run worked.

2. **Made the Neon branch (2026-12-19).** Claude used the Neon API with the key from `.secrets.neon-test` and printed no key or password. It created `step-14` from `step-13`, with its own read-write compute, and wrote `.secrets.db-prod` and `.env` from step 13's files with the new host.
   - `npm run db:migrate:all -- .secrets.db-prod`: both databases are already at 0014 (copied with the branch), with nothing to apply.
   - The branch copied step 13's connector password, so `npm run db:connector-password -- .secrets.db-prod` gave `step-14` its own one. Claude then put the new connector strings into `.env`.
   - Both connector logins work as `stockroom_connector` without `BYPASSRLS`, and step 13's connector logins still work.
   - The branch also copied step 13's business data. The new D1 has no users or companies yet, so after the first sign-up the companies must be seeded again.

3. **Checks (2026-12-19).**
   - I wrote a fresh `.dev.vars` with a newly generated `BETTER_AUTH_SECRET` (git-ignored).
   - `npm install` and `npm run typecheck` pass.
   - `test/skills.test.ts` passes 21 of 21 against a temporary test branch in `stockroom-2`, which the run deleted afterwards. I haven't run the full suite yet (about 30 minutes).

4. **Made the Hyperdrive configs (2026-12-19).** With my OK, Claude ran `cf hyperdrive create --body ...` for each config. My own terminal's `cf` login hasn't worked since step 11. Claude's script read the connector strings from `.secrets.db-prod` and passed each request straight to `cf`, so the password was never printed or saved to a file. Both configs have caching disabled.
   - Claude put the new ids in `cloudflare.config.ts` in place of step 13's.
   - `npm run typecheck` passes.
   - `npx cf deploy --dry-run` uploads nothing. It lists every binding with step 14's own resources: the `learn-mcp-step-14` Workflow, KV, the import queue, D1, both Hyperdrive configs and the step 14 URL.
   - Not deployed yet.

## Commands I learned

- `npx cf auth activate bootcamp-2 .`: binds a Cloudflare login profile to this folder, so every `cf` command run here uses that account.
- `npx cf d1 create --name <name> --primary-location-hint apac`, `npx cf kv namespaces create --title <name>` and `npx cf queues create --queue-name <name>`: create this step's own D1 database, KV namespace and queues.
- `npm run migrate:local`, then `npm run migrate:remote`: apply the D1 auth migrations to the local copy first, then to the real database.
- `npm run db:migrate:all -- .secrets.db-prod`: brings every tenant database on the branch to the latest Neon migration.
- `npm run db:connector-password -- .secrets.db-prod`: sets a new connector password on the branch. Every Hyperdrive config that uses the branch must then be updated.
- `npx cf hyperdrive create --body <json>`: creates a Hyperdrive config. The body holds the database password, so it is never printed or committed. `"caching": { "disabled": true }` stops one company being served another company's cached rows.
- `npx cf deploy --dry-run`: builds the Worker and lists its bindings without uploading anything.
