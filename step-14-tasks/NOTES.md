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

5. **Read the Tasks docs and planned (2026-12-19, plan mode).** Claude read the MCP Tasks overview, the extension's spec (2026-07-28) and the client support matrix. In short:
   - **Lifecycle:** the client calls a tool as usual, declaring `io.modelcontextprotocol/tasks` in its capabilities. The server may answer at once with a task (`resultType: "task"`, a `taskId`, `ttlMs` and `pollIntervalMs`). The client then polls `tasks/get`.
   - **Statuses:** `working`, `input_required`, `completed`, `failed` and `cancelled`. The last three never change.
   - **Result:** the result comes inside `tasks/get` once the task is `completed`. There is no `tasks/result` and no `tasks/list`. A tool whose work ended badly is still `completed`, with `isError`; `failed` is only for protocol errors.
   - **Input and cancel:** `input_required` carries `inputRequests` (an elicitation form, say), answered with `tasks/update`. `tasks/cancel` stops a task.
   - **Ownership:** every task call must check who is asking.
   - **Client support (checked 2026-12-19):**
     - The client matrix shows no Tasks support for Claude (web, Desktop, Code) or ChatGPT.
     - The step README says Anthropic made Tasks generally available in Claude on 2026-11-24.
     - I will check again when I test in each client.
   - **SDK:** `@modelcontextprotocol/server` 2.4.0 has no runtime for Tasks, so the server side is written by hand. It follows the pattern the SDK's Skills extension uses: a capability, and one handler per method.
   - **My decision:** a saved report that is waiting for an admin's approval is a `completed` task, whose result is the report. Approving it stays with `approve_report`.

6. **Turned the Workflow into a task (2026-12-19, instruction 3).**
   - **Spike first:** a throwaway test (deleted afterwards) checked three things on SDK 2.4.0. A `tasks/get` handler is accepted. A tool may answer with `resultType: "task"`; the SDK only adds an empty `content`. The client's capabilities are in `ctx.mcpReq.envelope`.
   - **`src/report-tools.ts`:** the start and read logic moved into `startReport()`, `startedResult()`, `readReport()` and `reportResult()`. `start_sales_report` and `get_report_status` behave exactly as before; the step 13 tests still pass 20 of 20.
   - **New `src/report-tasks.ts`:**
     - It declares the Tasks extension.
     - It adds `generate_sales_report`, which gives a Tasks client a task handle and any other client the same answer as `start_sales_report`.
     - It adds a `tasks/get` handler.
     - A task id is the `report_id`, which is also the Workflow run's id. The `sales_reports` row is the source of truth, so any copy of the Worker can answer.
     - `taskFromReport()` maps each report status to a task status.
     - Another company's task, another member's task and an unknown id all get the same "Task not found" (`-32602`). A client without the extension gets `-32021`.
   - **Migration `0015_report_tasks.sql`:**
     - adds an `updated_at` column, kept by a trigger, for the task's `lastUpdatedAt`;
     - allows the statuses `awaiting_input` and `cancelled`, for instruction 4;
     - requires a reason for a cancelled report too.

     I applied it to both databases on the `step-14` branch with `npm run db:migrate:all -- .secrets.db-prod`.
   - **Tests:**
     - New `test/report-tasks.test.ts`: 18 of 18 pass.
     - `generate_sales_report` was added to the data matrix and the cross-tenant suite, and a new cross-tenant test proves `tasks/get` refuses the other company's report: 32 of 32 pass.
     - `TENANCY.md` has a row for the task methods.
   - **Full suite:** the first run (about 28 minutes) passed 369 of 373. Four tests failed, and none of them found a bug in the new code:
     - Three tests keep complete lists, which now needed the new tool or the new migration:
       - `test/rate-limit.test.ts` lists every write tool;
       - `test/tenancy/tenant-context.test.ts` lists every tool's input;
       - `test/isolation.test.ts` lists every migration.

       I added `generate_sales_report` and `0015_report_tasks.sql` to them.
     - Step 13's whole-run test in `test/report-tools.test.ts` took 31 seconds under the full suite's load, past the 30-second default. It now gets 90 seconds, like the other whole-run tests.

     After the fixes, those four files pass 43 of 43.
   - `npx cf deploy --dry-run` lists the same bindings as before. Not deployed yet.
   - **Pre-existing log noise:** test runs print "Engine was never started" and "instance.not_found" warnings. They come from the local Workflows engine when a test looks up a report that has no run. The unchanged step 13 tests print them too.

