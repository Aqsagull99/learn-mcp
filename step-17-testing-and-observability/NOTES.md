# Step 17 notes: Testing, evals and observability

**Live MCP server:** `https://learn-mcp-step-17.aqsabravegirl3.workers.dev/mcp` (not deployed yet)

Route: On my own
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

## My decisions

## This step's own resources

Nothing that the Worker uses is shared with step 16, so step 16 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the third account (`cf` profile `bootcamp-3`) | profile bound to this folder 2027-01-01 |
| D1 (sign-in data) | `learn-mcp-step-17-auth` (id `52c3707d-5c9f-4bec-8721-b38c1ab2f38b`) | created 2027-01-01 in APAC; both auth migrations applied locally and remotely |
| KV (settings cache) | `learn-mcp-step-17-settings` (id `c96e63ea3d6f427dad995a32994cbb30`) | created 2027-01-01 |
| Queues | `learn-mcp-step-17-order-imports`, `learn-mcp-step-17-events`, and a `-dlq` for each | created 2027-01-01 |
| Neon branch | `step-17` in `stockroom-2`, made from `step-16` | created 2027-01-01; `neondb` and `stockroom_acme` both at migration 0017; its own connector password |
| Hyperdrive | `learn-mcp-step-17-db` (id `e51af70d5acb41709d925d8d728c7837`), `learn-mcp-step-17-db-acme` (id `65fb99a81d3a435f8953b34cf4b4fc3f`) | created 2027-01-01, caching off. The account now holds 4 of its 10 configs |

## Build log

1. **Copied step 16 into this folder (2027-01-01).**
   - **Copied:** every file Git tracked in step 16 except `README.md`, `NOTES.md` and the screenshots, plus the git-ignored `.secrets.neon-test` and `.secrets.workers-ai`.
   - **Made new:** `.dev.vars`, `.env` and `.secrets.db-prod`, and `scripts/create-hyperdrive.mjs`, because quoting JSON on the Windows command line kept failing. I ran it in my own terminal, so the password never entered the chat.
   - **`compatibilityDate`** stays 2026-12-21: the installed `workerd` refused 2027-01-01.
   - **Checks:** `npm run typecheck` passes. All 504 tests in 38 files pass, run in 6 parts. The run was stopped once for low memory, and one part first failed with a database login timeout before any test ran; it passed when rerun. `npm run deploy -- --dry-run` lists only step 17 resources. Not deployed yet.

2. **Planned the testing (2027-01-01).** The server has 28 tools, 4 widgets and no prompts.

   | Kind | What only it catches |
   | --- | --- |
   | Unit test | A mistake inside one function, such as adding months in cents |
   | Integration test, over MCP | A wrong answer, a missing permission or another company's data from the whole server |
   | Eval | The model picking the wrong tool, or guessing when the server has no data |

   **Gaps found in the 504 tests from step 16:** no check that the tools' totals agree with each other, no test of the sign-in pages, no tool-choice evals, no traces, no architecture check, no CI, and widgets never opened in a real browser.

3. **Added tests for two of the gaps (2027-01-01).**
   - **`test/totals-agree.test.ts`:** the summary, the business question and the yearly report must give the same total for 2025, and match a hand count. It has orders on the days at both edges of the year, and another company's order that must not count.
   - **`test/pages.test.ts`:** no other site can show the sign-in pages inside its own, and text from outside never becomes markup.
   - **Broken on purpose, then restored:** with `<` changed to `<=` in the report's date filter, the report gave 1500.10 instead of 700.10. With two protections removed from the pages, those tests failed too: 6 of the 10 in all.
   - **Whole suite:** 513 of 514 passed, run in 6 parts. One test in `report-tools.test.ts` passed its 30-second limit while building a whole report. That file passed 20 of 20 when rerun alone, so I gave this test the 90 seconds its neighbours that build a whole report already have. What it checks did not change.

4. **Wrote the eval set (2027-01-01).** 30 questions in `evals/tool-choice.json`, and `npm run evals` for the automated run.
   - **No Claude API credits**, so the automated run has never been made: all 30 questions go through claude.ai and ChatGPT by hand, in `evals/results.md`.
   - **Four questions have no answer in our data** (delivery, customer satisfaction, stock, profit). The app must say so and never guess.
   - **Checks:** `test/evals.test.ts` (5 tests) passes: every expected tool, argument and widget exists, and the grader fails wrong answers.
   - **Overlap:** `start_sales_report` and `generate_sales_report` build the same report. I keep both for now, and decide again with the results.
