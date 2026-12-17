# Step 12 notes: Queues

**Live MCP server:** `https://learn-mcp-step-12.aqsa-gull-dev-ai99-210.workers.dev/mcp`

## This step's own resources

Nothing that the Worker uses is shared with step 11, so step 11 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the second, bootcamp-only account (`cf` profile `bootcamp-2`) | profile bound to this folder on 2026-12-17; `cf auth whoami` shows the account starting `2102326a` |
| Worker | `learn-mcp-step-12` at `https://learn-mcp-step-12.aqsa-gull-dev-ai99-210.workers.dev` | deployed 2026-12-17 to the second account (version `9ba60faa`): producer for the import queue, consumer of the import queue and its dead-letter queue |
| D1 (sign-in data) | `learn-mcp-step-12-auth` (id `36448379-36ff-46ab-a031-5f5af325f4c9`) | created 2026-12-17 in APAC; migrations `0001_auth` and `0002_tenants` applied locally, then remotely |
| KV (settings cache) | `learn-mcp-step-12-settings` (id `78d66cc7649e4372b46b33ca8fa5de2e`) | created 2026-12-17 |
| Neon branch, production | `step-12` | made from `step-11` on 2026-12-17 with its own read-write compute; both tenant databases at migration 0012; new `stockroom_connector` password (in `.secrets.db-prod`, git-ignored) |
| Neon branch, dev | none | not made: see "Neon branch limit" below. Local `cf dev` uses `step-12` through `.env` (git-ignored) |
| Hyperdrive | `learn-mcp-step-12-db` (binding `HYPERDRIVE`), `learn-mcp-step-12-db-acme` (binding `HYPERDRIVE_ACME`) | created 2026-12-17 by Claude with my OK (ids `8ee38341…` and `e999c9b3…`, in `cloudflare.config.ts`), caching off, `stockroom_connector` on `step-12` (`neondb` and `stockroom_acme`). The request files held the password and are deleted. The second account now holds 4 of its 10 Hyperdrive configs |
| Queues | `learn-mcp-step-12-order-imports` (id `49e628c9…`), `learn-mcp-step-12-order-imports-dlq` (id `f849a7ff…`) | created 2026-12-17 by Claude with my OK; the Free plan keeps unconsumed messages for 24 hours (86,400 s) |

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

