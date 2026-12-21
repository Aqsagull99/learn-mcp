# Step 14 notes: Tasks

**Live MCP server:** `https://learn-mcp-step-14.aqsa-gull-dev-ai99-210.workers.dev/mcp` (deployed 2026-12-19)

## This step's own resources

Nothing that the Worker uses is shared with step 13, so step 13 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the second, bootcamp-only account (`cf` profile `bootcamp-2`) | profile bound to this folder on 2026-12-19; `cf auth whoami` shows the account starting `2102326a` |
| Worker | `learn-mcp-step-14` at `https://learn-mcp-step-14.aqsa-gull-dev-ai99-210.workers.dev` | deployed 2026-12-19 (version `bc11e551-58fd-4b99-b09a-0e20d898efab`) |
| Workflow | `learn-mcp-step-14-sales-report` (class `SalesReportWorkflow`, binding `SALES_REPORTS`) | created on deploy 2026-12-19 |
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
   - `test/skills.test.ts` passes 21 of 21 against a temporary test branch in `stockroom-2`, which the run deleted afterwards.
   - Full suite run on 2026-12-21: `npm.cmd test` passed **31 files and 402 tests** in about 35 minutes (each run makes its own Neon test branch and deletes it afterwards).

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

9. **Tests and deploy (2026-12-19, instruction 6).**
   - **Tests that were already there** (instructions 3 and 4):
     - In the cross-tenant suite, `tasks/get`, `tasks/update` and `tasks/cancel` with the other company's report id answer exactly like an unknown id.
     - In `test/report-tasks.test.ts`, cancelling a waiting report terminates its run.
   - **Two new tests in `test/report-tasks.test.ts`, both with a live Workflow run:**
     - **Another company and a live run:** another company's user calls `tasks/get`, `tasks/update` and `tasks/cancel` on a large report whose run is alive and waiting. Each gets the same `-32602` "Task not found" as a random id. The run is not terminated, and the row is still `awaiting_input` with nothing read. The starter can still cancel it, so the refusals were about who asked.
     - **Cancel mid-run:** a 2026 report is cancelled after its first month is read. The run is `terminated` and the row is `cancelled` with the reason. Three seconds later the row is unchanged: no more months and no saved report. `tasks/get` shows `cancelled` with no result.
   - `test/report-tasks.test.ts` and the cross-tenant suite pass: 54 of 54.
   - **Deployed (2026-12-19):**
     - The same way as step 13. Claude generated a new random `BETTER_AUTH_SECRET` into a temporary file outside the repo, deployed with `npm run deploy -- --secrets-file <file>`, and deleted the file. The value was never shown.
     - The deploy used the `bootcamp-2` profile (the second account). It listed the same bindings as the dry run and created the Workflow `learn-mcp-step-14-sales-report`, the queue consumers and the `UserState` Durable Object. Version `bc11e551-58fd-4b99-b09a-0e20d898efab`.
   - **Checks:**
     - `/` answers "learn-mcp-step-14 is running".
     - `/mcp` without a token answers 401.
     - The protected-resource metadata answers 200.
     - `npm run check:sign-up` gives 200 three times.
     - `npx cf workflows list` shows `learn-mcp-step-14-sales-report`.

## Client test plan

This is the plan for starting, watching, cancelling and retrieving a report in each client. Fill in the results as you go.

**Before you start (once per client):**
1. Add the connector: `https://learn-mcp-step-14.aqsa-gull-dev-ai99-210.workers.dev/mcp` (Claude: Settings, Connectors; ChatGPT: Plugins, custom MCP server). It is a new server, so sign up again.
2. Ask `who_am_i`. You should be admin of a new company. Write its id here.
3. Ask Claude Code to seed that company: `npm run db:seed-mine -- <orgId> .secrets.db-prod`. That gives 26 orders in 2025 and 280 in 2026, so a range from 2025-03 has real data.

**Signed up and seeded (2026-12-19):**
- I signed up in both clients, and each `who_am_i` showed me as admin of my own company:
  - Claude's company is `hceJHa9cQJj9EPQEqAaxrlLlpYkxScmD`;
  - ChatGPT's company is `Dhq7gWEl9T7YL1RcV5YL5ax3aeF4COPL`.
- Claude checked both in the remote D1 with `npx cf d1 query <database-id> --sql "..."`. In `cf` the query is `--sql`, not Wrangler's `--command`, and remote is the default.
- Claude copied the demo sales into each with `npm run db:seed-mine -- <orgId> .secrets.db-prod`: 306 orders and 762 order lines.

