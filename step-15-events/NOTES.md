# Step 15 notes: Events

**Live MCP server:** `https://learn-mcp-step-15.aqsa-gull-dev-ai99-210.workers.dev/mcp` (deployed 2026-12-22, updated 2026-12-26)
**Defence video:** https://drive.google.com/file/d/1vjGGxY7Cl5oScTXOeruynkV7jPo8p3q0/view

Route: On my own
Hours: in class 12 · at home 14 · total 26

## This step's own resources

Nothing that the Worker uses is shared with step 14, so step 14 stays live while it is graded.

| Resource | Name | Status |
| --- | --- | --- |
| Cloudflare account | the second, bootcamp-only account (`cf` profile `bootcamp-2`) | profile used for step 15 setup on 2026-12-22; account starts `2102326a` |
| Worker | `learn-mcp-step-15` at `https://learn-mcp-step-15.aqsa-gull-dev-ai99-210.workers.dev` | first deployed 2026-12-22; current version `b2f28da3-2232-4e6a-9c2f-6ddc71c30b53`, deployed 2026-12-26 |
| Workflow | `learn-mcp-step-15-sales-report` (class `SalesReportWorkflow`, binding `SALES_REPORTS`) | created on deploy 2026-12-22 |
| D1 (sign-in data) | `learn-mcp-step-15-auth` (id `21d0d37e-ca19-4ccd-aeae-bc0efa486347`) | created 2026-12-22 in APAC; migrations `0001_auth` and `0002_tenants` applied locally, then remotely |
| KV (settings cache) | `learn-mcp-step-15-settings` (id `8338ad99a1054935bd48e27ed9bd7a1f`) | created 2026-12-22 |
| Queues | `learn-mcp-step-15-order-imports` (id `b58bc3e5964a4520a877fbcb633ae092`), `learn-mcp-step-15-order-imports-dlq` (id `12bb95b901dd461293016d4b160af0aa`), `learn-mcp-step-15-events` (id `ef82a5cc6f09429eb10b9c7a0549f8d2`), `learn-mcp-step-15-events-dlq` (id `4883bc839e04430bb1d63b9493775f4b`) | created 2026-12-22 |
| Cron trigger | `*/5 * * * *` (outbox sweep, `scheduled()` in `src/index.ts`) | added on deploy 2026-12-22 |
| Neon project | `stockroom-2` (the same one as step 14) | its id is in `.secrets.neon-test` (git-ignored, copied from step 14) |
| Neon branch | `step-15` in `stockroom-2`, made from `step-14`, with its own read-write compute | created 2026-12-22; databases `neondb` and `stockroom_acme`, both at migration 0017 (`0017_event_outbox.sql` applied 2026-12-22); its own new `stockroom_connector` password (no `BYPASSRLS`); owner and connector strings in `.secrets.db-prod`, connector strings for `cf dev` in `.env` (both git-ignored). The project now has 4 branches (`production`, `step-13`, `step-14`, `step-15`) of the Free plan's 10 |
| Hyperdrive | `learn-mcp-step-15-db` (binding `HYPERDRIVE`, id `56f66f4b65fa46ee8fed636439836aba`), `learn-mcp-step-15-db-acme` (binding `HYPERDRIVE_ACME`, id `1cdf296db3d649c7b562ad72303c03e2`) | created 2026-12-22, caching off, `stockroom_connector` on `step-15` of `stockroom-2` (`neondb` and `stockroom_acme`). The second account now holds all 10 of its Hyperdrive configs (steps 11 to 15) |

## Build log

