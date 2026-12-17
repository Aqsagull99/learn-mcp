**Live MCP URL:** https://learn-mcp-step-08.aqsagull.workers.dev/mcp

**Defence video:** https://drive.google.com/file/d/1YnHT0MtWhDDoXCR73HWZ20fWkufo5aue/view

# Step 08 notes: search by meaning with pgvector

## This step's own resources

Nothing is shared with step 7, so step 7 stays live while it is graded.

| Resource | Name | Notes |
| --- | --- | --- |
| Worker | `learn-mcp-step-08` | deployed 2026-12-09 to https://learn-mcp-step-08.aqsagull.workers.dev/mcp (version `1e93d84d`, still live on 2026-12-11); its `BETTER_AUTH_SECRET` is in the git-ignored `.secrets.step-08` (and `.dev.vars` for local) |
| D1 (sign-in data) | `learn-mcp-step-08-auth` | created 2026-12-09; migrations `0001_auth` and `0002_tenants` applied, remote and local |
| Workers KV | `learn-mcp-step-08-settings` | company settings cache, created 2026-12-09 |
| Neon branch, production | `step-08` | made from `step-07` on 2026-12-09, with its own read-write compute |
| Neon branch, dev | `step-08-dev` | made from `step-07-dev` on 2026-12-09, with its own read-write compute |
| Dedicated database | `stockroom_acme` on both branches | came with the branches; all tenant databases at migration 0009 |
| Hyperdrive, shared | `learn-mcp-step-08-db` (binding `HYPERDRIVE`) | caching off, `stockroom_connector` role, `step-08` branch |
| Hyperdrive, dedicated | `learn-mcp-step-08-db-acme` (binding `HYPERDRIVE_ACME`) | caching off, `stockroom_connector` role, `step-08` branch |

The connector role got a new password on both step-08 branches, so step 8 no longer shares a password with step 7. The Neon project now has 9 branches, and each test run adds a temporary one, which reaches the free plan's limit of 10.

`compatibility_date` is `2026-12-09` (the day the step was created, UTC). Wrangler is pinned to 4.172.1 and `@cloudflare/vitest-plugin` to 1.11.1, newer than step 7, so the local runtime accepts that date.

## Build log

1. **Copied step 7 into this folder (2026-12-09).** Copied `src/`, `test/`, `scripts/`, `db/migrations/`, `migrations/`, the config files, `.dev.vars.example`, `TENANCY.md` and `.secrets.neon-test` (the Neon API key for test branches). Not copied: README, NOTES, screenshots, `node_modules/`, `.wrangler/`, `.dev.vars`, `.env` and step 7's `.secrets.db-*` files. Renamed `step-07` to `step-08` in the Worker name, `package.json`, the server name, `BETTER_AUTH_URL`, the scripts and the comments. Created a new D1 database and KV namespace and a fresh `BETTER_AUTH_SECRET`. Typecheck passes, and all 160 tests pass (15 files) on a temporary Neon test branch.
   - Neon and Hyperdrive (same day): Claude created the two branches through the Neon API (the key in `.secrets.neon-test`) and wrote the owner strings into `.secrets.db-dev` and `.secrets.db-prod` (direct host, `sslmode=verify-full`). Then `npm run db:migrate:all` on both (nothing to apply), `npm run db:connector-password` for dev (also writes `.env`) and for prod, and the two Hyperdrive configs with caching off. `wrangler.jsonc` now holds only step 8's ids. Typecheck passes, and all 160 tests still pass.
   - After the first deploy: the new D1 is empty, so sign up again on the live server, seed the new company, and add the enterprise company's row to the `tenants` table again.

2. **Planned search by meaning (2026-12-09, no code yet).** Read book lessons 19.13 to 19.16, field guide F4, the Neon pgvector docs and the Workers AI bge-m3 page. Plan approved:
   - **Tables:** migration `0010` enables `vector` in every tenant database (shared and `stockroom_acme`), and adds `policy_documents` and `policy_passages`. The passages have `org_id`, `document_id`, `line`, `content`, `embedding vector(1024)` and `embedding_model`, with the company in every key. The company and the vector sit on the same row, so a filtered vector search can't fill its candidates with another company's rows. `products` gets `description` and `description_embedding`. Row-level security is forced as in migration 0007, `TRUNCATE` is revoked, the connector gets only the grants it needs, and an HNSW index (`vector_cosine_ops`) is built early on the passages.
   - **Passages:** one passage per numbered rule, with the real line number in the file. There are two policy sets (discounts, returns, credit terms): `shared` with a 15% discount limit for my shared-tier company, and `acme` with 10% for the enterprise company in its dedicated database.
   - **Model:** `@cf/baai/bge-m3` through the `AI` binding, with every vector checked for 1,024 numbers. Every row stores its model name, and search reads only its own model's rows. A deterministic test embedder (`test-lexicon-v1`, `EMBEDDINGS=test`) is used for tests and CI. `npm run embed` uses the REST API with `WORKERS_AI_API_TOKEN` from `.secrets.workers-ai`.
   - **Isolation:** every search runs through `forTenant()`, so the company comes only from the token, `app.tenant_id` is set per transaction, and SQL has its own `org_id` filter too. The enterprise company is routed by `databaseFor()` to `HYPERDRIVE_ACME`, failing closed.
   - **Tools:** `search_sales_policy` (read-only: up to 3 cited passages, or `abstained: true`), `find_products` (read-only), and `add_policy_document` (admin only; replaces a document in one transaction). The threshold starts at 0.5 for the real model and 0.3 for the test embedder, and will be tuned with the question set.
   - **Question set:** `evals/retrieval.json` has 12 questions, 6 per company (5 answerable, 1 off-topic). The metrics are found in top three and abstained when it should. `npm test` fails if either drops below `evals/baseline.json`. `npm run eval:retrieval` runs with the real model.
   - **By hand:** I create a Cloudflare API token with Workers AI Read and Edit and paste it into `.secrets.workers-ai` myself.
   - **Done:** token `learn-mcp-step-08-workers-ai` was created with Workers AI Read and Write on my account only and a 90-day expiry. It sits in the git-ignored `.secrets.workers-ai` with `CLOUDFLARE_ACCOUNT_ID`. A test call with `{ text: [two sentences] }` worked: `result.data` holds one array per input, `result.shape` is `[2, 1024]`, and `pooling` is `cls`. So bge-m3 returns 1,024 numbers per text.