7. **Progress, cancelling and confirming a large report (2026-12-19, instruction 4).**
   - **Design choice (made by Claude, for me to review):** a "report over more than a year" needs a range, so reports now take `from` (a month like `2025-03`) and `months` (1 to 24, default 12) instead of only `year`. `year` alone still gives a calendar year, as in step 13. A report longer than 12 months asks its starter to confirm the size.
   - **Migration `0016_report_ranges.sql`:**
     - adds `from_month` and `months_total`, with step 13's rows backfilled to January and 12 months;
     - changes the `months_read` check to count up to the report's own length;
     - adds `confirmed_by` and `confirmed_at`, recording who confirmed and when.

     I applied it to both databases on the `step-14` branch.
   - **Progress:** each read step saves `months_read`. `tasks/get` shows it as "7 of 18 months read, now on read 2025-10".
   - **Cancelling (`tasks/cancel`):** the starter or an admin of the company may cancel.
     1. It marks the row `cancelled`, with a reason, and only while the report is still in progress.
     2. Then it terminates the Workflow run. Every write of the run has `where status = 'running'`, so a run caught between steps changes nothing after that.
     3. A finished task stays as it is.

     The answer is an empty acknowledgement, as the spec says.
   - **The result:** a completed task's `result` is the saved report, the same answer `get_report_status` gives.
   - **Confirming a large report:**
     1. The run's "ask for confirmation" step sets the row to `awaiting_input`. Then the run waits with `step.waitForEvent` for up to 1 day.
     2. `tasks/get` shows `input_required` with an elicitation form. The form states the size ("18 months of orders, 2025-03 to 2026-08") and has one yes-or-no field.
     3. `tasks/update` is accepted only from the starter. It builds the answer from the request's verified company and user, never from what the client typed, and sends it to the run.
     4. The run checks the answer's company and user against its own envelope, and checks in D1 that the starter is still a member right now. A yes sets the row back to `running`. A no, a wrong answerer or a removed starter cancels the report with a clear reason, and nothing is read.
     5. No answer within a day: the report expires. If the starter was removed in that time, it is cancelled instead, with the removal reason.
   - **Fallback without Tasks:** for a report over 12 months, `start_sales_report` and `generate_sales_report` first answer `needs_confirmation`, state the size and start nothing. The same call with `confirmed: true` starts it. A Tasks client ignores `confirmed`, so the person answers the form themselves.
   - **Something I learned the hard way:** the SDK takes `inputResponses` out of a request's params, because 2026-07-28 reserves that name, and hands it to the handler as `req.mcpReq.inputResponses`. Until the handler read it from there, every answer was silently ignored and the run waited forever.
   - **Tests:**
     - The Workflow (`test/sales-report.test.ts`): 9 new tests cover a short range, confirm, decline, a wrong person, a wrong company, a starter removed while waiting (even when their yes arrives), the timeout and the two-call case.
     - Tasks (`test/report-tasks.test.ts`): 30 of 30 pass. They cover `input_required` with the form; an admin's answer refused; the starter's yes reading all 18 months; a no; a removed starter's answer refused; cancelling, with the run terminated; cancelling twice; and the two-call fallback.
     - Cross-tenant: `tasks/update` and `tasks/cancel` on the other company's task answer exactly like an unknown id, and the task doesn't change.
     - The test seeds now set `from_month`; the migration list and the query check list the new SQL.
   - **Full suite (about 35 minutes):** 394 of 396 passed. The two failures were step 13 whole-run tests in `test/sales-report.test.ts` that passed 30 seconds under the suite's load, the same problem as in item 6. I gave them 90 seconds, and both pass.
   - `npx cf deploy --dry-run` lists the same bindings as before. Not deployed yet.
