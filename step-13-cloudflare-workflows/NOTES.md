# Step 13 notes: Cloudflare Workflows

**Live MCP server:** `https://learn-mcp-step-13.aqsa-gull-dev-ai99-210.workers.dev/mcp`

## This step's own resources

Nothing that the Worker uses is shared with step 12, so step 12 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the second, bootcamp-only account (`cf` profile `bootcamp-2`) | profile bound to this folder on 2026-12-18; `cf auth whoami` shows the account starting `2102326a` |
| Worker | `learn-mcp-step-13` at `https://learn-mcp-step-13.aqsa-gull-dev-ai99-210.workers.dev` | deployed 2026-12-18 to the second account (version `09521805`) |
| Workflow | `learn-mcp-step-13-sales-report` (class `SalesReportWorkflow`, binding `SALES_REPORTS`) | created by the deploy on 2026-12-18 |
| D1 (sign-in data) | `learn-mcp-step-13-auth` (id `d1eae085-2c17-4153-ab7c-be3ecb4afd1d`) | created 2026-12-18 in APAC; migrations `0001_auth` and `0002_tenants` applied locally, then remotely |
| KV (settings cache) | `learn-mcp-step-13-settings` (id `d1321adb1fcf4bb5affa16d807024841`) | created 2026-12-18 |
| Queues | `learn-mcp-step-13-order-imports` (id `c941d40f…`), `learn-mcp-step-13-order-imports-dlq` (id `45596af8…`) | created 2026-12-18 by Claude with my OK |
| Neon project | `stockroom-2` (new) | created 2026-12-18 by Claude through the Neon API, at my request: same organization, region `aws-ap-southeast-1` and Postgres 18 as the first project. Its id is in `.secrets.neon-test` (git-ignored); the API key is the same |
| Neon branch | `step-13` in `stockroom-2`, made from the empty default branch (renamed from `main` to `production`, as in the first project), with its own read-write compute | created 2026-12-18; databases `neondb` and `stockroom_acme`, both at migration 0013; new `stockroom_connector` password (no `BYPASSRLS`), owner and connector strings in `.secrets.db-prod`, connector strings for `cf dev` in `.env` (both git-ignored) |
| Hyperdrive | `learn-mcp-step-13-db` (binding `HYPERDRIVE`, id `60dba20e…`), `learn-mcp-step-13-db-acme` (binding `HYPERDRIVE_ACME`, id `0e8b63d6…`) | created 2026-12-18 by Claude with my OK, caching off, `stockroom_connector` on `step-13` of `stockroom-2` (`neondb` and `stockroom_acme`). The request files held the password and are deleted. The second account now holds 6 of its 10 Hyperdrive configs |

### Why a new Neon project

Neon's Free plan allows 10 branches per project. On 2026-12-18 the first project had 9: `production`, then the chain `step-05` to `step-12`. A `step-13` branch would make 10, and every test run needs one more `test-run-<time>` branch, so the tests could not run. No old branch can be deleted, because each is the parent of the next one, and `step-12` is still being graded. So I chose a new free project, `stockroom-2`, for step 13 on: our own migration, connector-password and seed scripts rebuild the database there, and the test branches are made in it too. Steps 5 to 12 are not affected. (The other option, a paid Neon plan, costs money.)

## Build log