**What to expect from each client.** The client matrix shows no Tasks support for either client. The step README says Claude has had Tasks since 2026-11-24. So in each client, first note which way it works:
- **With Tasks:** `generate_sales_report` returns a task, the client follows it itself, and an 18-month report shows a form.
- **Without Tasks (the fallback):** you get a `report_id`, the TaskStatus card follows it, and an 18-month report is confirmed with two calls.

| # | Test | Claude (web or Desktop) | ChatGPT | Expected |
|---|---|---|---|---|
| 1 | **Start** a year: "Generate a sales report for 2026" | Pass. Claude chose `start_sales_report`, the fallback, so no task. By the time the card showed, the report was already finished: "Ready · awaiting approval", revenue 3,128,710.00, 280 orders, 3,916 units. | Pass. ChatGPT showed the card "Ready · awaiting approval" with revenue 3,128,710.00, 280 orders and 3,916 units, after working for 13 s. No task was created. The run `bfcb4479…` belongs to ChatGPT's company and read 2026-01 to 2026-12. | The TaskStatus card shows "Building" and a progress bar. With Tasks, the client also shows a running task. |
| 2 | **Watch:** keep the card on screen; ask "how is my report going?" | Partly seen (2026-12-21): the card mounted while the 18-month report was still running and showed "Building" and "0 of 18 months read" (`claude-building.png`). The widget polled every 5 s and the report finished before the first poll, so a moved progress bar was still not seen; the next poll showed "Ready · awaiting approval". | Partly seen (2026-12-21): the card mounted while the report was still running and showed "Building" and "0 of 12 months read" (`chatgpt-building.png`). The widget polls every 5 s, and the 12 months finished before the first poll, so a moved progress bar was still not seen. "How is my report going?" returned the same finished report. | The bar moves one month at a time (now on read 2026-05 …) within about 30 s, then shows revenue, orders, units, the monthly columns, top products and customers, and "Ready · awaiting approval". `get_report_status` says the same. |
| 3 | **Retrieve:** in a new chat, "show my latest sales report" | Pass. A new chat gave the same 2026 report through `get_report_status`. | Pass. A new chat returned the latest report. | `get_report_status` without an id returns your latest report, with the finished report in the card. |
| 4 | **Approve:** "approve that report" | Pass. `approve_report` was called, and the card changed to "Published". Run again on 2026-12-21 (Free account, new connector): I asked Claude to check and approve the 18-month report; after "Allow once" on `get_report_status` and `approve_report`, Claude said "The 18-month report (March 2025 to August 2026) is now approved and published." and the card showed "Published" (`claude-published.png`). | Pass. The card changed to "Published". The run ended `complete` with output `published`. | `approve_report`, then `get_report_status` shows `published`. |
| 5 | **Large report, yes:** "Generate a sales report from 2025-03 for 18 months" | Pass, by the fallback. `generate_sales_report` answered "Needs your OK" for 18 months, 2025-03 to 2026-08, and started nothing. Claude asked me, I said yes, and the second call started it. The result was revenue 2,552,920.00, 229 orders, 3,245 units, with no sales from 2025-03 to 2025-11. The run (`fcd49bcc…`) read 18 months with 1 attempt each and had no "ask for confirmation" step, so the yes came through the two-call fallback, not a Tasks form. Run again on 2026-12-21 (Free account, new connector): the same fallback, report `034a4da0-4631-4268-b814-52dce205522a`, same totals; approved and published (`claude-published.png`). | Pass, by the fallback. The card said "Needs your OK" for 18 months, and ChatGPT drew its own yes-or-no choice. I chose yes, and it called again with `confirmed: true`. The run `e4b9b584…` (ChatGPT's company) read 2025-03 to 2026-08, saved the report, and waits for a decision. Run again on 2026-12-21: I chose yes, submitted the approval decision, allowed `step 14 stockroom` once, and the 18-month card changed to "Published" with revenue 2,552,920.00, 229 orders and 3,245 units (`chatgpt-18-month.png`). | With Tasks: a form states "18 months of orders (2025-03 to 2026-08)", answer yes. Without Tasks: the model states the size and asks; say yes, and it calls again with `confirmed: true`. Then 18 months are read and the card shows 2025-03 to 2026-08. |
| 6 | **Large report, no:** the same request, answer no | Pass (2026-12-21, Free account, new connector). `generate_sales_report` for 2025-03, 18 months answered that it covers 18 months and needs my OK first, so nothing had started. I answered "No, don't generate it." Claude replied "Okay, I won't generate it. Nothing was started." | Pass (2026-12-21). The Generate a sales report card showed "Needs your OK" and ChatGPT asked to confirm the 18-month report. I answered "No, cancel it. Do not generate the report." ChatGPT replied the report was never started and no report was created; the latest report stayed the earlier 2026 one. | With Tasks: cancelled, with "You chose not to run this 18-month report…" and nothing read. Without Tasks: nothing is started at all. |
| 7 | **Cancel:** start another 18-month report, and cancel it while it waits for the form (or while a 2026 report is reading) | No cancel tool (2026-12-21). I started a 2026 report and asked Claude to cancel it. `get_report_status` showed the report had already finished before the request arrived; Claude searched the tools, found no cancel tool, and called `approve_report` with `decision: reject` to end it without publishing ("I cancelled the 2026 report by rejecting it"). A report still running cannot be cancelled from Claude. The Tasks-capable client did cancel a waiting task (`tasks/cancel`, run `85bc1107-da1e-4288-ac37-db0b25dbef16`). | No cancel tool (2026-12-21). Asked "Can you cancel a running sales report?", ChatGPT answered that step 14 has no cancel tool: a running report cannot be cancelled, one awaiting confirmation is stopped by not confirming, and one awaiting approval can be rejected with `approve_report` (`decision: "reject"`). The Tasks-capable client did cancel a waiting task (`tasks/cancel`, run `85bc1107-da1e-4288-ac37-db0b25dbef16`). | Only a client with Tasks can cancel (`tasks/cancel`): the task becomes `cancelled`. Ask Claude Code for `npx cf workflows instances get learn-mcp-step-14-sales-report <id>`; the run should be `terminated`. **Without Tasks there is no way to cancel:** no tool does it. Write down what happened. |
| 8 | **Another company:** in ChatGPT, give Claude's report id: "show sales report <id>" | n/a | Pass. ChatGPT's company asked for Claude's report `fcd49bcc…`. The answer was "No report with this ID that you can see", the same as for a made-up id. Claude's run was still `waiting`, unchanged. Saved as `chatgpt-other-company.png`. | "No report … that you can see", the same as for a made-up id. Nothing of the other company appears. |
| 9 | **Screenshot** of the card with a finished report | `claude.png`: test 5, the size question, then the finished 18-month report. `claude-published.png` (2026-12-21): the published 18-month report, 2025-03 to 2026-08. `claude-building.png` (2026-12-21): an 18-month report while it was running ("Building", 0 of 18 months read). | `chatgpt.png`: test 5's size question, then the published 2026 report. `chatgpt-18-month.png` (2026-12-21): the published 18-month report, 2025-03 to 2026-08. `chatgpt-building.png` (2026-12-21): a 2026 report while it was running ("Building", 0 of 12 months read). | Claude crops a pasted screenshot into the step folder. |

**Tasks support found in testing (2026-12-19):**
- **Claude (claude.ai, web):** Claude did not use the Tasks extension. It took the fallback: `start_sales_report` for a year, and for 18 months `generate_sales_report` with two calls (`needs_confirmation`, then `confirmed: true`). No task handle and no `input_required` form appeared. The same happened again on 2026-12-21 with the connector in a Free account.
- **What the matrix says:** the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) has a blank Tasks cell for Claude, which agrees with this. The step README says Claude has had Tasks since 2026-11-24.
- **What works anyway:** the rest of the server works in Claude, and the TaskStatus card shows each report.
- **ChatGPT:** it did not use Tasks either; the matrix has a blank cell for it too. It took the same fallback, drew its own yes-or-no choice for the two-call confirmation, and showed the TaskStatus card for every report.
- **So in both clients, `tasks/get`, `tasks/update` and `tasks/cancel` were not reached.** The automated tests are what show them working. Without Tasks, no client can cancel a report.