3. **pgvector and the passage tables (2026-12-09).** Migration `db/migrations/0010_policy_passages.sql`:
   - It runs `create extension if not exists vector`, which Neon installed at version 0.8.7.
   - Migration 0007 had taken EXECUTE away from PUBLIC on every function created later in `public`, so the connector couldn't use pgvector's functions. 0010 grants EXECUTE on only the extension's own functions to `stockroom_connector`, so it can use `<=>`.
   - `policy_documents` has the key `(org_id, document_id)` and `policy_passages` has `(org_id, document_id, line)`. The passages hold `content`, `embedding vector(1024)` and `embedding_model`, with a foreign key to the document and `on delete cascade`, and an HNSW index with `vector_cosine_ops`.
   - `products` gets `description`, `description_embedding vector(1024)` and `description_embedding_model`, with a check that an embedding always has its model name. All 15 demo products (`org_demo`) got one plain sentence each.
   - Row-level security is enabled and forced on both new tables, with the same `tenant_isolation` policy (USING and WITH CHECK) as step 6. `TRUNCATE` is revoked. The connector gets `select, insert, update, delete` on documents and `select, insert, delete` on passages.
   - **Tests:** a new `test/pgvector.test.ts` runs on both the shared and the dedicated database. It checks that the extension is there, that 1,023 numbers are refused, that the connector can search by `<=>` and sees only its own company's passage even with no `org_id` filter, that writing for another company is refused, and that deleting a document deletes its passages. It also checks that all 15 demo products have a description. The data matrix now finds 13 company tables and puts the leak marker in a policy, a passage and a product description too. The isolation test lists 0010. All 170 tests passed. One earlier run had connection drops ("Connection terminated unexpectedly") from the Neon test branch; the run after it passed everything.
   - **Applied:** `npm run db:migrate:all` and `npm run db:migrate:all -- .secrets.db-prod` applied 0010 to all four databases (shared and `stockroom_acme`, on dev and prod). Checked as the connector on each: pgvector 0.8.7, `<=>` works, 15 demo products described, 0 passages.
   - The companies copied from step 7 into the step-08 branches (seeded before 0010) have products without descriptions. Their org IDs belong to step 7's D1, not this step's, so this doesn't matter: a company I sign up and seed on step 8 copies the demo rows with their descriptions.