1. **Copied step 12 into this folder (2026-12-18).** Copied every file git tracks in step 12 except `README.md`, `NOTES.md` and the screenshots: `src/`, `test/`, `scripts/`, `widgets/`, `migrations/`, `db/migrations/` (0001 to 0013), `evals/`, `policies/`, `samples/`, `cloudflare.config.ts`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, `package.json`, `package-lock.json`, `.gitignore`, `.dev.vars.example` and `TENANCY.md`, plus the git-ignored `.secrets.workers-ai` (same Cloudflare account). Not copied: `node_modules/`, `.cloudflare/`, `dist/`, `.dev.vars`, `.env`, `.secrets.db-prod` and `.secrets.neon-test` (the new Neon project needs new ones). Step 12 was already on the Cloudflare CLI, so no `cf migrate` was needed.
   - Renamed `learn-mcp-step-12` to `learn-mcp-step-13` in `cloudflare.config.ts` (Worker name, `BETTER_AUTH_URL`, both queue names), `package.json`, `package-lock.json`, the server name and `/` message in `src/index.ts`, the queue names in `src/import-consumer.ts`, `src/auth.ts`, `scripts/check-sign-up.mjs`, the migrate script comments, `.dev.vars.example` and `TENANCY.md`. `compatibilityDate` is 2026-12-18 (UTC). Comments that say a feature came in "step 12" were left as they are, because that is still true.
   - Bound the `bootcamp-2` profile to this folder (`npx cf auth activate bootcamp-2 .`) and checked the account with `npx cf auth whoami`.
   - Claude made the D1 database, the KV namespace and the two queues above, and put their ids in `cloudflare.config.ts` and the `migrate:*` scripts. New queue names matter: a queue has only one consumer, so sharing step 12's queues would let step 13 take step 12's import messages.
   - Wrote a fresh `.dev.vars` with a newly generated `BETTER_AUTH_SECRET` (git-ignored).
   - `npm install` and `npm run typecheck` pass.

2. **Made the new Neon project (2026-12-18).** I asked Claude to make it instead of doing it in the console. Claude used the Neon API with the key from `.secrets.neon-test`, without printing the key or any password:
   - created `stockroom-2` (same organization, region and Postgres version as the first project) and wrote its id into `.secrets.neon-test`, so test runs now make their `test-run-<time>` branches there;
   - renamed the default branch `main` to `production` and left it empty, because test branches are made from it and the migrations must run on a fresh branch;
   - created the `step-13` branch from it and the `stockroom_acme` database on that branch;
   - wrote `.secrets.db-prod` with the owner strings (direct host, `sslmode=verify-full`, no `channel_binding`), ran `npm run db:migrate:all -- .secrets.db-prod` (both databases 0001 to 0013) and `npm run db:connector-password -- .secrets.db-prod`, then wrote `.env` for `cf dev` and checked that both connector logins work as `stockroom_connector` without `BYPASSRLS`.
   - Tests: one file (`test/skills.test.ts`) passed 21 of 21 against a test branch in the new project. The first full run was stopped by a 10-minute time limit in Claude's shell before it finished, not by a failure. The second, run in the background, passed **309 of 309 tests in all 28 files** and deleted its test branch. It took about 27 minutes (one file at a time, `maxWorkers: 1`), so I run the full suite in the background from now on.

3. **Made the Hyperdrive configs (2026-12-18).** With my OK, Claude wrote the two git-ignored request files from the connector strings in `.secrets.db-prod` (caching disabled), ran `npx cf hyperdrive create --body ...` for each without printing the password, deleted the files, and put the new ids in `cloudflare.config.ts` in place of step 12's. `npm run typecheck` passes, and `npx cf deploy --dry-run` (uploads nothing) lists all bindings with step 13's own ids: KV, the import queue, D1, both Hyperdrive configs and the step 13 URL. Not deployed yet.
   - I asked whether the Neon API key should be changed after Claude used it. It is the same personal key as before, kept in the git-ignored `.secrets.neon-test`; its value was never printed, so I kept it.