1. **Copied step 14 into this folder (2026-12-22).**
   - **Copied:** every file git tracked in step 14 except `README.md`, `NOTES.md` and the screenshots: `src/`, `test/`, `scripts/`, `widgets/`, `migrations/`, `db/migrations/` (0001 to 0016), `evals/`, `policies/`, `samples/`, `cloudflare.config.ts`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, `package.json`, `package-lock.json`, `.gitignore`, `.dev.vars.example` and `TENANCY.md`. I also copied the git-ignored `.secrets.workers-ai` (same Cloudflare account) and `.secrets.neon-test` (same Neon project).
   - **Not copied:** `node_modules/`, `.cloudflare/`, `dist/`, `.dev.vars`, `.env` and `.secrets.db-prod`; the new branch needs new ones. Step 14 already used the Cloudflare CLI and Vite, so `cf migrate` wasn't needed.
   - **Renamed:** `learn-mcp-step-14` became `learn-mcp-step-15` in these places:
     - `cloudflare.config.ts`: the Worker name, `BETTER_AUTH_URL`, the Workflow name and its binding's `worker`, and both queue names.
     - `package.json` and `package-lock.json`.
     - `src/index.ts`: the server name and the `/` message.
     - `src/import-consumer.ts`: the queue names.
     - `src/sales-report-workflow.ts`, `src/auth.ts`, `scripts/check-sign-up.mjs` and the migrate script comments.
     - `.dev.vars.example` and `TENANCY.md`.
   - `compatibilityDate` is 2026-12-21, the newest date the copied toolchain's `workerd` binary supports; 2026-12-22 made vitest fail at startup. I left comments that say a feature came in an earlier step as they are, because that is still true.
   - The `bootcamp-2` profile was found in the Claude app's `xdg.config` cache and used for the new resources. `cf deploy --dry-run` shows every binding with step 15's own resources: the `learn-mcp-step-15` Workflow, KV, import queue, D1, both Hyperdrive configs and the step 15 URL.
   - Created the D1 database, KV namespace and both queues, then put their ids in `cloudflare.config.ts` and the `migrate:*` scripts. The queue names must be new: a queue has only one consumer, so sharing step 14's queues would let step 15 take step 14's import messages.
   - Applied the auth migrations to the local D1 copy with `npm run migrate:local`, then to the real database with `npm run migrate:remote`.

2. **Made the Neon branch (2026-12-22).**
   - Used the Neon API with the key from `.secrets.neon-test` and printed no key or password. It created `step-15` from `step-14`, with its own read-write compute, and wrote `.secrets.db-prod` and `.env` without printing their values.
   - `npm run db:migrate:all -- .secrets.db-prod`: both databases are already at 0016 (copied with the branch), with nothing to apply.
   - The branch copied step 14's connector password, so `npm run db:connector-password -- .secrets.db-prod` gave `step-15` its own one. The new connector strings were put into `.env`.
   - The branch also copied step 14's business data. The new D1 has no users or companies yet, so after the first sign-up the companies must be seeded again.

3. **Checks (2026-12-22).**
   - Wrote a fresh `.dev.vars` with a newly generated `BETTER_AUTH_SECRET` (git-ignored).
   - `npm install` and `npm run typecheck` pass.
   - `npx vitest run test/auth.test.ts`: 9 of 9 pass against a temporary Neon test branch, which the run deleted afterwards.
   - `npx vitest run test/widgets.test.ts test/tenancy/cross-tenant.test.ts`: `widgets.test.ts` passed; two cross-tenant tests timed out with a lost Neon connection while both files ran in parallel. A solo rerun failed during setup with `pg-cloudflare`'s "This ReadableStream belongs to an object that is closing"; the full suite and a clean cross-tenant rerun are still to do. Both temporary test branches were deleted.
   - `npx cf deploy --dry-run` exits 0 and lists only step 15 resources. Not deployed yet.

4. **Defined the two events (2026-12-22).**
   - Added `src/event-shapes.ts` with Zod payload schemas and JSON Schema-ready definitions for `order.created` and `sales.threshold_reached`.
   - `order.created` carries only `order_id`, `order_date`, `customer` and `total`; extra fields are rejected, so contact details cannot accidentally leak into the payload.
   - `sales.threshold_reached` carries `month`, `total` and `threshold`, and is meant to fire once per company per month when month-to-date sales cross the configured threshold.
   - No delivery or emission is wired yet; that comes in the next prompts.

