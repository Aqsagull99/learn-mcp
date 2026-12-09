**Live MCP URL:** not deployed yet (will be https://learn-mcp-step-09.aqsagull.workers.dev/mcp)

# Step 09 notes: generative UI with MCP Apps

## This step's own resources

Nothing that the deployed Worker uses is shared with step 8, so step 8 stays live while it is graded. The one shared thing is the local dev branch `step-08-dev` (see below).

| Resource | Name | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-09` | not deployed yet; its `BETTER_AUTH_SECRET` is in the git-ignored `.secrets.step-09` (and `.dev.vars` for local) |
| D1 (sign-in data) | `learn-mcp-step-09-auth` | created 2026-12-09; migrations `0001_auth` and `0002_tenants` applied, remote and local |
| Workers KV | `learn-mcp-step-09-settings` | company settings cache, created 2026-12-09 |
| Neon branch, production | `step-09` | made from `step-08` on 2026-12-09, with its own read-write compute; all tenant databases at migration 0011 |
| Neon branch, dev | `step-08-dev` (shared with step 8) | no `step-09-dev`: the free plan's 10-branch limit; local work only, graders never use it |
| Dedicated database | `stockroom_acme` on `step-09` | came with the branch |
| Hyperdrive, shared | `learn-mcp-step-09-db` (binding `HYPERDRIVE`) | caching off, `stockroom_connector` role, `step-09` branch |
| Hyperdrive, dedicated | `learn-mcp-step-09-db-acme` (binding `HYPERDRIVE_ACME`) | caching off, `stockroom_connector` role, `step-09` branch |

The connector role got a new password on the `step-09` branch, so the deployed step 9 doesn't share a password with step 8. `.secrets.db-dev` and `.env` are copies of step 8's, because the dev branch is shared. If step 9 adds a Neon migration, it will also reach `step-08-dev`, which only matters for step 8's local `wrangler dev`, not for its deployed Worker. The Neon project now has 9 branches (`production`, `step-05`, `step-06`, `step-06-dev`, `step-07`, `step-07-dev`, `step-08`, `step-08-dev`, `step-09`), and each test run adds a temporary one, which reaches the limit of 10.

`compatibility_date` is `2026-12-09` (the day the step was created, UTC), the same as step 8, so the pinned Wrangler and Vitest plugin versions stay as they were.

## Build log

1. **Copied step 8 into this folder (2026-12-09).** Copied `src/`, `test/`, `scripts/`, `db/migrations/`, `migrations/`, `evals/`, `policies/`, the config files, `.dev.vars.example`, `TENANCY.md`, `.secrets.neon-test` and `.secrets.workers-ai` (account-level keys, git-ignored). Not copied: README, NOTES, screenshots, `node_modules/`, `.wrangler/`, `.dev.vars`, `.env`, step 8's `.secrets.db-*` and `.secrets.step-08`. Renamed `step-08` to `step-09` in the Worker name, `package.json`, `package-lock.json`, the server name, `BETTER_AUTH_URL`, the scripts and the comments. Created a new D1 database and KV namespace and a fresh `BETTER_AUTH_SECRET`. `npm install` done and the typecheck passes.
   - Blocked: the Neon project has 9 of the free plan's 10 branches, and this step needs two more plus a temporary one per test run. On my go-ahead, Claude deleted `step-05-dev` through the Neon API (2026-12-09). No deployed Worker used it: `learn-mcp-step-05` uses the `step-05` branch. `step-06-dev` could not be deleted, because Neon won't delete a branch that has a child branch, and `step-07-dev` was made from it. That left 8 branches, one short of `step-09`, `step-09-dev` and a test branch, so I chose to share step 8's dev branch instead of making `step-09-dev`.
2. **Neon and Hyperdrive (2026-12-09).** Claude created the `step-09` branch from `step-08` through the Neon API and wrote the owner strings into `.secrets.db-prod` (direct host, `sslmode=verify-full`). Then `npm run db:migrate:all -- .secrets.db-prod` (nothing to apply, both databases at 0011), `npm run db:connector-password -- .secrets.db-prod`, and the two Hyperdrive configs with caching off (checked with `wrangler hyperdrive get`: user `stockroom_connector`, caching disabled). `wrangler.jsonc` now holds only step 9's ids. Typecheck passes. All 206 tests pass (19 files, about 12 minutes) on a temporary Neon test branch, which was deleted at the end.

3. **Planned the widgets (instruction 2, 2026-12-09).** With the build-mcp-app skill: three fixed React widgets, OrdersTable on `list_orders`, SalesChart on `get_sales_summary`, and OrderForm on a new read-only `open_order_form` tool, with the form calling `create_order` back through the host (`app.callServerTool`). Only the standard `@modelcontextprotocol/ext-apps` APIs (pinned 2.0.4, which works with MCP SDK v2): `registerAppTool` and `registerAppResource` on the server, `useApp` and `useHostStyles` in React. Widgets read `structuredContent`; the text content stays for hosts without MCP Apps. Build: Vite, the React plugin and vite-plugin-singlefile, one self-contained HTML file per widget, imported by the Worker as text. The skill shows SDK v1 and Express; this step keeps `createMcpHandler` and SDK v2.

4. **Widget build setup (instruction 3, 2026-12-09).** Added pinned `@modelcontextprotocol/ext-apps` 2.0.4 (a dependency) and, for the build only, `react`/`react-dom` 19.3.1, `vite` 8.4.2, `@vitejs/plugin-react` 6.3.1 and `vite-plugin-singlefile` 2.3.4.
   - **How it builds:** each widget is a folder in `widgets/` with an `index.html` and React code. `npm run build:widgets` (`scripts/build-widgets.mjs`) runs `vite build` once per folder (singlefile inlines only one entry per build) into `dist/widgets/<name>.html`, one file with its JS and CSS inside, because the host's iframe CSP blocks scripts from anywhere else. It then writes `dist/widgets/index.ts`, the HTML as strings, which `src/widgets.ts` imports. A plain `.html` import would need a Wrangler loader rule that the tests (Vite) don't follow; a generated module works the same in both. `dist/` stays git-ignored.
   - **Scripts:** `dev`, `deploy`, `test` and `typecheck` all run `build:widgets` first, so a deploy never ships stale widgets. `typecheck` also checks `widgets/` with its own tsconfig (DOM and React JSX).
   - **Server:** `src/widgets.ts` registers every built widget with `registerAppResource` at `ui://stockroom/<name>.html` with `RESOURCE_MIME_TYPE` (`text/html;profile=mcp-app`). No `_meta.ui.csp`, so the widget may not call any outside site. The HTML holds no company data.
   - **React:** `widgets/shared/useToolResult.ts` uses `useApp` (auto-resize on, handlers set before connecting) and `useHostStyles` (host colours, fonts, light or dark), and reads the tool's `structuredContent`, with waiting, error and cancelled states. `widgets/shared/theme.css` uses only the host's CSS variables. `widgets/orders-table/` is a first, minimal widget that proves the pipeline; instruction 4 makes it the table and links it to `list_orders`.
   - **Size:** the orders widget is 446 KB, almost all React plus the standard `App` class, which brings Zod to check the host's messages. The build fails over 600 KB. The skill's ~130 KB cap is for tool results, which arrive with every call; the widget's HTML is read once as a resource.
   - **Tests:** new `test/widgets.test.ts`: every widget is listed with the MCP Apps MIME type, and reading it through `/mcp` gives one self-contained file (inline script, no `src=` or stylesheet link) that doesn't contain the caller's company id. 3 tests pass.
   - **Cross-tenant suite changed:** the full run had 2 failures, both in `test/tenancy/cross-tenant.test.ts`, which assumed the server lists no resources at all. Not a leak: the list held only the orders widget. The test now allows exactly the built widgets' `ui://` URIs in `resources/list` (prompts and templates must still be empty), checks that no list holds the other company's id, user id or marker, and reads every widget as the other company to show its HTML has none of them. Guessed URIs with another company's id are still refused. That file then passed (16 tests); the rest of the full run had passed (209 tests in 20 files, 207 before the fix).
   - `npm audit` reports one critical advisory in `cross-spawn` 7.0.0 to 7.1.0 (Windows command injection). It came with the packages copied from step 8 (step 8 shows it too), not with the widget packages.

5. **OrdersTable widget on list_orders (instruction 4, 2026-12-09).**
   - **Link:** `list_orders` is now registered with `registerAppTool` and `_meta.ui.resourceUri: ui://stockroom/orders-table.html` (the helper also fills the older `ui/resourceUri` key). Input, output, annotations and handler are unchanged; a host without MCP Apps still shows the text. Its description now says the result shows as an interactive table, so the model summarises instead of repeating every row.
   - **Shared shape:** `list_orders`' output schema moved to `src/order-shapes.ts`, which imports only Zod. The widget imports its type (`import type`, erased at build), so the server and the widget can't disagree on a field, and no Zod or server code goes into the widget.
   - **Widget:** order, date, customer with city, products and total, numbers right-aligned and formatted in the browser's locale; a header with how many orders match, their revenue and how many are shown; the model's filters as chips; an empty state; and the tool's own error text. Long pages scroll inside the widget with the header row kept in view.
   - **Load more:** calls `list_orders` again through the host with `app.callServerTool`, with the model's filters (from `ontoolinput`) and the page's cursor, and adds the orders under the table. The host sends it with the user's own token, so the server resolves the company again: the next page can only be the same company's orders.
   - **Payload (skill):** a result over `RESULT_BUDGET` (120,000 characters, text plus structured copy; Claude cuts a result at about 150,000 and then hands the widget a note instead of data) loses whole orders from the end of the page, and the cursor continues after the last one kept. A normal page of 50 orders is about 10,000.
   - **Theming (skill):** only the host's CSS variables, a transparent background, `color-scheme` set from the host's theme by `useHostStyles`, and readable fallbacks when a host sends no colours (a lighter danger colour in dark).
   - **Checked in a browser:** a throwaway test host (the standard `AppBridge` from ext-apps, in the scratchpad, not committed) showed the table, the filter chips, auto-resize, "Load more" sending `list_orders` with the same filters and the cursor, light and dark, and the error state. The dark error text was too dark without a host colour, hence the dark fallback. Real Claude and ChatGPT come at deploy (instruction 7).
   - **Tests:** `test/widgets.test.ts` also checks that `tools/list` gives `list_orders` the widget (both keys) with its annotations and output schema unchanged, that only `list_orders` has a widget so far, and that an over-budget page is shortened to whole orders with a cursor right after the last one kept. Widget size: 450 KB. Typecheck passes. Full run: 212 of 213 passed; the one failure was in `test/isolation.test.ts` (`compare_designs`), with "This socket has been closed" from the Neon test branch, the same connection drop seen in step 8. Run again on its own, that file passed (10 of 10).

## Commands

- `npx wrangler d1 create learn-mcp-step-09-auth` and `npx wrangler kv namespace create learn-mcp-step-09-settings`: this step's own D1 database and KV namespace.
- `npx wrangler d1 migrations apply DB --local` / `--remote`: the D1 sign-in migrations.
- `npm run db:migrate:all -- .secrets.db-prod` and `npm run db:connector-password -- .secrets.db-prod`: migrate the step-09 branch and give its connector role a new password.
- `npx wrangler hyperdrive create <name> --connection-string=<connector string> --caching-disabled`: the two Hyperdrive configs (run from a small script so the string is never printed).
- `npm run typecheck`: `wrangler types`, then `tsc`.
- `npm test`: builds the widgets, then the full suite on a temporary Neon branch.
- `npm run build:widgets`: builds every widget into `dist/widgets/` and prints each one's size.
- `npm run deploy -- --secrets-file .secrets.step-09`: builds the widgets, then deploys.
