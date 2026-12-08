# Step 07 notes: multi-tenant MCP server

**Live MCP URL:** not deployed yet.

## This step's own resources

Nothing is shared with step 6, so step 6 stays live while it is graded.

| Resource | Name | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-07` | not deployed yet |
| D1 (sign-in data) | `learn-mcp-step-07-auth` | migrations `0001_auth` and `0002_tenants` applied, remote and local |
| Neon branch, production | `step-07` | made from `step-06` |
| Neon branch, dev | `step-07-dev` | made from `step-06-dev` |
| Dedicated database | `stockroom_acme` on both branches | the enterprise company's own database, in the same Neon project (no extra cost) |
| Hyperdrive, shared | `learn-mcp-step-07-db` (binding `HYPERDRIVE`) | caching off, `stockroom_connector` role |
| Hyperdrive, dedicated | `learn-mcp-step-07-db-acme` (binding `HYPERDRIVE_ACME`) | caching off, `stockroom_connector` role |
| Workers KV | `learn-mcp-step-07-settings` | company settings cache (instruction 5) |

`compatibility_date` stays `2026-12-04`: the pinned local runtime rejects later dates.

## Build log

1. **Copied step 6** into this folder, renamed 06 to 07 everywhere, and created the resources above. Typecheck and 94 tests passed.
2. **Tenancy decision record** in `TENANCY.md`: shared schema with row-level security for most companies, a dedicated Neon database for an enterprise tier, schema per tenant not chosen. I decided the `tenants` table goes in D1.
3. **One tenant context per request** (`src/tenant.ts`): `{ orgId, userId, role, tier, requestId }` from the verified token, with membership and role read from D1 on every request. Helpers `tenantKey`, `tenantObjectName` and the `TenantEnvelope` type. Negative tests in `test/tenancy/`: a removed member, a demoted admin, and a tool argument naming another company. A planted bug (everyone treated as admin) was caught.
4. **Tenant router**: `databaseFor(ctx)` sends shared companies to `HYPERDRIVE` and an enterprise company to its own binding, and fails closed when a binding is wrong. I chose the dedicated database in the same Neon project, not a separate project. `npm run db:migrate:all` migrates every tenant database. No tool file mentions a tier. A planted bug (fall back to the shared database) was caught. 128 tests passed.
5. **Company tools**: `list_my_companies` (switching company means reconnecting), `get_company_settings`, and admin-only `update_company_settings`, `invite_member` and `remove_member`. Settings live in Neon (`company_settings`, migration 0008, with row-level security) and are cached in KV under `org:<orgId>:settings`, cleared on update. Invitations are accepted on `/accept-invitation`, only by a signed-in user whose verified email matches; the server sends no email. The data matrix caught TRUNCATE on the new table; migration 0009 fixed it. A planted bug (cache not cleared) was caught. 144 tests passed.
6. **Cross-tenant suite** (`test/tenancy/cross-tenant.test.ts`): company A on the shared tier and company B on the dedicated tier try to reach each other through every tool, guessed order ids (cursors), KV keys, resource and prompt URIs, queries with their `WHERE` removed (row-level security still blocks them), switching company, and access after removal. Every attempt failed. Two planted bugs (company from a header, KV key without the company) were caught. Results are in `TENANCY.md`, section 6. 160 tests passed.

## Commands for this step

- `npm run db:migrate:all` (dev) and `npm run db:migrate:all -- .secrets.db-prod` (production): the same migrations on every tenant database.
- `npm run db:connector-password` (dev) and `npm run db:connector-password -- .secrets.db-prod`: a new connector password for the branch. After a production rotation, update **both** Hyperdrive configs, because the password belongs to the branch.
- `npm run migrate:remote`: D1 sign-in migrations on the deployed database.
- To let an invited person accept (this server verifies no email): check who they are, then mark their email verified, for example `npx wrangler d1 execute DB --remote --command "update \"user\" set \"emailVerified\" = 1 where \"email\" = 'person@example.com'"`.

## Practice questions: answer key

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 D, 7 C, 8 A, 9 B, 10 C

These answers and explanations are from the answer section of the official Step 07 README. The practice questions aren't graded.

1. **D.** Choose an isolation model for each kind of customer and keep the choice behind a tenant router. A database for everyone costs too much, shared tables alone don't meet the retailer's need, and a deployment per customer multiplies deployments.
2. **B.** One place resolves the company from the verified token and gives it to every handler. Checking only that a call happened leaves each tool's lookup different, and taking the company from tool input or relying on reviewers is not safe.
3. **A.** Keys, caches and names must carry the company. A shorter cache time only shortens the leak, descriptions are not a guard, and state must not be kept in memory.
4. **C.** No tool takes a company id: the user picks the company when they connect, and it lives in the verified token. Any option that puts the company in tool input, keeps it in memory or guesses it is wrong.
5. **B.** A person's rights can change after background work starts, so the handler checks them again before each important action. A saved snapshot can be out of date, the model can't authorize, and the database guard must stay.
6. **D.** A script runs the migrations on every tenant database, so no tool depends on a tier. Only spotting drift, automating only the shared database, or dropping the enterprise tier doesn't fix the process.
7. **C.** A test that has never failed proves little. Planting a bug shows the test can catch it. The other options assume the tests work or are only opinion.
8. **A.** Per-company limits hold back one company's heavy load, and a dedicated tier is the next step. The other options describe different problems.
9. **B.** Tell the coding agent where to read, and enforce the rules that must always hold with a check that blocks the change. A reminder blocks nothing, and a reviewer someone has to remember to run is not reliable.
10. **C.** Per-company single sign-on links the company's own identity provider to its organization. An email domain, a deployment per company, or a value the client can change are not safe ways to choose the company.