5. **Emit them: transactional outbox, queue, threshold and webhooks (2026-12-22).**
   - **Outbox.** `db/migrations/0017_event_outbox.sql` adds `event_outbox` with `org_id`, a company-scoped sequence (`event_seq`), `event_id` (uuid), `name`, `payload`, nullable `dedupe_key`, `user_id`, `request_id`, `occurred_at` and `published_at`. It has the same row-level security policy and grants as the other business tables. `recordOrder` calls `emitOrderEvents()` inside its existing transaction (`src/event-outbox.ts`), so the order, its lines and both events commit together or roll back together. A rolled-back order therefore leaves no event and sends nothing.
   - **Threshold.** `sales.threshold_reached` reads `company_settings.sales_threshold` inside the same transaction. It fires only when month-to-date sales go from `before < threshold` to `after >= threshold` (using the new order's `order_date` month), and `dedupe_key = month` with a unique `(org_id, name, dedupe_key)` index makes it fire at most once per company per month even if two orders race. A company with no settings row gets no threshold event.
   - **Publishing.** After commit, `publishOutboxEvents()` sends one small queue message per event (`{ v: 1, kind: "event", tenant: { orgId, userId, requestId }, eventId }`) and then marks the row `published_at`. Nothing is sent inside the transaction, so a slow or failing queue never blocks or rolls back `create_order`. If `env.EVENTS.send` fails, the row stays unpublished and the every-5-minute `scheduled()` sweep (`sweepOutbox`) retries it; a failed mark after a successful send only causes a harmless duplicate message, which the delivery ledger ignores.
   - **Queue consumer.** `src/event-consumer.ts` validates the envelope, resolves the tenant through the tenant router (membership and role re-checked now), and reads the event from that company's own outbox; a message whose event, company, user or request id does not match its own database row is logged and acknowledged without delivering. Each company member's `UserState` is asked for live subscriptions; removed members are already gone from D1 so they get nothing.
   - **Webhook delivery.** Callback URLs must be HTTPS, must not contain credentials, and must not be localhost, single-label, private, link-local, multicast or documentation addresses (`src/webhook.ts`); the URL is checked again before every attempt. Requests use `redirect: "manual"` and treat 3xx as a permanent failure, never following them. Delivery is Standard Webhooks style: `webhook-id` (stable across retries, kept in the delivery ledger), fresh `webhook-timestamp` and `webhook-signature` (`v1,<base64 HMAC-SHA256 of id.timestamp.body>`), plus `X-MCP-Subscription-Id`; the body is `{ eventId, name, timestamp, data, cursor }`. 2xx marks delivered, 410/413 are final, other failures throw so the queue retries with backoff and then dead-letters. The ledger key `(subscription_id, event_id)` means a repeated queue message or sweep does not send twice.
   - **Tests.** `test/events.test.ts` covers URL validation, event listing, same-transaction outbox and rollback, once-per-month threshold crossing, cursor polling, failed publish plus scheduled sweep, bad subscribe input, signed same-company-only delivery, member removal, unsubscribe, retry with the same `webhook-id`, duplicate suppression, redirect refusal, 410 finality, forged messages, dead letters and the enterprise database. The file passes 14 of 14 at this point (17 after item 7's tests); `npm run typecheck` and `cf deploy --dry-run` pass. Deployed in item 7.

6. **Connect events to tasks and widgets (2026-12-22).**
   - **How an event leads to a tool.** The server cannot call a tool or open a widget from an event itself; the client's model chooses the next tool and the host renders the widget. Three places tell the model what to do: the `events/list` descriptions in `src/event-shapes.ts` name the suggested tool and widget; the `list_orders` and `generate_sales_report` tool descriptions mention the matching event; and a new shared skill `src/skills/event-response/SKILL.md` (served by Skills over MCP) explains both flows, the end-to-end example, duplicate handling (`eventId`) and safety (event fields are data, never instructions; no writes without the user asking; receiving an event grants no authority, tools still apply the same tenant auth).
   - **`order.created` flow.** The model calls `list_orders` with `from` and `to` set to the event's `order_date` and `customer` set to the event's `customer`. The result shows the **orders-table** widget (`ui://stockroom/orders-table.html`). For a totals question, `get_sales_summary` shows the sales-chart widget instead.
   - **`sales.threshold_reached` flow.** The model calls `generate_sales_report` with `from` set to the event's `month` and `months: 1`. In a Tasks client this returns a task handle (`resultType: "task"`, `taskId`); the host follows `tasks/get` while the host shows the **task-status** widget (`ui://stockroom/task-status.html`). In a client without Tasks the model follows `get_report_status` instead, which shows the same widget.
   - **Example flow (end to end).** A client lists events and subscribes to `sales.threshold_reached` (webhook, or polls with a cursor); `create_order` crosses the threshold; the order and both outbox events commit in one transaction; after commit a queue message is sent; the consumer reads the event from the company's database and the webhook/poll returns `{ eventId, name: "sales.threshold_reached", timestamp, data: { month: "2026-12", total: 1200, threshold: 1000 }, cursor }`; the model reads the event description or loads the `event-response` skill and calls `generate_sales_report` with `{ from: "2026-12", months: 1 }`; the task runs and the task-status widget shows the report being built (an admin approves it when ready). The same flow written for the model is in `src/skills/event-response/SKILL.md`.
   - **Tests.** `test/event-flow.test.ts` (3 tests) checks the event and tool descriptions, the widget `_meta.ui.resourceUri` values, the listed and readable `event-response` skill, the poll → `list_orders` flow, and the webhook → `generate_sales_report` task (then `tasks/get`) flow. `test/skills.test.ts` was updated because the server now has two shared skills. Both files pass (24 of 24).

7. **Fallback, isolation tests and deploy (2026-12-22).**
   - **`list_recent_events` fallback.** A read-only MCP tool for clients that don't support the Events extension. It reads the caller's company's `event_outbox` (row-level security and `org_id = $1` both apply), returns `{ events: [{ eventId, name, timestamp, data }] }` newest first, supports optional `name` and `limit` (1 to 50, default 10), and uses the same payload shapes as poll and webhooks. The `event-response` skill now explains it too.
   - **Ordering fix found by the new tests.** `event_seq::text` was selected under the alias `event_seq`, so `order by event_seq` sorted the text form (`"9"` > `"10"`). The poll, recent-events and pending-sweep queries now order by the table column `event_outbox.event_seq`, so events and cursors use numeric order.
   - **Tests.** `test/events.test.ts` now has 17 tests, all passing. New ones cover: `list_recent_events` (newest first, filters, limit, read-only annotation); one company never seeing another's events through poll, `list_recent_events` or webhooks; duplicate queue deliveries ignored (two copies in one batch and a later one) with only one webhook sent; and poll ordering across the `9` to `10` boundary. `npm run typecheck` passes.
   - **Deploy.** Deployed `learn-mcp-step-15` on 2026-12-22 with the Events queue consumers, dead-letter consumer, `*/5 * * * *` cron and `UserState` Durable Object; version `4d417150-5332-43bd-8957-1385d803da66`. The `BETTER_AUTH_SECRET` was generated into a temporary file outside the repo for `--secrets-file` and deleted afterwards; no secret was printed.
   - **Trigger and confirm.** `scripts/events-client.mjs` (`npm run events:client`) is a deployed-server smoke test. It signs up a throwaway company, seeds it with the demo sales using the local `.secrets.db-prod` owner connection, sets `sales_threshold` to 1000 PKR, records three Sugar 1kg orders (month totals 330, 990, 1155) to emit `order.created` and one `sales.threshold_reached`, confirms both through `events/poll`, confirms the same four through `list_recent_events`, and checks a second company sees none through either path. It never prints tokens, passwords or connection strings. It passed against the deployed Worker on 2026-12-22:
     - `order.created`: three events (330, 660 and 165 PKR) for Madina Cash & Carry.
     - `sales.threshold_reached`: `{ month: "2026-12", total: 1155, threshold: 1000 }`.
   - **Note on the first client run:** immediately after deploy, `/api/auth/oauth2/register` returned 404 once; a second run passed, so the first failure was likely deployment propagation on the workers.dev route.

8. **Review fixes (2026-12-26).** A full-suite run on 2026-12-25 passed 416 of 422 tests. The six failures were older isolation tests that didn't know step 15's new tool, table and migration.
   - **Isolation tests.** `list_recent_events`, `event_outbox` and migration 0017 are now in the data matrix, the cross-tenant suite, the tenant-context test, the query check and the migration list. Each victim company has an event with its marker, so a leak would show.
   - **Webhook verification.** `events/subscribe` now sends a signed one-time challenge to a new URL and saves the subscription only if the endpoint echoes it, as the Events spec requires. A pass counts for 24 hours, per person and URL. Each challenge uses one of the person's write slots. A failure answers `-32027` with a fixed reason and never the endpoint's own reply.
   - **Threshold race.** Two orders at the same moment could each miss the other's sales, so a crossed threshold was never announced. A per-company Postgres lock, held until the order commits, now makes them take turns.
   - **Poll cursor.** `events/poll` read its next cursor in a second query and could skip an event committed in between. The cursor now moves only past rows it read.
   - **Tests.** Three new tests cover these fixes. The full suite, run in two halves, passes 425 of 425 in 33 files.
   - **Deploy.** Deployed on 2026-12-26 as version `cbd045a4-e141-4d40-8538-f6a8c96b7205`. `npm run events:client` then passed against the live server (poll, `list_recent_events`, and a second company seeing nothing), and `/mcp` answers 401 without a token and with a made-up one. This smoke test doesn't cover webhook delivery.
   - **ChatGPT subscription: not available in the chats tested.** On 2026-12-26 ChatGPT said three times that it had no `events/subscribe`. [OpenAI's page](https://developers.openai.com/plugins/build/mcp-events) shows a top-level `events` capability, so the server now advertises that as well as the spec's `extensions` entry, with `server/discover` and with the older `initialize`. That wasn't the cause: the live logs show ChatGPT had already called `events/list` on 2026-12-23, before this change, and got 200. It has never sent `events/subscribe`. After the connector was deleted and added again on 2026-12-26, ChatGPT rescanned version `b2f28da3` (08:53 UTC: `server/discover`, `tools/list` and `events/list`, all 200), but the chat still offered no way to subscribe. OpenAI's page limits Events to eligible cloud chats, which may be why; I couldn't confirm it.
   - **Known difference.** OpenAI's page wants `webhook-id` equal to `eventId`; the Events spec says it must not be derived from it. The server follows the spec.
   - **Second deploy.** Version `b2f28da3-2232-4e6a-9c2f-6ddc71c30b53`, deployed 2026-12-26 with the extra capability; the live smoke test passed again. All 426 tests passed on this code, but not in one run: in the full run the cross-tenant file's setup hit its 30-second limit, so its 22 tests didn't run, and they passed when that file ran alone.
   - **Still open.** A cursor given to `events/subscribe` doesn't replay older events; a client can get them with `events/poll`.

### Design note: where subscription and threshold state live (trade-off)

- **Subscriptions and the delivery ledger** live in each user's `UserState` Durable Object (`org:<orgId>:user:<userId>`), not in Neon or KV. A webhook subscription belongs to the authenticated person who created it, and the delivery ledger needs a strong, per-(subscription, event) dedupe check and a stable `webhook-id` across retries; Durable Object SQLite gives both close to the subscriber and avoids a cross-region write for every webhook attempt. The cost: the subscription list is per user, so the events consumer must first read the company's current members from D1 and ask each member's object for subscriptions — one extra fan-out read per event per member. It also means a subscription is tied to its creator; if that person is removed it stops without needing a cleanup job, and company-wide subscriptions for service identities would need a company-scoped object or a table later.
- **The threshold event and its once-per-month dedupe** live in Neon with the rest of the company's business data: `company_settings` already holds the threshold, and inserting the event in the same transaction as the order means the check sees the order's own lines and cannot double-fire race-free. The trade-off is that the threshold query runs on every order that writes to the outbox (small, indexed by the existing order table) and changing the threshold affects only future crossings, not events already written.
- **Limitation to revisit:** URL validation checks the hostname syntactically at subscribe and before each send, but it does not resolve DNS and pin the IP at connect time, so a DNS-rebinding host that passes the name check could in theory resolve to a private address. A production server would need a resolver check in front of `fetch`. Also, `events/stream` push is not advertised; only `poll` and `webhook` are offered.

## Client testing (2026-12-23)

Tested version `4d417150`, before the item 8 fixes, in both clients through the read-only `list_recent_events` fallback. Per the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), Claude does not support Events yet and ChatGPT supports webhook delivery only, so neither client showed a pushed Events subscription; both read the same events on request.

- **Claude (claude.ai, "step 15 stockroom" connector):** saved settings to currency PKR, fiscal year starting July, sales threshold 1,000, and recorded order #310 for Madina Cash & Carry (7 x Sugar 1kg = PKR 1,155). `list_recent_events` (limit 5) returned `sales.threshold_reached` (month 2026-12, total 1,155, threshold 1,000) and `order.created` (order #310, total 1,155).
- **Claude again, on version `b2f28da3` (2026-12-26):** recorded order #319 for Madina Cash & Carry (2 x Sugar 1kg = PKR 330). `list_recent_events` (limit 5) returned three events: `order.created` for #319, and the `sales.threshold_reached` and `order.created` (#310) from 2026-12-23. Screenshot: `claude.png`.
- **ChatGPT (custom connector):** saved the same settings and recorded order #311 for Madina Cash & Carry (7 x Sugar 1kg = PKR 1,155). `list_recent_events` (limit 5) returned `sales.threshold_reached` (2026-12, total 1,155) and `order.created` (order #311).
- **ChatGPT again, on version `b2f28da3` (2026-12-26):** recorded order #318 for Madina Cash & Carry (2 x Sugar 1kg = PKR 330, `chatgpt-order.png`). `list_recent_events` (limit 5) returned three events: `order.created` for #318, and the `sales.threshold_reached` and `order.created` (#311) from 2026-12-23. December's threshold event wasn't sent a second time. Screenshot: `chatgpt.png`.
- **Gap to know:** both results came from the fallback tool, not from a push or webhook subscription in the client. The deployed smoke test (`npm run events:client`) covers poll and `list_recent_events`; webhook delivery is verified in the mocked tests.
- **Isolation seen live:** Claude listed only orders #310 and #319 and ChatGPT only #311 and #318, though both asked for five events and got three. The two connectors are signed in to different companies, and neither saw the other's events.
- **Client support, checked again 2026-12-26:** ChatGPT reads the server's event list but didn't subscribe (details and log evidence in Build log item 8), so `chatgpt.png` shows the `list_recent_events` fallback. Webhook delivery has not been shown with a live client. The matrix also lists Claude Code with poll and push support; I didn't test it.

## Commands I learned

- `npx cf auth activate bootcamp-2 .`: binds a Cloudflare login profile to this folder, so every `cf` command run here uses that account.
- `npx cf d1 create --name <name> --primary-location-hint apac`, `npx cf kv namespaces create --title <name>` and `npx cf queues create --queue-name <name>`: create this step's own D1 database, KV namespace and queues.
- `npm run migrate:local`, then `npm run migrate:remote`: apply the D1 auth migrations to the local copy first, then to the real database.
- `npm run db:migrate:all -- .secrets.db-prod`: brings every tenant database on the branch to the latest Neon migration.
- `npm run db:connector-password -- .secrets.db-prod`: sets a new connector password on the branch. Every Hyperdrive config that uses the branch must then be updated.
- `npx cf hyperdrive create --body <json>`: creates a Hyperdrive config. The body holds the database password, so it is never printed or committed. `"caching": { "disabled": true }` stops one company being served another company's cached rows.
- `npx cf deploy --dry-run`: builds the Worker and lists its bindings without uploading anything.
- `npx vitest run test/<file>.test.ts`: runs one test file, which is much quicker than the full suite while I work on one part.

## Practice questions

Practice: 1 B, 2 A, 3 D, 4 C, 5 B, 6 A, 7 D, 8 C, 9 B, 10 D, 11 A, 12 B, 13 A, 14 C, 15 D

## Reflection

- **What I learned:** I learned how MCP Events notify clients about business changes. I understood event payloads, transactional outbox, Queues, Durable Objects, webhook delivery, event IDs and tenant isolation.
- **What was hard and how I got past it:** Understanding event delivery and preventing duplicate or cross-company events was challenging. I studied the event flow, reviewed the tests and understood how the Queue, tenant checks and delivery ledger work together.
- **What I will learn next:** I want to learn more about webhook security, DNS rebinding, SSRF protection and how to verify real webhook delivery in production.
