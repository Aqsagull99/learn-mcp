**Live MCP URL:** https://learn-mcp-step-06.aqsagull.workers.dev/mcp

# Step 06 notes: production data tools on Neon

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

## The write tool: create_order

**Input** (strict: any extra field is refused):
- `customer`: the customer's exact name (ignoring case) or email.
- `items`: 1 to 20 lines, each with a `product` (exact name) and a whole `quantity` from 1 to 1000. A product may appear only once.
- There is no price, date or company in the input:
  - Each line takes the product's current `list_price`.
  - The date is the server's date (UTC).
  - The company and `created_by` come from the token.

**One transaction** (`withTransaction` in `src/db.ts`, which runs `BEGIN`, then the work, then `COMMIT`, or `ROLLBACK` if anything throws). Inside it, the tool:
1. finds the customer in the caller's company
2. finds every product at once, with its price at that moment
3. inserts the `orders` row with `created_by` (new column, migration `0006_order_created_by.sql`)
4. inserts all `order_items` in one statement that copies `products.list_price` into `unit_price`

If anything fails, nothing of the order is kept. The test for `withTransaction` inserts an order, then a line that breaks a foreign key, and checks that the order is gone too.

**Why copy the price.** As designed in step 5, `unit_price` is a deliberate copy: an order keeps the price it was sold at. Tested: Cake sold at 300, the list price then changed to 350, the old line still says 300 and a new order gets 350.

**Annotations:**
- `readOnlyHint: false`: it writes.
- `destructiveHint: false`: it only adds, never changes or deletes.
- `idempotentHint: false`: two calls make two orders.
- `openWorldHint: false`: it touches only our database.

The description tells the model to confirm the order with the user first.

**Errors the model can act on** (a `ToolInputError` rolls back the transaction and returns its exact message):
- **Unknown customer:** "No customer called 'X' in your company. Check the exact name with list_orders or get_sales_summary..., or use the customer's email." The text is identical for another company's customer, so it doesn't reveal that the customer exists.
- **Two customers with the same name:** use the email.
- **Unknown products:** all of them are named, and the message says "no order was recorded".
- **Bad input** (empty list, quantity 0 or 1.5 or 1001, a duplicate product, 21 lines, an extra field such as `unit_price` or `orgId`): refused before any SQL runs, with Zod's messages, for example "add its quantities together instead".

**Least privilege still holds.** The connector role only has `INSERT` on `orders` and `order_items`, and inserting into the identity column `order_id` needed no extra grant on its sequence.

**Tests:** `test/create-order.test.ts` checks:
- the rows really in the database, including `created_by`
- the copied price
- the errors and that nothing was saved
- another company's customer looking just like a missing one
- every bad input
- the annotations from `tools/list`
- the rollback

79 tests pass.

## Row-level security

**Migration `0007_row_level_security.sql`** covers every table with an `org_id`: the 5 business tables and the 5 staging tables from step 5. On each one it:
- turns row-level security on with `ENABLE` and `FORCE`
- adds one policy, `tenant_isolation`, `FOR ALL TO PUBLIC` (every role, every command), with `USING (org_id = current_setting('app.tenant_id', true))` and the same `WITH CHECK`

`current_setting(..., true)` gives null or `''` when no company is set, so a query without a company sees no rows and can write none. It fails closed.

**What I found on Neon.** The owner role `neondb_owner` has `BYPASSRLS` (checked in `pg_roles`). `FORCE` makes the policies apply to a table's owner, but `BYPASSRLS` skips them even then. So on Neon the owner is never limited by the policies. That is one more reason the Worker uses the connector role. The seed script and the test fixtures still set the company exactly like the Worker does, so they would keep working with an owner that has no `BYPASSRLS`.

**`forTenant(ctx, fn)`** in `src/tenant.ts`:
- **What it runs:** `BEGIN` (`BEGIN READ ONLY` for read tools), then `select set_config('app.tenant_id', $1, true)` with the company from the verified token as a parameter, then the tool's queries, then `COMMIT`. On any error it runs `ROLLBACK`.
- **Who uses it:** every tool, read and write.
- **What it replaced:** step 5's direct `withClient` calls, and prompt 5's `withTransaction`.
- **The only door:** only `src/tenant.ts` calls `withClient` or runs `BEGIN`.
- **The company setting:** `true` makes it end with the transaction, so a pooled Hyperdrive connection never carries one company into the next request.
- **Both guards stay:** the tools keep their own `org_id = $1` filters too. Row-level security is the second guard, not the only one.