**Afterwards:** ask Claude Code for `npx cf workflows instances list learn-mcp-step-14-sales-report`. Every report above should be there: `complete` for decided ones, `terminated` for the cancelled one, and `running` for one still waiting.

### Tasks-capable client test (2026-12-21)

Claude and ChatGPT did not declare the Tasks extension, so the Tasks methods were checked with a small Tasks-capable client, `scripts/tasks-client.mjs` (from this folder: `npm run tasks:client`, or `node scripts/tasks-client.mjs`). It signs up two throwaway companies on the deployed Worker, connects each over OAuth with PKCE the way the clients do, and declares `io.modelcontextprotocol/tasks` on every request. It prints no token, password or cookie. Set `MCP_URL` to test another origin.

Last run against `https://learn-mcp-step-14.aqsa-gull-dev-ai99-210.workers.dev/mcp` (2026-12-21):

- `server/discover` advertises `io.modelcontextprotocol/tasks`.
- `generate_sales_report` for 2026 returned a task handle (`resultType: "task"`, `status: "working"`). `tasks/get` showed `0 of 12 months read, now on "read 2026-01"`, then `7 of 12 months read, now on "read 2026-08"`, then `completed` with the report awaiting approval.
- An 18-month report (2025-03) moved to `input_required` with the `confirm_size` form. `tasks/update` with accept made it read all 18 months and complete.
- A second 18-month report answered with decline ended `cancelled`, with "You chose not to run this 18-month report…" and nothing read.
- `tasks/cancel` on a waiting 18-month report ended `cancelled` (run id `85bc1107-da1e-4288-ac37-db0b25dbef16`).
- From another company, `tasks/get`, `tasks/update` and `tasks/cancel` on a live waiting task all answered `-32602` "Failed to retrieve task: Task not found", the same as a random id. The task stayed `input_required` until its own starter cancelled it.

