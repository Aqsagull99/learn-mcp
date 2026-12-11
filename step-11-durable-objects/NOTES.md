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

Until these exist, `wrangler.jsonc` still holds step 10's resource ids. Nothing is deployed or run against them.

## Build log

1. **Copied step 10 into this folder (2026-12-11).** Copied `src/`, `test/`, `scripts/`, `widgets/`, `db/migrations/`, `migrations/`, `evals/`, `policies/`, `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `wrangler.jsonc`, `.gitignore`, `.dev.vars.example`, `TENANCY.md`, and the git-ignored `.secrets.neon-test` and `.secrets.workers-ai`. Not copied: README, NOTES, screenshots, `node_modules/`, `.wrangler/`, `dist/`, `.dev.vars`, `.env`, `.secrets.db-dev`, `.secrets.db-prod`, `.secrets.step-10` and `worker-configuration.d.ts`. Renamed `step-10` to `step-11` in the Worker name, `package.json`, `package-lock.json`, the server name, the `/` message, `BETTER_AUTH_URL`, the scripts, `.dev.vars.example`, `TENANCY.md` and the comments. Set `compatibility_date` to 2026-12-11 (UTC). Step 10 was still on Wrangler, so I commit this plain copy in GitHub Desktop before Claude runs `cf migrate`, which refuses to run while `git status` shows changes.

## Plan for the rest of the copy

- Convert to the Cloudflare CLI: `cf migrate --dry-run`, `cf migrate`, `cloudflare.config.ts`, the Vite plugin, scripts from `wrangler` to `cf`, then delete `wrangler.jsonc`.
- Create this step's own resources (table above). Neon has 8 branches and the Free plan allows 10, so one branch has to go before `step-11-dev` is made (still to decide; `step-10-dev` is only for local work).
- Fresh `.dev.vars` with a new `BETTER_AUTH_SECRET`, then `npm install`, the typecheck and the tests.
