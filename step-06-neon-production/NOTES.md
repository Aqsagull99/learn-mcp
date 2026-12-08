# Step 06 notes: production data tools on Neon

**Live MCP URL:** not deployed yet (will be https://learn-mcp-step-06.aqsagull.workers.dev/mcp)

## Branches: one per environment

| Branch | Used by | Made from |
| --- | --- | --- |
| `step-06` | production: the deployed Worker, through Hyperdrive | `step-05` |
| `step-06-dev` | `npm run dev` and my own experiments | `step-06` |
| `test-run-<time>` | one test run, deleted at the end | the project's default branch |

A branch is a copy-on-write clone, so `step-06` started with step 5's data, and the dev branch started with the same. A mistake on `step-06-dev` never touches production, and step 5's own branch stays as the grader left it.

## Two roles

| Role | Used by | Can |
| --- | --- | --- |
| `neondb_owner` | migrations and seed scripts, on the direct host | everything; it owns the tables |
| `stockroom_connector` | the Worker, only through Hyperdrive | read the five business tables and `staging.flat_sales`, insert orders and order lines. Nothing else |

The connector role is made in a SQL migration (`db/migrations/0005_connector_role.sql`), not in the Neon console. A role made in the console or the API joins `neon_superuser`, which has `BYPASSRLS`, and that would skip every row-level security policy. A role made with `CREATE ROLE` joins nothing and starts with no rights.

First try: the migration ran `ALTER ROLE ... NOBYPASSRLS ...` after creating the role, and Neon refused it ("permission denied to alter role"). The owner role may create a role with these settings, but not change them later. So the migration now sets them in `CREATE ROLE`, and if the role already exists it checks it and stops when the role has any power it shouldn't have.

The password is not in the migration, because the migration is committed. `npm run db:connector-password` sets a random one on one branch (roles and passwords belong to a branch) and writes the connector string into that branch's git-ignored file.

`test/roles.test.ts` proves, on every test run:
- the Worker's binding really connects as `stockroom_connector`
- `rolbypassrls` is false, and the role has no other power and no group membership
- it can read the business tables
- it can't create, alter or drop a table
- it can't update, delete or truncate rows
- it can't read `schema_migrations` or the other staging tables

## Hyperdrive

- Config `learn-mcp-step-06-db` → the `step-06` branch, direct (non-pooler) host, as `stockroom_connector`.
- Bound as `HYPERDRIVE` in `wrangler.jsonc`. The code uses `env.HYPERDRIVE.connectionString` and has no `DATABASE_URL` any more.
- Query caching is **off** (`--caching-disabled`).

**What pooling changes.** Without Hyperdrive, every tool call opened a new connection from the Worker to Neon in Singapore: a TCP connection, a TLS handshake and a login, before the first query. Under load, every request held one of Neon's connections. With Hyperdrive, the Worker connects to Hyperdrive close to where it runs, and Hyperdrive keeps a small pool of connections to Neon already open (at most 20 on the free plan). Each request borrows one for its transaction and gives it back. Calls get faster, and Neon sees a few connections instead of one per request.

**Why caching is off.** Hyperdrive's cache keys on the query text and its parameters. From prompt 6 on, the company is set inside the transaction with `set_config('app.tenant_id', ...)`, and a query like `select ... from orders limit 20` no longer names the company. Two companies could send the same text, and a cache that doesn't see the company setting could hand company B the rows it cached for company A (book lesson 19.9). Caching off means every query really reaches Postgres and its row-level security.

**Pooling and the company setting.** Hyperdrive pools by transaction, like Neon's own pooler. A plain `SET` could stay on a connection and leak to the next request, so the company will be set with `set_config(..., true)`, which ends with its transaction (prompt 6).

## Local development

- `npm run dev` uses the `HYPERDRIVE` binding too. Wrangler reads `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.env` (git-ignored) and connects straight to the dev branch as the connector role. Checked: wrangler printed that it found the variable, and the binding showed as local.
- `npm run db:migrate` runs as the owner on the dev branch, and `npm run db:migrate -- .secrets.db-prod` on production.
- Tests make their own Neon branch, give the connector role a password there, and point the `HYPERDRIVE` binding at it, so the tools run as the same role as in production. Fixtures add data as the owner. 61 tests pass.
- The `beforeAll` hook in `test/sales.test.ts` once timed out at Vitest's default 10 seconds (sign-up, seed and connect on a cold start), so `hookTimeout` is now 30 seconds, like `testTimeout`.

## List and summary tools

Code: `src/order-tools.ts`. Shared helpers moved from `src/sales-tools.ts` to `src/tool-helpers.ts`.

**`list_orders`**
- **Input:**
  - filters: `from`, `to`, `customer`, `product`
  - `limit`: 1 to 50, default 20
  - `cursor`: the `nextCursor` from the previous page
- **Each order:** id, date, customer, city, products with quantities (`Green Tea x2, Crisps x10`) and total.
- **Customer and product filters:** they match part of the name and ignore case. `%` and `_` typed by the user are matched as plain characters, not as SQL wildcards.
- **Product filter:** it keeps the whole orders that contain that product, so their totals stay true.
- **Cursor (keyset) pagination:** the next page starts after the last `(order_date, order_id)` seen, not at `OFFSET n`. It stays fast deep into the list, and an order added between two pages doesn't make another one repeat or go missing.
- **The cursor itself:** it is an opaque base64url string. A cursor list_orders didn't give out is refused with a recoverable error ("call again without a cursor").
- **Another company's cursor:** a valid cursor from another company shows nothing, because the company still comes only from the token.
- **Every page:** it also says how many orders match in all and their revenue, so the model can answer "how many?" without paging through everything.

**`get_sales_summary`**
- **Input:** `group_by` (`month`, `product` or `customer`), `from`, `to`, and `limit` (1 to 24, default 12).
- **Reuse:** it runs the same SQL as `answer_business_question` (`monthly_revenue`, `top_products` and `best_customers`), and `average_order_value` for the grand total. The two tools can never disagree on a number.
- **Limit:**
  - Months come oldest first, and only the most recent `limit` months are kept.
  - Products and customers: it asks for `limit + 1` rows, and the extra row only shows that more groups exist (`moreGroups`). It is never returned.

**Keeping replies small**
- A page is at most 50 orders, one line each, and a summary is at most 24 rows plus one total line.
- Both tools return the same data as short text and as `structuredContent`.
- The descriptions tell the model to use `get_sales_summary` for totals instead of paging through every order.

**Tests:** `test/orders.test.ts` covers:
- paging from page 1 to the last page
- the exact rows for each filter
- wildcard characters taken literally
- a bad cursor, a page over 50 and swapped dates
- another company seeing nothing, even with a valid cursor
- every grouping, with its grand total

72 tests pass.

## Local secret files (all git-ignored)

| File | Holds |
| --- | --- |
| `.dev.vars` | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` for local runs |
| `.env` | the dev branch's connector string, for wrangler dev |
| `.secrets.db-dev` | the dev branch's owner and connector strings |
| `.secrets.db-prod` | the production branch's owner and connector strings |
| `.secrets.step-06` | the production `BETTER_AUTH_SECRET`, for the first deploy |
| `.secrets.neon-test` | the Neon API key for test branches |
