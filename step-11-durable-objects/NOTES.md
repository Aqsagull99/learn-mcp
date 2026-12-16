# Step 11 notes: Durable Objects

## This step's own resources

Nothing that the Worker uses will be shared with step 10, so step 10 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Worker | `learn-mcp-step-11` | not deployed yet |
| D1 (sign-in data) | `learn-mcp-step-11-auth` | created 2026-12-11 in APAC; migrations `0001_auth` and `0002_tenants` applied, local and remote |
| KV (settings cache) | `learn-mcp-step-11-settings` | created 2026-12-11 |
| Neon branch, production | `step-11` | made from `step-10` on 2026-12-11, with its own read-write compute; both tenant databases at migration 0012 |
| Neon branch, dev | `step-11-dev` | made from `step-11` on 2026-12-16, for local `cf dev` (`.secrets.db-dev` and `.env`, git-ignored) |
| Hyperdrive | `learn-mcp-step-11-db` (binding `HYPERDRIVE`), `learn-mcp-step-11-db-acme` (binding `HYPERDRIVE_ACME`) | `learn-mcp-step-11-db` created 2026-12-15, caching off, `stockroom_connector` on `step-11`; `learn-mcp-step-11-db-acme` waits for a free slot (the account's limit is 10 configs) |

Until `learn-mcp-step-11-db-acme` exists, `cloudflare.config.ts` still holds step 10's id for `HYPERDRIVE_ACME` (marked `TODO(step 11 resources)`). Nothing is deployed against it.

## Build log

1. **Copied step 10 into this folder (2026-12-11).** Copied `src/`, `test/`, `scripts/`, `widgets/`, `db/migrations/`, `migrations/`, `evals/`, `policies/`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, `.gitignore`, `.dev.vars.example`, `TENANCY.md`, and the git-ignored `.secrets.neon-test` and `.secrets.workers-ai`. Not copied: README, NOTES, screenshots, `node_modules/`, `.wrangler/`, `dist/`, `.dev.vars`, `.env`, `.secrets.db-dev`, `.secrets.db-prod`, `.secrets.step-10` and `worker-configuration.d.ts`. Renamed `step-10` to `step-11` in the Worker name, `package.json`, `package-lock.json`, the server name, the `/` message, `BETTER_AUTH_URL`, the scripts, `.dev.vars.example`, `TENANCY.md` and the comments. Set `compatibility_date` to 2026-12-11 (UTC). Step 10 was still on Wrangler, so I commit this plain copy in GitHub Desktop before Claude runs `cf migrate`, which refuses to run while `git status` shows changes.

2. **Moved from Wrangler to the Cloudflare CLI by hand (2026-12-11).** `cf migrate --dry-run` saw `vite` in the devDependencies (it builds the widgets) and treated the whole project as a Vite website: it planned `vite build` with single-page-app assets, and none of the bindings, the entry point, placement or the secret. So I chose to convert by hand instead of running `cf migrate`:
   - Removed `wrangler`; added `cf` 1.1.0 and `@cloudflare/vite-plugin` 2.0.3, pinned.
   - Wrote `cloudflare.config.ts` from the `cf/config` types: name, `src/index.ts` imported as a `cf-worker` module (so the generated types know `exports.default`, which the tests use), compatibility date 2026-12-11, observability, placement in `aws:ap-southeast-1`, `BETTER_AUTH_URL` as text, `BETTER_AUTH_SECRET` as a secret, and the `HYPERDRIVE`, `HYPERDRIVE_ACME`, `AI`, `SETTINGS_CACHE` and `DB` bindings. Each Hyperdrive binding takes its local string from `.env` through `dev.connectionString`.
   - Added `vite.config.ts` with the Cloudflare plugin and the `zod/v4` to `zod` alias (it used to be in `wrangler.jsonc`), so the Worker doesn't crash on start.
   - `vitest.config.ts` now reads the config with `config: true`. The tsconfig includes `.cloudflare/types` instead of `worker-configuration.d.ts`, with `module: esnext` and `allowImportingTsExtensions` for the `cf-worker` import. Scripts run `cf dev`, `cf deploy`, `cf workers types` and `cf d1 migrations apply ... --dir migrations`. `.cloudflare/` is git-ignored. Deleted `wrangler.jsonc`.
   - Checked: `npm run typecheck` passes. `npx cf deploy --dry-run` (uploads nothing) built the Worker with Vite and listed all six bindings. `cf dev` with a dummy database string started the Worker and `/` answered "learn-mcp-step-11 is running". Without `.env` it refuses to start, because each Hyperdrive binding needs a local string. The tests run once this step has its own Neon branches.
3. **D1, KV and a local secret (2026-12-11).** Created `learn-mcp-step-11-auth` in APAC (Singapore, next to Neon, as in step 10) and applied the two auth migrations with `npm run migrate:local`, then `npm run migrate:remote` (`cf d1 migrations apply` takes the database ID and writes to the remote database unless `--local` is given, so the scripts hold the ID). Created the KV namespace `learn-mcp-step-11-settings`. Put both ids in `cloudflare.config.ts`. Wrote a fresh, git-ignored `.dev.vars` with a newly generated `BETTER_AUTH_SECRET`, so step 11 shares no secret with step 10. Typecheck passes.
4. **Neon branch `step-11` (2026-12-11).** The project had 8 branches (`production`, `step-05` to `step-10`, `step-10-dev`), and the Free plan allows 10. Each branch from `step-05` on is the parent of the next, so only `step-10-dev` could be deleted, and I keep it (and `step-10`) until my step 10 defence video is made and submitted. So I chose to make only `step-11` now (9 branches, leaving room for the tests' temporary branch) and `step-11-dev` later. Until then `cf dev` has no local database for this step; the tests and the deploy don't need it. Claude created `step-11` from `step-10` through the Neon API and wrote the owner strings into the git-ignored `.secrets.db-prod` (direct host, `sslmode=verify-full`) without printing them. `npm run db:migrate:all -- .secrets.db-prod` found both databases already at 0012. `npm run db:connector-password -- .secrets.db-prod` gave `stockroom_connector` a new password on `step-11` only, so step 11 shares no password with step 10. Claude wrote `hyperdrive.json` and `hyperdrive-acme.json` (git-ignored, password left as a placeholder) for me to create the two Hyperdrive configs in my own terminal.
5. **Hyperdrive (2026-12-15).** The create request holds the connector's password, so the plan was that I run it myself. In PowerShell 5.1, `npx` was blocked by the script policy (`npx.cmd` gets round that) and the JSON lost its quotes on the way to `cf`. In Git Bash, `"$(cat hyperdrive.json)"` still failed, because `npx` on Windows cuts an argument at its first new line, so the files are passed as `"$(tr -d '\r\n' < hyperdrive.json)"`. My own Git Bash then could not use the `cf` login (it looked in the Windows keyring, while the login was saved to a file), so I let Claude run the two create commands. The shell read the password from the file, and Claude never printed or read it. `learn-mcp-step-11-db` was created with caching off for `stockroom_connector` on `step-11`, and its id is in `cloudflare.config.ts`. `learn-mcp-step-11-db-acme` was refused: "This account has reached its limit for how many Hyperdrives it can have (10)". Steps 6 to 10 hold 9 configs, so one old config has to go first. `hyperdrive.json` is deleted; `hyperdrive-acme.json` (git-ignored) stays until the second config is made.

6. **Typecheck and tests (2026-12-15).** `npm run typecheck` passes, and `npx cf deploy --dry-run` lists the new `HYPERDRIVE` id. `npm test` passed: 247 tests in 21 files (about 15 minutes) on a temporary Neon branch, which was deleted at the end. So the tests also pass under the Cloudflare CLI and Vite. `vitest.config.ts` now imports `./test/neon-branch.ts` with its extension, as Vite asked.

## Building step 11

1. **Planned the UserState Durable Object (2026-12-16).** Claude read the Durable Objects docs and explained naming, storage, consistency and alarms, then proposed one SQLite-backed `UserState` object per signed-in user, named `org:<orgId>:user:<userId>` with `tenantObjectName(ctx)`, holding the draft order, the rate-limit record and a 24-hour clean-up alarm. The `/mcp` handler stays stateless (`createMcpHandler`, one `McpServer` per request), and the object never opens Neon: `submit_draft` saves the order through the existing `create_order` code and the tenant module. No code yet; the plan waits for my decisions.

2. **Created the UserState Durable Object (2026-12-16).** I accepted the plan's three recommendations: the rate limit covers write tools only, `create_order`'s body becomes one shared function for `create_order` and `submit_draft`, and the draft belongs to the person, not the chat (Claude and ChatGPT see the same draft).
   - `src/user-state.ts`: the `UserState` class (SQLite storage), which records its owner (company and user) on first use and refuses anyone else, plus `ownerOf(ctx)` and `userStateFor(ctx)`, which gets the object named `org:<orgId>:user:<userId>` by `tenantObjectName(ctx)`.
   - `cloudflare.config.ts` declares `exports: { UserState: exports.durableObject({ storage: "sqlite" }) }`, and `src/index.ts` exports the class. The `cf/config` types say a Worker reaches its own Durable Object through `exports` from `cloudflare:workers`, so there is no separate env binding. The build output lists `UserState` as a SQLite Durable Object.
   - **Why the name comes from the verified ids, never from tool input:** the name decides which object, and so whose data, a call reaches. If a tool took a name or an id, the model (or a prompt injection) could ask for another person's or company's draft. From the token, a caller can only ever reach their own.
   - `test/tenancy/user-state.test.ts`: the same user id in two companies gets two different objects, the same person always gets the same one, and an object refuses a caller from another company or another user. 6 tests pass. A stub's call returns an RPC promise, so the test catches the expected errors at once, otherwise Vitest also reports them as unhandled.

3. **The draft order tools (2026-12-16).**
   - `src/order-tools.ts`: `create_order`'s body is now `recordOrder(ctx, { customer, items })`, plus `recordedOrderText()`, so `create_order` and `submit_draft` check and save an order in exactly the same way (one `forTenant` write transaction). The line and limit schemas (`orderLineInput`, `MAX_QUANTITY` 1000, `MAX_LINES` 20) are shared too.
   - `src/user-state.ts`: SQLite tables `draft` (customer, version, updated time, a submit lock) and `draft_items`, and the methods `viewDraft`, `addToDraft`, `clearDraft`, `beginSubmit` and `finishSubmit`. Each one is synchronous (no `await`), so two calls at the same moment run one after the other and never lose each other's lines. Expected refusals come back as values with a message for the model; only bugs throw.
   - `src/draft-tools.ts`, four tools:

     | Tool | What it does | Annotations |
     | --- | --- | --- |
     | `add_to_draft` | sets or changes the customer, adds products (a product already there gets the quantity added) | not read-only, not destructive, not idempotent |
     | `view_draft` | shows the customer and lines | read-only, idempotent |
     | `clear_draft` | deletes the draft | destructive, idempotent |
     | `submit_draft` | records the draft as an order | not read-only, not destructive, not idempotent (same as `create_order`) |

   - **How `submit_draft` works:** `beginSubmit` checks the draft has a customer and products and holds it for up to 2 minutes, so a second submit or a change in the meantime is refused and one draft can't become two orders. The draft is checked with `create_order`'s own schema, then saved with `recordOrder`. Only after the order is saved does `finishSubmit` delete the draft (and only the version that was submitted). If saving fails (an unknown product, say), nothing is saved, the hold is released and the draft stays for the user to fix. Known gap: if the Worker stopped after the order was saved but before the draft was deleted, the draft would stay and could be submitted again once the 2-minute hold ends, recording the order twice. During the hold, a second submit is told to check `list_orders` first.
   - Names are checked when the draft is submitted, not when lines are added, and prices are read at submit time, so the draft keeps no prices.
   - Tests: `test/draft-order.test.ts` (8 tests: the whole flow over several calls, merged quantities, the order in Neon, the draft emptied and a second submit refused, no customer, a wrong name, the 1000-unit limit, clearing, one draft per person, and the four tools' annotations). The four tools are also in the data matrix and the cross-tenant suite; in the cross-tenant suite each company's draft holds its marker, and the other company's calls never see or change it.

   - Full suite (2026-12-16): the first two runs failed, partly from network drops (Neon or Cloudflare could not be reached) and partly from two real misses in the tests: `test/tenancy/tenant-context.test.ts` lists every tool and needed the four draft tools, and in the cross-tenant suite an actor's `clear_draft` and `submit_draft` emptied its own draft, which the next block then checked as the victim's. Now both companies' drafts are set again before every cross-tenant test. The fourth run passed: 23 files, 261 tests, about 14 minutes.

4. **`step-11-dev` for local work (2026-12-16).** My step 10 defence video is submitted, so I asked Claude to delete `step-10-dev` (it had no child branches; `step-10`, which the deployed step 10 Worker uses, is untouched). Claude then made `step-11-dev` from `step-11` through the Neon API and wrote its owner strings into the git-ignored `.secrets.db-dev` without printing them. `npm run db:migrate:all` found both databases at 0012, and `npm run db:connector-password` gave the connector role its own password on `step-11-dev` and wrote `.env` for `cf dev`. The project now has 9 branches (`production`, `step-05` to `step-11`, `step-11-dev`), leaving one for the tests' temporary branch.

## Plan for the rest of the copy

- Free a Hyperdrive slot (delete an old, graded step's config in the Cloudflare dashboard), then create `learn-mcp-step-11-db-acme`, put its id in `cloudflare.config.ts` and delete `hyperdrive-acme.json`.
- ~~After step 10's defence video: delete `step-10-dev`, then make `step-11-dev`.~~ Done 2026-12-16 (see Building step 11, item 4).
- Then the typecheck and the tests.

## Useful commands

- `npx cf auth login`: signs `cf` in through the browser (device code). Its token lasts a few hours.
- `npx cf workers types`: writes `.cloudflare/types` from `cloudflare.config.ts` (`npm run typecheck` runs it).
- `npx cf d1 create --name learn-mcp-step-11-auth --primary-location-hint apac` and `npx cf kv namespaces create --title learn-mcp-step-11-settings`: this step's own D1 database and KV namespace.
- `npm run migrate:local` and `npm run migrate:remote`: apply the auth migrations in `migrations/` to the local, then the remote, D1.
- `npm run db:migrate:all -- .secrets.db-prod` and `npm run db:connector-password -- .secrets.db-prod`: migrate both databases on `step-11` and give the connector role a new password there.
- `npx cf hyperdrive create --body (Get-Content hyperdrive.json -Raw)` (PowerShell, run by me): creates a Hyperdrive config from the request file, caching off.
- `npx cf deploy --dry-run`: builds the Worker and lists its bindings without uploading anything.
