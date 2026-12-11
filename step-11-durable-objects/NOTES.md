# Step 11 notes: Durable Objects

## This step's own resources

Nothing that the Worker uses will be shared with step 10, so step 10 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Worker | `learn-mcp-step-11` | not deployed yet |
| D1 (sign-in data) | `learn-mcp-step-11-auth` | to create |
| KV (settings cache) | `learn-mcp-step-11-settings` | to create |
| Neon branch, production | `step-11` | to create from `step-10` |
| Neon branch, dev | `step-11-dev` | to create from `step-11`, for local work only |
| Hyperdrive | `learn-mcp-step-11-db` (binding `HYPERDRIVE`), `learn-mcp-step-11-db-acme` (binding `HYPERDRIVE_ACME`) | to create, caching off; I run the create commands in my own terminal because they hold a password |

Until these exist, `cloudflare.config.ts` still holds step 10's resource ids (marked `TODO(step 11 resources)`), and the `migrate:local` and `migrate:remote` scripts still name the database instead of its ID. Nothing is deployed or run against them.

## Build log

1. **Copied step 10 into this folder (2026-12-11).** Copied `src/`, `test/`, `scripts/`, `widgets/`, `db/migrations/`, `migrations/`, `evals/`, `policies/`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, `.gitignore`, `.dev.vars.example`, `TENANCY.md`, and the git-ignored `.secrets.neon-test` and `.secrets.workers-ai`. Not copied: README, NOTES, screenshots, `node_modules/`, `.wrangler/`, `dist/`, `.dev.vars`, `.env`, `.secrets.db-dev`, `.secrets.db-prod`, `.secrets.step-10` and `worker-configuration.d.ts`. Renamed `step-10` to `step-11` in the Worker name, `package.json`, `package-lock.json`, the server name, the `/` message, `BETTER_AUTH_URL`, the scripts, `.dev.vars.example`, `TENANCY.md` and the comments. Set `compatibility_date` to 2026-12-11 (UTC). Step 10 was still on Wrangler, so I commit this plain copy in GitHub Desktop before Claude runs `cf migrate`, which refuses to run while `git status` shows changes.

2. **Moved from Wrangler to the Cloudflare CLI by hand (2026-12-11).** `cf migrate --dry-run` saw `vite` in the devDependencies (it builds the widgets) and treated the whole project as a Vite website: it planned `vite build` with single-page-app assets, and none of the bindings, the entry point, placement or the secret. So I chose to convert by hand instead of running `cf migrate`:
   - Removed `wrangler`; added `cf` 1.1.0 and `@cloudflare/vite-plugin` 2.0.3, pinned.
   - Wrote `cloudflare.config.ts` from the `cf/config` types: name, `src/index.ts` imported as a `cf-worker` module (so the generated types know `exports.default`, which the tests use), compatibility date 2026-12-11, observability, placement in `aws:ap-southeast-1`, `BETTER_AUTH_URL` as text, `BETTER_AUTH_SECRET` as a secret, and the `HYPERDRIVE`, `HYPERDRIVE_ACME`, `AI`, `SETTINGS_CACHE` and `DB` bindings. Each Hyperdrive binding takes its local string from `.env` through `dev.connectionString`.
   - Added `vite.config.ts` with the Cloudflare plugin and the `zod/v4` to `zod` alias (it used to be in `wrangler.jsonc`), so the Worker doesn't crash on start.
   - `vitest.config.ts` now reads the config with `config: true`. The tsconfig includes `.cloudflare/types` instead of `worker-configuration.d.ts`, with `module: esnext` and `allowImportingTsExtensions` for the `cf-worker` import. Scripts run `cf dev`, `cf deploy`, `cf workers types` and `cf d1 migrations apply ... --dir migrations`. `.cloudflare/` is git-ignored. Deleted `wrangler.jsonc`.
   - Checked: `npm run typecheck` passes. `npx cf deploy --dry-run` (uploads nothing) built the Worker with Vite and listed all six bindings. `cf dev` with a dummy database string started the Worker and `/` answered "learn-mcp-step-11 is running". Without `.env` it refuses to start, because each Hyperdrive binding needs a local string. The tests run once this step has its own Neon branches.

## Plan for the rest of the copy

- Create this step's own resources (table above), put their ids in `cloudflare.config.ts` and the D1 ID in the migrate scripts. Neon has 8 branches and the Free plan allows 10, so one branch has to go before `step-11-dev` is made (still to decide; `step-10-dev` is only for local work).
- Fresh `.dev.vars` with a new `BETTER_AUTH_SECRET`, then the typecheck and the tests.

## Useful commands

- `npx cf auth login`: signs `cf` in through the browser (device code). Its token lasts a few hours.
- `npx cf workers types`: writes `.cloudflare/types` from `cloudflare.config.ts` (`npm run typecheck` runs it).
- `npx cf deploy --dry-run`: builds the Worker and lists its bindings without uploading anything.