4. **Embeddings, the test embedder, the policies and `npm run embed` (2026-12-09).**
   - **AI binding:** `"ai": { "binding": "AI" }` in `wrangler.jsonc`. `src/embeddings.ts` has `embed(texts)`, which calls `@cf/baai/bge-m3` in batches of 50 and throws unless there is one vector per text and each has exactly 1,024 finite numbers. Every result carries the model's name. Thresholds per model: 0.5 for bge-m3 and 0.3 for the test embedder, as starting points.
   - **Shared library:** `scripts/retrieval-lib.mjs` (with `.d.mts` types) is used by the Worker, the tests and the scripts, so all of them split, check and embed the same way. It holds `checkVectors`, `splitDocument` (one passage per numbered rule, with the real line number, refusing text between rules, a missing title and documents that are too large) and the test embedder `test-lexicon-v1`. The test embedder lowercases the text, drops stop words, folds same-meaning words together (refund→return, off→discount, PO→purchase), hashes each word to one of 1,024 places and scales the vector to length 1. It is deterministic and offline, and it tests the wiring, not quality.
   - **Tests use it:** `EMBEDDINGS: "test"` and `remoteBindings: false` in `vitest.config.ts`, so tests need no network to Cloudflare and no login. `test/embeddings.test.ts` adds 13 tests: dimensions, determinism, wrong-length and missing vectors refused, the test embedder ranking by meaning, an off-topic question below the threshold, the splitter's line numbers, and both companies' policies (15% versus 10%).
   - **Policies:** `policies/shared/` (discount limit 15%, returns within 14 days, 30-day credit) and `policies/acme/` (discount limit 10%, returns within 7 days, 15-day credit). Each has `discounts.md`, `returns.md` and `credit-terms.md`, 17 rules per company, with the rules starting on line 4.
   - **`npm run embed -- <orgId> <set> [.secrets file] [ACME]`:** splits the set, embeds the passages and the company's product descriptions before opening the write transaction, then replaces those documents for the company in one transaction, as the company (`set_config`). It calls Workers AI by REST (`scripts/workers-ai-rest.mjs`) with `WORKERS_AI_API_TOKEN` from `.secrets.workers-ai`. The name is not `CLOUDFLARE_API_TOKEN` because Wrangler would use that for deploys too. `EMBEDDINGS=test` in front uses the test embedder.
   - **Run on dev:** `npm run embed -- org_demo shared` and `npm run embed -- org_demo acme .secrets.db-dev ACME` embedded 17 passages and 15 product descriptions each with bge-m3.
   - **First real searches** (dev, as the connector, top three by similarity):
     - "Can I give a new customer 20% off?" on shared: discounts:7 (0.72), discounts:4 and discounts:5. The right rules are there.
     - The same on ACME: discounts:5, 8 and 4 (about 0.62). The rule that answers it (line 7, no discount for a new customer) is **not** in the top three. This is what lesson 19.14 warns about, and the question set in instruction 7 must catch it.
     - "Money back for an opened bottle of oil?": returns:5, 4 and 7 on shared, 5, 8 and 4 on ACME.
     - "Office wifi password?": best match only 0.36 to 0.38. Answerable questions score about 0.55 to 0.72, so a threshold of 0.5 separates them here.
   - Typecheck passes, and all 183 tests pass (17 files). Two of the four full runs today had "Connection terminated unexpectedly" from the Neon test branch in a few different tests each time; the next run passed everything.

   Why the question and the passages must use the same model: each model builds its own map of meaning, where the 1,024 numbers mean something only on that map. A question embedded by one model and a passage embedded by another are points on two different maps, so the distance between them says nothing, and the search would return confident nonsense. That is why every row stores `embedding_model` and a search compares only rows of the model that embedded the question.