4. **Planned the report Workflow (2026-12-18, plan mode).** Claude read the Cloudflare Workflows docs. In short:
   - **Durable execution:** the job is a list of named steps whose results are saved, so after a crash or redeploy the run carries on after the last finished step. `run()` is replayed, so code outside a step may run more than once, and every database call goes inside a step.
   - **Steps:** the step name is the key of the saved result, so it must never change between runs (no `Date.now()` in it). A step's result must be plain data and at most 1 MiB.
   - **Retries:** a failing step is retried (by default 5 times, starting 10 seconds apart), so each step must give the same result if it runs twice. `NonRetryableError` stops the retries.
   - **`step.sleep`:** pauses the run for a set time, using no CPU.
   - **`step.waitForEvent`:** pauses until `sendEvent` delivers an event of that type to that run. It throws on timeout (24 hours by default).
   - **Free plan limits:** 10 ms of CPU per step (waiting for the database doesn't count), a 1 MiB result per step, and a run's state is kept for 3 days after it ends.

   My decisions:
   - Only the person who started a report and the company's admins can see it.
   - An admin may approve their own report.
   - The approval wait is 3 days, then the report is `expired`.
   - `approve_report` takes `approve` or `reject`.

   The plan:
   - **Report table:** a `sales_reports` table in Neon (migration 0014, row-level security forced). The report lives there, not only in the run's state.
   - **The Workflow's steps:**
     - `check starter`;
     - `read <year>-01` to `read <year>-12`, one page per month: an SQL aggregate that returns small totals with ids only, and records progress;
     - `save report`: re-checks the starter, merges the months and writes the summary, guarded by `where status = 'running'`;
     - `waitForEvent` for `report-decision`, with a 3-day timeout;
     - `publish` or `reject`: right before it, re-checks in D1 that the decider is still an admin and the starter still a member, or refuses with a reason.
   - **The tools:** `start_sales_report` returns the run id at once, `get_report_status` shows progress, the reason if it failed, and a short summary, and `approve_report` is for admins only. The workflow is `learn-mcp-step-13-sales-report`, bound as `SALES_REPORTS`.

5. **Wrote the report Workflow (2026-12-18).**
   - **Migration `db/migrations/0014_sales_reports.sql`:** a `sales_reports` table (company, report id = the run's instance id, who started it, year, status, `months_read`, the `summary` as JSON, the admin who decided, a reason, and timestamps).
     - The table has row-level security enabled and forced, with the usual policy, and no TRUNCATE for anyone.
     - The connector may SELECT and INSERT, and may UPDATE only the status, progress, summary, decision and reason, never who started it or the company.
     - Applied to both databases on `step-13` with `npm run db:migrate:all -- .secrets.db-prod`.
   - **`src/report-shapes.ts`:**
     - the Zod schemas for the run's params, one month's totals and the summary;
     - `mergeMonths`, which adds 12 months in whole cents, so amounts stay exact, and picks the top 5 products and customers with ties broken by id, so the same months always give the same summary;
     - `readStepName`.
   - **`src/sales-report-workflow.ts`:** the `SalesReportWorkflow` class.
     - Steps: `check starter`, then `read 2026-01` to `read 2026-12` (the year read in 12 pages, one per month, each an SQL aggregate in the company's database that returns only ids and numbers), then `save report`.
     - The report then waits as `awaiting_approval`; the wait and publish come in instruction 5.
     - Every step: 3 more tries, 10 s apart and doubling, with a 2-minute timeout.
     - A step that still fails ends the report as `failed`, with a reason that names the step and says to start a new report.
   - **Why each step is idempotent (safe to run twice):**
     - `check starter` only reads.
     - Each `read` step reads the same totals every time, and its only write is `months_read = greatest(months_read, n)`, which gives the same value however often it runs.
     - `save report` merges the saved months (the same input gives the same summary) and writes with `where status = 'running'` on the report's key, so a second run finds the status already moved on and changes nothing. There is one row per report, never a copy.
     - `mark refused` and `mark failed` use the same guard.
   - **Authority at run time:** every step re-reads the starter's membership in D1, so a starter removed part-way stops the report before the next month, with the reason. A run whose envelope names another person or company finds no report of theirs and writes nothing.
   - **Config:** `cloudflare.config.ts` declares `SalesReportWorkflow: exports.workflow({ name: "learn-mcp-step-13-sales-report" })` and binds it as `SALES_REPORTS` with `bindings.workflow({ name, worker: "learn-mcp-step-13", exportName })`. `src/index.ts` exports the class. `npm run typecheck` passes, and `npx cf deploy --dry-run` lists `env.SALES_REPORTS` as a Workflow.
   - **Tests:** a new `test/sales-report.test.ts` (15 tests) starts real runs and watches them with `introspectWorkflowInstance`:
     - the totals match the fixture worked out by hand, for a shared company and for the enterprise company's own database;
     - an empty year still gives a finished report;
     - one failed try of `read 2026-03` is retried and still gives exactly one report;
     - a step that keeps failing is recorded as `failed`, naming the step;
     - a second run for a saved report changes nothing;
     - a starter removed before or during the run means `refused`;
     - another person's or another company's envelope writes nothing;
     - bad params end the run with an error.
   - **Other test suites updated:** `sales_reports` is in the data matrix (now 17 company tables), the run's reads are in the query check, and 0014 is in the isolation test's list.
   - **Result:** these 4 files pass, **41 of 41 tests** in about 7 minutes. The log shows "uncaught exception ... Neon timeout" and "... NonRetryableError": those are the errors the tests cause on purpose (the mocked failing step and the bad params), not failures.

6. **Added `start_sales_report` and `get_report_status` (2026-12-18), in `src/report-tools.ts`.**
   - **`start_sales_report({ year? })`:**
     - Any member can start a report. The year defaults to the current UTC year, and a year that hasn't started is refused.
     - Order of work: the write rate limit; then, in one `forTenant` transaction, a check that the person has fewer than 3 reports running and the insert of the `running` row; then `env.SALES_REPORTS.create({ id: reportId, params: { envelope: envelopeOf(ctx), reportId, year } })`.
     - It answers at once with the `report_id`, while the Workflow builds the report in the background.
     - If the run can't be created, the row is marked `failed` with a reason.
     - Annotations: not read-only, not destructive (it only adds), not idempotent (two calls start two reports), not open-world.
   - **`get_report_status({ report_id? })`:**
     - It reads the report's row in a read-only `forTenant` transaction. The SQL lets the caller see a report only if they started it or are an admin, with the role read from D1 on this request. With no id, it shows the caller's own latest report.
     - An unknown id, another company's report, and another member's report all get the same "No report … that you can see" answer.
     - It returns the status, `current_step` (for example `read 2026-03`, then `save report`, then `wait for decision`), `months_read`, `error` with a `next_step`, and the summary once saved. The text gives the revenue, the best month and the top products and customers.
     - While the row says `running`, it also asks the run itself (`env.SALES_REPORTS.get(id).status()`), so a run that errored without updating the row shows as stopped, with what to do next. It only does this after the row proved the report is in the caller's company.
     - Annotations: read-only.
   - **Tenancy:** the Workflow's params are the step 7 tenant envelope (ids only). Every step and every tool query goes through the tenant router (`resolveBackgroundTenant` and `forTenant`), and every report query filters by `org_id = $1` itself.
   - **Tests:**
     - A new `test/report-tools.test.ts`:
       - the tool answers with an id and the run, watched with `introspectWorkflow`, builds the report the status tool then shows;
       - the default year, and a future year refused;
       - the 4th running report refused;
       - an extra `org_id` argument refused;
       - running and failed states with their next step;
       - the latest report;
       - an admin sees a member's report but another member doesn't (the same answer as an unknown id);
       - an admin's "latest" is their own;
       - another company's id is not found;
       - an errored run is shown as stopped;
       - a bad id is refused;
       - the annotations.
     - Both tools were added to the data matrix, the cross-tenant suite (the other company's report, by id, reads like an unknown id), the tenant-context suite and the rate-limit suite.
     - The report queries are in the query check, with a report seeded in another company so a missing filter would show.
   - **Result:** the 6 changed test files passed 60 of 61 tests at first. The errored-run test failed because it asked for the run's status after the test watcher was disposed, and disposing clears the run's local state. With the status read before the watcher is disposed, that test passes, and `tsc` passes.

7. **Added the approval wait, the publish step and `approve_report` (2026-12-18).**
   - **Wait.** After "save report", the run calls `step.waitForEvent("wait for decision", { type: "report-decision", timeout: "3 days" })`. Three days covers a weekend, and the Free plan keeps a finished run's state for 3 days anyway. If no decision comes, the wait throws, and the step "mark expired" ends the report `expired` with a reason.
   - **What happens to the instance while it waits:**
     - Its status is `waiting`. It uses no CPU and holds no memory: the Worker isn't running, and only the saved results of the finished steps are kept.
     - It doesn't count toward the 100 concurrent-instance limit of the Free plan, and it survives a redeploy.
     - When `approve_report` calls `instance.sendEvent(...)`, Cloudflare wakes the run. `run()` replays from the top, every finished step hands back its saved result without touching Neon, and the wait returns the event's payload.
     - An event sent before the run reaches the wait is kept until it does.
   - **`approve_report({ report_id, decision })`:**
     - It is for admins only, with the role read from D1 on this request (the step 4 role).
     - It checks that the report is in the caller's company and is `awaiting_approval`. A running or already decided report is refused with a clear message.
     - It sends the event with `{ decidedBy, decision, requestId }`, all taken from the verified context and none from input.
     - If the run isn't waiting any more, it says so.
     - Annotations: not read-only, not destructive, idempotent (once decided, a repeat is refused and changes nothing), not open-world.
   - **The publish step re-checks authority.** The run checks the payload with Zod. Then the "publish" (or "reject") step, right before writing, reads from D1 that the approver is still an admin of the company and, to publish, that the starter is still a member.
     - If either right is gone, the report ends `refused` with a clear reason (`DECIDER_NOT_ADMIN` or `STARTER_GONE_BEFORE_PUBLISH`), and nothing is published.
     - Otherwise it sets `published` or `rejected`, with `decided_by` and `decided_at`, guarded by `where status = 'awaiting_approval'`, so a retry changes nothing.
     - `END_REPORT_SQL` now also ends a waiting report (for "expired"), but never a decided one.
   - **Tests:**
     - In `test/sales-report.test.ts` (the Workflow), using `mockEvent` and `forceEventTimeout`:
       - approve leads to `published`, with `decided_by`;
       - self-approval;
       - reject leads to `rejected`;
       - a timeout leads to `expired`;
       - a decision from a plain member is refused;
       - an invalid decision event is refused;
       - **the approver demoted between approval and publish leads to refused**;
       - the starter removed before publish leads to refused;
       - an admin can still reject the report of someone who left.
     - In `test/report-tools.test.ts`:
       - the full flow through the tools (start, wait, approve, published);
       - a member is refused;
       - a report that is still running, or already expired, is refused;
       - another company's report reads like an unknown id;
       - a run that isn't waiting;
       - a demotion between approval and publish, through the tools;
       - the annotations.
     - `approve_report` was added to the data matrix, the cross-tenant suite (it must refuse the other company's report), the tenant-context suite, the rate-limit suite and the query check (`DECIDE_REPORT_SQL`).
   - **Result:**
     - The first full run broke when the internet dropped (`ENOTFOUND console.neon.tech`). It still showed two real problems: the word "tier" in a `report-tools.ts` comment (the architecture check forbids it in tool files), and Workflow tests that need more than 30 seconds, because a whole run (12 months), plus a 10-second retry delay, plus the wait and publish, is longer than that.
     - With both fixed (those tests now get 90 seconds), the full suite gave **351 of 353**. The last 2 were also timeouts, so they got 90 seconds too, and `test/sales-report.test.ts` then passed **24 of 24**.
     - So all 353 tests pass. The full suite takes about 32 minutes.

8. **Deployed (2026-12-18).**
   - **Deploy:** as in step 12, Claude generated a new random `BETTER_AUTH_SECRET` into a temporary file outside the repo, deployed with `npm run deploy -- --secrets-file <file>` and deleted the file. The value was never shown.
   - The deploy listed every binding, including `env.SALES_REPORTS` as a Workflow, and created the Workflow `learn-mcp-step-13-sales-report`.
   - **Checks:**
     - `/` answers "learn-mcp-step-13 is running".
     - `/mcp` without a token answers 401.
     - The protected-resource metadata answers 200.
     - `npm run check:sign-up` gives 200 three times.
     - `npx cf workflows list` shows the Workflow with no instances yet.
   - **Demo data:** the `step-13` branch holds the demo company's sales, 26 orders in 2025 and 280 in 2026, so I test with the year 2026.
   - **Signed up and seeded (2026-12-18):**
     - I signed up again in both clients, and each `who_am_i` showed me as admin of my own company: Claude's company `NkWLZl0g7tr0PpXwHsmkwVp4A1hzEavs` and ChatGPT's company `FAAdP8CiLf4XtjDcTtKXKRdQ613kVBip`. Both were confirmed in the remote D1 with `npx cf d1 query`.
     - Claude copied the demo sales into each (`npm run db:seed-mine -- <orgId> .secrets.db-prod`): 306 orders and 762 order lines.
   - **Tested in Claude (2026-12-18):**
     - I started two 2026 reports (`af7950d8…` and `45cfb3f2…`), then asked Claude to approve the first and reject the second.
     - The first was `published` and the second `rejected`. The summary showed revenue 3,128,710.00 from 280 orders and 3,916 units, the best month August, and the top products and customers. Saved as `claude.png`.
     - `npx cf workflows instances get` showed each run with:
       - `check starter`, `read 2026-01` to `read 2026-12` and `save report`, each with 1 attempt (no step failed, so none was retried);
       - `wait for decision` (a waitForEvent with no attempts);
       - then `publish` or `reject`.
       Both ended `complete`, with output `published` or `rejected`.
     - While a run waited, `instances list` still showed it as `running`. The steps list shows the wait.
   - **Tested in ChatGPT (2026-12-18):**
     - I started a 2026 report (`681ea00e…`) and checked it until it showed `wait for decision`, 12 of 12 months and "Awaiting approval", with the same figures as in Claude.
     - Then I approved it, and it was `published`. Saved as `chatgpt.png`.
     - `npx cf workflows instances get` shows the run `complete` with output `published`: 16 entries (the 15 steps and the wait), every step on its first attempt, and `publish` last.

## Commands I learned

- `npx cf workflows list`: the account's Workflows, with how many instances are queued, running, waiting, complete or errored.
- `npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report`: every run of the report Workflow and its status. The instance id is the report id.
- `npx cf workflows instances get <report_id> --workflow-name learn-mcp-step-13-sales-report`: one run's status, its steps with their attempts and outputs, and its error, if any. `--simple true` leaves out the steps.
- `npx vitest run test/sales-report.test.ts -t "retries a step"`: proves that a failed step is retried (`mockStepError` makes "read 2026-03" fail once).

- `npx cf auth activate <profile> .`: bind a Cloudflare login profile to this folder, so every `cf` command here uses that account.
- `npx cf d1 create --name <name> --primary-location-hint apac`, `npx cf kv namespaces create --title <name>` and `npx cf queues create --queue-name <name>`: this step's own D1 database, KV namespace and queues.
- The Neon API (`https://console.neon.tech/api/v2`): `POST /projects` makes a project (it needs the organization id), `POST /projects/<id>/branches` a branch with its compute, `POST .../branches/<id>/databases` a database, and `GET .../connection_uri` a connection string.
- `npm run migrate:local`, then `npm run migrate:remote`: apply the D1 sign-in migrations, first to the local copy, then to the real database.

## Practice questions

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C, 11 C, 12 A, 13 D, 14 B, 15 D

## Reflection

What I learned: I learned how Cloudflare Workflows provide durable execution through named steps, saved results, retries and event-based waiting. I also learned to make Workflow steps idempotent, pass a trusted tenant envelope, enforce tenant isolation, and re-check user permissions before publishing important results.
What was hard and how I got past it: The challenging part was coordinating twelve monthly report steps, retries, approval events and tenant security. The full test suite also needed longer timeouts, and the Neon Free plan's branch limit required a separate Neon project. I addressed these issues by adjusting test timeouts, creating isolated resources for Step 13, and running the tests again. The notes record that all 353 tests passed.
What I will learn next: I will learn MCP Tasks in Step 14, which are backed by the Step 13 Workflow, and understand how task-based execution differs from Queues and Workflows. I also want to improve my understanding of long-running job reliability, idempotency, retries and failure recovery.