**Seed script.** `scripts/seed-my-company.mjs`:
- It used to copy with one `insert ... select ... where org_id = org_demo`, which reads one company and writes another in a single statement. Under the policy that is impossible.
- It now acts as `org_demo` to read each table (as JSON, so dates don't shift with the time zone), then as the new company to write.
- Tried on the dev branch with a fake company: all 306 orders and 762 lines copied, with the same dates as the demo. Then I deleted them.

**Gaps row-level security doesn't cover (lesson 19.10):**
- **"Not found"** is identical for a missing row and another company's row. `create_order`'s customer error was already written that way, and the matrix checks it.
- **TRUNCATE:** revoked on every table in `public` and `staging`, from `PUBLIC`, the connector and the owner. Checked with `has_table_privilege`.
- **SECURITY DEFINER functions:** there are none, and `EXECUTE` is revoked from `PUBLIC` on functions in our schemas, now and by default for new ones. The matrix checks that the connector can run no such function outside the system schemas.
- **Views:** the matrix checks that the connector can read no view that isn't `security_invoker`, and no materialized view. There are none.
- **Query caching:** Hyperdrive's cache stays off (prompt 3).
- **Logs and errors:** `safely()` now logs only the error code, constraint and table, never Postgres's message or detail, which can hold row values. The model gets a fixed message.

## Proving it: the data matrix and the query check

**Data matrix** (`test/data-matrix.test.ts`, lesson 19.12):
- **Two companies:**
  - a victim, whose every name, email, city and product contains a random marker
  - an actor, with normal sales, that does the probing
- **Tables and tools are discovered, not listed by hand:** tables from `information_schema` (every `org_id` column), and tools from `tools/list`. A new table or tool is included automatically. A new tool without matrix arguments fails the test.
- **Database checks** use a test-only role `matrix_probe` (no `BYPASSRLS`, rights on every table, made only on the throwaway test branch) plus the connector:
  - row-level security is enabled and forced on every table, with exactly one policy whose `USING` and `WITH CHECK` are the company rule
  - no rows of another company in any table, and no rows at all with no company set
  - inserting a row for another company, or moving one's own rows to it, is refused with a row-level security error in every table
  - the connector can't insert an order or a line for another company
  - neither role has TRUNCATE, and the connector can reach no SECURITY DEFINER function or unsafe view
- **Tool checks:**
  - every tool, with arguments that read as widely as they can, never returns the victim's marker
  - `create_order` for the victim's customer answers "No customer called ..."
- **Positive control:** the victim does see its own marker through every data tool and can create an order. A matrix that passes because nothing works can't pass.

**Query check** (`test/query-check.test.ts`):
- **How it runs:** every tool query is run as `neondb_owner`, which really has `BYPASSRLS` (the test checks that first). It runs for a company with no data, on a branch where other companies have plenty. Each query must come back empty or all zeros.
- **Completeness:** every exported `*_SQL` query must be checked or exempted with a reason (only the catalog queries and the two inserts, which `WITH CHECK` and the foreign keys guard).
- **No inline SQL:** a scan of `src/*.ts` fails on any `.query(` with SQL written inline, outside `src/tenant.ts`.
- **What this needed:** every tool query moved into named, exported constants.

### The planted bugs

Each bug was planted, the two tests run, and the bug removed (the code was restored from a copy).

| Bug | Data matrix | Query check |
| --- | --- | --- |
| 1. Policy `WITH CHECK (true)` (in 0007) | **Caught**, 3 tests failed: the policy shape test (`"check": "true"`); the write test (every insert and update failed on NOT NULL or duplicate keys instead of row-level security, so only those constraints stood in the way); and the connector test, where an order for another company was **inserted** (`'ok'`). | not its job |
| 2. A query outside `forTenant` (the sales tools used `withClient` directly) | **Caught** by the positive control: with no company set, row-level security showed the victim none of its own data (`expected false to be true`). It failed closed, so nothing leaked, but the tool was broken. | not its job |
| 3. A query with no `org_id` in its WHERE (`select count(*) from customers` in `describe_schema`) | **Not caught**: all 11 tests passed, because row-level security still hid the other companies' rows. | **Caught**: as the bypassing owner, `SCHEMA_COUNTS_SQL` counted 17 customers for a company that has none. |

**Which check catches which bug:**
- A broken or missing policy, or a write for another company: the data matrix (policy shape and write tests).
- A tool that doesn't set the company: the data matrix's positive control, because it fails closed.
- A query that forgot its own company filter: only the query check. Row-level security hides this bug until the day it is switched off or skipped, so the bug can only be seen by looking at the queries themselves, as a role that bypasses the policies.

94 tests pass in 10 files.

## Deploy

1. `npm run db:migrate -- .secrets.db-prod`: applied 0006 and 0007 to the `step-06` production branch (0005 was applied in prompt 3).
2. The D1 auth migrations were already applied remotely (`wrangler d1 migrations list DB --remote`: nothing to apply).
3. `npx wrangler deploy --secrets-file .secrets.step-06`: version `d6751cde-6293-4fdb-8361-d2bdaa0de9ab`. Bindings: `DB` (learn-mcp-step-06-auth), `HYPERDRIVE` (learn-mcp-step-06-db), `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`.
4. Smoke test:
   - `GET /` answers.
   - `POST /mcp` without a token gets 401.
   - The protected-resource metadata returns 200.
   - `wrangler secret list` shows only `BETTER_AUTH_SECRET`: the Worker has no database connection string at all, so its only way to Neon is the Hyperdrive binding.

## Testing in Claude and ChatGPT

**Setup:**
- Connected both apps to the step-06 URL.
- Signed up on this step's new D1, which gave a new company: "Aqsa Gull (personal)", admin.
- Got the company id from `who_am_i`.
- Seeded the demo sales into it on the production branch with `npm run db:seed-mine -- <companyId> .secrets.db-prod`: 306 orders and 762 lines.
- Checked as `stockroom_connector` with the company set: 306 orders, revenue 3,413,520, and only **1** company visible. The branch also holds step 5's old company, which row-level security hides.

**What the apps answered** (each number checked against the database):

| Prompt | Claude | ChatGPT | Database |
| --- | --- | --- | --- |
| 5 most recent orders, then the next 5 (`list_orders` with a cursor) | #300 to #296, then the next page; "306 orders, revenue 3,413,520" | same orders | 306 orders, 3,413,520 |
| Khyber's orders in March 2026 | 3 orders, 48,150 (#98, #87, #76) | 3 orders, same | 3 orders, 48,150 |
| Orders with cooking oil, May to July 2026 | 10 orders, 160,560 | 10 orders | 10 orders, 160,560; prices 2,650 and 2,890 |
| Sales by month in 2026 (`get_sales_summary`) | a chart; August best at 320,350 | the same months | August 320,350 |

**Creating an order.** In both apps: "Record a new order for Khyber: 3 units of Cooking Oil and 2 units of the cheapest tea. Confirm the details with me before you create it."
- Both models showed the order and asked first, as the tool description asks.
  - Claude priced it and noticed Black Tea 950g is the only tea.
  - ChatGPT asked which tea, because there is no tool that lists products.
- After "yes", Claude recorded **#307** and ChatGPT recorded **#308**: Cooking Oil 5L ×3 at 2,890 and Black Tea 950g ×2 at 1,750, total 12,170, dated 2026-12-08.
- In the database, both orders have `created_by` = my user id, and the prices were copied from `list_price`. They were made in two separate transactions (`xmin` 7189 and 7191), one per app.
- Asked for the newest order afterwards, Claude saw both and suspected a duplicate or a retry. It wasn't one: each app made one call. It does show why `create_order` is marked `idempotentHint: false`, and why the model must confirm before calling it.
- Since step 5's 306 orders, the company now has 308 orders and revenue 3,437,860.

**Screenshots** (cropped):
- `claude.png` and `chatgpt.png`: paging
- `claude-2.png` and `chatgpt-2.png`: Khyber in March
- `claude-3.png` and `chatgpt-3.png`: cooking oil
- `claude-4.png` and `chatgpt-4.png`: monthly totals
- `claude-5.png` and `chatgpt-5.png`: the order confirmed before it is created
- `claude-6.png` and `chatgpt-6.png`: the order recorded
- `claude-7.png` and `chatgpt-7.png`: the new order in `list_orders`

## Proof the requests went through Hyperdrive

After the prompts, `pg_stat_activity` on the production branch (read as the owner) showed 5 idle connections for `stockroom_connector` with `application_name` **"Cloudflare Hyperdrive"**, last active at the time of the prompts. That is Hyperdrive's pool. The Worker has no other way to reach Neon: `wrangler secret list` shows only `BETTER_AUTH_SECRET`, and the code reads only `env.HYPERDRIVE.connectionString`. The Hyperdrive config's Metrics tab in the Cloudflare dashboard shows the same queries. Its cache hit count stays at 0, because caching is off.

## Local secret files (all git-ignored)

| File | Holds |
| --- | --- |
| `.dev.vars` | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` for local runs |
| `.env` | the dev branch's connector string, for wrangler dev |
| `.secrets.db-dev` | the dev branch's owner and connector strings |
| `.secrets.db-prod` | the production branch's owner and connector strings |
| `.secrets.step-06` | the production `BETTER_AUTH_SECRET`, for the first deploy |
| `.secrets.neon-test` | the Neon API key for test branches |

## Practice questions

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C

This is the answer key from the Step 06 README (checked against it, all fifteen match). The practice questions are not graded.

## Reflection

- **What I learned:** I learned how Hyperdrive manages database connections, how to use Neon branches for different environments, and how Row-Level Security protects each company's data. I also learned to build paginated order tools and create orders safely inside transactions.
- **What was hard, and how I got past it:** Understanding how tenant isolation works with pooled database connections was challenging, especially the difference between `FORCE ROW LEVEL SECURITY` and a role with `BYPASSRLS`. I got past this by studying the database behaviour, testing different cases, and planting bugs to check whether my security tests could catch them.
- **What I will learn next on my own:** I want to learn more about PostgreSQL security, database transactions, and connection pooling. I also want to understand how to handle duplicate requests and retries safely when creating orders in a production system.
