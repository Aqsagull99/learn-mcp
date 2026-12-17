**Live MCP URL:** https://learn-mcp-step-09.aqsagull.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

## This step's own resources

Nothing that the deployed Worker uses is shared with step 8, so step 8 stays live while it is graded. The one shared thing is the local dev branch `step-08-dev` (see below).

| Resource | Name | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-09` | deployed 2026-12-09; its `BETTER_AUTH_SECRET` is in the git-ignored `.secrets.step-09` (and `.dev.vars` for local) |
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

6. **SalesChart and OrderForm (instruction 5, 2026-12-09).**
   - **SalesChart on `get_sales_summary`:** `registerAppTool` with `ui://stockroom/sales-chart.html`; output schema moved to `src/order-shapes.ts`, handler unchanged. Months are columns, oldest on the left, so the trend reads left to right; products and customers are horizontal bars, biggest first, with category or city and units or orders under each. The header shows the period and the grand total, and a note says when more groups exist. Plain HTML and CSS, no chart library; the bars use the host's info colour.
   - **New tool `open_order_form`** (read-only, no input) with `ui://stockroom/order-form.html`: the company's customers (name, email, city) and products (name, category, list price), up to 200 each, through two new queries with `org_id = $1` (`ORDER_FORM_CUSTOMERS_SQL`, `ORDER_FORM_PRODUCTS_SQL`) in the read-only tenant transaction. Its text for the model names customers and products but no emails. It records nothing.
   - **OrderForm:** pick a customer and products, set quantities, see each line and the estimated total at list prices, add or remove lines (a product can't be picked twice, at most 20 lines, quantities 1 to 1,000, the same limits as `create_order`), and press **Record order**. Success shows the server's receipt (order number, prices kept at that moment, total) and a "Start another order" button; an error shows the server's own message and keeps what was typed.
   - **How the widget calls the tool back through the host:**
     1. The model calls `open_order_form`; the host renders the OrderForm with its result.
     2. The user presses Record order; the widget calls `app.callServerTool({ name: "create_order", arguments: { customer: <email>, items } })`.
     3. The widget can't reach the server itself (the iframe may make no network requests). The host turns the call into an ordinary `tools/call` to `/mcp` with the signed-in user's own token.
     4. The server treats it like any call: the tenant module resolves the company from the token and re-checks membership and role, Zod checks the arguments, and the order is written in the caller's company only. Nothing in the call names a company.
     5. The result goes back to the widget, which shows the receipt and then calls `app.updateModelContext` so the model knows order #N exists if the user asks next (optional: if the host refuses it, the order is still recorded).
     The customer goes by email, which is unique in a company, so two customers with one name can't be mixed up. `create_order` keeps no widget: the button press is the user's confirmation, and the model can still call it directly as before.
   - **Found in the browser test:** the test host's iframe was sandboxed without `allow-forms`, and the `<form>`'s submit never fired, so nothing was sent. A real host may sandbox the same way, so the form is a `<div role="form">` and the button calls the tool on click. Also: the reason the button is off now shows as soon as the user has started.
   - **Checked in a browser** (the scratchpad test host with the standard `AppBridge`, not committed): the month columns and the product bars, light and dark; the form's validation; a failed `create_order` showing the server's message with the form kept; then a success with the receipt, and the `callServerTool` and `updateModelContext` messages the host received.
   - **Styles:** buttons, fields, the primary button and success and error boxes moved into `widgets/shared/theme.css`, so all three widgets look alike. Sizes: order form 453 KB, orders table 451 KB, sales chart 452 KB.
   - **Tests:** `test/widgets.test.ts`: exactly `list_orders`, `get_sales_summary` and `open_order_form` show a widget, each its own, and `create_order` shows none; `open_order_form` lists the company's own customers and products; `create_order` with the arguments the form builds records the order; and another company sending the same call gets "No customer called", and its own form shows none of the first company's customers. `open_order_form` was added to the data matrix, the cross-tenant suite (with its two queries in the filter-removal check), the tenant-context check and the query check, which all fail when a tool is missing from them. Typecheck passes, and all 218 tests pass (20 files).

7. **Descriptions that pick the widget (instruction 6, 2026-12-09).** The model chooses a tool from its title and description alone, so each widget tool now:
   - **opens with what it shows** ("Shows an interactive orders table", "Shows a bar chart of revenue", "Shows a new-order form") and a title that names it ("Orders table: …", "Sales chart: …", "Order form: …");
   - **says when to pick it, in the user's kind of words:** see, find, check or browse orders (table); totals, trends, comparisons, rankings, "a chart" (chart); enter, add, place or take a new order without every detail, or "a form" (form);
   - **sends the other requests elsewhere by name:** each names the other two tools, so "show me the orders" and "how are sales going" can't both land on one tool.
   - `create_order` is now only for an order the user has fully said in the chat; anything missing goes to `open_order_form`. Both say the form records the order itself, so the model must not call `create_order` again after it (that would record the order twice).
   - `answer_business_question` overlapped: three of its ten questions (revenue by month, top products, best customers) are what the chart shows. It now says to prefer `get_sales_summary` for those, and `list_orders` for individual orders, so the user gets the widget.
   - Removed an example I had first written for `list_orders` ("what was order 1042"): the tool can't filter by order number, and the example would have sent the model to it for a question it can't answer.
   - The widget resources' own descriptions now say what each one shows and which tool shows it.
   - **Tests:** `test/widgets.test.ts` checks that each widget tool's description starts with what it shows and names the other tools, that `answer_business_question` points to `get_sales_summary` and `list_orders`, and that both order tools warn against recording twice. Typecheck passes; `widgets`, `create-order` and `sales` test files pass (43 tests). Full suite: all 223 tests pass (20 files).
   - **Prompts to try after deploying (instruction 7):** each should bring a different widget. Results are recorded there.

     | Prompt | Should call | Widget |
     | --- | --- | --- |
     | Show me our orders from March 2026. | `list_orders` (from/to) | Orders table |
     | Which orders did Khyber Wholesale place? | `list_orders` (customer) | Orders table |
     | Did anyone order Cooking Oil 5L this year? | `list_orders` (product, from) | Orders table |
     | How have our sales been trending month by month? | `get_sales_summary` (month) | Sales chart, columns |
     | Which products bring in the most revenue? | `get_sales_summary` (product) | Sales chart, bars |
     | Who are our five biggest customers? | `get_sales_summary` (customer, limit 5) | Sales chart, bars |
     | I want to enter a new order. | `open_order_form` | Order form |
     | New order for Ravi Traders, I'll pick the products. | `open_order_form` | Order form |
     | Record 10 Sugar 1kg and 5 Black Tea 950g for Bismillah Traders. | `create_order` (after confirming) | none, a text reply |
     | What is our average order value? | `answer_business_question` | none, a text reply |

     Names are from the demo data the seed copies into a company. The last two check the other side: a fully stated order and a question none of the widgets fits should not open a widget.

8. **Deployed, and the cross-client checklist (instruction 7, 2026-12-09).**
   - **Deployed:** `npm run deploy -- --secrets-file .secrets.step-09` (builds the widgets first: order form 453 KB, orders table 451 KB, sales chart 452 KB), to https://learn-mcp-step-09.aqsagull.workers.dev, version `a682409a`. Bindings DB, SETTINGS_CACHE, HYPERDRIVE, HYPERDRIVE_ACME and AI. Remote D1 had no migrations to apply.
   - **Checked live:** `/` and both OAuth metadata URLs answer 200, `/mcp` without a token answers 401, `npm run check:sign-up` passed 3 of 3, and step 8 is still live (200). The widgets reading through `/mcp` with a token is covered by the tests, not by a live call.
   - **Before testing:** step 9 has its own sign-in database, so step 8's accounts don't exist here. Connect `https://learn-mcp-step-09.aqsagull.workers.dev/mcp` in Claude (Settings, Connectors, add a custom connector) and in ChatGPT (Plugins, a custom MCP server), and sign up in each, with a different email in each, as in step 8. Run part A on the empty companies first, then get each company id with `who_am_i` and copy the demo data in (`npm run db:seed-mine -- <orgId> .secrets.db-prod`). The connector added on claude.ai also appears in Claude Desktop.

   **What the docs say differs between the clients** (read 2026-12-09; "not documented" means check it yourself):

   | | Claude (web and Desktop) | ChatGPT |
   | --- | --- | --- |
   | MCP Apps | Supported, needs a remote server | Implements the open standard; keeps `window.openai` as an alias, which this server doesn't use |
   | Host colours and fonts | Sends the style variables (`--color-background-primary` …); views must support light and dark | Not documented: the widgets fall back to the colours in `widgets/shared/theme.css` |
   | `app.callServerTool` | No approval prompt for the view calling its own server's tools | Supported; whether it asks to approve a write tool is not documented |
   | `app.updateModelContext` | Not documented | Documented as the standard way |
   | Display | Inline, side panel (web and Desktop, not in every conversation), full screen | Inline, carousel, full screen, picture in picture |
   | Widget sandbox | `<hash>.claudemcpcontent.com` | `…web-sandbox.oaiusercontent.com` |
   | Changed widget HTML | Desktop caches widgets: fully quit and reopen | The `ui://` URI is the cache key: refresh or reconnect the connector |
   | Neither documents | `allow-forms`, so the form doesn't use a `<form>` submit | |

   **The checklist.** Do each line in Claude web, Claude Desktop and ChatGPT; mark ✅, ❌ or "differs" and write what happened under **Results**.

   *A. Empty company (before seeding)*
   - [ ] "Show me our orders." The table says "No orders match these filters", not an error and not a blank box.
   - [ ] "How have our sales been trending month by month?" The chart says "No sales in this period".
   - [ ] "I want to enter a new order." The form says the company has no customers yet, with no Record order button.

   *B. Rendering (after seeding)*
   - [ ] The ten prompts in entry 7 each bring the widget in the table there (or no widget, for the last two). Note any that picked another tool.
   - [ ] The widget's height fits its content, with no big blank space under it. Only the orders table scrolls inside, by design: its rows stop at 420 px and the header row stays in view.
   - [ ] The model's reply summarises; it doesn't repeat every order or bar.
   - [ ] In a narrow window (Desktop made small, or a phone), the table and the form lines still fit.
   - [ ] Scroll up to an older widget in the chat: it still shows its own result.

   *C. Theming*
   - [ ] Light theme: text, borders and buttons use the client's look, not a pasted-in white box.
   - [ ] Dark theme (switch the client's appearance, reload the chat): the background is dark, text readable, the chart bars and the selected filter chip visible, the error box readable.
   - [ ] Font matches the client's chat font (Claude); in ChatGPT, note whether it does (no style variables documented).

   *D. Tool callbacks from the widget*
   - [ ] Orders table: ask for all orders, press **Load more**. More rows are added under the old ones, and "Showing X of Y" grows; with a filter (a customer), the next page keeps the filter.
   - [ ] Order form: pick a customer, two products and quantities, check the line totals and the estimated total, then press **Record order**. A receipt shows the order number and the total.
   - [ ] Note whether the client asked to approve `create_order` before running it (expected: not in Claude; ChatGPT not documented).
   - [ ] Right after, ask "Which order did I just record?" The model knows the number without calling a tool (`updateModelContext` arrived). Note "differs" if it has to look it up.
   - [ ] Ask "Show me the latest orders." The new order is first, with today's date. Only one copy: the model didn't call `create_order` a second time.
   - [ ] **Start another order** clears the form.

   *E. Error states*
   - [ ] "Show me orders from 2026-02-30 to 2026-03-31." An invalid date: the table shows the error message, or the model explains it; nothing breaks.
   - [ ] "Show me orders from a customer called Nobody Traders." The table's empty state with the filter chip shown.
   - [ ] "Sales by month for 2020." The chart's no-sales state.
   - [ ] Stop the model while a widget tool is running (the stop button). The widget shows it was cancelled, not a spinner forever.
   - [ ] Form with an error from the server: hard to cause from the chat (the form only offers your own customers and products), so it was checked in the browser test host instead (entry 6) and by `test/widgets.test.ts`. If you find a way in a client, note it.

   *F. Isolation (the step's `Tenant isolation:` item)*
   - [ ] Claude's company and ChatGPT's company each see only their own orders, chart and form lists. Ask in ChatGPT for an order you recorded in Claude: it is not found.

   *G. Without widgets*
   - [ ] In a client or mode that shows no widget (for example the MCP Inspector), each of the three tools still answers in text, and `open_order_form` lists the customers and products by name with no emails.

   **Results:**
   - **Setup (2026-12-10):** Claude company `Xl5isa4QkK1WdK5PeW777fyf2cE5FSMR` ("Aqsa Gull (personal)", admin), checked in remote D1, then `npm run db:seed-mine -- <orgId> .secrets.db-prod`: 12 customers, 15 products, 306 orders, 762 order items. The same email as before can sign up again, because each step has its own sign-in database; ChatGPT uses the second email from step 8. ChatGPT company `zzBgOWKE4AiG4aGJg1Q7APlW81ykiwWo` ("Coolzz (personal)", admin), checked in remote D1 and seeded the same way.
   - **A, Claude web:** "Show me our orders" showed the table's "No orders match these filters" with 0 orders and "Showing 0 of 0" (`list_orders`, inline, the client labels the tool "Unverified"). The model explained the company was empty and offered the order form.
   - **B, Claude web:** "Show me our orders from March 2026" called `list_orders` with the March dates and showed the table: the date filter chip, 26 orders, revenue 308,610.00, "Showing 20 of 26", the rows scrolling inside with the header kept, and **Load more**. The reply summarised (the count, the revenue, the three biggest orders, and Load more for the other 6) instead of repeating the rows. Saved as `claude.png`.
   - **B, chart, both clients:** "Which products bring in the most revenue?" called `get_sales_summary` by product in Claude and in ChatGPT, and both drew the same bars (Desi Ghee 1kg first at 940,800.00, total 3,413,520.00 over 306 orders), with category and units under each name. Saved as `claude-2.png` and `chatgpt-2.png`.
   - **D, form, ChatGPT:** "I want to enter a new order" opened the form. With a second line left empty the button stayed off and the form said "Choose a product on every line, or remove the empty line". After removing it, Record order recorded order #310 (Al-Noor General Store, Basmati Rice 5kg x4, 5,800.00) and showed the receipt. Saved as `chatgpt.png`. Checked in Neon: exactly one new order in each company (#309 in Claude's, #310 in ChatGPT's), so nothing was recorded twice. Order numbers come from one counter shared by every company, so #310 doesn't mean three orders in this company.
   - **D, "Which order did I just record?":**
     - **ChatGPT** answered order #310 (Al-Noor General Store, Basmati Rice 5kg x4, 5,800) with no tool call, from the context the form sent, and said no duplicate was created.
     - **Claude** showed "Check the app on screen" (it read the form's state), then still called `list_orders` for Al-Noor to confirm, and answered order #309 (Chickpeas 1kg x1, 420.00, today). So the context arrived in both, but Claude checks with a tool.
   - **F, isolation:** both companies have the same demo customer, Al-Noor General Store, and each recorded an order for it. Claude's list for Al-Noor shows #309 as the latest, never ChatGPT's #310, and ChatGPT's answer is #310, never #309.
   - **C, dark theme, both clients:** the chart followed each client into dark: dark background, light text, bars and their tracks visible. Saved as `claude-dark.png` and `chatgpt-dark.png`. The same charts also show isolation once more: Claude's company now has 307 orders and 3,413,940.00 (its Chickpeas order moved Chickpeas above Biscuits), ChatGPT's has 307 orders and 3,419,320.00 (its Basmati Rice order added 5,800.00); neither includes the other's order.
   - **Not done in the clients:** the invalid-date error (E), Load more (D), Claude Desktop and the no-widget check (G). The widgets' error, empty and cancelled states, Load more and the form's server error are covered by the browser test host (entry 6) and `test/widgets.test.ts`; the empty states were also seen in Claude (A).
   - **Differences seen so far:**
     - ChatGPT ran `create_order` from the form's button with no approval prompt, the same as Claude's docs say for Claude.
     - `updateModelContext`: ChatGPT answers from it without a tool call; Claude reads the app ("Check the app on screen") but then confirms with a tool call.
     - After the order, ChatGPT showed a **Context** chip in its message box: `updateModelContext` arrived, and ChatGPT shows it to the user. Claude has no such chip.
     - Claude labels the widget with the server and tool name ("step 9 stockroom · get_sales_summary", marked Unverified); ChatGPT uses the tool's title ("Opened Sales chart: revenue by month, product or customer").
     - The bars are a darker blue in Claude and a brighter blue in ChatGPT: each client sends its own info colour, so ChatGPT does send at least some style variables. In dark mode, too, Claude's bars are a softer blue and ChatGPT's a brighter one.

## Commands

- `npx wrangler d1 create learn-mcp-step-09-auth` and `npx wrangler kv namespace create learn-mcp-step-09-settings`: this step's own D1 database and KV namespace.
- `npx wrangler d1 migrations apply DB --local` / `--remote`: the D1 sign-in migrations.
- `npm run db:migrate:all -- .secrets.db-prod` and `npm run db:connector-password -- .secrets.db-prod`: migrate the step-09 branch and give its connector role a new password.
- `npx wrangler hyperdrive create <name> --connection-string=<connector string> --caching-disabled`: the two Hyperdrive configs (run from a small script so the string is never printed).
- `npm run typecheck`: `wrangler types`, then `tsc`.
- `npm test`: builds the widgets, then the full suite on a temporary Neon branch.
- `npm run build:widgets`: builds every widget into `dist/widgets/` and prints each one's size.
- `npm run deploy -- --secrets-file .secrets.step-09`: builds the widgets, then deploys.
- `npm run db:seed-mine -- <orgId> .secrets.db-prod`: copies the demo sales into a signed-in company on the step-09 branch (after checking the id in remote D1 with `npx wrangler d1 execute learn-mcp-step-09-auth --remote`).

## Practice questions

Practice: 1 A, 2 B, 3 C, 4 D, 5 A, 6 B, 7 D, 8 C, 9 B, 10 C, 11 D, 12 A, 13 D, 14 C, 15 A

Marked against the answer key in this step's README: 15 of 15 right. Answers 11 to 15 were marked after the README grew to fifteen questions. The practice questions aren't graded.

1. **A (right).** A tool links to its widget through its metadata, which names the `ui://` resource.
2. **B (right).** The widget runs in a sandbox that allows only what it declares; live data comes through a tool call via the host.
3. **C (right).** Every widget needs a text answer behind it, so the tool still works in a client without widgets.
4. **D (right).** An unwatched CI job runs Claude Code in print mode, with machine-readable output and a narrow set of allowed tools.
5. **A (right).** Shape the payload to what the widget needs, and fetch detail on demand.
6. **B (right).** Fixed widgets keep control with the developer; screens the model writes fresh are hard to keep safe.
7. **D (right).** Text you didn't write is shown as text, never as HTML.
8. **C (right).** A thread on your own computer runs only while that computer is awake with Remote Control on.
9. **B (right).** The model chooses a widget through the tools' names and descriptions, so fix the descriptions.
10. **C (right).** Test the widget on its own with sample data first, then in each client.
11. **D (right).** A widget's tool calls go through the host as the signed-in user, so the server checks them like any other call.
12. **A (right).** MCP Apps pass the host's theme into the widget, so it matches the chat around it.
13. **D (right).** Widgets must be accessible: never colour alone, and they work with keyboards and screen readers.
14. **C (right).** The sandbox blocks outside origins unless declared, so a self-contained bundle needs nothing from outside.
15. **A (right).** Hiding a tool from the model is not access control; the server checks every call, whoever sends it.

## Reflection

**What I learned:** I learned how MCP Apps connect React widgets to MCP tools through ui:// resources. I also learned how widgets communicate with the server through the host while keeping tenant isolation and compatibility with Claude and ChatGPT.

**What was hard and how I got past it:** The hardest part was connecting widgets with server tools, handling sandbox restrictions, managing large tool results, and supporting light and dark themes. I solved these challenges using standard MCP Apps APIs and testing widget behaviour.

**What I will learn next:** I will learn how to build reusable AI skills over MCP and make agent workflows reliable and secure.
