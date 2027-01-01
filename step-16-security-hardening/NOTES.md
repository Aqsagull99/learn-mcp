# Step 16 notes: Security hardening

**Live MCP server:** `https://learn-mcp-step-16.aqsabravegirl3.workers.dev/mcp` (deployed 2026-12-31)

Route: On my own
Hours: in class 12 · at home 7 · total 19

## This step's own resources

Nothing that the Worker uses is shared with step 15, so step 15 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the third account (`cf` profile `bootcamp-3`, account starts `fd395d60`) | profile bound to this folder 2026-12-30; steps 11 to 15 stay on `bootcamp-2`, whose 10 free Hyperdrive configs are all used |
| Worker, Workflow, Durable Object, cron | `learn-mcp-step-16`, `learn-mcp-step-16-sales-report`, `UserState`, `*/5 * * * *` | created by the first deploy, 2026-12-31 |
| D1 (sign-in data) | `learn-mcp-step-16-auth` (id `91a0c50f-9c37-4566-9fd3-dc5db9e74e76`) | created 2026-12-30 in APAC; both auth migrations applied locally, then remotely |
| KV (settings cache) | `learn-mcp-step-16-settings` (id `72398e39145d4d098f4d649e3c1a5c1b`) | created 2026-12-30 |
| Queues | `learn-mcp-step-16-order-imports`, `learn-mcp-step-16-events`, and a `-dlq` for each | created 2026-12-30 |
| Neon branch | `step-16` in `stockroom-2`, made from `step-15` | created 2026-12-30; `neondb` and `stockroom_acme` both at migration 0017; its own connector password |
| Hyperdrive | `learn-mcp-step-16-db` (id `92d3f8074b9c4543a8b01fb18b5527d9`), `learn-mcp-step-16-db-acme` (id `7707c46571fe4d75bc36391138bca99b`) | created 2026-12-30, caching off, on the `step-16` branch. The account now holds 2 of its 10 configs |

## Build log