2. **Planned the bulk import (2026-12-17, plan mode).** Read the Cloudflare Queues docs. In short: a producer (our tool) sends messages; the queue's one consumer (the same Worker's `queue()` handler) gets them in batches (by `max_batch_size` or `max_batch_timeout`, whichever comes first); delivery is at least once, so a message can arrive twice; a handler that throws makes the whole batch retry, while `ack()` and `retry()` per message settle each one on its own; after `max_retries` (3 by default) a message goes to the dead-letter queue, which needs its own consumer or its messages are deleted after 4 days.
   My decisions:
   - One CSV row is one order line (`order_ref,order_date,customer,product,quantity,unit_price`); rows with the same `order_ref` make one order, and a queue message never splits an order.
   - The order date and price come from the CSV (an empty price takes today's list price), so old orders keep their real history.
   - Only admins may start an import, and the consumer re-checks in D1 before every batch that the user is still an admin of that company; if not, the import is refused and later batches write nothing.
   The plan: an `imports` table and an `import_rows` ledger in Neon (key: company, import id, row number; the ledger row and the order commit in one transaction, so a repeated message is skipped), a message with the tenant envelope, the import id and whole orders (about 50 rows), bad data recorded as failed rows with a reason (not retried), database errors retried and then sent to the dead-letter queue, whose consumer marks the rows failed so every import finishes, and `get_import_status` for the signed-in user's own imports only.

3. **Created and bound the queues (2026-12-17).** Claude created `learn-mcp-step-12-order-imports` and its dead-letter queue `learn-mcp-step-12-order-imports-dlq` on the second account. The step number in the names keeps later steps, which copy this config, from consuming this step's messages. In `cloudflare.config.ts`:
   - **Producer:** `ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-12-order-imports" })`, so a tool can call `env.ORDER_IMPORTS.sendBatch(...)`.
   - **Consumer of the main queue** (`triggers.queue`), with these settings:
     - `maxBatchSize: 5`: up to 5 messages per batch. Each message holds about 50 rows, so a run handles about 250 rows, well inside the consumer's limits (15 minutes, 30 s CPU), and a crashed run repeats little.
     - `maxBatchTimeout: 5`: wait at most 5 seconds for a batch to fill, so a small import starts almost at once.
     - `maxConcurrency: 2`: at most two batches at once, so a big import doesn't open too many Neon connections on the free compute. This setting wasn't in the plan; Claude added it for the database's sake.
     - `maxRetries: 3`, `retryDelay: 10`: a failed message is tried 3 more times, 10 seconds apart (the code can ask for a longer wait).
     - `deadLetterQueue: "learn-mcp-step-12-order-imports-dlq"`: after that, the message moves to the dead-letter queue instead of being deleted.
   - **Consumer of the dead-letter queue:** `maxBatchSize: 10`, `maxBatchTimeout: 5`, `maxRetries: 5`, `retryDelay: 30`. It only marks rows failed, so small batches are enough. Without a consumer its messages would expire (24 hours on the Free plan) and the import would never finish.
   - The `queue()` handler itself comes in instruction 5. Until then, don't deploy: the queues would have a consumer that can't handle messages.
   - Checked: `npm run typecheck` passes, and `npx cf deploy --dry-run` lists `env.ORDER_IMPORTS` as a Queue binding and puts both consumers in the built config.
   - **Password rotated.** While checking the built config, Claude printed `.cloudflare/output/.../worker.config.json`, which holds the local Hyperdrive connection strings, so the `stockroom_connector` password for `step-12` appeared in the chat. It was never committed or sent to any other service, but I asked Claude to change it: `npm run db:connector-password -- .secrets.db-prod` set a new one (the old one stopped working at once), `npx cf hyperdrive edit <id> --body ...` gave both Hyperdrive configs the new password (caching still off; the request files were deleted), `.env` was rewritten, and the old build output deleted. Both new connector logins were tested (`neondb` and `stockroom_acme`). Lesson: never print files under `.cloudflare/`, because the build copies local secrets into them.

4. **Added `bulk_import_orders` (2026-12-17).**
   - **Migration `db/migrations/0013_order_imports.sql`:** an `imports` table (company, import id, who started it, row and order counts, `queued` or `refused` with a reason) and the `import_rows` ledger (company, import, spreadsheet row, order_ref, `imported` with its order id or `failed` with a reason). Both have row-level security enabled and forced with the usual policy, no TRUNCATE for anyone, and the connector may only SELECT and INSERT (plus UPDATE of an import's status, to refuse it). Applied to both databases on `step-12` with `npm run db:migrate:all -- .secrets.db-prod`.
   - **`src/csv.ts`:** a small CSV reader (quoted fields, `""`, CRLF, Excel's byte order mark), which remembers the spreadsheet row of each record so errors point at the row Excel shows.
   - **`src/import-shapes.ts`:** the limits (100,000 characters, 1,000 rows, 50 rows per message), `planImport` (checks the header, each row and each order; an order with a bad row is rejected whole, with a reason for every row), `toMessages` (whole orders only, at most 50 rows per message, each with the tenant envelope) and `sendGroups` (at most 100 messages and about 200 KB per `sendBatch`). The message schema (Zod) is the type of the `ORDER_IMPORTS` binding, and the consumer will parse with the same schema.
   - **`src/import-tools.ts`:** the tool. Order of checks: the write rate limit, admins only, then the CSV. It records the import and the rejected rows in one transaction, sends the messages, and answers at once with the import id, the counts and the first 20 rejected rows. If the queue doesn't answer, the import is marked refused, so a message that did get through writes nothing. Annotations: not read-only, not destructive (it only adds orders), not idempotent (the same CSV twice imports twice), not open-world.
   - **Tests:** `test/import.test.ts` (15 tests: the CSV reader, `planImport`, packing and send groups, and the tool through MCP: what is recorded and sent with the envelope, a member refused, wrong header and over-long CSV refused with nothing recorded, an all-bad CSV, a queue that doesn't answer, the annotations). `bulk_import_orders` is now in the data matrix (16 company tables, with the victim's import and ledger rows), the cross-tenant suite, the tenant-context suite and the rate-limit suite. These 5 files pass, 58 tests.
   - Until the consumer exists (instruction 5), the test log shows "Expected default export ... to define a `queue()` function" for the imports the data matrix and cross-tenant suites really send, and those messages go to the dead-letter queue. The tests still pass.
   - **File uploads, later:** the CSV travels inside the tool call, so it passes through the model's context; that is why there is a 100,000-character limit. Once clients support MCP's File Uploads extension, `bulk_import_orders` could instead return a pre-signed upload URL for Cloudflare R2 under an `org:<orgId>:imports:<importId>` key; the client would send the file straight there, and the tool would read it from R2, so big files never pass through the chat.

5. **Added the queue consumers (2026-12-17).** `src/import-consumer.ts`, wired into the Worker as `queue(batch, env)` in `src/index.ts`; `batch.queue` says which queue a batch came from.
   - **Tenant module:** `resolveBackgroundTenant(db, envelope)` in `src/tenant.ts` turns a message's envelope back into a tenant context. It reads the person's membership and role and the company's tier from D1 at that moment. Unlike `resolveTenant`, it doesn't throw for a removed person, because the consumer still needs the company's database to record the refusal.
   - **For each message of the import queue:**
     1. Check it against the Zod schema.
     2. Resolve the envelope.
     3. Check that the import exists in that company's database and was started by that user.
     4. Stop if the import is already refused.
     5. Re-check that the user is still a member and still an admin. If not, mark the import refused with the reason and write nothing.
     6. Write each order in its own `forTenant` transaction, which finds the customer and products, inserts the order (with the CSV's date and the importer as `created_by`) and its lines (the CSV's price, or the list price when empty), and inserts the ledger rows. Each transaction first checks that the import is still queued, so a refusal stops the rest even inside a batch.
   - **No duplicates:** each order's ledger rows (key: company, import id, row number) commit with the order. A retried message finds its rows already there and skips. Two deliveries at the same moment both get past the first check, but the second waits on the same keys, finds them taken, and rolls its order back.
   - **Which errors retry and which don't:**
     - An unknown customer or product, or a value the database refuses: the rows are recorded as failed with a reason and the message is acknowledged. Retrying would fail the same way.
     - A message that doesn't match the schema, or whose import isn't in the envelope's company or was started by someone else: logged and acknowledged (dropped). It can never succeed.
     - The user removed or demoted: the import is refused and the message acknowledged.
     - Anything else (Neon, Hyperdrive or D1 unreachable, a timeout): `message.retry()` with 10, 20, then 30 seconds' delay. After 3 retries the message goes to the dead-letter queue.
     - Each message is acknowledged or retried on its own, so one failing message doesn't make the others in its batch repeat.
   - **Dead-letter queue consumer:** for each message it resolves the envelope, checks the import belongs to that company and user, and marks every row without an outcome as failed ("the server failed to process it after 4 tries"). Rows already imported keep their outcome. So every import finishes instead of waiting until its messages expire (24 hours on the Free plan, or four days with a paid retention setting).
   - **Tests, `test/import-consumer.test.ts` (11):**
     - CSV date and price or list price, and the ledger.
     - Redelivery one after another and at the same time makes no second order.
     - Unknown customer and product become failed rows.
     - An invalid message is dropped.
     - An enterprise company's import goes to its own database.
     - **The user removed part-way** and **the user demoted part-way:** the rest of the import is refused and nothing more is written.
     - An envelope naming another company, or another person, writes nothing.
     - A database that can't be reached is retried.
     - The dead-letter queue closes out rows.
     - One import through the real local queue, end to end.
   - **Full suite:** 298 of 299 tests passed in 27 files. The one failure was `test/isolation.test.ts`, which lists every migration by name and didn't have `0013_order_imports.sql` yet. Added it, and the file passes (10 of 10). With the consumer in place, the "Expected default export ... `queue()`" messages are gone from the test log.
   - **Found while testing:** the tests' owner role has BYPASSRLS on Neon, so a count "as the owner for one company" counted every company's rows. The test helpers now also filter by `org_id`. The Worker isn't affected: it uses the connector role, which has no BYPASSRLS.

6. **Added `get_import_status` (2026-12-17).** In `src/import-tools.ts`, registered in `src/index.ts`.
   - **Input:** `import_id` (a UUID, optional). Without it, the tool shows the caller's latest import.
   - **Only the caller's own imports:** the query filters on `created_by` = the signed-in user, and row-level security keeps out other companies. An import started by another admin of the same company, or by another company, gets the same "No import ... among the imports you started" answer as an id that doesn't exist, so a reply tells nobody whether an id is real.
   - **What it returns:**
     - `state`: `running`, `finished` (every row imported or failed) or `refused` (stopped, with `refused_reason`)
     - `finished`: true for finished or refused
     - rows total, imported, failed and still pending, and how many orders were made
     - the failed rows, each with its row number and reason
   - **Kept small:** up to 20 failed rows are listed one by one. Above 20, it lists the first 10 and adds `failure_summary`: the 10 most common reasons, each with how many rows and the first row. The "row N: " part of each reason is cut off so equal reasons group together. The text reply then names each reason once.
   - **Annotations:** read-only, idempotent, not destructive, no outside world. Any signed-in member may call it. Only admins can start imports, so a member finds none.
   - **Tests:**
     - `test/import-status.test.ts` (10): finished, running, refused, many failures summarized, latest when no id, another admin's import reads like an unknown id, a bad id refused by the schema, read-only annotations, a member with no imports.
     - Added to the data matrix, the cross-tenant suite and the tenant-context suite. In the data matrix and the cross-tenant suite, the actor asks for the other company's seeded import by its id.
   - **Slow test:** the cross-tenant "every tool" test calls every tool in turn over Neon. It took 27.6 seconds before this step and went over the 30-second limit with the two new calls, so it now has its own limit of 60 seconds.
   - **Full suite:** the first run lost its internet connection part-way: Neon couldn't be reached ("cannot connect", `ENOTFOUND console.neon.tech`), and 24 tests in 10 files failed. The other 18 files passed. I ran those 10 files again on a working connection, and all 103 of their tests passed. So all 28 files pass.

7. **Deployed and ready to test (2026-12-17).**
   - **Deploy:** a new Worker's secret can't be set before the Worker exists (step 11 found this), so Claude generated a new random `BETTER_AUTH_SECRET` into a temporary file outside the repo, deployed with `npm run deploy -- --secrets-file <file>` and deleted the file. The value was never shown. The deploy created the `UserState` Durable Object class, listed every binding (including the `ORDER_IMPORTS` queue), and set the Worker as the producer for `learn-mcp-step-12-order-imports` and the consumer of both queues.
   - **Checks:** `/` answers "learn-mcp-step-12 is running", `/mcp` without a token answers 401, and the protected-resource metadata answers 200. Sign-up answered 500 for a few seconds right after the deploy, while the new version spread, then 200 every time with `curl`. (From Node on my machine the first request to any workers.dev address gets an HTML 404, for step 11 too, so I trust `curl` for this check.)
   - **Sample CSV:** `samples/sample-import.csv`, 12 rows in 10 orders, using the demo company's customers and products. Checked with the server's own `planImport`: rows 7 (quantity "two"), 8 (2026-02-30), 9 (a date in 2027) and 12 (price -100) are rejected at once; the other 8 rows go to the queue as 6 orders. In the background, row 10 (customer "Lahore Mega Mart") and row 11 (product "Green Tea 250g") fail. Expected end: 6 rows imported as 4 orders (IMP-001, IMP-002, IMP-003, IMP-010), 6 rows failed.
   - **Queue backlog before testing** (`npx cf queues metrics get <queue-id>`): `order-imports` 0 messages, `order-imports-dlq` 0 messages.
   - **The sign-in database is new**, so I sign up again and connect Claude and ChatGPT. My new companies start empty, so Claude copies the demo sales into each (`npm run db:seed-mine -- <orgId> .secrets.db-prod`) before I import the sample.
   - **Signed up and seeded (2026-12-17):** I signed up again in both clients and each `who_am_i` showed me as admin of my own company: Claude's company `TKhM4oMHmZkleNtQFvkQHKjdhVN1DHv6` and ChatGPT's company `rxGORzD6xtfB9evP2kKqoh6aKJIDjcuo` (both confirmed in the remote D1 with `npx cf d1 query`). Claude copied the demo sales into each: 8 categories, 12 customers, 15 products, 306 orders and 762 order lines.
   - **Claude test (2026-12-17):** pasting the sample CSV, Claude called `bulk_import_orders` and then `get_import_status`, and the import was already finished: 6 of 12 rows in 4 orders (IMP-001, IMP-002, IMP-003, IMP-010), 6 rows failed with the expected reasons (rows 7, 8, 9 and 12 at once; row 10 unknown customer and row 11 unknown product from the consumer). Exactly as planned. Saved as `claude.png`.
   - **ChatGPT test (2026-12-17):** ChatGPT asked permission to use the server first, then `bulk_import_orders` answered "running": 12 rows, 8 rows queued as 6 orders, 4 rejected at once (rows 7, 8, 9, 12), with the import id. A second prompt made it call `get_import_status`, which answered "finished": 6 rows imported, 6 failed, 4 orders, 0 pending, with the same six reasons as in Claude. Saved as `chatgpt.png`.
   - **Queue backlog right after both imports** (`npx cf queues metrics get`): `order-imports` 0 and `order-imports-dlq` 0. The consumer had already taken every message within about a minute, and none reached the dead-letter queue, because unknown customers and products are recorded as failed rows, not retried.

## Useful commands

- `npm run db:migrate:all -- .secrets.db-prod`: apply new Neon migrations (here 0013) to every tenant database on `step-12`.
- `npx cf queues create --queue-name <name>`: create a queue (run by Claude with my OK).
- `npx cf hyperdrive edit <id> --body "$(tr -d '\r\n' < file.json)"`: give an existing Hyperdrive config a new origin password, from a request file that is deleted afterwards.

- `npx cf auth activate bootcamp-2 .` and `npx cf auth whoami`: bind this folder to the second account and check which account `cf` uses.
- `npx cf d1 create --name learn-mcp-step-12-auth --primary-location-hint apac` and `npx cf kv namespaces create --title learn-mcp-step-12-settings`: this step's own D1 database and KV namespace.
- `npm run migrate:local`, then `npm run migrate:remote`: the auth migrations, local first.
- `npm run db:connector-password -- .secrets.db-prod`: a new password for `stockroom_connector` on `step-12` (then every Hyperdrive config on that branch must use it).
- `npx cf hyperdrive create --body "$(tr -d '\r\n' < hyperdrive.json)"` (Git Bash): a Hyperdrive config from a git-ignored request file; on Windows `npx` cuts an argument at a new line, so the file is joined into one line first.
- `npm run deploy -- --secrets-file <file outside the repo>`: the first deploy of a new Worker with its secret.
- `npx cf queues list`, then `npx cf queues metrics get <queue-id>`: how many messages wait in a queue (backlog) and how old the oldest is.
- `npx cf deploy --dry-run`: builds the Worker and lists its bindings without uploading anything.
- `npm run db:migrate:all -- .secrets.db-prod`: bring every tenant database on `step-12` to the latest migration.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C

## Reflection

What I learned: I learned how Cloudflare Queues process large imports in the background using producers, consumers, batches, retries and dead-letter queues. I also learned why idempotency is necessary to prevent duplicate orders and why tenant identity and user permissions must be checked before database writes.
What was hard and how I got past it: Understanding how queue retries, duplicate deliveries and failed rows work together was challenging. I worked through the flow step by step, reviewed the implementation and tested the import and status flow in the MCP clients.
What I will learn next: I will learn Cloudflare Workflows and understand when a multi-step durable workflow is better than a Queue. I will also study how to make long-running jobs reliable, observable and secure.