8. **The TaskStatus widget (2026-12-19, instruction 5).**
   - **New widget `widgets/task-status/`** (React, built into one 455 KB HTML file like the other widgets). It shows one sales report:
     - while the report is built: a progress bar of months read out of the report's length, and the step it is on;
     - while a large report waits for its starter's OK: the size, and that nothing is read until then;
     - once it is saved: revenue, orders and units, a column per month, and the top products and customers;
     - when it stopped (cancelled, expired, failed and so on): the reason, and what to do next.
   - **Which tools show it:** `start_sales_report`, `generate_sales_report` and `get_report_status`, through `_meta.ui.resourceUri` set with `registerAppTool`. `get_report_status`'s description now starts with "Shows a sales report card".
   - **How it follows a report:** every 5 seconds, the same interval the server gives Tasks clients, it calls `get_report_status` with the report id through the host (`app.callServerTool`). The host sends that call with the user's own token, so the server checks the company again. Each answer schedules the next check, so slow answers never pile up. It stops when the report is ready or has stopped, skips checks while the chat is hidden, and gives up after 30 minutes with a "Check again" button.
   - **No cancel button:** an MCP App can call tools, but not `tasks/cancel`, so cancelling stays with the client (or the model).
   - **Shapes for the widget:** the result shapes of the report tools moved to a new `src/report-status-shapes.ts`, which imports only Zod (like `src/order-shapes.ts`). The widget imports their types without pulling server code into the browser, and the tools use the same schemas as their output schemas.
   - **Tests (`test/widgets.test.ts`, 21 of 21):**
     - the six tools that show a widget, and which widget each shows;
     - the widget calls only `get_report_status`, and names no server of ours or Neon's;
     - the output schemas the widget relies on;
     - polling `get_report_status` returns the caller's own report, and another company's user gets "no report".

     A test that rendered the widget's React code was not added, because no step has one. It has to be checked by eye in Claude after deploying.
   - **Full suite (about 33 minutes):** 381 passed, 12 failed and 7 were skipped. None of the 12 failures were in report or widget tests. They were in draft orders, the connector role, imports, the rate limit and the query check, and every one was a lost connection to Neon ("cannot connect", "Connection terminated", "the database didn't answer"). The five files involved were run again on their own (the query check never loaded the first time): 40 of 40 pass.
   - `npx cf deploy --dry-run` lists the same bindings as before. Not deployed yet.

## Commands I learned

- `npx cf auth activate bootcamp-2 .`: binds a Cloudflare login profile to this folder, so every `cf` command run here uses that account.
- `npx cf d1 create --name <name> --primary-location-hint apac`, `npx cf kv namespaces create --title <name>` and `npx cf queues create --queue-name <name>`: create this step's own D1 database, KV namespace and queues.
- `npm run migrate:local`, then `npm run migrate:remote`: apply the D1 auth migrations to the local copy first, then to the real database.
- `npm run db:migrate:all -- .secrets.db-prod`: brings every tenant database on the branch to the latest Neon migration.
- `npm run db:connector-password -- .secrets.db-prod`: sets a new connector password on the branch. Every Hyperdrive config that uses the branch must then be updated.
- `npx cf hyperdrive create --body <json>`: creates a Hyperdrive config. The body holds the database password, so it is never printed or committed. `"caching": { "disabled": true }` stops one company being served another company's cached rows.
- `npx cf deploy --dry-run`: builds the Worker and lists its bindings without uploading anything.
- `npx vitest run test/<file>.test.ts`: runs one test file, which is much quicker than the full suite while I work on one part.