1. **Copied step 15 into this folder (2026-12-30).**
   - **Copied:** every file Git tracked in step 15 except `README.md`, `NOTES.md` and the screenshots, plus the git-ignored `.secrets.neon-test` and `.secrets.workers-ai` (still the second account's Workers AI token, used only by the local embedding scripts).
   - **Made new:** `.dev.vars` (new `BETTER_AUTH_SECRET`), `.env` and `.secrets.db-prod`.
   - **Renamed:** `learn-mcp-step-15` became `learn-mcp-step-16` everywhere, and `BETTER_AUTH_URL` uses the new account's address. Comments that say a feature came in step 15 stay, because that is still true.
   - **`compatibilityDate`** stays 2026-12-21: the installed `workerd` refused 2026-12-30.
   - **Hyperdrive:** I ran the two create commands in my own terminal, so the password never entered the chat, and the request files are deleted. The guide's `npx cf ... --body` form failed on Windows with "Invalid JSON", so I called `node node_modules/cf/bin/cf` from PowerShell with the quotes escaped.
   - **Checks:** `npm run typecheck` passes. The full suite, run as two parallel halves (`npx vitest run --shard=1/2` and `--shard=2/2`), passes 426 of 426 tests in 33 files. `npm run deploy -- --dry-run` exits 0 and lists only step 16 resources. Not deployed yet.

2. **Wrote the threat model (2026-12-30).** `SECURITY.md` lists the assets, attackers, entry points and 15 ranked risks (6 high, 6 medium, 3 low), found by reading the code against the MCP security pages. No code changed, and every risk is still open: the fixes come in instructions 3 to 6 and the tests in 7.

3. **Tokens and scopes (2026-12-30).** Risks 3 and 9 in `SECURITY.md`. Every token is checked for issuer, audience (only this `/mcp`) and expiry, and is removed from the request before any tool can see it. Four scopes (`stockroom:read`, `write`, `admin`, `webhooks`) are defined in `src/scopes.ts`; every tool declares one with `requireScopes`, and a small addition covers `tasks/*` and `events/*`, which aren't tools. Missing or bad token: 401. Missing scope: 403 `insufficient_scope`, naming the scope. `requireScopes` reads only the token, so the admin check against the database stays. The consent page now shows where the code will be sent and what the app may do. Known limit: the first sign-in asks for all four scopes.

4. **Confirmations (2026-12-31).** Risk 1 in `SECURITY.md`. Nine tools that destroy, replace or permanently record something now ask a person first, through `confirm()` in `src/confirm.ts`. The first call changes nothing.
   - **Two ways:** a client that can show forms gets one, and the user types the word it names. Any other client gets a summary and a `confirmation_token` to send back. The order form does the same with a Confirm order button.
   - **What the seal is tied to:** company, user, connected app, way of asking, tool, arguments, and the message the user saw. It expires after 5 minutes and works once.
   - **New secret:** `CONFIRMATION_SECRET`, to be set before the first deploy.
   - **Known limit:** without forms the model holds the token, so a fooled model could send it back without asking.
   - **Checks:** `npm run typecheck` passes, and all 465 tests in 35 files pass, run in parts because two halves at once ran this 8 GB laptop out of memory. That run found one mistake, a new query missing from `test/query-check.test.ts`, now fixed and rerun. With the company, user and used-once checks removed on purpose, 5 of the refusal tests failed, as they should.
   - **Not checked yet:** the form and the Confirm order button in a real chat app, until the deploy.

5. **Validation, authority at run time and untrusted text (2026-12-31).** Risks 2, 4, 8, 10, 11, 14 and 15 in `SECURITY.md`.
   - **Validation:** dates must exist (2026-02-30 used to pass) and lie in 2000 to 2100, currencies must be in use, and invisible characters are refused. A webhook must be a host name, never an IP address.
   - **Authority:** the import re-checks the person before each order, webhook delivery before each send, and an invitation's sender when it is accepted. The report Workflow already re-checked before each step that matters, so it didn't change. The cron sweep has its own identity and may run only two queries.
   - **Untrusted text:** `src/untrusted.ts` marks results that carry stored text as data. `invite_member`, first-time settings, a first playbook and a new policy now ask for confirmation too, because an injected instruction could have used them.
   - **Proof:** `test/untrusted.test.ts` plays a model that obeys every injected instruction with an admin's token, and nothing is written.
   - **Checks:** `npm run typecheck` passes, and all 485 tests in 36 files pass, run in parts. With four of the new checks removed on purpose, their 6 tests failed, as they should.

6. **Secrets, limits and the audit log (2026-12-31).** Risks 5, 6, 7, 12 and 13 in `SECURITY.md`.
   - **Found and fixed:** the MCP SDK sent the raw text of unexpected errors to the user (`src/safe-errors.ts`), Better Auth's logger could write emails, and ten log lines kept raw error text. Now only `src/log.ts` writes logs, with codes instead of messages.
   - **Secret search:** the real values from every step's local secret files appear in no file and nowhere in the Git history.
   - **Rotation:** `SECURITY.md` section 10 covers every secret. A test proved one order that matters: after a new `BETTER_AUTH_SECRET`, the old signing key must be deleted, or no one can get a token.
   - **Limits:** 120 MCP requests a minute per person, at first through Cloudflare's rate limiting binding, beside the 20 writes. Item 7 replaced it. At most 5 live webhook subscriptions per person.
   - **Audit log:** one line per request in Workers Logs: time, company, user, app, tool, result, duration and request id. No arguments or answers.
   - **Checks:** `npm run typecheck` passes, and all 500 tests in 38 files pass, run in parts. With four of the new protections removed on purpose, 5 tests failed, as they should.
   - **Not checked yet:** the audit lines and the limiter on Cloudflare itself, until the deploy. The rotation steps haven't been run on the live server.

7. **Tests for each risk, and the deploy (2026-12-31).**
   - **Tests:** `SECURITY.md` section 11 names the test for each of the 15 risks. Audit lines for background work had no test, so I added three. All 504 tests in 38 files pass, run in parts. In one part, three tests failed while the computer was stalled (one 30-second test took 504 seconds); both files passed completely when rerun.
   - **Deploy:** the first deploy created the Worker. A new Worker's secrets can't be set before it exists, so Claude generated both into a temporary file outside the repo, deployed with `npm run deploy -- --secrets-file <file>` and deleted the file. The values were never shown. Current version: `69a4d770-6ed7-4476-acdd-5045fae41742`.
   - **A problem only the live server showed:** Cloudflare's rate limiting binding passed locally, but let 200 quick requests through a limit of 120. The count moved to the `UserState` Durable Object, and the second deploy refuses the 121st request.
   - **Live checks:** `SECURITY.md` section 12. `npm run events:client` also passes against the live server. These left a few throwaway test companies in the step 16 databases.
   - **By hand in Claude and ChatGPT (2027-01-01):** each client was signed in to its own company, filled with the demo sales (`npm run db:seed-mine`). Both list orders and make reports, and each is refused the other company's report by its real id. Screenshots are in this folder.

## Practice questions

Practice: 1 B, 2 C, 3 B, 4 C, 5 A, 6 D, 7 B, 8 A, 9 C, 10 D, 11 D, 12 C, 13 A, 14 D, 15 B

Score: 15 of 15.

## Reflection

- **What I learned:** I learned how to secure an MCP server using token validation, scopes, user confirmations, input validation, prompt-injection protection, rate limits and audit logs.
- **What was hard and how I got past it:** Understanding and implementing security checks across different parts of the server was challenging. I worked through the risks one by one, studied the code and used tests to check the protections.
- **What I will learn next on my own:** I will learn more about MCP security, threat modelling, prompt injection and how to test security vulnerabilities independently.