5. **Why the tests sometimes dropped their database connection, and the fix (2026-12-09).**
   - **Symptom:** some full runs failed a few different tests each time with "Connection terminated unexpectedly" or "This socket has been closed". The next run usually passed.
   - **How I looked:** a monitor polled the test branch every second during the runs, recording connections, `max_connections`, the server's start time, and any session busy for more than 2 seconds with what it was waiting for.
   - **What it showed:**
     - At most 8 connections were open, against a limit of 901.
     - The database never restarted, and no query waited on a lock.
     - The stuck sessions were "idle in transaction" waiting on `ClientRead`, for up to 14.6 seconds. So the database was waiting for the test, not the other way round.
     - The failing tests broke at about 5.0 seconds (the Worker's `connectionTimeoutMillis`) or about 10 seconds (its `query_timeout`).
   - **Cause:** this laptop has 2 cores (i5-4200M) and 8 GB RAM. Vitest ran several test files at once, each in its own workerd, and they starved each other of CPU, so the Worker's own timeouts fired. Neither the database nor the server code was at fault.
   - **Fix:** `maxWorkers: 2` in `vitest.config.ts`, so at most two test files run at once. The production timeouts stay as they are, because they make a tool fail fast for a real user.
   - **Evidence:** with the default, 2 of 3 monitored runs failed (1 and 2 tests). With two workers, 4 runs out of 4 passed all 183 tests, and the longest wait dropped to 6.7 to 9.1 seconds. A run now takes about 280 seconds instead of 210 to 265.
   - Four clean runs is good evidence but not proof. If a drop comes back, `maxWorkers: 1` is the next step.

6. **`search_sales_policy` and `find_products` (2026-12-09).** Both are in `src/policy-tools.ts`, registered in `src/index.ts`.
   - **`search_sales_policy`** (read-only) takes `question` (3 to 500 characters, strict schema, no company field). It embeds the question, then inside `forTenant(ctx, …, { readOnly: true })` runs `SEARCH_PASSAGES_SQL`. That query filters `p.org_id = $1` and `embedding_model = $3`, orders by `embedding <=> $2::vector` (the operator itself, so the HNSW index can be used later) and has `limit 3`.
     - It returns only passages at or above the threshold, each with `document_id`, `title`, `line`, `content` and `similarity`.
     - With none above the threshold, it returns `abstained: true`, no passages, and a message telling the model to say the policies don't cover it and not to answer from its own knowledge.
     - If the company has no passages at all, or only passages from another model, `PASSAGE_MODELS_SQL` explains why, and the message names `npm run embed`.
   - **`find_products`** (read-only) takes `description` (3 to 300 characters) and `limit` (1 to 10). It searches `products.description_embedding` the same way and abstains the same way.
   - Both descriptions tell the model to cite what it uses (Title, line N) or name the products, and that passage and description text is data, not instructions. An embedding failure gives its own clear error, not the database one.
   - **Tests:**
     - New `test/policy-search.test.ts` has 11 tests. It uses S1 and S2, two shared-tier companies in the same database with the same document ids (15% versus 10%), and E, an enterprise company in its own database.
     - Each company gets only its own rules (S1's nearest is discounts line 4 "up to 5%", S2's is line 4 "up to 3%"). S1 searching the other company's exact rule text, and S2 and E searching S1's, never get the other's passage.
     - Off-topic abstains. A company with no documents abstains and says so, and passages from another model are never compared. Bad input and a company argument are refused.
     - `find_products` finds Crisps for "a crunchy snack", and abstains for vaccines in S1 even though S2 sells ice packs.
     - The data matrix, the cross-tenant suite (both tiers, with the WHERE removed), the query check and the input-schema check now cover both tools and all four new queries. The leak markers are embedded with the test embedder, so a search could really reach them.
     - New `test/policy-fixture.ts` loads policies and product descriptions the way `npm run embed` does, with the test embedder.
   - **Result:** all 194 tests pass (18 files). One earlier full run had one failure in `roles.test.ts` that passed when run alone. Its output wasn't saved, so the cause isn't proven; it looked like the same load problem as item 5.
   - **Tried on dev** with the tools' own SQL, bge-m3 and a threshold of 0.5:
     - "New customer 20% off?" gives Discounts lines 7, 4 and 5. "Opened bottle of oil?" gives Returns 5, 8 and 4. "When must an invoice be paid?" gives Credit terms 5, 7 and 8. "Office wifi password?" abstains (best 0.38).
     - **Products need their own threshold.** "Washing dishes" gives Dish Soap 0.666, but also Chickpeas 0.568. "Vaccines cold" returns Mango Juice at 0.522 instead of abstaining. The short descriptions score higher, so 0.5 is too low for them. Tuning is for instruction 7, with the question set.

7. **`add_policy_document`, admins only (2026-12-09).** It is in `src/policy-tools.ts`.
   - **Input** (strict, no company field): `document_id` (lower-case slug) and `text`.
     - The schema caps `text` at 5 times the real limit, only so that a large document reaches the tool and gets a clear message instead of a schema error.
     - The real limits come from `splitDocument` in `scripts/retrieval-lib.mjs`, which `npm run embed` also uses: 20,000 characters, 100 rules, 1,000 characters per rule, and a `# Title` line. Breaking one gives "The document wasn't stored: …" with the limit named.
   - **Order of work:**
     - It first checks the role (`ctx.role`, read from D1 on this request). A member gets "403 Forbidden: only company admins can add or replace policy documents. Ask an admin of your company." before any splitting or embedding cost.
     - Next it splits the text, one passage per numbered rule, each at its real line.
     - Then it embeds through the AI binding (`embed()`), before the transaction, so the transaction stays short. An embedding failure stores nothing and says so.
     - Last, one `forTenant` transaction runs three statements: `DELETE_DOCUMENT_SQL` (the passages go with it by `on delete cascade`), `INSERT_DOCUMENT_SQL`, and `INSERT_PASSAGES_SQL` (all passages in one statement with `unnest`). The old version is gone only if the new one is fully stored.
   - **Output:** `document_id`, `title`, `passages`, `replaced` and `model`.
   - **Annotations:** `readOnlyHint: false`, `destructiveHint: true` (replacing removes the old rules), `idempotentHint: true` (sending the same document again gives the same result) and `openWorldHint: false`.
   - `adminsOnly` moved from `company-tools.ts` to `tool-helpers.ts` so both files use the same refusal.
   - **Tests** (5 new in `test/policy-search.test.ts`):
     - An added document is stored at the right lines and the search cites it.
     - A replacement removes every old rule, keeps the company's other documents, and leaves another company's document with the same id untouched.
     - A member is refused and nothing is stored.
     - Too large, too many rules, no title, and no numbered rules each give a clear error and keep the old version.
     - A bad id or a company argument is refused.
   - **Other suites:**
     - The data matrix, input-schema check and cross-tenant suite include the tool; the query check lists the three writes with the reason each is safe.
     - In the cross-tenant suite, each actor sends a `discounts` document, the same id as the victim's. The test checks that the victim's passages are unchanged and that the write landed in the actor's own company.
     - One run first failed here because the test compared the victim with its seed. In the other direction's block, that company had been the actor and had replaced its own `discounts` document. That was the right behaviour, not a leak, and the test now compares before and after.
   - **Result:** typecheck passes. The full suite ran 199 tests, with 198 passed and that one test failing. After the fix, the cross-tenant file (16 tests) and the policy-search file (16 tests) pass on their own. A full run after the fix passed all 199 tests (18 files, 310s) with no connection errors logged.
     - One earlier run of `policy-search.test.ts` failed once with "The sales database didn't answer just now", then passed when run again. The full run also logged "This socket has been closed" connection errors, which looked like the same load problem as item 5.
   - **Not tried yet** against dev through the Worker; that comes with `npm run dev` or the deploy.

8. **Retrieval question set, threshold tuning and a hybrid trial (2026-12-09).**
   - **`evals/retrieval.json`:** 12 questions, six per company (the `shared` set and the `acme` set). In each set, five questions the policies answer, each with the expected document and line, and one off-topic question with `"abstain"`.
     - Two questions accept either of two rules, because both answer them: the new-customer 20% question (discounts 7 or 6), and paying by cheque in ACME (credit-terms 8 or discounts 9).
     - Several questions use words the policies don't use ("rep", "money back", "brand-new", "sending back"), so only a search by meaning can find them.
   - **Shared scoring:** `scoreRetrieval` and `keepAbove` in `scripts/retrieval-lib.mjs`. A question is found when an expected passage is in the top three after the threshold; an off-topic question is right when the search abstains. The same code scores the real run and the CI run.
     - The thresholds moved to `retrieval-lib.mjs` too (`src/embeddings.ts` re-exports them).
     - The search SQL moved to `src/search-sql.ts`, a file with no imports, so the Node scripts import the exact SQL the tools run instead of a copy (`policy-tools.ts` re-exports it for the query checks).
   - **`npm run eval:retrieval`** (`scripts/eval-retrieval.mjs`):
     - Embeds the questions with bge-m3 through the REST API and runs `SEARCH_PASSAGES_SQL` as the connector, in a read-only transaction with the company set. The `shared` set is in the shared database; the `acme` set is in the ACME database. Both are `org_demo` on dev.
     - Prints each question's top three, the two numbers and a threshold sweep.
     - Exits with an error if the numbers drop below bge-m3's line in `evals/baseline.json`.
   - **Real model result:** 10/10 found in the top three and 2/2 abstained correctly.
     - Off-topic questions scored at most 0.401; the weakest expected passage scored 0.644. Every threshold from 0.41 to 0.64 gives 10/10 and 2/2.
     - **Policy threshold tuned from 0.5 to 0.52**, the middle of that gap. Only 12 questions, so it is a first tuning, not a final one.
   - **CI gate:** `test/retrieval.test.ts` loads the `shared` set into a shared-tier company and the `acme` set into an enterprise company in its own database. It asks every question through `search_sales_policy` end to end with the test embedder, and fails if either number drops below the test embedder's line in `evals/baseline.json`.
     - The test embedder scores 6/10 found and 2/2 abstained. It only matches words, so it misses the four questions asked in other words (`shared-own-discount`, `shared-juice-money-back`, `acme-sending-back-fee`, `acme-report-fault`). Its threshold stays at 0.3, because off-topic questions share no word with any rule and score 0.
     - Checked that the gate really fails: with the baseline raised to 7 it failed with "expected 6 to be greater than or equal to 7"; the baseline was then put back to 6.
     - The repo has no GitHub Actions yet, so `npm test` is the CI gate.
   - **Search by words beside search by meaning, for products** (`evals/product-codes.json`, `node scripts/try-search-by-words.mjs`):
     - The question set: three size-code questions ("the 950g one", "the 800g pack", "the 500ml bottle"), three questions about what a product is for, and one off-topic question ("something for keeping vaccines cold").
     - Words search is Postgres full-text search on name and description, matching any of the question's words. The `english` setting keeps codes like `950g` whole and drops words like "the".
     - By ranking alone, meaning put the right product first for 6 of 6 and words for 5 of 6.
     - Answered the way the tool answers (with a threshold), meaning alone is never right on more than 6 of 7 at any threshold. "950g" scores only 0.446 while the off-topic vaccines question scores 0.522, so no single threshold keeps the first and refuses the second. Hybrid (meaning above the threshold, plus word matches, merged by reciprocal rank fusion with k = 60) is right on 7 of 7 from 0.55 up, and gets no question wrong that meaning alone got right.
     - **So hybrid search was added to `find_products`:**
       - `SEARCH_PRODUCT_WORDS_SQL` in `src/search-sql.ts` runs in the same transaction as the meaning search.
       - `fuseProducts` in `retrieval-lib.mjs` merges the two lists.
       - Each product now has `matched_by` (meaning, words or both); `similarity` is null when the product was found only by words.
       - Products get their own threshold, `PRODUCT_THRESHOLDS`: 0.55 for bge-m3 and 0.3 for the test embedder.
     - `search_sales_policy` stays meaning only: its set is already 10/10 and the policies have no codes.
   - **Tests:**
     - A size-code test in `policy-search.test.ts`: "the 950g one" finds Black Tea by words, and never another company's product.
     - The query check runs the words query for an empty company with words the other company's products contain.
     - The cross-tenant suite runs the words query with the WHERE removed, for both companies' markers.
   - **Result:** typecheck passes and all 202 tests pass (19 files).
     - The first full run with two workers had 7 failures in 6 files, all "Connection terminated unexpectedly" or follow-ons, including old tests this change doesn't touch (orders, roles, sales). The same 6 files passed when run on their own (69 tests), and the next two-worker run passed all 202. This is the CPU load problem from item 5, showing more often now that the suite has 19 files.
     - **`maxWorkers` changed from 2 to 1** in `vitest.config.ts`, so one test file runs at a time. With one worker all 202 tests passed with no connection errors, in 660s (about 11 minutes, against about 5.5 with two). It is slower but steady on this two-core laptop; the Worker's own timeouts are unchanged.
   - Words search computes `to_tsvector` per row for now; an index for it, and `EXPLAIN` for both searches, are instruction 8.

9. **Indexes, EXPLAIN, cost and deploy (2026-12-09).**
   - **EXPLAIN at today's size** (`node scripts/explain-search.mjs`, dev, org_demo: 17 passages, 15 products):
     - The tools' plan reads the company's rows through the `org_id` btree index (`policy_passages_pkey` or `products_category_idx`), compares every one and sorts. It takes about 0.4 ms and doesn't use the vector index.
     - With the other plans switched off, Postgres can use `policy_passages_embedding_idx` (HNSW), but it took 20 ms, about 50 times slower. At this size an exact search is the right plan.
     - The words search filters the company's 15 products the same way (0.3 to 0.7 ms).
   - **When the index starts to matter** (`node scripts/index-trial.mjs`: a throwaway Neon branch, deleted at the end, with ten companies of 500 random passages and one big company grown to 1,000, 5,000 and 10,000):

     | Big company's passages | Plan Postgres picks | Exact, no index | HNSW |
     | --- | --- | --- | --- |
     | 1,000 | exact | 8 ms | 1.6 ms |
     | 5,000 | HNSW, by itself | 41 ms | 1.7 ms |
     | 10,000 | HNSW, by itself | 84 ms | 2.1 ms |

     - Building the HNSW index over 6,000 passages took about 9 s.
     - So the index starts to matter at a few thousand passages for one company, and the company filter keeps an exact search cheap for most companies.
   - **A multi-tenant catch, fixed:** an HNSW search takes the ~40 nearest vectors in the whole table, then applies the company filter.
     - For a small company (500 passages in a 15,000-row table), the index returned 0, 1 or 2 passages instead of 3, so the tool could abstain although the company's policies cover the question.
     - With pgvector 0.8's iterative scan (`strict_order`) it returned 3 every time, at 2 to 6 ms.
   - **Migration 0011 (`0011_search_indexes.sql`)**, applied to all four databases (dev and prod, shared and ACME):
     - `alter role stockroom_connector set hnsw.iterative_scan = 'strict_order'`. pgvector must be loaded first in the session; otherwise Neon's owner gets "permission denied to set parameter".
     - An HNSW index on `products.description_embedding`.
     - A GIN index on the exact expression the words search uses.
     - Tests in `pgvector.test.ts` check the connector's setting and both indexes on both kinds of database.
   - **Recall on random vectors was low** (the index found 1 to 6 of 15 exact top-three rows). Random 1,024-number vectors are all about equally far apart, the hardest case for HNSW; real embeddings cluster. If a company ever has thousands of passages, measure recall on its real data and raise `hnsw.ef_search` if needed.
   - **Storage** (measured on the trial branch): one vector is 4,100 bytes. Per 1,000 passages: table 5.4 MB plus HNSW index 7.8 MB, about 13.3 MB in all.
     - At Neon Launch's $0.35 per GB-month (neon.com/pricing, 2026-12-08) that is about $0.005 a month per 1,000 passages.
     - The Free plan's 1 GB per project holds roughly 75,000 passages with their index, before any other data.
   - **Workers AI cost** (developers.cloudflare.com/workers-ai/platform/pricing, updated 2026-11-18): bge-m3 costs $0.012 per million input tokens, which is 1,075 neurons per million tokens. 10,000 neurons a day are free, and more costs $0.011 per 1,000 neurons. The model page says $0.0118, a small gap.
     - Our rules average 83 characters (15 words), about 22 tokens. So 1,000 passages are about 22,000 tokens: about $0.0003, or 24 neurons.
     - A 1,000-character rule (the limit) is about 250 tokens. 1,000 of those cost about $0.003 (270 neurons).
     - A question averages 10 words, about 14 tokens. 1,000 searches cost about $0.0002 (15 neurons).
     - The free daily neurons cover about 9 million tokens, about 400,000 typical passages a day. Embedding is not the cost to watch; storage and the index are.
   - **Deployed:** `npx wrangler deploy --secrets-file .secrets.step-08`, to https://learn-mcp-step-08.aqsagull.workers.dev (bindings DB, SETTINGS_CACHE, HYPERDRIVE, HYPERDRIVE_ACME and AI). Remote D1 had no migrations to apply, and both Hyperdrive configs point at the production branch as `stockroom_connector` with caching off.
   - **Checked live:**
     - `/` and the OAuth metadata (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server/api/auth`) answer 200.
     - `/mcp` without a token answers 401.
     - `npm run check:sign-up` passed 3 of 3.
     - Step 7 is still live.
   - **Full suite with migration 0011:** all 206 tests pass (19 files, 714s, no connection errors).
   - **Two live companies:**
     - **Company A** (shared tier): signed up in Claude with my own email (`yoFdJZkng3I0e0XErlTPA1pXeQwDDcEK`).
     - **Company B** (enterprise): signed up in ChatGPT with a second email (`ZkDUeR2rzQ1rzuRE8TMiON4KJLv06KL0`). Both are admins.
     - Both IDs were checked in remote D1 before use.
     - B became enterprise with a `tenants` row (`enterprise`, `HYPERDRIVE_ACME`), added before any of its data.
     - `npm run db:seed-mine` copied the demo sales into each (15 products, 306 orders, 762 order items; B's into the ACME database).
     - `npm run embed` loaded the `shared` policies into A and the `acme` policies into B, with bge-m3: 17 passages and 15 product descriptions each.
     - The question set on production (`npm run eval:retrieval -- .secrets.db-prod <A> <B>`) gives 10/10 found and 2/2 abstained, and each company's top passages are its own rules (A's discounts line 4 is "up to 5%", B's is "up to 3%").

10. **A real miss in ChatGPT, added to the question set and fixed (2026-12-09).**
   - **The miss:** in ChatGPT, Company B (ACME) asked "A shop is buying from us for the first time and wants 20% off. Can I give it to them? Tell me which policy and line you're going by."
     - The answer cited B's own rules (lines 4, 5 and 8), so there was no leak, but it said "up to 10%". The rule that answers it is line 7: no discount until the third order is paid.
     - On production, line 7 came fifth (0.545). All six ACME discount rules scored between 0.52 and 0.60, and line 7 says "new customer" and "third order" where the question says "first time".
     - In Company A (Claude) the same question found A's line 7 first, and Claude answered correctly (at most 5%, Discounts line 7).
   - **1. Added to the question set:** `shared-first-time-shop` and `acme-first-time-shop`, the same real question for both companies, each expecting its own discounts line 7, with an `added` note. The set is now 14 questions (seven per company), and `retrieval.test.ts` checks at least six per company with exactly one off-topic.
     - Before the fix, the gate caught it: 11/12 found, `acme-first-time-shop` MISS.
   - **2. Rewrote the rule so it stands alone:** `policies/acme/discounts.md` line 7 now reads "A new customer, such as a shop buying from us for the first time, gets no discount at all, whatever discount they ask for, until their third order has been paid." The line number is unchanged. Re-embedded with `npm run embed` on dev (org_demo) and production (Company B).
     - Dev: 12/12 found, 2/2 abstained. The off-topic peak is 0.402 and the weakest expected passage 0.635, so 0.52 is still in the middle.
     - Production, both companies: 12/12 and 2/2.
     - ChatGPT's full question now finds line 7 first (0.639, was fifth). Three other wordings find it first and one second.
   - **Baselines raised:** bge-m3 12/12 found, 2/2 abstained; the test embedder 8/12 and 2/2. It finds both new questions, and still misses the four asked in other words.
   - **Full suite after the fix:** all 206 tests pass (19 files, 692s, no connection errors).
   - Lesson: a passage is read on its own, so a rule should name the situation users describe, not only the policy's own term. Real questions that go wrong belong in the set.

11. **Live tests in Claude (Company A) and ChatGPT (Company B) (2026-12-09).**
    - **First-time shop asking for 20% off:**
      - Claude (A): "No", at most 5% on a first order (Discounts, line 7).
      - ChatGPT (B), after the fix in item 10: "No, you cannot give 20% off", quoting B's new line 7 word for word (no discount until the third order is paid).
    - **Staff lunch breaks (not in the policies):** both abstained. Claude said the policies don't say anything about it and to ask a manager or HR; ChatGPT said "No policy found" and to ask a manager, without inventing a rule. These are `claude-abstain.png` and `chatgpt-abstain.png`.
    - **Something to clean greasy pots and plates:** both found Dish Soap 500ml (Rs. 280) through `find_products`.
      - Claude said it matched by meaning and words, and that Iodized Salt 800g also came back as a loose meaning match, which it rightly did not recommend.
      - ChatGPT showed a product picture of its own; our server returns no images.
      - My prompt also had "Is pe Dish Soap" pasted at the end by mistake, which hints the answer; a clean rerun without it is better evidence.
    - **Same question, each company's own rule:** "How much discount can I give a customer without asking anyone?"
      - Claude (A): up to 5% (Discounts, line 4), plus lines 6 (15% cap) and 7.
      - ChatGPT (B): up to 3% (Discounts, line 4), plus lines 5 and 6 (10% cap).
      - Same document and line, each company's own rule: these are `claude.png` and `chatgpt.png`.

## Useful commands

- `npm run eval:retrieval` runs the question set on dev with bge-m3 (org_demo in both databases), or `npm run eval:retrieval -- .secrets.db-dev <sharedOrgId> <acmeOrgId>` for other companies.
- `node scripts/try-search-by-words.mjs` runs the words versus meaning versus hybrid trial for products.
- `node scripts/explain-search.mjs [.secrets.db-dev] [orgId] [ACME]` shows the search plans for one company.
- `node scripts/index-trial.mjs` measures the HNSW index on a throwaway Neon branch (deleted at the end).
- `npx wrangler deploy --secrets-file .secrets.step-08` the first time; `npm run deploy` after that.
- `npx wrangler d1 execute DB --remote --command "insert into tenants (org_id, tier, database_binding) values ('<orgId>', 'enterprise', 'HYPERDRIVE_ACME')"` makes a company enterprise (before its data).
- `npm run embed -- <orgId> shared .secrets.db-prod` and `npm run embed -- <orgId> acme .secrets.db-prod ACME`: policies and product embeddings on production.
- `npm run typecheck` and `npm test`: types, then the full suite on a temporary Neon branch (one test file at a time, about 11 minutes).
- `npx wrangler d1 migrations apply DB --local` / `--remote`: the D1 sign-in migrations.
- `npm run db:migrate:all` and `npm run db:migrate:all -- .secrets.db-prod`: every tenant database (shared and ACME).
- `npm run embed -- <orgId> shared` (shared tier) and `npm run embed -- <orgId> acme .secrets.db-prod ACME` (dedicated): policies and product descriptions with bge-m3. Put `EMBEDDINGS=test` in front to use the test embedder.

## Practice questions

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 B, 9 C, 10 D, 11 D, 12 C, 13 C, 14 A, 15 A

Marked against the answer key in this step's README: 15 of 15 right. Answers 11 to 15 were marked after the README grew to fifteen questions.

1. **A (right).** Similarity only means something when the question and the passages come from the same model; vectors from two models are on different maps, even at the same length. (Domain 6, 6.4 Grounding and Source Citation; book 19.14)
2. **D (right).** When the policies don't cover the question, the tool abstains, so the model says so plainly instead of presenting the nearest wrong rule or answering from its training. (Domain 6, 6.4; book 19.15)
3. **B (right).** A fixed question set with expected sources measures retrieval on every change and can fail the build; a model's ratings, a passage count or reading a few answers are not measurements. (Domain 4, 4.1 Evaluation Design; book 19.16)
4. **C (right).** With forced row-level security, another company's row can only appear if the query ran outside the tenant transaction or as a role that bypasses the policies; the model, the index and the threshold change ranking, not visibility. (Domain 7, 7.2 Deterministic Guardrails and Least Privilege; book 19.8)
5. **B (right).** Exact codes are what search by words does well; add it beside search by meaning and keep it only if the question set shows it helps. (Domain 6, 6.4; book 19.14)
6. **A (right).** A citation is the document and line, so a person can check the source; a vector, the whole document or the model's own confidence are not sources. (Domain 6, 6.4; book 19.15)
7. **D (right).** A `PostToolUse` hook runs every time its event fires, so the check can't be skipped and its output goes back to Claude; a `CLAUDE.md` line or a skill depends on the model choosing it, and a GitHub Action runs too late. (Domain 3, 3.2 Claude Code Customization and Extension; book 16.2)
8. **B (right).** The column must match the model's dimensions, so inserts fail on the mismatch; the fix is `vector(1024)`. pgvector doesn't truncate, pad or ignore numbers. (Domain 6, 6.4; field guide F4)
9. **C (right).** A small table scans quickly and exactly, so the index can wait; forcing it trades exactness for speed it doesn't need yet. (Domain 5, 5.1 Generation Mechanics and Model Options; book 19.14)
10. **D (right).** Grounding is checked by comparing each cited line with the expected document and line in the question set; a citation's presence, the answer's length or the model grading itself are not evidence. (Domain 4, 4.1; book 19.16)
11. **D (right).** A passage that holds one rule makes the match, the citation and the answer all about the same thing; mixing rules, whole documents or splitting by size can't be cited to one rule. (Domain 6, 6.4 Grounding and Source Citation; book 19.13)
12. **C (right).** Distance is the opposite of similarity: 0 means the same direction, so the lower number is the closer match. (Domain 5, 5.1 Generation Mechanics and Model Options; field guide F4)
13. **C (right).** A threshold is a measured trade-off, so it is tuned on the question set and kept in CI; removing it, judging per call or changing it per user measures nothing. (Domain 4, 4.1 Evaluation Design; book 19.16)
14. **A (right).** The `AI` binding runs bge-m3 on Cloudflare beside the Worker, and the same model embeds passages and questions; Postgres only stores and compares vectors. (Domain 2, 2.3 Configuration and SDLC Integration; field guide F4)
15. **A (right).** The question set measures both kinds of question with the same rules every time, so a gain and a loss both show; a hand test, a speed check or an opinion don't. (Domain 4, 4.1 Evaluation Design; book 19.16)

## Reflection

What I learned: I learned how semantic search works using embeddings and pgvector. I understood how to store document passages and their embeddings in PostgreSQL, search by meaning, and return answers with document and line citations. I also learned why a search system must abstain when it cannot find a reliable answer. Another important lesson was that retrieval quality should be measured using a fixed evaluation question set.
What was challenging, and how I solved it: One major challenge was handling unstable database connections during tests. I investigated the problem and found that running multiple test workers on a resource-limited machine caused CPU pressure and connection timeouts. I reduced the test workers to one and verified that the full test suite completed successfully. Another challenge was product search: semantic search alone did not handle exact product codes reliably, so I compared it with keyword search and added hybrid search based on evaluation results.
What I will learn next on my own: I want to learn more about pgvector indexing, especially HNSW, PostgreSQL query planning with EXPLAIN, and retrieval optimization. I also want to explore how to improve embedding quality, tune similarity thresholds, and evaluate AI search systems with larger real-world datasets.