The workflow-instance check (`npx cf workflows instances get <id> --workflow-name learn-mcp-step-14-sales-report`) was not rerun from this shell because `cf auth list` was empty here; `test/report-tasks.test.ts` checks the run is `terminated`, and the same command can confirm the deployed run after `npx cf auth login`. Each run leaves two throwaway companies and their reports in the deployed D1 and Neon databases; no existing data is changed.

## Commands I learned

- `npx cf auth activate bootcamp-2 .`: binds a Cloudflare login profile to this folder, so every `cf` command run here uses that account.
- `npx cf d1 create --name <name> --primary-location-hint apac`, `npx cf kv namespaces create --title <name>` and `npx cf queues create --queue-name <name>`: create this step's own D1 database, KV namespace and queues.
- `npm run migrate:local`, then `npm run migrate:remote`: apply the D1 auth migrations to the local copy first, then to the real database.
- `npm run db:migrate:all -- .secrets.db-prod`: brings every tenant database on the branch to the latest Neon migration.
- `npm run db:connector-password -- .secrets.db-prod`: sets a new connector password on the branch. Every Hyperdrive config that uses the branch must then be updated.
- `npx cf hyperdrive create --body <json>`: creates a Hyperdrive config. The body holds the database password, so it is never printed or committed. `"caching": { "disabled": true }` stops one company being served another company's cached rows.
- `npx cf deploy --dry-run`: builds the Worker and lists its bindings without uploading anything.
- `npx vitest run test/<file>.test.ts`: runs one test file, which is much quicker than the full suite while I work on one part.
- `npx cf d1 query <database-id> --sql "..."`: runs SQL on the remote D1. In `cf` the query goes in `--sql`, not Wrangler's `--command`.
- `npx cf workflows instances list --workflow-name <name>` and `npx cf workflows instances get <id> --workflow-name <name>`: list a Workflow's runs, and show one run's steps and attempts.
- `npm run tasks:client` (or `node scripts/tasks-client.mjs`): runs the Tasks-capable client against the deployed Worker and checks `server/discover`, `generate_sales_report`, `tasks/get`, `input_required`, `tasks/update`, `tasks/cancel` and cross-company refusals end to end.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 B, 5 C, 6 A, 7 D, 8 C, 9 D, 10 A, 11 D, 12 C, 13 C, 14 B, 15 B

## Reflection

What I learned: I learned how MCP Tasks work with Cloudflare Workflows. I understood how to start long-running tasks, check their progress, handle user confirmation, cancel tasks and retrieve completed reports securely.
What was hard and how I got past it: The difficult part was connecting MCP Tasks with Cloudflare Workflows and managing task ownership and cancellation. I understood these concepts by studying the implementation, reviewing the tests and checking how authorization protects each task.
What I will learn next: I will learn more about MCP Events, notifications and how servers send updates to clients without continuous polling.
